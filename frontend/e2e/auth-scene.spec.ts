import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';

/**
 * The auth screen's live 3D scene (step 3c.7b-4, PORT_PLAN P7).
 *
 * Rendering needs a WebGL context: the live assertions run in the
 * `chromium-webgl` project (SwiftShader). The fallback path is asserted in
 * every project by removing WebGL from the page with an init script — that is
 * exactly the browser the still image exists for.
 *
 * Diagnostics: the e2e stand's SPA is built with VITE_E2E_DIAGNOSTICS=1
 * (infra/compose.e2e.yml), which exposes window.__authSceneStats(). A local
 * `npm run dev` needs the same variable exported to use these assertions.
 */
const LIVE_PROJECT = 'chromium-webgl';

declare global {
  interface Window {
    __authSceneStats?: () => Record<string, unknown> | null;
    __authSceneDebug?: { created: number; disposed: number; fps: number; state: string };
  }
}

interface CanvasStats {
  opaque: number;
  mean: number;
  bright: number;
  width: number;
  height: number;
}

/** Photographs the WebGL canvas inside a frame (the buffer is not preserved). */
async function canvasPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        // Runs inside the page.
         
        const canvas = document.querySelector('[data-auth-scene-canvas] canvas');
        if (!(canvas instanceof HTMLCanvasElement)) {
          reject(new Error('the scene canvas is not in the DOM'));
          return;
        }
        requestAnimationFrame(() => {
          const copy = document.createElement('canvas');
          copy.width = canvas.width;
          copy.height = canvas.height;
          const context = copy.getContext('2d');
          if (!context) {
            reject(new Error('no 2d context'));
            return;
          }
          context.drawImage(canvas, 0, 0);
          resolve(copy.toDataURL('image/png'));
        });
      }),
  );
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

async function canvasStats(page: Page): Promise<CanvasStats> {
  const { data, info } = await sharp(await canvasPng(page))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let opaque = 0;
  let bright = 0;
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const luminance = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    opaque += 1;
    sum += luminance;
    if (luminance > 60) bright += 1;
  }
  return {
    opaque,
    bright,
    mean: opaque > 0 ? sum / opaque : 0,
    width: info.width,
    height: info.height,
  };
}

/**
 * SwiftShader renders the scene far below the production FPS floors, so the
 * quality policy would freeze it before a spec could look at a single frame.
 * The override only exists in a build with VITE_E2E_DIAGNOSTICS=1 and only
 * relaxes the floors; every other rule (battery, save-data, visibility,
 * effects off) stays in force.
 */
async function relaxQualityFloors(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__authSceneQualityOverride = { degradedFps: -1, staticFps: -1 };
  });
}

/**
 * A client-side route change (pushState + popstate, which is what the
 * declarative router listens to). `page.goto` would reload the document and
 * throw away the diagnostics counters instead of unmounting the component.
 */
