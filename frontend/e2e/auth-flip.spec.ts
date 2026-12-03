import { expect, test, type Page } from '@playwright/test';
import { authFace } from './helpers';

/**
 * Step 3c.7b-1: the flipping auth card.
 *
 * Login and register are two faces of one glass card (docs/design/FLIP_PROTOTYPE.md).
 * This spec covers the flip mechanics that the shared auth.spec.ts behavior
 * tests do not: direct loads without animation, address synchronization
 * (flip pushes the new route, the back button flips back), the inert hidden
 * face, and the prefers-reduced-motion crossfade.
 */

/** The computed transform of the 3D flip layer. */
function flipTransform(page: Page) {
  return page.locator('[data-auth-flip]').evaluate((el) => getComputedStyle(el).transform);
}

/** rotateY(180deg) in the matrix3d form browsers report. */
const ROTATED_180 = 'matrix3d(-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1)';

test('direct /spa/login: the login face is up, the card is not rotated', async ({ page }) => {
  await page.goto('/spa/login');
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
  // No animation: the flip layer is at rest from the first sample.
  const samples: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    samples.push(await flipTransform(page));
    await page.waitForTimeout(80);
  }
  expect(samples.every((t) => t === 'none' || t === 'matrix')).toBe(true);
});

test('direct /spa/register: the register face is up without a flip animation', async ({ page }) => {
  await page.goto('/spa/register');
  await expect(authFace(page, 'register').getByLabel('Полное имя')).toBeVisible();
  // A direct load must not rotate from 0 to 180: every early sample is
  // already at the final 180-degree state (the transition is armed only
  // after the first frame, and the flipped class is set from the first
  // render).
  const samples: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    samples.push(await flipTransform(page));
    await page.waitForTimeout(80);
  }
  expect(samples.every((t) => t === ROTATED_180)).toBe(true);
});

test('flipping to register pushes /spa/register and focuses the first field', async ({ page }) => {
  await page.goto('/spa/login');
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();

  await page.getByRole('link', { name: 'Регистрация' }).click();

  await expect(page).toHaveURL(/\/spa\/register$/);
  await expect(authFace(page, 'register').getByLabel('Полное имя')).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => document.activeElement?.id))
    .toBe('auth-register-name');
  await expect.poll(async () => await flipTransform(page)).toBe(ROTATED_180);
});

test('flipping back pushes /spa/login', async ({ page }) => {
  await page.goto('/spa/register');
  await expect(authFace(page, 'register').getByLabel('Полное имя')).toBeVisible();

  await page.getByRole('link', { name: 'Вход' }).click();

  await expect(page).toHaveURL(/\/spa\/login$/);
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
  await expect.poll(async () => await flipTransform(page)).toBe('none');
});

test('the back button flips back to login', async ({ page }) => {
  await page.goto('/spa/login');
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();

  await page.getByRole('link', { name: 'Регистрация' }).click();
  await expect(page).toHaveURL(/\/spa\/register$/);

  await page.goBack();
  await expect(page).toHaveURL(/\/spa\/login$/);
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible();
});

test('the hidden face is inert and aria-hidden', async ({ page }) => {
  await page.goto('/spa/login');
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
  await expect(authFace(page, 'login')).not.toHaveAttribute('inert');
  await expect(authFace(page, 'register')).toHaveAttribute('inert');
  await expect(authFace(page, 'register')).toHaveAttribute('aria-hidden', 'true');

  await page.getByRole('link', { name: 'Регистрация' }).click();
  await expect(page).toHaveURL(/\/spa\/register$/);
  await expect(authFace(page, 'register')).not.toHaveAttribute('inert');
  await expect(authFace(page, 'login')).toHaveAttribute('inert');
  await expect(authFace(page, 'login')).toHaveAttribute('aria-hidden', 'true');
});

test('reduced motion: the flip becomes a crossfade, no rotation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/spa/login');
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();

  await page.getByRole('link', { name: 'Регистрация' }).click();
  await expect(page).toHaveURL(/\/spa\/register$/);

  // The register face is visible (crossfaded in) while the flip layer never
  // rotates, even mid-transition.
  await expect(authFace(page, 'register').getByLabel('Полное имя')).toBeVisible();
  const mid = await flipTransform(page);
  expect(mid === 'none' || mid === 'matrix').toBe(true);
  await expect(authFace(page, 'login')).toHaveAttribute('inert');
});
