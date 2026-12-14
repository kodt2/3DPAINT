/**
 * Stroke diagnostics (step 6.5c-3c, ADR 0010 amendment 6.5c-3c).
 *
 * Purpose: record exactly what the brush did, so a "the brush painted a spot
 * on the glove" report can be reproduced offline (see `replay.ts`) instead of
 * guessing. Numbers only: no images, no user data, no secrets.
 *
 * Cost when disabled: `sample()` returns before touching any array, so the
 * normal path is one boolean check per dab (asserted by `diagnostics.test.ts`).
 *
 * Enable with `?paintDebug=1` (or `localStorage.paintDebug = '1'`).
 */

import type { SurfaceHitSample, Vec2 } from './surface-stroke';

export const DIAGNOSTICS_LIMITS = {
  /** Ring buffer of the most recent strokes. */
  maxStrokes: 8,
  /** Dabs kept per stroke; the rest is counted in `dropped`. */
  maxDabsPerStroke: 2000,
} as const;

export interface BrushSnapshot {
  color: string;
  opacity: number;
  hardness: number;
  /** Screen-space brush radius in CSS px. */
  size: number;
  erase: boolean;
}

export interface TextureSize {
  width: number;
  height: number;
}

export interface DabRecord {
  /** Milliseconds since the stroke started. */
  t: number;
  /** Screen position inside the canvas, CSS px. */
  sx: number;
  sy: number;
  /** World-space hit point. */
  px: number;
  py: number;
  pz: number;
  /** Camera-to-hit distance. */
  depth: number;
  /** First 8 chars of the hit mesh uuid (not a user identifier). */
  mesh: string;
  /** Triangle index inside the geometry (`faceIndex`). */
  face: number;
  /** glTF material index of the hit primitive. */
  mat: number;
  /** Raw sample UV before `KHR_texture_transform` and wrapping. */
  u: number;
  v: number;
  /** Texel in the material canvas. */
  tx: number;
  ty: number;
  /** Brush radius in world units and in texels. */
  wr: number;
  tr: number;
  /** True when this dab starts a break (no bridging from the previous one). */
  gap: boolean;
  /** True when produced by recursive screen-space subdivision. */
  sub: boolean;
}

export interface StrokeRecord {
  id: number;
  /** ISO timestamp (no user data). */
  at: string;
  /** Model file name as shown in the viewer. */
  model: string;
  /** CSS size of the canvas at the stroke start. */
  viewport: { width: number; height: number };
  brush: BrushSnapshot;
  /** Canvas size per material index (needed to replay offline). */
  textures: Record<number, TextureSize>;
  dabs: DabRecord[];
  /** Dabs that did not fit into the per-stroke cap. */
  dropped: number;
}

export interface TraceSample {
  screen: Vec2;
  hit: SurfaceHitSample;
  /** The sample starts a break rather than continuing the previous dab. */
  gap: boolean;
}

export interface DiagnosticsState {
  enabled: boolean;
  version: number;
  strokes: StrokeRecord[];
}

export interface DiagnosticsStart {
  model: string;
  viewport: { width: number; height: number };
  brush: BrushSnapshot;
  textures: Record<number, TextureSize>;
}

export function isPaintDebugEnabled(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): boolean {
  const param = new URLSearchParams(search).get('paintDebug');
  if (param === '1' || param === 'true') return true;
  if (param === '0' || param === 'false') return false;
  try {
    return window.localStorage.getItem('paintDebug') === '1';
  } catch {
    return false;
  }
}

function round(value: number, digits = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Bounded recorder of strokes. One instance lives in the app; tests create
 * their own so they never depend on the URL.
 */
export class StrokeDiagnostics {
  readonly enabled: boolean;
  private strokes: StrokeRecord[] = [];
  private current: StrokeRecord | null = null;
  private nextId = 1;
  private startedAt = 0;
  private listeners = new Set<() => void>();
  private state: DiagnosticsState;

  constructor(enabled: boolean) {
    this.enabled = enabled;
    this.state = { enabled, version: 0, strokes: this.strokes };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): DiagnosticsState => this.state;

  private publish(): void {
    this.state = { enabled: this.enabled, version: this.state.version + 1, strokes: [...this.strokes] };
    for (const listener of this.listeners) {
      listener();
    }
  }

  begin(start: DiagnosticsStart): void {
    if (!this.enabled) return;
    this.startedAt = typeof performance === 'undefined' ? Date.now() : performance.now();
    this.current = {
      id: this.nextId,
      at: new Date().toISOString(),
      model: start.model,
      viewport: { ...start.viewport },
      brush: { ...start.brush },
      textures: { ...start.textures },
      dabs: [],
      dropped: 0,
    };
    this.nextId += 1;
  }

  sample(trace: TraceSample): void {
    if (!this.enabled) return;
    const stroke = this.current;
    if (!stroke) return;
    if (stroke.dabs.length >= DIAGNOSTICS_LIMITS.maxDabsPerStroke) {
      stroke.dropped += 1;
      return;
    }
    const { screen, hit, gap } = trace;
    stroke.dabs.push({
      t: round((typeof performance === 'undefined' ? Date.now() : performance.now()) - this.startedAt, 1),
      sx: round(screen.x, 1),
      sy: round(screen.y, 1),
      px: round(hit.point.x),
      py: round(hit.point.y),
      pz: round(hit.point.z),
      depth: round(hit.depth),
      mesh: hit.meshId.slice(0, 8),
      face: hit.faceIndex ?? -1,
      mat: hit.materialIndex,
      u: round(hit.uv?.x ?? 0, 5),
      v: round(hit.uv?.y ?? 0, 5),
      tx: round(hit.texel.x, 2),
      ty: round(hit.texel.y, 2),
      wr: round(hit.worldRadius),
      tr: round(hit.texelRadius, 2),
      gap,
      sub: hit.source === 'subdivided',
    });
  }

  end(): void {
    if (!this.enabled) return;
    const stroke = this.current;
    this.current = null;
    if (!stroke || stroke.dabs.length === 0) return;
    this.strokes.push(stroke);
    while (this.strokes.length > DIAGNOSTICS_LIMITS.maxStrokes) {
      this.strokes.shift();
    }
    this.publish();
  }

  get lastStroke(): StrokeRecord | null {
    return this.strokes.length > 0 ? this.strokes[this.strokes.length - 1] : null;
  }

  get strokeCount(): number {
    return this.strokes.length;
  }

  toJson(stroke: StrokeRecord | null = this.lastStroke): string {
    if (!stroke) return '';
    return JSON.stringify({ version: 1, stroke }, null, 2);
  }

  /** Copies the last stroke as JSON. Returns false when there is nothing to copy. */
  async copyLast(): Promise<boolean> {
    const json = this.toJson();
    if (!json) return false;
    try {
      await navigator.clipboard.writeText(json);
      return true;
    } catch {
      return false;
    }
  }

  reset(): void {
    this.current = null;
    this.strokes = [];
    this.publish();
  }
}

/** App-wide instance; disabled unless the URL/localStorage asks for it. */
export const strokeDiagnostics = new StrokeDiagnostics(isPaintDebugEnabled());
