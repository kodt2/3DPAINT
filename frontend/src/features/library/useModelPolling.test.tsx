import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_POLL_INTERVAL_MS, useModelPolling } from './useModelPolling';

type PollingModels = readonly { status: string }[];

function modelsWithStatuses(...statuses: string[]): PollingModels {
  return statuses.map((status, index) => ({ status, id: `m${index}` }));
}

/** Stubs document.visibilityState (jsdom always reports "visible"). */
function setVisibilityState(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    writable: true,
    value: state,
  });
}

/** Dispatches a real visibilitychange event on document. */
function fireVisibilityChange(): void {
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useModelPolling (step 6.1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    setVisibilityState('visible');
  });

  it('refetches every 4s while a model is Uploaded/Processing and stops once all are Ready/Failed', () => {
    const refetch = vi.fn();
    const { result, rerender } = renderHook(
      ({ models }: { models: PollingModels | undefined }) => useModelPolling(models, refetch),
      { initialProps: { models: modelsWithStatuses('Processing', 'Ready') } },
    );

    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS);
    });
    expect(refetch).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 2);
    });
    expect(refetch).toHaveBeenCalledTimes(3);

    // All terminal: polling stops and no further refetch happens.
    rerender({ models: modelsWithStatuses('Ready', 'Failed') });
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 10);
    });
    expect(refetch).toHaveBeenCalledTimes(3);
  });

  it('does not poll for an undefined or empty list', () => {
    const refetch = vi.fn();
    // The props are the model list itself here: with an object wrapper TS
    // would infer Props from the `undefined` initial value and reject every
    // later rerender.
    const { result, rerender } = renderHook(
      (models: PollingModels | undefined) => useModelPolling(models, refetch),
      { initialProps: undefined as PollingModels | undefined },
    );

    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 5);
    });
    expect(refetch).not.toHaveBeenCalled();

    rerender(modelsWithStatuses());
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 5);
    });
    expect(refetch).not.toHaveBeenCalled();
  });

  it('does not poll when every model is already in a terminal status', () => {
    const refetch = vi.fn();
    const { result } = renderHook(
      ({ models }: { models: PollingModels | undefined }) => useModelPolling(models, refetch),
      { initialProps: { models: modelsWithStatuses('Ready', 'Failed', 'Ready') } },
    );

    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 5);
    });
    expect(refetch).not.toHaveBeenCalled();
  });

  it('stops on unmount (no refetch afterwards)', () => {
    const refetch = vi.fn();
    const { unmount } = renderHook(() => useModelPolling(modelsWithStatuses('Uploaded'), refetch));

    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS);
    });
    expect(refetch).toHaveBeenCalledTimes(1);

    unmount();
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 5);
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('pauses while the tab is hidden and refetches immediately on becoming visible', () => {
    const refetch = vi.fn();
    renderHook(() => useModelPolling(modelsWithStatuses('Processing'), refetch));

    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS);
    });
    expect(refetch).toHaveBeenCalledTimes(1);

    setVisibilityState('hidden');
    act(() => {
      fireVisibilityChange();
    });
    // Hidden: the timer is disarmed, no ticks accumulate.
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 10);
    });
    expect(refetch).toHaveBeenCalledTimes(1);

    setVisibilityState('visible');
    act(() => {
      fireVisibilityChange();
    });
    // Visible again: refetch immediately, without waiting for a tick.
    expect(refetch).toHaveBeenCalledTimes(2);

    // The interval continues from the moment of resuming.
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS);
    });
    expect(refetch).toHaveBeenCalledTimes(3);
  });

  it('does not accumulate ticks when mounted hidden: first visibility refetches once', () => {
    setVisibilityState('hidden');
    const refetch = vi.fn();
    renderHook(() => useModelPolling(modelsWithStatuses('Uploaded'), refetch));

    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 10);
    });
    expect(refetch).not.toHaveBeenCalled();

    setVisibilityState('visible');
    act(() => {
      fireVisibilityChange();
    });
    expect(refetch).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS);
    });
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('does not refetch on visibility change when nothing is polling', () => {
    const refetch = vi.fn();
    renderHook(() => useModelPolling(modelsWithStatuses('Ready'), refetch));

    setVisibilityState('hidden');
    act(() => {
      fireVisibilityChange();
    });
    setVisibilityState('visible');
    act(() => {
      fireVisibilityChange();
    });
    act(() => {
      vi.advanceTimersByTime(MODEL_POLL_INTERVAL_MS * 5);
    });
    expect(refetch).not.toHaveBeenCalled();
  });
});
