/**
 * Adaptive quality machine for the auth 3D scene (step 3c.7b-4, PORT_PLAN
 * §4.1). Deliberately a pure state machine: no DOM, no timers, no three.js —
 * the caller feeds signals (battery, save-data, reduced motion, visibility)
 * and frame timestamps, and the machine answers with a quality state and a
 * device-pixel-ratio. That is what makes the whole policy testable on a fake
 * clock (see quality.test.ts) instead of in a browser.
 *
 * States: `full` (DPR = min(devicePixelRatio, 2)) -> `degraded` (DPR = 1) ->
 * `static` (a still image; no rendering for the rest of the session).
 * Degrading is one-way: a scene that started stuttering must not flap back
 * to the expensive mode a second later. Returning to `full` needs a new
 * session (page load) or an explicit «Эффекты: Вкл».
 */

/** User-visible setting behind the «Эффекты» switch. */
export type EffectsMode = 'auto' | 'on' | 'off';

export type QualityState = 'full' | 'degraded' | 'static';

/** Visible labels of the «Эффекты» switch (one place for UI and tests). */
export const AUTH_EFFECTS_LABELS: Record<EffectsMode, string> = {
  auto: 'Авто',
  on: 'Вкл',
  off: 'Выкл',
};

export interface QualityConfig {
  /** DPR of the `full` state (already capped at 2 by the caller). */
  fullDpr: number;
  /** Below this average FPS the scene drops to DPR 1 (`auto` only). */
  degradedFps: number;
  /** Below this average FPS the scene freezes to the still image. */
  staticFps: number;
  /** FPS is measured only after this much time from the first frame. */
  warmupMs: number;
  /** Length of the rolling FPS window. */
  windowMs: number;
}

export const DEFAULT_QUALITY_CONFIG: Omit<QualityConfig, 'fullDpr'> = {
  degradedFps: 40,
  staticFps: 24,
  warmupMs: 1_000,
  windowMs: 2_000,
};

export interface BatterySignal {
  level: number;
  charging: boolean;
}

export interface QualitySignals {
  reducedMotion: boolean;
  saveData: boolean;
  battery: BatterySignal | null;
}

/** A battery at or below this level, while discharging, freezes the scene. */
export const LOW_BATTERY_LEVEL = 0.15;

export class QualityManager {
  private readonly config: QualityConfig;
  private mode: EffectsMode;
  private state: QualityState;
  private hidden = false;
  private frameTimes: number[] = [];

  constructor(
    config: Partial<QualityConfig> & { fullDpr: number },
    mode: EffectsMode = 'auto',
    signals: Partial<QualitySignals> = {},
  ) {
    this.config = { ...DEFAULT_QUALITY_CONFIG, ...config };
    this.mode = mode;
    this.state = this.initialState(mode, signals);
  }

  /** `static` when the user turned effects off or prefers reduced motion. */
  private initialState(mode: EffectsMode, signals: Partial<QualitySignals>): QualityState {
    if (mode === 'off' || signals.reducedMotion) return 'static';
    if (isLowBattery(signals.battery ?? null)) return 'static';
    if (signals.saveData) return 'degraded';
    return 'full';
  }

  getState(): QualityState {
    return this.state;
  }

  getMode(): EffectsMode {
    return this.mode;
  }

  /** DPR for the renderer; 0 in `static` (nothing is rendered at all). */
  getDpr(): number {
    return this.state === 'full' ? this.config.fullDpr : this.state === 'degraded' ? 1 : 0;
  }

  isStatic(): boolean {
    return this.state === 'static';
  }

  /** True while the tab is hidden: the renderer pauses and FPS restarts. */
  isPaused(): boolean {
    return this.hidden;
  }

  /**
   * The «Эффекты» switch. `off` -> static immediately; `on` disables the
   * automatic DPR downgrade but keeps the hard FPS floor (PORT_PLAN §4.1).
   */
  setMode(mode: EffectsMode): void {
    this.mode = mode;
    if (mode === 'off') {
      this.freeze();
    }
  }

  setReducedMotion(reduced: boolean): void {
    if (reduced) this.freeze();
  }

  setSaveData(saveData: boolean): void {
    if (saveData && this.state === 'full') this.degrade();
  }

  setBattery(battery: BatterySignal | null): void {
    if (isLowBattery(battery)) this.freeze();
  }

  /** `document.hidden`: pause rendering and restart the FPS warm-up. */
  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.frameTimes = [];
  }

  /** Feed one rendered frame (monotonic milliseconds). */
  recordFrame(nowMs: number): void {
    if (this.state === 'static' || this.hidden) return;

    const times = this.frameTimes;
    if (times.length === 0) {
      times.push(nowMs);
      return;
    }

    // A stall longer than the warm-up (tab was hidden without an event, the
    // main thread was blocked, the machine slept) would otherwise be averaged
    // into the window as a ~0 FPS sample and freeze the scene. Treat it as a
    // fresh start instead: the warm-up runs again, so the policy judges the
    // steady state only. Sustained rates below 1 fps are not decided here —
    // such a page is effectively hung for other reasons.
    if (nowMs - times[times.length - 1] > this.config.warmupMs) {
      times.length = 0;
      times.push(nowMs);
      return;
    }

    const first = times[0];
    if (nowMs - first < this.config.warmupMs) {
      times.push(nowMs);
      return;
    }

    // Drop samples that fell out of the rolling window (keep the oldest
    // sample that is still newer than the window, so the interval stays
    // representative).
    const cutoff = nowMs - this.config.windowMs;
    while (times.length > 1 && times[0] < cutoff) times.shift();
    times.push(nowMs);

    const span = times[times.length - 1] - times[0];
    if (span <= 0) return;
    const fps = ((times.length - 1) * 1000) / span;

    if (fps < this.config.staticFps) {
      this.freeze();
      return;
    }
    if (fps < this.config.degradedFps && this.mode === 'auto' && this.state === 'full') {
      this.degrade();
    }
  }

  private degrade(): void {
    this.state = 'degraded';
  }

  private freeze(): void {
    this.state = 'static';
  }
}

function isLowBattery(battery: BatterySignal | null): boolean {
  return battery !== null && !battery.charging && battery.level <= LOW_BATTERY_LEVEL;
}

/** The DPR the `full` state may use: the device's, but never above 2. */
export function cappedDpr(devicePixelRatio: number): number {
  return Math.max(1, Math.min(devicePixelRatio, 2));
}
