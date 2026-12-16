import * as THREE from 'three';
import { PaintEngine, createBuffer, parseColor } from './engine';
import { brushPerf } from './perf';
import {
  GpuPaintTarget,
  gpuPaintEnabled,
  type GpuDabOptions,
} from './gpu-dab';
import type { TriangleSample as TriangleTriangle } from './surface-dab';

/**
 * One paint canvas per MATERIAL (step 6.5c-3, ADR 0010 поправка 6.5c-3).
 *
 * Slice 1 kept a single canvas for the whole model and assigned it to every
 * material — the reason a painted Mario looked "flesh/black except the eyes"
 * and why Processing could only replace `images[0]`. Now:
 *
 * - every material that can be painted gets its OWN canvas at its own
 *   texture's resolution (or 1024² when the material has no texture and is
 *   painted from its `baseColorFactor`);
 * - the canvas is seeded from that material's own pixels, so erasing returns to
 *   what the model had, not to a neighbour's texture;
 * - the glTF material index comes from the loader associations
 *   (`parser.associations`, see glb-loader.ts) — that is the index the rebuild
 *   and the save use, and it works for shared materials and for a mesh with
 *   several material groups;
 * - `texCoord` and `KHR_texture_transform` of the material's baseColorTexture
 *   are recorded, so UV→texel maps the same texels the GPU samples.
 *
 * Memory is bounded for the WHOLE session: `memoryBudgetPx` caps the sum of
 * canvas pixels (1280×1280 ≈ 6.5 MB of RGBA). Once the budget is spent, the
 * remaining materials are created at the default size or skipped, and the panel
 * says so — a 10-material Spider-Man must not allocate 10×2048² canvases.
 */

export interface UvTransform {
  offset: [number, number];
  rotation: number;
  scale: [number, number];
}

export interface MaterialSurface {
  /** Index in the glTF `materials` array. */
  readonly materialIndex: number;
  /** Display name for the panel (glTF name, else «Материал N»). */
  readonly name: string;
  readonly material: THREE.MeshStandardMaterial;
  readonly engine: PaintEngine;
  readonly texture: THREE.CanvasTexture;
  readonly width: number;
  readonly height: number;
  /** texCoord set the material samples (TEXCOORD_0 by default). */
  readonly texCoord: number;
  /** KHR_texture_transform of the material, when present. */
  readonly uvTransform: UvTransform | null;
  /** True once a stroke touched this canvas (only changed ones are saved). */
  readonly changed: boolean;
  flush(): void;
  /**
   * Uploads the accumulated dirty region to the GPU (step 6.5e). Called once per
   * frame by the controller, never per dab: the whole point is that a stroke
   * must not re-upload the entire canvas (4 MB at 1024², 16 MB at 2048²).
   * Returns true when something was uploaded.
   */
  uploadDirty(renderer: THREE.WebGLRenderer): boolean;
  /**
   * Attaches the GPU prototype (`?paintGpu=1`, step 6.5f). Returns true when the
   * surface now paints through the GPU; false keeps the CPU path.
   */
  attachGpu(renderer: THREE.WebGLRenderer): boolean;
  readonly gpu: GpuPaintTarget | null;
  /** Rasterises one dab on the GPU (coverage into the stroke mask). */
  dabGpu(triangles: TriangleTriangle[], options: GpuDabOptions): boolean;
  /** Composites the live stroke into the paint texture (once per frame). */
  compositeGpu(color: string, opacity: number, erase: boolean): void;
  /** End of a GPU stroke: reads the result back into the CPU buffer + canvas. */
  finishGpuStroke(): void;
  /**
   * Full upload + fresh mipmaps, once per stroke: the partial copies leave the
   * mip chain stale on purpose (regenerating it per dab costs more than the
   * canvas upload saved).
   */
  finishStroke(): void;
  exportPng(): Promise<Blob>;
  markChanged(): void;
  dispose(): void;
}

