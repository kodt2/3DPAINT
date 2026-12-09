import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb, buildLargeGlb } from '../src/test/glbfactory';
import { registerViaUi, uniqueLogin } from './helpers';

/**
 * Upload drawer (step 3c.7b-3, P6, PORT_PLAN.md).
 *
 * The upload surface became a drawer (right column on desktop, bottom sheet
 * at <=768px) whose trigger is the «Загрузить» entry of the sidebar and,
 * on mobile, the topbar button. The queue itself lives on the PAGE
 * (<UploadProvider> in LibraryPage), so closing the drawer must NEVER
 * cancel an in-flight upload — that is the core behavior asserted here
 * (together with the count badge on the trigger).
 *
 * Covered: open/close (Esc, close button, backdrop), the focus trap and
 * focus return, the global window-level file drag & drop, the keyboard
 * path of the file picker, the mobile bottom sheet, and the fact that no
 * drawer state stretches the document.
 */

test.describe.configure({ timeout: 90_000 });

const DRAWER_NAME = 'Загрузка моделей';

async function openDrawer(page: Page) {
  const drawer = page.getByRole('dialog', { name: DRAWER_NAME });
  if ((await drawer.count()) > 0) {
    return drawer;
  }
  const topbarToggle = page.locator('.app-topbar .app-upload-toggle');
  if (await topbarToggle.isVisible()) {
    await topbarToggle.click();
  } else {
    await page.locator('.sidebar-upload-trigger').click();
  }
  await expect(drawer).toBeVisible();
  return drawer;
}

async function library(page: Page, prefix: string) {
  await registerViaUi(page, uniqueLogin(prefix));
  await expect(page).toHaveURL(/\/spa\/library/);
  await expect(page.getByText('У вас пока нет моделей.')).toBeVisible();
}

/** True while the focused element is inside the open drawer. */
async function focusInsideDrawer(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el !== null && el.closest('[role="dialog"]') !== null;
  });
}

test.describe('upload drawer (3c.7b-3)', () => {
  test('opens from the sidebar, Esc closes it, focus returns to the trigger', async ({ page }) => {
    await library(page, 'drw_open');

    const trigger = page.locator('.sidebar-upload-trigger');
    await trigger.click();
    const drawer = page.getByRole('dialog', { name: DRAWER_NAME });
    await expect(drawer).toBeVisible();
    // Focus enters the drawer (the close button is the entry point).
    await expect(page.getByRole('button', { name: 'Закрыть' })).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test('the close button and the backdrop both close the drawer', async ({ page }) => {
    await library(page, 'drw_close');

    await openDrawer(page);
    await page.getByRole('button', { name: 'Закрыть' }).click();
    await expect(page.getByRole('dialog', { name: DRAWER_NAME })).toHaveCount(0);

    await openDrawer(page);
    // The backdrop sits under the drawer: a click near the left edge lands on it.
    await page.locator('.upload-drawer-backdrop').click({ position: { x: 8, y: 8 } });
    await expect(page.getByRole('dialog', { name: DRAWER_NAME })).toHaveCount(0);
  });

  test('Tab stays inside the open drawer (focus trap)', async ({ page }) => {
    await library(page, 'drw_trap');
    await openDrawer(page);

    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Tab');
      expect(await focusInsideDrawer(page), `focus left the drawer on Tab #${i + 1}`).toBe(true);
    }
  });

  test('closing the drawer during an upload does not cancel it; the trigger counts it', async ({
    page,
  }) => {
    await library(page, 'drw_keep');
    await openDrawer(page);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    // ~1.5 MiB/s: a 22 MiB file takes ~15 s — long enough to close the drawer.
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: 1.5 * 1024 * 1024,
    });

    try {
      const big = buildLargeGlb({ vertexCount: 1_000_000, triangleCount: 800_000 });
      await page.getByLabel('Файлы для загрузки').setInputFiles({
        name: 'keep-going.glb',
        mimeType: 'model/gltf-binary',
        buffer: Buffer.from(big),
      });
      await expect(page.getByRole('progressbar')).toBeVisible();

      // Close the drawer mid-upload: the queue lives on the page.
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: DRAWER_NAME })).toHaveCount(0);
      // The sidebar trigger advertises the running upload (badge + label).
      await expect(page.locator('.sidebar-upload-trigger')).toHaveAttribute(
        'aria-label',
        /активных загрузок: 1/,
      );
      await expect(page.locator('.sidebar-upload-badge')).toHaveText('1');

      // Reopening shows the very same row, still uploading.
      await openDrawer(page);
      await expect(page.getByRole('progressbar')).toBeVisible();
      await expect(page.getByText('keep-going.glb', { exact: true })).toBeVisible();
    } finally {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }

    // With the network restored the upload settles on its own.
    await expect(page.getByText('Готово').first()).toBeVisible({ timeout: 60_000 });
  });

  test('dropping files anywhere in the window opens the drawer and queues them', async ({
    page,
  }) => {
    await library(page, 'drw_dnd');
    await expect(page.getByRole('dialog', { name: DRAWER_NAME })).toHaveCount(0);

    // A real File inside a DataTransfer: the window-level handlers only
    // react when dataTransfer.types contains 'Files'.
    const dataTransfer = await page.evaluateHandle((payload: string) => {
      const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'dropped.glb', { type: 'model/gltf-binary' }));
      return dt;
    }, Buffer.from(buildCubeGlb()).toString('base64'));

    await page.dispatchEvent('.app-content', 'dragenter', { dataTransfer });
    await expect(page.getByText('Отпустите файлы, чтобы загрузить')).toBeVisible();

    await page.dispatchEvent('.app-content', 'drop', { dataTransfer });
    await expect(page.getByRole('dialog', { name: DRAWER_NAME })).toBeVisible();
    await expect(page.getByText('dropped.glb', { exact: true })).toBeVisible();
    await expect(page.getByText('Готово').first()).toBeVisible();
  });

  test('the keyboard path of the file picker works («Выбрать файл» + Enter)', async ({ page }) => {
    await library(page, 'drw_keyboard');
    await openDrawer(page);

    const browse = page.getByRole('button', { name: 'Выбрать файл' });
    await browse.focus();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      browse.press('Enter'),
    ]);
    await chooser.setFiles({
      name: 'keyboard.glb',
      mimeType: 'model/gltf-binary',
      buffer: Buffer.from(buildCubeGlb()),
    });

    await expect(page.getByText('keyboard.glb')).toBeVisible();
    await expect(page.getByText('Готово').first()).toBeVisible();
  });

  test('mobile 390x844: a full-width bottom sheet that never stretches the document', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await library(page, 'drw_mobile');

    await page.locator('.app-topbar .app-upload-toggle').click();
    const drawer = page.getByRole('dialog', { name: DRAWER_NAME });
    await expect(drawer).toBeVisible();
    // The entry animation is a transform: measure the settled sheet.
    await page.waitForTimeout(400);

    const box = await drawer.boundingBox();
    expect(box, 'drawer has no box').not.toBeNull();
    expect(box!.width, 'bottom sheet must span the viewport').toBeGreaterThan(380);
    expect(box!.y, 'bottom sheet starts below the top edge').toBeGreaterThan(60);
    expect(box!.y + box!.height, 'bottom sheet reaches the viewport bottom').toBeGreaterThan(830);

    const m = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
      sh: document.documentElement.scrollHeight,
      ch: document.documentElement.clientHeight,
    }));
    expect(m.sw, 'horizontal document overflow').toBeLessThanOrEqual(m.cw);
    expect(m.sh, 'vertical document overflow').toBeLessThanOrEqual(m.ch);
  });
});
