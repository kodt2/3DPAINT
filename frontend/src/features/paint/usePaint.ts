/*
 * The paint session is an imperative external system, like the three.js scene in
 * ModelScene: the canvas buffer, the pointer stream and the upload are stateful
 * objects, and React only mirrors what the panel shows. The React-compiler lint
 * rules (refs/immutability/set-state-in-effect) assume a pure render function,
 * so they are disabled here on purpose — the same exception ModelScene takes.
 */
/* eslint-disable react-hooks/refs */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as THREE from 'three';
import type { Mesh, Object3D } from 'three';
import type { ThreeEvent } from '@react-three/fiber';
import { DEFAULT_BRUSH, type BrushSettings } from './engine';
import { TextureApiError, listTextureVersions, saveTextures } from './paint-api';
import { attachPaintBvh, type PaintBvhHandle } from './bvh';
import { createPaintSurfaces, uvToTexel, type MaterialSurface, type PaintSurfaces } from './surface';
import { brushPerf } from './perf';
import { mark, paintTimingSink } from './timing';

/**
 * Paint mode of the viewer (step 6.5a, ADR 0010 §8/§10).
 *
 * Two layers:
 * - this hook owns the session state (brush, eraser, unsaved flag, save flow);
 * - <PaintSurface> below is the r3f component that turns pointer events on the
 *   model into UV points for the engine.
 *
 * Interaction model (ADR 0010 §8): painting uses the LEFT button, camera
 * rotation is drag with the right/middle button or Alt+left, and on touch
 * devices the panel has an explicit «Рисовать / Вращать» switch — the viewer
 * never guesses what a finger drag means.
 */

/** The shape <PaintPanel> consumes (kept explicit so the panel is testable). */
export type PaintSession = ReturnType<typeof usePaintSession>;

export interface PaintSessionOptions {
  modelId: string;
  object: Object3D | null;
  canPaint: boolean;
  /**
   * THREE.Material → glTF `materials[i]` index (step 6.5c-3). Comes from the
   * loader associations (`parser.associations`, see glb-loader.ts); null when
   * the association is missing, in which case the material is not paintable.
   */
  materialIndex?: (material: THREE.Material) => number | null;
  /** The glTF JSON of the loaded file (texCoord / KHR_texture_transform). */
  gltfJson?: Record<string, unknown>;
  /** Called after a save is confirmed (the viewer reloads the GLB/status). */
  onSaved: (version: number) => void;
}

export type PaintStatus = 'idle' | 'saving' | 'saved' | 'error';

