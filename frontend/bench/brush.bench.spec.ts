import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb } from '../src/test/glbfactory';
import {
  openViewer,
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
  waitForTerminalStatus,
} from '../e2e/helpers';

/**
 * Brush latency bench (step 6.5e).
 *
 * Measures the whole path pointermove → handler → raycast → rasterise → canvas
 * → texture upload → frame, from inside the page (`src/features/paint/perf.ts`),
 * driven by a real Chromium in this harness.
 *
 * What is measured and where: Playwright's Chromium, headless by default. In
 * this environment WebGL runs on **SwiftShader** (CPU rasteriser), which is
 * several times slower than a real GPU for both `gl.render` and texture
 * uploads; the numbers are therefore a conservative bound, and the
 * *relative* change between commits is the meaningful part. Run
 * `BENCH_HEADED=1 npm run bench:brush` for a headed window.
 *
 * Thresholds are SOFT and documented: p95 latency must stay under twice the
 * recorded baseline (a regression guard, not a frame-perfect assertion — CI
 * machines differ by more than that). The table is always printed.
 */

interface StageSummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
  total: number;
}

interface PerfSnapshot {
  enabled: boolean;
  frames: number;
  frameP50: number;
  frameP95: number;
  longFrames: number;
  stages: Record<string, StageSummary>;
  counters: Record<string, number>;
  latencyP50: number;
  latencyP95: number;
  latencyMax: number;
  latencyCount: number;
}

interface Scenario {
  name: string;
  /** Baselines recorded on this machine (see ADR 0010 поправка 6.5e). */
  baseline: { latencyP95: number; fps: number } | null;
  brushSize: number;
}

/**
 * Measured 2026-12-15 (headless Chromium + SwiftShader, 1024² canvases, 32 px
 * brush, ADR 0010 поправка 6.5e). The guard is 2x the measured p95: a real
 * regression (the whole-canvas upload was 55.7 ms/frame on a cube) is far
 * outside it, while CI noise is not.
 */
const SCENARIOS: Scenario[] = [
  { name: 'cube-1024-medium', baseline: { latencyP95: 25, fps: 45 }, brushSize: 32 },
  { name: 'mario-1024-medium', baseline: { latencyP95: 25, fps: 45 }, brushSize: 32 },
  // SwiftShader rasterises 195k triangles at ~130 ms per frame; the CPU path
  // is ~6 ms. On a real GPU this frame is a few milliseconds, so the baseline
  // is a regression guard for THIS environment, not a product target.
  { name: 'spiderman-1024-medium', baseline: { latencyP95: 160, fps: 8 }, brushSize: 32 },
];

const FIXTURES = resolve(process.cwd(), '..', '.tmp', 'fixtures');
const RESULTS = resolve(process.cwd(), '..', '.tmp', 'bench-brush.json');

function fixture(name: string): Buffer | null {
  const path = resolve(FIXTURES, name);
  return existsSync(path) ? readFileSync(path) : null;
}

/** Uploads a model and waits until Processing is done. */
async function prepare(page: Page, name: string, glb: Buffer): Promise<string> {
  const model = await uploadGlbBuffer(page, name, glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  const status = await waitForTerminalStatus(page, model.id);
  expect(status, `${name} must process`).toBe('Ready');
  return model.id;
}

/**
 * A deterministic drag: 60 steps of 6 px across the middle of the canvas,
 * each step awaited, so Chromium delivers one pointermove per step (with
 * coalescing where it lags — which is exactly what a real mouse does).
 */
/**
 * Finds a point on the model: the camera framing differs per model, and a drag
 * that starts off the silhouette paints nothing (the controller only starts a
 * stroke on a hit). Probes the centre first, then a ring.
 */
async function findPaintablePoint(page: Page): Promise<{ x: number; y: number }> {
  const box = (await page.locator('.viewer-canvas-wrap canvas').boundingBox())!;
  const candidates: { x: number; y: number }[] = [];
  for (const fy of [0.5, 0.45, 0.55, 0.35, 0.65]) {
    for (const fx of [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65]) {
      candidates.push({ x: box.x + box.width * fx, y: box.y + box.height * fy });
    }
  }
  for (const point of candidates) {
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    const painting = await page.evaluate(() => document.body.classList.contains('paint-cursor'));
    await page.mouse.up();
    await page.waitForTimeout(30);
    if (painting) return point;
  }
  throw new Error('no point on the canvas starts a stroke — is the model visible in paint mode?');
}

/** True when a click at this point starts a stroke (the model is under it). */
async function paintable(page: Page, x: number, y: number): Promise<boolean> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  const painting = await page.evaluate(() => document.body.classList.contains('paint-cursor'));
  await page.mouse.up();
  return painting;
}

