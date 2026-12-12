#!/usr/bin/env node
/**
 * Guard (step 6.3): the preview renderer must use EXACTLY the three.js version
 * the SPA viewer uses. The Processing image derives its assets from
 * `frontend/package-lock.json` at build time, so a second, hardcoded version
 * anywhere in the service (Dockerfile, pyproject, source, docs snippets) would
 * silently render previews that differ from the viewer.
 *
 * Fails when:
 *  - `frontend/package.json` and its lockfile disagree on three;
 *  - any file under services/processing pins `three@<version>`/`three-<version>`
 *    that is not the locked one;
 *  - locally synced assets (`assets/three/VERSION`) disagree with the lock.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'frontend', 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(repoRoot, 'frontend', 'package-lock.json'), 'utf8'));
const lockedVersion =
  lock.packages?.['node_modules/three']?.version ?? lock.dependencies?.three?.version;

const problems = [];
const declared = (pkg.dependencies?.three ?? '').replace(/^[^\d]*/, '');
if (!lockedVersion) problems.push('frontend/package-lock.json has no resolved three version');
if (declared && lockedVersion && !lockedVersion.startsWith(declared.replace(/[\^~]/g, ''))) {
  problems.push(`frontend/package.json declares three ${declared} but the lock resolves ${lockedVersion}`);
}

const versionPattern = /\bthree[@-](\d+\.\d+\.\d+)/g;
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    if (['node_modules', '.venv', '__pycache__', 'assets', '.git', 'dist', 'obj', 'bin'].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    if (!/\.(mjs|js|ts|json|toml|txt|md)$/.test(entry)) continue;
    const text = readFileSync(full, 'utf8');
    for (const match of text.matchAll(versionPattern)) {
      if (lockedVersion && match[1] !== lockedVersion) {
        problems.push(`${relative(repoRoot, full)} pins three ${match[1]} (locked: ${lockedVersion})`);
      }
    }
  }
};
walk(join(repoRoot, 'services', 'processing'));
walk(join(repoRoot, 'infra'));

const syncedVersionFile = join(repoRoot, 'services', 'processing', 'src', 'processing', 'assets', 'three', 'VERSION');
if (existsSync(syncedVersionFile)) {
  const synced = readFileSync(syncedVersionFile, 'utf8').trim();
  if (synced !== lockedVersion) {
    problems.push(`synced assets use three ${synced} (locked: ${lockedVersion}); run sync-three-assets.mjs`);
  }
}

if (problems.length > 0) {
  console.error('three version mismatch between frontend and processing:');
  for (const problem of problems) console.error(` - ${problem}`);
  process.exit(1);
}
console.log(`three version ok (${lockedVersion}) across frontend and processing`);
