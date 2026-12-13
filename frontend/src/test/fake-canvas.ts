/**
 * A tiny 2D-canvas implementation for jsdom (TD-53).
 *
 * jsdom ships without a canvas backend: `getContext('2d')` returns null, so the
 * paint surface (the only place in the app that really rasterises) could not be
 * covered by unit tests. This helper provides just enough of the Canvas API for
 * `surface.ts`:
 *
 * - an RGBA bitmap per canvas element (transparent black, like a real canvas);
 * - `fillRect`, `drawImage`, `getImageData`, `putImageData`;
 * - `toBlob` that encodes a REAL PNG (zlib deflate), so a test can decode the
 *   blob with sharp and assert on actual pixels — the same way the e2e test
 *   inspects the uploaded preview.
 *
 * It is deliberately not a general canvas polyfill: no paths, no transforms, no
 * text. Keep it that way — the paint surface only needs the four operations.
 */
import { encodePng as encodePngBytes } from './png';

interface Bitmap {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const bitmaps = new WeakMap<HTMLCanvasElement, Bitmap>();

/** Minimal `ImageData` replacement (jsdom has none without a canvas backend). */
export class FakeImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  constructor(
    dataOrWidth: Uint8ClampedArray | number,
    widthOrHeight: number,
    maybeHeight?: number,
  ) {
    if (typeof dataOrWidth === 'number') {
      this.width = dataOrWidth;
      this.height = widthOrHeight;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
      return;
    }

    this.data = dataOrWidth;
    this.width = widthOrHeight;
    this.height = maybeHeight ?? 0;
  }
}

function blankBitmap(width: number, height: number): Bitmap {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

function bitmapOf(canvas: HTMLCanvasElement): Bitmap {
  let bitmap = bitmaps.get(canvas);
  if (!bitmap) {
    bitmap = blankBitmap(canvas.width, canvas.height);
    bitmaps.set(canvas, bitmap);
  }
  // `canvas.width = n` on a real canvas clears the bitmap; mirror that.
  if (bitmap.width !== canvas.width || bitmap.height !== canvas.height) {
    bitmap = blankBitmap(canvas.width, canvas.height);
    bitmaps.set(canvas, bitmap);
  }
  return bitmap;
}

function parseColour(value: string): [number, number, number, number] {
  const hex = value.trim();
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (match) {
    const n = Number.parseInt(match[1], 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff, 255];
  }
  if (hex === 'white') return [255, 255, 255, 255];
  if (hex === 'black') return [0, 0, 0, 255];
  throw new Error(`fake-canvas: unsupported colour ${value}`);
}

function fill(bitmap: Bitmap, rgba: [number, number, number, number], x: number, y: number, w: number, h: number) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(bitmap.width, Math.floor(x + w));
  const y1 = Math.min(bitmap.height, Math.floor(y + h));
  for (let row = y0; row < y1; row += 1) {
    for (let col = x0; col < x1; col += 1) {
      const i = (row * bitmap.width + col) * 4;
      bitmap.data[i] = rgba[0];
      bitmap.data[i + 1] = rgba[1];
      bitmap.data[i + 2] = rgba[2];
      bitmap.data[i + 3] = rgba[3];
    }
  }
}

/** Source images used by the tests: a solid colour or a real bitmap. */
export interface FakeImageSource {
  width: number;
  height: number;
  /** RGBA of every pixel of the source (ignored when `pixels` is given). */
  rgba: [number, number, number, number];
  /** Optional row-major RGBA bitmap (asymmetric fixtures — orientation tests). */
  pixels?: Uint8ClampedArray;
}

function isFakeSource(source: unknown): source is FakeImageSource {
  const candidate = source as Partial<FakeImageSource> | null;
  return Boolean(candidate && Array.isArray(candidate.rgba) && typeof candidate.width === 'number');
}

