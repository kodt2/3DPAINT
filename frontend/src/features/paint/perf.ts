/**
 * Brush latency instrumentation (step 6.5e, branch `step/6.5e-brush-perf`).
 *
 * Why: the per-dab cost was already measured (3-21 ms), but the user reports
 * "the brush lags behind the mouse", which is about the WHOLE path
 * pointermove → handler → raycast → rasterise → canvas → texture upload →
 * frame → pixels. This module times every stage of that path and keeps a
 * bounded ring of samples, so a stroke can be measured in a real browser
 * (`npm run bench:brush`, `?paintDebug=1`) instead of guessed at.
 *
 * Cost when disabled: `perf.enabled` is false and every call returns at the
 * first `if`, so the production path pays one boolean check.
 *
 * Enable with `?paintDebug=1` (or `localStorage.paintDebug = '1'`).
 *
 * Stages (milliseconds, per call):
 *   handler      — the whole `pointermove` listener
 *   raycast      — `raycaster.intersectObject` + UV/texel/density for one sample
 *   shapecast    — `gatherTrianglesNear` (BVH or full scan)
 *   rasterise    — `rasteriseSphericalDab`
 *   engine       — `engine.dabShaped` (mask/blend into the pixel buffer)
 *   flush        — dirty slice → `putImageData` (CPU canvas)
 *   upload       — dirty rectangle → GPU (`copyTextureToTexture`)
 *   beginStroke  — the undo snapshot of the canvas (once per stroke)
 *   gpuReadback  — the GPU prototype's single readback at the end of a stroke
 *   react        — `syncHistory` (the state updates a dab triggers)
 *
 * Counters describe load per frame: pointer events (raw vs coalesced), rays,
 * dabs, texture upload bytes, React renders of the hot components, draw calls
 * and triangles from `renderer.info`.
 */

import { isPaintDebugEnabled } from './diagnostics';

export type PerfStage =
  | 'handler'
  | 'raycast'
  | 'shapecast'
  | 'rasterise'
  | 'engine'
  | 'flush'
  | 'upload'
  | 'beginStroke'
  | 'gpuReadback'
  | 'react';

const STAGES: PerfStage[] = [
  'handler',
  'raycast',
  'shapecast',
  'rasterise',
  'engine',
  'flush',
  'upload',
  'beginStroke',
  'gpuReadback',
  'react',
];

/** Kept samples per stage; a long stroke needs a few thousand pointer moves. */
const RING = 4096;

export interface StageSummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
  /** Sum over the whole stroke, ms. */
  total: number;
}

export interface PerfSnapshot {
  enabled: boolean;
  frames: number;
  /** Frame interval (rAF → rAF) while a stroke was active. */
  frameP50: number;
  frameP95: number;
  longFrames: number;
  stages: Record<string, StageSummary>;
  counters: Record<string, number>;
  /** pointermove timestamp → the frame that already draws its dabs. */
  latencyP50: number;
  latencyP95: number;
  latencyMax: number;
  latencyCount: number;
}

