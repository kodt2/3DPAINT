import { expect, test, type Page } from '@playwright/test';
import { createPendingModel, registerViaUi, uniqueLogin } from './helpers';

/**
 * Viewport overflow guard (step 3c.7b-2a, ADR 0022 "Поправка 3c.7b-2a").
 *
 * Regression test for the reported bug: at 100% zoom the auth pages
 * (/spa/login, /spa/register) showed BOTH scrollbars although there was
 * nothing to scroll, and the background looked broken while scrolling.
 * Root cause: the decorative neon lamps stuck out of the document
 * (`.auth-panel::before` `right: -50px`, `::after` `bottom: -100px`), and
 * the card container stretched the page instead of scrolling internally.
 *
 * Rule (ADR 0022): a screen is exactly the viewport
 * (`height: 100dvh` with a `100vh` fallback, `overflow: clip`); decor is
 * clipped inside the screen; the card's own container scrolls internally
 * only when the content genuinely does not fit.
 *
 * The assertion for every covered screen and size:
 *   documentElement AND body: scrollWidth <= clientWidth
 *                             scrollHeight <= clientHeight.
 *
 * This spec runs in BOTH chromium projects:
 *   - `chromium` (headless default): Chromium starts with
 *     `--hide-scrollbars` (playwright-core chromiumSwitches), so the
 *     scrollbars take no layout space; negative-offset overflow still
 *     shows up here;
 *   - `chromium-classic-scrollbars` (`ignoreDefaultArgs:
 *     ['--hide-scrollbars']`): classic scrollbars take real layout space
 *     (innerWidth 1280 -> clientWidth 1265), which exposes the other
 *     class of gutter bugs (100vw anchors, elements pinned to the
 *     viewport edge). The project exists precisely because the headless
 *     default is blind to classic-scrollbar layout — source references in
 *     the ADR 0022 "Поправка 3c.7b-2a" section.
 */

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

const SIZES = [
  { name: '1280x800', width: 1280, height: 800 },
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '390x844', width: 390, height: 844 },
];

interface Overflow {
  sw: number;
  cw: number;
  sh: number;
  ch: number;
}

/**
 * Waits for fonts + two animation frames (layout settle), then measures
 * the document overflow in both axes for <html> and <body>.
 */
async function measure(page: Page): Promise<{ html: Overflow; body: Overflow }> {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  return page.evaluate(() => {
    const box = (el: HTMLElement) => ({
      sw: el.scrollWidth,
      cw: el.clientWidth,
      sh: el.scrollHeight,
      ch: el.clientHeight,
    });
    return { html: box(document.documentElement), body: box(document.body) };
  });
}

/** Fails with a per-axis, per-element breakdown on ANY document overflow. */
function expectNoDocumentOverflow(m: { html: Overflow; body: Overflow }, where: string) {
  for (const [tag, box] of [
    ['documentElement', m.html],
    ['body', m.body],
  ] as const) {
    expect(
      box.sw,
      `${where}: ${tag} horizontal overflow — scrollWidth ${box.sw} > clientWidth ${box.cw}`,
    ).toBeLessThanOrEqual(box.cw);
    expect(
      box.sh,
      `${where}: ${tag} vertical overflow — scrollHeight ${box.sh} > clientHeight ${box.ch}`,
    ).toBeLessThanOrEqual(box.ch);
  }
}

async function checkPage(
  page: Page,
  path: string,
  visible: { role: 'heading' | 'button'; name: string },
  sizeName: string,
) {
  await page.goto(path);
  await expect(page.getByRole(visible.role, { name: visible.name })).toBeVisible({
    timeout: 15_000,
  });
  const m = await measure(page);
  expectNoDocumentOverflow(m, `${sizeName} ${path}`);
}

for (const size of SIZES) {
  test(`viewport ${size.name}: no document overflow (auth, library, 404, model-not-found)`, async ({
    browser,
  }) => {
    const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height } });
    const page = await ctx.newPage();

    // Guest state: the two reported screens + the SPA 404.
    await checkPage(page, '/spa/login', { role: 'button', name: 'Войти' }, size.name);
    await checkPage(page, '/spa/register', { role: 'button', name: 'Зарегистрироваться' }, size.name);
    await checkPage(
      page,
      '/spa/nope-404',
      { role: 'heading', name: 'Страница не найдена' },
      size.name,
    );

    // Authenticated state: library (empty, then with a model) and the
    // "Модель не найдена" screen. The session cookie arrives in the
    // register response and the SPA client-side-redirects to /spa/library
    // right after — wait for that redirect before any full-page navigation
    // (a goto in the middle of it drops the Set-Cookie, library-shell.spec
    // does the same wait).
    await registerViaUi(page, uniqueLogin('overflow'));
    await expect(page).toHaveURL(/\/spa\/library/);
    await checkPage(
      page,
      '/spa/models/' + ZERO_UUID,
      { role: 'heading', name: 'Модель не найдена' },
      size.name,
    );
    // Library (empty): measure only the SETTLED state — while the list is
    // in flight the P5 skeleton grid (6 cards, 3c.7b-2) legitimately
    // stretches the document on short viewports; that transient is a
    // separate (pre-existing) design decision, not the bug this guard
    // covers.
    await page.goto('/spa/library');
    await expect(page.getByRole('heading', { name: 'Библиотека' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText('У вас пока нет моделей.')).toBeVisible({
      timeout: 15_000,
    });
    const mEmpty = await measure(page);
    expectNoDocumentOverflow(mEmpty, `${size.name} /spa/library (empty)`);

    await createPendingModel(page, 'overflow-check.glb');
    await page.goto('/spa/library');
    // The pending model's card shows the name in the h2 AND in the SVG
    // fallback placeholder text — the role query matches only the h2.
    await expect(page.getByRole('heading', { name: 'overflow-check.glb' })).toBeVisible({
      timeout: 15_000,
    });
    const m = await measure(page);
    expectNoDocumentOverflow(m, `${size.name} /spa/library (with a model)`);

    // 3c.7b-3: the upload drawer (open) and the global file-drag overlay are
    // absolutely/fixed positioned surfaces — they must not stretch the
    // document either (desktop column and mobile bottom sheet alike).
    const topbarToggle = page.locator('.app-topbar .app-upload-toggle');
    if (await topbarToggle.isVisible()) {
      await topbarToggle.click();
    } else {
      await page.locator('.sidebar-upload-trigger').click();
    }
    await expect(page.getByRole('dialog', { name: 'Загрузка моделей' })).toBeVisible();
    // The drawer entry animation (transform, 0.25 s) is a transient: the rule
    // applies to the resting screen (.app-shell also clips it now).
    await page.waitForTimeout(400);
    const mDrawer = await measure(page);
    expectNoDocumentOverflow(mDrawer, `${size.name} /spa/library (upload drawer open)`);

    // The overlay only appears when the drag carries FILES.
    const dataTransfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([1])], 'probe.glb', { type: 'model/gltf-binary' }));
      return dt;
    });
    await page.dispatchEvent('.app-content', 'dragenter', { dataTransfer });
    await expect(page.getByText('Отпустите файлы, чтобы загрузить')).toBeVisible();
    const mOverlay = await measure(page);
    expectNoDocumentOverflow(mOverlay, `${size.name} /spa/library (drag overlay)`);
    await page.keyboard.press('Escape');
    await expect(page.getByText('Отпустите файлы, чтобы загрузить')).toHaveCount(0);

    await ctx.close();
  });
}
