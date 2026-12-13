/**
 * Version parameter + selection helpers (step 6.5c-1, TD-59).
 *
 * The viewer's selection lives in `?v=`: "latest" (default, the processed GLB),
 * "original" (the untouched upload) or a texture version number. A hand-edited
 * or stale URL must never select something unintended, and the default must
 * keep the URL clean so "Последняя" and "no parameter" are the same page.
 */
import { describe, expect, it } from 'vitest';
import { resolveVersionParam, versionParamOf } from './versions';

describe('resolveVersionParam', () => {
  it('defaults to the latest processed model', () => {
    expect(resolveVersionParam(null)).toBe('latest');
    expect(resolveVersionParam(undefined)).toBe('latest');
    expect(resolveVersionParam('')).toBe('latest');
    expect(resolveVersionParam('latest')).toBe('latest');
  });

  it('parses the original and numbered versions', () => {
    expect(resolveVersionParam('original')).toBe('original');
    expect(resolveVersionParam('1')).toBe(1);
    expect(resolveVersionParam('42')).toBe(42);
  });

  it('ignores anything that is not a documented value', () => {
    expect(resolveVersionParam('0')).toBe('latest');
    expect(resolveVersionParam('-3')).toBe('latest');
    expect(resolveVersionParam('1.5')).toBe('latest');
    expect(resolveVersionParam('v2')).toBe('latest');
    expect(resolveVersionParam('<script>')).toBe('latest');
  });
});

describe('versionParamOf', () => {
  it('keeps the URL clean for the default and round-trips the rest', () => {
    expect(versionParamOf('latest')).toBeNull();
    expect(versionParamOf('original')).toBe('original');
    expect(versionParamOf(7)).toBe('7');
    for (const value of ['original', 3] as const) {
      expect(resolveVersionParam(versionParamOf(value))).toBe(value);
    }
  });
});