export function usePaintSession({
  modelId,
  object,
  canPaint,
  materialIndex,
  gltfJson,
  onSaved,
}: PaintSessionOptions) {
  const [enabled, setEnabled] = useState(false);
  // 6.5c-2 (TD-60): one finger / one left button cannot both draw and rotate.
  // «Кисть» paints, «Камера» gives the pointer back to OrbitControls — the
  // explicit toggle touch devices need (desktop keeps Alt/right-drag too).
  const [mode, setMode] = useState<'draw' | 'orbit'>('draw');
  const [brush, setBrush] = useState<BrushSettings>(DEFAULT_BRUSH);
  const [erase, setErase] = useState(false);
  const [status, setStatus] = useState<PaintStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [dirty, setDirty] = useState(false);
  // True until the current texture version is known: the server refuses a
  // stale `baseVersion` (409), so «Сохранить» waits for the probe instead of
  // racing it (a session started a moment ago can still be mid-probe).
  const [versionPending, setVersionPending] = useState(false);
  const surfacesRef = useRef<PaintSurfaces | null>(null);
  const bvhRef = useRef<PaintBvhHandle | null>(null);
  /** Material currently under the pointer (the push of the undo stack). */
  const activeRef = useRef<MaterialSurface | null>(null);
  /** Session-wide history: material indices in stroke order (step 6.5c-3). */
  const undoOrder = useRef<MaterialSurface[]>([]);
  const redoOrder = useRef<MaterialSurface[]>([]);
  // Per-material "changed" counter, so the panel and the Save button follow a
  // multi-material session without re-reading every canvas.
  const [changedCount, setChangedCount] = useState(0);
  const [budgetHit, setBudgetHit] = useState(false);
  // Version the session started from (ADR 0010 §10): the server refuses a
  // stale baseVersion, so saving twice from one session needs the version the
  // previous save produced. 0 means "the model had no paint yet".
  const baseVersionRef = useRef(0);
  // The object the current surface belongs to: a reload of the GLB (after a
  // save) replaces the scene graph, and the session has to move onto it.
  const surfaceObjectRef = useRef<object | null>(null);

  /**
   * Reads the current texture version so the first save of the session names
   * the right baseVersion. Best-effort: a failure leaves 0, and the server
   * answers 409 with the current version, which the panel already explains.
   */
  const refreshBaseVersion = useCallback(async () => {
    setVersionPending(true);
    try {
      const versions = await listTextureVersions(modelId);
      const current = versions.reduce((max, v) => Math.max(max, v.version ?? 0), 0);
      baseVersionRef.current = Math.max(baseVersionRef.current, current);
    } catch {
      // Offline/unauthorised: the save path reports the real error. The button
      // is re-enabled so the user is not locked out by a failed probe.
    } finally {
      setVersionPending(false);
    }
  }, [modelId]);

  /**
   * Creates the surface for `target` and resets the session state.
   *
   * TD-53: the surface is created ONCE per paint session — from `start()` and
   * from the "the GLB was reloaded" branch below. It is deliberately not a
   * `useEffect` body with `[enabled, object, canPaint]` dependencies: that
   * re-created the surface on every dependency flip and the previous
   * `dispose()` cleared the shared canvas.
   */
  const attachSurface = useCallback(
    (target: Object3D) => {
      bvhRef.current?.dispose();
      bvhRef.current = null;
      surfacesRef.current?.dispose();
      // Without a resolver (unit tests, or a caller that has no associations)
      // materials are numbered in traversal order — the order the loader
      // creates them in, which matches the glTF array for a freshly parsed
      // file. The viewer always passes the association lookup.
      let nextIndex = 0;
      const surfaces = createPaintSurfaces(target, {
        materialIndex: materialIndex ?? (() => nextIndex++),
        gltfJson,
      });
      if (surfaces) {
        try {
          bvhRef.current = attachPaintBvh(target);
          brushPerf.count('bvhSkinned', bvhRef.current.skinnedAccelerated);
          brushPerf.count('bvhSkinnedSkipped', bvhRef.current.skinnedSkipped);
          brushPerf.count('bvhBuildMs', Math.round(bvhRef.current.buildMs));
          brushPerf.count('bvhFreezeMs', Math.round(bvhRef.current.freezeMs));
        } catch {
          // BVH is an acceleration only: painting still works without it.
          bvhRef.current = null;
        }
      }
      surfacesRef.current = surfaces;
      surfaceObjectRef.current = target;
      activeRef.current = null;
      undoOrder.current = [];
      redoOrder.current = [];
      setChangedCount(0);
      setBudgetHit(surfaces?.budgetHit ?? false);
      setRevision((value) => value + 1);
      setCanUndo(false);
      setCanRedo(false);
      setDirty(false);
      setError(surfaces ? null : 'У модели нет материалов с baseColor — рисовать некуда.');
      return surfaces;
    },
    [gltfJson, materialIndex],
  );

  const start = useCallback(() => {
    if (!canPaint || !object) {
      return;
    }

    setStatus('idle');
    setEnabled(true);
    baseVersionRef.current = 0;
    void refreshBaseVersion();
    // The old markers are cheap to re-read, but the session starts from the
    // pixels of the object the user is looking at right now.
    attachSurface(object);
  }, [attachSurface, canPaint, object, refreshBaseVersion]);

  const stop = useCallback(() => {
    // Leaving the mode drops unsaved pixels on purpose (the original map is
    // restored by dispose); the UI asks for confirmation first.
    bvhRef.current?.dispose();
    bvhRef.current = null;
    surfacesRef.current?.dispose();
    surfacesRef.current = null;
    surfaceObjectRef.current = null;
    activeRef.current = null;
    undoOrder.current = [];
    redoOrder.current = [];
    setChangedCount(0);
    setEnabled(false);
    setMode('draw');
    setErase(false);
    setStatus('idle');
    setError(null);
  }, []);

  // Lifecycle: a NEW object instance (the GLB was reloaded after a save) moves
  // the session onto it exactly once; unmount disposes. `canPaint` is
  // intentionally not a dependency — it only gates starting/pointer input, and
  // flipping it must never touch (or blank) a live surface.
  useEffect(() => {
    if (!enabled || !object || surfaceObjectRef.current === object) {
      return;
    }

    attachSurface(object);
  }, [attachSurface, enabled, object]);

  useEffect(
    () => () => {
      bvhRef.current?.dispose();
      bvhRef.current = null;
      surfacesRef.current?.dispose();
      surfacesRef.current = null;
      surfaceObjectRef.current = null;
    },
    [],
  );

  /**
   * The session is a stack of per-material engines (step 6.5c-3): the panel and
   * the Save button follow "how many materials changed", and undo/redo walk ONE
   * session-wide order instead of a per-canvas history — a user expects Ctrl+Z
   * to undo their last stroke, whichever material it hit.
   */
  const syncHistory = useCallback(() => {
    const surfaces = surfacesRef.current;
    if (!surfaces) return;
    const started = brushPerf.enabled ? performance.now() : 0;
    const changed = surfaces.changed().length;
    setChangedCount(changed);
    setCanUndo(undoOrder.current.length > 0);
    setCanRedo(redoOrder.current.length > 0);
    setDirty(changed > 0);
    // React commits asynchronously, so this is the cost of scheduling the
    // updates, not of the re-render — the render count is in the counters.
    if (started) brushPerf.add('react', performance.now() - started);
    brushPerf.count('syncHistory');
  }, []);

  const undo = useCallback(() => {
    while (undoOrder.current.length > 0) {
      const surface = undoOrder.current.pop()!;
      if (surface.engine.undo()) {
        surface.flush();
        redoOrder.current.push(surface);
        syncHistory();
        return;
      }
    }
    syncHistory();
  }, [syncHistory]);

  const redo = useCallback(() => {
    while (redoOrder.current.length > 0) {
      const surface = redoOrder.current.pop()!;
      if (surface.engine.redo()) {
        surface.flush();
        undoOrder.current.push(surface);
        syncHistory();
        return;
      }
    }
    syncHistory();
  }, [syncHistory]);

  /** Starts a stroke on the material the pointer hit. */
  const beginStroke = useCallback(
    (index: number) => {
      const surface = surfacesRef.current?.byIndex.get(index) ?? null;
      activeRef.current = surface;
      if (!surface) return;
      undoOrder.current.push(surface);
      redoOrder.current = [];
      // Measured for the report: the undo snapshot copies the whole canvas
      // (4 MB at 1024², 16 MB at 2048²) once per stroke.
      if (brushPerf.enabled) {
        const start = performance.now();
        surface.engine.beginStroke();
        brushPerf.add('beginStroke', performance.now() - start);
        brushPerf.count('beginStroke');
      } else {
        surface.engine.beginStroke();
      }
      surface.markChanged();
      syncHistory();
    },
    [syncHistory],
  );

  const strokeTo = useCallback(
    (from: { x: number; y: number }, to: { x: number; y: number }) => {
      const surface = activeRef.current;
      if (!surface) return;
      surface.engine.strokeTo(from, to, { ...brush, radius: brush.radius }, erase);
      surface.flush();
      syncHistory();
    },
    [brush, erase, syncHistory],
  );

  const dabAt = useCallback(
    (materialIndex: number, point: { x: number; y: number }, texelRadius: number) => {
      const surface = surfacesRef.current?.byIndex.get(materialIndex) ?? activeRef.current;
      if (!surface) return;
      activeRef.current = surface;
      surface.markChanged();
      if (brushPerf.enabled) {
        const start = performance.now();
        surface.engine.dab(point, { ...brush, radius: texelRadius }, erase);
        brushPerf.add('engine', performance.now() - start);
        brushPerf.count('discDabs');
      } else {
        surface.engine.dab(point, { ...brush, radius: texelRadius }, erase);
      }
      surface.flush();
      syncHistory();
    },
    [brush, erase, syncHistory],
  );

  /**
   * GPU prototype dab (step 6.5f, `?paintGpu=1`): the candidate triangles are
   * rasterised on the GPU into the stroke mask; the CPU buffer is only synced at
   * the end of the stroke. Falls back to the CPU path when the surface could not
   * attach a GPU target.
   */
  const dabTrianglesAt = useCallback(
    (
      materialIndex: number,
      triangles: Parameters<MaterialSurface['dabGpu']>[0],
      options: Parameters<MaterialSurface['dabGpu']>[1],
    ): boolean => {
      const surface = surfacesRef.current?.byIndex.get(materialIndex) ?? activeRef.current;
      if (!surface) return false;
      activeRef.current = surface;
      surface.markChanged();
      const started = brushPerf.enabled ? performance.now() : 0;
      const done = surface.dabGpu(triangles, options);
      if (started) {
        brushPerf.add('rasterise', performance.now() - started);
        brushPerf.count('gpuDabs');
      }
      return done;
    },
    [],
  );

  /** Variant B dab: an explicit texel list clipped to the surface sphere. */
  const dabShapedAt = useCallback(
    (
      materialIndex: number,
      samples: { indices: Int32Array; coverages: Float32Array; count: number },
    ) => {
      const surface = surfacesRef.current?.byIndex.get(materialIndex) ?? activeRef.current;
      if (!surface) return;
      activeRef.current = surface;
      surface.markChanged();
      if (brushPerf.enabled) {
        const start = performance.now();
        surface.engine.dabShaped(samples, { ...brush, radius: brush.radius }, erase);
        brushPerf.add('engine', performance.now() - start);
        brushPerf.count('dabs');
      } else {
        surface.engine.dabShaped(samples, { ...brush, radius: brush.radius }, erase);
      }
      surface.flush();
      syncHistory();
    },
    [brush, erase, syncHistory],
  );

  const endStroke = useCallback(() => {
    activeRef.current?.finishGpuStroke();
    activeRef.current?.engine.endStroke();
    // Once per stroke: a full upload refreshes the mip chain that the partial
    // per-frame copies intentionally leave stale (step 6.5e).
    activeRef.current?.finishStroke();
    syncHistory();
  }, [syncHistory]);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    if (!enabled || !dirty) {
      return undefined;
    }

    // The browser asks before a reload/close; React Router transitions are
    // guarded where the navigation happens (the viewer is a full page).
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };

    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [enabled, dirty]);

  const save = useCallback(async () => {
    const surfaces = surfacesRef.current;
    // `versionPending`: the probe has not answered yet, so a save now could
    // name a stale baseVersion and lose the race against another tab. The
    // button is disabled in the UI; this guard covers programmatic callers.
    if (!surfaces || status === 'saving' || versionPending) {
      return;
    }

    const changed = surfaces.changed();
    if (changed.length === 0) {
      // Nothing to save: the button is disabled in this state, this covers
      // programmatic callers.
      return;
    }

    setStatus('saving');
    setError(null);
    const tick = paintTimingSink();
    try {
      // exportPng() flushes the engine's pending dirty rectangle first, so the
      // blob always reflects the last stroke (TD-53). One PNG per changed
      // material; untouched materials are not part of the version at all
      // (step 6.5c-3: a version paints exactly its targets).
      const started = mark();
      const items = [];
      for (const surface of changed) {
        items.push({
          materialIndex: surface.materialIndex,
          width: surface.width,
          height: surface.height,
          blob: await surface.exportPng(),
        });
      }
      tick('png-encode', mark() - started, {
        bytes: items.reduce((sum, item) => sum + item.blob.size, 0),
        materials: items.length,
      });
      const version = await saveTextures({
        modelId,
        items,
        baseVersion: baseVersionRef.current,
        timings: tick,
      });
      baseVersionRef.current = version;
      setStatus('saved');
      setDirty(false);
      onSaved(version);
    } catch (err) {
      if (err instanceof TextureApiError) {
        if (err.failureCode === 'texture_version_conflict') {
          setError(
            `Модель уже содержит версию ${err.currentVersion ?? '?'}. Откройте актуальную версию и повторите.`,
          );
        } else if (err.failureCode === 'texture_dimension_exceeded') {
          setError('Текстура больше допустимого размера (максимум 2048×2048).');
        } else if (err.failureCode === 'texture_requires_uv') {
          setError('У модели нет UV-развёртки — покраска недоступна.');
        } else if (err.status === 429) {
          setError('Слишком много незавершённых сохранений. Подождите минуту.');
        } else {
          setError(err.message);
        }
      } else {
        setError('Не удалось сохранить покраску. Проверьте соединение и повторите.');
      }

      setStatus('error');
    }
  }, [modelId, onSaved, status, versionPending]);

  const isSaving = status === 'saving';
  /**
   * One source of truth for the «Сохранить» button: the panel disables it and
   * the tests assert on it, so "waiting for the version probe" can never drift
   * apart from "disabled".
   */
  const saveButtonState: 'saving' | 'version-pending' | 'no-changes' | 'ready' =
    isSaving ? 'saving' : versionPending ? 'version-pending' : dirty ? 'ready' : 'no-changes';

  return useMemo(
    () => ({
      enabled,
      start,
      stop,
      mode,
      setMode,
      brush,
      setBrush,
      erase,
      setErase,
      undo,
      redo,
      canUndo,
      canRedo,
      dirty,
      status,
      isSaving,
      versionPending,
      saveButtonState,
      error,
      save,
      beginStroke,
      strokeTo,
      dabAt,
      dabShapedAt,
      dabTrianglesAt,
      endStroke,
      /** All per-material canvases of the session (null before `start()`). */
      surfaces: surfacesRef,
      /** How many materials the current version would paint. */
      changedCount,
      /** True when the session hit the canvas memory budget. */
      budgetHit,
      revision,
    }),
    [
      enabled,
      start,
      stop,
      mode,
      brush,
      erase,
      undo,
      redo,
      canUndo,
      canRedo,
      dirty,
      status,
      isSaving,
      versionPending,
      saveButtonState,
      error,
      save,
      beginStroke,
      strokeTo,
      dabAt,
      dabShapedAt,
      dabTrianglesAt,
      endStroke,
      changedCount,
      budgetHit,
      revision,
    ],
  );
}

