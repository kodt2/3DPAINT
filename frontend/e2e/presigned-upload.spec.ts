import { expect, test } from '@playwright/test';
import {
  apiHeaders,
  baseUrl,
  minimalGlb,
  registerViaUi,
  uniqueLogin,
  waitForTerminalStatus,
} from './helpers';

/**
 * Step 5.2 (ADR 0021): the direct-to-S3 upload flow, end to end through
 * the Gateway. The SPA drives this same flow (step 5.3); this spec keeps
 * exercising the API contract directly, in particular the CORS requirement
 *
 *   1. POST /api/models            -> 201 {id, uploadUrl, expiresAt}
 *   2. PUT  <uploadUrl> (browser)  -> the presigned URL must be usable from
 *      the page origin (CORS) and must point at the PUBLIC S3 endpoint,
 *      never at an internal compose host
 *   3. POST /api/models/{id}/complete -> 200, status Ready (TEMP until
 *      Phase 6 — no processing yet)
 *
 * The PUT is performed from the browser (page.evaluate + fetch) on purpose:
 * a Node-side request would bypass CORS, which is exactly what a real
 * browser enforces.
 */
test.describe('presigned upload API (step 5.2, ADR 0021)', () => {
  test('create -> browser PUT -> complete -> Ready model in the library @https', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_presign_ok'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const glb = new Uint8Array(minimalGlb());

    // 1. Start the upload. The Gateway enforces the Origin check on this
    // POST exactly like on the legacy endpoint.
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: 'presign model',
        fileName: 'presign-ok.glb',
        sizeBytes: glb.length,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    const created = (await create.json()) as {
      id: string;
      uploadUrl: string;
      expiresAt: string;
    };
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);

    // 2. The presigned URL is public: the page's own host, never an
    // internal compose service name.
    const url = new URL(created.uploadUrl);
    expect(url.hostname).toBe('localhost');
    expect(created.uploadUrl).not.toContain('storage:');

    // The URL expires in the configured window (15 minutes by default):
    // not in the past, not "forever".
    const expiresAt = new Date(created.expiresAt).getTime();
    const now = Date.now();
    expect(expiresAt).toBeGreaterThan(now);
    expect(expiresAt - now).toBeLessThan(20 * 60 * 1000);

    // 3. The browser uploads directly to S3 (CORS: the page origin is in
    // the S3 allowedOrigins for this stand).
    const put = await page.evaluate(
      ([uploadUrl, bytes]) =>
        fetch(uploadUrl, {
          method: 'PUT',
          body: bytes,
          headers: { 'Content-Type': 'model/gltf-binary' },
        }).then((r) => r.status),
      [created.uploadUrl, glb] as [string, Uint8Array],
    );
    expect(put).toBe(200);

    // 4. Complete: the object is measured (size match, GLB header) and the
    // model is queued for processing (step 6.1: the answer is `Processing`;
    // the worker finalizes it asynchronously).
    const complete = await page.request.post(
      `${baseUrl}/api/models/${created.id}/complete`,
      { headers: await apiHeaders(page) },
    );
    expect(complete.status()).toBe(200);
    const completed = (await complete.json()) as { id: string; status: string };
    expect(['Processing', 'Ready']).toContain(completed.status);
    expect(await waitForTerminalStatus(page, created.id)).toBe('Ready');

    // 5. The library shows the model (the same listing the SPA renders).
    const list = await page.request.get(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
    });
    expect(list.status()).toBe(200);
    const body = (await list.json()) as {
      items: Array<{ name: string; status: string; sizeBytes: number }>;
    };
    expect(body.items).toHaveLength(1);
    expect(body.items[0].name).toBe('presign model');
    expect(body.items[0].status).toBe('Ready');
    // size_bytes := the MEASURED object size (TD-32 closed).
    expect(body.items[0].sizeBytes).toBe(glb.length);

    // The card appears in the UI after a reload (5.3 wires the panel to
    // this flow; until then the listing is the contract). The card shows
    // the model NAME (the DTO has no fileName field).
    await page.reload();
    await expect(page.getByText('presign model').first()).toBeVisible();
  });

  test('complete without an upload returns 409 and the model stays Pending', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_presign_missing'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const glb = new Uint8Array(minimalGlb());
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: 'no upload',
        fileName: 'missing.glb',
        sizeBytes: glb.length,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    const { id } = (await create.json()) as { id: string };

    const complete = await page.request.post(
      `${baseUrl}/api/models/${id}/complete`,
      { headers: await apiHeaders(page) },
    );
    expect(complete.status()).toBe(409);

    const list = await page.request.get(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
    });
    const body = (await list.json()) as {
      items: Array<{ status: string }>;
    };
    expect(body.items[0].status).toBe('Pending');

    // Pending models carry no download URL (nothing to download).
    const detail = await page.request.get(`${baseUrl}/api/models/${id}`, {
      headers: await apiHeaders(page),
    });
    expect(detail.status()).toBe(200);
    const detailBody = (await detail.json()) as { downloadUrl: string | null };
    expect(detailBody.downloadUrl).toBeNull();
  });

  test('an object larger than the declared size is 422, Failed, object deleted', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_presign_big'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // Declare a small size, upload a bigger object: at complete the
    // measured size differs from the declaration (and exceeds the limit
    // the moment the stand's limit is crossed) -> 422, model Failed,
    // the S3 object deleted.
    const declared = 64;
    const oversized = new Uint8Array(128).fill(0x67);
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: 'size mismatch',
        fileName: 'mismatch.glb',
        sizeBytes: declared,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    const { id, uploadUrl } = (await create.json()) as { id: string; uploadUrl: string };

    const put = await page.evaluate(
      ([url, bytes]) =>
        fetch(url, { method: 'PUT', body: bytes }).then((r) => r.status),
      [uploadUrl, oversized] as [string, Uint8Array],
    );
    expect(put).toBe(200);

    const complete = await page.request.post(
      `${baseUrl}/api/models/${id}/complete`,
      { headers: await apiHeaders(page) },
    );
    expect(complete.status()).toBe(422);

    const list = await page.request.get(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
    });
    const body = (await list.json()) as {
      items: Array<{ status: string; failureReason: string | null }>;
    };
    expect(body.items[0].status).toBe('Failed');
    expect(body.items[0].failureReason).not.toBeNull();
  });

  test('a non-GLB object is 422 at complete', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_presign_nonglb'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const junk = new TextEncoder().encode('definitely not a glb file');
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: 'not a glb',
        fileName: 'junk.glb',
        sizeBytes: junk.length,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    const { id, uploadUrl } = (await create.json()) as { id: string; uploadUrl: string };

    const put = await page.evaluate(
      ([url, bytes]) =>
        fetch(url, { method: 'PUT', body: bytes }).then((r) => r.status),
      [uploadUrl, junk] as [string, Uint8Array],
    );
    expect(put).toBe(200);

    const complete = await page.request.post(
      `${baseUrl}/api/models/${id}/complete`,
      { headers: await apiHeaders(page) },
    );
    expect(complete.status()).toBe(422);
  });

  test('another user cannot complete or delete a foreign model (404)', async ({
    page,
    browser,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_presign_idor_a'));
    await expect(page).toHaveURL(/\/spa\/library/);

    const glb = new Uint8Array(minimalGlb());
    const create = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: 'idor a',
        fileName: 'idor-a.glb',
        sizeBytes: glb.length,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(201);
    const { id } = (await create.json()) as { id: string };

    // User B: a separate context with its own cookie.
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await registerViaUi(pageB, uniqueLogin('e2e_presign_idor_b'));
    await expect(pageB).toHaveURL(/\/spa\/library/);

    const complete = await pageB.request.post(
      `${baseUrl}/api/models/${id}/complete`,
      { headers: await apiHeaders(pageB) },
    );
    expect(complete.status()).toBe(404);

    const del = await pageB.request.delete(`${baseUrl}/api/models/${id}`, {
      headers: await apiHeaders(pageB),
    });
    expect(del.status()).toBe(404);

    await contextB.close();
  });

  test('the Gateway rejects the new POSTs without a matching Origin', async ({
    page,
  }) => {
    await registerViaUi(page, uniqueLogin('e2e_presign_csrf'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // No Origin header at all: the Gateway CSRF check (ADR 0011) applies to
    // the new endpoints like to the legacy ones. (The matching-Origin case
    // is exercised by every other test in this file.)
    const create = await page.request.post(`${baseUrl}/api/models`, {
      data: {
        name: 'csrf',
        fileName: 'csrf.glb',
        sizeBytes: 12,
        contentType: 'model/gltf-binary',
      },
    });
    expect(create.status()).toBe(403);

    const complete = await page.request.post(`${baseUrl}/api/models/missing/complete`);
    expect(complete.status()).toBe(403);
  });
});

/**
 * Step 5.5 (ADR 0021 §11): with the multipart path gone, the Gateway must
 * not accept file-sized request bodies at all. The API surface is small
 * JSON, so the body guard is a fixed 1 MiB: oversized JSON is a 413 at the
 * Gateway, before it reaches any service. (The unit tests cover the
 * YARP route-level guard for /api/**; here real Kestrel is in the loop, so
 * the auth route's global limit is exercised too.)
 */
test.describe('API body guard, 1 MiB (step 5.5, ADR 0021 §11)', () => {
  test('an oversized JSON create request is 413 at the Gateway', async ({ page }) => {
    await registerViaUi(page, uniqueLogin('e2e_body_limit'));
    await expect(page).toHaveURL(/\/spa\/library/);

    // The create DTO has no field that legitimately reaches megabytes; the
    // name is the only string, so it carries the oversized body.
    const response = await page.request.post(`${baseUrl}/api/models`, {
      headers: await apiHeaders(page),
      data: {
        name: 'a'.repeat(2 * 1024 * 1024),
        fileName: 'big.glb',
        sizeBytes: 12,
        contentType: 'model/gltf-binary',
      },
    });
    expect(response.status()).toBe(413);
  });

  test('an oversized JSON login request is 413 as well (no session needed)', async ({
    page,
  }) => {
    // The body limit applies before authentication: no session is required.
    const login = await page.request.post(`${baseUrl}/api/auth/login`, {
      headers: await apiHeaders(page),
      data: { login: 'a'.repeat(2 * 1024 * 1024), password: 'password-123' },
    });
    expect(login.status()).toBe(413);
  });
});
