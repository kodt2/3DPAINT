import * as THREE from 'three';
import { PaintEngine, createBuffer, parseColor } from './engine';

/**
 * The bridge between the paint engine and the live three.js material
 * (step 6.5a, ADR 0010 §8/§10).
 *
 * Responsibilities:
 * - find the baseColor texture of the loaded GLB (slice 1 paints ONE texture,
 *   the first material that has one — the same material Processing repaints);
 * - keep a working canvas at the texture's own resolution (1024 by default,
 *   2048 when the original is that big; 4096 is out of slice 1);
 * - put the engine's pixels into that canvas only for the dirty rectangle and
 *   flag the CanvasTexture once per flush (one GPU upload per frame at most);
 * - restore the original maps on dispose, so leaving the paint mode cannot
 *   leave the viewer showing unsaved edits.
 *
 * Lifecycle invariant (TD-53): one surface per paint session, created by the
 * session (`start()`), not by an effect with dependencies. `flush()` and
 * `exportPng()` both act on the canvas this closure owns — the very canvas the
 * CanvasTexture wraps — and `exportPng()` flushes the engine's pending dirty
 * rectangle first. `dispose()` releases the texture but never resizes the
 * canvas (resizing clears every pixel a caller may still be reading).
 *
 * Nothing here runs in unit tests (jsdom has no canvas); the maths lives in
 * engine.ts, which is fully covered there.
 */

export interface PaintSurfaceOptions {
  /** Hard cap for the working texture (slice 1: 2048, ADR 0010 §7). */
  maxSize?: number;
  /** Fallback size when the material has no readable texture. */
  defaultSize?: number;
}

export interface PaintSurface {
  readonly engine: PaintEngine;
  readonly texture: THREE.CanvasTexture;
  readonly width: number;
  readonly height: number;
  /** Materials the paint is applied to (for logging/status). */
  readonly materialCount: number;
  /** Uploads the dirty rectangle into the canvas + flags the texture. */
  flush(): void;
  /**
   * Flushes whatever is still pending and exports the working canvas as a PNG
   * (the upload payload). Always reads the SAME canvas the engine flushes into.
   */
  exportPng(): Promise<Blob>;
  /** Restores the original maps and releases the canvas texture. */
  dispose(): void;
  /** True after `dispose()`: the surface no longer accepts paint or export. */
  readonly disposed: boolean;
}

interface Target {
  material: THREE.MeshStandardMaterial;
  originalMap: THREE.Texture | null;
}

/**
 * Creates the paint surface for a loaded object, or null when the model has no
 * baseColor texture to paint (the caller explains it to the user).
 */
