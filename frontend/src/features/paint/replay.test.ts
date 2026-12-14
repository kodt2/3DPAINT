import { describe, expect, it } from 'vitest';
import { PaintEngine, createBuffer } from './engine';
import { StrokeDiagnostics, type DiagnosticsStart } from './diagnostics';
import { parseDiagnostics, replayDiagnostics, replayStroke } from './replay';
import type { SurfaceHitSample } from './surface-stroke';

/**
 * Offline replay (step 6.5c-3c, C2): a stroke recorded in the browser must
 * reproduce the same pixels in the headless engine, with one canvas per
 * material, so a leak can be reconstructed from the JSON alone.
 */

const SIZE = 128;

function start(): DiagnosticsStart {
  return {
    model: 'synthetic.glb',
    viewport: { width: 800, height: 600 },
    brush: { color: '#00f0ff', opacity: 1, hardness: 1, size: 16, erase: false },
    textures: { 0: { width: SIZE, height: SIZE }, 1: { width: SIZE, height: SIZE } },
  };
}

function hit(texel: { x: number; y: number }, materialIndex: number): SurfaceHitSample {
  return {
    point: { x: texel.x / SIZE, y: 0, z: 0 },
    depth: 1,
    meshId: 'mesh-1',
    materialIndex,
    texel,
    texelRadius: 6,
    worldRadius: 0.05,
  };
}

function record(materialIndex: number, points: Array<{ x: number; y: number }>): string {
  const diagnostics = new StrokeDiagnostics(true);
  diagnostics.begin(start());
  points.forEach((point, index) => {
    diagnostics.sample({
      screen: { x: index, y: 0 },
      hit: hit(point, materialIndex),
      gap: index === points.length - 1 && points.length > 2,
    });
  });
  diagnostics.end();
  return diagnostics.toJson();
}

function painted(pixels: Uint8ClampedArray, x: number, y: number): boolean {
  const index = (y * SIZE + x) * 4;
  return pixels[index + 2] > 150 && pixels[index] < 200;
}

describe('replayStroke', () => {
  it('reproduces the same pixels as stamping the dabs directly', () => {
    const json = record(0, [
      { x: 20, y: 20 },
      { x: 24, y: 22 },
      { x: 28, y: 24 },
    ]);

    const replayed = replayDiagnostics(json);
    expect(replayed.dabs).toBe(3);
    expect(replayed.materials).toHaveLength(1);
    const replayedPixels = replayed.materials[0].engine.pixels;

    const reference = new PaintEngine(createBuffer(SIZE, SIZE));
    reference.beginStroke();
    for (const point of [
      { x: 20, y: 20 },
      { x: 24, y: 22 },
      { x: 28, y: 24 },
    ]) {
      reference.dab(point, { color: '#00f0ff', radius: 6, hardness: 1, opacity: 1 });
    }
    reference.endStroke();
    expect(Array.from(replayedPixels)).toEqual(Array.from(reference.pixels));
  });

  it('keeps one canvas per material and never mixes their dabs', () => {
    const body = parseDiagnostics(
      record(0, [
        { x: 20, y: 20 },
        { x: 26, y: 22 },
      ]),
    );
    const gloves = parseDiagnostics(
      record(1, [
        { x: 90, y: 90 },
        { x: 96, y: 92 },
      ]),
    );
    // One pointer stroke that crossed from material 0 to material 1.
    const stroke = { ...body, dabs: [...body.dabs, ...gloves.dabs] };

    const replayed = replayStroke(stroke);
    expect(replayed.materials.map((m) => m.materialIndex).sort()).toEqual([0, 1]);
    expect(replayed.materials.map((m) => m.dabs)).toEqual([2, 2]);

    const first = replayed.materials.find((m) => m.materialIndex === 0)!;
    const second = replayed.materials.find((m) => m.materialIndex === 1)!;
    expect(painted(first.engine.pixels, 20, 20)).toBe(true);
    expect(painted(first.engine.pixels, 90, 90)).toBe(false);
    expect(painted(second.engine.pixels, 90, 90)).toBe(true);
    expect(painted(second.engine.pixels, 20, 20)).toBe(false);
  });

  it('is deterministic and survives a JSON round-trip', () => {
    const json = record(0, [
      { x: 10, y: 10 },
      { x: 40, y: 30 },
      { x: 60, y: 50 },
    ]);
    const once = replayDiagnostics(json).materials[0].engine.pixels;
    const twice = replayDiagnostics(json).materials[0].engine.pixels;
    expect(Array.from(once)).toEqual(Array.from(twice));
    expect(painted(once, 60, 50)).toBe(true);
  });

  it('rejects a file that is not a diagnostics record', () => {
    expect(() => parseDiagnostics('{"hello":1}')).toThrow(/not a stroke diagnostics file/);
  });
});
