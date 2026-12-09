import { Link } from 'react-router';
import { formatSize } from '../../lib/format';
import { useUpload } from './upload-context';
import type { UploadItem } from './upload-queue';
import { stagesView } from './upload-stages';
import { UploadPipeline } from './UploadPipeline';

export interface UploadQueueItemProps {
  item: UploadItem;
}

/**
 * One queue row (step 3c.7b-3): file name (truncated with a title tooltip)
 * + size, the pipeline strip, the upload progress bar and the row actions
 * (cancel while in flight, retry for retryable errors, the «Открыть» link
 * for a finished upload). Cancel/retry/model id come from useUpload() so
 * the row stays a pure function of its item.
 */
export function UploadQueueItem({ item }: UploadQueueItemProps) {
  const { cancel, retry, modelIdOf, stageById } = useUpload();
  const { status } = item;
  const cancellable =
    status.state === 'queued' ||
    status.state === 'preparing' ||
    status.state === 'uploading' ||
    status.state === 'checking' ||
    status.state === 'processing';
  const percent = status.state === 'uploading' ? status.progress : null;
  const modelId = status.state === 'done' ? modelIdOf(item.id) : undefined;

  return (
    <li className={`upload-row upload-row-${status.state}`}>
      <div className="upload-row-head">
        <span className="upload-row-name" title={item.fileName}>
          {item.fileName}
        </span>
        <span className="upload-row-size">{formatSize(item.sizeBytes)}</span>
      </div>

      <UploadPipeline stages={stagesView(status, stageById.get(item.id))} percent={percent} />

      {status.state === 'processing' && (
        // Step 6.1: the worker owns the file now; the row keeps the
        // «Обработка» stage until the model reaches Ready/Failed. aria-live
        // is polite: the state change is not urgent, but must be announced
        // (the pipeline has no progress value here).
        <p className="upload-row-processing" role="status">
          Обработка модели…
        </p>
      )}

      {status.state === 'uploading' && (
        <div
          className="upload-progressbar"
          role="progressbar"
          aria-label={`Загрузка ${item.fileName}`}
          aria-valuenow={Math.round(status.progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={`Загрузка ${Math.round(status.progress * 100)}%`}
        >
          {/* scaleX (not width): the fill never triggers a layout pass. */}
          <div
            className="upload-progressbar-fill"
            style={{ transform: `scaleX(${status.progress})` }}
          />
        </div>
      )}

      <div className="upload-row-actions">
        {cancellable && (
          <button type="button" onClick={() => cancel(item.id)}>
            Отменить
          </button>
        )}
        {status.state === 'error' && (
          <>
            <span className="upload-row-error-text">{status.message}</span>
            {status.retryable && (
              <button type="button" onClick={() => retry(item.id)}>
                Повторить
              </button>
            )}
          </>
        )}
        {status.state === 'done' && modelId !== undefined && (
          // The router runs with basename="/spa": the path must NOT repeat
          // the prefix (a `/spa/models/...` target 404s).
          <Link className="upload-row-open" to={`/models/${modelId}`}>
            Открыть
          </Link>
        )}
        {status.state === 'canceled' && <span className="upload-row-canceled">Отменено</span>}
      </div>
    </li>
  );
}