async function gotoClientSide(page: Page, path: string): Promise<void> {
  await page.evaluate((target) => {
    // Runs inside the page.
     
    history.pushState({}, '', target);
     
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

async function waitForLiveScene(page: Page): Promise<void> {
  await page.goto('/spa/login');
  await page.waitForSelector('[data-auth-scene-canvas][data-auth-scene-live="true"]', {
    timeout: 30_000,
  });
  // Diagnostics are the proof that the real GLB is in the scene (a wireframe
  // icosahedron must never pass as success).
  await expect
    .poll(async () => page.evaluate(() => Boolean(window.__authSceneStats?.()?.loaded)), {
      message: 'the optimized GLB never reached the scene',
    })
    .toBe(true);
}

test.describe('auth scene', () => {
  test('draws the model and reacts to the form (live WebGL)', async ({ page }) => {
    test.skip(
      test.info().project.name !== LIVE_PROJECT,
      'the live scene needs a WebGL context (chromium-webgl project)',
    );
    await relaxQualityFloors(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await waitForLiveScene(page);

    const login = await canvasStats(page);
    expect(login.opaque, 'the canvas must contain the model, not be empty').toBeGreaterThan(5_000);
    expect(login.mean, 'the model must be visibly lit').toBeGreaterThan(5);
    expect(login.bright, 'the model must have lit pixels').toBeGreaterThan(50);

    const stats = (await page.evaluate(() => window.__authSceneStats?.() ?? null)) as {
      geometries: number;
      textures: number;
      created: number;
      disposed: number;
      state: string;
    } | null;
    expect(stats?.geometries ?? 0).toBeGreaterThanOrEqual(2);
    expect(stats?.textures ?? 0).toBeGreaterThanOrEqual(4);

    // Live-scene accessibility: neither side introduces serious/critical
    // axe violations while the WebGL canvas and «Эффекты» switch are active.
    const loginAxe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(
      loginAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    // Register form: the empty form is a sparse wireframe, filling fields
    // turns the object into a solid surface. Opaque-pixel count is stable
    // under the slow rotation, so it is the reliable signal here.
    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    await page.waitForSelector('[data-auth-scene-canvas][data-auth-scene-live="true"]', {
      timeout: 30_000,
    });
    const wireframe = await canvasStats(page);

    const registerFace = page.locator('[data-auth-face="register"]');
    await registerFace.getByLabel('Полное имя').fill('Иван Иванов');
    await registerFace.getByLabel('Дата рождения').fill('1990-01-01');
    await registerFace.getByLabel('Логин').fill('scene-probe');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeEnabled();
    await page.waitForTimeout(700);
    const solid = await canvasStats(page);

    expect(
      solid.opaque,
      `the model must fill in as the form progresses (wireframe ${wireframe.opaque} -> solid ${solid.opaque})`,
    ).toBeGreaterThan(wireframe.opaque * 1.25);

    const registerAxe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(
      registerAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  test('shows the still image instead of the canvas without WebGL', async ({ page }) => {
    await page.addInitScript(() => {
      // Runs inside the page: a browser without any WebGL context.
       
      HTMLCanvasElement.prototype.getContext = () => null;
    });
    await page.goto('/spa/login');

    const still = page.locator('[data-auth-scene-still]');
    await expect(still).toBeVisible();
    await expect(page.locator('[data-auth-scene-canvas] canvas')).toHaveCount(0);
    // The switch only makes sense where a live scene is possible.
    await expect(page.getByRole('group', { name: 'Эффекты' })).toHaveCount(0);

    const box = await still.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(100);
    expect(box?.height ?? 0).toBeGreaterThan(100);
    // naturalWidth > 0 means the WebP really decoded — a broken or empty
    // placeholder would report 0 here.
    const natural = await still.evaluate((node) => ({
      width: (node as HTMLImageElement).naturalWidth,
      height: (node as HTMLImageElement).naturalHeight,
    }));
    expect(natural.width).toBeGreaterThan(100);
    expect(natural.height).toBeGreaterThan(100);
  });

  test('freezes to the still image when effects are off, and survives a reload', async ({
    page,
  }) => {
    test.skip(
      test.info().project.name !== LIVE_PROJECT,
      'the still-image switch needs a WebGL context to start from',
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await waitForLiveScene(page);

    await page.getByRole('button', { name: 'Выкл' }).click();
    await expect(page.locator('[data-auth-scene]')).toHaveAttribute(
      'data-auth-scene-state',
      'still',
    );
    await expect(page.locator('[data-auth-scene-canvas] canvas')).toHaveCount(0);

    // The choice is remembered (localStorage) and the scene does not start.
    await page.reload();
    await expect(page.locator('[data-auth-scene]')).toHaveAttribute(
      'data-auth-scene-state',
      'still',
    );
    await expect(page.getByRole('button', { name: 'Выкл' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('disposes every renderer across repeated visits', async ({ page }) => {
    test.skip(
      test.info().project.name !== LIVE_PROJECT,
      'context counting needs WebGL',
    );
    await relaxQualityFloors(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    // One full load; every later move is a client-side route change, so the
    // diagnostics counters keep counting the same JS context.
    await waitForLiveScene(page);
    // React StrictMode (dev server) mounts an effect twice, so the counters
    // start above zero: every assertion below is relative to this baseline.
    const baseline = (await page.evaluate(() => window.__authSceneDebug?.disposed)) ?? 0;
    let lastDisposed = baseline;

    for (let visit = 0; visit < 10; visit += 1) {
      await gotoClientSide(page, '/spa/definitely-missing');
      await expect(page.getByRole('heading', { name: 'Страница не найдена' })).toBeVisible();
      // At least one renderer must be disposed per leave. The number is not
      // asserted exactly: React StrictMode (dev) mounts effects twice, so a
      // single visit can dispose two instances.
      await expect
        .poll(async () => page.evaluate(() => window.__authSceneDebug?.disposed ?? 0), {
          message: `renderer ${visit + 1} was not disposed on leave`,
        })
        .toBeGreaterThan(lastDisposed);
      lastDisposed = (await page.evaluate(() => window.__authSceneDebug?.disposed)) ?? lastDisposed;

      await gotoClientSide(page, '/spa/login');
      await expect(page.locator('[data-auth-scene-canvas]')).toHaveAttribute(
        'data-auth-scene-live',
        'true',
        { timeout: 30_000 },
      );
    }

    const created = (await page.evaluate(() => window.__authSceneDebug?.created)) ?? 0;
    const disposed = (await page.evaluate(() => window.__authSceneDebug?.disposed)) ?? 0;
    expect(created).toBeGreaterThanOrEqual(10);
    // At most one renderer may outlive its screen — the one currently mounted.
    expect(created - disposed).toBeLessThanOrEqual(1);
  });
});
