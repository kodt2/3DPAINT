/**
 * Stage timings for the paint save flow (TD-54).
 *
 * Off by default and switched on at RUNTIME, because the SPA is served as a
 * prebuilt bundle: `localStorage.setItem('paint-timings', '1')` (or
 * `?paintTimings=1` in the URL) makes the save path log one
 * `[paint-timing] <stage> <ms>` line per stage. Nothing else changes: the
 * stages are the same calls the production flow makes, and the only extra
 * request is the one diagnostic status poll that measures "complete -> the
 * model visibly reports Processing".
 *
 * Why runtime and not `import.meta.env`: the load run (frontend/e2e/paint-load)
 * turns it on with `page.addInitScript`, without rebuilding the image.
 */
const STORAGE_KEY = 'paint-timings';

/** True when stage timings are requested by the page. */
export function paintTimingsEnabled(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  try {
    if (window.localStorage.getItem(STORAGE_KEY) === '1') {
      return true;
    }
  } catch {
    // Private mode / blocked storage: fall through to the query flag.
  }

  return new URLSearchParams(window.location.search).get('paintTimings') === '1';
}

export type PaintTimingSink = (stage: string, ms: number, extra?: Record<string, unknown>) => void;

/**
 * Returns a sink: a no-op when timings are off, otherwise a structured console
 * line (the load run collects them from the browser console). The clock is
 * `performance.now()`, so a stage boundary never includes a GC pause of an
 * unrelated task more than it has to.
 */
export function paintTimingSink(): PaintTimingSink {
  if (!paintTimingsEnabled()) {
    return () => undefined;
  }

  return (stage, ms, extra) => {
    const rounded = Math.round(ms);
    const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
    console.info(`[paint-timing] ${stage} ${rounded}${suffix}`);
  };
}

/** Monotonic milliseconds (falls back to Date.now in exotic environments). */
export function mark(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
