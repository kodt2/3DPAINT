import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb, buildLargeGlb } from '../src/test/glbfactory';
import {
  authFace,
  corruptGlb,
  createPendingModel,
  minimalGlb,
  openViewer,
  registerViaUi,
  uniqueLogin,
  uploadExpectingFailed,
  uploadGlbBuffer,
  uploadModel,
  waitForDrawn,
} from './helpers';

/**
 * Design-system screenshots (step 3c.6, ADR 0022).
 *
 * Regenerates the committed reference shots in docs/screenshots/ (the same
 * files a designer compares against when the theme changes). Two viewports:
 *   desktop 1280x800, mobile 390x844.
 *
 * Covered screens/states: login (+ error), register (+ filled), library
 * (empty / with models / with a Failed card), upload queue (in-progress /
 * error), viewer (ready / loading / parse error / context loss),
 * "Модель не найдена", SPA 404. Transient states are made deterministic by
 * holding the S3 response with a Playwright route (loading overlay, upload
 * progress) or forced through the public WebGL lose-context API.
 *
 * The shots are deterministic for a fixed Chromium build: background,
 * glass blur and fonts are all local; the only dynamic content is user data
 * created by this spec (unique logins, minimal GLBs).
 *
 * docs/screenshots/ holds the canonical tracked shots and is written ONLY by
 * the explicit regeneration command (`npm run screenshots` / `make
 * screenshots`, which set E2E_WRITE_SCREENSHOTS=1 and run this spec alone).
 * Regular e2e runs still execute the spec (it doubles as a render smoke
 * test) but never touch the tracked files, so `make e2e` leaves
 * `git status` clean.
 */

const WRITE_CANONICAL_SHOTS = process.env.E2E_WRITE_SCREENSHOTS === '1';

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };

/**
 * Waits for fonts + layout to settle, then takes the reference shot. The
 * path is relative to the frontend/ working dir (where Playwright runs), so
 * ../ lands in the repository-root docs/screenshots/ next to the existing
 * 3d1-*.png reference shots. Writes only when E2E_WRITE_SCREENSHOTS=1 (the
 * explicit `npm run screenshots` / `make screenshots` command); otherwise
 * the wait still runs (render stability) and the file is left untouched.
 */
async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/3c6-${name}.png`, caret: 'hide' });
  }
}

/** Same as shot(), but for the 3c.7b-2 library-shell reference set. */
async function shot7b2(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/3c7b2-${name}.png`, caret: 'hide' });
  }
}

