import { expect, test, type Page } from '@playwright/test';
import { buildCubeGlb, buildCorruptGlb, buildLargeGlb } from '../src/test/glbfactory';
import {
  apiHeaders,
  baseUrl,
  minimalGlb,
  registerViaUi,
  uniqueLogin,
  waitForDrawn,
} from './helpers';

// Uploading a ~22 MB file under CDP throttling is the slow part.
test.describe.configure({ timeout: 90_000 });

const INPUT_LABEL = 'Файлы для загрузки';
const LIBRARY_EMPTY = 'У вас пока нет моделей.';
const DRAWER_NAME = 'Загрузка моделей';

/**
 * Opens the upload drawer (3c.7b-3). The queue lives on the page, so the
 * panel is a drawer now: the desktop trigger is the sidebar entry, the
 * mobile one is the topbar button (the topbar is hidden on desktop and
 * the sidebar is a closed drawer on mobile).
 */
async function openUploadDrawer(page: Page) {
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

async function pickFile(page: Page, name: string, buffer: Buffer) {
  await openUploadDrawer(page);
  await page.getByLabel(INPUT_LABEL).setInputFiles({
    name,
    mimeType: 'model/gltf-binary',
    buffer,
  });
}

/**
 * Create requests issued by the SPA (POST /api/models). The presigned flow
 * is the only model-creation path (the legacy multipart /api/files/upload
 * was removed in step 5.5); nothing else in the app creates models.
 */
function trackCreateRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (req.method() === 'POST' && url.includes('/api/models') && !url.includes('/complete')) {
      urls.push(url);
    }
  });
  return urls;
}

/** Creates N Pending models via the API without uploading the object. */
async function createPendingModels(page: Page, count: number) {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: `pending-${i}.glb`,
        fileName: `pending-${i}.glb`,
        sizeBytes: minimalGlb().byteLength,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    ids.push(((await create.json()) as { id: string }).id);
  }
  return ids;
}

