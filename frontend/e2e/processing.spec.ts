import { expect, test, type Page } from '@playwright/test';
import { buildDracoCubeGlb } from '../src/test/gltf-fixture';
import {
  apiHeaders,
  baseUrl,
  corruptGlb,
  minimalGlb,
  pauseProcessingWorker,
  presignedUpload,
  registerViaUi,
  setModelStatusDb,
  uniqueLogin,
  uploadExpectingFailed,
  uploadExpectingProcessingFailure,
  uploadModel,
  waitForTerminalStatus,
} from './helpers';

/**
 * The asynchronous pipeline (step 6.1/6.2, ADR 0023, ADR 0024): an uploaded
 * model is queued (ModelUploaded), the real Processing worker validates the GLB
 * in an isolated child process, renders a 512x512 WebP preview in headless
 * Chromium + Three.js (SwiftShader), uploads model.glb + preview.webp, and
 * answers with ModelProcessed.
 */
test.describe('processing pipeline (step 6.1/6.2)', () => {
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

  test('upload -> Обработка -> Готово, and the card shows the real WebP preview (non-blank)', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_ok'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const { id } = await uploadModel(page, 'proc-ok.glb');
    await page.reload();

    // The worker finished (the helper waits for the terminal status); the
    // card renders the processed WebP preview, not the legacy placeholder.
    const card = cardFor(page, 'proc-ok.glb');
    await expect(card.getByText('Готово')).toBeVisible({ timeout: 30_000 });
    const preview = card.locator('img.library-preview');
    await expect(preview).toBeVisible();
    const src = await preview.getAttribute('src');
    expect(src).toContain(`/${id}/preview/preview.webp`);
    await expect(card.locator('.library-preview-fallback')).toHaveCount(0);

    // The preview is a REAL rendered image, not the placeholder SVG: fetch it
    // with CORS (the S3 policy allows the page origin) and verify the WebP
    // container, its 512x512 dimensions and a non-trivial payload. The pixels
    // themselves are asserted in the Processing test suite (Pillow), where the
    // canvas is not subject to browser cross-origin/decoding quirks.
    const previewStats = await page.evaluate(async (url: string) => {
      const res = await fetch(url, { mode: 'cors' });
      const buf = new Uint8Array(await res.arrayBuffer());
      const ascii = (offset: number, length: number) =>
        String.fromCharCode(...buf.slice(offset, offset + length));
      let width = 0;
      let height = 0;
      const chunk = ascii(12, 4);
      if (chunk === 'VP8X') {
        width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      } else if (chunk === 'VP8 ') {
        width = (buf[26] | (buf[27] << 8)) & 0x3fff;
        height = (buf[28] | (buf[29] << 8)) & 0x3fff;
      } else if (chunk === 'VP8L') {
        const bits = buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24);
        width = (bits & 0x3fff) + 1;
        height = ((bits >> 14) & 0x3fff) + 1;
      }
      return {
        riff: ascii(0, 4),
        format: ascii(8, 4),
        chunk,
        width,
        height,
        bytes: buf.length,
      };
    }, src!);
    expect(previewStats.riff).toBe('RIFF');
    expect(previewStats.format).toBe('WEBP');
    expect(previewStats.bytes).toBeGreaterThan(1000);
    expect(previewStats.width).toBe(512);
    expect(previewStats.height).toBe(512);

  });

  test('Draco-compressed GLB is decoded and processed into Ready with a WebP preview', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_draco'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const { id } = await presignedUpload(page, 'proc-draco.glb', await buildDracoCubeGlb());
    await page.reload();

    const card = cardFor(page, 'proc-draco.glb');
    await expect(card.getByText('Готово')).toBeVisible({ timeout: 30_000 });
    const src = await card.locator('img.library-preview').getAttribute('src');
    expect(src).toContain(`/${id}/preview/preview.webp`);
  });

  test('a corrupt JSON GLB fails asynchronously in Processing with code corrupt and reason', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_corrupt_async'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // Passes the 12-byte GLB header check in Models complete(), then fails in
    // the Processing worker because the JSON chunk is invalid.
    const badJson = Buffer.concat([
      Buffer.from('glTF'),
      Buffer.from([2, 0, 0, 0]),
      (() => {
        const b = Buffer.alloc(8);
        b.writeUInt32LE(36, 0);
        b.writeUInt32LE(0x4e4f534a, 4);
        return b;
      })(),
      Buffer.from('{"asset":{"version":"2.0"},"meshes":[broken!!'),
    ]);
    const failed = await uploadExpectingProcessingFailure(page, 'async-corrupt.glb', badJson);
    expect(failed.status).toBe('Failed');

    await page.reload();
    const card = cardFor(page, 'async-corrupt.glb');
    await expect(card.getByText('Ошибка обработки')).toBeVisible({ timeout: 30_000 });
    await expect(card.locator('.library-card-failure')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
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

  test('a rejected GLB lands in Failed with the reason, hides «Повторить», and API retry is 409', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_proc_fail'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const { id } = await uploadExpectingFailed(page, 'proc-bad.glb', corruptGlb());
    await page.reload();

    const card = cardFor(page, 'proc-bad.glb');
    await expect(card.getByText('Ошибка обработки')).toBeVisible({ timeout: 30_000 });
    await expect(card.locator('.library-card-failure')).toBeVisible();

    // TD-47: for non-retryable failure codes (e.g. not_glb), the card hides
    // «Повторить», while the server remains authoritative (409 on direct POST).
    await expect(card.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
    const retry = await page.request.post(`${baseUrl}/api/models/${id}/retry`, {
      headers: await apiHeaders(page),
    });
    expect(retry.status()).toBe(409);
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