function drawImage(
  bitmap: Bitmap,
  source: CanvasImageSource,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  if (!isFakeSource(source)) {
    // Unknown source (a real texture image cannot exist in jsdom): the tests
    // use a white original texture, which is what the viewer tests expect.
    fill(bitmap, [255, 255, 255, 255], dx, dy, dw, dh);
    return;
  }

  const x0 = Math.max(0, Math.floor(dx));
  const y0 = Math.max(0, Math.floor(dy));
  const x1 = Math.min(bitmap.width, Math.floor(dx + dw));
  const y1 = Math.min(bitmap.height, Math.floor(dy + dh));
  for (let row = y0; row < y1; row += 1) {
    for (let col = x0; col < x1; col += 1) {
      const i = (row * bitmap.width + col) * 4;
      if (source.pixels) {
        // Nearest-neighbour sampling of the fixture bitmap: orientation must be
        // preserved exactly (that is what the paint tests assert).
        const srcRow = Math.min(
          source.height - 1,
          Math.max(0, Math.floor(((row - dy) / Math.max(1, dh)) * source.height)),
        );
        const srcCol = Math.min(
          source.width - 1,
          Math.max(0, Math.floor(((col - dx) / Math.max(1, dw)) * source.width)),
        );
        const s = (srcRow * source.width + srcCol) * 4;
        bitmap.data[i] = source.pixels[s];
        bitmap.data[i + 1] = source.pixels[s + 1];
        bitmap.data[i + 2] = source.pixels[s + 2];
        bitmap.data[i + 3] = source.pixels[s + 3];
        continue;
      }
      bitmap.data[i] = source.rgba[0];
      bitmap.data[i + 1] = source.rgba[1];
      bitmap.data[i + 2] = source.rgba[2];
      bitmap.data[i + 3] = source.rgba[3];
    }
  }
}

interface FakeContext {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(source: CanvasImageSource, dx?: number, dy?: number, dw?: number, dh?: number): void;
  getImageData(x: number, y: number, w: number, h: number): FakeImageData;
  putImageData(image: FakeImageData, dx: number, dy: number): void;
}

const contexts = new WeakMap<HTMLCanvasElement, FakeContext>();

function contextFor(canvas: HTMLCanvasElement): FakeContext {
  const existing = contexts.get(canvas);
  if (existing) {
    return existing;
  }

  const context: FakeContext = {
    fillStyle: '#000000',
    fillRect(x, y, w, h) {
      fill(bitmapOf(canvas), parseColour(context.fillStyle), x, y, w, h);
    },
    drawImage(source, dx = 0, dy = 0, dw, dh) {
      const bitmap = bitmapOf(canvas);
      drawImage(bitmap, source, dx, dy, dw ?? bitmap.width, dh ?? bitmap.height);
    },
    getImageData(x, y, w, h) {
      const bitmap = bitmapOf(canvas);
      const out = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row += 1) {
        const from = ((y + row) * bitmap.width + x) * 4;
        out.set(bitmap.data.subarray(from, from + w * 4), row * w * 4);
      }
      return new FakeImageData(out, w, h);
    },
    putImageData(image, dx, dy) {
      const bitmap = bitmapOf(canvas);
      for (let row = 0; row < image.height; row += 1) {
        const to = ((dy + row) * bitmap.width + dx) * 4;
        const from = row * image.width * 4;
        bitmap.data.set(image.data.subarray(from, from + image.width * 4), to);
      }
    },
  };
  contexts.set(canvas, context);
  return context;
}

/** Encodes the bitmap as a real RGBA PNG (IHDR/IDAT/IEND). */
export function encodePng(bitmap: Bitmap): Uint8Array {
  return encodePngBytes(bitmap.width, bitmap.height, bitmap.data);
}

/**
 * Installs the fake canvas on the global objects. Call it in `beforeAll`; the
 * patched prototypes are shared by every canvas created afterwards.
 */
export function installFakeCanvas(): void {
  const globalScope = globalThis as unknown as { ImageData?: unknown };
  globalScope.ImageData = FakeImageData;

  const prototype = HTMLCanvasElement.prototype as unknown as {
    getContext: (type: string) => unknown;
    toBlob: (callback: (blob: Blob | null) => void, type?: string) => void;
    toDataURL: (type?: string, quality?: number) => string;
    __fakeCanvas?: boolean;
  };

  if (prototype.__fakeCanvas) {
    return;
  }

  prototype.__fakeCanvas = true;
  prototype.getContext = function getContext(this: HTMLCanvasElement, type: string) {
    return type === '2d' ? contextFor(this) : null;
  };
  prototype.toBlob = function toBlob(
    this: HTMLCanvasElement,
    callback: (blob: Blob | null) => void,
    type = 'image/png',
  ) {
    callback(new Blob([encodePng(bitmapOf(this)) as unknown as BlobPart], { type }));
  };
  // The paint surface exports with `toDataURL` (synchronous, TD-54): the fake
  // canvas has to provide it as well, from the same real PNG encoder.
  prototype.toDataURL = function toDataURL(this: HTMLCanvasElement, type = 'image/png') {
    const png = encodePng(bitmapOf(this));
    let binary = '';
    for (const byte of png) {
      binary += String.fromCharCode(byte);
    }
    return `data:${type};base64,${btoa(binary)}`;
  };
}

/** Reads the pixels of a fake canvas (for assertions on the working canvas). */
export function canvasPixels(canvas: HTMLCanvasElement): Bitmap {
  const bitmap = bitmapOf(canvas);
  return { width: bitmap.width, height: bitmap.height, data: new Uint8ClampedArray(bitmap.data) };
}
