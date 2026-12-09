import { expect, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E_BASE_URL } from '../playwright.config';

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
 * Registers a new account through the SPA. Deliberately does NOT wait for
 * the result: callers assert the URL (success lands in /spa/library,
 * failures stay on /spa/register with the ProblemDetails message).
 */
export async function registerViaUi(page: Page, login: string) {
  await page.goto('/spa/register');
  const face = authFace(page, 'register');
  await face.getByLabel('Полное имя').fill('E2E Tester');
  await face.getByLabel('Дата рождения').fill('1995-01-15');
  await face.getByLabel('Логин').fill(login);
  await face.getByLabel('Пароль').fill('e2e-secret-1');
  await face.getByRole('button', { name: 'Зарегистрироваться' }).click();
}

/** Logs in through the SPA (no waiting; callers assert the outcome). */
export async function loginViaUi(page: Page, login: string, password = 'e2e-secret-1') {
  await page.goto('/spa/login');
  const face = authFace(page, 'login');
  await face.getByLabel('Логин').fill(login);
  await face.getByLabel('Пароль').fill(password);
  await face.getByRole('button', { name: 'Войти' }).click();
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
    throw new Error(`presigned upload: model ${created.id} ended in ${status}`);
  }
  return { id: created.id, name: fileName };
}

/**
 * Polls GET /api/models/{id} until the model leaves the pipeline
 * (Ready/Failed) and returns that status. Throws after 90 s: the stand's
 * worker is fast (a few seconds), so a longer wait means the queue is broken.
 */
export async function waitForTerminalStatus(page: Page, id: string): Promise<string> {
  const deadline = Date.now() + 90_000;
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
 * anything else is the plain stand (project 3dpaint-e2e).
 */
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
  const project = https ? '3dpaint-e2e-https' : '3dpaint-e2e';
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
  const project = https ? '3dpaint-e2e-https' : '3dpaint-e2e';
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
 * The smallest GLB the backend accepts: 12-byte header + one JSON chunk
 * (an empty asset), no BIN chunk. The backend only checks extension and
 * size (thumbnails are generated on the server side). Exported for the
 * presigned-upload spec (step 5.2), which uploads it to the presigned URL.
 */
export function minimalGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' } }), 'utf8');
  const jsonPadded = Math.ceil(json.length / 4) * 4;
  const total = 12 + 8 + jsonPadded;
  const buf = Buffer.alloc(total);
  buf.writeUInt32LE(0x46546c67, 0); // magic 'glTF'
  buf.writeUInt32LE(2, 4); // version
  buf.writeUInt32LE(total, 8); // total length
  buf.writeUInt32LE(jsonPadded, 12); // JSON chunk length
  buf.writeUInt32LE(0x4e4f534a, 16); // 'JSON'
  json.copy(buf, 20);
  if (jsonPadded > json.length) {
    buf.fill(0x20, 20 + json.length, 20 + jsonPadded); // space padding
  }
  return buf;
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
