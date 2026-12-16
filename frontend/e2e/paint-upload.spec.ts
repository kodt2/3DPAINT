import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { buildCubeGlb } from '../src/test/glbfactory';
import {
  openViewer,
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
  waitForTerminalStatus,
} from './helpers';

/**
 * Partial texture upload must equal a full upload (step 6.5e).
 *
 * The brush used to re-upload the WHOLE canvas on every frame
 * (`texture.needsUpdate`), 4 MB at 1024² — measured 55.7 ms per frame even on a
 * trivial cube. It now copies only the dirty rectangle with
 * `renderer.copyTextureToTexture` once per frame, which is fast but easy to get
 * wrong (a flipped or offset patch paints the wrong texels while the engine,
 * the export and every unit test still look right).
 *
 * This test paints the SAME stroke twice, once with `?paintFullUpload=1` (the
 * old whole-canvas path, kept as a debug escape hatch) and once with the
 * partial upload, and compares the two screenshots pixel by pixel. Any offset,
 * flip or stale region shows up as a large difference.
 */

const STROKE = { fromRatio: 0.3, toRatio: 0.7, yRatio: 0.5, steps: 40 };

async function paintStroke(page: Page): Promise<void> {
  const box = (await page.locator('.viewer-canvas-wrap canvas').boundingBox())!;
  const y = box.y + box.height * STROKE.yRatio;
  const left = box.x + box.width * STROKE.fromRatio;
  const right = box.x + box.width * STROKE.toRatio;
  await page.mouse.move(left, y);
  await page.mouse.down();
  for (let step = 1; step <= STROKE.steps; step += 1) {
    await page.mouse.move(left + ((right - left) * step) / STROKE.steps, y);
  }
  await page.mouse.up();
  await page.waitForTimeout(400);
}

/** Screenshot of the canvas with the panel hidden (its sliders are cyan too). */
async function canvasShot(page: Page): Promise<Buffer> {
  const panel = page.locator('.paint-panel');
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  await canvas.waitFor({ state: 'visible', timeout: 120_000 });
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

async function strokeShot(page: Page, modelId: string, search: string): Promise<Buffer> {
  await page.goto(`/spa/models/${modelId}${search}`);
  await waitForDrawn(page);
  await page.getByRole('button', { name: 'Рисовать' }).click();
  await page.waitForTimeout(500);
  await paintStroke(page);
  return canvasShot(page);
}

function raw(buffer: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  return sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true }).then((result) => ({
    data: result.data,
    width: result.info.width,
    height: result.info.height,
  }));
}

test.describe('brush texture upload (6.5e)', () => {
  test('a partial upload paints exactly what a full upload paints', async ({ page }) => {
    test.setTimeout(180_000);
    const login = uniqueLogin('paint-upload');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const glb = buildCubeGlb({
      withUv: true,
      withMaterial: true,
      embeddedTexture: true,
      markerTexture: true,
    });
    const first = await uploadGlbBuffer(page, 'upload-full.glb', glb);
    const second = await uploadGlbBuffer(page, 'upload-partial.glb', glb);
    for (const model of [first, second]) {
      expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
    }

    // The full-upload path first, so a failure of the fast path cannot be
    // excused by "nothing was painted at all".
    const fullShot = await strokeShot(page, first.id, '?paintDebug=1&paintFullUpload=1');
    const partialShot = await strokeShot(page, second.id, '?paintDebug=1');

    const full = await raw(fullShot);
    const partial = await raw(partialShot);
    expect(full.width).toBe(partial.width);
    expect(full.height).toBe(partial.height);

    let paintedFull = 0;
    let differing = 0;
    for (let index = 0; index < full.data.length; index += 4) {
      // The cyan brush colour (same test as paint.spec.ts).
      const isCyan =
        full.data[index + 1]! > 150 && full.data[index + 2]! > 150 && full.data[index]! < 120;
      if (isCyan) paintedFull += 1;
      for (let channel = 0; channel < 3; channel += 1) {
        if (Math.abs(full.data[index + channel]! - partial.data[index + channel]!) > 12) {
          differing += 1;
          break;
        }
      }
    }

    expect(paintedFull).toBeGreaterThan(500);
    // Anti-aliasing/lighting jitter between two page loads is a few hundred
    // pixels at most; a wrong upload region is thousands.
    const ratio = differing / (full.data.length / 4);
    expect(ratio, `differing pixels: ${differing} of ${full.data.length / 4}`).toBeLessThan(0.01);
  });
});
