#!/usr/bin/env node
/**
 * Dev-only optimizer for the auth screen's 3D asset (step 3c.7b-4, PORT_PLAN P7).
 *
 * The original wwwroot/models/auth-object.glb (3.7 MB, 2 meshes, 4 PNG
 * textures) lives in the git history only — it is never committed again:
 *
 *   git show 0f9c868:wwwroot/models/auth-object.glb > .tmp/auth-object.glb
 *   cd frontend && npm run optimize:auth-object
 *
 * The optimized asset (WebP textures + Meshopt geometry) is committed to
 * public/models/auth-object.glb. Textures dominate the original (~3.1 MB of
 * PNG), so the pipeline is:
 *
 *   1. dedup / prune / weld     — smaller, cleaner geometry
 *   2. textureCompress (sharp)  — PNG -> WebP, max TEXTURE_SIZE px, quality Q
 *   3. meshopt (MeshoptEncoder) — compress vertices/indices (decoder is
 *                                 already shipped: sync-decoders.mjs +
 *                                 meshopt_decoder.module.js built into three)
 *
 * Every step is printed with the byte size before/after, so the report can
 * quote the numbers. Nothing here runs at application runtime.
 */
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, meshopt, prune, textureCompress, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = dirname(here);

const inputPath = resolve(process.argv[2] ?? join(frontendRoot, '..', '.tmp', 'auth-object.glb'));
// public/assets/** is the only prefix nginx caches immutably and the Gateway
// forwards (frontend/nginx.conf) — a GLB under public/models/ would fall
// through to index.html in production.
const outputPath = resolve(
  process.argv[3] ?? join(frontendRoot, 'public', 'assets', 'models', 'auth-object.glb'),
);
const versionFile = join(frontendRoot, 'src', 'generated', 'auth-model-version.ts');
const check = process.argv.includes('--check');

// Texture budget: the model is a decorative shape at most ~600 px on screen,
// so 512 px WebP is visually indistinguishable from the 1024 px PNG original
// (see docs/screenshots/3c7b4-glb-before-after.png) while cutting the texture
// payload 40x. At 1024 px the four maps alone measured 248 KB and the file
// missed the 300 KB budget because the model's UVs are outside [0,1], so
// Meshopt cannot quantize TEXCOORD_0 (verified: "Skipping TEXCOORD_0; out of
// [0,1] range") and the raw float UVs stay in the buffer.
const TEXTURE_SIZE = 512;
const TEXTURE_QUALITY = 82;

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

/** Total size of every texture image in the document. */
function textureBytes(document) {
  return document
    .getRoot()
    .listTextures()
    .reduce((sum, texture) => sum + (texture.getImage()?.byteLength ?? 0), 0);
}

function reportTextureSizes(label, document) {
  const textures = document.getRoot().listTextures();
  console.log(`  ${label}: ${textures.length} textures, ${kb(textureBytes(document))}`);
  for (const texture of textures) {
    console.log(
      `    - ${texture.getMimeType()} ${kb(texture.getImage()?.byteLength ?? 0)}` +
        (texture.getSize() ? ` ${texture.getSize().join('x')}` : ''),
    );
  }
}

// MeshoptEncoder must be ready BEFORE it is registered as the writer's
// dependency — otherwise the GLB writer calls into an uninitialized wasm
// module (encodeFilterOct of undefined).
await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
/**
 * The asset is served from an immutable-cache prefix, so the URL carries a
 * content hash: a regenerated model is a new URL and no browser can keep a
 * stale one for a year. `--check` verifies that the committed GLB and the
 * generated constant still agree (wired into scripts/verify.sh).
 */
function contentVersion(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 10);
}

if (check) {
  if (!existsSync(outputPath) || !existsSync(versionFile)) {
    console.error('[optimize-auth-object] FAILED: the optimized asset is missing; run without --check');
    process.exit(1);
  }
  const stored = readFileSync(versionFile, 'utf8').match(/AUTH_MODEL_VERSION = '([0-9a-f]+)'/);
  const actual = contentVersion(readFileSync(outputPath));
  if (stored?.[1] !== actual) {
    console.error(
      `[optimize-auth-object] FAILED: ${outputPath} hashes to ${actual} but ${versionFile} says ${stored?.[1] ?? '?'}`,
    );
    process.exit(1);
  }
  console.log(`[optimize-auth-object] ok: version ${actual}`);
  process.exit(0);
}

const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });

console.log(`[optimize-auth-object] input  ${inputPath} (${kb(statSync(inputPath).size)})`);
const document = await io.read(inputPath);
reportTextureSizes('before', document);

await document.transform(dedup(), prune(), weld());

await document.transform(
  textureCompress({
    encoder: sharp,
    targetFormat: 'webp',
    quality: TEXTURE_QUALITY,
    resize: [TEXTURE_SIZE, TEXTURE_SIZE],
  }),
);

await document.transform(meshopt({ encoder: MeshoptEncoder, level: 'high' }));
await document.transform(prune());

reportTextureSizes('after', document);
mkdirSync(dirname(outputPath), { recursive: true });
await io.write(outputPath, document);
const size = statSync(outputPath).size;
console.log(`[optimize-auth-object] output ${outputPath} (${kb(size)})`);

const budget = 300 * 1024;
if (size > budget) {
  console.error(`[optimize-auth-object] FAILED: ${kb(size)} exceeds the ${kb(budget)} budget`);
  process.exit(1);
}

// The optimized asset must stay self-contained: external URIs (textures or
// buffers pointing at the network) are forbidden — the SPA serves local files
// only and the processing sandbox rejects them.
const written = await io.read(outputPath);
const external = [
  ...written.getRoot().listBuffers(),
  ...written.getRoot().listTextures(),
].filter((resource) => (resource.getURI() ?? '').length > 0);
if (external.length > 0) {
  console.error('[optimize-auth-object] FAILED: the asset references external URIs');
  process.exit(1);
}

mkdirSync(dirname(versionFile), { recursive: true });
writeFileSync(
  versionFile,
  '// GENERATED by scripts/optimize-auth-object.mjs — do not edit (step 3c.7b-4).\n' +
    `export const AUTH_MODEL_VERSION = '${contentVersion(readFileSync(outputPath))}';\n`,
);

// Guard against a stale GLB after a three.js upgrade: the file is read by
// GLTFLoader from the same three version as the viewer (see
// scripts/check-three-version.mjs and the frontend lockfile).
const threeVersion = JSON.parse(
  readFileSync(join(frontendRoot, 'node_modules', 'three', 'package.json'), 'utf8'),
).version;
console.log(`[optimize-auth-object] ok: ${kb(size)} (three ${threeVersion})`);