test.describe('design screenshots', () => {
  test('desktop: login, register, login error', async ({ page }) => {
    await page.setViewportSize(DESKTOP);

    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await shot(page, 'login-desktop');

    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await shot(page, 'register-desktop');

    // Wrong password: the ProblemDetails message under the form.
    const login = uniqueLogin('shot-login');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await page.context().clearCookies();
    await page.goto('/spa/login');
    const loginFace = authFace(page, 'login');
    await loginFace.getByLabel('Логин').fill(login);
    await loginFace.getByLabel('Пароль').fill('wrong-password');
    await loginFace.getByRole('button', { name: 'Войти' }).click();
    await expect(page.getByText('Неверный логин или пароль')).toBeVisible();
    await shot(page, 'login-error-desktop');

    // Mid-flip frame (3c.7b-1): stretch the flip transition to 2 s and
    // capture the card in flight. Measured on the e2e Chromium (stretched
    // 2000 ms, easing cubic-bezier(0.25, 0.8, 0.25, 1)): 350 ms after the
    // click the card is at ~94 deg, 600 ms at ~143 deg; shot() adds a ~300 ms
    // settle, so 240 ms lands the capture at ~540 ms => ~135-140 deg — the
    // back face (register) clearly receding in perspective, not edge-on and
    // not settled. The frame is a design reference (angle window ~120-160
    // deg under run-to-run jitter), not a pixel assertion.
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await page.addStyleTag({
      content: '[data-auth-flip].is-ready { transition-duration: 2000ms !important; }',
    });
    await page.getByRole('link', { name: 'Регистрация' }).click();
    await page.waitForTimeout(240);
    await shot(page, 'login-flip-mid-desktop');
    await page.waitForTimeout(1900); // let the flip settle
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('style')).forEach((s) => {
        if (s.textContent?.includes('2000ms')) s.remove();
      }),
    );
  });

  test('desktop: library states, upload error, viewer', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-library');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    await shot(page, 'library-empty-desktop');

    const { name } = await uploadModel(page, 'shot.glb');
    await page.reload();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await shot(page, 'library-with-models-desktop');

    // Delete-with-confirmation state.
    await page.getByRole('button', { name: 'Удалить' }).click();
    await expect(page.getByText('Удалить модель?')).toBeVisible();
    await shot(page, 'delete-confirm-desktop');
    await page.getByRole('button', { name: 'Отмена' }).click();

    // Upload error state: the server rejects a non-GLB extension on create.
    // 3c.7b-3: the queue lives in the drawer — open it before feeding files.
    await page.locator('.sidebar-upload-trigger').click();
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    await page.setInputFiles('input.upload-input', {
      name: 'bad.bin',
      mimeType: 'application/octet-stream',
      buffer: minimalGlb(),
    });
    await expect(page.locator('.upload-row-error-text')).toBeVisible();
    await shot(page, 'upload-error-desktop');

    // Re-upload a real cube: the empty minimalGlb never triggers the drawn
    // flag (no geometry differs from the background), so the viewer shot
    // would hang on waitForDrawn.
    const cube = await uploadGlbBuffer(page, 'shot-cube.glb', buildCubeGlb({ withMaterial: true }));
    await openViewer(page, cube.id);
    await waitForDrawn(page);
    await shot(page, 'viewer-desktop');
  });

  test('mobile: login, register, filled form', async ({ page }) => {
    await page.setViewportSize(MOBILE);

    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await shot(page, 'login-mobile');

    await page.goto('/spa/register');
    const registerFace = authFace(page, 'register');
    await registerFace.getByLabel('Полное имя').fill('Ирина Соколова');
    await registerFace.getByLabel('Дата рождения').fill('1995-01-15');
    await registerFace.getByLabel('Логин').fill('demo_user');
    await registerFace.getByLabel('Пароль').fill('demo-pass-123');
    await shot(page, 'register-filled-mobile');
  });

  test('mobile: library states and viewer', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(MOBILE);

    const login = uniqueLogin('shot-404');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    await shot(page, 'library-empty-mobile');

    const { name } = await uploadModel(page, 'shot-mobile.glb');
    await page.reload();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await shot(page, 'library-with-models-mobile');

    const cube = await uploadGlbBuffer(
      page,
      'shot-cube-mobile.glb',
      buildCubeGlb({ withMaterial: true }),
    );
    await openViewer(page, cube.id);
    await waitForDrawn(page);
    await shot(page, 'viewer-mobile');
  });

  test('spa 404 (desktop + mobile)', async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/definitely-missing');
    await expect(page.getByRole('heading', { name: 'Страница не найдена' })).toBeVisible();
    await shot(page, 'spa-404-desktop');

    await page.setViewportSize(MOBILE);
    await expect(page.getByRole('heading', { name: 'Страница не найдена' })).toBeVisible();
    await shot(page, 'spa-404-mobile');
  });

  test('model not found (viewer, unknown id)', async ({ page }) => {
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-mobile');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    await page.goto('/spa/models/00000000-0000-4000-8000-000000000000');
    await expect(page.getByRole('heading', { name: 'Модель не найдена' })).toBeVisible();
    await shot(page, 'model-not-found-desktop');
  });

  test('library with a Failed card + viewer parse error', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-failed');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const { name } = await uploadModel(page, 'shot-ready.glb');
    const failed = await uploadExpectingFailed(page, 'shot-corrupt.glb', corruptGlb());

    await page.reload();
    await expect(page.getByRole('heading', { name: name })).toBeVisible();
    // A failed model has no server thumbnail (the object is deleted on
    // failure): the client-side placeholder shows the file name instead.
    await expect(
      page.locator('.library-card:has(.library-card-status-failed) svg text'),
    ).toHaveText(['GLB', 'shot-corrupt.glb']);
    await expect(page.getByText('Ошибка обработки')).toBeVisible();
    await shot(page, 'library-failed-desktop');

    await openViewer(page, failed.id);
    await expect(page.locator('.viewer-error')).toBeVisible();
    await shot(page, 'viewer-error-desktop');
  });

  test('viewer loading overlay (S3 response held)', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-loading');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const cube = await uploadGlbBuffer(
      page,
      'shot-loading.glb',
      buildCubeGlb({ withMaterial: true }),
    );

    // Hold the S3 object response so the loading overlay stays up and the
    // shot is deterministic.
    await page.route('**/userdata/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      await route.continue();
    });
    await openViewer(page, cube.id);
    await expect(page.locator('.viewer-loading')).toBeVisible();
    await shot(page, 'viewer-loading-desktop');
    await page.unroute('**/userdata/**');
    await waitForDrawn(page);
  });

  test('webgl context loss overlay', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-webgl');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const cube = await uploadGlbBuffer(
      page,
      'shot-ctxloss.glb',
      buildCubeGlb({ withMaterial: true }),
    );
    await openViewer(page, cube.id);
    await waitForDrawn(page);

    // Force the loss through the standard lose-context extension; the
    // viewer's webglcontextlost handler must show the overlay.
    await page.evaluate(() => {
      const canvas = document.querySelector('.viewer-canvas-wrap canvas');
      const gl = (canvas?.getContext('webgl2') ?? canvas?.getContext('webgl')) as unknown as {
        getExtension: (name: string) => { loseContext: () => void } | null;
      } | null;
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    });
    await expect(page.getByText('Контекст WebGL потерян.')).toBeVisible();
    await shot(page, 'viewer-context-lost-desktop');
  });

  test('3c7b2: library shell — empty, all statuses, error, drawer', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-7b2');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    await shot7b2(page, 'library-empty-desktop');

    // The requested model set: one Ready, one Pending, one Failed and a
    // very long name without spaces (Ready) to stress the card layout.
    await uploadModel(page, '7b2-ready.glb');
    await createPendingModel(page, '7b2-pending.glb');
    await uploadExpectingFailed(page, '7b2-failed.glb', corruptGlb());
    await uploadModel(
      page,
      'extremely-long-file-name-without-any-spaces-whatsoever-for-layout-stress-testing.glb',
    );

    await page.reload();
    // Two Ready models (7b2-ready.glb + the long name) carry the badge.
    await expect(page.getByText('Готово')).toHaveCount(2);
    await expect(page.getByText('Ожидание загрузки')).toBeVisible();
    await expect(page.getByText('Ошибка обработки')).toBeVisible();
    await shot7b2(page, 'library-models-desktop');

    // List error state: the list endpoint answers 500.
    await page.route('**/api/models*', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/problem+json',
        body: JSON.stringify({ title: 'Internal Server Error', status: 500 }),
      }),
    );
    await page.reload();
    // React Query retries the list fetch three times (~7 s of backoff)
    // before the error state renders.
    await expect(page.getByText('Не удалось загрузить')).toBeVisible({ timeout: 30_000 });
    await shot7b2(page, 'library-error-desktop');
    await page.unroute('**/api/models*');

    // Mobile: the same models and the open drawer.
    await page.setViewportSize(MOBILE);
    await page.reload();
    await expect(page.getByText('Ошибка обработки')).toBeVisible();
    await shot7b2(page, 'library-models-mobile');

    await page.getByRole('button', { name: 'Открыть меню' }).click();
    await expect(page.locator('#app-sidebar')).toHaveAttribute('role', 'dialog');
    await shot7b2(page, 'library-drawer-open-mobile');
  });

  test('upload queue: in-progress item (PUT held)', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-progress');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    // Hold the presigned PUT so the item stays in the uploading state.
    await page.route('**/userdata/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 6000));
      await route.continue();
    });
    // 3c.7b-3: the queue lives in the drawer — open it before feeding files.
    await page.locator('.sidebar-upload-trigger').click();
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    await page.setInputFiles('input.upload-input', {
      name: 'shot-progress.glb',
      mimeType: 'model/gltf-binary',
      buffer: minimalGlb(),
    });
    await expect(page.locator('.upload-row')).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 800));
    await shot(page, 'upload-progress-desktop');
    await page.unroute('**/userdata/**');
    await expect(
      page.getByRole('region', { name: 'Загрузка моделей' }).getByText('Готово', { exact: true }),
    ).toBeVisible();
  });
});

