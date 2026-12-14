import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { buildCubeGlb } from '../src/test/glbfactory';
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
 * Paint slice 1 end to end (step 6.5a, ADR 0010): draw a stroke on a cube with
 * UVs, save it, let Processing rebuild the GLB and assert the preview really
 * contains the painted colour; then the version history and the version
 * conflict; and a model without UVs where the button must stay disabled.
 */
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

/** A cube with UVs and an embedded baseColor image — what the brush needs. */
function paintableCube(): ArrayBuffer {
  return buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true });
}

/**
 * The same cube with an ASYMMETRIC texture (grey quadrants + a black corner):
 * a symmetric white texture hides orientation mistakes (TD-56), this one does
 * not, and a non-grey stroke is unambiguous in every assertion below.
 */
function markerCube(): ArrayBuffer {
  return buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true, markerTexture: true });
}

/**
 * Element screenshots capture everything painted over the element, and the
 * brush panel sits on top of the canvas (its cyan slider/preset would count as
 * "paint"). Hide the panel for the shot, then restore it.
 */
async function shotWithoutPanel(page: Page): Promise<Buffer> {
  // A CSS locator, not a role locator: role locators are visibility-aware, so
  // the restore call would hang on the element this helper just hid.
  const panel = page.locator('.paint-panel');
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  await canvas.waitFor({ state: 'visible', timeout: 120_000 });
  // The panel may already be unmounted (the version selector is only usable
  // after leaving paint mode, 6.5c-2), so hiding it is best-effort.
  const hasPanel = (await panel.count()) > 0;
  if (hasPanel) {
    await panel.evaluate((element) => {
      (element as HTMLElement).style.visibility = 'hidden';
    });
  }
  try {
    return await canvas.screenshot();
  } finally {
    if (hasPanel) {
      await panel.evaluate((element) => {
        (element as HTMLElement).style.visibility = '';
      });
    }
  }
}

/** Counts pixels of the cyan brush colour in a PNG screenshot. */
async function cyanPixels(buffer: Buffer): Promise<number> {
  const { data } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 1] > 150 && data[i + 2] > 150 && data[i] < 120) count += 1;
  }
  return count;
}