export function createPaintSurface(
  object: THREE.Object3D,
  options: PaintSurfaceOptions = {},
): PaintSurface | null {
  const maxSize = options.maxSize ?? 2048;
  const defaultSize = options.defaultSize ?? 1024;

  const targets: Target[] = [];
  let sourceImage: CanvasImageSource | null = null;
  let sourceWidth = 0;
  let sourceHeight = 0;

  object.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) {
      return;
    }

    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      const standard = material as THREE.MeshStandardMaterial;
      if (!standard || !('map' in standard)) {
        continue;
      }

      const map = standard.map as THREE.Texture | null;
      if (!map) {
        continue;
      }

      targets.push({ material: standard, originalMap: map });
      if (!sourceImage) {
        const image = map.image as { width?: number; height?: number } | undefined;
        if (image && typeof image.width === 'number' && typeof image.height === 'number' && image.width > 0) {
          sourceImage = map.image as CanvasImageSource;
          sourceWidth = image.width;
          sourceHeight = image.height;
        }
      }
    }
  });

  if (targets.length === 0) {
    return null;
  }

  // The working resolution follows the original when it is a real texture
  // (>= 512), otherwise the default: upscaling a 2x2 test image to 1024 is far
  // more useful than painting on two texels (ADR 0010 §7).
  const useSource = sourceWidth >= 512 && sourceHeight >= 512;
  const width = useSource ? Math.min(maxSize, sourceWidth) : defaultSize;
  const height = useSource ? Math.min(maxSize, sourceHeight) : defaultSize;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  // `willReadFrequently` (TD-54): the brush canvas is read back on every save
  // (`toBlob`) and written with `putImageData` on every stroke, while three.js
  // simultaneously uploads it as a GPU texture. Without the hint Chromium keeps
  // the canvas GPU-backed and each readback synchronises with the raster/GPU
  // pipeline (measured: ~1 s median, ~7 s spikes to encode 1024x1024 in the
  // headless/SwiftShader e2e stand). The hint pins the bitmap in CPU memory.
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    return null;
  }
  // Bound once: the closures below must paint into exactly this context.
  const ctx = context;

  // Seed the working canvas with the model's own texture (the eraser and the
  // "unsaved changes" comparison both start from these pixels).
  if (sourceImage) {
    ctx.drawImage(sourceImage, 0, 0, width, height);
  } else {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }

  const imageData = ctx.getImageData(0, 0, width, height);
  const engine = new PaintEngine(createBuffer(width, height, imageData.data));

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  // glTF textures are sampled with the graphics convention (no flip): the
  // CanvasTexture must match the image the material expects.
  texture.flipY = false;
  texture.needsUpdate = true;

  for (const target of targets) {
    target.material.map = texture;
    target.material.needsUpdate = true;
  }

  let disposed = false;

  function flush(): void {
    if (disposed) {
      return;
    }

    const dirty = engine.dirtyRect;
    if (!dirty) {
      return;
    }

    const w = dirty.x1 - dirty.x0 + 1;
    const h = dirty.y1 - dirty.y0 + 1;
    const slice = new Uint8ClampedArray(w * h * 4);
    for (let row = 0; row < h; row += 1) {
      const from = ((dirty.y0 + row) * width + dirty.x0) * 4;
      slice.set(engine.pixels.subarray(from, from + w * 4), row * w * 4);
    }

    ctx.putImageData(new ImageData(slice, w, h), dirty.x0, dirty.y0);
    engine.clearDirty();
    texture.needsUpdate = true;
  }

  return {
    engine,
    texture,
    width,
    height,
    materialCount: targets.length,
    get disposed() {
      return disposed;
    },
    flush,
    async exportPng() {
      if (disposed) {
        throw new Error('Paint surface is disposed');
      }

      // A pointer stroke is flushed on every move, but the last move (or an
      // undo/redo right before "Сохранить") may still sit in the engine's
      // dirty rectangle. Export goes through this method only, so the canvas
      // can never lag behind the engine buffer (TD-53).
      flush();
      return toPng(canvas);
    },
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      for (const target of targets) {
        target.material.map = target.originalMap;
        target.material.needsUpdate = true;
      }
      texture.dispose();
      // The canvas is deliberately NOT resized to 1x1 here: a disposed surface
      // may still be referenced (an in-flight export, a log/inspection or the
      // undo history of the session), and writing width/height clears every
      // pixel. Releasing the texture is enough for the GPU/GC.
    },
  };
}

/**
 * Canvas -> PNG blob.
 *
 * **Synchronous encode on purpose (TD-54).** Measured in the headless e2e
 * stand (SwiftShader, same host as the stands): `canvas.toBlob()` costs a
 * *fixed* ~1 s per call for ANY size (even 16x16) and spikes to ~7 s when the
 * encoder task is delayed — the async blob task, not the encoding, is the
 * bottleneck there. `toDataURL('image/png')` on the same 1024x1024 canvas
 * takes ~9 ms, and a worker-hosted OffscreenCanvas ~29 ms. Encoding
 * synchronously on the click is therefore both the cheapest and the most
 * predictable option: no background task to be starved, no worker to keep
 * alive. Real browsers pay 20-100 ms of main-thread time on an explicit
 * "Сохранить" click for that.
 *
 * The PNG is wrapped into a Blob by hand (base64 -> bytes); a canvas that
 * cannot be exported (`data:,`) throws instead of uploading an empty file.
 */
function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  let dataUrl: string;
  try {
    dataUrl = canvas.toDataURL('image/png');
  } catch (error) {
    // A tainted canvas (cross-origin pixels) lands here.
    return Promise.reject(error instanceof Error ? error : new Error('PNG export failed'));
  }

  const marker = 'base64,';
  const at = dataUrl.indexOf(marker);
  if (!dataUrl.startsWith('data:image/png') || at < 0) {
    return Promise.reject(new Error('PNG export failed'));
  }

  try {
    const binary = atob(dataUrl.slice(at + marker.length));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return Promise.resolve(new Blob([bytes], { type: 'image/png' }));
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error('PNG export failed'));
  }
}

/** Colour presets of the brush panel (design-system accents + neutrals). */
export const BRUSH_PRESETS = ['#8a2be2', '#00f0ff', '#ff7b9f', '#fbbf24', '#7cf4ca', '#f1f4ff', '#0d0d12'];

/** Parses a preset the same way the engine does (single source of truth). */
export function presetRgb(color: string): [number, number, number] {
  return parseColor(color);
}