/**
 * Pointer handling on the model itself: r3f already raycasts and gives the UV of
 * the hit, which is exactly what the engine needs (ADR 0010 §8: raycast → UV →
 * canvas texel).
 *
 * `drawing` is false while the camera gesture is in progress (Alt/right/middle
 * button), so rotating never paints a stray stroke.
 */
export function usePaintPointer({
  active,
  surfaces,
  onBegin,
  onStroke,
  onEnd,
}: {
  active: boolean;
  surfaces: { current: PaintSurfaces | null };
  /** Starts a stroke on the glTF material index the pointer hit. */
  onBegin: (materialIndex: number) => void;
  onStroke: (from: { x: number; y: number }, to: { x: number; y: number }) => void;
  onEnd: () => void;
}) {
  const last = useRef<{ x: number; y: number } | null>(null);
  const painting = useRef(false);
  const activeIndex = useRef<number | null>(null);

  /**
   * Which material did the ray hit, and where in ITS canvas?
   *
   * The material comes from the mesh + `face.materialIndex` (a mesh with several
   * material groups paints the group it hit), mapped to the glTF index through
   * the loader associations — the same index the save and the rebuild use
   * (step 6.5c-3). The texel goes through the material's `texCoord` and
   * `KHR_texture_transform`, so a transformed UV paints where the GPU samples.
   */
  const toTexel = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      const session = surfaces.current;
      if (!session || !event.uv) {
        return null;
      }

      const mesh = event.object as Mesh | undefined;
      const materials = mesh?.material
        ? Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material]
        : [];
      const hitMaterial =
        materials[(event.face?.materialIndex ?? 0) as number] ?? materials[0] ?? null;
      const materialIndex = session.indexOf(hitMaterial);
      if (materialIndex === null) {
        return null;
      }
      const surface = session.byIndex.get(materialIndex);
      if (!surface) {
        return null;
      }

      // r3f types `uv` as a Vector2, but a raw array shows up in practice
      // (three's Intersection can carry [u, v]); accept both and reject NaN.
      const raw = event.uv as unknown as { x?: number; y?: number } | [number, number];
      const u = Array.isArray(raw) ? raw[0] : raw.x;
      const v = Array.isArray(raw) ? raw[1] : raw.y;
      if (!Number.isFinite(u) || !Number.isFinite(v)) {
        return null;
      }

      const point = uvToTexel(u as number, v as number, surface.width, surface.height, surface.uvTransform);
      return point ? { materialIndex, point } : null;
    },
    [surfaces],
  );

  const onPointerDown = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      if (!active) return;
      // Camera gestures: Alt+left, right or middle button.
      if (event.altKey || event.button === 1 || event.button === 2) return;
      event.stopPropagation();
      const hit = toTexel(event);
      if (!hit) return;

      painting.current = true;
      activeIndex.current = hit.materialIndex;
      last.current = hit.point;
      onBegin(hit.materialIndex);
      onStroke(hit.point, hit.point);
      document.body.classList.add('paint-cursor');
    },
    [active, onBegin, onStroke, toTexel],
  );

  const onPointerMove = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      if (!active || !painting.current) return;
      // A stroke stays on the material it started on: dragging across a seam
      // must not silently paint a neighbour from one canvas.
      const session = surfaces.current;
      const surface = activeIndex.current === null ? null : session?.byIndex.get(activeIndex.current);
      if (!surface) return;
      const raw = event.uv as unknown as { x?: number; y?: number } | [number, number] | undefined;
      const u = Array.isArray(raw) ? raw?.[0] : raw?.x;
      const v = Array.isArray(raw) ? raw?.[1] : raw?.y;
      if (!Number.isFinite(u) || !Number.isFinite(v)) return;
      const point = uvToTexel(u as number, v as number, surface.width, surface.height, surface.uvTransform);
      if (!point) return;
      const from = last.current ?? point;
      if (from.x === point.x && from.y === point.y) {
        return;
      }

      onStroke(from, point);
      last.current = point;
    },
    [active, onStroke, surfaces],
  );

  const finish = useCallback(() => {
    if (!painting.current) return;
    painting.current = false;
    last.current = null;
    onEnd();
    document.body.classList.remove('paint-cursor');
  }, [onEnd]);

  // A pointer released outside the canvas must still end the stroke.
  useEffect(() => {
    if (!active) return undefined;
    const onUp = () => finish();
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [active, finish]);

  return { onPointerDown, onPointerMove, onPointerUp: finish };
}

/** Convenience: the meshes of a loaded GLB (r3f needs them for the handlers). */
export function eachMesh(object: Object3D, visit: (mesh: Mesh) => void) {
  object.traverse((child) => {
    if ((child as Mesh).isMesh) visit(child as Mesh);
  });
}
