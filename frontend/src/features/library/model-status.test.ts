import { describe, expect, it } from 'vitest';
import { modelStatusBadgeClass, modelStatusLabel } from './model-status';

describe('modelStatusLabel', () => {
  it('labels the terminal Ready state (3c.7b-2: the legacy card had a green badge)', () => {
    expect(modelStatusLabel('Ready')).toBe('Готово');
    expect(modelStatusBadgeClass('Ready')).toBe('library-card-status-ready');
  });

  it('returns null for missing statuses', () => {
    expect(modelStatusLabel(null)).toBeNull();
    expect(modelStatusLabel(undefined)).toBeNull();
    expect(modelStatusLabel('')).toBeNull();
    expect(modelStatusBadgeClass(null)).toBeNull();
    expect(modelStatusBadgeClass('')).toBeNull();
  });

  it('labels the pipeline statuses in Russian with distinct badge classes', () => {
    expect(modelStatusLabel('Pending')).toBe('Ожидание загрузки');
    expect(modelStatusLabel('Uploaded')).toBe('Загружено');
    expect(modelStatusLabel('Processing')).toBe('Обработка…');
    expect(modelStatusLabel('Failed')).toBe('Ошибка обработки');
    expect(modelStatusBadgeClass('Pending')).toBe('library-card-status-pending');
    expect(modelStatusBadgeClass('Uploaded')).toBe('library-card-status-uploaded');
    expect(modelStatusBadgeClass('Processing')).toBe('library-card-status-processing');
    expect(modelStatusBadgeClass('Failed')).toBe('library-card-status-failed');
  });

  it('falls back to the raw value for unknown future statuses', () => {
    // A new backend state must stay visible, not be silently hidden.
    expect(modelStatusLabel('Archived')).toBe('Archived');
    expect(modelStatusBadgeClass('Archived')).toBe('library-card-status-unknown');
  });
});