export interface PaintSurfaces {
  readonly list: MaterialSurface[];
  readonly byIndex: Map<number, MaterialSurface>;
  /** THREE.Material instance → glTF material index (raycast → canvas). */
  indexOf(material: THREE.Material | THREE.Material[] | null | undefined): number | null;
  /** Materials a save must upload. */
  changed(): MaterialSurface[];
  /** Total canvas pixels allocated by this session. */
  readonly pixels: number;
  /** True when the budget forced a smaller canvas (the panel shows a note). */
  readonly budgetHit: boolean;
  dispose(): void;
}

export interface PaintSurfacesOptions {
  /** glTF material index per THREE.Material (from parser.associations). */
  materialIndex: (material: THREE.Material) => number | null;
  /** glTF JSON (materials[].pbrMetallicRoughness.baseColorTexture). */
  gltfJson?: Record<string, unknown>;
  maxSize?: number;
  defaultSize?: number;
  /** Pixels for the whole session (RGBA = 4 bytes/px). */
  memoryBudgetPx?: number;
}

const DEFAULT_MEMORY_BUDGET_PX = 16 * 1024 * 1024; // 16 M px ≈ 64 MB RGBA

/**
 * Escape hatch for the equivalence test (`e2e/paint-upload.spec.ts`): with
 * `?paintFullUpload=1` every dab re-uploads the whole canvas, which is the
 * behaviour partial uploads must match bit for bit.
 */
const PAINT_FULL_UPLOAD =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('paintFullUpload') === '1';

interface MaterialDef {
  texCoord?: number;
  extensions?: { KHR_texture_transform?: Partial<UvTransform> };
}

/** Reads texCoord + KHR_texture_transform of one glTF material. */
function readMaterialDef(
  json: Record<string, unknown> | undefined,
  index: number,
): MaterialDef | null {
  const materials = json?.materials;
  if (!Array.isArray(materials)) return null;
  const material = materials[index] as Record<string, unknown> | undefined;
  const pbr = material?.pbrMetallicRoughness as Record<string, unknown> | undefined;
  const info = pbr?.baseColorTexture as Record<string, unknown> | undefined;
  if (!info) return null;
  return {
    texCoord: typeof info.texCoord === 'number' ? info.texCoord : undefined,
    extensions: info.extensions as MaterialDef['extensions'],
  };
}

function normaliseTransform(raw: Partial<UvTransform> | undefined): UvTransform | null {
  if (!raw) return null;
  const offset = Array.isArray(raw.offset) && raw.offset.length === 2 ? raw.offset : [0, 0];
  const scale = Array.isArray(raw.scale) && raw.scale.length === 2 ? raw.scale : [1, 1];
  return {
    offset: [offset[0], offset[1]],
    rotation: typeof raw.rotation === 'number' ? raw.rotation : 0,
    scale: [scale[0], scale[1]],
  };
}

/**
 * Creates the per-material paint surfaces of a loaded object.
 *
 * Returns null when there is nothing to paint (no materials at all). Materials
 * that share ONE THREE.Material instance (several meshes, same glTF material)
 * share a single canvas — painting either mesh paints the material, exactly
 * like the GPU does.
 */
