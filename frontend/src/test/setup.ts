import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Vitest runs without globals, so Testing Library does not auto-cleanup.
afterEach(() => {
  cleanup();
});

// jsdom has no window.matchMedia; the library sidebar uses it to decide
// between the static column (desktop) and the drawer (<=768px). The stub
// always answers false (desktop); individual tests override it with
// vi.spyOn(window, 'matchMedia') when they need the mobile layout.
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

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
