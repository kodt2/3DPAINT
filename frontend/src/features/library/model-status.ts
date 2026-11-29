/**
 * Display labels for the Models API `status` field (step 5.1, ADR 0020).
 * v1 semantics: every model the SPA knows is `Ready`; the other statuses
 * are reserved for the processing pipeline (step 5.2+). The library card
 * shows a badge only for a non-Ready status — a finished model has no
 * badge.
 */
const LABELS: Record<string, string> = {
  Pending: 'Ожидание загрузки',
  Uploaded: 'Загружено',
  Processing: 'Обработка…',
  Failed: 'Ошибка обработки',
};

/**
 * Label for a model status, or null when no badge must be shown: missing
 * status, or the terminal `Ready` state. Unknown (future) statuses fall
 * back to the raw value so a new backend state stays visible instead of
 * being silently hidden.
 */
export function modelStatusLabel(status: string | null | undefined): string | null {
  if (status === null || status === undefined || status === '') {
    return null;
  }
  if (status === 'Ready') {
    return null;
  }
  return LABELS[status] ?? status;
}
