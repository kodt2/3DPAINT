import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb, buildHeaderValidCorruptGlb } from '../src/test/glbfactory';
import {
  apiHeaders,
  baseUrl,
  registerViaUi,
  uniqueLogin,
  uploadExpectingProcessingFailure,
  uploadGlbBuffer,
} from './helpers';

/**
 * Step 3c.3 E2E: the 3D viewer screen /spa/models/:id, exercised through
 * the Gateway with a real Chromium WebGL context.
 *
 * Test GLB files are built in memory by src/test/glbfactory.ts (no binary
 * fixtures in the repo). The cube carries a red PBR material so the
 * viewer's pixel probe (data-viewer-drawn) has something that differs from
 * the dark background to detect.
 */

const DRAWN_TIMEOUT = 30_000;

async function openViewer(page: Page, id: string) {
  await page.goto(`/spa/models/${id}`);
}

async function waitForDrawn(page: Page) {
  await expect
    .poll(async () => page.locator('.viewer-canvas-wrap').getAttribute('data-viewer-drawn'), {
      timeout: DRAWN_TIMEOUT,
    })
    .toBe('true');
}

test('the viewer renders a GLB and the info panel reports the real geometry @smoke', async ({ page }) => {
  const login = uniqueLogin('e2e_view');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  const model = await uploadGlbBuffer(page, 'cube.glb', buildCubeGlb({ withMaterial: true }));

  await openViewer(page, model.id);
  await waitForDrawn(page);

  const panel = page.getByRole('complementary', { name: 'Информация о модели' });
  await expect(panel).toBeVisible();
  const row = (label: string) =>
    panel.locator('.viewer-info-list > div').filter({ hasText: label });
  await expect(row('Вершины')).toHaveText('Вершины24');
  await expect(row('Треугольники')).toHaveText('Треугольники12');
  await expect(row('Мешей')).toHaveText('Мешей1');
  await expect(row('Материалов')).toHaveText('Материалов1');
  await expect(row('Текстур')).toHaveText('Текстур0');
  await expect(row('UV')).toHaveText('UVда');
});

test('GPU resources are not leaked when the scene is remounted', async ({ page }) => {
  const login = uniqueLogin('e2e_leak');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  const model = await uploadGlbBuffer(page, 'leak-cube.glb', buildCubeGlb({ withMaterial: true }));

  await openViewer(page, model.id);
  await waitForDrawn(page);
  const first = await page.locator('.viewer-canvas-wrap').getAttribute('data-viewer-geometries');

  await page.goto('/spa/library');
  await expect(page).toHaveURL(/\/spa\/library/);
  await openViewer(page, model.id);
  await waitForDrawn(page);
  const second = await page.locator('.viewer-canvas-wrap').getAttribute('data-viewer-geometries');

  // The renderer.info counter must not grow across visits: the previous
  // scene's buffers were released on unmount.
  expect(Number(second)).toBeLessThanOrEqual(Number(first));
});

test('library <-> viewer navigation is client-side (no full page reload)', async ({
  page,
}) => {
  const login = uniqueLogin('e2e_nav');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  const model = await uploadGlbBuffer(page, 'nav-cube.glb', buildCubeGlb());

  // The list was loaded before the (API) upload, so reload it once to pick up
  // the new model. This is setup (a full load); the client-side assertions
  // below happen afterwards.
  await page.goto('/spa/library');
  await expect(page.locator('.library-open-3d')).toHaveCount(1);

  // A marker on window survives a client-side (pushState) route change but is
  // wiped by a full document load — so it proves the navigation is SPA
  // routing, not a page reload.
  await page.evaluate(() => {
    (window as unknown as Record<string, string>).__spa_nav_marker = 'alive';
  });

  // Library -> viewer via the in-app link (client-side navigation).
  await page.locator('.library-open-3d').first().click();
  await expect(page).toHaveURL(new RegExp(`/spa/models/${model.id}(\\?|$)`));
  await waitForDrawn(page);
  let marker = await page.evaluate(
    () => (window as unknown as Record<string, string>).__spa_nav_marker,
  );
  expect(marker).toBe('alive');

  // Viewer -> library via the in-app link (client-side navigation).
  await page.getByRole('link', { name: '← В библиотеку' }).click();
  await expect(page).toHaveURL(/\/spa\/library/);
  marker = await page.evaluate(
    () => (window as unknown as Record<string, string>).__spa_nav_marker,
  );
  expect(marker).toBe('alive');
});

test('a corrupt file is rejected by the pipeline with the friendly reason', async ({ page }) => {
  const login = uniqueLogin('e2e_badglb');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  // A valid GLB container header but a garbage JSON chunk: since step 6.2 the
  // REAL Processing worker validates the container, so the model fails there
  // (code `corrupt`) instead of reaching the viewer.
  const failed = await uploadExpectingProcessingFailure(
    page,
    'corrupt.glb',
    buildHeaderValidCorruptGlb(),
  );
  expect(failed.status).toBe('Failed');
  expect(failed.code).toBe('corrupt');

  await page.reload();
  const card = page.locator('li.library-card', { hasText: 'corrupt.glb' });
  await expect(card.getByText('Ошибка обработки')).toBeVisible();
  await expect(card.locator('.library-card-failure')).toBeVisible();
  // A corrupt container cannot be fixed by retrying the same bytes.
  await expect(card.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
});

test('another user gets "Модель не найдена" for a foreign model', async ({ page, browser }) => {
  const loginA = uniqueLogin('e2e_view_a');
  await registerViaUi(page, loginA);
  await expect(page).toHaveURL(/\/spa\/library/);
  const model = await uploadGlbBuffer(page, 'foreign.glb', buildCubeGlb());

  const contextB = await browser.newContext();
  const pageB = await contextB.newPage();
  const loginB = uniqueLogin('e2e_view_b');
  await registerViaUi(pageB, loginB);
  await expect(pageB).toHaveURL(/\/spa\/library/);

  await pageB.goto(`/spa/models/${model.id}`);
  await expect(pageB.getByRole('heading', { name: 'Модель не найдена' })).toBeVisible();

  await contextB.close();
});

test('a non-GLB (.stl) upload is rejected by the server', async ({ page }) => {
  const login = uniqueLogin('e2e_stl');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);

  // Step 4.0: the upload whitelist is config-driven (.glb by default) and the
  // Models service rejects other extensions with 400 before anything is stored, so a
  // non-GLB model can no longer reach the viewer through an upload. (The
  // viewer's "preview unavailable" notice is still unit-tested in
  // ViewerPage.test.tsx for models that are not .glb.) Step 5.3: the check
  // happens on the presigned create step (POST /api/models), before any
  // object is uploaded.
  const stl = Buffer.from('solid e2e\nendsolid e2e\n', 'utf8');
  const response = await page.request.post(`${baseUrl}/api/models`, {
    headers: await apiHeaders(page),
    data: {
      name: 'tri.stl',
      fileName: 'tri.stl',
      sizeBytes: stl.byteLength,
      contentType: 'model/stl',
    },
  });
  expect(response.status()).toBe(400);
  const body = (await response.json()) as { detail: string };
  expect(body.detail).toContain('.glb');
});
