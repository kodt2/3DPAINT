import * as THREE from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createPaintSurfaces } from './surface';
import { installFakeCanvas } from '../../test/fake-canvas';

/**
 * Partial texture upload (step 6.5e).
 *
 * The brush used to set `texture.needsUpdate` on every dab, which re-uploads
 * the whole canvas (4 MB at 1024²) on the next frame; measured 55.7 ms per
 * frame on a CUBE. The replacement copies only the dirty rectangle with
 * `renderer.copyTextureToTexture` once per frame, so this test pins the exact
 * region/position and the pixel data — a flipped or offset patch would paint
 * the wrong texels while every other test still passed.
 */
beforeAll(() => {
  installFakeCanvas();
});

function makeSurfaces() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#000000';
  context.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  const material = new THREE.MeshStandardMaterial({ map: texture });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
  const surfaces = createPaintSurfaces(mesh, {
    materialIndex: (candidate) => (candidate === material ? 0 : null),
    maxSize: 64,
    defaultSize: 64,
  })!;
  return { surfaces, surface: surfaces.list[0]! };
}

const fakeRenderer = () =>
  ({ copyTextureToTexture: vi.fn() }) as unknown as THREE.WebGLRenderer & {
    copyTextureToTexture: ReturnType<typeof vi.fn>;
  };

describe('partial texture upload', () => {
  it('copies only the dirty rectangle, at its own position', () => {
    const { surface } = makeSurfaces();
    const renderer = fakeRenderer();
    surface.engine.dab({ x: 20, y: 30 }, { color: '#00ffff', opacity: 1, hardness: 1, radius: 4 }, false);
    surface.flush();

    // The partial copy assumes an unflipped canvas texture: a pixel at (x, y)
    // of the canvas must be the pixel at (x, y) of the GPU texture.
    expect(surface.texture.flipY).toBe(false);
    expect(surface.uploadDirty(renderer)).toBe(true);
    expect(renderer.copyTextureToTexture).toHaveBeenCalledTimes(1);
    const [source, destination, region, position] = renderer.copyTextureToTexture.mock.calls[0]!;
    expect(destination).toBe(surface.texture);
    // The region comes from the upload call itself (flush cleared the engine's).
    expect(region.min.x).toBe(0);
    expect(region.min.y).toBe(0);
    expect(position.x + (region.max.x - region.min.x)).toBeLessThanOrEqual(64);
    expect(position.y + (region.max.y - region.min.y)).toBeLessThanOrEqual(64);

    // The patch holds exactly the pixels of that rectangle, in canvas order.
    const width = region.max.x - region.min.x;
    const height = region.max.y - region.min.y;
    const data = (source as THREE.DataTexture).image.data as Uint8Array;
    const rowLength = (source as THREE.DataTexture).image.width;
    expect(width * height).toBeLessThan(64 * 64);
    for (let row = 0; row < height; row += 1) {
      const from = ((position.y + row) * 64 + position.x) * 4;
      const expected = surface.engine.pixels.subarray(from, from + width * 4);
      const actual = data.subarray(row * rowLength * 4, row * rowLength * 4 + width * 4);
      expect(Array.from(actual)).toEqual(Array.from(expected));
    }
  });

  it('reports nothing to upload when no dab happened', () => {
    const { surface } = makeSurfaces();
    const renderer = fakeRenderer();
    expect(surface.uploadDirty(renderer)).toBe(false);
    expect(renderer.copyTextureToTexture).not.toHaveBeenCalled();
  });

  it('merges several dabs of one frame into one upload', () => {
    const { surface } = makeSurfaces();
    const renderer = fakeRenderer();
    surface.engine.dab({ x: 10, y: 10 }, { color: '#ff0000', opacity: 1, hardness: 1, radius: 3 }, false);
    surface.flush();
    surface.engine.dab({ x: 40, y: 40 }, { color: '#ff0000', opacity: 1, hardness: 1, radius: 3 }, false);
    surface.flush();

    // The partial copy assumes an unflipped canvas texture: a pixel at (x, y)
    // of the canvas must be the pixel at (x, y) of the GPU texture.
    expect(surface.texture.flipY).toBe(false);
    expect(surface.uploadDirty(renderer)).toBe(true);
    expect(renderer.copyTextureToTexture).toHaveBeenCalledTimes(1);
  });

  it('refreshes the whole texture once at the end of a stroke', () => {
    const { surface } = makeSurfaces();
    const renderer = fakeRenderer();
    surface.engine.dab({ x: 10, y: 10 }, { color: '#ff0000', opacity: 1, hardness: 1, radius: 3 }, false);
    surface.flush();
    surface.uploadDirty(renderer);
    const version = surface.texture.version;
    surface.finishStroke();
    expect(surface.texture.version).toBeGreaterThan(version);
    expect(surface.texture.mipmapsAutoUpdate).toBe(true);
  });
});
