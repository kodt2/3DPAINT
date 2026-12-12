#!/usr/bin/env node
/**
 * Renders the auth scene's still frame (step 3c.7b-4) — the image shown
 * while the lazy chunk loads, when WebGL is unavailable and when the quality
 * manager freezes the scene.
 *
 * It is a REAL capture of the live renderer (same materials, lights, camera
 * and anchor as the running scene — no duplicated drawing code): a Vite dev
 * server serves the app, headless Chromium draws it with SwiftShader, and the
 * whole scene layer is photographed with the page's own background behind the
 * model (the brand/hero are hidden for the shot — they are painted live above
 * the still). That is why the WebGL canvas itself is not captured: a WebP
 * export of the transparent canvas would put an opaque black rectangle
 * between the gradient and the model. Regenerate with
 * `npm run gen:auth-still` after any change to the scene's look; the file is
 * committed (public/assets/models/, ~40 KB).
 */
import { chromium } from '@playwright/test';
import sharp from 'sharp';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = dirname(here);
const outputPath =
  process.env.AUTH_STILL_OUT ??
  join(frontendRoot, 'public', 'assets', 'models', 'auth-scene-fallback.webp');
const port = Number(process.env.AUTH_STILL_PORT ?? 5199);
const url = `http://localhost:${port}/spa/login`;

const server = spawn('npx', ['vite', '--port', String(port), '--strictPort'], {
  cwd: frontendRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function waitForServer(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`vite did not start on ${url} within ${timeoutMs} ms`);
}

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(url);

  // The scene only starts after the first frame of the form and after the
  // lazy chunk has loaded; the attribute is set once a real frame is drawn.
  await page.waitForSelector('[data-auth-scene-canvas][data-auth-scene-live="true"]', {
    timeout: 30_000,
  });
  // Runs inside the page, not in Node.
  // eslint-disable-next-line no-undef
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);

  const box = await page.locator('[data-auth-scene]').boundingBox();
  if (!box) throw new Error('the scene layer has no box');
  // The still stands in for the scene layer, so the brand and hero (which the
  // live page paints above it) must not be burned into it.
  await page.addStyleTag({
    content: '.auth-brand, .auth-hero, .auth-effects { visibility: hidden !important; }',
  });
  await page.waitForTimeout(120);
  const shot = await page.screenshot({ clip: box });

  const bytes = await sharp(shot).webp({ quality: 84 }).toBuffer();
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, bytes);
  console.log(
    `[gen-auth-still] ${outputPath} (${(bytes.length / 1024).toFixed(1)} KB, ${box.width}x${box.height} CSS px)`,
  );
} finally {
  await browser?.close();
  server.kill('SIGKILL');
}

// The spawned dev server keeps the event loop alive through its pipes; the
// work is done, so leave explicitly instead of waiting for it to die.
process.exit(0);
