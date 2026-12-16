import { describe, expect, it } from 'vitest';
import { PaintEngine, createBuffer } from './engine';
import {
  computeTriangleDensity,
  isStrokeGap,
  sampleScreenSegment,
  stepFractionForRadius,
  texelRadiusFromWorld,
  worldRadiusFromScreen,
  type SurfaceHitSample,
  type Vec2,
} from './surface-stroke';

function makeHit(overrides: Partial<SurfaceHitSample> = {}): SurfaceHitSample {
  return {
    point: { x: 0, y: 0, z: 0 },
    depth: 2,
    meshId: 'mesh-a',
    materialIndex: 0,
    texel: { x: 50, y: 50 },
    texelRadius: 4,
    worldRadius: 0.1,
    ...overrides,
  };
}

function countNonWhite(buffer: { width: number; height: number; pixels: Uint8ClampedArray }, x0: number, y0: number, x1: number, y1: number): number {
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * buffer.width + x) * 4;
      if (buffer.pixels[i] !== 255 || buffer.pixels[i + 1] !== 255 || buffer.pixels[i + 2] !== 255) {
        count += 1;
      }
    }
  }
  return count;
}

describe('surface-space stroke (step 6.5c-3b)', () => {
  it('never draws a UV line across a gap between two UV islands', () => {
    // Two islands separated in UV (x=15 and x=105) and far apart in 3D (x=0 and x=2).
    // The old UV-line `strokeTo` fills the empty strip [40..80] between them;
    // the surface-space sampler detects the 3D gap and stamps only on each island.
    const raycast = (screen: Vec2): SurfaceHitSample | null => {
      if (screen.x <= 40) {
        return makeHit({
          point: { x: 0, y: 0, z: 0 },
          texel: { x: 15, y: 64 },
          worldRadius: 0.1,
          texelRadius: 4,
        });
      }
      if (screen.x >= 60) {
        return makeHit({
          point: { x: 2.0, y: 0, z: 0 }, // > 4 * worldRadius jump!
          texel: { x: 105, y: 64 },
          worldRadius: 0.1,
          texelRadius: 4,
        });
      }
      return null;
    };

    const hits = sampleScreenSegment(
      { x: 10, y: 0 },
      { x: 90, y: 0 },
      raycast,
      { screenRadiusPx: 20 },
    );

    const engine = new PaintEngine(createBuffer(128, 128));
    engine.beginStroke();
    for (const hit of hits) {
      engine.dab(hit.texel, { color: '#ff0000', radius: hit.texelRadius, hardness: 1, opacity: 1 });
    }
    engine.endStroke();

    // Both islands got painted...
    expect(countNonWhite(engine, 10, 58, 20, 70)).toBeGreaterThan(0);
    expect(countNonWhite(engine, 100, 58, 110, 70)).toBeGreaterThan(0);
    // ...and the empty space between them stayed completely clean.
    expect(countNonWhite(engine, 40, 0, 80, 127)).toBe(0);

    // Proof the old UV-line path really DID bridge the gap (red baseline).
    const legacy = new PaintEngine(createBuffer(128, 128));
    legacy.beginStroke();
    legacy.strokeTo(
      { x: 15, y: 64 },
      { x: 105, y: 64 },
      { color: '#ff0000', radius: 4, hardness: 1, opacity: 1 },
    );
    legacy.endStroke();
    expect(countNonWhite(legacy, 40, 0, 80, 127)).toBeGreaterThan(100);
  });

  it('computes local UV/3D density and clamps texel radius', () => {
    const p0 = { x: 0, y: 0, z: 0 };
    const p1 = { x: 1, y: 0, z: 0 };
    const p2 = { x: 0, y: 1, z: 0 };
    const uv0 = { x: 0, y: 0 };
    const uv1 = { x: 1, y: 0 };
    const uv2 = { x: 0, y: 1 };

    // Normal triangle: 1 world unit == 1024 texels.
    const normal = computeTriangleDensity(p0, p1, p2, uv0, uv1, uv2, 1024, 1024);
    expect(normal).toBeCloseTo(1024, 1);

    // Stretched 4x in 3D with same UV: density drops 4x (same world brush = smaller texel radius).
    const stretched = computeTriangleDensity(
      p0,
      { x: 4, y: 0, z: 0 },
      { x: 0, y: 4, z: 0 },
      uv0,
      uv1,
      uv2,
      1024,
      1024,
    );
    expect(stretched).toBeCloseTo(256, 1);

    expect(texelRadiusFromWorld(0.05, normal, 16)).toBeCloseTo(51.2, 1);
    expect(texelRadiusFromWorld(0.05, stretched, 16)).toBeCloseTo(12.8, 1);
    // Clamps protect against degenerate/huge triangles.
    expect(texelRadiusFromWorld(10, normal, 16, 1, 256)).toBe(256);
    expect(texelRadiusFromWorld(0.0001, normal, 16, 1, 256)).toBe(1);
    expect(texelRadiusFromWorld(0.05, null, 18)).toBe(18);
  });

  it('converts screen radius to world radius at hit depth', () => {
    const rNear = worldRadiusFromScreen(20, 2, Math.PI / 2, 400);
    const rFar = worldRadiusFromScreen(20, 4, Math.PI / 2, 400);
    expect(rNear).toBeCloseTo(0.2, 5);
    expect(rFar).toBeCloseTo(0.4, 5);
  });

  it('recursively subdivides fast screen segments on a continuous surface', () => {
    let calls = 0;
    const raycast = (screen: Vec2): SurfaceHitSample => {
      calls += 1;
      // 1 screen px = 0.01 world unit (fast move jumps > 0.5 * worldRadius).
      const x = screen.x * 0.01;
      return makeHit({
        point: { x, y: 0, z: 0 },
        depth: 2,
        worldRadius: 0.05,
        texel: { x: Math.round(screen.x), y: 50 },
      });
    };

    const hits = sampleScreenSegment(
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      raycast,
      { screenRadiusPx: 40, stepFraction: 0.5, subdivideThreshold: 0.5, maxSubdivDepth: 4 },
    );

    expect(calls).toBeGreaterThan(2);
    expect(hits.length).toBeGreaterThan(3);
  });

  it('detects stroke gaps on miss, mesh/material switch, depth jump and 3D jump', () => {
    const a = makeHit();
    expect(isStrokeGap(a, null)).toBe(true);
    expect(isStrokeGap(null, a)).toBe(true);
    expect(isStrokeGap(a, makeHit({ meshId: 'mesh-b' }))).toBe(true);
    expect(isStrokeGap(a, makeHit({ materialIndex: 1 }))).toBe(true);
    expect(isStrokeGap(a, makeHit({ depth: 2.5 }))).toBe(true);
    expect(isStrokeGap(a, makeHit({ point: { x: 0.5, y: 0, z: 0 } }))).toBe(true);
    expect(isStrokeGap(a, makeHit({ point: { x: 0.1, y: 0, z: 0 }, depth: 2.05 }))).toBe(false);
  });

  it('prevents overlapping dabs inside one stroke from exceeding opacity', () => {
    // White background, black brush at opacity 0.3 stamped 10 times on the same pixel.
    const engine = new PaintEngine(createBuffer(64, 64));
    engine.beginStroke();
    for (let i = 0; i < 10; i += 1) {
      engine.dab({ x: 32, y: 32 }, { color: '#000000', radius: 10, hardness: 1, opacity: 0.3 });
    }
    engine.endStroke();

    const idx = (32 * 64 + 32) * 4;
    // Expected: 255 * (1 - 0.3) = 178.5 (~178..179), NOT ~7 (multiplicative stacking).
    expect(engine.pixels[idx]).toBeGreaterThanOrEqual(177);
    expect(engine.pixels[idx]).toBeLessThanOrEqual(180);

    // Undo reverts the whole multi-dab stroke in one step.
    expect(engine.undo()).toBe(true);
    expect(engine.pixels[idx]).toBe(255);
  });
});

