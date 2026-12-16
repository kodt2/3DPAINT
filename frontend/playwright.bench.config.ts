import { defineConfig, devices } from '@playwright/test';

/**
 * Brush latency bench (step 6.5e). Separate from `e2e/` on purpose: it uploads
 * real 20 MB models, drags for seconds and its thresholds are soft, so it must
 * never gate a regular run. `npm run bench:brush`.
 *
 * Needs a running stand (like e2e): E2E_BASE_URL, default http://localhost:18080.
 */
export default defineConfig({
  testDir: './bench',
  timeout: 600_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['line']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:18080',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 800 },
    // BENCH_DSF=0.5 answers "is the frame fill-bound or geometry-bound?" — the
    // renderer's cost scales with pixels only in the first case.
    deviceScaleFactor: Number(process.env.BENCH_DSF ?? '1'),
  },
});
