import { describe, expect, it } from 'vitest';
import { AUTH_EFFECTS_STORAGE_KEY, readEffectsMode, writeEffectsMode } from './effects';
import { isCoarsePointer, prefersReducedMotion } from './environment';

/** Minimal in-memory Storage double; `throwing` mimics Safari private mode. */
function storage(initial?: string, throwing = false): Storage {
  const map = new Map<string, string>();
  if (initial !== undefined) map.set(AUTH_EFFECTS_STORAGE_KEY, initial);
  return {
    getItem: (key: string) => {
      if (throwing) throw new Error('SecurityError');
      return map.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (throwing) throw new Error('SecurityError');
      map.set(key, value);
    },
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
    key: () => null,
    get length() {
      return map.size;
    },
  } as Storage;
}

describe('effects preference', () => {
  it('defaults to auto', () => {
    expect(readEffectsMode(storage())).toBe('auto');
    expect(readEffectsMode(undefined as unknown as Storage)).toBe('auto');
  });

  it('reads back a stored mode', () => {
    expect(readEffectsMode(storage('off'))).toBe('off');
    expect(readEffectsMode(storage('on'))).toBe('on');
  });

  it('ignores junk stored by an older version', () => {
    expect(readEffectsMode(storage('turbo'))).toBe('auto');
  });

  it('never throws when the storage is unavailable', () => {
    expect(readEffectsMode(storage('on', true))).toBe('auto');
    expect(() => writeEffectsMode('off', storage(undefined, true))).not.toThrow();
  });
});

describe('environment probes', () => {
  it('reads pointer and motion preferences defensively', () => {
    const mm = (matches: boolean) => (() => ({ matches })) as unknown as typeof matchMedia;
    expect(isCoarsePointer(mm(true))).toBe(true);
    expect(isCoarsePointer(mm(false))).toBe(false);
    expect(prefersReducedMotion(mm(true))).toBe(true);
    expect(prefersReducedMotion(mm(false))).toBe(false);
    const throwing = (() => {
      throw new Error('boom');
    }) as unknown as typeof matchMedia;
    expect(isCoarsePointer(throwing)).toBe(false);
    expect(prefersReducedMotion(throwing)).toBe(false);
  });
});
