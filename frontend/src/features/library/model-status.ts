/**
 * Display labels and badge classes for the Models API `status` field
 * (step 5.1, ADR 0020; restyled 3c.7b-2 after the legacy .badge set,
 * which showed a green «Ready for Print» badge for finished models).
 *
 * v1 semantics: every model the SPA knows is `Ready`; the other statuses
 * are reserved for the processing pipeline (step 5.2+). The library card
 * shows a badge for every known status; a missing/empty status shows none.
 */
const LABELS: Record<string, string> = {
  Pending: 'Ожидание загрузки',
  Uploaded: 'Загружено',
  Processing: 'Обработка…',
  Ready: 'Готово',
  Failed: 'Ошибка обработки',
};

const BADGE_CLASSES: Record<string, string> = {
  Pending: 'library-card-status-pending',
  Uploaded: 'library-card-status-uploaded',
  Processing: 'library-card-status-processing',
  Ready: 'library-card-status-ready',
  Failed: 'library-card-status-failed',
};

/**
 * Label for a model status, or null when no badge must be shown (missing
 * or empty status). Unknown (future) statuses fall back to the raw value
 * so a new backend state stays visible instead of being silently hidden.
 */
export function modelStatusLabel(status: string | null | undefined): string | null {
  if (status === null || status === undefined || status === '') {
    return null;
  }
  return LABELS[status] ?? status;
}

/**
 * Badge modifier class for a model status, or null when no badge is shown.
 * Unknown statuses use the neutral base style (no modifier).
 */
export function modelStatusBadgeClass(status: string | null | undefined): string | null {
  if (status === null || status === undefined || status === '') {
    return null;
  }
  return BADGE_CLASSES[status] ?? 'library-card-status-unknown';
}
