import { expect, test, type Page } from '@playwright/test';
import {
  apiHeaders,
  baseUrl,
  corruptGlb,
  minimalGlb,
  pauseProcessingWorker,
  registerViaUi,
  setModelStatusDb,
  uniqueLogin,
  uploadExpectingFailed,
  uploadModel,
  waitForTerminalStatus,
} from './helpers';

/**
 * The asynchronous pipeline (step 6.1, ADR 0023): an uploaded model is queued
 * (ModelUploaded), the Processing worker produces the GLB + the preview and
 * answers with ModelProcessed, and the library shows the result.
 *
 * The stand runs the REAL worker (PROCESSING_FAKE=true renders a PNG preview
 * without a 3D engine), so these tests cover the whole chain: SPA -> Models ->
 * RabbitMQ -> Processing -> S3 -> Models -> SPA. Nothing here is mocked; the
 * worker is only paused/started through docker to prove the recovery path.
 */
test.describe('processing pipeline (step 6.1)', () => {
  // Serial: two tests in this file stop/start the shared stand's `processing`
  // container (`docker compose stop/start processing`), which creates/removes a
  // bridge endpoint and triggers `net::ERR_NETWORK_CHANGED` in concurrent browser
  // contexts if run in parallel with other tests in this file or across workers.
  test.describe.configure({ mode: 'serial', timeout: 180_000 });

  const grid = (page: Page) => page.locator('ul.library-grid');
  const cardFor = (page: Page, name: string) =>
    grid(page).locator('li.library-card', { hasText: name });

  /** create + PUT + complete, WITHOUT waiting for the worker (the queue view). */
  async function completeOnly(page: Page, fileName: string): Promise<string> {
    const glb = minimalGlb();
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: fileName,
        fileName,
        sizeBytes: glb.byteLength,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    const created = (await create.json()) as {
      id: string;
      uploadUrl: string;
      headers?: Record<string, string> | null;
    };
    const put = await page.request.put(created.uploadUrl, {
      data: Buffer.from(glb),
      headers: created.headers ?? {},
    });
    expect(put.status()).toBe(200);
    const complete = await page.request.post(`${baseUrl}/api/models/${created.id}/complete`, {
      headers: await apiHeaders(page),
    });
    expect(complete.status()).toBe(200);
    return created.id;
  }

  test('upload -> Обработка -> Готово, and the card shows the real preview', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_ok'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const { id } = await uploadModel(page, 'proc-ok.glb');
    await page.reload();

    // The worker finished (the helper waits for the terminal status); the
    // card renders the processed preview, not the legacy placeholder.
    const card = cardFor(page, 'proc-ok.glb');
    await expect(card.getByText('Готово')).toBeVisible({ timeout: 30_000 });
    const preview = card.locator('img.library-preview');
    await expect(preview).toBeVisible();
    const src = await preview.getAttribute('src');
    expect(src).toContain(`/${id}/preview/preview.png`);
    await expect(card.locator('.library-preview-fallback')).toHaveCount(0);
  });

  test('the queue row walks «Обработка» while the model is Processing', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_stage'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // The worker is paused, so the row cannot leave the «Обработка» stage —
    // that is exactly what the queue must show while the model is queued.
    pauseProcessingWorker(true);
    try {
      const id = await completeOnly(page, 'proc-stage.glb');

      // Open the drawer and upload nothing: the row is created by the API, so
      // assert on the library instead. Then the stage text is checked through
      // the UI upload below.
      await page.reload();
      const card = cardFor(page, 'proc-stage.glb');
      await expect(card.getByText('Обработка…')).toBeVisible({ timeout: 30_000 });
      expect(
        (
          (await (
            await page.request.get(`${baseUrl}/api/models/${id}`, {
              headers: await apiHeaders(page),
            })
          ).json()) as { status: string }
        ).status,
      ).toBe('Processing');

      // «Обработка» is the fourth of the five pipeline stages of a queue row.
      await page.locator('.sidebar-upload-trigger').click();
      const drawer = page.getByRole('dialog', { name: 'Загрузка моделей' });
      await expect(drawer).toBeVisible();
      const pick = (name: string, buffer: Buffer) =>
        page.getByLabel('Файлы для загрузки').setInputFiles({
          name,
          mimeType: 'model/gltf-binary',
          buffer,
        });
      await pick('proc-stage-ui.glb', Buffer.from(minimalGlb()));
      await expect(drawer.getByText('Обработка', { exact: true }).first()).toBeVisible({
        timeout: 60_000,
      });
    } finally {
      pauseProcessingWorker(false);
    }
  });

  test('a stopped worker leaves the model in Processing and it is processed after a restart', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_pause'));
    await expect(page).toHaveURL(/\/spa\/library/);

    pauseProcessingWorker(true);
    let id: string | undefined;
    try {
      id = await completeOnly(page, 'proc-paused.glb');
      await page.reload();

      // Nothing consumes the event: the model stays Processing (the API and
      // the broker keep working, only the worker is down) and the card says so.
      const card = cardFor(page, 'proc-paused.glb');
      await expect(card.getByText('Обработка…')).toBeVisible({ timeout: 30_000 });
      const detail = await page.request.get(`${baseUrl}/api/models/${id}`, {
        headers: await apiHeaders(page),
      });
      expect(detail.status()).toBe(200);
      expect(((await detail.json()) as { status: string }).status).toBe('Processing');
    } finally {
      pauseProcessingWorker(false);
    }

    // The message is still in the queue: the worker picks it up and the
    // polled list flips to Ready with the preview, without a reload.
    expect(await waitForTerminalStatus(page, id!)).toBe('Ready');
    const card = cardFor(page, 'proc-paused.glb');
    await expect(card.getByText('Готово')).toBeVisible({ timeout: 60_000 });
    await expect(card.locator('img.library-preview')).toBeVisible();
  });

  test('a rejected GLB lands in Failed with the reason and «Повторить» explains that it is final', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_fail'));
    await expect(page).toHaveURL(/\/spa\/library/);

    await uploadExpectingFailed(page, 'proc-bad.glb', corruptGlb());
    await page.reload();

    const card = cardFor(page, 'proc-bad.glb');
    await expect(card.getByText('Ошибка обработки')).toBeVisible({ timeout: 30_000 });
    await expect(card.locator('.library-card-failure')).toBeVisible();

    // The retry asks the server: a "not a GLB" failure is not retryable, so
    // the API answers 409 and the card shows its reason instead of silently
    // doing nothing (the button is not hidden — the server decides).
    await card.getByRole('button', { name: 'Повторить' }).click();
    await expect(card.getByRole('alert')).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('Ошибка обработки')).toBeVisible();
  });

  test('deleting a model while it is processing removes it for good', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_del'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const { id, name } = await uploadModel(page, 'proc-del.glb');
    // Freeze the model in Processing (the worker would finish it in seconds):
    // no event is pending for it, so it stays there and the deletion really
    // happens while the model is "in processing".
    setModelStatusDb(id, 'Processing');
    await page.reload();

    const card = cardFor(page, name);
    await expect(card.getByText('Обработка…')).toBeVisible({ timeout: 30_000 });

    await card.getByRole('button', { name: 'Удалить' }).click();
    await card.getByRole('button', { name: 'Да, удалить' }).click();
    await expect(card).toHaveCount(0, { timeout: 30_000 });

    // The list keeps polling (the stale Processing card is gone, but give the
    // pipeline a moment): the deleted model must not come back.
    await page.waitForTimeout(8_000);
    await expect(cardFor(page, name)).toHaveCount(0);
  });
});
