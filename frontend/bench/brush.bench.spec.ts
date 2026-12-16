import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb } from '../src/test/glbfactory';
import {
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
  waitForTerminalStatus,
} from '../e2e/helpers';

/**
 * Brush latency bench (step 6.5e, extended in 6.5f).
 *
 * Measures the whole path pointermove → handler → raycast → shapecast →
 * rasterise → canvas → texture upload → frame, from inside the page
 * (`src/features/paint/perf.ts`), driven by a real Chromium.
 *
 * Step 6.5f adds the dimension the user actually complained about: BRUSH SIZE.
 * The cost of a dab grows with the brush area (radius²), so the same stroke is
 * replayed at several radii and the table shows where a frame exceeds the
 * 16 ms budget and where a single dab exceeds 8 ms.
 *
 * Environment: Playwright's Chromium; WebGL runs on **SwiftShader** here (no
 * GPU), which is several times slower than the user's laptop. Absolute numbers
 * are therefore a conservative bound and the *scaling* is the meaningful part;
 * the human-side numbers come from the in-app profile panel
 * (`?paintDebug=1` → «Скопировать профиль»). `BENCH_HEADED=1` runs a headed
 * window when one is available.
 *
 * `BENCH_RADII=16,32,64` / `BENCH_ONLY=mario` / `BENCH_DSF=0.5` narrow a run.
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

interface ModelSpec {
  key: string;
  file: string | null;
}

const MODELS: ModelSpec[] = [
  { key: 'cube', file: null },
  { key: 'mario', file: 'mario.glb' },
  { key: 'spiderman', file: 'spiderman.glb' },
];

/** Screen-space brush RADIUS in CSS px (the panel shows the diameter). */
const RADII = (process.env.BENCH_RADII ?? '16,32,64,128,256')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);

const FIXTURES = resolve(process.cwd(), '..', '.tmp', 'fixtures');
const RESULTS = resolve(process.cwd(), '..', '.tmp', 'bench-brush.json');

/** Frame budget for a pointer move: 60 fps minus a little room for the browser. */
const FRAME_BUDGET_MS = 16.7;
/** Budget for all dabs of ONE frame (step 6.5f target). */
const DAB_BUDGET_MS = 8;

function fixture(name: string): Buffer | null {
  const path = resolve(FIXTURES, name);
  return existsSync(path) ? readFileSync(path) : null;
}

async function prepare(page: Page, name: string, glb: Buffer): Promise<string> {
  const model = await uploadGlbBuffer(
    page,
    name,
    glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength),
  );
  const status = await waitForTerminalStatus(page, model.id);
  expect(status, `${name} must process`).toBe('Ready');
  return model.id;
}

/**
 * Sets the brush radius through the real slider.
 *
 * The panel caps the slider at 64 (a 128 px diameter); the bench has to reach
 * larger radii to show the scaling, so it raises the `max` attribute first.
 * React reads `event.target.value`, so the state follows.
 */
async function setBrushRadius(page: Page, radiusPx: number): Promise<void> {
  const slider = page.locator('.paint-panel input[type="range"]').first();
  await slider.waitFor({ state: 'visible', timeout: 60_000 });
  await slider.evaluate((element, value) => {
    const input = element as HTMLInputElement;
    input.max = String(Math.max(Number(input.max), value));
    // React tracks the last value it wrote and skips an `input` event that does
    // not change it, so the value must be set through the NATIVE setter
    // (setting `.value` directly leaves React's tracker stale).
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    setter?.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, radiusPx);
  // The panel shows the DIAMETER, so the label is the check that the state took.
  await expect(page.locator('.paint-panel .paint-field output').first()).toHaveText(
    `${radiusPx * 2} px`,
  );
}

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

async function paintable(page: Page, x: number, y: number): Promise<boolean> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  const painting = await page.evaluate(() => document.body.classList.contains('paint-cursor'));
  await page.mouse.up();
  return painting;
}

