import { useEffect, useMemo, useRef, useState } from 'react';
import { useUpload } from './upload-context';
import { PIPELINE_STAGES, currentStageId, isActiveStatus } from './upload-stages';
import { UploadQueueItem } from './UploadQueueItem';
import './upload-panel.css';

/** Screen readers drop announcements arriving faster than this. */
const LIVE_MESSAGE_INTERVAL_MS = 1000;

/**
 * Upload queue panel content (step 3c.7b-3, P6): the rows of the queue that
 * lives in <UploadProvider> — the panel itself owns no queue state. It is
 * rendered inside the upload drawer (the drop zone and file input live
 * there, not here) and scrolls its rows when the queue outgrows the panel.
 *
 * Accessibility: one visually-hidden polite live region announces the
 * stage of the row the queue is working on — throttled to at most one
 * announcement per second (useThrottledLiveMessage), because screen
 * readers garble bursts of status updates. The list itself is NOT
 * aria-live: row churn (re-renders on every progress tick) would flood it.
 */
export function UploadPanel() {
  const { items, configPending, configError } = useUpload();

  // The live message follows the first in-flight row («file: stage»).
  // Percent is deliberately out: announcing every tick would defeat the
  // throttle anyway, and the progress bar carries it visually.
  const liveMessage = useMemo(() => {
    for (const item of items) {
      if (!isActiveStatus(item.status.state)) {
        continue;
      }
      const stageId = currentStageId(item.status);
      const label = stageId === null ? undefined : PIPELINE_STAGES.find((s) => s.id === stageId)?.label;
      if (label !== undefined) {
        return `${item.fileName}: ${label}`;
      }
    }
    return '';
  }, [items]);
  const liveText = useThrottledLiveMessage(liveMessage);

  return (
    <section className="upload-panel" aria-label="Загрузка моделей">
      {configPending && <p>Подготовка загрузки…</p>}
      {configError && (
        <p role="alert" className="form-error">
          Не удалось получить настройки загрузки.
        </p>
      )}
      {!configPending && !configError && items.length === 0 && (
        <p className="upload-panel-hint">Очередь пуста — выберите файлы для загрузки.</p>
      )}
      {items.length > 0 && (
        <>
          <ul className="upload-list">
            {items.map((item) => (
              <UploadQueueItem key={item.id} item={item} />
            ))}
          </ul>
          <p role="status" aria-live="polite" className="visually-hidden">
            {liveText}
          </p>
        </>
      )}
    </section>
  );
}

/**
 * Coalesces a fast-changing aria-live text into at most one update per
 * ~second: the latest message always wins (it is kept in a ref), and a
 * single trailing setTimeout flushes it. The timer is cleared on unmount.
 */
function useThrottledLiveMessage(message: string): string {
  const [displayed, setDisplayed] = useState(message);
  const latestRef = useRef(message);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    latestRef.current = message;
    if (timerRef.current !== null) {
      return; // a flush is already scheduled for this window
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setDisplayed(latestRef.current);
    }, LIVE_MESSAGE_INTERVAL_MS);
  }, [message]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  return displayed;
}
