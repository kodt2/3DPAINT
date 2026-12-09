import type { UploadStatus } from './upload-queue';

/**
 * Upload pipeline stages (step 3c.7b-3, P6; «Обработка» added in 6.1). One
 * row walks «Подготовка» -> «Загрузка NN%» -> «Проверка» -> «Обработка» ->
 * «Готово». The «Обработка» stage is the asynchronous part of the pipeline:
 * after complete() the Processing worker takes the model (Uploaded ->
 * Processing -> Ready/Failed), and the row stays on this stage until the
 * model reaches a terminal status (or the stage is marked as failed).
 */
export type StageId = 'prepare' | 'upload' | 'check' | 'process' | 'done';

export interface PipelineStage {
  id: StageId;
  label: string;
}

export const PIPELINE_STAGES: readonly PipelineStage[] = [
  { id: 'prepare', label: 'Подготовка' },
  { id: 'upload', label: 'Загрузка' },
  { id: 'check', label: 'Проверка' },
  { id: 'process', label: 'Обработка' },
  { id: 'done', label: 'Готово' },
];

const ORDER: readonly StageId[] = PIPELINE_STAGES.map((stage) => stage.id);

/** The stage a queue status currently sits on (null: settled without a stage). */
export function currentStageId(status: UploadStatus): StageId | null {
  switch (status.state) {
    case 'queued':
    case 'preparing':
      return 'prepare';
    case 'uploading':
      return 'upload';
    case 'checking':
      return 'check';
    case 'processing':
      return 'process';
    case 'done':
      return 'done';
    case 'canceled':
    case 'error':
      return null;
  }
}

/** True while the row still occupies a slot (drives the shell badge). */
export function isActiveStatus(state: UploadStatus['state']): boolean {
  return (
    state === 'preparing' || state === 'uploading' || state === 'checking' || state === 'processing'
  );
}

export type StageState = 'pending' | 'active' | 'failed' | 'done';

export interface StageView {
  stage: PipelineStage;
  state: StageState;
}

/**
 * Renders the stage list of one row. `reached` is the deepest stage the row
 * ever entered — with an error status it marks the stage that failed
 * (`currentStageId` is null for errors, so it cannot do that alone).
 */
export function stagesView(status: UploadStatus, reached?: StageId): StageView[] {
  const failedIndex =
    status.state === 'error' && reached !== undefined ? ORDER.indexOf(reached) : -1;
  const current = currentStageId(status);
  const activeIndex = failedIndex >= 0 || current === null ? -1 : ORDER.indexOf(current);

  return PIPELINE_STAGES.map((stage, index) => {
    if (failedIndex >= 0) {
      if (index < failedIndex) {
        return { stage, state: 'done' };
      }
      return { stage, state: index === failedIndex ? 'failed' : 'pending' };
    }
    if (status.state === 'done') {
      return { stage, state: 'done' };
    }
    if (index < activeIndex) {
      return { stage, state: 'done' };
    }
    return { stage, state: index === activeIndex ? 'active' : 'pending' };
  });
}
