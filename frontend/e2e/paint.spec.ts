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
  test('draw, save, rebuild: the preview contains the painted colour', async ({ page }) => {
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
      data: { baseVersion: 0, width: 32, height: 32 },
    });
    expect(created.status()).toBe(201);

    // A second tab still believes it starts from 0.
    const stale = await page.request.post(`${BASE_URL}/api/models/${model.id}/textures`, {
      headers,
      data: { baseVersion: 0, width: 32, height: 32 },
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
