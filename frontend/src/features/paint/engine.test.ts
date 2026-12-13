import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BRUSH,
  PaintEngine,
  createBuffer,
  eraseDab,
  historyLimit,
  mergeRect,
  parseColor,
  stampDab,
  uvToPixel,
  type PaintBuffer,
} from './engine';

/**
 * Unit tests for the paint engine (step 6.5a, ADR 0010 §8). The engine works on
 * a plain RGBA buffer, so everything here runs in jsdom without a canvas.
 */
function pixel(buffer: PaintBuffer, x: number, y: number) {
  const i = (y * buffer.width + x) * 4;
  return [buffer.pixels[i], buffer.pixels[i + 1], buffer.pixels[i + 2], buffer.pixels[i + 3]];
}

describe('uvToPixel', () => {
  it('maps the UV corners to the texel corners (glTF: v = 0 is the top row)', () => {
    // TD-56: glTF textures are sampled with v = 0 at the TOP and the viewer
    // sets flipY = false, so (0,0) is the top-left texel. A vertical mirror
    // here is invisible on a symmetric cube and wrong on a character.
    expect(uvToPixel({ u: 0, v: 0 }, 64, 64)).toEqual({ x: 0, y: 0 });
    expect(uvToPixel({ u: 0, v: 0.25 }, 64, 64)).toEqual({ x: 0, y: 16 });
    // Exactly 1.0 is the seam: with repeat wrapping the GPU samples texel 0 of
    // the next tile, which is texel 0 of this one (same as u = 1).
    expect(uvToPixel({ u: 0, v: 1 }, 64, 64)).toEqual({ x: 0, y: 0 });
    expect(uvToPixel({ u: 0.999, v: 0.999 }, 64, 64)).toEqual({ x: 63, y: 63 });
    // Asymmetric anchor: a hit at v = 0.25 must land in the first quarter.
    expect(uvToPixel({ u: 0.25, v: 0.25 }, 64, 64)).toEqual({ x: 16, y: 16 });
  });

  it('wraps UVs outside [0,1] (tiling textures)', () => {
    expect(uvToPixel({ u: 1.25, v: 0.5 }, 64, 64)).toEqual({ x: 16, y: 32 });
    expect(uvToPixel({ u: -0.25, v: 0.5 }, 64, 64)).toEqual({ x: 48, y: 32 });
  });
});

describe('parseColor', () => {
  it('parses long and short hex, and falls back to black', () => {
    expect(parseColor('#8a2be2')).toEqual([0x8a, 0x2b, 0xe2]);
    expect(parseColor('#0f0')).toEqual([0, 255, 0]);
    expect(parseColor('nonsense')).toEqual([0, 0, 0]);
  });
});

describe('stampDab', () => {
  it('paints inside the radius and leaves the outside untouched', () => {
    const buffer = createBuffer(32, 32, undefined, [0, 0, 0, 255]);
    const rect = stampDab(buffer, 16, 16, { ...DEFAULT_BRUSH, color: '#ff0000', radius: 5, hardness: 1 });

    expect(rect).not.toBeNull();
    expect(pixel(buffer, 16, 16)).toEqual([255, 0, 0, 255]);
    // Outside the brush: still the base colour.
    expect(pixel(buffer, 0, 0)).toEqual([0, 0, 0, 255]);
    expect(pixel(buffer, 30, 30)).toEqual([0, 0, 0, 255]);
  });

  it('never writes outside the buffer at the edges', () => {
    const buffer = createBuffer(8, 8, undefined, [0, 0, 0, 255]);
    const rect = stampDab(buffer, 0, 0, { ...DEFAULT_BRUSH, radius: 6, hardness: 1 });

    expect(rect).toEqual({ x0: 0, y0: 0, x1: 6, y1: 6 });
    expect(buffer.pixels.length).toBe(8 * 8 * 4);
  });

  it('is transparent to opacity 0', () => {
    const buffer = createBuffer(16, 16, undefined, [0, 0, 0, 255]);
    stampDab(buffer, 8, 8, { ...DEFAULT_BRUSH, radius: 4, opacity: 0 });
    expect(pixel(buffer, 8, 8)).toEqual([0, 0, 0, 255]);
  });
});

describe('eraseDab', () => {
  it('restores the original pixels of the version', () => {
    const original = createBuffer(16, 16, undefined, [10, 20, 30, 255]);
    const buffer = createBuffer(16, 16, original.pixels);
    stampDab(buffer, 8, 8, { ...DEFAULT_BRUSH, color: '#ffffff', radius: 4, hardness: 1 });
    expect(pixel(buffer, 8, 8)).toEqual([255, 255, 255, 255]);

    eraseDab(buffer, original, 8, 8, 4);
    expect(pixel(buffer, 8, 8)).toEqual([10, 20, 30, 255]);
  });
});

