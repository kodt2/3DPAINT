import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb } from '../src/test/glbfactory';
import { minimalGlb, openViewer, registerViaUi, uniqueLogin, uploadGlbBuffer, uploadModel, waitForDrawn } from './helpers';

/**
 * Design-system screenshots (step 3c.6, ADR 0022).
 *
 * Regenerates the committed reference shots in docs/screenshots/ (the same
 * files a designer compares against when the theme changes). Two viewports:
 *   desktop 1280x800, mobile 390x844.
 *
 * The shots are deterministic for a fixed Chromium build: background,
 * glass blur and fonts are all local; the only dynamic content is user data
 * created by this spec (unique logins, minimal GLBs).
 */

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };

/**
 * Waits for fonts + layout to settle, then takes the reference shot. The
 * path is relative to the frontend/ working dir (where Playwright runs), so
 * ../ lands in the repository-root docs/screenshots/ next to the existing
 * 3d1-*.png reference shots.
 */
async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `../docs/screenshots/3c6-${name}.png` });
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
    const login = uniqueLogin('shot');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await page.context().clearCookies();
    await page.goto('/spa/login');
    await page.getByLabel('Логин').fill(login);
    await page.getByLabel('Пароль').fill('wrong-password');
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page.getByText('Неверный логин или пароль')).toBeVisible();
    await shot(page, 'login-error-desktop');
  });

  test('desktop: library states, upload error, viewer', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(DESKTOP);

    const login = uniqueLogin('shot');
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
    await page.setInputFiles('input.upload-input', {
      name: 'bad.bin',
      mimeType: 'application/octet-stream',
      buffer: minimalGlb(),
    });
    await expect(page.locator('.upload-item-error-text')).toBeVisible();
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
    await page.getByLabel('Полное имя').fill('Ирина Соколова');
    await page.getByLabel('Дата рождения').fill('1995-01-15');
    await page.getByLabel('Логин').fill('demo_user');
    await page.getByLabel('Пароль').fill('demo-pass-123');
    await shot(page, 'register-filled-mobile');
  });

  test('mobile: library states and viewer', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(MOBILE);

    const login = uniqueLogin('shot');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    await shot(page, 'library-empty-mobile');

    const { name } = await uploadModel(page, 'shot-mobile.glb');
    await page.reload();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await shot(page, 'library-with-models-mobile');

    const cube = await uploadGlbBuffer(page, 'shot-cube-mobile.glb', buildCubeGlb({ withMaterial: true }));
    await openViewer(page, cube.id);
    await waitForDrawn(page);
    await shot(page, 'viewer-mobile');
  });
});
