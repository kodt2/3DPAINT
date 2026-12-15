import { useSyncExternalStore } from 'react';
import type { StrokeDiagnostics } from './diagnostics';

/**
 * Debug overlay for `?paintDebug=1` (step 6.5c-3c): one dot per dab of the
 * last stroke, orange when the dab started a break (a 3D jump, a material
 * change or a miss). It is rendered only when diagnostics are enabled; the
 * component reads the recorder through `useSyncExternalStore`, so the paint
 * path itself stays free of React work.
 */
export function StrokeDebugOverlay({ diagnostics }: { diagnostics: StrokeDiagnostics }) {
  const state = useSyncExternalStore(diagnostics.subscribe, diagnostics.getSnapshot);
  const stroke = state.strokes.length > 0 ? state.strokes[state.strokes.length - 1] : null;
  if (!stroke) return null;

  return (
    <svg
      className="paint-debug-overlay"
      data-testid="paint-debug-overlay"
      aria-hidden="true"
      viewBox={`0 0 ${Math.max(1, stroke.viewport.width)} ${Math.max(1, stroke.viewport.height)}`}
      preserveAspectRatio="none"
    >
      {stroke.dabs.map((dab, index) => (
        <circle
          key={`${dab.t}-${index}`}
          cx={dab.sx}
          cy={dab.sy}
          r={dab.gap ? 4 : 2}
          className={dab.gap ? 'paint-debug-dab paint-debug-dab-gap' : 'paint-debug-dab'}
        />
      ))}
    </svg>
  );
}
