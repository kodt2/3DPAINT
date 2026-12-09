import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { buildCubeGlb, buildLargeGlb } from '../src/test/glbfactory';
import {
  corruptGlb,
  createPendingModel,
  openViewer,
  registerViaUi,
  setModelStatusDb,
  uniqueLogin,
  uploadExpectingFailed,
  uploadGlbBuffer,
  uploadModel,
  waitForDrawn,
} from './helpers';

/**
 * Design-system accessibility (steps 3c.6 + 3c.7b-2, ADR 0022).
 *
 * Two families of checks:
 *   1. axe-core (WCAG 2.0/2.1 A+AA) on the five main screens — zero
 *      serious/critical violations (minor ones are tracked separately and
 *      must not regress silently: re-run with the full report if this
 *      spec ever fails and check the `violations` dump in the test name).
 *   2. Keyboard Tab order on the login form and the upload panel — every
 *      interactive control is reachable in a sensible order.
 *
 * Contrast for the dark glass theme is guaranteed by the token values in
 * src/styles/tokens.css (each text color is >= 4.5:1 on --bg and on the
 * blended glass surfaces); axe additionally verifies the solid-background
 * cases at runtime.
 */

const A11Y_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/** Serious/critical axe violations, formatted for the failure message. */
async function seriousViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map(
      (v) =>
        `${v.id} (${v.impact}): ${v.nodes.length} node(s) — ${v.nodes[0]?.target.join(' ') ?? ''}`,
    );
}

