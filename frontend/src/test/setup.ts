import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Vitest runs without globals, so Testing Library does not auto-cleanup.
afterEach(() => {
  cleanup();
});

// jsdom (without pretendToBeVisual) has no requestAnimationFrame; the auth
// screen uses it to arm the flip transition and settle the hero text.
if (typeof window !== 'undefined' && !window.requestAnimationFrame) {
  let rafId = 0;
  const pendingRafs = new Map<number, ReturnType<typeof setTimeout>>();
  window.requestAnimationFrame = (callback: FrameRequestCallback): number => {
    const id = ++rafId;
    pendingRafs.set(id, setTimeout(() => {
      pendingRafs.delete(id);
      callback(performance.now());
    }, 16));
    return id;
  };
  window.cancelAnimationFrame = (id: number): void => {
    const timer = pendingRafs.get(id);
    if (timer !== undefined) {
      pendingRafs.delete(id);
      clearTimeout(timer);
    }
  };
}
