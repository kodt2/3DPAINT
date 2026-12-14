import { expect, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E_BASE_URL } from '../playwright.config';
import { buildCubeGlb } from '../src/test/glbfactory';

/**
 * E2E helpers shared by auth.spec.ts and library.spec.ts.
 *
 * Every API call goes through the Gateway (the make-e2e stand's Gateway;
 * see the make target). Mutations to /api/** must carry an Origin header —
 * the Gateway's CSRF check (ADR 0011) rejects state-changing requests
 * without a matching Origin, exactly like a real browser page.
 */
export const baseUrl = E2E_BASE_URL;
/** The gateway's public origin (same as the page's own origin). */
export const origin = E2E_BASE_URL;

export function uniqueLogin(prefix = 'e2e'): string {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
}

/**
 * Headers for API calls that need the session: the public Origin (CSRF
 * check) and the session cookie copied explicitly from the browser
 * context. The explicit Cookie header (instead of relying on the page's
 * API context cookie sync) makes the calls deterministic.
 */
export async function apiHeaders(page: Page): Promise<Record<string, string>> {
  const cookies = await page.context().cookies();
  return {
    origin,
    cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
  };
}

/**
 * The auth screen (3c.7b-1) renders both faces (login and register) in the
 * DOM at once; the hidden one is inert + aria-hidden. Label queries match
 * both faces (Playwright's label engine ignores aria-hidden), so every
 * auth label query must be scoped to a face with this helper.
 */
export function authFace(page: Page, side: 'login' | 'register') {
  return page.locator(`[data-auth-face="${side}"]`);
}

/**
 * Waits for the auth POST the SPA fires on submit, so the caller's own
 * assertion (URL / message) starts AFTER the server answered. Password hashing
 * in the Auth service is CPU-bound and the default expect timeout is 5 s: under
 * a loaded host the click -> response -> router -> render chain occasionally
 * exceeded it and the spec failed with "still on /spa/register" although the
 * request was fine (one observation 2026-12-14, verify-speed run). This does NOT
 * weaken anything: the callers still assert the resulting URL/state, and a slow
 * or failing service still fails the spec — only the server-side latency moves
 * out of the 5 s URL window. A missing response is not swallowed: the bounded
 * wait falls through and the caller's assertion fails as before.
 */
async function awaitAuthPost(page: Page, path: '/api/auth/register' | '/api/auth/login') {
  const response = page
    .waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === path, {
      timeout: 20_000,
    })
    .catch(() => undefined);
  return response;
}

/**
 * Registers a new account through the SPA. The UI flow is kept on purpose (it
 * is part of what the suite exercises); only the response is awaited, see
 * awaitAuthPost. Callers assert the URL (success lands in /spa/library,
 * failures stay on /spa/register with the ProblemDetails message).
 */
export async function registerViaUi(page: Page, login: string) {
  await page.goto('/spa/register');
  const face = authFace(page, 'register');
  await face.getByLabel('Полное имя').fill('E2E Tester');
  await face.getByLabel('Дата рождения').fill('1995-01-15');
  await face.getByLabel('Логин').fill(login);
  await face.getByLabel('Пароль').fill('e2e-secret-1');
  const answered = awaitAuthPost(page, '/api/auth/register');
  await face.getByRole('button', { name: 'Зарегистрироваться' }).click();
  await answered;
}

/** Logs in through the SPA (same response-wait as registerViaUi). */
export async function loginViaUi(page: Page, login: string, password = 'e2e-secret-1') {
  await page.goto('/spa/login');
  const face = authFace(page, 'login');
  await face.getByLabel('Логин').fill(login);
  await face.getByLabel('Пароль').fill(password);
  const answered = awaitAuthPost(page, '/api/auth/login');
  await face.getByRole('button', { name: 'Войти' }).click();
  await answered;
}

/**
 * Uploads a model through the presigned flow (step 5.3, ADR 0021):
 *   1. POST /api/models               -> 201 {id, uploadUrl, headers}
 *   2. PUT  <uploadUrl>               -> the object lands in S3
 *   3. POST /api/models/{id}/complete -> 200 (Ready, TEMP until Phase 6)
 *
 * Every call goes through the page's request context: the session cookie
 * and, on the https stand, the browser's trust of Caddy's internal CA
 * (the spki-list launch argument) are inherited automatically.
 */