export function createPaintSurfaces(
  object: THREE.Object3D,
  options: PaintSurfacesOptions,
): PaintSurfaces | null {
  const maxSize = options.maxSize ?? 2048;
  const defaultSize = options.defaultSize ?? 1024;
  const budget = options.memoryBudgetPx ?? DEFAULT_MEMORY_BUDGET_PX;

  const list: MaterialSurface[] = [];
  const byIndex = new Map<number, MaterialSurface>();
  const byMaterial = new Map<THREE.Material, MaterialSurface>();
  let pixels = 0;
  let budgetHit = false;

  object.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      const standard = material as THREE.MeshStandardMaterial;
      if (!standard || !('map' in standard) || byMaterial.has(standard)) {
        continue;
      }

      const materialIndex = options.materialIndex(standard);
      if (materialIndex === null || materialIndex < 0 || byIndex.has(materialIndex)) {
        continue;
      }

      const map = (standard.map as THREE.Texture | null) ?? null;
      const image = map?.image as { width?: number; height?: number } | undefined;
      const sourceWidth = typeof image?.width === 'number' ? image.width : 0;
      const sourceHeight = typeof image?.height === 'number' ? image.height : 0;
      const useSource = sourceWidth >= 512 && sourceHeight >= 512;

      let width = useSource ? Math.min(maxSize, sourceWidth) : defaultSize;
      let height = useSource ? Math.min(maxSize, sourceHeight) : defaultSize;

      // Whole-session cap: a 10-material model must not exhaust the tab.
      if (pixels + width * height > budget) {
        budgetHit = true;
        const remaining = budget - pixels;
        if (remaining < 256 * 256) {
          continue; // too little left to paint on this material at all
        }
        const side = Math.floor(Math.sqrt(remaining));
        width = Math.min(width, side);
        height = Math.min(height, side);
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      if (map && (sourceWidth > 0 || map.image)) {
        try {
          ctx.drawImage(map.image as CanvasImageSource, 0, 0, width, height);
        } catch {
          // A texture that cannot be read (compressed/GPU-only) starts from
          // the material's factor colour instead of failing the whole mode.
          fillFromFactor(ctx, standard, width, height);
        }
      } else {
        // Step 6.5c-3: a material with no baseColorTexture is painted from its
        // baseColorFactor — Processing turns the factor white, so the colour is
        // not applied twice.
        fillFromFactor(ctx, standard, width, height);
      }

      const imageData = ctx.getImageData(0, 0, width, height);
      const engine = new PaintEngine(createBuffer(width, height, imageData.data));

      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = false;
      texture.needsUpdate = true;

      // Keep the sampler of the original map (wrap/repeat): a tiling model
      // must keep tiling after the first stroke.
      if (map) {
        texture.wrapS = map.wrapS;
        texture.wrapT = map.wrapT;
        texture.magFilter = map.magFilter;
        texture.minFilter = map.minFilter;
        texture.anisotropy = map.anisotropy;
      }

      standard.map = texture;
      standard.needsUpdate = true;

      const def = readMaterialDef(options.gltfJson, materialIndex);
      let changed = false;
      let disposed = false;
      // Dirty region accumulated since the last GPU upload (step 6.5e).
      let pending: { x0: number; y0: number; x1: number; y1: number } | null = null;
      let patch: THREE.DataTexture | null = null;
      let mipmapsStale = false;
      let gpu: GpuPaintTarget | null = null;

      const mergePending = (rect: { x0: number; y0: number; x1: number; y1: number }) => {
        if (!pending) {
          pending = { ...rect };
          return;
        }
        pending.x0 = Math.min(pending.x0, rect.x0);
        pending.y0 = Math.min(pending.y0, rect.y0);
        pending.x1 = Math.max(pending.x1, rect.x1);
        pending.y1 = Math.max(pending.y1, rect.y1);
      };

      const surface: MaterialSurface = {
        materialIndex,
        name: standard.name || `Материал ${materialIndex}`,
        material: standard,
        engine,
        texture,
        width,
        height,
        texCoord: def?.texCoord ?? 0,
        uvTransform: normaliseTransform(def?.extensions?.KHR_texture_transform),
        get changed() {
          return changed;
        },
        flush() {
          if (disposed) return;
          if (gpu) {
            // GPU mode: the CPU buffer is only authoritative after undo/redo, so
            // a flush means "push the CPU truth back to the GPU texture".
            if (!changed) return;
            gpu.uploadFromCpu(engine.pixels);
            engine.clearDirty();
            return;
          }
          const dirty = engine.dirtyRect;
          if (!dirty) return;
          const started = brushPerf.enabled ? performance.now() : 0;
          const w = dirty.x1 - dirty.x0 + 1;
          const h = dirty.y1 - dirty.y0 + 1;
          const slice = new Uint8ClampedArray(w * h * 4);
          for (let row = 0; row < h; row += 1) {
            const from = ((dirty.y0 + row) * width + dirty.x0) * 4;
            slice.set(engine.pixels.subarray(from, from + w * 4), row * w * 4);
          }
          ctx.putImageData(new ImageData(slice, w, h), dirty.x0, dirty.y0);
          engine.clearDirty();
          // Step 6.5e: no `needsUpdate` per dab — that re-uploads the WHOLE
          // canvas (4 MB at 1024², 16 MB at 2048²) on the next frame and was the
          // dominant cost of a stroke (measured: 55.7 ms per frame on a CUBE).
          // The dirty region is uploaded once per frame instead.
          if (PAINT_FULL_UPLOAD) {
            texture.needsUpdate = true;
          } else {
            mergePending(dirty);
          }
          if (started) {
            brushPerf.add('flush', performance.now() - started);
            brushPerf.count('dirtyPx', w * h);
            brushPerf.recordMax('dirtyMaxPx', w * h);
          }
        },
        uploadDirty(renderer) {
          if (disposed || !pending) return false;
          const started = brushPerf.enabled ? performance.now() : 0;
          const rect = pending;
          pending = null;
          const w = rect.x1 - rect.x0 + 1;
          const h = rect.y1 - rect.y0 + 1;
          if (!patch || patch.image.width < w || patch.image.height < h) {
            patch?.dispose();
            patch = new THREE.DataTexture(
              new Uint8Array(w * h * 4),
              w,
              h,
              THREE.RGBAFormat,
              THREE.UnsignedByteType,
            );
            // Both textures are unflipped (the canvas texture sets flipY=false),
            // so a pixel at (x, y) of the canvas is the pixel at (x, y) of the
            // GPU texture and the copy needs no mirroring.
            patch.flipY = false;
            patch.needsUpdate = true;
          }
          const data = patch.image.data as Uint8Array;
          const rowLength = patch.image.width;
          for (let row = 0; row < h; row += 1) {
            const from = ((rect.y0 + row) * width + rect.x0) * 4;
            data.set(engine.pixels.subarray(from, from + w * 4), row * rowLength * 4);
          }
          // Mipmaps are regenerated on the full texture by three on every copy;
          // during a stroke they stay stale (the painted area is minified only
          // when the user zoomed out) and `flushToGpu` refreshes them after.
          texture.mipmapsAutoUpdate = false;
          mipmapsStale = true;
          renderer.copyTextureToTexture(
            patch,
            texture,
            new THREE.Box2(new THREE.Vector2(0, 0), new THREE.Vector2(w, h)),
            new THREE.Vector2(rect.x0, rect.y0),
          );
          brushPerf.add('upload', performance.now() - started);
          brushPerf.count('uploads');
          brushPerf.count('uploadPx', w * h);
          return true;
        },
        get gpu() {
          return gpu;
        },
        attachGpu(renderer) {
          if (disposed || gpu || !gpuPaintEnabled()) return gpu !== null;
          const target = new GpuPaintTarget(renderer, width, height, engine.pixels);
          if (!target.supported) {
            target.dispose();
            return false;
          }
          gpu = target;
          // The material samples the GPU paint texture instead of the canvas.
          texture.dispose();
          standard.map = gpu.texture;
          standard.needsUpdate = true;
          return true;
        },
        dabGpu(triangles, options) {
          if (disposed || !gpu) return false;
          const count = gpu.dab(triangles, options);
          if (count > 0) brushPerf.count('gpuDabs');
          return count > 0;
        },
        compositeGpu(color, opacity, erase) {
          if (disposed || !gpu) return;
          gpu.composite(color, opacity, erase);
        },
        finishGpuStroke() {
          if (disposed || !gpu) return;
          const started = brushPerf.enabled ? performance.now() : 0;
          gpu.readPixels(engine.pixels);
          engine.clearDirty();
          // Keep the 2D canvas in step: the PNG export and the save path read it.
          const imageData = new ImageData(
            new Uint8ClampedArray(engine.pixels),
            width,
            height,
          );
          ctx.putImageData(imageData, 0, 0);
          if (started) brushPerf.add('gpuReadback', performance.now() - started);
        },
        finishStroke() {
          if (disposed) return;
          pending = null;
          if (!mipmapsStale && !PAINT_FULL_UPLOAD) return;
          texture.mipmapsAutoUpdate = true;
          texture.needsUpdate = true;
          mipmapsStale = false;
        },
        async exportPng() {
          if (disposed) throw new Error('Paint surface is disposed');
          surface.flush();
          return toPng(canvas);
        },
        markChanged() {
          changed = true;
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          gpu?.dispose();
          gpu = null;
          standard.map = map;
          standard.needsUpdate = true;
          texture.dispose();
          patch?.dispose();
          patch = null;
        },
      };

      list.push(surface);
      byIndex.set(materialIndex, surface);
      byMaterial.set(standard, surface);
      pixels += width * height;
    }
  });

  if (list.length === 0) return null;

  return {
    list: list.sort((a, b) => a.materialIndex - b.materialIndex),
    byIndex,
    indexOf(material) {
      const materials = Array.isArray(material) ? material : material ? [material] : [];
      for (const candidate of materials) {
        const surface = byMaterial.get(candidate);
        if (surface) return surface.materialIndex;
      }
      return null;
    },
    changed: () => list.filter((surface) => surface.changed),
    get pixels() {
      return pixels;
    },
    get budgetHit() {
      return budgetHit;
    },
    dispose() {
      for (const surface of [...list]) surface.dispose();
      list.length = 0;
      byIndex.clear();
      byMaterial.clear();
    },
  };
}