async function drag(page: Page, brushSize: number): Promise<void> {
  const box = (await page.locator('.viewer-canvas-wrap canvas').boundingBox())!;
  const start = await findPaintablePoint(page);
  // Longest horizontal run through the start point that stays on the model, so
  // the stroke is not interrupted (a gap means several short strokes and a
  // meaningless average).
  let left = start.x;
  let right = start.x;
  for (let x = start.x - 8; x >= box.x + 8 && (await paintable(page, x, start.y)); x -= 8) {
    left = x;
  }
  for (let x = start.x + 8; x <= box.x + box.width - 8 && (await paintable(page, x, start.y)); x += 8) {
    right = x;
  }
  const y = start.y;

  await page.evaluate(() => {
    (window as unknown as { __paintPerf?: { reset(): void } }).__paintPerf?.reset();
  });
  await page.mouse.move(left, y);
  await page.mouse.down();
  const steps = 60;
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.move(left + ((right - left) * step) / steps, y);
  }
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(brushSize).toBeGreaterThan(0);
}

function format(snapshot: PerfSnapshot): string {
  const rows = Object.entries(snapshot.stages)
    .filter(([, value]) => value.count > 0)
    .map(([name, value]) => ({
      stage: name,
      calls: value.count,
      p50: value.p50,
      p95: value.p95,
      max: value.max,
    }));
  const counters = Object.entries(snapshot.counters)
    .map(([name, value]) => `${name}=${value}`)
    .join(' ');
  const lines = [
    'stage          calls     p50     p95     max',
    ...rows.map(
      (row) =>
        `${row.stage.padEnd(12)} ${String(row.calls).padStart(6)} ${String(row.p50).padStart(7)} ${String(row.p95).padStart(7)} ${String(row.max).padStart(7)}`,
    ),
    `latency pointermove→frame  p50=${snapshot.latencyP50} p95=${snapshot.latencyP95} max=${snapshot.latencyMax} (n=${snapshot.latencyCount})`,
    `frame interval             p50=${snapshot.frameP50} p95=${snapshot.frameP95} longFrames=${snapshot.longFrames} frames=${snapshot.frames}`,
    `counters: ${counters}`,
  ];
  return lines.join('\n');
}

test.describe('brush latency bench (6.5e)', () => {
  test('measures the whole pointer→frame path', async ({ page }) => {
    test.setTimeout(600_000);
    const results: Record<string, unknown>[] = [];

    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('[paintPerf]')) console.log(text);
    });

    const login = uniqueLogin('bench-brush');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const models: { scenario: Scenario; id: string }[] = [];
    const cube = buildCubeGlb({
      withUv: true,
      withMaterial: true,
      embeddedTexture: true,
      markerTexture: true,
    });
    models.push({
      scenario: SCENARIOS[0]!,
      id: await prepare(page, 'bench-cube.glb', Buffer.from(cube)),
    });
    for (const scenario of SCENARIOS.slice(1)) {
      const name = scenario.name.startsWith('mario') ? 'mario.glb' : 'spiderman.glb';
      const glb = fixture(name);
      if (!glb) {
        console.log(`[bench] ${name} not found in ${FIXTURES} — scenario skipped`);
        continue;
      }
      models.push({ scenario, id: await prepare(page, name, glb) });
    }

    const only = process.env.BENCH_ONLY;
    for (const { scenario, id } of models) {
      if (only && !scenario.name.includes(only)) continue;
      await page.goto(`/spa/models/${id}?paintDebug=1`);
      await waitForDrawn(page);
      await page.getByRole('button', { name: 'Рисовать' }).click();
      await page.waitForTimeout(500);

      await drag(page, scenario.brushSize);

      const snapshot = (await page.evaluate(() => {
        const api = (window as unknown as { __paintPerf?: { snapshot(): unknown } }).__paintPerf;
        return api ? api.snapshot() : null;
      })) as PerfSnapshot | null;

      const where = await page.evaluate(() => ({
        search: window.location.search,
        local: (() => {
          try {
            return window.localStorage.getItem('paintDebug');
          } catch {
            return 'blocked';
          }
        })(),
      }));
      expect(snapshot, `paintDebug must be enabled (${JSON.stringify(where)})`).not.toBeNull();
      expect(snapshot!.latencyCount, 'the drag must produce pointer events').toBeGreaterThan(5);

      console.log(`\n=== ${scenario.name} ===\n${format(snapshot!)}`);
      const fps = snapshot!.frameP50 > 0 ? 1000 / snapshot!.frameP50 : 0;
      results.push({
        scenario: scenario.name,
        latencyP95: snapshot!.latencyP95,
        latencyP50: snapshot!.latencyP50,
        fps: Math.round(fps * 10) / 10,
        stageP95: Object.fromEntries(
          Object.entries(snapshot!.stages)
            .filter(([, value]) => value.count > 0)
            .map(([name, value]) => [name, value.p95]),
        ),
        counters: snapshot!.counters,
      });

      if (scenario.baseline) {
        // Soft guard: twice the recorded baseline (machine variance + CI load).
        expect(
          snapshot!.latencyP95,
          `${scenario.name}: p95 latency must stay under 2x the baseline`,
        ).toBeLessThan(scenario.baseline.latencyP95 * 2);
      }
    }

    mkdirSync(dirname(RESULTS), { recursive: true });
    writeFileSync(RESULTS, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
    console.log(`\n[bench] raw results: ${RESULTS}`);

    expect(results.length).toBeGreaterThan(0);
  });
});
