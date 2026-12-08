import { expect, test, type Page } from '@playwright/test';

/**
 * Reference frames for the 3c.7b-2a viewport fix (ADR 0022
 * "Поправка 3c.7b-2a"): /spa/login and /spa/register at 1280x800,
 * 1920x1080 and 390x844.
 *
 * Captured ONLY in the `chromium-classic-scrollbars` project
 * (ignoreDefaultArgs: ['--hide-scrollbars']): classic scrollbars take real
 * layout space, so if the overflow regression returns, the classic
 * scrollbars are visible in the canonical frames themselves — the frames
 * document the fixed condition, not a hidden-scrollbar illusion.
 *
 * docs/screenshots/ is written ONLY by the explicit regeneration command
 * (`make screenshots` sets E2E_WRITE_SCREENSHOTS=1); regular e2e runs keep
 * the tracked files untouched (the waits still act as a render smoke).
 */

const WRITE_CANONICAL_SHOTS = process.env.E2E_WRITE_SCREENSHOTS === '1';

const DESKTOP = { width: 1280, height: 800 };
const WIDE = { width: 1920, height: 1080 };
const MOBILE = { width: 390, height: 844 };

async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  if (WRITE_CANONICAL_SHOTS) {
    await page.screenshot({ path: `../docs/screenshots/3c7b2a-${name}.png` });
  }
}

test.describe('design screenshots 3c7b2a (classic scrollbars)', () => {
  test('login + register at desktop / wide / mobile', async ({ page }) => {
    // Canonical frames are defined for the classic-scrollbar project only;
    // the default project hides the scrollbars (no layout space) — exactly
    // the condition the fix has to be visible under is the classic one.
    test.skip(
      test.info().project.name !== 'chromium-classic-scrollbars',
      'canonical 3c7b2a frames are captured with classic scrollbars only',
    );

    // Guest view on purpose: an authenticated /spa/login redirects to the
    // library, and the frames document the auth screen itself.
    for (const [viewport, suffix] of [
      [DESKTOP, 'desktop'],
      [WIDE, 'wide'],
      [MOBILE, 'mobile'],
    ] as const) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });

      await page.goto('/spa/login');
      await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
      await shot(page, `login-${suffix}`);

      await page.goto('/spa/register');
      await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
      await shot(page, `register-${suffix}`);
    }
  });
});
