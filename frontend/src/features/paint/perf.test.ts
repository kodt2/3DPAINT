import { describe, expect, it } from 'vitest';
import { BrushPerf } from './perf';

/**
 * Instrumentation self-test (step 6.5e): a broken ring buffer reported zeros for
 * every stage, which is worse than no measurement at all — it hides the slow
 * stage instead of pointing at it.
 */
describe('BrushPerf', () => {
  it('reports the samples it recorded, oldest first', () => {
    const perf = new BrushPerf(true);
    for (const value of [1, 2, 3, 4, 5]) perf.add('flush', value);
    const snapshot = perf.snapshot();
    expect(snapshot.stages.flush?.count).toBe(5);
    expect(snapshot.stages.flush?.max).toBe(5);
    expect(snapshot.stages.flush?.p50).toBe(3);
  });

  it('keeps the last samples once the ring wraps', () => {
    const perf = new BrushPerf(true);
    for (let i = 1; i <= 5000; i += 1) perf.add('raycast', i);
    const snapshot = perf.snapshot();
    expect(snapshot.stages.raycast?.count).toBe(5000);
    expect(snapshot.stages.raycast?.max).toBe(5000);
  });

  it('does no work when disabled', () => {
    const perf = new BrushPerf(false);
    perf.add('flush', 10);
    perf.count('pointerMoves');
    perf.expectNextFrame(0);
    const snapshot = perf.snapshot();
    expect(snapshot.stages.flush?.count).toBe(0);
    expect(snapshot.counters.pointerMoves).toBeUndefined();
  });
});