/** Canonical frame helper for the 3c.7b-3 upload drawer set. */
async function shot7b3(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/3c7b3-${name}.png`, caret: 'hide' });
  }
}

/**
 * Upload drawer canonical frames (step 3c.7b-3, P6): empty drawer, a queue
 * covering the visible stages, the mobile bottom sheet and the global
 * file-drag overlay. The uploading rows are frozen by holding the presigned
 * PUT (the same technique as the 3c6 upload-progress frame), so the frames
 * are deterministic for a fixed Chromium build.
 */
test.describe('upload drawer screenshots (3c7b3)', () => {
  test('3c7b3: empty drawer, queue in every stage, mobile sheet, drag overlay', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot-7b3');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();

    const pick = (name: string, buffer: Buffer) =>
      page.setInputFiles('input.upload-input', {
        name,
        mimeType: 'model/gltf-binary',
        buffer,
      });

    // 1. Empty drawer (desktop: the right column).
    await page.locator('.sidebar-upload-trigger').click();
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    await shot7b3(page, 'drawer-empty-desktop');

    // 2. A finished row, then a failed one (both upload at full speed).
    await pick('7b3-done.glb', Buffer.from(buildCubeGlb()));
    await expect(page.getByText('Готово').first()).toBeVisible();
    await pick('7b3-error.glb', Buffer.from(corruptGlb()));
    // Step 6.1: the reason is also on the Failed card, so scope to the queue.
    await expect(
      page.getByRole('region', { name: 'Загрузка моделей' }).getByText(/Файл не является GLB/),
    ).toBeVisible({ timeout: 30_000 });

    // 3. Freeze the PUT: two rows in flight, two waiting in the queue.
    await page.route('**/userdata/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      await route.continue();
    });
    const big = Buffer.from(buildLargeGlb({ vertexCount: 1_000_000, triangleCount: 800_000 }));
    await pick('7b3-uploading-a.glb', big);
    await pick('7b3-uploading-b.glb', big);
    await pick('7b3-queued-a.glb', big);
    await pick('7b3-queued-b.glb', big);
    await expect(page.getByRole('progressbar').first()).toBeVisible();
    await shot7b3(page, 'drawer-queue-desktop');

    // 4. Mobile: the very same queue in the bottom sheet.
    await page.setViewportSize(MOBILE);
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    await shot7b3(page, 'drawer-queue-mobile');

    // 5. Global drag overlay over the whole window.
    await page.setViewportSize(DESKTOP);
    const dataTransfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([1])], 'overlay.glb', { type: 'model/gltf-binary' }));
      return dt;
    });
    await page.dispatchEvent('.app-content', 'dragenter', { dataTransfer });
    await expect(page.getByText('Отпустите файлы, чтобы загрузить')).toBeVisible();
    await shot7b3(page, 'drag-overlay-desktop');

    await page.unroute('**/userdata/**');
  });
});
