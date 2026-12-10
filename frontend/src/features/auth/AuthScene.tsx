/**
 * The auth screen's 3D scene (step 3c.7b-4, PORT_PLAN §4/P7).
 *
 * Loaded lazily (React.lazy + a scheduled import in AuthPage): the three.js
 * stack must not be part of the initial bundle. AuthPage also renders the
 * still image (WebP) immediately, so this component only has to add the
 * canvas on top when it is ready — and to take it away again when the
 * quality policy freezes the scene.
 *
 * Everything browser-specific lives here; the policy itself is the pure
 * `QualityManager` (scene/quality.ts) and all three.js work is in
 * `scene/auth-scene-renderer.ts`.
 */
import { useEffect, useRef, useState } from 'react';
import { AuthSceneRenderer, type AuthVisualStage } from './scene/auth-scene-renderer';
import { QualityManager, cappedDpr, type EffectsMode } from './scene/quality';
import { isCoarsePointer, prefersReducedMotion } from './scene/environment';
import { isWebGLAvailable } from '../viewer/webgl';

export interface AuthSceneProps {
  stage: AuthVisualStage;
  mode: EffectsMode;
  /** `true` once a frame has been drawn (the still image can fade out). */
  onLiveChange?: (live: boolean) => void;
}

/** Non-standard APIs, declared locally (Chromium-only, all optional). */
interface BatteryManagerLike extends EventTarget {
  level: number;
  charging: boolean;
}
interface ConnectionLike extends EventTarget {
  saveData?: boolean;
}
type NavigatorWithSignals = Navigator & {
  getBattery?: () => Promise<BatteryManagerLike>;
  connection?: ConnectionLike;
};

const DIAGNOSTICS_ENABLED = import.meta.env.VITE_E2E_DIAGNOSTICS === '1';

/**
 * E2E-only diagnostics (VITE_E2E_DIAGNOSTICS=1, set by the e2e stand build):
 * the WebGL specs assert that the canvas really drew the model, that form
 * input changes it and that repeated visits do not leak renderers. Nothing
 * here exists in a normal build.
 */
interface SceneDebug {
  created: number;
  disposed: number;
  fps: number;
  state: string;
}
type DiagnosticsWindow = Window & {
  __authSceneDebug?: SceneDebug;
  __authSceneStats?: () => Record<string, unknown> | null;
  /** E2E-only: relaxes the FPS floors (SwiftShader is slower than any real
   * device, so the live-scene specs could never observe a running scene). */
  __authSceneQualityOverride?: { degradedFps?: number; staticFps?: number };
};

