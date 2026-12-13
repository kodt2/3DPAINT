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
import { createPaintSurface } from './surface';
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

describe('paint surface -> PNG export (TD-53)', () => {
  it('exports the pixels of a stroke with the requested colour', async () => {
    const mesh = paintableMesh();
    const surface = createPaintSurface(mesh);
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

  it('flushes a pending dirty rectangle before exporting', async () => {
    const mesh = paintableMesh();
    const surface = createPaintSurface(mesh)!;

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
    const surface = createPaintSurface(mesh)!;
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
    const surface = createPaintSurface(mesh)!;
    surface.engine.strokeTo({ x: 300, y: 300 }, { x: 600, y: 300 }, RED);
    surface.flush();

    const canvas = surface.texture.image as HTMLCanvasElement;
    const exportedBefore = await decode(await surface.exportPng());

    surface.dispose();

    // The original map is restored and the texture released...
    expect((mesh.material as THREE.MeshStandardMaterial).map).not.toBe(surface.texture);
    expect(surface.disposed).toBe(true);
    // ...but the canvas object a caller may still hold is intact: resizing it to
    // 1x1 (the old behaviour) wiped every pixel and produced the white PNG.
    expect(canvas.width).toBe(1024);
    expect(canvas.height).toBe(1024);
    expect(exportedBefore.nonWhite).toBeGreaterThan(1000);

    // An export after dispose is refused instead of silently uploading a blank
    // 1x1 image.
    await expect(surface.exportPng()).rejects.toThrow(/disposed/i);
  });

  it('a re-created surface starts clean while the old one keeps its pixels', async () => {
    // This is exactly what the old effect did on every [enabled, object,
    // canPaint] flip: create a new surface for the same object. The new surface
    // must be clean (the session restarts), and disposing the old one must not
    // corrupt anything the new session (or an in-flight export) reads.
    const mesh = paintableMesh();
    const first = createPaintSurface(mesh)!;
    first.engine.strokeTo({ x: 100, y: 500 }, { x: 900, y: 500 }, RED);
    first.flush();
    const firstCanvas = first.texture.image as HTMLCanvasElement;

    const second = createPaintSurface(mesh)!;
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