test.describe('axe: no serious or critical violations', () => {
  test('login screen', async ({ page }) => {
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('register screen', async ({ page }) => {
    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('empty library', async ({ page }) => {
    const login = uniqueLogin('a11y');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('library with a model', async ({ page }) => {
    const login = uniqueLogin('a11y');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    const { name } = await uploadModel(page, 'a11y.glb');
    await page.reload();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('viewer', async ({ page }) => {
    test.setTimeout(60_000);
    const login = uniqueLogin('a11y');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    // A real cube (not the empty minimalGlb): the drawn flag only fires once
    // a rendered frame differs from the background, which needs geometry.
    const { id } = await uploadGlbBuffer(
      page,
      'a11y-viewer.glb',
      buildCubeGlb({ withMaterial: true }),
    );
    await openViewer(page, id);
    await waitForDrawn(page);
    await expect(await seriousViolations(page)).toEqual([]);
  });
});

/**
 * The accessible name of the currently focused element, in a stable short
 * form (tag, input type, label text). Returns 'BODY' when focus falls
 * through to the document.
 */
async function focusedName(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return 'BODY';
    const aria = el.getAttribute('aria-label');
    if (aria) return `aria:${aria}`;
    if (el.tagName === 'INPUT') {
      const wrapping = (el as HTMLInputElement).closest('label')?.textContent?.trim() ?? '';
      return `input:${(el as HTMLInputElement).type}:${wrapping.slice(0, 30)}`;
    }
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ');
    return `${el.tagName.toLowerCase()}:${text.slice(0, 30)}`;
  });
}

/** Presses Tab `count` times and records the focused element each time. */
async function tabSequence(page: Page, count: number): Promise<string[]> {
  const seq: string[] = [];
  for (let i = 0; i < count; i += 1) {
    await page.keyboard.press('Tab');
    const name = await focusedName(page);
    seq.push(name);
    if (name === 'BODY') break;
  }
  return seq;
}

/** Asserts that `expected` appears in `seq` in the same relative order. */
function expectSubsequence(seq: string[], expected: string[], label: string) {
  let from = 0;
  for (const part of expected) {
    const idx = seq.slice(from).findIndex((entry) => entry.includes(part));
    expect(
      idx,
      `${label}: "${part}" missing after "${seq.slice(from, from + 8).join(' -> ')}"`,
    ).not.toBe(-1);
    from += idx + 1;
  }
}

/**
 * 3c.7b-2: the library shell — sidebar/drawer and model card states.
 * Every test uses a unique login; the «all statuses» test drives the real
 * backend states (see the setModelStatusDb comment in helpers.ts).
 */
test.describe('axe: library shell (3c.7b-2)', () => {
  test('library with models in every status', async ({ page }) => {
    test.setTimeout(120_000);
    const login = uniqueLogin('a11y_status');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    const ready = await uploadModel(page, 'st-ready.glb');
    await uploadExpectingFailed(page, 'st-failed.glb', corruptGlb());
    await createPendingModel(page, 'st-pending.glb');
    // Uploaded/Processing are pipeline-internal states: set them directly in
    // the throwaway stand's DB (helpers.setModelStatusDb).
    const uploaded = await uploadModel(page, 'st-uploaded.glb');
    setModelStatusDb(uploaded.id, 'Uploaded');
    const processing = await uploadModel(page, 'st-processing.glb');
    setModelStatusDb(processing.id, 'Processing');

    await page.reload();
    await expect(page.getByRole('heading', { name: ready.name })).toBeVisible();
    for (const badge of ['Готово', 'Ошибка обработки', 'Ожидание загрузки', 'Загружено', 'Обработка…']) {
      await expect(page.getByText(badge)).toBeVisible();
    }
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('library list error state', async ({ page }) => {
    const login = uniqueLogin('a11y_err');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    await page.route('**/api/models*', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/problem+json',
        body: JSON.stringify({ title: 'Internal Server Error', status: 500 }),
      }),
    );
    await page.reload();
    // React Query retries the failed list fetch three times before the error
    // state appears (~7 s of backoff), so give the assertion real time.
    await expect(page.getByText('Не удалось загрузить')).toBeVisible({ timeout: 30_000 });
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('mobile: the open drawer is an accessible dialog', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const login = uniqueLogin('a11y_drawer');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);

    await page.getByRole('button', { name: 'Открыть меню' }).click();
    await expect(page.locator('#app-sidebar')).toHaveAttribute('role', 'dialog');
    await expect(await seriousViolations(page)).toEqual([]);
  });
});

/**
 * 3c.7b-3: the upload drawer — empty, then carrying a queue whose rows cover
 * every visible stage (done, error, uploading, queued, canceled).
 */
test.describe('axe: upload drawer (3c.7b-3)', () => {
  test('empty drawer', async ({ page }) => {
    const login = uniqueLogin('a11y_up_empty');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();

    await page.locator('.sidebar-upload-trigger').click();
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    await expect(await seriousViolations(page)).toEqual([]);
  });

  test('drawer with a queue in every stage', async ({ page }) => {
    test.setTimeout(150_000);
    const login = uniqueLogin('a11y_up_queue');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();

    await page.locator('.sidebar-upload-trigger').click();
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    const pick = (name: string, buffer: Buffer) =>
      page.getByLabel('Файлы для загрузки').setInputFiles({
        name,
        mimeType: 'model/gltf-binary',
        buffer,
      });

    // 1. A finished row (fast, no throttling yet).
    await pick('st-done.glb', Buffer.from(buildCubeGlb()));
    await expect(page.getByText('Готово').first()).toBeVisible();

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: 1.5 * 1024 * 1024,
    });

    try {
      // 2. A failed row: the corrupt GLB is tiny, so its PUT completes at
      // once and «complete» answers 422.
      await pick('st-error.glb', Buffer.from(corruptGlb()));
      // Step 6.1: the reason is also shown on the Failed library card, so the
      // assertion is scoped to the queue panel.
      await expect(
        page
          .getByRole('region', { name: 'Загрузка моделей' })
          .getByText(/Файл не является GLB/),
      ).toBeVisible({ timeout: 30_000 });

      // 3. Two rows in flight (concurrency 2) and two waiting.
      const big = Buffer.from(buildLargeGlb({ vertexCount: 1_000_000, triangleCount: 800_000 }));
      await pick('st-uploading-a.glb', big);
      await pick('st-uploading-b.glb', big);
      await pick('st-queued-a.glb', big);
      await pick('st-queued-b.glb', big);
      await expect(page.getByRole('progressbar').first()).toBeVisible();

      // 4. Cancel the last (still queued) row: «Отменено» next to the queue.
      await page.getByRole('button', { name: 'Отменить' }).last().click();
      await expect(page.getByText('Отменено')).toBeVisible();

      for (const stage of ['Готово', 'Загрузка', 'Проверка', 'Отменено']) {
        await expect(page.getByText(stage).first()).toBeVisible();
      }
      await expect(await seriousViolations(page)).toEqual([]);
    } finally {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }
  });
});

test.describe('keyboard Tab order', () => {
  test('login form: fields, submit, switch link; hidden face and «Скоро» are skipped', async ({
    page,
  }) => {
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    // 8 Tabs cover the whole visible face plus the wrap-around; the hidden
    // register face is inert, so its fields must never be focused, and the
    // disabled social buttons («Скоро») are outside the Tab order as well.
    const seq = await tabSequence(page, 8);
    expectSubsequence(
      seq,
      ['input:text:Логин', 'input:password:Пароль', 'button:Войти', 'Зарегистрироваться'],
      'login tab order',
    );
    expect(seq.filter((s) => s.includes('Полное имя'))).toEqual([]);
    expect(seq.filter((s) => s.includes('скоро'))).toEqual([]);
  });

  test('library: the sidebar (nav, upload, logout) comes first; the queue is a drawer', async ({
    page,
  }) => {
    const login = uniqueLogin('a11y');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    // 3c.7b-3: the sidebar («Библиотека», «Загрузить», «Выйти») precedes the
    // main content; the upload queue is a DRAWER now, so its controls are not
    // in the document tab order until the user opens it.
    const seq = await tabSequence(page, 8);
    expectSubsequence(seq, ['Библиотека', 'Загрузить', 'Выйти'], 'library tab order');
    expect(seq.filter((s) => s.includes('Выбрать файл'))).toEqual([]);
    expect(seq.filter((s) => s.includes('Файлы для загрузки'))).toEqual([]);
  });

  test('login form: the focused control shows a visible focus ring', async ({ page }) => {
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      return {
        outline: `${s.outlineWidth} ${s.outlineStyle}`,
        color: s.outlineColor,
        shadow: s.boxShadow,
      };
    });
    expect(ring, 'no focused element after Tab').not.toBeNull();
    expect(ring?.outline).toContain('solid');
    expect(ring?.shadow).not.toBe('none');
  });
});

/**
 * Mobile: 390 px is the mandatory minimum width (step 3c.6). isMobile makes
 * Playwright emulate a coarse pointer, so the `@media (pointer: coarse)`
 * rules in index.css (min-height: var(--touch-target) = 44 px, WCAG 2.5.8)
 * are active. Only block-level form controls (buttons, inputs) are asserted:
 * inline text links ("Зарегистрироваться" on the login screen) fall under
 * the WCAG 2.5.8 "inline" exception.
 */
test.describe('mobile 390px: no overflow, touch targets >= 44px', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  async function blockTargets(page: Page): Promise<{ label: string; height: number }[]> {
    return page.evaluate(() =>
      (Array.from(document.querySelectorAll('button, input')) as HTMLElement[])
        // WCAG 2.5.8 applies to operable controls: disabled buttons and the
        // inert (hidden) flip face have no pointer target of their own.
        .filter((el) => !el.hasAttribute('disabled') && !el.closest('[inert]'))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const label = (
            el.getAttribute('aria-label') ??
            el.textContent ??
            (el as HTMLInputElement).name ??
            el.tagName
          )
            .trim()
            .slice(0, 40);
          return { label, height: rect.height, width: rect.width };
        })
        // Visually-hidden inputs (1px boxes behind their label-button, e.g.
        // the file input) have no pointer target of their own; the visible
        // labeled control is what WCAG 2.5.8 measures.
        .filter((t) => t.width >= 2 && t.height >= 2),
    );
  }

  async function expectTouchTargets(page: Page, label: string) {
    const targets = await blockTargets(page);
    expect(targets.length, `${label}: no visible form controls found`).toBeGreaterThan(0);
    const tooSmall = targets.filter((t) => t.height < 43.5);
    expect(
      tooSmall.map((t) => `${t.label}: ${t.height.toFixed(1)}px`),
      `${label}: targets under 44px`,
    ).toEqual([]);
  }

  test('login screen: fits 390px, controls are 44px+', async ({ page }) => {
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(overflow, 'horizontal overflow at 390px').toBeLessThanOrEqual(390);
    await expectTouchTargets(page, 'login');
  });

  test('library: the upload drawer fits 390px, controls are 44px+', async ({ page }) => {
    const login = uniqueLogin('a11y');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
    // 3c.7b-3: the queue lives in a drawer (bottom sheet at 390px).
    await page.locator('.app-topbar .app-upload-toggle').click();
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(overflow, 'horizontal overflow at 390px').toBeLessThanOrEqual(390);
    await expectTouchTargets(page, 'upload drawer');
  });
});
