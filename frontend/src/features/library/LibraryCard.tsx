import { useId, useState } from 'react';
import { Link } from 'react-router';
import { deleteModel, retryModel, type Model } from '../../api/models';
import { downloadFile } from '../../api/versions';
import { formatDate, formatSize } from '../../lib/format';
import { canRetryFailedModel, modelStatusBadgeClass, modelStatusLabel } from './model-status';

/** How many skeleton cards the loading grid shows (one screenful at
 *  1280px with the 320px sidebar is ~4–6 cards; 6 covers 390px too). */
export const SKELETON_COUNT = 6;

/**
 * Loading placeholder grid (3c.7b-2): the same 16:10 preview slot and the
 * same card box as the real cards, so the list never jumps while the page
 * loads (checked by e2e: skeleton and card boxes have identical sizes).
 */
export function LibrarySkeletonGrid({ count }: { count: number }) {
  return (
    <div className="library-loading" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div className="library-skeleton-card" key={i}>
          <div className="library-skeleton library-skeleton-preview" />
          <div className="library-skeleton library-skeleton-line" />
          <div className="library-skeleton library-skeleton-line-short" />
          <div className="library-skeleton library-skeleton-badge" />
          <div className="library-skeleton library-skeleton-actions" />
        </div>
      ))}
    </div>
  );
}

interface LibraryCardProps {
  model: Model;
  onPreviewError: () => void;
  onDeleted: () => void;
  /** A failed model was re-queued: the list should refetch now. */
  onRetried?: () => void;
}

/**
 * Model card (step 3c.2; restyled 3c.7b-2 after the legacy .asset-card).
 *
 * Preview states (fixed 16:10 slot, no layout shift):
 *   - no thumbnail URL or a failed load: the legacy server SVG placeholder
 *     (gradient + cyan frame + extension + truncated name — the same
 *     picture services/models/Services/FileStorageService.cs serves today);
 *   - URL present: <img loading="lazy" decoding="async"> behind a shimmer
 *     skeleton until the image actually loads;
 *   - the Phase 6 real preview plugs into this slot unchanged
 *     (PORT_PLAN.md P5).
 */
export function LibraryCard({ model, onPreviewError, onDeleted, onRetried }: LibraryCardProps) {
  const [confirming, setConfirming] = useState(false);
  // Step 5.1 (ADR 0020): the API now reports the model status. v1 models
  // are Ready (no badge); non-Ready states get a badge so a future
  // processing pipeline is visible in the library.
  const statusLabel = modelStatusLabel(model.status);
  const statusClass = modelStatusBadgeClass(model.status);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Step 6.1: retry of a Failed model. The API decides whether the failure is
  // retryable (409 + failureCode for not-a-GLB/size/limit errors) — the card
  // does not guess, it shows the server's reason.
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  // Step 6.5c-1: "Скачать модель" = the processed GLB (paint baked in), not the
  // upload. The server is the single place that enforces the download right;
  // if it refuses, the card shows the reason instead of a broken file.
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const name = model.name ?? model.id ?? 'model';

  async function handleRetry() {
    setRetrying(true);
    setRetryError(null);
    try {
      await retryModel(model.id ?? '');
      onRetried?.();
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : 'Не удалось повторить обработку.');
    } finally {
      setRetrying(false);
    }
  }

  async function handleDownloadProcessed() {
    setDownloading(true);
    setDownloadError(null);
    try {
      await downloadFile(model.id ?? '', { version: 'latest', target: 'glb' });
    } catch {
      setDownloadError('Скачивание недоступно или файл ещё не готов.');
    } finally {
      setDownloading(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteModel(model.id ?? '');
      setConfirming(false);
      onDeleted();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Не удалось удалить модель.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <li className="library-card">
      <ModelPreview url={model.thumbnailUrl} alt={name} name={name} onError={onPreviewError} />
      <h2 className="library-card-name" title={name}>
        {name}
      </h2>
      <p className="library-card-meta">
        {formatSize(model.sizeBytes ?? 0)} · {formatDate(model.createdAt ?? '')}
      </p>
      {statusLabel && statusClass && (
        // Processing/Uploaded get a soft pulse (library.css) that the
        // prefers-reduced-motion media query turns off; the label is always
        // read from model-status.ts so the badge text is the same everywhere.
        <p className={`library-card-status ${statusClass}`} title={statusLabel} role="status">
          {statusLabel}
        </p>
      )}
      {model.status === 'Failed' && model.failureReason && (
        <p className="library-card-failure">{model.failureReason}</p>
      )}
      {(model.uvOverlap || model.uvTiled) && (
        // Step 6.5c-3: the unwrap is a property of the model, so the card warns
        // before the user opens the paint mode and wonders about a stroke in
        // two places.
        <p className="library-card-uv" title="Особенность развёртки модели, а не ошибка кисти">
          {model.uvOverlapLevel === 'strong'
            ? 'Сильное перекрытие развёртки: штрих повторится в нескольких местах'
            : model.uvOverlapLevel === 'symmetric'
              ? 'Симметричная развёртка: штрих может появиться в зеркальной части'
              : 'Повторяющаяся развёртка: штрих может повториться'}
        </p>
      )}
      {(model.textureVersions ?? 0) > 0 && (
        // Step 6.5c-1: the card shows the paint history without a request.
        <p className="library-card-painted" title="Модель содержит сохранённые версии покраски">
          Изменена · {model.textureVersions} верс.
        </p>
      )}
      <div className="library-card-actions">
        <Link className="library-open-3d" to={`/models/${model.id}`}>
          Открыть
        </Link>
        {model.status === 'Ready' && (model.textureVersions ?? 0) > 0 && (
          <button type="button" onClick={() => void handleDownloadProcessed()} disabled={downloading}>
            {downloading ? 'Скачивание…' : 'Скачать модель'}
          </button>
        )}
        <Link className="library-versions" to={`/models/${model.id}?v=latest`}>
          Версии
        </Link>
        {model.status === 'Failed' && canRetryFailedModel(model.failureCode) && (
          <button type="button" onClick={handleRetry} disabled={retrying}>
            {retrying ? 'Повтор…' : 'Повторить'}
          </button>
        )}
        {confirming ? (
          <>
            <span className="library-confirm-question">Удалить модель?</span>
            <button type="button" className="danger" onClick={handleDelete} disabled={deleting}>
              {deleting ? 'Удаление…' : 'Да, удалить'}
            </button>
            <button type="button" onClick={() => setConfirming(false)} disabled={deleting}>
              Отмена
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => {
              setConfirming(true);
              setDeleteError(null);
            }}
          >
            Удалить
          </button>
        )}
        {(deleteError ?? retryError ?? downloadError) && (
          <p role="alert" className="form-error">
            {deleteError ?? retryError ?? downloadError}
          </p>
        )}
      </div>
    </li>
  );
}

