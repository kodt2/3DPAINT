import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { buildMultiMaterialGlb } from '../src/test/glbfactory';
import {
  apiHeaders,
  openViewer,
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
  waitForTerminalStatus,
} from './helpers';

/**
 * Multi-material painting (step 6.5c-3, TD-57): two quads, two materials, two
 * textures — plus the shared-atlas variant that used to lose the neighbour's
 * pixels (the "flesh/black except the eyes" bug on Mario).
 *
 * The assertions are on DATA, not on looks: after painting both quads and
 * saving, the downloaded GLB must contain red pixels in material 0's image and
 * yellow pixels in material 1's image — and nothing of the one in the other.
 * A preview/browser screenshot cannot prove that a specific material kept its
 * own texture.
 */

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

interface GlbImages {
  json: {
    images?: { bufferView?: number }[];
    bufferViews?: { byteOffset?: number; byteLength?: number }[];
    textures?: { source: number }[];
    materials?: {
      pbrMetallicRoughness?: { baseColorTexture?: { index: number } };
    }[];
  };
  images: Buffer[];
}

/** Splits a GLB into its JSON and the raw PNG bytes of every image. */
function readGlb(glb: Buffer): GlbImages {
  let offset = 12;
  let json: GlbImages['json'] = {};
  let bin = Buffer.alloc(0);
  while (offset + 8 <= glb.length) {
    const length = glb.readUInt32LE(offset);
    const type = glb.readUInt32LE(offset + 4);
    const payload = glb.subarray(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(payload.toString('utf8'));
    if (type === 0x004e4942) bin = payload;
    offset += 8 + length;
  }
  const images = (json.images ?? []).map((image) => {
    const view = json.bufferViews?.[image.bufferView ?? -1];
    if (!view || view.byteOffset === undefined || view.byteLength === undefined) {
      return Buffer.alloc(0);
    }
    return bin.subarray(view.byteOffset, view.byteOffset + view.byteLength);
  });
  return { json, images };
}

interface Colours {
  /** The brush preset #8a2be2 (purple). */
  purple: number;
  /** The brush preset #fbbf24 (amber). */
  yellow: number;
  green: number;
  blue: number;
}

/** Counts strongly red / yellow / green / blue pixels of a PNG. */
async function colours(buffer: Buffer): Promise<Colours> {
  const { data } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const out: Colours = { purple: 0, yellow: 0, green: 0, blue: 0 };
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    if (r > 100 && r < 200 && g < 110 && b > 150) out.purple += 1;
    else if (r > 170 && g > 170 && b < 90) out.yellow += 1;
    else if (g > 110 && r < 110 && b < 110) out.green += 1;
    else if (b > 110 && r < 110 && g < 120) out.blue += 1;
  }
  return out;
}

/** Orbits the camera (right button, the camera gesture of the paint mode). */
async function orbit(page: Page, dx: number) {
  const box = await page.locator('.viewer-canvas-wrap canvas').boundingBox();
  expect(box).not.toBeNull();
  const x = box!.x + box!.width * 0.5;
  const y = box!.y + box!.height * 0.5;
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'right' });
  for (let step = 1; step <= 10; step += 1) {
    await page.mouse.move(x + (dx * step) / 10, y);
  }
  await page.mouse.up({ button: 'right' });
  await page.waitForTimeout(400);
}

async function drawStroke(page: Page, fromX: number, toX: number, yRatio = 0.5) {
  const box = await page.locator('.viewer-canvas-wrap canvas').boundingBox();
  expect(box).not.toBeNull();
  const y = box!.y + box!.height * yRatio;
  await page.mouse.move(box!.x + box!.width * fromX, y);
  await page.mouse.down();
  for (let x = box!.x + box!.width * fromX; x <= box!.x + box!.width * toX; x += 6) {
    await page.mouse.move(x, y);
  }
  await page.mouse.up();
}

async function download(page: Page, modelId: string, version = 'latest'): Promise<Buffer> {
  const response = await page.request.get(
    `${BASE_URL}/api/models/${modelId}/download?version=${version}&target=glb`,
    { headers: await apiHeaders(page) },
  );
  expect(response.ok()).toBe(true);
  return Buffer.from(await response.body());
}

