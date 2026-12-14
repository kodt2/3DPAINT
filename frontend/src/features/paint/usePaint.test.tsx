/**
 * TD-53 regression suite: the paint SESSION (hook) around the surface.
 *
 * The old implementation created the surface inside a
 * `useEffect(..., [enabled, object, canPaint])`. Every dependency flip
 * re-created it and the previous `dispose()` cleared the shared canvas, so the
 * export could hand a blank image to the API. These tests drive the hook the
 * way the viewer does — start, draw, flip `canPaint`, swap the GLB — and assert
 * that the bytes handed to `saveTextures` still contain the stroke.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import * as THREE from 'three';
import sharp from 'sharp';

const saveTextures = vi.fn(async (..._args: unknown[]) => 1);
const listTextureVersions = vi.fn(async (..._args: unknown[]) => [] as { version: number }[]);

vi.mock('./paint-api', () => ({
  saveTextures: (...args: unknown[]) => saveTextures(...args),
  listTextureVersions: (...args: unknown[]) => listTextureVersions(...args),
  TextureApiError: class TextureApiError extends Error {
    failureCode?: string;
    status = 400;
    currentVersion?: number;
  },
}));

import { usePaintSession, type PaintSessionOptions } from './usePaint';
import { installFakeCanvas } from '../../test/fake-canvas';

function paintableMesh(): THREE.Mesh {
  const source = { width: 2, height: 2, rgba: [255, 255, 255, 255] as [number, number, number, number] };
  const material = new THREE.MeshStandardMaterial({
    map: new THREE.Texture(source as unknown as HTMLImageElement),
  });
  return new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
}

const RED = { color: '#ff0000', radius: 40, hardness: 1, opacity: 1 };

async function redPixels(blob: Blob): Promise<number> {
  const buffer = Buffer.from(await blob.arrayBuffer());
  const { data } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0) count += 1;
  }
  return count;
}

beforeAll(() => {
  installFakeCanvas();
});

beforeEach(() => {
  saveTextures.mockClear();
  saveTextures.mockResolvedValue(1);
  listTextureVersions.mockClear();
  listTextureVersions.mockResolvedValue([]);
});

describe('paint session export (TD-53)', () => {
  it('saves the stroke after canPaint flipped false -> true (surface is kept)', async () => {
    const object = paintableMesh();
    const onSaved = vi.fn();
    const props: PaintSessionOptions = { modelId: 'model-1', object, canPaint: true, onSaved };
    const { result, rerender } = renderHook((p: PaintSessionOptions) => usePaintSession(p), {
      initialProps: props,
    });

    act(() => result.current.start());
    // The version probe is a request: let it settle before saving (the button
    // stays disabled while it is in flight — that is the next test).
    await act(async () => {
      await Promise.resolve();
    });
    const surface = result.current.surfaces.current?.byIndex.get(0);
    expect(surface).not.toBeNull();

    act(() => result.current.setBrush({ ...RED }));
    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 150, y: 300 }, { x: 800, y: 300 });
      result.current.endStroke();
    });

    // The model goes Processing/server-round-trip after a save; the viewer
    // recomputes canPaint several times. None of that may touch the surface.
    rerender({ ...props, canPaint: false });
    rerender({ ...props, canPaint: true });
    expect(result.current.surfaces.current?.byIndex.get(0)).toBe(surface);

    await act(async () => {
      await result.current.save();
    });

    expect(saveTextures).toHaveBeenCalledTimes(1);
    const [request] = saveTextures.mock.calls[0] as [
      { items: { blob: Blob; width: number; height: number; materialIndex: number }[] },
    ];
    expect(request.items[0].materialIndex).toBe(0);
    expect(request.items[0].width).toBe(1024);
    expect(request.items[0].height).toBe(1024);
    expect(await redPixels(request.items[0].blob)).toBeGreaterThan(1000);
    expect(onSaved).toHaveBeenCalledWith(1);
    expect(result.current.dirty).toBe(false);
  });

  it('moves the session onto a reloaded GLB and saves its strokes', async () => {
    const onSaved = vi.fn();
    const props: PaintSessionOptions = {
      modelId: 'model-2',
      object: paintableMesh(),
      canPaint: true,
      onSaved,
    };
    const { result, rerender } = renderHook((p: PaintSessionOptions) => usePaintSession(p), {
      initialProps: props,
    });

    act(() => result.current.start());
    await act(async () => {
      await Promise.resolve();
    });
    act(() => result.current.setBrush({ ...RED }));
    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 100, y: 100 }, { x: 400, y: 100 });
      result.current.endStroke();
    });

    // A reload after a save replaces the scene graph: the session continues on
    // the new object with a fresh (clean) base version.
    rerender({ ...props, object: paintableMesh() });
    const moved = result.current.surfaces.current?.byIndex.get(0);
    expect(moved).not.toBeNull();
    expect(result.current.dirty).toBe(false);

    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 200, y: 600 }, { x: 900, y: 600 });
      result.current.endStroke();
    });

    await act(async () => {
      await result.current.save();
    });

    const [request] = saveTextures.mock.calls[0] as [{ items: { blob: Blob }[] }];
    expect(await redPixels(request.items[0].blob)).toBeGreaterThan(1000);
  });

  it('chains the baseVersion so a session can save repeatedly', async () => {
    // ADR 0010 §10: the server refuses a stale baseVersion. A session that
    // saved once must name the version it just produced, otherwise the second
    // "Сохранить" in the same session is a 409.
    const props: PaintSessionOptions = {
      modelId: 'model-chain',
      object: paintableMesh(),
      canPaint: true,
      onSaved: vi.fn(),
    };
    const { result } = renderHook((p: PaintSessionOptions) => usePaintSession(p), {
      initialProps: props,
    });

    listTextureVersions.mockResolvedValue([{ version: 3 }]);
    act(() => result.current.start());
    await act(async () => {
      // Let the base-version probe settle.
      await Promise.resolve();
    });

    saveTextures.mockResolvedValueOnce(4);
    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 100, y: 100 }, { x: 200, y: 100 });
      result.current.endStroke();
    });
    await act(async () => {
      await result.current.save();
    });

    saveTextures.mockResolvedValueOnce(5);
    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 300, y: 300 }, { x: 400, y: 300 });
      result.current.endStroke();
    });
    await act(async () => {
      await result.current.save();
    });

    expect(saveTextures.mock.calls.map((call) => (call[0] as { baseVersion?: number }).baseVersion)).toEqual([3, 4]);
  });

  it('blocks saving until the current version is known (no 409 race)', async () => {
    // The probe is still in flight: «Сохранить» must be refused instead of
    // sending baseVersion 0 at a model that already has version 3 (the server
    // would answer 409 texture_version_conflict).
    let resolveProbe: (value: { version: number }[]) => void = () => undefined;
    listTextureVersions.mockImplementation(
      () => new Promise<{ version: number }[]>((resolve) => {
        resolveProbe = resolve;
      }),
    );

    const props: PaintSessionOptions = {
      modelId: 'model-probe',
      object: paintableMesh(),
      canPaint: true,
      onSaved: vi.fn(),
    };
    const { result } = renderHook((p: PaintSessionOptions) => usePaintSession(p), {
      initialProps: props,
    });

    act(() => result.current.start());
    expect(result.current.versionPending).toBe(true);
    expect(result.current.saveButtonState).toBe('version-pending');

    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 100, y: 100 }, { x: 300, y: 100 });
      result.current.endStroke();
    });
    await act(async () => {
      await result.current.save();
    });
    expect(saveTextures).not.toHaveBeenCalled();

    // The probe answers: the button is usable and names version 3.
    await act(async () => {
      resolveProbe([{ version: 3 }]);
      await Promise.resolve();
    });
    expect(result.current.versionPending).toBe(false);
    expect(result.current.saveButtonState).toBe('ready');

    await act(async () => {
      await result.current.save();
    });
    expect(saveTextures).toHaveBeenCalledTimes(1);
    expect((saveTextures.mock.calls[0][0] as { baseVersion?: number }).baseVersion).toBe(3);
  });

  it('does not upload anything after the mode was closed', async () => {
    const props: PaintSessionOptions = {
      modelId: 'model-3',
      object: paintableMesh(),
      canPaint: true,
      onSaved: vi.fn(),
    };
    const { result } = renderHook((p: PaintSessionOptions) => usePaintSession(p), {
      initialProps: props,
    });

    act(() => result.current.start());
    act(() => {
      result.current.beginStroke(0);
      result.current.strokeTo({ x: 10, y: 10 }, { x: 100, y: 100 });
      result.current.endStroke();
    });
    act(() => result.current.stop());

    // No session at all (stopped / never started): nothing can be painted.
    expect(result.current.surfaces.current ?? null).toBeNull();
    await act(async () => {
      await result.current.save();
    });
    expect(saveTextures).not.toHaveBeenCalled();
  });

  it('refuses to paint when the model cannot be painted', () => {
    const props: PaintSessionOptions = {
      modelId: 'model-4',
      object: paintableMesh(),
      canPaint: false,
      onSaved: vi.fn(),
    };
    const { result } = renderHook((p: PaintSessionOptions) => usePaintSession(p), {
      initialProps: props,
    });

    act(() => result.current.start());
    expect(result.current.enabled).toBe(false);
    // No session at all (stopped / never started): nothing can be painted.
    expect(result.current.surfaces.current ?? null).toBeNull();
  });
});
