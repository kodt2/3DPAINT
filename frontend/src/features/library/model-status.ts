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

/**
 * Failure codes from `contracts/events/failure-codes.json` where retrying
 * the very same uploaded object cannot succeed (the file itself is invalid or
 * over limits). The server remains authoritative and still enforces 409.
 */
export const NON_RETRYABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'not_glb',
  'size_mismatch',
  'corrupt',
  'limits_exceeded',
  'file_too_large',
  'limit_exceeded',
  'unsupported_extension',
  'unsupported_compression',
  // Paint slice 1 (ADR 0010 §9): the same file/texture cannot succeed by retry.
  'texture_invalid',
  'texture_target_missing',
  // Atlas flow (ADR 0027): the same model either fits the limits or needs a
  // different model — retrying it cannot succeed.
  'atlas_too_large',
  'atlas_unsupported_feature',
  'atlas_invalid',
]);

export function canRetryFailedModel(failureCode: string | null | undefined): boolean {
  return !failureCode || !NON_RETRYABLE_FAILURE_CODES.has(failureCode);
}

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
