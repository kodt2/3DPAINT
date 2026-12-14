/**
 * TD-53 regression suite: "engine -> surface -> PNG blob".
 *
 * The defect that blocked paint slice 1 was that the saved PNG did not contain
 * the stroke. The bug was never in the brush maths (engine.test.ts covers it) —
 * it was in the binding between the engine buffer, the working canvas the
 * CanvasTexture wraps, and the export. These tests pin that binding down with a
 * real (fake-backed) canvas and a real PNG encoder, so a blank export cannot
 * come back unnoticed:
 *
 * - a stroke reaches the exported PNG (dimensions and pixels);
 * - a pending dirty rectangle is flushed by the export itself;
 * - re-creating the surface (the old `useEffect` behaviour) does not blank the
 *   canvas the previous surface still owns, and `dispose()` does not resize it
 *   to 1x1 (that resize is what cleared every pixel);
 * - the exported PNG is the canvas the material actually samples.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import sharp from 'sharp';
import { createPaintSurfaces, uvToTexel } from './surface';
import { uvToPixel } from './engine';
import { installFakeCanvas } from '../../test/fake-canvas';

interface Decoded {
  width: number;
  height: number;
  /** Pixels that are exactly the requested RGB. */
  countColour(r: number, g: number, b: number): number;
  /** Pixels that are not (near-)white. */
  nonWhite: number;
}

async function decode(blob: Blob): Promise<Decoded> {
  const buffer = Buffer.from(await blob.arrayBuffer());
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let nonWhite = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250) nonWhite += 1;
  }

  return {
    width: info.width,
    height: info.height,
    nonWhite,
    countColour(r: number, g: number, b: number) {
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === r && data[i + 1] === g && data[i + 2] === b) count += 1;
      }
      return count;
    },
  };
}

/** A cube whose material has a (white, 2x2) baseColor texture — paintable. */
function paintableMesh(): THREE.Mesh {
  const source = { width: 2, height: 2, rgba: [255, 255, 255, 255] as [number, number, number, number] };
  const material = new THREE.MeshStandardMaterial({
    map: new THREE.Texture(source as unknown as HTMLImageElement),
  });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
  mesh.updateMatrixWorld(true);
  return mesh;
}

const RED = { color: '#ff0000', radius: 40, hardness: 1, opacity: 1 };

beforeAll(() => {
  installFakeCanvas();
});

/**
 * Single-material session helper: the majority of the TD-53 cases only need
 * "the one surface of this mesh". Step 6.5c-3 made the session per material, so
 * the index comes from the associations map in the viewer; here it is 0.
 */
function oneMaterial(mesh: THREE.Mesh) {
  const surfaces = createPaintSurfaces(mesh, {
    materialIndex: () => 0,
    defaultSize: 1024,
  });
  return surfaces?.list[0] ?? null;
}