export default function AuthScene({ stage, mode, onLiveChange }: AuthSceneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<AuthSceneRenderer | null>(null);
  const qualityRef = useRef<QualityManager | null>(null);
  const [live, setLive] = useState(false);

  // Both the callback and the stage are read through refs so that a form
  // keystroke (stage) or an inline arrow from AuthPage (callback) never tears
  // the renderer down and rebuilds it. The refs are updated in effects: React
  // forbids writing them during render.
  const liveChangeRef = useRef(onLiveChange);
  useEffect(() => {
    liveChangeRef.current = onLiveChange;
  }, [onLiveChange]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !isWebGLAvailable()) return undefined;

    const DEBUG = DIAGNOSTICS_ENABLED
      ? ((window as DiagnosticsWindow).__authSceneDebug ??= {
          created: 0,
          disposed: 0,
          fps: 0,
          state: 'full',
        })
      : null;
    let frameCount = 0;
    let debugWindowStart = 0;
    const navigatorWithSignals = navigator as NavigatorWithSignals;
    const override = DEBUG
      ? (window as DiagnosticsWindow).__authSceneQualityOverride
      : undefined;
    const quality = new QualityManager(
      {
        fullDpr: cappedDpr(window.devicePixelRatio || 1),
        ...(override ?? {}),
      },
      mode,
      {
        reducedMotion: prefersReducedMotion(),
        saveData: navigatorWithSignals.connection?.saveData === true,
      },
    );
    qualityRef.current = quality;

    let liveNow = false;
    const setLiveNow = (next: boolean) => {
      if (liveNow === next) return;
      liveNow = next;
      setLive(next);
      liveChangeRef.current?.(next);
    };
    let disposed = false;
    let currentDpr = quality.getDpr();

    if (DEBUG) {
      DEBUG.created += 1;
      const startedAt = performance.now();
      // The FPS window starts once the model is in the scene.
      debugWindowStart = startedAt;
    }

    const renderer = new AuthSceneRenderer(host, {
      parallax: !isCoarsePointer(),
      onFrame: (nowMs) => {
        // The warm-up window must not include the loading cost (chunk parse,
        // GLB decode, texture upload): a heavy first second is not a slow
        // device, and freezing on it would punish every visitor once.
        if (!renderer.isLoaded) return;
        quality.recordFrame(nowMs);
        if (DEBUG) {
          frameCount += 1;
          const elapsed = nowMs - debugWindowStart;
          if (elapsed >= 500) {
            DEBUG.fps = Math.round((frameCount * 1000) / elapsed);
            frameCount = 0;
            debugWindowStart = nowMs;
          }
        }
        const dpr = quality.getDpr();
        if (dpr === 0) {
          // Frozen: stop drawing, keep the still image until unmount.
          renderer.stop();
          setLiveNow(false);
          return;
        }
        // setDpr resizes the drawing buffer: only touch it when it changed.
        if (dpr !== currentDpr) {
          currentDpr = dpr;
          renderer.setDpr(dpr);
        }
      },
      onError: () => {
        // Not fatal: the wireframe icosahedron stays, but a failed asset must
        // be visible in the console instead of silently looking "fine".
        console.warn('[auth-scene] the optimized GLB did not load; the wireframe stays');
      },
      onContextLost: () => {
        // A lost context cannot be revived here: show the still image.
        rendererRef.current?.dispose();
        rendererRef.current = null;
        setLiveNow(false);
      },
    });
    rendererRef.current = renderer;
    // The stage is applied by the `stage` effect below, which runs in the
    // same commit — no need (and no way) to read it here without widening
    // this effect's dependencies.
    renderer.setDpr(quality.getDpr());
    renderer.load();

    if (DEBUG) {
      Object.defineProperty(window, '__authSceneStats', {
        configurable: true,
        value: () => {
          const stats = rendererRef.current?.getResourceStats() ?? null;
          DEBUG.state = quality.getState();
          return stats ? { ...stats, ...DEBUG } : { ...DEBUG };
        },
      });
    }

    if (!quality.isStatic()) {
      renderer.start();
      // The first frame is what the caller waits for; report it via rAF so
      // the still image only fades out after real pixels exist.
      requestAnimationFrame(() => {
        if (disposed) return;
        renderer.renderOnce();
        setLiveNow(true);
      });
    }

    // --- signals ---------------------------------------------------------
    const apply = () => {
      const frozen = quality.isStatic();
      if (frozen) {
        renderer.stop();
        setLiveNow(false);
      } else if (!quality.isPaused() && rendererRef.current) {
        renderer.setDpr(quality.getDpr());
        renderer.start();
      }
    };

    const onVisibility = () => {
      quality.setHidden(document.hidden);
      if (document.hidden) renderer.stop();
      else apply();
    };
    document.addEventListener('visibilitychange', onVisibility);

    const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const onMotion = (event: MediaQueryListEvent) => {
      quality.setReducedMotion(event.matches);
      apply();
    };
    motionQuery?.addEventListener?.('change', onMotion);

    const connection = navigatorWithSignals.connection;
    const onConnection = () => {
      quality.setSaveData(connection?.saveData === true);
      apply();
    };
    connection?.addEventListener?.('change', onConnection);

    let battery: BatteryManagerLike | null = null;
    const onBattery = () => {
      if (battery) quality.setBattery({ level: battery.level, charging: battery.charging });
      apply();
    };
    void navigatorWithSignals
      .getBattery?.()
      .then((manager) => {
        if (disposed) return;
        battery = manager;
        onBattery();
        manager.addEventListener?.('levelchange', onBattery);
        manager.addEventListener?.('chargingchange', onBattery);
      })
      .catch(() => {
        // No battery information: FPS stays the primary signal.
      });

    return () => {
      disposed = true;
      if (DEBUG) DEBUG.disposed += 1;
      document.removeEventListener('visibilitychange', onVisibility);
      motionQuery?.removeEventListener?.('change', onMotion);
      connection?.removeEventListener?.('change', onConnection);
      battery?.removeEventListener?.('levelchange', onBattery);
      battery?.removeEventListener?.('chargingchange', onBattery);
      renderer.dispose();
      rendererRef.current = null;
      qualityRef.current = null;
      setLiveNow(false);
      if (DEBUG) {
        delete (window as DiagnosticsWindow).__authSceneStats;
      }
    };
    // `mode` only: the stage is applied by the effect below, callbacks are
    // read through refs.
  }, [mode]);

  // Form progress -> material stage (no listener churn: the renderer stays).
  useEffect(() => {
    rendererRef.current?.setStage(stage);
  }, [stage]);

  return (
    <div
      ref={hostRef}
      className="auth-scene-canvas-host"
      data-auth-scene-canvas
      data-auth-scene-live={live ? 'true' : 'false'}
    />
  );
}