export async function presignedUpload(
  page: Page,
  fileName: string,
  glb: ArrayBuffer | Buffer,
): Promise<{ id: string; name: string }> {
  const create = await page.request.post(`${baseUrl}/api/models`, {
    headers: await apiHeaders(page),
    data: {
      name: fileName,
      fileName,
      sizeBytes: glb.byteLength,
      contentType: 'model/gltf-binary',
    },
  });
  if (create.status() !== 201) {
    throw new Error(`presigned create failed: ${create.status()} ${await create.text()}`);
  }
  const created = (await create.json()) as {
    id: string;
    uploadUrl: string;
    headers?: Record<string, string> | null;
  };
  const put = await page.request.put(created.uploadUrl, {
    data: Buffer.from(glb),
    // Only the server-recommended headers (Content-Type) — nothing extra.
    headers: created.headers ?? {},
  });
  if (put.status() !== 200) {
    throw new Error(`presigned PUT failed: ${put.status()} ${await put.text()}`);
  }
  const complete = await page.request.post(`${baseUrl}/api/models/${created.id}/complete`, {
    headers: await apiHeaders(page),
  });
  if (complete.status() !== 200) {
    throw new Error(`presigned complete failed: ${complete.status()} ${await complete.text()}`);
  }
  // Step 6.1: complete() only QUEUES the model (Uploaded -> Processing); the
  // Processing worker answers with ModelProcessed a few seconds later. The
  // helpers wait for the terminal state so a spec can assert on the finished
  // model (Ready with the processed preview) instead of racing the worker.
  const status = await waitForTerminalStatus(page, created.id);
  if (status !== 'Ready') {
    // Include the stored code/reason: a Failed model must always be
    // diagnosable from the test output alone (step 6.2).
    const detail = await page.request.get(`${baseUrl}/api/models/${created.id}`, {
      headers: await apiHeaders(page),
    });
    const body = (await detail.json()) as { failureCode?: string; failureReason?: string };
    throw new Error(
      `presigned upload: model ${created.id} ended in ${status} ` +
        `(code=${body.failureCode ?? 'none'}, reason=${body.failureReason ?? 'none'})`,
    );
  }
  return { id: created.id, name: fileName };
}

/**
 * Polls GET /api/models/{id} until the model leaves the pipeline
 * (Ready/Failed) and returns that status. The deadline is generous (4 min):
 * the stand's worker renders one model at a time (`prefetch=1`, step 6.2), so
 * a model queued behind a whole parallel spec run legitimately waits minutes.
 */
