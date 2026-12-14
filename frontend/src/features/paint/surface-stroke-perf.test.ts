import { describe, expect, it } from 'vitest';
import { PaintEngine, createBuffer } from './engine';

/**
 * Soft performance guard for surface-space strokes (step 6.5c-3b).
 *
 * Measures 50 dabs (one brisk stroke) on 1024² and 2048² buffers with the
 * coverage mask active. Thresholds are intentionally generous so a loaded CI
 * host never flakes — the real baseline is documented in ADR 0010 (6.5c-3b).
 */
describe('surface-space stroke performance', () => {
  for (const [size, radius, maxMs] of [
    [1024, 16, 2000],
    [2048, 24, 4000],
  ] as const) {
    it(`applies 50 masked dabs on ${size}x${size} within ${maxMs} ms`, () => {
      const engine = new PaintEngine(createBuffer(size, size));
      const t0 = performance.now();
      engine.beginStroke();
      for (let i = 0; i < 50; i += 1) {
        engine.dab(
          { x: size * 0.2 + i * 6, y: size * 0.5 },
          { color: '#8a2be2', radius, hardness: 0.7, opacity: 0.6 },
        );
      }
      engine.endStroke();
      const elapsedMs = performance.now() - t0;
      console.log(`[paint-perf] ${size}x${size} r=${radius} 50 dabs: ${elapsedMs.toFixed(1)} ms`);
      expect(elapsedMs).toBeLessThan(maxMs);
    });
  }
});
