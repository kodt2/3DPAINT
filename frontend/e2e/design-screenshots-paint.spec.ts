import { expect, test, type Page } from '@playwright/test';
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
 * Reference frames for paint slice 1 (step 6.5a, ADR 0010 §14).
 *
 * Written ONLY by the explicit regeneration command (`make screenshots` sets
 * E2E_WRITE_SCREENSHOTS=1); an ordinary run still acts as a render smoke test —
 * the brush panel must appear, the stroke must reach the canvas and a save must
 * come back as "Сохранено".
 *
 * Runs in the `chromium-webgl` project (SwiftShader): without WebGL the viewer
 * shows the "no WebGL" notice instead of the canvas, so the frames would be
 * empty.
 */
const WRITE_CANONICAL_SHOTS = process.env.E2E_WRITE_SCREENSHOTS === '1';

async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(320);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/paint-${name}.png` });
  }
}

async function drawStroke(page: Page) {
  const box = await page.locator('.viewer-canvas-wrap canvas').boundingBox();
  expect(box).not.toBeNull();
  const y = box!.y + box!.height * 0.5;
  const left = box!.x + box!.width * 0.34;
  const right = box!.x + box!.width * 0.66;
  await page.mouse.move(left, y);
  await page.mouse.down();
  for (let x = left; x <= right; x += 8) {
    await page.mouse.move(x, y);
  }
  await page.mouse.up();
}

test.describe('design screenshots paint (slice 1)', () => {
  test('panel, a stroke and the saved version', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 800 });

    const login = uniqueLogin('paint-shots');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const model = await uploadGlbBuffer(
      page,
      'paint-shots.glb',
      // Asymmetric marker texture (step 6.5c): a symmetric cube hides
      // orientation mistakes, and orientation is what the frames document.
      buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true, markerTexture: true }),
    );
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    await openViewer(page, model.id);
    await waitForDrawn(page);
    await page.getByRole('button', { name: 'Рисовать' }).click();

    const panel = page.getByRole('region', { name: 'Панель рисования' });
    await expect(panel).toBeVisible();
    await shot(page, 'panel');

    await panel.getByRole('slider').first().fill('64');
    await panel.getByRole('button', { name: 'Цвет #8a2be2' }).click();
    await drawStroke(page);
    await expect(panel.getByText('Есть несохранённые изменения')).toBeVisible();
    await shot(page, 'stroke');

    await panel.getByRole('button', { name: 'Сохранить' }).click();
    await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 60_000 });
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
    await waitForDrawn(page);
    await shot(page, 'saved');

    await page.request.delete(
      `${process.env.E2E_BASE_URL ?? 'http://localhost:8080'}/api/models/${model.id}`,
      { headers: await apiHeaders(page) },
    );
  });
});