test.describe('SPA presigned upload panel (step 5.3)', () => {
  test('uploads a valid GLB, the library shows it, and the viewer opens @https @smoke', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_ok'));
    await expect(page).toHaveURL(/\/spa\/library/);
    // The queue row also shows the file name, and the 3c.7b-2 placeholder
    // (legacy SVG) repeats it inside the card: the card's name is the h2.
    const grid = page.locator('ul.library-grid');

    await pickFile(page, 'upload-ok.glb', Buffer.from(buildCubeGlb()));

    // The pipeline strip always renders a «Готово» STAGE label (3c.7b-3), so
    // the settled ROW is asserted by its state class instead (step 6.2).
    const doneRow = page
      .getByRole('region', { name: 'Загрузка моделей' })
      .locator('.upload-row-done', { hasText: 'upload-ok.glb' });
    await expect(doneRow).toHaveCount(1, { timeout: 60_000 });
    // The panel invalidates the models query: the card appears without a reload.
    await expect(grid.getByRole('heading', { name: 'upload-ok.glb' })).toBeVisible();
    // Step 6.5c-1: the card menu now reads «Открыть» (плюс «Скачать модель»/
    // «Версии»), so match the prefix instead of the old exact label.
    await expect(grid.getByRole('link', { name: /^Открыть/ })).toBeVisible();

    // The uploaded model opens in the viewer (step 5.3 acceptance flow).
    // 3c.7b-3: the queue row of the open drawer carries its own «Открыть»
    // (the library card behind the modal drawer is inert).
    await page
      .getByRole('dialog', { name: DRAWER_NAME })
      .getByRole('link', { name: 'Открыть' })
      .click();
    await expect(page).toHaveURL(/\/spa\/models\//);
    await waitForDrawn(page);
  });

  test('uploads two files and shows both in the library', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_two'));
    await expect(page).toHaveURL(/\/spa\/library/);
    const grid = page.locator('ul.library-grid');

    await pickFile(page, 'two-a.glb', Buffer.from(buildCubeGlb()));
    await pickFile(page, 'two-b.glb', Buffer.from(buildCubeGlb()));

    // Both cards appear only after both models are finalized: by that time
    // both queue rows have settled (the «Готово» stage label is always
    // rendered, so the row STATE class is the signal — step 6.2).
    await expect(grid.getByRole('heading', { name: 'two-a.glb' })).toBeVisible({
      timeout: 60_000,
    });
    await expect(grid.getByRole('heading', { name: 'two-b.glb' })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Загрузка моделей' }).locator('.upload-row-done'),
    ).toHaveCount(2);
  });

  test('rejects an oversized file locally and never creates a model', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_big'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const requests = trackCreateRequests(page);
    // The e2e stand limit is 32 MiB; 40 MiB must be stopped by the client.
    const oversized = Buffer.alloc(40 * 1024 * 1024, 1);
    await pickFile(page, 'too-big.glb', oversized);

    await expect(page.getByText(/лимит/).first()).toBeVisible();
    expect(requests).toHaveLength(0);
    await expect(page.getByText(LIBRARY_EMPTY)).toBeVisible();
  });

  test('rejects a non-GLB file locally', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_stl'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const requests = trackCreateRequests(page);
    await pickFile(page, 'model.stl', Buffer.from('solid e2e\nendsolid e2e\n'));

    await expect(page.getByText('Допускается только формат .glb.').first()).toBeVisible();
    expect(requests).toHaveLength(0);
  });

  test('a corrupt GLB gets the 422 message, no retry, and a Failed card', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_corrupt'));
    await expect(page).toHaveURL(/\/spa\/library/);

    await pickFile(page, 'corrupt-upload.glb', Buffer.from(buildCorruptGlb()));

    // The server's ProblemDetails detail (422 from complete), mapped by the panel.
    await expect(
      page.getByText('Файл не является GLB: заголовок не соответствует контейнеру glTF.').first(),
    ).toBeVisible();
    // 422 is a content error: the QUEUE row of THIS file offers no retry (the
    // Failed card does — its retry asks the API, which answers 409 for a
    // non-retryable code, step 6.1). Scoped to the row: a leftover row of
    // another upload must not decide the assertion.
    const failedRow = page
      .getByRole('region', { name: 'Загрузка моделей' })
      .locator('.upload-row', { hasText: 'corrupt-upload.glb' });
    await expect(failedRow).toContainText('Файл не является GLB');
    expect(await failedRow.getByRole('button', { name: 'Повторить' }).count()).toBe(0);
    // The model is Failed on the server: the card is visible with the badge.
    const grid = page.locator('ul.library-grid');
    // A Failed model has no server preview: the placeholder SVG carries the
    // file name too, so the card's name is the h2.
    await expect(grid.getByRole('heading', { name: 'corrupt-upload.glb' })).toBeVisible();
    await expect(grid.getByText('Ошибка обработки')).toBeVisible();
  });

  test('the pending quota 429 shows the server limit and offers a retry', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_quota'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // The e2e stand runs with MODELS_PENDING_QUOTA=3.
    await createPendingModels(page, 3);

    await pickFile(page, 'quota-me.glb', Buffer.from(buildCubeGlb()));

    await expect(
      page.getByText(/Слишком много незавершённых загрузок.*лимит 3/).first(),
    ).toBeVisible();
    // The quota is transient (delete the pendings or wait): the panel offers a retry.
    await expect(page.getByRole('button', { name: 'Повторить' })).toBeVisible();
  });

  test('cancels a mid-upload and the model never appears', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_cancel'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    // ~1.5 MiB/s: a 22 MiB file takes ~15 s to send — plenty of time to cancel.
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: 1.5 * 1024 * 1024,
    });

    try {
      // 22 MiB < the 32 MiB stand limit, so the client lets it through.
      const big = buildLargeGlb({ vertexCount: 1_000_000, triangleCount: 800_000 });
      await pickFile(page, 'cancel-me.glb', Buffer.from(big));

      // While the PUT runs, the Pending row is hidden from the library
      // (the queue row is the only widget for it; the grid scope excludes
      // the queue row, which also shows the file name).
      const grid = page.locator('ul.library-grid');
      await expect(page.getByRole('progressbar')).toBeVisible();
      await expect(grid.getByText('cancel-me.glb', { exact: true })).toHaveCount(0);

      await page.getByRole('button', { name: 'Отменить' }).first().click();
      await expect(page.getByText('Отменено').first()).toBeVisible();
    } finally {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }

    // The cancel deleted the Pending row (best-effort DELETE /api/models/{id}):
    // after a reload the library stays empty.
    await page.reload();
    await expect(page.getByText(LIBRARY_EMPTY)).toBeVisible();
    expect(await page.getByText('cancel-me.glb').count()).toBe(0);
  });

  test('an expired session sends the user to the login screen', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_up_expired'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // Wait until the library has actually rendered its first list result
    // before dropping the cookies. Clearing them while GET /api/models is
    // still in flight makes that request 401 -> refresh (no cookie) -> an
    // *earlier* redirect, and the drawer trigger never appears: the test only
    // looked like a timeout under load (TD-52). With the list settled, the
    // only request left to fail is the create request this test is about.
    await expect(page.getByText(LIBRARY_EMPTY)).toBeVisible();

    await page.context().clearCookies();
    await pickFile(page, 'after-expiry.glb', Buffer.from(buildCubeGlb()));

    // The 401 on the create request (after the refresh fails) redirects the
    // whole app to /spa/login.
    await expect(page).toHaveURL(/\/spa\/login/, { timeout: 15_000 });
  });
});
