import { expect, test, type Page } from '@playwright/test';

/**
 * Reference frames for the auth scene layout (step 3c.7b-4b).
 *
 * The layout now follows docs/screenshots/legacy/legacy-auth-login-1280.png:
 * a large object in the upper half of the visual column and the hero copy
 * pinned to the very bottom (28 px). The frames are written ONLY by the
 * explicit regeneration command (`make screenshots` sets
 * E2E_WRITE_SCREENSHOTS=1); ordinary runs still act as a render smoke test.
 *
 * Captured in the `chromium-webgl` project (SwiftShader) so the object is
 * actually drawn in every frame.
 */
const WRITE_CANONICAL_SHOTS = process.env.E2E_WRITE_SCREENSHOTS === '1';

const DESKTOP = { width: 1280, height: 800 };
const TABLE = { width: 1024, height: 768 };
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
  await page.waitForTimeout(320);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/3c7b4b-${name}.png` });
  }
}

async function waitForLiveScene(page: Page) {
  await page.waitForSelector('[data-auth-scene-canvas][data-auth-scene-live="true"]', {
    timeout: 30_000,
  });
  await page.waitForTimeout(700);
}

test.describe('design screenshots 3c7b4b (auth scene layout)', () => {
  test('login and register on desktop, tablet and phone', async ({ page }) => {
    await relaxQualityFloors(page);

    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/login');
    await waitForLiveScene(page);
    await shot(page, 'login-desktop');

    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await waitForLiveScene(page);
    await shot(page, 'register-desktop');

    await page.setViewportSize(TABLE);
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await waitForLiveScene(page);
    await shot(page, 'login-tablet');

    await page.setViewportSize(MOBILE);
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await waitForLiveScene(page);
    await shot(page, 'login-mobile');
  });

  test('the bottom hero line keeps its 28px gap on every desktop height', async ({ page }) => {
    await relaxQualityFloors(page);
    for (const [viewport, suffix] of [
      [{ width: 1280, height: 800 }, '1280x800'],
      [{ width: 1366, height: 768 }, '1366x768'],
      [{ width: 1920, height: 1080 }, '1920x1080'],
    ] as const) {
      await page.setViewportSize(viewport);
      await page.goto('/spa/login');
      await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
      await waitForLiveScene(page);

      const gaps = await page.evaluate(() => {
        const hero = document.querySelector('.auth-hero')?.getBoundingClientRect();
        const page_ = document.querySelector('.auth-page')?.getBoundingClientRect();
        return hero && page_ ? Math.round(page_.bottom - hero.bottom) : -1;
      });
      expect(gaps, `hero must sit 24-32px above the bottom edge at ${suffix}`).toBeGreaterThanOrEqual(
        24,
      );
      expect(gaps).toBeLessThanOrEqual(32);
      await shot(page, `login-${suffix}`);
    }
  });
});