export async function waitForTerminalStatus(page: Page, id: string): Promise<string> {
  const deadline = Date.now() + 240_000;
  let status = 'Processing';
  while (Date.now() < deadline) {
    const response = await page.request.get(`${baseUrl}/api/models/${id}`, {
      headers: await apiHeaders(page),
    });
    if (response.status() === 200) {
      status = ((await response.json()) as { status: string }).status;
      if (status !== 'Processing' && status !== 'Uploaded') {
        return status;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`model ${id} stayed in ${status} (the Processing worker did not finish it)`);
}

/** Uploads a minimal GLB under the given name (fixtures for other specs). */
export async function uploadModel(
  page: Page,
  fileName: string,
): Promise<{ id: string; name: string }> {
  return presignedUpload(page, fileName, minimalGlb());
}

/**
 * Starts a presigned upload but never uploads or completes it: the model
 * row stays in the Pending state (fixture for status-dependent UI tests).
 * The throwaway stand's Pending quota (MODELS_PENDING_QUOTA) is per-user,
 * and every test uses a fresh user, so this cannot starve other specs.
 */
export async function createPendingModel(
  page: Page,
  fileName: string,
  sizeBytes = 1024,
): Promise<{ id: string; name: string }> {
  const create = await page.request.post(`${baseUrl}/api/models`, {
    headers: await apiHeaders(page),
    data: {
      name: fileName,
      fileName,
      sizeBytes,
      contentType: 'model/gltf-binary',
    },
  });
  if (create.status() !== 201) {
    throw new Error(`presigned create failed: ${create.status()} ${await create.text()}`);
  }
  const created = (await create.json()) as { id: string };
  return { id: created.id, name: fileName };
}

/**
 * Sets a model's status directly in the throwaway e2e stand's database.
 *
 * Only `Uploaded` and `Processing` need this: they are pipeline-internal
 * states that the public API cannot produce while the TEMP finalize
 * (ADR 0021 §5) runs in the same request (a completed upload lands in
 * Ready within one round trip). The stand is a disposable compose project
 * torn down after the run (make e2e / make e2e-https / make screenshots),
 * so this cannot touch real data. The dev DB credentials from infra/.env
 * are used for the exec; they are never logged.
 *
 * The stand is detected from E2E_BASE_URL: an https:// base is the Caddy
 * TLS stand (project 3dpaint-e2e-https, compose.https.yml + profile https),
 * anything else is the plain stand (project 3dpaint-e2e). `make acceptance`
 * runs the same specs on a third, isolated stand (project
 * 3dpaint-acceptance), so E2E_COMPOSE_PROJECT overrides the detected name.
 */
function composeProject(https: boolean): string {
  return process.env.E2E_COMPOSE_PROJECT ?? (https ? '3dpaint-e2e-https' : '3dpaint-e2e');
}
export function setModelStatusDb(modelId: string, status: 'Uploaded' | 'Processing') {
  // helpers.ts lives in frontend/e2e/; the repo root is two levels up.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const env: Record<string, string> = {};
  for (const line of readFileSync(path.join(repoRoot, 'infra', '.env'), 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  const { DB_NAME, DB_USER, DB_PASSWORD } = env;
  if (!DB_NAME || !DB_USER || !DB_PASSWORD) {
    throw new Error('setModelStatusDb: infra/.env is missing DB_NAME/DB_USER/DB_PASSWORD');
  }
  const https = baseUrl.startsWith('https://');
  const project = composeProject(https);
  const httpsFiles = https ? ' -f infra/compose.https.yml --profile https' : '';
  const sql = `UPDATE "Models" SET status='${status}', updated_at=now() WHERE id='${modelId}'`;
  execSync(
    `docker compose -p ${project} -f infra/compose.yml -f infra/compose.override.yml ` +
      `-f infra/compose.e2e.yml${httpsFiles} exec -T db env PGPASSWORD=${DB_PASSWORD} ` +
      `psql -U ${DB_USER} -d ${DB_NAME} -c ${JSON.stringify(sql)}`,
    { cwd: repoRoot, stdio: 'pipe' },
  );
}

/**
 * Stops or starts the Processing worker of the throwaway stand (step 6.1).
 *
 * The pipeline is asynchronous, so "the broker queue keeps the message while
 * the worker is down" can only be tested against a really stopped container.
 * The stand is disposable (make e2e tears it down), and the worker holds no
 * state: stopping it is exactly the outage the outbox/queue must survive.
 */
export function pauseProcessingWorker(paused: boolean): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const https = baseUrl.startsWith('https://');
  const project = composeProject(https);
  const httpsFiles = https ? ' -f infra/compose.https.yml --profile https' : '';
  execSync(
    `docker compose -p ${project} -f infra/compose.yml -f infra/compose.override.yml ` +
      `-f infra/compose.e2e.yml${httpsFiles} ${paused ? 'pause' : 'unpause'} processing`,
    { cwd: repoRoot, stdio: 'pipe' },
  );
}

/**
 * Presigned upload whose complete is expected to fail (422, e.g. a corrupt
 * GLB): returns the id of the model left in the Failed state.
 */
export async function uploadExpectingFailed(
  page: Page,
  fileName: string,
  glb: ArrayBuffer | Buffer,
): Promise<{ id: string; name: string }> {
  const create = await page.request.post(`${baseUrl}/api/models`, {
    headers: await apiHeaders(page),
    data: {
      name: fileName,
      fileName,
      sizeBytes: Buffer.from(glb).byteLength,
      contentType: 'model/gltf-binary',
    },
  });
  if (create.status() !== 201) {
    throw new Error(`presigned create failed: ${create.status()} ${await create.text()}`);
  }
  const created = (await create.json()) as {
    id: string;
    uploadUrl: string;
    headers?: Record<string, string> | null;
  };
  const put = await page.request.put(created.uploadUrl, {
    data: Buffer.from(glb),
    headers: created.headers ?? {},
  });
  if (put.status() !== 200) {
    throw new Error(`presigned PUT failed: ${put.status()} ${await put.text()}`);
  }
  const complete = await page.request.post(`${baseUrl}/api/models/${created.id}/complete`, {
    headers: await apiHeaders(page),
  });
  if (complete.status() !== 422) {
    throw new Error(
      `presigned complete: expected 422, got ${complete.status()} ${await complete.text()}`,
    );
  }
  return { id: created.id, name: fileName };
}

/**
 * Upload whose `complete` succeeds (200) but which the Processing worker
 * rejects asynchronously (step 6.2): returns the id, the terminal status and
 * the stored failure reason/code of the Failed model.
 */
export async function uploadExpectingProcessingFailure(
  page: Page,
  fileName: string,
  glb: ArrayBuffer | Buffer,
): Promise<{ id: string; status: string; reason: string; code: string }> {
  const bytes = Buffer.from(glb);
  const create = await page.request.post(`${baseUrl}/api/models`, {
    headers: await apiHeaders(page),
    data: {
      name: fileName,
      fileName,
      sizeBytes: bytes.byteLength,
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
    data: bytes,
    headers: created.headers ?? {},
  });
  expect(put.status()).toBe(200);
  const complete = await page.request.post(`${baseUrl}/api/models/${created.id}/complete`, {
    headers: await apiHeaders(page),
  });
  expect(complete.status()).toBe(200);

  const status = await waitForTerminalStatus(page, created.id);
  const detail = await page.request.get(`${baseUrl}/api/models/${created.id}`, {
    headers: await apiHeaders(page),
  });
  const body = (await detail.json()) as { failureReason?: string; failureCode?: string };
  return {
    id: created.id,
    status,
    reason: body.failureReason ?? '',
    code: body.failureCode ?? '',
  };
}

/**
 * A minimal GLB with a broken magic: the server rejects it on complete
 * (422, the model stays Failed) and the viewer shows its parse-error
 * state (step 3c.6 screenshots).
 */
export function corruptGlb(): Buffer {
  const buf = minimalGlb();
  buf.writeUInt32LE(0x00112233, 0);
  return buf;
}

/**
 * The smallest GLB the WHOLE pipeline accepts: a real cube (24 vertices,
 * 12 triangles, UVs) built in memory. Since step 6.2 the Processing worker
 * validates geometry, so a header-only GLB with an empty asset is rejected
 * with `corrupt` ("no geometry") — the fixtures must be renderable.
 * Exported for the presigned-upload spec (step 5.2) and the status fixtures.
 */
export function minimalGlb(): Buffer {
  return Buffer.from(buildCubeGlb());
}

/** Shared viewer/wait helpers (compressed-glb.spec.ts, https-viewer.spec.ts). */

export const DRAWN_TIMEOUT = 30_000;

/** Uploads an arbitrary GLB payload under the given file name. */
export async function uploadGlbBuffer(
  page: Page,
  fileName: string,
  glb: ArrayBuffer,
): Promise<{ id: string }> {
  const { id } = await presignedUpload(page, fileName, glb);
  return { id };
}

export async function openViewer(page: Page, id: string) {
  await page.goto(`/spa/models/${id}`);
}

/**
 * Waits until the viewer signals a frame was drawn (data-viewer-drawn on
 * the canvas wrapper). A raw "the canvas exists" check is not enough: the
 * canvas is mounted before the (possibly compressed) GLB decodes.
 */
export async function waitForDrawn(page: Page) {
  await expect
    .poll(async () => page.locator('.viewer-canvas-wrap').getAttribute('data-viewer-drawn'), {
      timeout: DRAWN_TIMEOUT,
    })
    .toBe('true');
}

/** One row of the "Информация о модели" side panel (label + value). */
export function infoRow(page: Page, label: string) {
  const panel = page.getByRole('complementary', { name: 'Информация о модели' });
  return panel.locator('.viewer-info-list > div').filter({ hasText: label });
}

/**
 * Collects every network request the page makes (blob:/data: worker URLs are
 * excluded — they are in-memory, not network).
 */
export function trackRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith('blob:') && !url.startsWith('data:')) {
      urls.push(url);
    }
  });
  return urls;
}

/**
 * ADR 0014: the viewer must not fetch decoders (or anything else) from a
 * third-party host. In the e2e stand every legitimate target is local:
 * the Gateway origin (SPA, decoder assets) and the S3 endpoint (the
 * presigned model download).
 */
export function expectOnlyLocalRequests(urls: string[]) {
  const external = urls.filter((url) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1';
  });
  expect(external, `external requests: ${external.join(', ')}`).toEqual([]);
}
