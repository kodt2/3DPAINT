import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

/**
 * E2E runs against the Gateway — the same entry point a real browser uses —
 * never straight to the Models service or Vite. The host is "localhost" (not
 * 127.0.0.1) on purpose: the browser sends it in the Origin header, and the
 * Gateway only accepts http://localhost:{WEB_PORT} by default (CSRF check).
 *
 * Base URL resolution:
 *   1. E2E_BASE_URL (explicit, e.g. http://localhost:18080);
 *   2. http://localhost:{WEB_PORT} (the port published by infra/compose.yml);
 *   3. http://localhost:8080 (project default from infra/env/.env.example).
 */
export const E2E_BASE_URL =
  process.env.E2E_BASE_URL ??
  (process.env.WEB_PORT ? `http://localhost:${process.env.WEB_PORT}` : 'http://localhost:8080');

/**
 * The Models service's direct port (compose.e2e.yml, Makefile `e2e` / `e2e-https`).
 * Used only by the upload-limit test that must verify the Models service enforces
 * MAX_UPLOAD_BYTES without the Gateway. This is a node-side request (not a
 * browser), so 127.0.0.1 is fine — the CSRF/Origin rules do not apply.
 */
export const E2E_MODELS_URL = process.env.E2E_MODELS_URL ?? 'http://127.0.0.1:18081';

/**
 * The https e2e stand (Makefile `e2e-https`, step H) serves the site and S3
 * through Caddy with its internal CA. Instead of installing that root into
 * the host trust store, Chromium is told to trust exactly those certificates:
 * the SHA-256 of each SubjectPublicKeyInfo (the spki-list flag ignores cert
 * errors only for the listed certificates — any other one is still rejected).
 * E2E_CUSTOM_CA = comma-separated paths to the CA PEMs (PEM). Caddy's
 * internal PKI is a root -> intermediate -> leaf hierarchy and it presents
 * only [leaf, intermediate] in the chain, so the INTERMEDIATE's SPKI must be
 * listed (the root is never presented and its hash would not match).
 */
function caddyCaArg(): string | undefined {
  const caList = process.env.E2E_CUSTOM_CA;
  if (!caList) return undefined;
  const spkiHashes = caList
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((caPath) => {
      const cert = new X509Certificate(readFileSync(caPath, 'utf8'));
      const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
      return createHash('sha256').update(spki).digest('base64');
    });
  return `--ignore-certificate-errors-spki-list=${spkiHashes.join(',')}`;
}

const chromiumArgs = caddyCaArg() ? [caddyCaArg()!] : [];

const baseURL = E2E_BASE_URL;

/**
 * Expectation timeout. The default is Playwright's 5 s; the e2e-https stand
 * (Makefile `e2e-https`, TD-38) raises it to 15 s via E2E_EXPECT_TIMEOUT_MS:
 * the redirect chains behind Caddy/TLS can exceed 5 s under host load.
 */
const expectTimeoutMs = Number(process.env.E2E_EXPECT_TIMEOUT_MS ?? 5_000);

export default defineConfig({
  testDir: './e2e',
  // The short-token spec needs its own stand (5-second access tokens, see
  // playwright.short.config.ts / Makefile `e2e-short`) and is excluded here.
  testIgnore: ['**/short-token.spec.ts'],
  // Step 6.2: `complete()` only queues the model; the real worker (GLB
  // validation + headless WebGL render) finishes seconds later, so a test
  // that uploads and then asserts on the finished model needs more than the
  // 30 s default under the full parallel suite.
  timeout: 120_000,
  // Step 6.2: every upload is now validated + rendered by the real worker
  // (one task at a time, CPU-bound SwiftShader), so the suite runs with a
  // bounded parallelism.
  //
  // TD-52: 3 Chromium instances next to the stand's SwiftShader renderer were
  // enough to push a *different* random set of tests into their timeouts on a
  // loaded host. The default is 2 now (E2E_WORKERS overrides it, e.g. on a
  // dedicated CI box), and `make verify-full` additionally stops the dev stack
  // for the duration of the run.
  workers: Number(process.env.E2E_WORKERS ?? 2),
  expect: { timeout: expectTimeoutMs },
  retries: 0,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  // The project name selects the browser; "browser" cannot be set in
  // "use" in current Playwright.
  projects: [
    { name: 'chromium', use: { launchOptions: { args: chromiumArgs } } },
    {
      // Step 3c.7b-2a: the headless default hides scrollbars —
      // `--hide-scrollbars` is in playwright-core's chromiumSwitches for the
      // headless shell (confirmed against the installed Playwright 1.65.1
      // source: playwright-core/lib/coreBundle.js, ChromiumSwitches), so
      // classic-scrollbar layout bugs (15px gutter, 100vw anchors, elements
      // pinned to the viewport edge) are invisible in the default project.
      // This project removes that default flag: the classic scrollbars take
      // real layout space (innerWidth 1280 -> clientWidth 1265) and make the
      // gutter visible to assertions. Only the viewport-overflow guard and
      // the 3c7b2a reference frames run here; the rest of the suite is
      // identical to the default project (the shared overflow spec runs in
      // both). See ADR 0022 "Поправка 3c.7b-2a".
      name: 'chromium-classic-scrollbars',
      use: {
        browserName: 'chromium',
        launchOptions: {
          args: chromiumArgs,
          ignoreDefaultArgs: ['--hide-scrollbars'],
        },
      },
      testMatch: ['**/viewport-overflow.spec.ts', '**/design-screenshots-3c7b2a.spec.ts'],
    },
    {
      // Step 3c.7b-4: the auth screen's live 3D scene needs a WebGL context.
      // Plain headless Chromium has none, so the live-scene assertions run
      // here with SwiftShader (the same approach as the processing
      // renderer). Only the specs that really need WebGL are matched: the
      // canonical design frames stay on the default project.
      name: 'chromium-webgl',
      use: {
        browserName: 'chromium',
        launchOptions: {
          args: [
            ...chromiumArgs,
            '--enable-unsafe-swiftshader',
            '--use-gl=angle',
            '--use-angle=swiftshader',
          ],
        },
      },
      testMatch: [
        '**/auth-scene.spec.ts',
        '**/design-screenshots-3c7b4.spec.ts',
        '**/design-screenshots-3c7b4b.spec.ts',
        '**/design-screenshots-paint.spec.ts',
      ],
    },
  ],
});
