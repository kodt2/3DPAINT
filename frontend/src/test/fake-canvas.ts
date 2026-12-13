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
import { deflateSync } from 'node:zlib';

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

/** Source images used by the tests: a solid-colour bitmap of any size. */
export interface FakeImageSource {
  width: number;
  height: number;
  /** RGBA of every pixel of the source. */
  rgba: [number, number, number, number];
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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(payload, 8);
  view.setUint32(8 + payload.length, crc32(out.subarray(4, 8 + payload.length)));
  return out;
}

/** Encodes the bitmap as a real RGBA PNG (IHDR/IDAT/IEND). */
export function encodePng(bitmap: Bitmap): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, bitmap.width);
  view.setUint32(4, bitmap.height);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  const raw = new Uint8Array((bitmap.width * 4 + 1) * bitmap.height);
  for (let row = 0; row < bitmap.height; row += 1) {
    const to = row * (bitmap.width * 4 + 1);
    raw[to] = 0; // filter: none
    raw.set(bitmap.data.subarray(row * bitmap.width * 4, (row + 1) * bitmap.width * 4), to + 1);
  }

  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [
    signature,
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(raw))),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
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
}

/** Reads the pixels of a fake canvas (for assertions on the working canvas). */
export function canvasPixels(canvas: HTMLCanvasElement): Bitmap {
  const bitmap = bitmapOf(canvas);
  return { width: bitmap.width, height: bitmap.height, data: new Uint8ClampedArray(bitmap.data) };
}