async function drag(page: Page): Promise<void> {
  const box = (await page.locator('.viewer-canvas-wrap canvas').boundingBox())!;
  const start = await findPaintablePoint(page);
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
}

interface Row {
  model: string;
  radius: number;
  gpu: boolean;
  dabs: number;
  texelsPerDab: number;
  candidatesPerDab: number;
  dirtyPxPerDab: number;
  uploadPxPerDab: number;
  shapecastP95: number;
  rasteriseP50: number;
  rasteriseP95: number;
  engineP95: number;
  flushP95: number;
  uploadP95: number;
  dabMsPerFrame: number;
  latencyP95: number;
  frameP50: number;
  frameP95: number;
  fps: number;
  postStrokeFrameMs: number;
  overFrameBudget: boolean;
  overDabBudget: boolean;
}

function summarise(model: string, radius: number, snapshot: PerfSnapshot): Row {
  const counters = snapshot.counters;
  const dabs = counters.dabs ?? 0;
  const stage = (name: string) => snapshot.stages[name] ?? { count: 0, p50: 0, p95: 0, max: 0, total: 0 };
  const dabStages = ['raycast', 'shapecast', 'rasterise', 'engine', 'flush', 'upload'];
  const dabTotal = dabStages.reduce((sum, name) => sum + stage(name).total, 0);
  const frames = Math.max(1, snapshot.frames);
  return {
    model,
    radius,
    gpu: process.env.BENCH_GPU === '1',
    dabs,
    texelsPerDab: dabs > 0 ? Math.round((counters.texels ?? 0) / dabs) : 0,
    candidatesPerDab: dabs > 0 ? Math.round((counters.candidates ?? 0) / dabs) : 0,
    dirtyPxPerDab: dabs > 0 ? Math.round((counters.dirtyPx ?? 0) / dabs) : 0,
    uploadPxPerDab: dabs > 0 ? Math.round((counters.uploadPx ?? 0) / dabs) : 0,
    shapecastP95: stage('shapecast').p95,
    rasteriseP50: stage('rasterise').p50,
    rasteriseP95: stage('rasterise').p95,
    engineP95: stage('engine').p95,
    flushP95: stage('flush').p95,
    uploadP95: stage('upload').p95,
    dabMsPerFrame: Math.round((dabTotal / frames) * 100) / 100,
    latencyP95: snapshot.latencyP95,
    frameP50: snapshot.frameP50,
    frameP95: snapshot.frameP95,
    fps: snapshot.frameP50 > 0 ? Math.round((1000 / snapshot.frameP50) * 10) / 10 : 0,
    postStrokeFrameMs: Math.round((counters.postStrokeFrameMs ?? 0) * 10) / 10,
    overFrameBudget: dabTotal / frames > FRAME_BUDGET_MS,
    overDabBudget: stage('rasterise').p95 > DAB_BUDGET_MS,
  };
}

function table(rows: Row[]): string {
  const header = [
    'model'.padEnd(10),
    'gpu'.padStart(5),
    'radius'.padStart(6),
    'dabs'.padStart(5),
    'texels/dab'.padStart(11),
    'cand/dab'.padStart(9),
    'dirtyPx/dab'.padStart(12),
    'upPx/dab'.padStart(9),
    'raster p50/p95'.padStart(15),
    'shapecast p95'.padStart(13),
    'dabMs/frame'.padStart(12),
    'latency p95'.padStart(11),
    'frame p50/p95'.padStart(15),
    'fps'.padStart(6),
    'afterStroke'.padStart(12),
  ].join(' ');
  const body = rows.map((row) =>
    [
      row.model.padEnd(10),
      (row.gpu ? 'gpu' : 'cpu').padStart(5),
      String(row.radius).padStart(6),
      String(row.dabs).padStart(5),
      String(row.texelsPerDab).padStart(11),
      String(row.candidatesPerDab).padStart(9),
      String(row.dirtyPxPerDab).padStart(12),
      String(row.uploadPxPerDab).padStart(9),
      `${row.rasteriseP50}/${row.rasteriseP95}`.padStart(15),
      String(row.shapecastP95).padStart(13),
      `${row.dabMsPerFrame}${row.overFrameBudget ? ' !' : ''}`.padStart(12),
      String(row.latencyP95).padStart(11),
      `${row.frameP50}/${row.frameP95}`.padStart(15),
      String(row.fps).padStart(6),
      String(row.postStrokeFrameMs).padStart(12),
    ].join(' '),
  );
  return [header, ...body].join('\n');
}

