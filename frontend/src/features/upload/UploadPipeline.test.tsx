import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { UploadStatus } from './upload-queue';
import { UploadPipeline } from './UploadPipeline';
import { stagesView, type StageId } from './upload-stages';

function renderPipeline(status: UploadStatus, reached?: StageId, percent: number | null = null) {
  return render(<UploadPipeline stages={stagesView(status, reached)} percent={percent} />);
}

describe('UploadPipeline (step 3c.7b-3)', () => {
  it('renders the five stages and marks the active one with aria-current', () => {
    renderPipeline({ state: 'uploading', progress: 0.42 }, undefined, 0.42);

    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.textContent?.trim())).toEqual([
      'Подготовка',
      'Загрузка 42%',
      'Проверка',
      'Обработка',
      'Готово',
    ]);
    expect(rows[1].getAttribute('aria-current')).toBe('step');
    expect(rows[0].getAttribute('aria-current')).toBeNull();
  });

  it('shows no percent while the stage holds no progress value', () => {
    renderPipeline({ state: 'preparing' });

    expect(screen.getAllByRole('listitem')[1].textContent?.trim()).toBe('Загрузка');
  });

  it('flags the failed stage instead of an active one', () => {
    renderPipeline({ state: 'error', message: 'boom', retryable: true }, 'check');

    const rows = screen.getAllByRole('listitem');
    expect(rows[2].className).toContain('upload-stage-failed');
    expect(rows[1].className).toContain('upload-stage-done');
    for (const row of rows) {
      expect(row.getAttribute('aria-current')).toBeNull();
    }
  });

  it('marks everything done for a finished upload', () => {
    renderPipeline({ state: 'done' });

    for (const row of screen.getAllByRole('listitem')) {
      expect(row.className).toContain('upload-stage-done');
    }
  });
});
