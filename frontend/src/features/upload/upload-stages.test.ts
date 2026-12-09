import { describe, expect, it } from 'vitest';
import type { UploadStatus } from './upload-queue';
import { PIPELINE_STAGES, currentStageId, isActiveStatus, stagesView } from './upload-stages';

const uploading: UploadStatus = { state: 'uploading', progress: 0.42 };
const failed: UploadStatus = { state: 'error', message: 'boom', retryable: true };

function states(status: UploadStatus, reached?: Parameters<typeof stagesView>[1]) {
  return stagesView(status, reached).map((view) => view.state);
}

describe('upload-stages (step 3c.7b-3)', () => {
  it('keeps the five visible stages in order (Обработка since step 6.1)', () => {
    expect(PIPELINE_STAGES.map((stage) => stage.id)).toEqual([
      'prepare',
      'upload',
      'check',
      'process',
      'done',
    ]);
    expect(PIPELINE_STAGES.map((stage) => stage.label)).toEqual([
      'Подготовка',
      'Загрузка',
      'Проверка',
      'Обработка',
      'Готово',
    ]);
  });

  it('maps every queue state to its stage (settled states have none)', () => {
    expect(currentStageId({ state: 'queued' })).toBe('prepare');
    expect(currentStageId({ state: 'preparing' })).toBe('prepare');
    expect(currentStageId(uploading)).toBe('upload');
    expect(currentStageId({ state: 'checking' })).toBe('check');
    expect(currentStageId({ state: 'done' })).toBe('done');
    expect(currentStageId({ state: 'canceled' })).toBeNull();
    expect(currentStageId(failed)).toBeNull();
  });

  it('counts only in-flight states as active', () => {
    expect(isActiveStatus('queued')).toBe(false);
    expect(isActiveStatus('preparing')).toBe(true);
    expect(isActiveStatus('uploading')).toBe(true);
    expect(isActiveStatus('checking')).toBe(true);
    expect(isActiveStatus('done')).toBe(false);
    expect(isActiveStatus('canceled')).toBe(false);
    expect(isActiveStatus('error')).toBe(false);
  });

  it('marks earlier stages done, the current one active, later ones pending', () => {
    expect(states({ state: 'queued' })).toEqual(['active', 'pending', 'pending', 'pending', 'pending']);
    expect(states(uploading)).toEqual(['done', 'active', 'pending', 'pending', 'pending']);
    expect(states({ state: 'checking' })).toEqual(['done', 'done', 'active', 'pending', 'pending']);
    expect(states({ state: 'processing' })).toEqual(['done', 'done', 'done', 'active', 'pending']);
  });

  it('marks every stage done for a settled success', () => {
    expect(states({ state: 'done' })).toEqual(['done', 'done', 'done', 'done', 'done']);
  });

  it('marks the deepest reached stage as failed on an error row', () => {
    expect(states(failed, 'prepare')).toEqual(['failed', 'pending', 'pending', 'pending', 'pending']);
    expect(states(failed, 'upload')).toEqual(['done', 'failed', 'pending', 'pending', 'pending']);
    expect(states(failed, 'check')).toEqual(['done', 'done', 'failed', 'pending', 'pending']);
    // Step 6.1: a model that failed in the worker marks the «Обработка» stage.
    expect(states(failed, 'process')).toEqual(['done', 'done', 'done', 'failed', 'pending']);
    // No recorded stage: nothing is flagged, the row just stops.
    expect(states(failed)).toEqual(['pending', 'pending', 'pending', 'pending', 'pending']);
  });

  it('leaves the stages of a canceled row untouched', () => {
    expect(states({ state: 'canceled' })).toEqual(['pending', 'pending', 'pending', 'pending', 'pending']);
  });
});
