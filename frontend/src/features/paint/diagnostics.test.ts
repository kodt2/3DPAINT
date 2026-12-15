import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTICS_LIMITS,
  StrokeDiagnostics,
  isPaintDebugEnabled,
  type DiagnosticsStart,
  type TraceSample,
} from './diagnostics';
import type { SurfaceHitSample } from './surface-stroke';

function start(overrides: Partial<DiagnosticsStart> = {}): DiagnosticsStart {
  return {
    model: 'mario.glb',
    viewport: { width: 900, height: 600 },
    brush: { color: '#00f0ff', opacity: 0.8, hardness: 0.7, size: 32, erase: false },
    textures: { 0: { width: 1024, height: 1024 } },
    ...overrides,
  };
}

function hit(index: number, materialIndex = 0): SurfaceHitSample {
  return {
    point: { x: index * 0.01, y: 0, z: 0 },
    depth: 2,
    meshId: 'mesh-abcdef012345',
    materialIndex,
    texel: { x: 100 + index, y: 200 },
    texelRadius: 12,
    worldRadius: 0.05,
    faceIndex: index,
    uv: { x: 0.1, y: 0.2 },
  };
}

function sample(index: number, gap = false): TraceSample {
  return { screen: { x: index, y: 10 }, hit: hit(index), gap };
}

describe('StrokeDiagnostics', () => {
  it('records nothing and stays cheap while disabled', () => {
    const diagnostics = new StrokeDiagnostics(false);
    const one = sample(0);
    const started = performance.now();
    for (let stroke = 0; stroke < 10; stroke += 1) {
      diagnostics.begin(start());
      for (let i = 0; i < 20_000; i += 1) {
        diagnostics.sample(one);
      }
      diagnostics.end();
    }
    const elapsed = performance.now() - started;

    expect(diagnostics.strokeCount).toBe(0);
    expect(diagnostics.getSnapshot().strokes).toHaveLength(0);
    expect(diagnostics.toJson()).toBe('');
    // 200k calls on the disabled recorder: the guard returns before touching
    // any array or clock, so the whole loop stays in the microseconds.
    expect(elapsed).toBeLessThan(150);
  });

  it('keeps only the last strokes and caps the dabs of one stroke', () => {
    const diagnostics = new StrokeDiagnostics(true);
    for (let stroke = 0; stroke < DIAGNOSTICS_LIMITS.maxStrokes + 3; stroke += 1) {
      diagnostics.begin(start());
      for (let i = 0; i < DIAGNOSTICS_LIMITS.maxDabsPerStroke + 5; i += 1) {
        diagnostics.sample(sample(i));
      }
      diagnostics.end();
    }

    const strokes = diagnostics.getSnapshot().strokes;
    expect(strokes).toHaveLength(DIAGNOSTICS_LIMITS.maxStrokes);
    expect(strokes[0].dabs).toHaveLength(DIAGNOSTICS_LIMITS.maxDabsPerStroke);
    expect(strokes[0].dropped).toBe(5);
    expect(diagnostics.lastStroke?.id).toBe(DIAGNOSTICS_LIMITS.maxStrokes + 3);
  });

  it('serialises numbers only, with the gap and subdivision flags', () => {
    const diagnostics = new StrokeDiagnostics(true);
    diagnostics.begin(start());
    diagnostics.sample(sample(0));
    diagnostics.sample({ ...sample(1, true), hit: { ...hit(1), source: 'subdivided' } });
    diagnostics.end();

    const json = diagnostics.toJson();
    expect(json).not.toContain('data:image');
    const parsed = JSON.parse(json) as { version: number; stroke: { dabs: Array<Record<string, unknown>> } };
    expect(parsed.version).toBe(1);
    expect(parsed.stroke.dabs).toHaveLength(2);
    expect(parsed.stroke.dabs[0]).toMatchObject({ mat: 0, face: 0, gap: false, sub: false, tx: 100 });
    expect(parsed.stroke.dabs[1]).toMatchObject({ gap: true, sub: true });
    expect(Object.keys(parsed.stroke.dabs[0]).sort()).toEqual(
      [
        'depth',
        'face',
        'gap',
        'mat',
        'mesh',
        'px',
        'py',
        'pz',
        'sub',
        'sx',
        'sy',
        't',
        'tr',
        'tx',
        'ty',
        'u',
        'v',
        'wr',
      ].sort(),
    );
  });

  it('drops a stroke with no dabs and ignores samples without a stroke', () => {
    const diagnostics = new StrokeDiagnostics(true);
    diagnostics.sample(sample(0));
    diagnostics.begin(start());
    diagnostics.end();
    expect(diagnostics.strokeCount).toBe(0);
  });
});

describe('isPaintDebugEnabled', () => {
  it('reads the query parameter first', () => {
    expect(isPaintDebugEnabled('?paintDebug=1')).toBe(true);
    expect(isPaintDebugEnabled('?paintDebug=true')).toBe(true);
    expect(isPaintDebugEnabled('?paintDebug=0')).toBe(false);
    expect(isPaintDebugEnabled('')).toBe(false);
  });
});