function now(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

export class BrushPerf {
  /** Tests construct it with `true`; the app uses the singleton below. */
  constructor(readonly enabled: boolean = isPaintDebugEnabled()) {}

  private readonly values: Record<PerfStage, Float64Array> = {
    handler: new Float64Array(RING),
    raycast: new Float64Array(RING),
    shapecast: new Float64Array(RING),
    rasterise: new Float64Array(RING),
    engine: new Float64Array(RING),
    flush: new Float64Array(RING),
    upload: new Float64Array(RING),
    beginStroke: new Float64Array(RING),
    gpuReadback: new Float64Array(RING),
    react: new Float64Array(RING),
  };

  private readonly cursor: Record<PerfStage, number> = {
    handler: 0,
    raycast: 0,
    shapecast: 0,
    rasterise: 0,
    engine: 0,
    flush: 0,
    upload: 0,
    beginStroke: 0,
    gpuReadback: 0,
    react: 0,
  };

  private readonly counts: Record<PerfStage, number> = {
    handler: 0,
    raycast: 0,
    shapecast: 0,
    rasterise: 0,
    engine: 0,
    flush: 0,
    upload: 0,
    beginStroke: 0,
    gpuReadback: 0,
    react: 0,
  };

  private readonly totals: Record<PerfStage, number> = {
    handler: 0,
    raycast: 0,
    shapecast: 0,
    rasterise: 0,
    engine: 0,
    flush: 0,
    upload: 0,
    beginStroke: 0,
    gpuReadback: 0,
    react: 0,
  };

  private readonly frames: number[] = [];
  private readonly latency: number[] = [];
  private readonly counters: Record<string, number> = {};
  private frameCount = 0;
  private lastFrameAt = 0;
  private rafHandle = 0;

  /** Records one stage sample (no-op when disabled). */
  add(stage: PerfStage, ms: number): void {
    if (!this.enabled) return;
    const index = this.cursor[stage];
    this.values[stage][index] = ms;
    this.cursor[stage] = (index + 1) % RING;
    this.counts[stage] += 1;
    this.totals[stage] += ms;
  }

  /** Times `fn` into `stage` (no allocation of a closure when disabled). */
  measure<T>(stage: PerfStage, fn: () => T): T {
    if (!this.enabled) return fn();
    const start = now();
    try {
      return fn();
    } finally {
      this.add(stage, now() - start);
    }
  }

  /** Records a max value under `name` (dirty-rect peak, post-stroke frame). */
  recordMax(name: string, value: number): void {
    if (!this.enabled) return;
    this.counters[name] = Math.max(this.counters[name] ?? 0, value);
  }

  count(name: string, by = 1): void {
    if (!this.enabled) return;
    this.counters[name] = (this.counters[name] ?? 0) + by;
  }

  /**
   * A pointer event happened at `eventAt`; the dabs it produced are visible
   * after the next animation frame. Records event → frame latency.
   */
  expectNextFrame(eventAt: number): void {
    if (!this.enabled) return;
    requestAnimationFrame(() => {
      // Two frames: r3f renders inside its own rAF callback, and the browser
      // presents after the second one in the worst case. The first is enough
      // when r3f's loop runs after ours, so measure the first frame only.
      this.latency.push(now() - eventAt);
    });
  }

  /** Delay from now to the next animation frame, kept as a max counter. */
  probeNextFrame(name: string): void {
    if (!this.enabled) return;
    const start = now();
    requestAnimationFrame(() => this.recordMax(name, now() - start));
  }

  /** Starts the frame-interval probe (called on pointerdown). */
  startStroke(): void {
    if (!this.enabled || this.rafHandle !== 0) return;
    this.lastFrameAt = 0;
    const tick = () => {
      const at = now();
      if (this.lastFrameAt > 0) {
        const delta = at - this.lastFrameAt;
        this.frames.push(delta);
        if (delta > 33.4) this.counters.longFrames = (this.counters.longFrames ?? 0) + 1;
      }
      this.lastFrameAt = at;
      this.frameCount += 1;
      this.rafHandle = requestAnimationFrame(tick);
    };
    this.rafHandle = requestAnimationFrame(tick);
  }

  stopStroke(): void {
    if (this.rafHandle !== 0) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = 0;
    }
    this.lastFrameAt = 0;
  }

  /**
   * Snapshot of the last `window` samples per stage (the in-app panel shows the
   * recent dabs, not the whole session).
   */
  snapshotWindow(window = 100): PerfSnapshot {
    return this.createSnapshot(window);
  }

  /** Snapshot for the bench harness (sorted, so quantiles are exact). */
  snapshot(): PerfSnapshot {
    return this.createSnapshot(0);
  }

  private createSnapshot(window: number): PerfSnapshot {
    const stages: Record<string, StageSummary> = {};
    for (const stage of STAGES) {
      const count = this.counts[stage];
      const kept = window > 0 ? Math.min(count, RING, window) : Math.min(count, RING);
      const values: number[] = [];
      const start = (this.cursor[stage] - kept + RING * 2) % RING;
      for (let i = 0; i < kept; i += 1) {
        values.push(this.values[stage][(start + i) % RING]!);
      }
      values.sort((a, b) => a - b);
      stages[stage] = {
        count,
        p50: round(quantile(values, 0.5), 3),
        p95: round(quantile(values, 0.95), 3),
        max: round(quantile(values, 1), 3),
        total: round(this.totals[stage], 1),
      };
    }
    const frames = [...(window > 0 ? this.frames.slice(-window) : this.frames)].sort(
      (a, b) => a - b,
    );
    const latency = [...(window > 0 ? this.latency.slice(-window) : this.latency)].sort(
      (a, b) => a - b,
    );
    return {
      enabled: this.enabled,
      frames: this.frameCount,
      frameP50: round(quantile(frames, 0.5), 2),
      frameP95: round(quantile(frames, 0.95), 2),
      longFrames: this.counters.longFrames ?? 0,
      stages,
      counters: { ...this.counters },
      latencyP50: round(quantile(latency, 0.5), 2),
      latencyP95: round(quantile(latency, 0.95), 2),
      latencyMax: round(quantile(latency, 1), 2),
      latencyCount: latency.length,
    };
  }

  reset(): void {
    for (const stage of STAGES) {
      this.cursor[stage] = 0;
      this.counts[stage] = 0;
      this.totals[stage] = 0;
    }
    this.frames.length = 0;
    this.latency.length = 0;
    for (const key of Object.keys(this.counters)) {
      // `bvh*` describes how the session was prepared, not the stroke that is
      // about to be measured, so it survives a reset.
      if (!key.startsWith('bvh')) delete this.counters[key];
    }
    this.frameCount = 0;
  }

  /** Exposed for the bench harness; returns the plain snapshot. */
  install(): void {
    if (!this.enabled || typeof window === 'undefined') return;
    (window as unknown as { __paintPerf?: unknown }).__paintPerf = {
      snapshot: () => this.snapshot(),
      reset: () => this.reset(),
    };
  }
}

/** App-wide instance; disabled unless the URL/localStorage asks for it. */
export const brushPerf = new BrushPerf();
brushPerf.install();

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