test.describe('brush latency bench (6.5e/6.5f)', () => {
  test('measures the whole pointer→frame path across brush radii', async ({ page }) => {
    test.setTimeout(1_200_000);
    const rows: Row[] = [];
    const only = process.env.BENCH_ONLY;

    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('[paintPerf]')) console.log(text);
    });

    const login = uniqueLogin('bench-brush');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    for (const model of MODELS) {
      if (only && !model.key.includes(only)) continue;
      let id: string;
      if (model.file === null) {
        id = await prepare(
          page,
          'bench-cube.glb',
          Buffer.from(
            buildCubeGlb({
              withUv: true,
              withMaterial: true,
              embeddedTexture: true,
              markerTexture: true,
            }),
          ),
        );
      } else {
        const glb = fixture(model.file);
        if (!glb) {
          console.log(`[bench] ${model.file} not found in ${FIXTURES} — model skipped`);
          continue;
        }
        id = await prepare(page, model.file, glb);
      }

      const gpu = process.env.BENCH_GPU === '1' ? '&paintGpu=1' : '';
      await page.goto(`/spa/models/${id}?paintDebug=1${gpu}`);
      await waitForDrawn(page);
      await page.getByRole('button', { name: 'Рисовать' }).click();
      await page.waitForTimeout(500);

      for (const radius of RADII) {
        await setBrushRadius(page, radius);
        await drag(page);
        const snapshot = (await page.evaluate(() => {
          const api = (window as unknown as { __paintPerf?: { snapshot(): unknown } }).__paintPerf;
          return api ? api.snapshot() : null;
        })) as PerfSnapshot | null;
        expect(snapshot, 'paintDebug must be enabled in the viewer URL').not.toBeNull();
        expect(snapshot!.latencyCount, `radius ${radius} must produce pointer events`)
          .toBeGreaterThan(3);

        const row = summarise(model.key, radius, snapshot!);
        console.log(
          `[bench] raw counters r=${radius}: ${JSON.stringify(snapshot!.counters)} ` +
            `stages=${JSON.stringify(snapshot!.stages)}`,
        );
        rows.push(row);
        console.log(
          `\n[bench] ${model.key} r=${radius}: dabs=${row.dabs} texels/dab=${row.texelsPerDab} ` +
            `dabMs/frame=${row.dabMsPerFrame} raster p95=${row.rasteriseP95} latency p95=${row.latencyP95} ` +
            `frame p50=${row.frameP50} fps=${row.fps}`,
        );
      }

      // Undo the strokes of this model so the next one starts from a clean,
      // identically lit canvas (the drag itself is deterministic).
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(200);
    }

    console.log(`\n=== brush radius scaling (${new Date().toISOString()}) ===\n${table(rows)}`);
    console.log(
      `\nframe budget ${FRAME_BUDGET_MS} ms for ALL dabs of a frame; "!" marks the rows over it; ` +
        `single-dab budget ${DAB_BUDGET_MS} ms (rasterise p95).`,
    );

    mkdirSync(dirname(RESULTS), { recursive: true });
    writeFileSync(
      RESULTS,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          frameBudgetMs: FRAME_BUDGET_MS,
          dabBudgetMs: DAB_BUDGET_MS,
          rows,
        },
        null,
        2,
      ),
    );
    console.log(`\n[bench] raw results: ${RESULTS}`);

    expect(rows.length).toBeGreaterThan(0);
  });
});
