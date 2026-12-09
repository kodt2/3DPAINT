import { expect, test } from '@playwright/test';
import { registerViaUi, uniqueLogin, uploadModel } from './helpers';

/**
 * Step 3c.7b-2 E2E: the library shell — sidebar/drawer, model card preview
 * fallback, long-name layout, skeleton sizing. Behavior only: no API,
 * routing or text changes (those are covered by library.spec.ts).
 *
 * Every test uses a fresh context and a unique login, so tests never depend
 * on each other or on leftover data.
 */

test.describe.configure({ timeout: 90_000 });

test('mobile: the sidebar is a drawer with focus management and inert content', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const login = uniqueLogin('e2e_drawer');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);

  const hamburger = page.getByRole('button', { name: 'Открыть меню' });
  const sidebar = page.locator('#app-sidebar');

  // Closed by default: not a dialog, the main content is not inert.
  await expect(sidebar).not.toHaveAttribute('role', 'dialog');
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert', '');

  // Open: dialog + aria-modal, focus moves inside, content becomes inert.
  await hamburger.click();
  await expect(sidebar).toHaveAttribute('role', 'dialog');
  await expect(sidebar).toHaveAttribute('aria-modal', 'true');
  await expect(hamburger).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.app-content')).toHaveAttribute('inert', '');
  await expect(page.getByRole('button', { name: 'Закрыть меню' })).toBeFocused();

  // Backdrop click closes; focus returns to the opener. The backdrop spans
  // the whole viewport, but the drawer covers its left 320 px, so click a
  // point that is definitely on the backdrop itself (390 - 320 = 70 px strip).
  await page.locator('.sidebar-backdrop').click({ position: { x: 360, y: 400 } });
  await expect(sidebar).not.toHaveAttribute('role', 'dialog');
  await expect(page.locator('.app-content')).not.toHaveAttribute('inert', '');
  await expect(hamburger).toHaveAttribute('aria-expanded', 'false');
  await expect(hamburger).toBeFocused();

  // The close button closes too.
  await hamburger.click();
  await expect(sidebar).toHaveAttribute('role', 'dialog');
  await page.getByRole('button', { name: 'Закрыть меню' }).click();
  await expect(sidebar).not.toHaveAttribute('role', 'dialog');
  await expect(hamburger).toBeFocused();
});

test('mobile drawer: Tab is trapped, Esc closes and returns focus', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const login = uniqueLogin('e2e_drawer_kbd');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);

  const hamburger = page.getByRole('button', { name: 'Открыть меню' });
  const sidebar = page.locator('#app-sidebar');

  // Open with the keyboard (focus + Enter).
  await hamburger.focus();
  await page.keyboard.press('Enter');
  await expect(sidebar).toHaveAttribute('role', 'dialog');

  // Tab cycles inside the dialog (nav link, logout, close button) and
  // never escapes to the (inert) main content.
  for (let i = 1; i <= 8; i += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() =>
      Boolean(document.activeElement?.closest?.('#app-sidebar')),
    );
    expect(inside, `Tab press ${i} escaped the dialog`).toBe(true);
  }

  // Esc closes and returns focus to the opener.
  await page.keyboard.press('Escape');
  await expect(sidebar).not.toHaveAttribute('role', 'dialog');
  await expect(hamburger).toBeFocused();
});

test('a broken thumbnail falls back to the SVG placeholder', async ({ page }) => {
  const login = uniqueLogin('e2e_thumb');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  const { name } = await uploadModel(page, 'thumb-broken.glb');

  // Break every preview request (the presigned GET on the S3 endpoint): since
  // step 6.1 the thumbnail is the processed objects' preview PNG
  // ({owner}/{model}/preview/preview.png), the legacy SVG lived under
  // /thumbnails/. Both patterns are aborted so the card must fall back.
  await page.route('**/preview/**', (route) => route.abort());
  await page.route('**/thumbnails/**', (route) => route.abort());
  await page.goto('/spa/library');

  const card = page.locator('.library-card', { hasText: name });
  // The first image error triggers a list refetch (fresh signed URL), which
  // fails the same way; only then the card settles on the placeholder.
  await expect(card.locator('.library-preview-fallback')).toBeVisible();
  await expect(card.locator('img')).toHaveCount(0);
});

test('a very long file name without spaces does not break the layout', async ({ page }) => {
  const login = uniqueLogin('e2e_longname');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  const longName = 'a'.repeat(90) + '.glb';
  await uploadModel(page, longName);

  await page.reload();
  await expect(page.getByRole('heading', { name: longName })).toBeVisible();

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(150); // let the grid reflow
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(innerWidth);
  }
});

test('skeleton cards match the loaded card size (no layout shift)', async ({
  page,
  browser,
}) => {
  const login = uniqueLogin('e2e_skel');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  await uploadModel(page, 'skel.glb');

  // A fresh context (fresh React Query cache) with the same session: the
  // list response is held by a route, so the skeleton grid stays on screen
  // and can be measured next to the loaded card.
  const state = await page.context().storageState();
  const context = await browser.newContext({ storageState: state });
  const page2 = await context.newPage();

  let release = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page2.route('**/api/models*', async (route) => {
    await gate;
    await route.continue();
  });
  await page2.goto('/spa/library');

  const skeleton = page2.locator('.library-skeleton-card').first();
  await expect(skeleton).toBeVisible();
  const skeletonBox = (await skeleton.boundingBox())!;
  release();

  const card = page2.locator('.library-card').first();
  await expect(card).toBeVisible();
  const cardBox = (await card.boundingBox())!;

  // Same grid cell: identical x/width, height equal within sub-pixel.
  expect(cardBox.x).toBeCloseTo(skeletonBox.x, 1);
  expect(cardBox.width).toBeCloseTo(skeletonBox.width, 1);
  expect(Math.abs(cardBox.height - skeletonBox.height)).toBeLessThan(1);

  await context.close();
});

test('the model card preview keeps a fixed 16:10 slot with or without an image', async ({
  page,
}) => {
  const login = uniqueLogin('e2e_preview');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);

  // Ready model: server SVG thumbnail in the slot.
  await uploadModel(page, 'prev-ready.glb');
  await page.reload();
  const readyCard = page.locator('.library-card', { hasText: 'prev-ready.glb' });
  const readyWrap = await readyCard.locator('.library-preview-wrap').boundingBox();
  expect(readyWrap).not.toBeNull();
  expect(readyWrap!.width / readyWrap!.height).toBeCloseTo(16 / 10, 1);

  // Break the preview images: the (still Ready) model falls back to the SVG
  // placeholder inside the very same slot. Since step 6.1 the thumbnail is
  // the processed preview PNG ({owner}/{model}/preview/preview.png).
  await page.route('**/preview/**', (route) => route.abort());
  await page.route('**/thumbnails/**', (route) => route.abort());
  await page.goto('/spa/library');
  const fallbackWrap = await readyCard.locator('.library-preview-wrap').boundingBox();
  expect(fallbackWrap).not.toBeNull();
  expect(fallbackWrap!.width).toBeCloseTo(readyWrap!.width, 1);
  expect(fallbackWrap!.height).toBeCloseTo(readyWrap!.height, 1);
  await expect(readyCard.locator('.library-preview-fallback')).toBeVisible();
});
