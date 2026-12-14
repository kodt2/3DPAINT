/**
 * Replay a stroke diagnostics JSON offline (step 6.5c-3c).
 *
 *   cd frontend
 *   npx vite-node scripts/replay-stroke.ts /path/to/stroke.json [--png out-dir]
 *
 * The JSON comes from the viewer with `?paintDebug=1` →
 * «Скопировать диагностику последнего штриха». The script rebuilds each
 * material canvas with `PaintEngine` and prints what was painted, so a
 * "the brush touched the glove" report can be checked, diffed and turned into
 * a unit test without a browser.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDiagnostics, replayStroke } from '../src/features/paint/replay';

const argv = process.argv.slice(2);
const file = argv.find((arg) => !arg.startsWith('--'));
if (!file) {
  console.error('usage: vite-node scripts/replay-stroke.ts <stroke.json> [--png <dir>]');
  process.exit(2);
}

const pngIndex = argv.indexOf('--png');
const pngDir = pngIndex >= 0 ? argv[pngIndex + 1] : null;

const stroke = parseDiagnostics(readFileSync(file, 'utf8'));
const result = replayStroke(stroke);

console.log(
  JSON.stringify(
    {
      model: stroke.model,
      at: stroke.at,
      brush: stroke.brush,
      viewport: stroke.viewport,
      dabs: stroke.dabs.length,
      dropped: stroke.dropped,
      gaps: result.gaps,
      materials: result.materials.map((material) => {
        const dirty = material.engine.dirtyRect;
        return {
          materialIndex: material.materialIndex,
          size: `${material.engine.width}x${material.engine.height}`,
          dabs: material.dabs,
          dirtyRect: dirty,
          undoSteps: material.engine.historySize,
        };
      }),
    },
    null,
    2,
  ),
);

if (pngDir) {
  mkdirSync(pngDir, { recursive: true });
  // PNG writing needs a canvas implementation; keep it optional so the core
  // replay stays a pure node/vitest path. `sharp` is a devDependency.
  const sharp = (await import('sharp')).default;
  for (const material of result.materials) {
    const { width, height, pixels } = {
      width: material.engine.width,
      height: material.engine.height,
      pixels: material.engine.pixels,
    };
    const out = join(pngDir, `material-${material.materialIndex}.png`);
    await sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), {
      raw: { width, height, channels: 4 },
    })
      .png()
      .toFile(out);
    console.log(`wrote ${out}`);
  }
}
