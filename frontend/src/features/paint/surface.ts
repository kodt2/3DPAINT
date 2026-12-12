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
  /** Restores the original maps and releases the canvas texture. */
  dispose(): void;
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
  const context = canvas.getContext('2d');
  if (!context) {
    return null;
  }

  // Seed the working canvas with the model's own texture (the eraser and the
  // "unsaved changes" comparison both start from these pixels).
  if (sourceImage) {
    context.drawImage(sourceImage, 0, 0, width, height);
  } else {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
  }

  const imageData = context.getImageData(0, 0, width, height);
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

  return {
    engine,
    texture,
    width,
    height,
    materialCount: targets.length,
    flush() {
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

      context.putImageData(new ImageData(slice, w, h), dirty.x0, dirty.y0);
      engine.clearDirty();
      texture.needsUpdate = true;
    },
    dispose() {
      for (const target of targets) {
        target.material.map = target.originalMap;
        target.material.needsUpdate = true;
      }
      texture.dispose();
      canvas.width = 1;
      canvas.height = 1;
    },
  };
}

/** Exports the working canvas as a PNG blob (the upload payload). */
export function surfaceToPng(surface: PaintSurface): Promise<Blob> {
  const canvas = surface.texture.image as HTMLCanvasElement;
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('PNG export failed'))),
      'image/png',
    );
  });
}

/** Colour presets of the brush panel (design-system accents + neutrals). */
export const BRUSH_PRESETS = ['#8a2be2', '#00f0ff', '#ff7b9f', '#fbbf24', '#7cf4ca', '#f1f4ff', '#0d0d12'];

/** Parses a preset the same way the engine does (single source of truth). */
export function presetRgb(color: string): [number, number, number] {
  return parseColor(color);
}
