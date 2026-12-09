import type { StageView } from './upload-stages';

export interface UploadPipelineProps {
  /** Row stages in pipeline order (stagesView output). */
  stages: StageView[];
  /** Upload progress (0..1). Shown on the active «Загрузка» stage only. */
  percent: number | null;
}

/**
 * The pipeline strip of one queue row (step 3c.7b-3): «Подготовка →
 * Загрузка NN% → Проверка → Готово». Presentational — the states come from
 * stagesView() in upload-stages.ts. The active stage carries
 * aria-current="step" so screen readers can report the row's position.
 */
export function UploadPipeline({ stages, percent }: UploadPipelineProps) {
  return (
    <ol className="upload-pipeline" aria-label="Стадии загрузки">
      {stages.map((view) => {
        const active = view.state === 'active';
        const percentSuffix =
          view.stage.id === 'upload' && active && percent !== null
            ? ` ${Math.round(percent * 100)}%`
            : '';
        return (
          <li
            key={view.stage.id}
            className={`upload-stage upload-stage-${view.state}`}
            aria-current={active ? 'step' : undefined}
          >
            {view.stage.label}
            {percentSuffix}
          </li>
        );
      })}
    </ol>
  );
}
