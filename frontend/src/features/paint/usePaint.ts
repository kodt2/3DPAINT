/*
 * The paint session is an imperative external system, like the three.js scene in
 * ModelScene: the canvas buffer, the pointer stream and the upload are stateful
 * objects, and React only mirrors what the panel shows. The React-compiler lint
 * rules (refs/immutability/set-state-in-effect) assume a pure render function,
 * so they are disabled here on purpose — the same exception ModelScene takes.
 */
/* eslint-disable react-hooks/refs */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Mesh, Object3D } from 'three';
import type { ThreeEvent } from '@react-three/fiber';
import { DEFAULT_BRUSH, type BrushSettings } from './engine';
import { TextureApiError, listTextureVersions, saveTexture } from './paint-api';
import { createPaintSurface, type PaintSurface } from './surface';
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
  /** Called after a save is confirmed (the viewer reloads the GLB/status). */
  onSaved: (version: number) => void;
}

export type PaintStatus = 'idle' | 'saving' | 'saved' | 'error';

export function usePaintSession({ modelId, object, canPaint, onSaved }: PaintSessionOptions) {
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
  const surfaceRef = useRef<PaintSurface | null>(null);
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
  const attachSurface = useCallback((target: Object3D) => {
    surfaceRef.current?.dispose();
    const surface = createPaintSurface(target);
    surfaceRef.current = surface;
    surfaceObjectRef.current = target;
    setRevision((value) => value + 1);
    setCanUndo(false);
    setCanRedo(false);
    setDirty(false);
    setError(
      surface ? null : 'У модели нет текстуры baseColor — рисовать некуда.',
    );
    return surface;
  }, []);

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
    surfaceRef.current?.dispose();
    surfaceRef.current = null;
    surfaceObjectRef.current = null;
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
      surfaceRef.current?.dispose();
      surfaceRef.current = null;
      surfaceObjectRef.current = null;
    },
    [],
  );

  const syncHistory = useCallback(() => {
    const engine = surfaceRef.current?.engine;
    if (!engine) return;
    setCanUndo(engine.canUndo);
    setCanRedo(engine.canRedo);
    setDirty(engine.isDirty);
  }, []);

  const undo = useCallback(() => {
    if (surfaceRef.current?.engine.undo()) {
      surfaceRef.current.flush();
      syncHistory();
    }
  }, [syncHistory]);

  const redo = useCallback(() => {
    if (surfaceRef.current?.engine.redo()) {
      surfaceRef.current.flush();
      syncHistory();
    }
  }, [syncHistory]);

  const beginStroke = useCallback(() => {
    surfaceRef.current?.engine.beginStroke();
  }, []);

  const strokeTo = useCallback(
    (from: { x: number; y: number }, to: { x: number; y: number }) => {
      const surface = surfaceRef.current;
      if (!surface) return;
      surface.engine.strokeTo(from, to, { ...brush, radius: brush.radius }, erase);
      surface.flush();
      syncHistory();
    },
    [brush, erase, syncHistory],
  );

  const endStroke = useCallback(() => {
    surfaceRef.current?.engine.endStroke();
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
    const surface = surfaceRef.current;
    // `versionPending`: the probe has not answered yet, so a save now could
    // name a stale baseVersion and lose the race against another tab. The
    // button is disabled in the UI; this guard covers programmatic callers.
    if (!surface || status === 'saving' || versionPending) {
      return;
    }

    setStatus('saving');
    setError(null);
    const tick = paintTimingSink();
    try {
      // exportPng() flushes the engine's pending dirty rectangle first, so the
      // blob always reflects the last stroke (TD-53).
      const started = mark();
      const blob = await surface.exportPng();
      tick('png-encode', mark() - started, { bytes: blob.size });
      const version = await saveTexture({
        modelId,
        blob,
        width: surface.width,
        height: surface.height,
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
      endStroke,
      surface: surfaceRef,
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
      endStroke,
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
  surface,
  onBegin,
  onStroke,
  onEnd,
}: {
  active: boolean;
  surface: { current: PaintSurface | null };
  onBegin: () => void;
  onStroke: (from: { x: number; y: number }, to: { x: number; y: number }) => void;
  onEnd: () => void;
}) {
  const last = useRef<{ x: number; y: number } | null>(null);
  const painting = useRef(false);

  const toTexel = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      const paintSurface = surface.current;
      if (!paintSurface || !event.uv) {
        return null;
      }

      const { width, height } = paintSurface;
      // r3f types `uv` as a Vector2, but a raw array shows up in practice
      // (three's Intersection can carry [u, v]); accept both and reject NaN.
      const raw = event.uv as unknown as { x?: number; y?: number } | [number, number];
      const u = Array.isArray(raw) ? raw[0] : raw.x;
      const v = Array.isArray(raw) ? raw[1] : raw.y;
      if (!Number.isFinite(u) || !Number.isFinite(v)) {
        return null;
      }

      const uu = (u as number) - Math.floor(u as number);
      const vv = (v as number) - Math.floor(v as number);
      return {
        x: Math.min(width - 1, Math.max(0, Math.floor(uu * width))),
        y: Math.min(height - 1, Math.max(0, Math.floor((1 - vv) * height))),
      };
    },
    [surface],
  );

  const onPointerDown = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      if (!active) return;
      // Camera gestures: Alt+left, right or middle button.
      if (event.altKey || event.button === 1 || event.button === 2) return;
      event.stopPropagation();
      const point = toTexel(event);
      if (!point) return;

      painting.current = true;
      last.current = point;
      onBegin();
      onStroke(point, point);
      document.body.classList.add('paint-cursor');
    },
    [active, onBegin, onStroke, toTexel],
  );

  const onPointerMove = useCallback(
    (event: ThreeEvent<PointerEvent>) => {
      if (!active || !painting.current) return;
      const point = toTexel(event);
      if (!point) return;
      const from = last.current ?? point;
      if (from.x === point.x && from.y === point.y) {
        return;
      }

      onStroke(from, point);
      last.current = point;
    },
    [active, onStroke, toTexel],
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
