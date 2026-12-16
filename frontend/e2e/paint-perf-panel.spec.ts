import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb } from '../src/test/glbfactory';
import {
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
  waitForTerminalStatus,
} from './helpers';

/**
 * Brush profile panel (step 6.5f).
 *
 * The remaining lag report comes from the user's own laptop, which CI cannot
 * reproduce (no GPU). The panel is the instrument for that: with
 * `?paintDebug=1` it shows the live stages and copies a JSON profile (numbers,
 * user agent, GPU renderer string — no images, no file names, no secrets).
 *
 * This test pins the parts the user is asked to send: the panel appears after a
 * stroke, the JSON parses, and it carries the environment, the stroke shape and
 * the stage timings.
 */
/**
 * Paints on the model: the cube fills only part of the canvas, so a fixed
 * fraction-based drag can leave the silhouette and stamp nothing. The start
 * point is probed with a real click (the controller marks the body with
 * `paint-cursor` only when the ray hits), then the stroke stays around it.
 */
async function drawStroke(page: Page): Promise<void> {
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  const box = (await canvas.boundingBox())!;
  let start: { x: number; y: number } | null = null;
  for (const fy of [0.5, 0.45, 0.55, 0.4, 0.6]) {
    for (const fx of [0.5, 0.45, 0.55, 0.4, 0.6]) {
      const x = box.x + box.width * fx;
      const y = box.y + box.height * fy;
      await page.mouse.move(x, y);
      await page.mouse.down();
      const painting = await page.evaluate(() =>
        document.body.classList.contains('paint-cursor'),
      );
      await page.mouse.up();
      await page.waitForTimeout(30);
      if (painting) {
        start = { x, y };
        break;
      }
    }
    if (start) break;
  }
  expect(start, 'the cube must be under the pointer').not.toBeNull();
  await page.mouse.move(start!.x - 20, start!.y);
  await page.mouse.down();
  for (let step = 1; step <= 20; step += 1) {
    await page.mouse.move(start!.x - 20 + step * 2, start!.y);
  }
  await page.mouse.up();
  await page.waitForTimeout(400);
}

test.describe('brush profile panel (6.5f)', () => {
  test('shows the stages and copies a JSON profile', async ({ page }) => {
    test.setTimeout(180_000);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

    const login = uniqueLogin('paint-perf');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const model = await uploadGlbBuffer(
      page,
      'perf-panel.glb',
      buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true, markerTexture: true }),
    );
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    await page.goto(`/spa/models/${model.id}?paintDebug=1`);
    await waitForDrawn(page);
    await page.getByRole('button', { name: 'Рисовать' }).click();

    const panel = page.getByTestId('paint-perf-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Профиль кисти')).toBeVisible();

    await drawStroke(page);
    await expect(panel.locator('tbody tr').first()).toBeVisible();

    await panel.getByRole('button', { name: 'Скопировать профиль' }).click();
    const text = await page.evaluate(() => navigator.clipboard.readText());
    const profile = JSON.parse(text) as {
      app: string;
      environment: {
        userAgent: string;
        devicePixelRatio: number;
        gpu: { renderer: string; vendor: string; webgl: string };
      };
      model: { id: string; triangleCount: number | null };
      brush: { radiusPx: number };
      stroke: {
        dabs: number;
        discDabs: number;
        texelsPerDab: number;
        queueDepthMax: number;
      };
      frame: { p50: number; p95: number; fps: number; dabMsPerFrame: number };
      latency: { count: number; p95: number };
      stages: Record<string, { count: number; p50: number; p95: number }>;
    };

    console.log(
      `[perf-panel] stroke=${JSON.stringify(profile.stroke)} latency=${JSON.stringify(profile.latency)} frame=${JSON.stringify(profile.frame)} brush=${JSON.stringify(profile.brush)} stages=${Object.keys(profile.stages)}`,
    );
    expect(profile.app).toBe('paint-brush-profile');
    expect(profile.environment.userAgent.length).toBeGreaterThan(10);
    expect(profile.environment.devicePixelRatio).toBeGreaterThan(0);
    expect(typeof profile.environment.gpu.renderer).toBe('string');
    expect(profile.model.id).toBe(model.id);
    // No file names or pixels: the profile is numbers only.
    expect(text).not.toContain('.glb');
    expect(profile.brush.radiusPx).toBeGreaterThan(0);
    expect(profile.stroke.dabs + profile.stroke.discDabs).toBeGreaterThan(0);
    expect(profile.frame.p50).toBeGreaterThan(0);
    expect(profile.latency.count).toBeGreaterThan(0);
    expect(Object.keys(profile.stages).length).toBeGreaterThan(1);
  });
});
