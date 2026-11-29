import { describe, expect, it } from 'vitest';
import { modelStatusLabel } from './model-status';

describe('modelStatusLabel', () => {
  it('hides the terminal Ready state (no badge for finished models)', () => {
    expect(modelStatusLabel('Ready')).toBeNull();
  });

  it('returns null for missing statuses', () => {
    expect(modelStatusLabel(null)).toBeNull();
    expect(modelStatusLabel(undefined)).toBeNull();
    expect(modelStatusLabel('')).toBeNull();
  });

  it('labels the pipeline statuses in Russian', () => {
    expect(modelStatusLabel('Pending')).toBe('Ожидание загрузки');
    expect(modelStatusLabel('Uploaded')).toBe('Загружено');
    expect(modelStatusLabel('Processing')).toBe('Обработка…');
    expect(modelStatusLabel('Failed')).toBe('Ошибка обработки');
  });

  it('falls back to the raw value for unknown future statuses', () => {
    // A new backend state must stay visible, not be silently hidden.
    expect(modelStatusLabel('Archived')).toBe('Archived');
  });
});
