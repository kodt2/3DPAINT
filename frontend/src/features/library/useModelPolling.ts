import { useEffect, useRef } from 'react';

/**
 * How often the library refetches the models list while at least one
 * model is still in the processing pipeline (step 6.1).
 */
export const MODEL_POLL_INTERVAL_MS = 4000;

/**
 * Non-terminal statuses (ModelDto.status, casing as in model-status.ts /
 * the Models API DTO) that keep the list polling: the file is uploaded
 * but the processing pipeline has not reached Ready/Failed yet.
 */
const POLLING_STATUSES: ReadonlySet<string> = new Set(['Uploaded', 'Processing']);

/**
 * Polls the models list while any model is still being processed
 * (step 6.1).
 *
 * Calls `refetch` every {@link MODEL_POLL_INTERVAL_MS} (fixed-delay
 * setTimeout chain) as long as at least one model has a non-terminal
 * status (`Uploaded` / `Processing`); stops when the list is
 * `undefined`/empty or every model reached a terminal status
 * (`Ready` / `Failed` or any other value).
 *
 * The polling pauses while the browser tab is hidden
 * (`document.visibilityState === 'hidden'`): no refetch happens and the
 * timer does not accumulate missed ticks. On becoming visible again the
 * list is refetched immediately and the interval continues from there.
 *
 * The returned flag is `true` while the polling cycle is active, i.e.
 * while a non-terminal model is present (a visibility pause keeps it
 * `true` — the cycle resumes when the tab becomes visible again). The
 * timer and the `visibilitychange` listener are cleaned up on every
 * dependency change and on unmount.
 *
 * @param models current models page items (only `status` is read);
 *               `undefined` before the first fetch
 * @param refetch refetches the models list (the caller's query refetch)
 * @returns whether the polling cycle is active
 */
export function useModelPolling(
  models: readonly { status?: string | null }[] | undefined,
  refetch: () => void,
): boolean {
  // The caller may pass a fresh closure every render; re-running the
  // polling effect on refetch identity changes would reset the interval
  // phase, so the latest refetch is read through a ref instead.
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });

  // Derived per render: the effect below depends on this boolean, not on
  // the (re-created every render) models array, so the interval phase is
  // reset only when a model actually enters/leaves the pipeline.
  const isPolling = (models ?? []).some(
    (model) => typeof model.status === 'string' && POLLING_STATUSES.has(model.status),
  );

  useEffect(() => {
    if (!isPolling) {
      return;
    }

    let timer: number | undefined;
    let disposed = false;

    const arm = (): void => {
      if (disposed) {
        return;
      }
      timer = window.setTimeout(() => {
        timer = undefined;
        refetchRef.current();
        arm();
      }, MODEL_POLL_INTERVAL_MS);
    };

    const disarm = (): void => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        // Resuming: refetch right away, then continue with a fresh
        // interval (no missed ticks accumulate while the tab was hidden).
        refetchRef.current();
        disarm();
        arm();
      } else {
        disarm();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    if (document.visibilityState === 'visible') {
      arm();
    }

    return () => {
      disposed = true;
      disarm();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isPolling]);

  return isPolling;
}