interface ModelPreviewProps {
  url: string | null | undefined;
  /** Alt text = the model name (also the full name in the card heading). */
  alt: string;
  /** Model name for the placeholder text (legacy SVG shows it truncated). */
  name: string;
  onError: () => void;
}

function ModelPreview({ url, alt, name, onError }: ModelPreviewProps) {
  // key={url}: a fresh signed URL after the one-retry refetch remounts the
  // image state, so the retry rule of the list (LibraryPage) is honored.
  return (
    <div className="library-preview-wrap">
      {url ? (
        <ModelPreviewImage key={url} url={url} alt={alt} name={name} onError={onError} />
      ) : (
        <PreviewFallback name={name} />
      )}
    </div>
  );
}

function ModelPreviewImage({
  url,
  alt,
  name,
  onError,
}: {
  url: string;
  alt: string;
  name: string;
  onError: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  if (failed) {
    return <PreviewFallback name={name} />;
  }

  return (
    <>
      <img
        ref={(img) => {
          // An image already complete when mounted (browser cache) does not
          // fire onLoad in some engines — hide the skeleton immediately.
          if (img && img.complete && img.naturalWidth > 0) {
            setLoaded(true);
          }
        }}
        className="library-preview"
        src={url}
        alt={alt}
        width={512}
        height={320}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => {
          setFailed(true);
          onError();
        }}
      />
      {!loaded && <div className="library-preview-skeleton" aria-hidden="true" />}
    </>
  );
}

/**
 * The placeholder: a faithful port of the legacy server-generated SVG
 * (FileStorageService.CreateAndUploadThumbnailAsync, TEMP until Phase 6):
 * 512x320, diagonal #171726 -> #1f0e32 gradient, cyan frame, the file
 * extension and the name truncated to 24 characters.
 */
function PreviewFallback({ name }: { name: string }) {
  const gradientId = `model-preview-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const dot = name.lastIndexOf('.');
  const extension =
    dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '3D';
  const label = name.length > 24 ? `${name.slice(0, 24)}…` : name;

  return (
    <div className="library-preview-fallback" aria-hidden="true">
      <svg
        className="library-placeholder"
        viewBox="0 0 512 320"
        preserveAspectRatio="xMidYMid slice"
        role="presentation"
        focusable="false"
      >
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#171726" />
            <stop offset="100%" stopColor="#1f0e32" />
          </linearGradient>
        </defs>
        <rect width="512" height="320" fill={`url(#${gradientId})`} />
        <rect
          x="24"
          y="24"
          width="464"
          height="272"
          rx="24"
          fill="none"
          stroke="#00F0FF"
          strokeWidth="3"
          strokeOpacity="0.6"
        />
        <text x="48" y="130" fill="#ffffff" fontSize="52" fontFamily="Inter, Arial, sans-serif">
          {extension}
        </text>
        <text
          x="48"
          y="190"
          fill="#9ca4bc"
          fontSize="24"
          fontFamily="Inter, Arial, sans-serif"
        >
          {label}
        </text>
      </svg>
    </div>
  );
}
