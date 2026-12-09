import { useRef, useState } from 'react';
import { formatSize } from '../../lib/format';
import { useUpload } from './upload-context';

/**
 * File picker for the upload drawer (step 3c.7b-3, P6): a visible
 * «Выбрать файл» button driving a hidden-but-focusable
 * <input type="file" multiple> (accept from GET /api/config), plus a
 * drag-over highlight. Files come from the page-level queue
 * (useUpload), so they survive the drawer closing.
 *
 * A drop here queues the files and stopPropagation-s, so the
 * window-level drop handler (the global overlay in LibraryPage) does not
 * add the same files a second time.
 */
export function UploadDropZone() {
  const { addFiles, config, configPending } = useUpload();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);

  const allowedExtensions = config?.allowedUploadExtensions ?? [];
  // Picker hint from the same config the validation uses; an empty list
  // means "no hint" (validation still enforces the list).
  const accept = allowedExtensions.join(',') || undefined;
  const extensionsLabel = allowedExtensions.join(', ');
  const preparing = configPending || config === undefined;

  return (
    <div
      className={dragOver ? 'upload-dropzone upload-dropzone-active' : 'upload-dropzone'}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes('Files')) {
          event.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        // This zone already queued the files: keep the window-level drop
        // handler (global overlay) from adding them again.
        event.stopPropagation();
        setDragOver(false);
        addFiles(event.dataTransfer.files);
      }}
    >
      <button
        type="button"
        className="upload-browse"
        disabled={preparing}
        onClick={() => inputRef.current?.click()}
      >
        Выбрать файл
      </button>
      <span className="upload-dropzone-hint">
        {preparing ? (
          'Подготовка загрузки…'
        ) : extensionsLabel ? (
          <>
            До {formatSize(config?.maxUploadBytes ?? 0)} · {extensionsLabel}
          </>
        ) : (
          `До ${formatSize(config?.maxUploadBytes ?? 0)}`
        )}
      </span>
      <input
        ref={inputRef}
        className="upload-input"
        type="file"
        accept={accept}
        multiple
        aria-label="Файлы для загрузки"
        onChange={(event) => {
          addFiles(event.target.files ?? []);
          // Allow re-selecting the same file afterwards.
          event.target.value = '';
        }}
      />
    </div>
  );
}