describe('historyLimit', () => {
  it('fits more snapshots for small textures and at least one for huge ones', () => {
    // 40 MB budget (ADR 0010 §8, documented in the 6.5a amendment).
    expect(historyLimit(1024, 1024)).toBe(10);
    expect(historyLimit(2048, 2048)).toBe(2);
    expect(historyLimit(4096, 4096)).toBe(1);
    expect(historyLimit(8192, 8192)).toBe(1);
  });
});

describe('PaintEngine', () => {
  it('interpolates a stroke between two events (no gaps)', () => {
    const engine = new PaintEngine(createBuffer(64, 64, undefined, [0, 0, 0, 255]));
    engine.beginStroke();
    engine.strokeTo({ x: 4, y: 32 }, { x: 60, y: 32 }, { ...DEFAULT_BRUSH, color: '#00ff00', radius: 2, hardness: 1 });
    engine.endStroke();

    // Midpoints of the segment must be painted, not just the endpoints.
    for (const x of [4, 20, 32, 45, 60]) {
      expect(pixel(engine as unknown as PaintBuffer, x, 32)[1]).toBeGreaterThan(200);
    }
  });

  it('accumulates the dirty rectangle of the stroke', () => {
    const engine = new PaintEngine(createBuffer(64, 64));
    engine.beginStroke();
    engine.dab({ x: 10, y: 10 }, { ...DEFAULT_BRUSH, radius: 3, hardness: 1 });
    const first = engine.dirtyRect;
    engine.strokeTo({ x: 10, y: 10 }, { x: 40, y: 40 }, { ...DEFAULT_BRUSH, radius: 3, hardness: 1 });
    engine.endStroke();

    expect(first).not.toBeNull();
    expect(engine.dirtyRect!.x1).toBeGreaterThanOrEqual(40);
    expect(engine.dirtyRect!.y1).toBeGreaterThanOrEqual(40);
    engine.clearDirty();
    expect(engine.dirtyRect).toBeNull();
  });

  it('undoes and redoes whole strokes, and reports dirtiness', () => {
    const engine = new PaintEngine(createBuffer(32, 32, undefined, [0, 0, 0, 255]));
    const before = engine.snapshot();

    engine.beginStroke();
    engine.dab({ x: 16, y: 16 }, { ...DEFAULT_BRUSH, color: '#ffffff', radius: 6, hardness: 1 });
    engine.endStroke();
    expect(engine.isDirty).toBe(true);
    expect(engine.canUndo).toBe(true);

    expect(engine.undo()).toBe(true);
    expect(engine.snapshot()).toEqual(before);
    expect(engine.canRedo).toBe(true);
    expect(engine.isDirty).toBe(false);

    expect(engine.redo()).toBe(true);
    expect(pixel(engine as unknown as PaintBuffer, 16, 16)).toEqual([255, 255, 255, 255]);
  });

  it('keeps the number of snapshots within the budget', () => {
    const engine = new PaintEngine(createBuffer(4096, 4096));
    for (let i = 0; i < 12; i += 1) {
      engine.beginStroke();
      engine.dab({ x: 10 + i, y: 10 }, { ...DEFAULT_BRUSH, radius: 2 });
      engine.endStroke();
    }

    expect(engine.historySize).toBeLessThanOrEqual(historyLimit(4096, 4096));
  });

  it('treats a click without movement as one dab', () => {
    const engine = new PaintEngine(createBuffer(16, 16, undefined, [0, 0, 0, 255]));
    engine.beginStroke();
    engine.strokeTo({ x: 8, y: 8 }, { x: 8, y: 8 }, { ...DEFAULT_BRUSH, color: '#ff0000', radius: 3, hardness: 1 });
    engine.endStroke();

    expect(pixel(engine as unknown as PaintBuffer, 8, 8)).toEqual([255, 0, 0, 255]);
    expect(engine.undo()).toBe(true);
    expect(pixel(engine as unknown as PaintBuffer, 8, 8)).toEqual([0, 0, 0, 255]);
  });

  it('eraser restores the original after several strokes', () => {
    const engine = new PaintEngine(createBuffer(16, 16, undefined, [7, 7, 7, 255]));
    engine.beginStroke();
    engine.dab({ x: 8, y: 8 }, { ...DEFAULT_BRUSH, color: '#ffffff', radius: 4, hardness: 1 });
    engine.endStroke();

    engine.beginStroke();
    engine.dab({ x: 8, y: 8 }, { ...DEFAULT_BRUSH, radius: 4 }, true);
    engine.endStroke();

    expect(pixel(engine as unknown as PaintBuffer, 8, 8)).toEqual([7, 7, 7, 255]);
  });
});

describe('mergeRect', () => {
  it('unions rectangles and tolerates null', () => {
    expect(mergeRect(null, { x0: 1, y0: 1, x1: 2, y1: 2 })).toEqual({ x0: 1, y0: 1, x1: 2, y1: 2 });
    expect(
      mergeRect({ x0: 1, y0: 1, x1: 3, y1: 3 }, { x0: 2, y0: 0, x1: 5, y1: 2 }),
    ).toEqual({ x0: 1, y0: 0, x1: 5, y1: 3 });
  });
});
