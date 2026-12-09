import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { formatSize } from '../../lib/format';
import { renderWithProviders } from '../auth/testUtils';
import type { UploadItem } from './upload-queue';
import { UploadContextTestProvider, type UploadContextValue } from './upload-context';
import { UploadPanel } from './UploadPanel';

/**
 * UploadPanel (step 3c.7b-3) no longer owns the queue — it is a view of the
 * page-level UploadProvider, so these tests inject a context value directly.
 * Queue mechanics (concurrency, cancel, retry, phases) stay covered by
 * upload-queue.test.ts; here only the rendering and the a11y contract are
 * checked.
 */
function item(id: string, status: UploadItem['status'], fileName = 'model.glb'): UploadItem {
  return { id, fileName, sizeBytes: 2048, status };
}

function makeValue(
  items: UploadItem[],
  overrides: Partial<UploadContextValue> = {},
): UploadContextValue {
  const activeStates = new Set(['preparing', 'uploading', 'checking']);
  return {
    items,
    activeCount: items.filter((entry) => activeStates.has(entry.status.state)).length,
    stageById: new Map(),
    addFiles: () => undefined,
    cancel: () => undefined,
    retry: () => undefined,
    modelIdOf: () => undefined,
    config: undefined,
    configPending: false,
    configError: false,
    ...overrides,
  };
}

function renderPanel(value: UploadContextValue) {
  return renderWithProviders(
    <UploadContextTestProvider value={value}>
      <UploadPanel />
    </UploadContextTestProvider>,
  );
}

describe('UploadPanel (step 3c.7b-3)', () => {
  it('asks the user to wait while GET /api/config is in flight', () => {
    renderPanel(makeValue([], { configPending: true }));

    expect(screen.getByText('Подготовка загрузки…')).toBeTruthy();
  });

  it('reports a failed config fetch in an alert', () => {
    renderPanel(makeValue([], { configError: true }));

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Не удалось получить настройки загрузки.');
  });

  it('shows the empty-queue hint', () => {
    renderPanel(makeValue([]));

    expect(screen.getByText(/Очередь пуста/)).toBeTruthy();
  });

  it('renders a row per queue item: name, size, stage strip and cancel', () => {
    renderPanel(
      makeValue([
        item('a', { state: 'queued' }, 'a.glb'),
        item('b', { state: 'uploading', progress: 0.42 }, 'b.glb'),
        item('c', { state: 'checking' }, 'c.glb'),
        item('d', { state: 'done' }, 'd.glb'),
        item('e', { state: 'canceled' }, 'e.glb'),
      ]),
    );

    expect(screen.getByText('a.glb')).toBeTruthy();
    // Every row shows its own size; all five share 2048 bytes here.
    expect(screen.getAllByText(formatSize(2048)).length).toBeGreaterThan(0);
    expect(screen.getByText('Загрузка 42%')).toBeTruthy();
    expect(screen.getByText('Отменено')).toBeTruthy();
    // queued + uploading + checking rows offer «Отменить», settled ones do not.
    expect(screen.getAllByRole('button', { name: 'Отменить' })).toHaveLength(3);
  });

  it('exposes the upload progress as a progressbar with percent text', () => {
    renderPanel(makeValue([item('b', { state: 'uploading', progress: 0.42 }, 'b.glb')]));

    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-valuetext')).toBe('Загрузка 42%');
    expect(bar.getAttribute('aria-label')).toBe('Загрузка b.glb');
  });

  it('links a finished upload to the viewer when the model id is known', () => {
    renderPanel(
      makeValue([item('d', { state: 'done' }, 'd.glb')], {
        modelIdOf: (id) => (id === 'd' ? 'model-1' : undefined),
      }),
    );

    const link = screen.getByRole('link', { name: 'Открыть' });
    expect(link.getAttribute('href')).toBe('/spa/models/model-1');
  });

  it('shows the server message and a retry only for retryable failures', () => {
    renderPanel(
      makeValue([
        item('f', { state: 'error', message: 'Квота исчерпана.', retryable: true }, 'f.glb'),
        item('g', { state: 'error', message: 'Допускается только формат .glb.', retryable: false }, 'g.glb'),
      ]),
      );

    expect(screen.getByText('Квота исчерпана.')).toBeTruthy();
    expect(screen.getByText('Допускается только формат .glb.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Повторить' })).toHaveLength(1);
  });

  it('throttles the polite status region to one update per second', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <UploadContextTestProvider value={makeValue([item('b', { state: 'uploading', progress: 0.1 })])}>
          <UploadPanel />
        </UploadContextTestProvider>,
      );
      const status = screen.getByRole('status');
      expect(status.textContent).toContain('Загрузка');

      // A newer message arrives inside the same second: it must wait.
      rerender(
        <UploadContextTestProvider value={makeValue([item('b', { state: 'checking' })])}>
          <UploadPanel />
        </UploadContextTestProvider>,
      );
      expect(status.textContent).toContain('Загрузка');

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(status.textContent).toContain('Проверка');
    } finally {
      vi.useRealTimers();
    }
  });
});