/** PNG inside a GLB (first image), decoded, counting cyan pixels. */
async function cyanInGlb(glb: Buffer): Promise<{ images: number; cyan: number }> {
  // Container: 12-byte header, then chunks [length][type][payload].
  let offset = 12;
  let json: { images?: { bufferView?: number }[]; bufferViews?: { byteOffset?: number; byteLength?: number }[] } = {};
  let bin = Buffer.alloc(0);
  while (offset + 8 <= glb.length) {
    const length = glb.readUInt32LE(offset);
    const type = glb.readUInt32LE(offset + 4);
    const payload = glb.subarray(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(payload.toString('utf8'));
    if (type === 0x004e4942) bin = payload;
    offset += 8 + length;
  }

  let cyan = 0;
  for (const image of json.images ?? []) {
    const view = json.bufferViews?.[image.bufferView ?? -1];
    if (!view || view.byteOffset === undefined || view.byteLength === undefined) continue;
    const png = bin.subarray(view.byteOffset, view.byteOffset + view.byteLength);
    cyan += await cyanPixels(png);
  }

  return { images: (json.images ?? []).length, cyan };
}

/**
 * Colour statistics of a preview image: the averages of the model's pixels, the
 * number of strongly-red ones and the *red dominance* (r - max(g, b)).
 *
 * The dominance is the metric that actually moves: the original cube is a lit
 * white surface whose red channel is already high (~180), so painting it red
 * makes the average RED CHANNEL go DOWN, not up. What changes is that red wins
 * over green/blue, which is exactly what "the preview contains the painted
 * colour" means.
 */
async function previewColour(
  page: Page,
  url: string,
): Promise<{ red: number; green: number; blue: number; redness: number; redPixels: number }> {
  const response = await page.request.get(url);
  expect(response.ok()).toBe(true);
  const buffer = Buffer.from(await response.body());
  const { data } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  let red = 0;
  let green = 0;
  let blue = 0;
  let dominance = 0;
  let count = 0;
  let redPixels = 0;
  for (let i = 0; i < data.length; i += 4) {
    // The viewer background is #0d0d12: skip it, keep the model's pixels.
    const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    if (lum < 40) continue;
    red += data[i];
    green += data[i + 1];
    blue += data[i + 2];
    dominance += data[i] - Math.max(data[i + 1], data[i + 2]);
    count += 1;
    if (data[i] > 140 && data[i] - data[i + 1] > 40 && data[i] - data[i + 2] > 40) {
      redPixels += 1;
    }
  }

  return count === 0
    ? { red: 0, green: 0, blue: 0, redness: 0, redPixels: 0 }
    : {
        red: Math.round(red / count),
        green: Math.round(green / count),
        blue: Math.round(blue / count),
        redness: Math.round(dominance / count),
        redPixels,
      };
}

async function openPaintedViewer(page: Page, modelId: string) {
  await openViewer(page, modelId);
  await waitForDrawn(page);
}

/**
 * Draws three wide horizontal strokes across the model. The stroke has to be a
 * sizeable share of one face: a hairline is a few hundred texels out of a
 * million, which is invisible in a 512x512 preview even though it is in the GLB.
 */
async function drawStrokes(page: Page) {
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  const left = box!.x + box!.width * 0.25;
  const right = box!.x + box!.width * 0.75;
  const top = box!.y + box!.height * 0.26;
  const bottom = box!.y + box!.height * 0.74;

  // Five bands across the two front faces: a small stroke is a few hundred
  // texels out of a million and moves the average colour of a 512x512 preview
  // by less than a unit, which makes the assertion below flaky rather than
  // meaningful.
  for (let row = 0; row <= 4; row += 1) {
    const y = top + ((bottom - top) * row) / 4;
    await page.mouse.move(left, y);
    await page.mouse.down();
    for (let x = left; x <= right; x += 6) {
      await page.mouse.move(x, y);
    }
    await page.mouse.up();
  }
}

test.describe('paint slice 1', () => {
  // TD-53 regression: the test below used to be `test.fixme` because the
  // saved PNG was white. Two independent defects produced that symptom:
  //  1) the surface was re-created by an effect and its `dispose()` reset the
  //     shared canvas to 1x1 (fixed in surface.ts/usePaint.ts — the surface is
  //     created once per session, dispose keeps the canvas, the export flushes
  //     the pending dirty rect);
  //  2) the *test* set the brush colour through a raw `input.value` write, which
  //     React's controlled input ignores — the stroke was saved in the default
  //     purple (#8a2be2), so "red pixels" was 0 even though the paint was there.
  //     The colour is now set through the native setter below, exactly as a real
  //     user edit reaches React.
  test('draw, save, rebuild: the preview contains the painted colour @https', async ({ page }) => {
    const login = uniqueLogin('paint');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const model = await uploadGlbBuffer(page, 'paint-cube.glb', paintableCube());
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    const detailBefore = await page.request.get(`${BASE_URL}/api/models/${model.id}`, {
      headers: await apiHeaders(page),
    });
    const before = await detailBefore.json();
    expect(before.hasUv).toBe(true);
    const beforePreview = await previewColour(page, before.thumbnailUrl);

    await openPaintedViewer(page, model.id);

    // The button is enabled for a Ready model with UVs.
    const paintButton = page.getByRole('button', { name: 'Рисовать' });
    await expect(paintButton).toBeEnabled();
    await paintButton.click();

    const panel = page.getByRole('region', { name: 'Панель рисования' });
    await expect(panel).toBeVisible();

    // Bright red so the preview comparison is unambiguous. A controlled React
    // input ignores a plain `input.value = ...`: the native setter updates the
    // tracker React compares against, so the `input` event really commits.
    await panel.getByLabel('Цвет кисти').evaluate((input: HTMLInputElement) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, '#ff0000');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(panel.getByLabel('Цвет кисти')).toHaveValue('#ff0000');

    // A wide brush, so the stroke covers a visible part of the face.
    const size = panel.getByRole('slider').first();
    await size.fill('64');
    await drawStrokes(page);
    await expect(panel.getByText('Есть несохранённые изменения')).toBeVisible();

    await panel.getByRole('button', { name: 'Сохранить' }).click();
    await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 30_000 });

    // Processing rebuilds the GLB: the model goes back to Ready.
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    // Version list: v1, current.
    const versions = await page.request.get(`${BASE_URL}/api/models/${model.id}/textures`, {
      headers: await apiHeaders(page),
    });
    const list = await versions.json();
    expect(list).toHaveLength(1);
    expect(list[0].version).toBe(1);
    expect(list[0].status).toBe('Applied');

    // The rebuilt preview must be visibly redder than the original one.
    const detailAfter = await page.request.get(`${BASE_URL}/api/models/${model.id}`, {
      headers: await apiHeaders(page),
    });
    const after = await detailAfter.json();
    const afterPreview = await previewColour(page, after.thumbnailUrl);
    // The painted stroke must be visible: thousands of red pixels where there
    // were none before, and a red-dominant model instead of a neutral one.
    expect(beforePreview.redPixels).toBe(0);
    expect(beforePreview.redness).toBeLessThan(5);
    expect(afterPreview.redPixels).toBeGreaterThan(20);
    expect(afterPreview.redness - beforePreview.redness).toBeGreaterThan(20);
  });

  test('versions: the latest view shows the paint, «Исходная» is clean, the download is the rebuilt GLB @https', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const login = uniqueLogin('paint-versions');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    // Asymmetric texture: the painter's stroke is the only cyan thing in the
    // scene, on the model and in the exported texture.
    const model = await uploadGlbBuffer(page, 'paint-marker.glb', markerCube());
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    await openPaintedViewer(page, model.id);
    await page.getByRole('button', { name: 'Рисовать' }).click();
    const panel = page.getByRole('region', { name: 'Панель рисования' });
    await expect(panel).toBeVisible();

    await panel.getByRole('button', { name: 'Цвет #00f0ff' }).click();
    await panel.getByRole('slider').first().fill('64');
    await drawStrokes(page);
    await expect(panel.getByText('Есть несохранённые изменения')).toBeVisible();

    await panel.getByRole('button', { name: 'Сохранить' }).click();
    await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 30_000 });

    // The viewer must NOT reload the stale GLB: it shows «Обрабатывается…»
    // and swaps the rebuilt model in only after Ready (TD-59).
    //
    // The canvas legitimately UNMOUNTS during the GLB swap, so waiting for it
    // with the default 5 s expect timeout is a race on a loaded host: wait for
    // it to come back instead (the pixel polls below do the real waiting).
    const canvas = page.locator('.viewer-canvas-wrap canvas');
    await canvas.waitFor({ state: 'visible', timeout: 120_000 });
    await expect(page.getByText(/Обрабатывается…/)).toBeHidden({ timeout: 120_000 });
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
    await waitForDrawn(page);
    await expect(page.getByLabel('Версия модели')).toHaveValue('latest');
    // The version is pinned while painting (6.5c-2), so leave the mode before
    // walking the versions: that is exactly what a user does.
    await page.getByRole('button', { name: 'Закончить рисование' }).click();
    await expect(page.getByLabel('Версия модели')).toBeEnabled();

    const painted = await cyanPixels(await shotWithoutPanel(page));
    expect(painted).toBeGreaterThan(200);

    // «Исходная»: the untouched upload — the stroke is gone.
    await page.getByLabel('Версия модели').selectOption('original');
    await expect(page).toHaveURL(/v=original/);
    await waitForDrawn(page);
    await expect
      .poll(async () => cyanPixels(await shotWithoutPanel(page)), { timeout: 60_000 })
      .toBeLessThan(20);

    // Back via the URL: the browser history is not flooded (replace) and the
    // painted version comes back.
    await page.getByLabel('Версия модели').selectOption('latest');
    await waitForDrawn(page);
    await expect
      .poll(async () => cyanPixels(await shotWithoutPanel(page)), { timeout: 60_000 })
      .toBeGreaterThan(200);

    // The download is the PROCESSED GLB with the paint baked into the texture.
    const headers = await apiHeaders(page);
    const response = await page.request.get(`${BASE_URL}/api/models/${model.id}/download?version=latest`, {
      headers,
    });
    expect(response.ok()).toBe(true);
    expect(response.headers()['content-disposition'] ?? '').toContain('.glb');
    const glb = Buffer.from(await response.body());
    expect(glb.subarray(0, 4).toString('ascii')).toBe('glTF');
    const inside = await cyanInGlb(glb);
    expect(inside.images).toBeGreaterThan(0);
    expect(inside.cyan).toBeGreaterThan(200);

    // The original file is the upload, not the painted model.
    const original = await page.request.get(
      `${BASE_URL}/api/models/${model.id}/download?version=original&target=original`,
      { headers },
    );
    expect(original.ok()).toBe(true);
    expect(original.headers()['content-disposition'] ?? '').toContain('.glb');
  });

  test('a stale baseVersion is refused with the current version', async ({ page }) => {
    const login = uniqueLogin('paint-conflict');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    const model = await uploadGlbBuffer(page, 'paint-conflict.glb', paintableCube());
    await waitForTerminalStatus(page, model.id);

    const headers = await apiHeaders(page);
    // Version 1 (pretend an earlier tab saved it): the row is Pending, which is
    // enough for the baseVersion arbitration to see a non-zero current version.
    const created = await page.request.post(`${BASE_URL}/api/models/${model.id}/textures`, {
      headers,
      // Step 6.5c-3: a save names material targets, not a single size.
      data: { baseVersion: 0, targets: [{ materialIndex: 0, width: 32, height: 32 }] },
    });
    expect(created.status()).toBe(201);

    // A second tab still believes it starts from 0.
    const stale = await page.request.post(`${BASE_URL}/api/models/${model.id}/textures`, {
      headers,
      data: { baseVersion: 0, targets: [{ materialIndex: 0, width: 32, height: 32 }] },
    });
    expect(stale.status()).toBe(409);
    const problem = await stale.json();
    expect(problem.failureCode).toBe('texture_version_conflict');
    expect(problem.currentVersion).toBe(1);
  });

  test('a model without UVs cannot be painted', async ({ page }) => {
    const login = uniqueLogin('paint-nouv');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    const model = await uploadGlbBuffer(
      page,
      'no-uv.glb',
      buildCubeGlb({ withUv: false, withMaterial: true }),
    );
    await waitForTerminalStatus(page, model.id);

    await openPaintedViewer(page, model.id);
    const paintButton = page.getByRole('button', { name: 'Рисовать' });
    await expect(paintButton).toBeDisabled();
    await expect(paintButton).toHaveAttribute('title', /UV/);
  });
});
