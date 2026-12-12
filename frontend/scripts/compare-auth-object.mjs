#!/usr/bin/env node
/**
 * Before/after proof for the auth asset optimization (step 3c.7b-4):
 * renders the ORIGINAL auth-object.glb and the OPTIMIZED one through the very
 * same scene code, then writes a side-by-side frame to
 * docs/screenshots/3c7b4-glb-before-after.png.
 *
 * Run it after `npm run optimize:auth-object`; it restores the committed asset
 * even if a step fails (the optimized file is copied aside first).
 *   node scripts/compare-auth-object.mjs
 */
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = dirname(here);
const repoRoot = dirname(frontendRoot);

const originalPath = join(repoRoot, '.tmp', 'auth-object.glb');
const optimizedPath = join(frontendRoot, 'public', 'assets', 'models', 'auth-object.glb');
const backupPath = join(repoRoot, '.tmp', 'auth-object.optimized.glb');
const beforeShot = join(repoRoot, '.tmp', 'glb-before.webp');
const afterShot = join(repoRoot, '.tmp', 'glb-after.webp');
const outputPath = join(repoRoot, 'docs', 'screenshots', '3c7b4-glb-before-after.png');

if (!existsSync(originalPath)) {
  console.error(
    `[compare-auth-object] the original is missing. Extract it first:\n` +
      `  git show 0f9c868:wwwroot/models/auth-object.glb > ${originalPath}`,
  );
  process.exit(1);
}

const render = (out) =>
  execFileSync('node', ['scripts/gen-auth-still.mjs'], {
    cwd: frontendRoot,
    env: { ...process.env, AUTH_STILL_OUT: out },
    stdio: 'inherit',
  });

const kb = (file) => `${(statSync(file).size / 1024).toFixed(1)} KB`;

copyFileSync(optimizedPath, backupPath);
try {
  copyFileSync(originalPath, optimizedPath);
  render(beforeShot);
} finally {
  copyFileSync(backupPath, optimizedPath);
}
render(afterShot);

const [before, after] = await Promise.all([
  sharp(beforeShot).metadata(),
  sharp(afterShot).metadata(),
]);
const width = before.width ?? 768;
const height = before.height ?? 800;
const bar = 44;

const caption = (text) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${bar}">
       <rect width="100%" height="100%" fill="#0d0d12"/>
       <text x="14" y="28" font-family="Inter, sans-serif" font-size="16" fill="#f1f4ff">${text}</text>
     </svg>`,
  );

const beforeLabel = `before: ${kb(originalPath)} (3.7 MB asset, PNG 1024px)`;
const afterLabel = `after: ${kb(optimizedPath)} (WebP 512px + Meshopt, -94%)`;

const composed = await sharp({
  create: {
    width: width * 2 + 2,
    height: height + bar,
    channels: 3,
    background: '#0d0d12',
  },
})
  .composite([
    { input: await sharp(beforeShot).toBuffer(), left: 0, top: bar },
    { input: await sharp(afterShot).toBuffer(), left: width + 2, top: bar },
    { input: caption(beforeLabel), left: 0, top: 0 },
    { input: caption(afterLabel), left: width + 2, top: 0 },
  ])
  .png()
  .toBuffer();

mkdirSync(dirname(outputPath), { recursive: true });
await sharp(composed).toFile(outputPath);
console.log(
  `[compare-auth-object] ${outputPath} (${beforeLabel} | ${afterLabel}, ${after.width}x${after.height})`,
);
