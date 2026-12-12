/**
 * «Эффекты» switch storage (step 3c.7b-4, PORT_PLAN §4.1).
 *
 * The choice lives in localStorage so it survives reloads. Both the read and
 * the write are wrapped in try/catch: Safari private mode and hardened
 * browser settings throw on localStorage access, and the scene must never
 * break the login screen because of a preference.
 */
import type { EffectsMode } from './quality';

export const AUTH_EFFECTS_STORAGE_KEY = '3dpaint.auth.effects';

const MODES: readonly EffectsMode[] = ['auto', 'on', 'off'];

export function isEffectsMode(value: unknown): value is EffectsMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

export function readEffectsMode(storage?: Storage): EffectsMode {
  try {
    const store = storage ?? globalThis.localStorage;
    const stored = store?.getItem(AUTH_EFFECTS_STORAGE_KEY);
    return isEffectsMode(stored) ? stored : 'auto';
  } catch {
    return 'auto';
  }
}

export function writeEffectsMode(mode: EffectsMode, storage?: Storage): void {
  try {
    const store = storage ?? globalThis.localStorage;
    store?.setItem(AUTH_EFFECTS_STORAGE_KEY, mode);
  } catch {
    // A preference that cannot be persisted is not worth an error.
  }
}
