import { expect, test, type Page } from '@playwright/test';

/**
 * Reference frames for the auth scene/format polish (step 3c.7b-4a): every
 * material stage of the live scene plus the form states the step touches.
 *
 * Captured in the `chromium-webgl` project (SwiftShader). The prefix can be
 * overridden with E2E_SCREENSHOT_PREFIX, which is how the before/after pair for
 * this step was produced (`3c7b4a-before-*` with the code from 3c.7b-4,
 * `3c7b4a-*` after the polish) — the comparison lives in
 * docs/screenshots/3c7b4a-before-after.md and docs/design/compare.html.
 *
 * docs/screenshots/ is written ONLY by the explicit regeneration command
 * (`make screenshots` sets E2E_WRITE_SCREENSHOTS=1).
 */
const WRITE_CANONICAL_SHOTS = process.env.E2E_WRITE_SCREENSHOTS === '1';
const PREFIX = process.env.E2E_SCREENSHOT_PREFIX ?? '3c7b4a';

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };

declare global {
  interface Window {
    __authSceneQualityOverride?: { degradedFps?: number; staticFps?: number };
  }
}

async function relaxQualityFloors(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__authSceneQualityOverride = { degradedFps: -1, staticFps: -1 };
  });
}

async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/${PREFIX}-${name}.png` });
  }
}

async function waitForLiveScene(page: Page) {
  await page.waitForSelector('[data-auth-scene-canvas][data-auth-scene-live="true"]', {
    timeout: 30_000,
  });
  await page.waitForTimeout(600);
}

test.describe('design screenshots 3c7b4a (scene polish)', () => {
  test('every material stage of the live scene', async ({ page }) => {
    await relaxQualityFloors(page);
    await page.setViewportSize(DESKTOP);

    await page.goto('/spa/login');
    await waitForLiveScene(page);
    await shot(page, 'login-metal-desktop');

    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await waitForLiveScene(page);
    const face = page.locator('[data-auth-face="register"]');
    const fields = ['Полное имя', 'Дата рождения', 'Логин', 'Пароль'];
    for (let filled = 0; filled <= 4; filled += 1) {
      if (filled > 0) {
        await face
          .getByLabel(fields[filled - 1])
          .fill(filled === 2 ? '1990-01-01' : `значение-${filled}`);
      }
      await page.waitForTimeout(650);
      await shot(page, `register-stage${filled}-desktop`);
    }
  });

  test('date field, field errors, password strength, submit label', async ({ page }) => {
    await relaxQualityFloors(page);
    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await waitForLiveScene(page);

    const face = page.locator('[data-auth-face="register"]');
    await face.getByLabel('Полное имя').fill('Иван Иванов');
    await face.getByLabel('Дата рождения').fill('1990-01-01');
    await face.getByLabel('Логин').fill('polish-probe');
    await face.getByLabel('Пароль').fill('СложныйПароль1');
    await shot(page, 'register-form-filled-desktop');

    // The strength indicator lives under the password field.
    await shot(page, 'password-strength-good-desktop');
    await face.getByLabel('Пароль').fill('короткий');
    await page.waitForTimeout(150);
    await shot(page, 'password-strength-short-desktop');
  });

  test('mobile: effects switch in the scene corner', async ({ page }) => {
    await relaxQualityFloors(page);
    await page.setViewportSize(MOBILE);
    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await waitForLiveScene(page);
    await shot(page, 'register-mobile');
  });
});
