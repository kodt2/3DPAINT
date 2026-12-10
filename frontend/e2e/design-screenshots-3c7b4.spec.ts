import { expect, test, type Page } from '@playwright/test';

/**
 * Reference frames for the live auth scene (step 3c.7b-4, PORT_PLAN P7).
 *
 * Captured in the `chromium-webgl` project (SwiftShader): the whole point of
 * these frames is that the model, its material stages and the still-image
 * fallback are visible. The frames are written ONLY by the explicit
 * regeneration command (`make screenshots` sets E2E_WRITE_SCREENSHOTS=1);
 * ordinary e2e runs keep the tracked files untouched and just render.
 */
const WRITE_CANONICAL_SHOTS = process.env.E2E_WRITE_SCREENSHOTS === '1';

declare global {
  interface Window {
    __authSceneQualityOverride?: { degradedFps?: number; staticFps?: number };
  }
}

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };

/** The scene spec's trick: keep the quality policy from freezing the scene. */
async function relaxQualityFloors(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__authSceneQualityOverride = { degradedFps: -1, staticFps: -1 };
  });
}

async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/3c7b4-${name}.png` });
  }
}

async function waitForLiveScene(page: Page) {
  await page.waitForSelector('[data-auth-scene-canvas][data-auth-scene-live="true"]', {
    timeout: 30_000,
  });
  await page.waitForTimeout(700);
}

test.describe('design screenshots 3c7b4 (live auth scene)', () => {
  test('login scene, register stages and the still fallback', async ({ page }) => {
    await relaxQualityFloors(page);

    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/login');
    await waitForLiveScene(page);
    await shot(page, 'login-scene-desktop');

    await page.setViewportSize(MOBILE);
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await waitForLiveScene(page);
    await shot(page, 'login-scene-mobile');

    // Register: the empty form (wireframe) and a half-filled one (the first
    // coat of colour) are the two states the material table is about.
    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await waitForLiveScene(page);
    await shot(page, 'register-wireframe-desktop');

    const registerFace = page.locator('[data-auth-face="register"]');
    await registerFace.getByLabel('Полное имя').fill('Иван Иванов');
    await registerFace.getByLabel('Дата рождения').fill('1990-01-01');
    await registerFace.getByLabel('Логин').fill('scene-probe');
    await page.waitForTimeout(700);
    await shot(page, 'register-painted-desktop');
  });

  test('still image when effects are off', async ({ page }) => {
    await relaxQualityFloors(page);
    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/login');
    await waitForLiveScene(page);

    await page.getByRole('button', { name: 'Выкл' }).click();
    await expect(page.locator('[data-auth-scene]')).toHaveAttribute(
      'data-auth-scene-state',
      'still',
    );
    await shot(page, 'effects-off-desktop');
  });

  test('still image without WebGL', async ({ page }) => {
    await page.addInitScript(() => {
      // Runs inside the page: a browser with no WebGL at all.
      // eslint-disable-next-line no-undef
      HTMLCanvasElement.prototype.getContext = () => null;
    });
    await page.setViewportSize(DESKTOP);
    await page.goto('/spa/login');
    await expect(page.locator('[data-auth-scene-still]')).toBeVisible();
    await shot(page, 'no-webgl-desktop');
  });
});
