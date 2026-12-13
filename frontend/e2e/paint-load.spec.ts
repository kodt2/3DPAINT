import { expect, test, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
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
 * Paint load run (step 6.5a acceptance): N sequential saves on one model and
 * the numbers the ADR promises — PNG size and the time from "Сохранить" until
 * the model is Ready again (upload + queue + GLB rebuild + preview render).
 *
 * Not part of the regular suite: 20 round trips take minutes. Enable explicitly
 * and pick the texture size (the cube's own baseColor image decides the
 * working resolution of the brush canvas):
 *
 *   E2E_PAINT_LOAD=1 E2E_PAINT_SIZE=1024 E2E_PAINT_SAVES=20 \
 *     npx playwright test e2e/paint-load.spec.ts --project=chromium
 *
 * The JSON report lands in .tmp/paint-load-<size>.json (gitignored) and the
 * summary is printed, so the numbers can be quoted in the ADR as measured.
 */
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const SIZE = Number(process.env.E2E_PAINT_SIZE ?? 1024);
const SAVES = Number(process.env.E2E_PAINT_SAVES ?? 20);

interface Sample {
  version: number;
  pngBytes: number;
  /** "Сохранить" click -> "Сохранено" (create + upload + complete). */
  saveMs: number;
  /** "Сохранено" -> model Ready again (rebuild + preview render). */
  rebuildMs: number;
  totalMs: number;
}

function stats(values: number[]): { min: number; median: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
  return { min: sorted[0], median, max: sorted[sorted.length - 1] };
}

/** Draws one short stroke, moved a little on every iteration. */
async function drawStroke(page: Page, iteration: number) {
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  const y = box!.y + box!.height * (0.35 + 0.02 * (iteration % 15));
  const left = box!.x + box!.width * 0.3;
  const right = box!.x + box!.width * 0.7;
  await page.mouse.move(left, y);
  await page.mouse.down();
  for (let x = left; x <= right; x += 8) {
    await page.mouse.move(x, y);
  }
  await page.mouse.up();
}

/** Size of the PNG stored for a version (presigned download, no service hop). */
async function textureBytes(page: Page, modelId: string, version: number): Promise<number> {
  const headers = await apiHeaders(page);
  const response = await page.request.get(
    `${BASE_URL}/api/models/${modelId}/textures/${version}/download-url`,
    { headers },
  );
  expect(response.ok()).toBe(true);
  const { url } = (await response.json()) as { url: string };
  const object = await page.request.get(url);
  expect(object.ok()).toBe(true);
  return (await object.body()).byteLength;
}

test.describe('paint load run', () => {
  test.skip(!process.env.E2E_PAINT_LOAD, 'load run: set E2E_PAINT_LOAD=1 to enable');

  test('sequential saves: PNG size and rebuild time', async ({ page }) => {
    test.setTimeout(45 * 60_000);

    // A load run must fail with a clear message instead of waiting for the
    // (deliberately huge) test timeout if the viewer gets stuck.
    page.setDefaultTimeout(60_000);

    // TD-54: stage timings of the save flow (png-encode / create / upload /
    // complete) come from the app itself, one console line per stage.
    const collectTimings = process.env.E2E_PAINT_TIMINGS === '1';
    const stages: { stage: string; ms: number; iteration?: number }[] = [];
    let iteration = 0;
    if (collectTimings) {
      await page.addInitScript(() => window.localStorage.setItem('paint-timings', '1'));
      page.on('console', (message) => {
        const match = /^\[paint-timing\] (\S+) (\d+)/.exec(message.text());
        if (match) {
          stages.push({ stage: match[1], ms: Number(match[2]), iteration: iteration || undefined });
        }
      });
    }

    const login = uniqueLogin('paint-load');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    // A cube whose own texture is SIZE x SIZE: the brush canvas follows the
    // model's resolution instead of the 1024 default.
    const model = await uploadGlbBuffer(
      page,
      `paint-load-${SIZE}.glb`,
      buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true, textureSize: SIZE }),
    );
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    await openViewer(page, model.id);
    await waitForDrawn(page);
    await page.getByRole('button', { name: 'Рисовать' }).click();

    const panel = page.getByRole('region', { name: 'Панель рисования' });
    await expect(panel).toBeVisible();
    // A wide brush: the same area in every save, so PNG sizes stay comparable.
    await panel.getByRole('slider').first().fill('48');

    // The brush presets (BRUSH_PRESETS): every iteration paints with a
    // different colour through the real panel control.
    const colours = ['#8a2be2', '#00f0ff', '#ff7b9f', '#fbbf24', '#7cf4ca', '#f1f4ff', '#0d0d12'];
    const samples: Sample[] = [];

    for (let i = 1; i <= SAVES; i += 1) {
      const colour = colours[(i - 1) % colours.length];
      iteration = i;
      console.log(`save ${i}/${SAVES}: colour ${colour}`);
      await panel
        .getByRole('button', { name: `Цвет ${colour}` })
        .click();

      await drawStroke(page, i);
      const viewerError = page.locator('.viewer-error');
      if ((await viewerError.count()) > 0) {
        console.log(`save ${i}/${SAVES}: viewer overlay: ${await viewerError.innerText()}`);
      }
      await expect(panel.getByText('Есть несохранённые изменения')).toBeVisible();

      const started = Date.now();
      await panel.getByRole('button', { name: 'Сохранить' }).click();
      await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 120_000 });
      const saved = Date.now();

      expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
      const ready = Date.now();

      const versions = await page.request.get(`${BASE_URL}/api/models/${model.id}/textures`, {
        headers: await apiHeaders(page),
      });
      const list = (await versions.json()) as { version: number; status: string }[];
      expect(list[0].version).toBe(i);
      expect(list[0].status).toBe('Applied');
      const pngBytes = await textureBytes(page, model.id, i);

      samples.push({
        version: i,
        pngBytes,
        saveMs: saved - started,
        rebuildMs: ready - saved,
        totalMs: ready - started,
      });
      console.log(
        `save ${i}/${SAVES}: png=${(pngBytes / 1024).toFixed(0)} KiB ` +
          `save=${saved - started} ms rebuild=${ready - saved} ms total=${ready - started} ms`,
      );
    }

    const report = {
      size: SIZE,
      saves: SAVES,
      stages: collectTimings
        ? Object.fromEntries(
            [...new Set(stages.map((s) => s.stage))].map((stage) => {
              const values = stages.filter((s) => s.stage === stage).map((s) => s.ms);
              return [stage, stats(values)];
            }),
          )
        : undefined,
      stagesRaw: collectTimings ? stages : undefined,
      pngBytes: stats(samples.map((s) => s.pngBytes)),
      saveMs: stats(samples.map((s) => s.saveMs)),
      rebuildMs: stats(samples.map((s) => s.rebuildMs)),
      totalMs: stats(samples.map((s) => s.totalMs)),
      samples,
    };
    writeFileSync(`../.tmp/paint-load-${SIZE}.json`, JSON.stringify(report, null, 2));
    console.log(`PAINT-LOAD ${SIZE}x${SIZE}: ${JSON.stringify(report)}`);

    // Every save must have produced a real PNG of the working resolution.
    for (const sample of samples) {
      expect(sample.pngBytes).toBeGreaterThan(1024);
    }

    // Clean up the model (and its versions) so the stand's storage audit stays
    // meaningful when this run is followed by `make acceptance`.
    await page.request.delete(`${BASE_URL}/api/models/${model.id}`, {
      headers: await apiHeaders(page),
    });
  });
});