describe('paint surface -> PNG export (TD-53)', () => {
  it('exports the pixels of a stroke with the requested colour', async () => {
    const mesh = paintableMesh();
    const surface = oneMaterial(mesh);
    expect(surface).not.toBeNull();

    surface!.engine.beginStroke();
    surface!.engine.strokeTo({ x: 200, y: 300 }, { x: 700, y: 300 }, RED);
    surface!.engine.endStroke();
    surface!.flush();

    const png = await decode(await surface!.exportPng());
    expect(png.width).toBe(1024);
    expect(png.height).toBe(1024);
    // The stroke is a wide band: hundreds of exactly-red texels, and the canvas
    // is no longer the white seed it started from.
    expect(png.countColour(255, 0, 0)).toBeGreaterThan(1000);
    expect(png.nonWhite).toBeGreaterThan(1000);
  });

  it('keeps the texture orientation: v = 0 is the top row (TD-56)', async () => {
    // Asymmetric seeded texture: four horizontal bands, top -> bottom.
    const bands: [number, number, number][] = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 0],
    ];
    const pixels = new Uint8ClampedArray(4 * 4 * 4);
    for (let row = 0; row < 4; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        const i = (row * 4 + col) * 4;
        pixels[i] = bands[row][0];
        pixels[i + 1] = bands[row][1];
        pixels[i + 2] = bands[row][2];
        pixels[i + 3] = 255;
      }
    }

    // A 4x4 image is below the 512 px threshold, so the working canvas is the
    // 1024 default: the bands are upscaled, but their ORDER must not change.
    const source = { width: 4, height: 4, rgba: [0, 0, 0, 255] as [number, number, number, number], pixels };
    const material = new THREE.MeshStandardMaterial({
      map: new THREE.Texture(source as unknown as HTMLImageElement),
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);

    const layer = oneMaterial(mesh);
    expect(layer).not.toBeNull();

    // The seeded canvas keeps band order: the top quarter is the first band.
    const canvas = layer!.texture.image as HTMLCanvasElement;
    const top = canvas.getContext('2d')!.getImageData(8, 8, 1, 1).data;
    const bottom = canvas.getContext('2d')!.getImageData(8, 1015, 1, 1).data;
    expect([top[0], top[1], top[2]]).toEqual([255, 0, 0]);
    expect([bottom[0], bottom[1], bottom[2]]).toEqual([255, 255, 0]);

    // A stroke at v = 0.75 lands in the bottom quarter, not the top one.
    const texel = uvToPixel({ u: 0.5, v: 0.75 }, layer!.width, layer!.height);
    layer!.engine.strokeTo(texel, texel, { color: '#ffffff', radius: 20, hardness: 1, opacity: 1 });
    layer!.flush();

    const painted = canvas.getContext('2d')!.getImageData(texel.x, texel.y, 1, 1).data;
    expect([painted[0], painted[1], painted[2]]).toEqual([255, 255, 255]);
    // Still the same canvas the material samples.
    expect((mesh.material as THREE.MeshStandardMaterial).map).toBe(layer!.texture);
  });

  it('flushes a pending dirty rectangle before exporting', async () => {
    const mesh = paintableMesh();
    const surface = oneMaterial(mesh)!;

    surface.engine.beginStroke();
    surface.engine.strokeTo({ x: 100, y: 100 }, { x: 400, y: 400 }, RED);
    surface.engine.endStroke();
    // Deliberately NOT flushed: "Сохранить" right after the last pointer event
    // must still export that last stroke.
    expect(surface.engine.dirtyRect).not.toBeNull();

    const png = await decode(await surface.exportPng());
    expect(png.countColour(255, 0, 0)).toBeGreaterThan(1000);
  });

  it('exports the same canvas the material samples', async () => {
    const mesh = paintableMesh();
    const surface = oneMaterial(mesh)!;
    const material = (mesh.material as THREE.MeshStandardMaterial);

    expect(material.map).toBe(surface.texture);
    expect(surface.texture.image).toBe(
      (surface.texture.image as unknown as HTMLCanvasElement),
    );

    surface.engine.strokeTo({ x: 512, y: 512 }, { x: 700, y: 512 }, RED);
    surface.flush();

    const canvas = surface.texture.image as HTMLCanvasElement;
    const png = await decode(await surface.exportPng());
    expect(png.countColour(255, 0, 0)).toBeGreaterThan(0);
    // The material's texture is still the painted canvas, not a stale copy.
    expect(material.map?.image).toBe(canvas);
  });

  it('dispose() keeps the canvas readable and does not resize it to 1x1', async () => {
    const mesh = paintableMesh();
    const surface = oneMaterial(mesh)!;
    surface.engine.strokeTo({ x: 300, y: 300 }, { x: 600, y: 300 }, RED);
    surface.flush();

    const canvas = surface.texture.image as HTMLCanvasElement;
    const exportedBefore = await decode(await surface.exportPng());

    surface.dispose();

    // The original map is restored and the texture released...
    expect((mesh.material as THREE.MeshStandardMaterial).map).not.toBe(surface.texture);
    // dispose() restores the map and releases the texture; the surface object
    // itself stays usable for reading the canvas a caller still holds.
    expect((mesh.material as THREE.MeshStandardMaterial).map).not.toBe(surface.texture);
    // ...but the canvas object a caller may still hold is intact: resizing it to
    // 1x1 (the old behaviour) wiped every pixel and produced the white PNG.
    expect(canvas.width).toBe(1024);
    expect(canvas.height).toBe(1024);
    expect(exportedBefore.nonWhite).toBeGreaterThan(1000);

    // An export after dispose is refused instead of silently uploading a blank
    // 1x1 image.
    await expect(surface.exportPng()).rejects.toThrow(/disposed/i);
  });

  it('keeps one canvas per material and maps UV through texCoord/transform', () => {
    // Two materials with different textures (the Mario shape) must not share a
    // canvas any more — that was the "flesh/black except the eyes" bug.
    const first = new THREE.MeshStandardMaterial({ name: 'Body', map: new THREE.Texture({ width: 2, height: 2 }) });
    const second = new THREE.MeshStandardMaterial({ name: 'Eye', map: new THREE.Texture({ width: 2, height: 2 }) });
    const group = new THREE.Group();
    const a = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), first);
    const b = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), second);
    group.add(a, b);

    const indices = new Map<THREE.Material, number>([
      [first, 0],
      [second, 1],
    ]);
    const surfaces = createPaintSurfaces(group, {
      materialIndex: (material) => indices.get(material) ?? null,
      gltfJson: {
        materials: [
          { pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 0 } } },
          {
            pbrMetallicRoughness: {
              baseColorTexture: {
                index: 1,
                texCoord: 1,
                extensions: {
                  KHR_texture_transform: { offset: [0.25, 0.5], scale: [2, 2], rotation: 0 },
                },
              },
            },
          },
        ],
      },
    })!;

    expect(surfaces.list.map((s) => s.materialIndex)).toEqual([0, 1]);
    expect(surfaces.list[0].name).toBe('Body');
    expect(surfaces.list[1].texCoord).toBe(1);
    expect(surfaces.list[1].uvTransform?.offset).toEqual([0.25, 0.5]);
    expect(surfaces.list[0].texture).not.toBe(surfaces.list[1].texture);

    // A material shared by two meshes is ONE canvas (the GPU does the same).
    const shared = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), first);
    group.add(shared);
    const deduped = createPaintSurfaces(group, { materialIndex: (m) => indices.get(m) ?? null })!;
    expect(deduped.list).toHaveLength(2);

    // UV → texel: no transform, v grows downwards (flipY = false, TD-56).
    expect(uvToTexel(0.25, 0.25, 1024, 1024, null)).toEqual({ x: 256, y: 256 });
    // Tiling: uv 3.25 behaves like 0.25 (the sampler repeats).
    expect(uvToTexel(3.25, 0.25, 1024, 1024, null)).toEqual({ x: 256, y: 256 });
    // KHR_texture_transform: offset 0.25 + scale 2 → uv 0.125 lands at 0.5.
    const transform = { offset: [0.25, 0.5] as [number, number], rotation: 0, scale: [2, 2] as [number, number] };
    expect(uvToTexel(0.125, 0, 1024, 1024, transform)).toEqual({ x: 512, y: 512 });
  });

  it('stops allocating canvases when the session memory budget is spent', () => {
    const materials = [0, 1, 2, 3].map(
      (index) => new THREE.MeshStandardMaterial({ name: `m${index}`, map: new THREE.Texture({ width: 2, height: 2 }) }),
    );
    const group = new THREE.Group();
    for (const material of materials) {
      group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material));
    }
    const indices = new Map<THREE.Material, number>(materials.map((material, index) => [material, index]));

    const surfaces = createPaintSurfaces(group, {
      materialIndex: (material) => indices.get(material) ?? null,
      defaultSize: 1024,
      // Room for ~1.5 canvases of 1024²: the first is full size, the second is
      // shrunk and the rest are skipped (never 4×1024²).
      memoryBudgetPx: 1024 * 1024 + 512 * 512,
    })!;

    expect(surfaces.budgetHit).toBe(true);
    expect(surfaces.pixels).toBeLessThanOrEqual(1024 * 1024 + 512 * 512);
    expect(surfaces.list.length).toBeLessThan(4);
  });

  it('a re-created surface starts clean while the old one keeps its pixels', async () => {
    // This is exactly what the old effect did on every [enabled, object,
    // canPaint] flip: create a new surface for the same object. The new surface
    // must be clean (the session restarts), and disposing the old one must not
    // corrupt anything the new session (or an in-flight export) reads.
    const mesh = paintableMesh();
    const first = oneMaterial(mesh)!;
    first.engine.strokeTo({ x: 100, y: 500 }, { x: 900, y: 500 }, RED);
    first.flush();
    const firstCanvas = first.texture.image as HTMLCanvasElement;

    const second = oneMaterial(mesh)!;
    expect(second).not.toBe(first);
    expect(second.texture.image).not.toBe(firstCanvas);
    first.dispose();

    // The old canvas still holds the stroke it exported.
    const oldPng = await decode(
      await new Promise<Blob>((resolve, reject) => {
        firstCanvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no blob'))), 'image/png');
      }),
    );
    expect(oldPng.countColour(255, 0, 0)).toBeGreaterThan(1000);

    // The new surface seeds from the original texture: nothing to export yet.
    const fresh = await decode(await second.exportPng());
    expect(fresh.nonWhite).toBe(0);
  });
});
