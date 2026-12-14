/**
 * Paint engine — slice 1 (step 6.5a, ADR 0010 §8).
 *
 * Deliberately free of React, three.js and the DOM: the engine owns a plain
 * RGBA buffer, so the brush maths is unit-testable in jsdom (no canvas
 * implementation needed) and the same code drives the real texture in the
 * viewer. The viewer copies the buffer into an ImageData/CanvasTexture; the
 * engine never touches a canvas element itself.
 *
 * Model (ADR 0010 §8):
 *  - texel space is the texture's pixel grid; a stroke is a list of segments
 *    between pointer events, filled with a round brush (hardness controls the
 *    falloff), spacing = max(1, radius/4) so fast strokes do not leave gaps;
 *  - the dirty rectangle is tracked per stroke so the caller uploads only what
 *    changed (one GPU upload per frame at most);
 *  - the eraser restores the ORIGINAL pixels of this version (the buffer the
 *    session started from), which is what "ластик возвращает исходный пиксель
 *    версии" means;
 *  - undo/redo are snapshots of the whole buffer, bounded by a byte budget
 *    (ADR 0010 §8: ≤10 snapshots at 1024², ≤4 at 4096²).
 */

/** RGBA pixel buffer plus the rectangle that changed since the last reset. */
export interface PaintBuffer {
  readonly width: number;
  readonly height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  readonly pixels: Uint8ClampedArray;
}

export interface BrushSettings {
  /** Colour as #rrggbb. */
  color: string;
  /** Radius in texels (the UI exposes a diameter in px). */
  radius: number;
  /** 0 = fully soft edge, 1 = hard edge. */
  hardness: number;
  /** Layer opacity 0..1 for the stroke. */
  opacity: number;
}

export interface UvPoint {
  u: number;
  v: number;
}

export interface DirtyRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export const DEFAULT_BRUSH: BrushSettings = {
  color: '#8a2be2',
  radius: 16,
  hardness: 0.7,
  opacity: 1,
};

/** Bytes one snapshot costs (RGBA). */
export function snapshotBytes(buffer: PaintBuffer): number {
  return buffer.width * buffer.height * 4;
}

/**
 * How many snapshots fit the budget (ADR 0010 §8: ≤10 at 1024², at least 1).
 *
 * The ADR sketches "~40 MB total, ≤4 at 4096²"; 40 MB is the hard cap used here,
 * which is the safer of the two — it gives 10 snapshots at 1024², 2 at 2048² and
 * 1 at 4096² (a 4096² snapshot alone is 64 MB). Recorded in the 6.5a ADR
 * amendment.
 */
export function historyLimit(width: number, height: number, budgetBytes = 40 * 1024 * 1024): number {
  const per = width * height * 4;
  return Math.max(1, Math.min(10, Math.floor(budgetBytes / per)));
}

/**
 * Creates a buffer filled with `base` (white by default) or with the pixels of
 * an existing texture (the original baseColor of the model).
 */
export function createBuffer(
  width: number,
  height: number,
  source?: Uint8ClampedArray | Uint8Array,
  base: [number, number, number, number] = [255, 255, 255, 255],
): PaintBuffer {
  const pixels = new Uint8ClampedArray(width * height * 4);
  if (source && source.length === pixels.length) {
    pixels.set(source);
  } else {
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = base[0];
      pixels[i + 1] = base[1];
      pixels[i + 2] = base[2];
      pixels[i + 3] = base[3];
    }
  }

  return { width, height, pixels };
}

/** Parses `#rrggbb` (and `#rgb`) into RGB; anything else falls back to black. */
export function parseColor(color: string): [number, number, number] {
  const value = color.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(value);
  if (short) {
    const [r, g, b] = short[1].split('').map((c) => parseInt(c + c, 16));
    return [r, g, b];
  }

  const long = /^#([0-9a-f]{6})$/i.exec(value);
  if (long) {
    return [
      parseInt(long[1].slice(0, 2), 16),
      parseInt(long[1].slice(2, 4), 16),
      parseInt(long[1].slice(4, 6), 16),
    ];
  }

  return [0, 0, 0];
}

/**
 * UV -> texel (step 6.5c, TD-56).
 *
 * glTF puts **v = 0 at the TOP row** of the texture and three.js sets
 * `flipY = false` for it, so the canvas row of a hit is `v * height`. The old
 * `1 - v` mirrored every stroke vertically — invisible on a symmetric cube,
 * and a real "the line appears somewhere else" bug on a character.
 *
 * UVs outside [0, 1] wrap (tiling textures do exist; Mario's body texture
 * repeats three times horizontally). The last row/column is clamped so an
 * exact 1.0 does not fall off the canvas.
 */