/** Seeds a canvas with the material's own baseColorFactor (default white). */
function fillFromFactor(
  ctx: CanvasRenderingContext2D,
  material: THREE.MeshStandardMaterial,
  width: number,
  height: number,
): void {
  const color = material.color ?? new THREE.Color(1, 1, 1);
  // glTF is linear; the canvas is sRGB, and three stores the factor in linear
  // space, so convert back before painting the seed colour.
  const srgb = color.clone().convertLinearToSRGB();
  ctx.fillStyle = `#${srgb.getHexString()}`;
  ctx.fillRect(0, 0, width, height);
}

/**
 * Canvas → PNG blob (synchronous encode, TD-54: `toBlob` costs a fixed ~1 s in
 * the headless stand, `toDataURL` ~9 ms).
 */
function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  let dataUrl: string;
  try {
    dataUrl = canvas.toDataURL('image/png');
  } catch (error) {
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

/**
 * Maps a glTF UV (u, v) to a texel of a material canvas, honouring
 * `KHR_texture_transform` and tiling (UV outside [0,1] repeats, exactly like
 * the GPU with the sampler's wrap mode).
 *
 * The math mirrors the frontend surface: glTF textures are sampled with
 * `flipY = false`, so v grows downwards in the image and `row = v * height`
 * (TD-56).
 */
export function uvToTexel(
  u: number,
  v: number,
  width: number,
  height: number,
  transform: UvTransform | null,
): { x: number; y: number } | null {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;

  let tu = u;
  let tv = v;
  if (transform) {
    // KHR_texture_transform: uv' = offset + rotation(scale * uv)
    const su = u * transform.scale[0];
    const sv = v * transform.scale[1];
    const cos = Math.cos(transform.rotation);
    const sin = Math.sin(transform.rotation);
    tu = cos * su + sin * sv + transform.offset[0];
    tv = -sin * su + cos * sv + transform.offset[1];
  }

  // Repeat (tiling) — the same thing the sampler does with REPEAT.
  const uu = tu - Math.floor(tu);
  const vv = tv - Math.floor(tv);
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor(uu * width))),
    y: Math.min(height - 1, Math.max(0, Math.floor(vv * height))),
  };
}
