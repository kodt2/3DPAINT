/**
 * Offline replay of a recorded stroke (step 6.5c-3c).
 *
 * The diagnostics JSON from the browser (`?paintDebug=1` → «Скопировать
 * диагностику последнего штриха») contains, per dab: the canvas texel, the
 * texel radius and the material index. Replaying those dabs into the plain
 * `PaintEngine` reproduces the painted result exactly (no WebGL, no three.js),
 * which is how a "the brush painted the glove once" report becomes a test.
 *
 * `scripts/replay-stroke.ts` is the CLI wrapper used on a saved JSON file.
 */

import { PaintEngine, createBuffer, type BrushSettings } from './engine';
import type { StrokeRecord } from './diagnostics';

export interface ReplayMaterial {
  materialIndex: number;
  engine: PaintEngine;
  dabs: number;
}

export interface ReplayResult {
  materials: ReplayMaterial[];
  dabs: number;
  /** Dabs that started a break in the recording (diagnostic only). */
  gaps: number;
}

/**
 * Replays a stroke, one engine (canvas) per material, with the same
 * per-material stroke segmentation the controller used: a `beginStroke` when
 * the material changes and an `endStroke` at the end.
 */
export function replayStroke(
  record: StrokeRecord,
  options: { color?: string; opacity?: number; hardness?: number } = {},
): ReplayResult {
  const engines = new Map<number, ReplayMaterial>();
  let current: ReplayMaterial | null = null;
  let dabs = 0;
  let gaps = 0;

  const engineFor = (materialIndex: number): ReplayMaterial => {
    const existing = engines.get(materialIndex);
    if (existing) return existing;
    const size = record.textures[materialIndex] ?? { width: 1024, height: 1024 };
    const material: ReplayMaterial = {
      materialIndex,
      engine: new PaintEngine(createBuffer(size.width, size.height)),
      dabs: 0,
    };
    engines.set(materialIndex, material);
    return material;
  };

  for (const dab of record.dabs) {
    const material = engineFor(dab.mat);
    if (current !== material) {
      current?.engine.endStroke();
      material.engine.beginStroke();
      current = material;
    }
    const brush: BrushSettings = {
      color: options.color ?? record.brush.color,
      radius: dab.tr,
      hardness: options.hardness ?? record.brush.hardness,
      opacity: options.opacity ?? record.brush.opacity,
    };
    material.engine.dab({ x: dab.tx, y: dab.ty }, brush, record.brush.erase);
    material.dabs += 1;
    dabs += 1;
    if (dab.gap) gaps += 1;
  }
  current?.engine.endStroke();

  return { materials: [...engines.values()], dabs, gaps };
}

export interface DiagnosticsFile {
  version: number;
  stroke: StrokeRecord;
}

export function parseDiagnostics(json: string): StrokeRecord {
  const parsed = JSON.parse(json) as Partial<DiagnosticsFile> & Partial<StrokeRecord>;
  const stroke = (parsed as DiagnosticsFile).stroke ?? (parsed as StrokeRecord);
  if (!stroke || !Array.isArray(stroke.dabs) || !stroke.brush) {
    throw new Error('not a stroke diagnostics file');
  }
  return stroke;
}

export function replayDiagnostics(json: string): ReplayResult {
  return replayStroke(parseDiagnostics(json));
}