export function uvToPixel(uv: UvPoint, width: number, height: number): { x: number; y: number } {
  const wrap = (value: number) => value - Math.floor(value);
  const clampIndex = (value: number, size: number) =>
    Math.min(size - 1, Math.max(0, Math.floor(value)));

  return {
    // u = 1 wraps to 0: on a tiling texture that is the same column.
    x: clampIndex(wrap(uv.u) * width, width),
    y: clampIndex(wrap(uv.v) * height, height),
  };
}

/**
 * Fills one round dab. `hardness` 0 = linear falloff from the centre,
 * 1 = crisp edge; `opacity` scales the blend.
 */
export function stampDab(
  buffer: PaintBuffer,
  cx: number,
  cy: number,
  brush: BrushSettings,
  color: [number, number, number] = parseColor(brush.color),
): DirtyRect | null {
  const radius = Math.max(0.5, brush.radius);
  const x0 = Math.max(0, Math.floor(cx - radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const x1 = Math.min(buffer.width - 1, Math.ceil(cx + radius));
  const y1 = Math.min(buffer.height - 1, Math.ceil(cy + radius));
  if (x0 > x1 || y0 > y1) {
    return null;
  }

  const inner = radius * Math.min(1, Math.max(0, brush.hardness));
  const opacity = Math.min(1, Math.max(0, brush.opacity));
  const pixels = buffer.pixels;

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const distance = Math.hypot(dx, dy);
      if (distance > radius) {
        continue;
      }

      // 1 inside the hard core, smooth to 0 at the rim.
      let coverage = 1;
      if (distance > inner) {
        const t = (radius - distance) / Math.max(0.0001, radius - inner);
        coverage = t * t * (3 - 2 * t);
      }

      const alpha = coverage * opacity;
      if (alpha <= 0) {
        continue;
      }

      const index = (y * buffer.width + x) * 4;
      pixels[index] = pixels[index] + (color[0] - pixels[index]) * alpha;
      pixels[index + 1] = pixels[index + 1] + (color[1] - pixels[index + 1]) * alpha;
      pixels[index + 2] = pixels[index + 2] + (color[2] - pixels[index + 2]) * alpha;
      pixels[index + 3] = 255;
    }
  }

  return { x0, y0, x1, y1 };
}

/** Restores the original pixels of one dab (the eraser). */
export function eraseDab(
  buffer: PaintBuffer,
  original: PaintBuffer,
  cx: number,
  cy: number,
  radius: number,
): DirtyRect | null {
  const r = Math.max(0.5, radius);
  const x0 = Math.max(0, Math.floor(cx - r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const x1 = Math.min(buffer.width - 1, Math.ceil(cx + r));
  const y1 = Math.min(buffer.height - 1, Math.ceil(cy + r));
  if (x0 > x1 || y0 > y1) {
    return null;
  }

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const distance = Math.hypot(dx, dy);
      if (distance > r) {
        continue;
      }

      const coverage = distance > r - 1 ? Math.max(0, r - distance) : 1;
      const index = (y * buffer.width + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const from = original.pixels[index + channel];
        const current = buffer.pixels[index + channel];
        buffer.pixels[index + channel] = current + (from - current) * coverage;
      }
    }
  }

  return { x0, y0, x1, y1 };
}

