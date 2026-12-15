import { expect, test } from '@playwright/test';
import { buildMultiMaterialGlb } from '../src/test/glbfactory';
import {
  apiHeaders,
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForTerminalStatus,
} from './helpers';

/**
 * Temporary drawing unwrap (step 6.5d-4a, ADR 0027).
 *
 * The API contract this spec pins:
 *  - POST /api/models/{id}/atlas on a Ready model with a tiled unwrap answers
 *    Pending and is idempotent (a second call returns the SAME atlas);
 *  - Processing builds the unwrap in the background and the atlas becomes
 *    Ready with per-material atlases and metrics;
 *  - the MODEL is untouched: it stays Ready and keeps its own (tiled) UVs —
 *    «Исходная» must never be rewritten by the preparation;
 *  - GET /atlas before the first request is 404 with failureCode
 *    `atlas_missing`.
 */

const ATLAS_TIMEOUT_MS = 180_000;

test.describe('temporary drawing unwrap (6.5d-4a)', () => {
  test('request -> Ready, idempotent, model untouched', async ({ page }) => {
    test.setTimeout(ATLAS_TIMEOUT_MS + 120_000);

    const login = uniqueLogin('atlas');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    // A tiled unwrap is exactly the case the feature exists for.
    const model = await uploadGlbBuffer(
      page,
      'atlas-tiled.glb',
      buildMultiMaterialGlb({ tiledUv: true }),
    );
    expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');

    const headers = await apiHeaders(page);
    const base = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

    const before = await page.request.get(`${base}/api/models/${model.id}`, { headers });
    const beforeBody = await before.json();
    expect(beforeBody.uvTiled).toBe(true);

    // Nothing requested yet: a 404 that says "no atlas", not "no model".
    const missing = await page.request.get(`${base}/api/models/${model.id}/atlas`, { headers });
    expect(missing.status()).toBe(404);
    expect((await missing.json()).failureCode).toBe('atlas_missing');

    const first = await page.request.post(`${base}/api/models/${model.id}/atlas`, { headers });
    expect(first.status()).toBe(200);
    const requested = await first.json();
    expect(requested.atlasVersion).toBe(1);
    expect(requested.status === 'Pending' || requested.status === 'Ready').toBe(true);

    // Idempotent: the same row, never a second build.
    const second = await page.request.post(`${base}/api/models/${model.id}/atlas`, { headers });
    expect(second.status()).toBe(200);
    expect((await second.json()).id).toBe(requested.id);

    // Processing builds it in the background: poll like the UI will.
    let atlas = requested;
    const deadline = Date.now() + ATLAS_TIMEOUT_MS;
    while (atlas.status === 'Pending' && Date.now() < deadline) {
      await page.waitForTimeout(2000);
      const poll = await page.request.get(`${base}/api/models/${model.id}/atlas`, { headers });
      expect(poll.status()).toBe(200);
      atlas = await poll.json();
    }

    expect(atlas.status, JSON.stringify(atlas.failureReason ?? '')).toBe('Ready');
    expect(atlas.targets.length).toBeGreaterThan(0);
    expect(atlas.targets[0].width).toBeGreaterThanOrEqual(1024);
    expect(atlas.metrics.chartCount).toBeGreaterThan(0);
    expect(atlas.metrics.fillRatio).toBeGreaterThan(0);
    expect(atlas.metrics.triangleCount).toBeGreaterThan(0);

    // The model itself is untouched: still Ready, still its own tiled UVs.
    const after = await page.request.get(`${base}/api/models/${model.id}`, { headers });
    const afterBody = await after.json();
    expect(afterBody.status).toBe('Ready');
    expect(afterBody.uvTiled).toBe(true);
    expect(afterBody.hasUv).toBe(true);

    await page.request.delete(`${base}/api/models/${model.id}`, { headers });
  });
});