test.describe('multi-material paint (6.5c-3)', () => {
  test('paints two materials, saves one version, and each material keeps its own pixels', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 800 });

    const login = uniqueLogin('paint-multi');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const model = await uploadGlbBuffer(page, 'paint-multi.glb', buildMultiMaterialGlb());
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    await openViewer(page, model.id);
    await waitForDrawn(page);
    await page.getByRole('button', { name: 'Рисовать' }).click();
    const panel = page.getByRole('region', { name: 'Панель рисования' });
    await expect(panel).toBeVisible();

    // Both materials are listed with their glTF indices.
    await expect(panel.getByText('front-green')).toBeVisible();
    await expect(panel.getByText('top-blue')).toBeVisible();

    // Front face (+Z, material 0): purple. Then orbit the model (right-drag is
    // the camera gesture, 6.5c-2) so a face of material 1 comes to the front,
    // and paint it amber — what a user does on a real figurine.
    await panel.getByRole('button', { name: 'Цвет #8a2be2' }).click();
    await drawStroke(page, 0.35, 0.65, 0.6);
    await expect(panel.getByText('изменено: 1')).toBeVisible();
    await orbit(page, 260);
    await panel.getByRole('button', { name: 'Цвет #fbbf24' }).click();
    await drawStroke(page, 0.35, 0.65, 0.6);
    await expect(panel.getByText('изменено: 2')).toBeVisible();

    await panel.getByRole('button', { name: 'Сохранить' }).click();
    await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 60_000 });
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
    await waitForDrawn(page);

    // One version, two targets: the version list groups them.
    const versions = await page.request.get(`${BASE_URL}/api/models/${model.id}/versions`, {
      headers: await apiHeaders(page),
    });
    const body = (await versions.json()) as {
      versions: { version: number; materialCount: number }[];
    };
    expect(body.versions[0].materialCount).toBe(2);

    // The downloaded GLB: material 0's image carries the purple stroke,
    // material 1's image the amber one — and never the other's.
    const glb = readGlb(await download(page, model.id));
    expect(glb.images).toHaveLength(2);
    const first = await colours(glb.images[0]);
    const second = await colours(glb.images[1]);
    // Each image carries exactly its own stroke colour: purple in material 0,
    // amber in material 1 — and nothing of the other one.
    expect(first.purple).toBeGreaterThan(100);
    expect(first.yellow).toBe(0);
    expect(second.yellow).toBeGreaterThan(100);
    expect(second.purple).toBe(0);

    await page.getByRole('button', { name: 'Закончить рисование' }).click();
    // A failed delete would leave rows without objects and the storage audit
    // would report them: assert it instead of cleaning up blindly.
    expect(
      (await page.request.delete(`${BASE_URL}/api/models/${model.id}`, {
        headers: await apiHeaders(page),
      })).status(),
    ).toBe(204);
  });

  test('a shared atlas is split: painting one material leaves the other untouched', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const login = uniqueLogin('paint-shared');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const model = await uploadGlbBuffer(
      page,
      'paint-shared.glb',
      buildMultiMaterialGlb({ sharedAtlas: true }),
    );
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    await openViewer(page, model.id);
    await waitForDrawn(page);
    await page.getByRole('button', { name: 'Рисовать' }).click();
    const panel = page.getByRole('region', { name: 'Панель рисования' });
    await expect(panel).toBeVisible();

    await panel.getByRole('button', { name: 'Цвет #8a2be2' }).click();
    await drawStroke(page, 0.35, 0.65, 0.6);
    await expect(panel.getByText('изменено: 1')).toBeVisible();
    await panel.getByRole('button', { name: 'Сохранить' }).click();
    await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 60_000 });
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
    await waitForDrawn(page);

    const glb = readGlb(await download(page, model.id));
    // The rebuild appended a copy for material 0 and left the original image
    // for material 1: two images, the untouched one still green.
    expect(glb.images).toHaveLength(2);
    const paintedTexture = glb.json.materials?.[0]?.pbrMetallicRoughness?.baseColorTexture?.index ?? 0;
    const otherTexture = glb.json.materials?.[1]?.pbrMetallicRoughness?.baseColorTexture?.index ?? 0;
    expect(paintedTexture).not.toBe(otherTexture);

    const painted = await colours(glb.images[(glb.json.textures?.[paintedTexture]?.source ?? 0)]);
    const untouched = await colours(glb.images[(glb.json.textures?.[otherTexture]?.source ?? 0)]);
    expect(painted.purple).toBeGreaterThan(100);
    expect(untouched.green).toBeGreaterThan(100);
    expect(untouched.purple).toBe(0);

    // A failed delete would leave rows without objects and the storage audit
    // would report them: assert it instead of cleaning up blindly.
    expect(
      (await page.request.delete(`${BASE_URL}/api/models/${model.id}`, {
        headers: await apiHeaders(page),
      })).status(),
    ).toBe(204);
  });

  test('a tiling unwrap is reported and warned about, not silently painted twice', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const login = uniqueLogin('paint-tiled');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const model = await uploadGlbBuffer(
      page,
      'paint-tiled.glb',
      buildMultiMaterialGlb({ tiledUv: true }),
    );
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    // The analysis is stored on the model and comes back in the DTO.
    const detail = await page.request.get(`${BASE_URL}/api/models/${model.id}`, {
      headers: await apiHeaders(page),
    });
    const dto = (await detail.json()) as {
      uvTiled: boolean | null;
      uvOverlap: boolean | null;
      uvOutOfRange: number | null;
    };
    expect(dto.uvTiled).toBe(true);
    expect(dto.uvOutOfRange ?? 0).toBeGreaterThan(0.05);

    // The library card says so before the user opens the paint mode.
    await page.goto('/spa/library');
    await expect(page.getByText(/Повторяющаяся развёртка|Развёртка с перекрытиями/)).toBeVisible({
      timeout: 30_000,
    });

    await openViewer(page, model.id);
    await waitForDrawn(page);
    await page.getByRole('button', { name: 'Рисовать' }).click();
    await expect(
      page.getByRole('region', { name: 'Панель рисования' }).getByText(/развёртка/i),
    ).toBeVisible();

    // A failed delete would leave rows without objects and the storage audit
    // would report them: assert it instead of cleaning up blindly.
    expect(
      (await page.request.delete(`${BASE_URL}/api/models/${model.id}`, {
        headers: await apiHeaders(page),
      })).status(),
    ).toBe(204);
  });
});