/** Merges two rectangles (null-safe). */
export function mergeRect(a: DirtyRect | null, b: DirtyRect | null): DirtyRect | null {
  if (!a) return b;
  if (!b) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/**
 * The engine: buffer + original + dirty rect + undo/redo snapshots.
 *
 * Usage: `beginStroke()` on pointerdown, `strokeTo()` on every pointermove,
 * `endStroke()` on pointerup (this is the point where an undo step exists).
 */
export class PaintEngine {
  private buffer: PaintBuffer;
  private readonly original: PaintBuffer;
  private undoStack: Uint8ClampedArray[] = [];
  private redoStack: Uint8ClampedArray[] = [];
  private readonly limit: number;
  private dirty: DirtyRect | null = null;
  private strokeActive = false;
  /**
   * Per-stroke coverage mask (step 6.5c-3b): prevents overlapping dabs inside
   * ONE stroke from accumulating past the configured brush opacity (for both
   * brush and eraser). Allocated lazily on `beginStroke()` and released on
   * `endStroke()`.
   */
  private strokeMask: Float32Array | null = null;
  private strokeBase: Uint8ClampedArray | null = null;
  /** Change counter: lets the viewer upload the texture only when needed. */
  revision = 0;

  constructor(buffer: PaintBuffer) {
    this.buffer = buffer;
    // The current version's pixels are what the eraser returns to.
    this.original = { width: buffer.width, height: buffer.height, pixels: new Uint8ClampedArray(buffer.pixels) };
    this.limit = historyLimit(buffer.width, buffer.height);
  }

  get width(): number {
    return this.buffer.width;
  }

  get height(): number {
    return this.buffer.height;
  }

  get pixels(): Uint8ClampedArray {
    return this.buffer.pixels;
  }

  get historySize(): number {
    return this.undoStack.length;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Dirty rectangle since the last `clearDirty()` (null = nothing changed). */
  get dirtyRect(): DirtyRect | null {
    return this.dirty;
  }

  clearDirty(): void {
    this.dirty = null;
  }

  beginStroke(): void {
    if (this.strokeActive) return;
    this.strokeActive = true;
    // One snapshot per stroke: memory stays within the ADR budget and undo is
    // "the previous state of the texture", which is what the user expects.
    this.undoStack.push(new Uint8ClampedArray(this.buffer.pixels));
    if (this.undoStack.length > this.limit) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.strokeBase = new Uint8ClampedArray(this.buffer.pixels);
    this.strokeMask = new Float32Array(this.buffer.width * this.buffer.height);
  }

  endStroke(): void {
    this.strokeActive = false;
    this.strokeBase = null;
    this.strokeMask = null;
  }

  /**
   * Stamps one dab using the stroke mask when a stroke is active (so repeated
   * overlapping dabs never exceed `brush.opacity`).
   */
  private applyDab(
    cx: number,
    cy: number,
    brush: BrushSettings,
    erase: boolean,
  ): DirtyRect | null {
    if (!this.strokeActive || !this.strokeMask || !this.strokeBase) {
      return erase
        ? eraseDab(this.buffer, this.original, cx, cy, brush.radius)
        : stampDab(this.buffer, cx, cy, brush);
    }

    const radius = Math.max(0.5, brush.radius);
    const x0 = Math.max(0, Math.floor(cx - radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const x1 = Math.min(this.buffer.width - 1, Math.ceil(cx + radius));
    const y1 = Math.min(this.buffer.height - 1, Math.ceil(cy + radius));
    if (x0 > x1 || y0 > y1) {
      return null;
    }

    const inner = radius * Math.min(1, Math.max(0, brush.hardness));
    const opacity = Math.min(1, Math.max(0, brush.opacity));
    const color = erase ? null : parseColor(brush.color);
    const pixels = this.buffer.pixels;
    const base = this.strokeBase;
    const mask = this.strokeMask;
    const original = this.original.pixels;
    const width = this.buffer.width;

    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        const distance = Math.hypot(dx, dy);
        if (distance > radius) {
          continue;
        }

        let coverage = 1;
        if (distance > inner) {
          const t = (radius - distance) / Math.max(0.0001, radius - inner);
          coverage = t * t * (3 - 2 * t);
        }

        const pixelIndex = y * width + x;
        const prevCoverage = mask[pixelIndex];
        if (coverage <= prevCoverage) {
          continue;
        }
        mask[pixelIndex] = coverage;

        const alpha = coverage * opacity;
        const index = pixelIndex * 4;
        if (erase) {
          for (let channel = 0; channel < 4; channel += 1) {
            const from = original[index + channel];
            const start = base[index + channel];
            pixels[index + channel] = start + (from - start) * alpha;
          }
        } else if (color) {
          pixels[index] = base[index] + (color[0] - base[index]) * alpha;
          pixels[index + 1] = base[index + 1] + (color[1] - base[index + 1]) * alpha;
          pixels[index + 2] = base[index + 2] + (color[2] - base[index + 2]) * alpha;
          pixels[index + 3] = 255;
        }
      }
    }

    return { x0, y0, x1, y1 };
  }

  /**
   * @deprecated Runtime painting never connects two UV points with a straight
   * line (step 6.5c-3b): it samples in screen space and calls `dab()` per
   * surface hit. Kept for unit tests of the buffer maths.
   */
  strokeTo(from: { x: number; y: number }, to: { x: number; y: number }, brush: BrushSettings, erase = false): void {
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const spacing = Math.max(1, brush.radius / 4);
    const steps = Math.max(1, Math.ceil(distance / spacing));

    for (let step = 1; step <= steps; step += 1) {
      const t = steps === 1 ? 1 : step / steps;
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      const rect = this.applyDab(x, y, brush, erase);
      this.dirty = mergeRect(this.dirty, rect);
    }

    this.revision += 1;
  }

  /** A single dab at a surface hit point (used by surface-space strokes). */
  dab(point: { x: number; y: number }, brush: BrushSettings, erase = false): void {
    const rect = this.applyDab(point.x, point.y, brush, erase);
    this.dirty = mergeRect(this.dirty, rect);
    this.revision += 1;
  }

  /**
   * A dab from an explicit texel list (variant B, step 6.5c-3c): every texel
   * carries its own coverage, so the caller can clip the dab to the surface
   * sphere and never touch a texel of a neighbouring UV island.
   */
  dabShaped(
    samples: { indices: Int32Array; coverages: Float32Array; count: number },
    brush: BrushSettings,
    erase = false,
  ): void {
    if (samples.count === 0) {
      return;
    }

    const width = this.buffer.width;
    const pixels = this.buffer.pixels;
    const opacity = Math.min(1, Math.max(0, brush.opacity));
    const color = erase ? null : parseColor(brush.color);
    const mask = this.strokeMask;
    const base = this.strokeBase;
    const original = this.original.pixels;

    let x0 = width;
    let y0 = this.buffer.height;
    let x1 = -1;
    let y1 = -1;

    for (let i = 0; i < samples.count; i += 1) {
      const pixelIndex = samples.indices[i];
      let coverage = samples.coverages[i];
      if (!(coverage > 0)) continue;
      if (coverage > 1) coverage = 1;

      const x = pixelIndex % width;
      const y = (pixelIndex - x) / width;

      let prevCoverage = 0;
      if (mask) {
        prevCoverage = mask[pixelIndex];
        if (coverage <= prevCoverage) continue;
        mask[pixelIndex] = coverage;
      }

      const alpha = coverage * opacity;
      if (alpha <= 0) continue;
      const index = pixelIndex * 4;
      if (erase) {
        for (let channel = 0; channel < 4; channel += 1) {
          const from = original[index + channel];
          const start = base ? base[index + channel] : pixels[index + channel];
          pixels[index + channel] = start + (from - start) * alpha;
        }
      } else if (color) {
        const start = base ? base : pixels;
        pixels[index] = start[index] + (color[0] - start[index]) * alpha;
        pixels[index + 1] = start[index + 1] + (color[1] - start[index + 1]) * alpha;
        pixels[index + 2] = start[index + 2] + (color[2] - start[index + 2]) * alpha;
        pixels[index + 3] = 255;
      }

      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }

    this.dirty = mergeRect(
      this.dirty,
      x1 >= x0 && y1 >= y0 ? { x0, y0, x1, y1 } : null,
    );
    this.revision += 1;
  }

  undo(): boolean {
    const previous = this.undoStack.pop();
    if (!previous) return false;
    this.redoStack.push(new Uint8ClampedArray(this.buffer.pixels));
    this.buffer.pixels.set(previous);
    this.markAllDirty();
    this.revision += 1;
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(new Uint8ClampedArray(this.buffer.pixels));
    if (this.undoStack.length > this.limit) {
      this.undoStack.shift();
    }
    this.buffer.pixels.set(next);
    this.markAllDirty();
    this.revision += 1;
    return true;
  }

  /** True when the buffer differs from the version the session started with. */
  get isDirty(): boolean {
    if (this.undoStack.length === 0) return false;
    const current = this.buffer.pixels;
    const original = this.original.pixels;
    for (let i = 0; i < current.length; i += 1) {
      if (current[i] !== original[i]) return true;
    }
    return false;
  }

  /** A copy of the current pixels (for `putImageData` and PNG export). */
  snapshot(): Uint8ClampedArray {
    return new Uint8ClampedArray(this.buffer.pixels);
  }

  private markAllDirty(): void {
    this.dirty = { x0: 0, y0: 0, x1: this.buffer.width - 1, y1: this.buffer.height - 1 };
  }
}
