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

/** Average colour of the non-background pixels of a preview image. */
async function previewColour(page: Page, url: string): Promise<{ red: number; green: number; blue: number }> {
  const response = await page.request.get(url);
  expect(response.ok()).toBe(true);
  const buffer = Buffer.from(await response.body());
  const { data } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  let red = 0;
  let green = 0;
  let blue = 0;
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    // The viewer background is #0d0d12: skip it, keep the model's pixels.
    const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    if (lum < 40) continue;
    red += data[i];
    green += data[i + 1];
    blue += data[i + 2];
    count += 1;
  }

  return count === 0
    ? { red: 0, green: 0, blue: 0 }
    : { red: Math.round(red / count), green: Math.round(green / count), blue: Math.round(blue / count) };
}

async function openPaintedViewer(page: Page, modelId: string) {
  await openViewer(page, modelId);
  await waitForDrawn(page);
}

/** Draws a horizontal stroke across the middle of the canvas. */
async function drawStroke(page: Page) {
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const y = box!.y + box!.height / 2;
  const from = box!.x + box!.width * 0.42;
  const to = box!.x + box!.width * 0.58;

  await page.mouse.move(from, y);
  await page.mouse.down();
  for (let x = from; x <= to; x += 10) {
    await page.mouse.move(x, y);
  }
  await page.mouse.up();
}

test.describe('paint slice 1', () => {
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

    // Bright red so the preview comparison is unambiguous.
    await panel.getByLabel('Цвет кисти').evaluate((input: HTMLInputElement) => {
      input.value = '#ff0000';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await drawStroke(page);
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
    expect(afterPreview.red - beforePreview.red).toBeGreaterThan(25);
    expect(afterPreview.red).toBeGreaterThan(afterPreview.green);
  });

  test('a stale baseVersion is refused with the current version', async ({ page }) => {
    const login = uniqueLogin('paint-conflict');
    await registerViaUi(page, login);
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
