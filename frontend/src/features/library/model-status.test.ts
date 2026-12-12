import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NON_RETRYABLE_FAILURE_CODES,
  canRetryFailedModel,
  modelStatusBadgeClass,
  modelStatusLabel,
} from './model-status';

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

describe('canRetryFailedModel (TD-47)', () => {
  it('matches the non-retryable codes in contracts/events/failure-codes.json', () => {
    const contractPath = path.resolve(
      process.cwd(),
      '..',
      'contracts',
      'events',
      'failure-codes.json',
    );
    const contract = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      codes: Record<string, { retryable: boolean }>;
    };
    const expectedNonRetryable = Object.entries(contract.codes)
      .filter(([, meta]) => !meta.retryable)
      .map(([code]) => code)
      .sort();

    expect([...NON_RETRYABLE_FAILURE_CODES].sort()).toEqual(expectedNonRetryable);
    for (const code of expectedNonRetryable) {
      expect(canRetryFailedModel(code)).toBe(false);
    }
    expect(canRetryFailedModel('processing_timeout')).toBe(true);
    expect(canRetryFailedModel('render_failed')).toBe(true);
    expect(canRetryFailedModel(null)).toBe(true);
    expect(canRetryFailedModel(undefined)).toBe(true);
  });
});

describe('retry button per failure code (step 6.3, item 3)', () => {
  // One case per code in the contract: the SPA must offer «Повторить» exactly
  // for the codes the server marks retryable (the server stays authoritative
  // and still answers 409 for the permanent ones).
  const contractPath = path.resolve(process.cwd(), '..', 'contracts', 'events', 'failure-codes.json');
  const codes = Object.entries(
    (JSON.parse(readFileSync(contractPath, 'utf8')) as {
      codes: Record<string, { retryable: boolean }>;
    }).codes,
  );

  it.each(codes)('%s -> retry button %s', (code, meta) => {
    expect(canRetryFailedModel(code)).toBe(meta.retryable);
  });

  it('shows the button when the model carries no code (legacy rows)', () => {
    expect(canRetryFailedModel(null)).toBe(true);
    expect(canRetryFailedModel(undefined)).toBe(true);
  });
});
