#!/usr/bin/env node
/**
 * Copies the exactly-versioned three.js runtime assets the renderer needs from
 * `frontend/node_modules/three` into `src/processing/assets/three`.
 *
 * Why generated instead of committed (step 6.3, ADR 0024 amendment):
 *  - the version is the one pinned in `frontend/package-lock.json`, so the
 *    viewer and the preview renderer cannot drift (checked by
 *    `scripts/check-three-version.mjs` and a pytest test);
 *  - the container image fetches the very same files with `npm ci` in a build
 *    stage (no runtime network access), so a second copy in git would only
 *    duplicate ~2.6 MB of vendored code.
 *
 * The directory is gitignored; `make test-processing` runs this script before
 * pytest so local runs have the assets too.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const serviceRoot = dirname(here);
const repoRoot = join(serviceRoot, '..', '..');
const threePackage = join(repoRoot, 'frontend', 'node_modules', 'three', 'package.json');

if (!existsSync(threePackage)) {
  console.error('[sync-three-assets] three is not installed: run `cd frontend && npm ci` first.');
  process.exit(1);
}

const version = JSON.parse(readFileSync(threePackage, 'utf8')).version;
const src = join(repoRoot, 'frontend', 'node_modules', 'three');
const dest = join(serviceRoot, 'src', 'processing', 'assets', 'three');

const files = [
  ['LICENSE', 'LICENSE'],
  ['build/three.module.js', 'build/three.module.js'],
  ['build/three.core.js', 'build/three.core.js'],
  ['examples/jsm/loaders/GLTFLoader.js', 'examples/jsm/loaders/GLTFLoader.js'],
  ['examples/jsm/loaders/DRACOLoader.js', 'examples/jsm/loaders/DRACOLoader.js'],
  ['examples/jsm/utils/BufferGeometryUtils.js', 'examples/jsm/utils/BufferGeometryUtils.js'],
  ['examples/jsm/utils/SkeletonUtils.js', 'examples/jsm/utils/SkeletonUtils.js'],
  ['examples/jsm/libs/meshopt_decoder.module.js', 'examples/jsm/libs/meshopt_decoder.module.js'],
  ['examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js', 'examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js'],
  ['examples/jsm/libs/draco/gltf/draco_decoder.wasm', 'examples/jsm/libs/draco/gltf/draco_decoder.wasm'],
];

rmSync(dest, { recursive: true, force: true });
for (const [from, to] of files) {
  const source = join(src, from);
  if (!existsSync(source)) {
    console.error(`[sync-three-assets] missing three file: ${from}`);
    process.exit(1);
  }
  const target = join(dest, to);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target);
}
writeFileSync(join(dest, 'VERSION'), `${version}\n`);
console.log(`[sync-three-assets] three@${version} -> ${relative(repoRoot, dest)}/`);
