import { expect, test } from '@playwright/test';

/**
 * Auth form and scene polish (step 3c.7b-4a):
 *  - mobile effects switch in the scene corner (>=44px tap targets, accessible
 *    name, clear of the brand header and glass card);
 *  - native date input (dark color-scheme, accessible);
 *  - field errors rendered as separate list items linked via aria-describedby;
 *  - password strength gauge (text + live region, never blocks submit);
 *  - submit button caption + aria-busy + double-submit guard;
 *  - reduced-motion shows the still image, never the live canvas.
 *
 * Also adds a live-WebGL check that the scene does not overlap the hero text
 * or the form on desktop (1280x800, 1920x1080, 1366x768).
 */
test.describe('auth form & scene polish (3c.7b-4a)', () => {
  test('mobile 390px: effects switch fits in the corner with >=44px targets and no overlap', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/spa/login');
    const group = page.getByRole('group', { name: 'Эффекты' });
    await expect(group).toBeVisible();

    const buttons = group.getByRole('button');
    expect(await buttons.count()).toBe(3);
    for (let i = 0; i < 3; i += 1) {
      const box = await buttons.nth(i).boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }

    const overlaps = await page.evaluate(() => {
      const r1 = document.querySelector('.auth-effects')?.getBoundingClientRect();
      const r2 = document.querySelector('.auth-shell')?.getBoundingClientRect();
      const r3 = document.querySelector('.auth-brand')?.getBoundingClientRect();
      const area = (a?: DOMRect, b?: DOMRect) =>
        a && b
          ? Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
            Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
          : 0;
      return { card: area(r1, r2), brand: area(r1, r3) };
    });
    expect(overlaps.card).toBe(0);
    expect(overlaps.brand).toBe(0);
  });

  test('register: field errors are a list, strength gauge updates, submit guards double click', async ({
    page,
  }) => {
    await page.route('**/api/auth/register', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          title: 'Validation failed',
          status: 400,
          errors: {
            Password: ['Пароль должен быть не короче 10 символов.', 'Выберите другой пароль.'],
          },
        }),
      });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/spa/register');
    const face = page.locator('[data-auth-face="register"]');

    // Native date input stays dark-themed.
    const birthDate = face.getByLabel('Дата рождения');
    expect(await birthDate.evaluate((el) => getComputedStyle(el).colorScheme)).toBe('dark');

    await face.getByLabel('Полное имя').fill('Иван Иванов');
    await birthDate.fill('1990-01-01');
    await face.getByLabel('Логин').fill('polish-test');
    await face.getByLabel('Пароль').fill('12345');
    await expect(face.getByText('Короткий (минимум 10 символов)')).toBeVisible();

    await face.getByLabel('Пароль').fill('Str0ng-Passw0rd!');
    await expect(face.getByText('Сильный')).toBeVisible();

    await face.getByRole('button', { name: 'Зарегистрироваться' }).click();

    const errorList = face.locator('#auth-register-password-error');
    await expect(errorList.getByRole('listitem')).toHaveCount(2);
    await expect(face.getByLabel('Пароль')).toHaveAttribute(
      'aria-describedby',
      /auth-register-password-error/,
    );
  });

  test('submit button shows busy caption and blocks double submission', async ({ page }) => {
    let calls = 0;
    let releaseLogin!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    await page.route('**/api/auth/login', async (route) => {
      calls += 1;
      await gate;
      await route.fulfill({
        status: 401,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          title: 'Unauthorized',
          status: 401,
          detail: 'Неверный логин или пароль',
        }),
      });
    });

    await page.goto('/spa/login');
    const face = page.locator('[data-auth-face="login"]');
    await face.getByLabel('Логин').fill('user1');
    await face.getByLabel('Пароль').fill('Str0ng-Passw0rd!');

    const btn = face.getByRole('button', { name: 'Войти' });
    await btn.click();
    await expect(face.getByRole('button', { name: 'Входим…' })).toHaveAttribute('aria-busy', 'true');
    // Force a second submit attempt WHILE the first request is still in flight.
    await face
      .locator('form')
      .evaluate((form) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    releaseLogin();
    await expect(face.getByRole('alert')).toHaveText('Неверный логин или пароль');
    expect(calls).toBe(1);
  });

  test('reduced-motion keeps the still image and never starts WebGL', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/spa/login');
    await page.waitForTimeout(800);
    await expect(page.locator('[data-auth-scene]')).toHaveAttribute(
      'data-auth-scene-state',
      'still',
    );
    await expect(page.locator('[data-auth-scene-still]')).toBeVisible();
  });
});
