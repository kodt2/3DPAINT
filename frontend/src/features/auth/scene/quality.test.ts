import { describe, expect, it } from 'vitest';
import { QualityManager, cappedDpr, type QualityConfig } from './quality';

/**
 * The quality policy is pure, so every threshold is exercised on a fake
 * clock: frames are fed as explicit timestamps and nothing here touches a
 * browser (PORT_PLAN §4.1 requires exactly this).
 */
const CONFIG: QualityConfig = {
  fullDpr: 2,
  degradedFps: 40,
  staticFps: 24,
  warmupMs: 1_000,
  windowMs: 2_000,
};

/** Feeds `count` frames at the given rate, starting at `startMs`. */
function feed(manager: QualityManager, startMs: number, fps: number, count: number) {
  const step = 1_000 / fps;
  let now = startMs;
  for (let i = 0; i < count; i += 1) {
    manager.recordFrame(now);
    now += step;
  }
  return now;
}

describe('QualityManager', () => {
  it('starts full at the capped device DPR', () => {
    const manager = new QualityManager(CONFIG);
    expect(manager.getState()).toBe('full');
    expect(manager.getDpr()).toBe(2);
  });

  it('stays full while the frame rate is healthy', () => {
    const manager = new QualityManager(CONFIG);
    feed(manager, 0, 60, 300);
    expect(manager.getState()).toBe('full');
  });

  it('ignores the frame rate during the warm-up second', () => {
    const manager = new QualityManager(CONFIG);
    // 10 fps for the first 900 ms must not degrade anything.
    feed(manager, 0, 10, 9);
    expect(manager.getState()).toBe('full');
  });

  it('drops to DPR 1 below 40 fps (auto)', () => {
    const manager = new QualityManager(CONFIG);
    feed(manager, 0, 60, 120);
    feed(manager, 2_000, 30, 100);
    expect(manager.getState()).toBe('degraded');
    expect(manager.getDpr()).toBe(1);
  });

  it('freezes below 24 fps and never comes back', () => {
    const manager = new QualityManager(CONFIG);
    feed(manager, 0, 60, 120);
    feed(manager, 2_000, 15, 60);
    expect(manager.getState()).toBe('static');

    feed(manager, 6_000, 120, 200);
    expect(manager.getState()).toBe('static');
    expect(manager.getDpr()).toBe(0);
  });

  it('never upgrades from degraded back to full', () => {
    const manager = new QualityManager(CONFIG);
    feed(manager, 0, 30, 200);
    expect(manager.getState()).toBe('degraded');

    feed(manager, 8_000, 120, 300);
    expect(manager.getState()).toBe('degraded');
  });

  it('restarts the measurement after a long stall instead of freezing', () => {
    const manager = new QualityManager(CONFIG);
    feed(manager, 0, 60, 120);

    // 5 s with no frame at all (machine sleep / blocked main thread).
    feed(manager, 7_000, 60, 200);
    expect(manager.getState()).toBe('full');
  });

  it('keeps only the FPS floor when effects are forced on', () => {
    const manager = new QualityManager(CONFIG, 'on');
    feed(manager, 0, 30, 200);
    expect(manager.getState()).toBe('full');

    feed(manager, 8_000, 15, 100);
    expect(manager.getState()).toBe('static');
  });

  it('goes static immediately when effects are off', () => {
    const manager = new QualityManager(CONFIG, 'off');
    expect(manager.getState()).toBe('static');

    const fromFull = new QualityManager(CONFIG);
    fromFull.setMode('off');
    expect(fromFull.getState()).toBe('static');
  });

  it('goes static on prefers-reduced-motion', () => {
    const manager = new QualityManager(CONFIG, 'auto', { reducedMotion: true });
    expect(manager.getState()).toBe('static');
    expect(manager.getDpr()).toBe(0);

    const later = new QualityManager(CONFIG);
    later.setReducedMotion(true);
    expect(later.getState()).toBe('static');
  });

  it('degrades on save-data but does not freeze', () => {
    const manager = new QualityManager(CONFIG, 'auto', { saveData: true });
    expect(manager.getState()).toBe('degraded');

    const later = new QualityManager(CONFIG);
    later.setSaveData(true);
    expect(later.getState()).toBe('degraded');
  });

  it('freezes on a low discharging battery, ignores a charging one', () => {
    const low = new QualityManager(CONFIG, 'auto', { battery: { level: 0.1, charging: false } });
    expect(low.getState()).toBe('static');

    const charging = new QualityManager(CONFIG, 'auto', {
      battery: { level: 0.1, charging: true },
    });
    expect(charging.getState()).toBe('full');

    const later = new QualityManager(CONFIG);
    later.setBattery({ level: 0.15, charging: false });
    expect(later.getState()).toBe('static');
  });

  it('pauses FPS measurement while the tab is hidden and restarts warm-up', () => {
    const manager = new QualityManager(CONFIG);
    feed(manager, 0, 60, 120);

    manager.setHidden(true);
    expect(manager.isPaused()).toBe(true);
    // Frames are ignored while hidden, so a slow hidden tab cannot freeze.
    feed(manager, 2_000, 5, 100);
    expect(manager.getState()).toBe('full');

    manager.setHidden(false);
    expect(manager.isPaused()).toBe(false);
    // The warm-up starts over: 900 ms of slow frames still changes nothing.
    feed(manager, 5_000, 10, 9);
    expect(manager.getState()).toBe('full');
  });
});

describe('cappedDpr', () => {
  it('caps at 2 and never goes below 1', () => {
    expect(cappedDpr(3)).toBe(2);
    expect(cappedDpr(2)).toBe(2);
    expect(cappedDpr(1.5)).toBe(1.5);
    expect(cappedDpr(0.5)).toBe(1);
  });
});