describe('dab spacing grows with the brush radius (6.5f)', () => {
  it('keeps 0.3R for small brushes and reaches 0.5R at 128 px', () => {
    expect(stepFractionForRadius(8)).toBeCloseTo(0.3, 5);
    expect(stepFractionForRadius(32)).toBeCloseTo(0.3, 5);
    expect(stepFractionForRadius(128)).toBeCloseTo(0.5, 5);
    expect(stepFractionForRadius(512)).toBeCloseTo(0.5, 5);
    const mid = stepFractionForRadius(80);
    expect(mid).toBeGreaterThan(0.3);
    expect(mid).toBeLessThan(0.5);
  });

  it('stamps fewer dabs for a bigger brush over the same screen segment', () => {
    const plane = (screen: { x: number; y: number }) => ({
      point: { x: screen.x / 100, y: 0, z: 0 },
      depth: 10,
      meshId: 'm',
      materialIndex: 0,
      texel: { x: screen.x, y: 0 },
      texelRadius: 1,
      worldRadius: screen.x >= 0 ? 0 : 0,
      faceIndex: 0,
      uv: { x: 0, y: 0 },
    });
    const count = (screenRadiusPx: number) =>
      sampleScreenSegment(
        { x: 0, y: 0 },
        { x: 300, y: 0 },
        (screen) => ({ ...plane(screen), worldRadius: screenRadiusPx / 100 }),
        { screenRadiusPx },
        null,
        null,
      ).length;
    const small = count(16);
    const large = count(128);
    expect(large).toBeLessThan(small);
    // 0.3R vs 0.5R over the same length: at least 30 % fewer dabs.
    expect(large).toBeLessThanOrEqual(Math.ceil(small * 0.7));
  });
});
