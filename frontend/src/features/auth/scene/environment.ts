/**
 * User-environment probes for the auth 3D scene (step 3c.7b-4). Three-free on
 * purpose: AuthPage uses them before it even imports the lazy scene chunk, so
 * a browser without WebGL (or with reduced motion) never downloads three.js.
 * WebGL availability comes from `features/viewer/webgl` — the viewer's probe
 * is already the single source of truth for that question.
 */

/** `(pointer: coarse)` — a touch device: the parallax is disabled there. */
export function isCoarsePointer(matchMedia?: (query: string) => MediaQueryList): boolean {
  try {
    const mm = matchMedia ?? globalThis.matchMedia;
    if (!mm) return false;
    return mm('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

export function prefersReducedMotion(
  matchMedia?: (query: string) => MediaQueryList,
): boolean {
  try {
    const mm = matchMedia ?? globalThis.matchMedia;
    if (!mm) return false;
    return mm('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}
