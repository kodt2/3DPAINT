import { deleteModel } from '../../api/models';
import type { AppConfig } from '../../api/config';
import {
  PresignedUploadError,
  startPresignedUpload,
} from './presigned-upload-client';
import { messageForRejectedFile, validateUploadFile } from './validate-upload';

/**
 * Upload queue (step 3c.4, reworked in step 5.3 for the presigned flow):
 * at most `concurrency` files in flight (default 2), per-file status,
 * cancel and retry. Framework-agnostic — the React panel subscribes
 * through useSyncExternalStore.
 *
 * Each file goes through the presigned pipeline (create -> direct PUT to
 * S3 -> complete); see presigned-upload-client.ts. A model that the current
 * client is still working on is reported through getHiddenModelIds() so the
 * library list does not render its Pending row as a second, flickering
 * card.
 */

export type UploadStatus =
  | { state: 'queued' }
  | { state: 'preparing' }
  | { state: 'uploading'; progress: number } // 0..1
  | { state: 'checking' }
  | { state: 'processing' }
  | { state: 'done' }
  | { state: 'canceled' }
  | { state: 'error'; message: string; retryable: boolean };

export interface UploadItem {
  id: string;
  fileName: string;
  sizeBytes: number;
  status: UploadStatus;
}

export interface UploadQueueOptions {
  config: AppConfig;
  /** Max files uploading in parallel. Default 2. */
  concurrency?: number;
  /** Called after each settled item; `ok` = the upload succeeded. */
  onSettled?: (ok: boolean) => void;
  /** The server answered 401: the session is gone, go to /spa/login. */
  onSessionExpired?: () => void;
}

export type UploadQueueListener = () => void;

export class UploadQueue {
  private items: UploadItem[] = [];
  private readonly fileById = new Map<string, File>();
  private readonly handles = new Map<string, { abort: () => void }>();
  private readonly modelIdByItemId = new Map<string, string>();
  /**
   * Final model id per row, kept after the upload settles so the UI can
   * link a «Готово» row to the viewer (`modelIdByItemId` is dropped on
   * settle because it drives the hidden-row set).
   */
  private readonly finalModelIdByItemId = new Map<string, string>();
  private readonly listeners = new Set<UploadQueueListener>();
  /**
   * Model ids left behind by a failed attempt (the row is still Pending).
   * A retry starts a fresh create and deletes the stale row best-effort —
   * an automatic retry of the same id would risk duplicating the record.
   */
  private readonly staleModelIds = new Map<string, string>();
  private readonly config: AppConfig;
  private readonly concurrency: number;
  private readonly onSettled?: (ok: boolean) => void;
  private readonly onSessionExpired?: () => void;
  private active = 0;
  private nextId = 1;
  /**
   * Cached hidden-id snapshot: useSyncExternalStore requires a stable
   * reference between emissions, so it is recomputed on emit() only.
   */
  private hiddenIds: ReadonlySet<string> = new Set<string>();

  constructor(options: UploadQueueOptions) {
    this.config = options.config;
    this.concurrency = options.concurrency ?? 2;
    this.onSettled = options.onSettled;
    this.onSessionExpired = options.onSessionExpired;
  }

  /** A new array on every change (useSyncExternalStore snapshot). */
  getItems(): readonly UploadItem[] {
    return this.items;
  }

  /**
   * The model ids this client still works on (created, not yet finalized).
   * The library list hides these rows: the queue row is the only widget
   * for them, and the list refetches after the upload settles. Stable
   * reference between emissions (useSyncExternalStore snapshot).
   */
  getHiddenModelIds(): ReadonlySet<string> {
    return this.hiddenIds;
  }

  /**
   * The model id of a row: the live one while it is in flight, the final
   * one after it settles.
   */
  getModelId(itemId: string): string | undefined {
    return this.modelIdByItemId.get(itemId) ?? this.finalModelIdByItemId.get(itemId);
  }

  subscribe(listener: UploadQueueListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Adds files to the queue. Each file is pre-validated against the config
   * first; a rejected file gets an immediate (non-retryable) error row and
   * is never sent.
   */
  addFiles(files: File[]): void {
    const additions: UploadItem[] = files.map((file) => {
      const id = `upload-${this.nextId++}`;
      this.fileById.set(id, file);
      const validation = validateUploadFile(file, this.config);
      return {
        id,
        fileName: file.name,
        sizeBytes: file.size,
        status: validation.ok
          ? { state: 'queued' }
          : {
              state: 'error',
              message: messageForRejectedFile(file, validation.reason, this.config),
              retryable: false,
            },
      };
    });
    if (additions.length > 0) {
      this.items = [...this.items, ...additions];
      this.emit();
      this.pump();
    }
  }

  /** Cancels a queued or in-flight item (an in-flight upload is aborted). */
  cancel(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item) {
      return;
    }
    const state = item.status.state;
    if (
      state === 'queued' ||
      state === 'preparing' ||
      state === 'uploading' ||
      state === 'checking' ||
      state === 'processing'
    ) {
      // queued: no request in flight; the other states: the client aborts
      // (deleting the Pending row best-effort when it exists) and settles
      // the row as canceled.
      if (state !== 'queued') {
        this.handles.get(id)?.abort();
      }
      this.modelIdByItemId.delete(id);
      this.setStatus(id, { state: 'canceled' });
      this.emit();
      this.onSettled?.(false);
    }
  }

  /** Re-queues a retryable error item. */
  retry(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || item.status.state !== 'error' || !item.status.retryable) {
      return;
    }
    this.setStatus(id, { state: 'queued' });
    this.emit();
    this.pump();
  }

  private pump(): void {
    while (this.active < this.concurrency) {
      const next = this.items.find((i) => i.status.state === 'queued');
      if (!next) {
        break;
      }
      this.start(next.id);
    }
  }

  private start(id: string): void {
    const file = this.fileById.get(id);
    if (!file) {
      return;
    }
    // A previous attempt left a Pending row behind: remove it before the
    // fresh create (best effort; the server cleanup is the fallback).
    const staleId = this.staleModelIds.get(id);
    if (staleId !== undefined) {
      this.staleModelIds.delete(id);
      void deleteModel(staleId).catch(() => {
        // Best effort: the background cleanup removes expired Pending rows.
      });
    }
    this.active += 1;
    this.setStatus(id, { state: 'preparing' });
    const processingTimeoutMs =
      typeof this.config.processingTimeoutSeconds === 'number' &&
      this.config.processingTimeoutSeconds > 0
        ? this.config.processingTimeoutSeconds * 1000
        : undefined;
    const handle = startPresignedUpload(
      file,
      {
        onPhase: (phase) => {
          const item = this.items.find((i) => i.id === id);
          if (!item || item.status.state === 'canceled' || item.status.state === 'done' || item.status.state === 'error') {
            return; // the row was settled already (e.g. canceled)
          }
          if (phase === 'prepare') {
            this.setStatus(id, { state: 'preparing' });
          } else if (phase === 'uploading') {
            this.setStatus(id, { state: 'uploading', progress: 0 });
          } else if (phase === 'processing') {
            this.setStatus(id, { state: 'processing' });
          } else {
            this.setStatus(id, { state: 'checking' });
          }
        },
        onProgress: (progress) => {
          const item = this.items.find((i) => i.id === id);
          if (item && item.status.state === 'uploading') {
            this.setStatus(id, {
              state: 'uploading',
              progress: progress.total > 0 ? progress.loaded / progress.total : 0,
            });
          }
        },
        onModelId: (modelId) => {
          this.modelIdByItemId.set(id, modelId);
          this.finalModelIdByItemId.set(id, modelId);
          this.emit(); // the hidden-id set changed
        },
      },
      { processingTimeoutMs },
    );
    this.handles.set(id, handle);
    void handle.done.then(
      () => this.settle(id, true),
      (err: unknown) => this.settle(id, false, err),
    );
  }

  private settle(id: string, ok: boolean, err?: unknown): void {
    this.active = Math.max(0, this.active - 1);
    this.handles.delete(id);
    const wasHidden = this.modelIdByItemId.delete(id);

    if (ok) {
      this.setStatus(id, { state: 'done' });
      this.emit();
      this.onSettled?.(true);
    } else if (err instanceof PresignedUploadError && err.canceled) {
      // cancel() already set the status; just refresh the hidden ids.
      if (wasHidden) {
        this.emit();
      }
    } else {
      const message = toErrorMessage(err);
      this.setStatus(id, { state: 'error', message, retryable: isRetryable(err) });
      this.emit();
      this.onSettled?.(false);
      if (err instanceof PresignedUploadError) {
        if (err.status === 401) {
          this.onSessionExpired?.();
        }
        if (err.modelId !== undefined) {
          // The create step had succeeded: the row is Pending (or Failed
          // after a 422) and a retry must not duplicate it. Remember it so
          // the next attempt deletes it first. For a 422 the row is the
          // visible Failed card, so keep it visible: do not remember.
          if (err.status !== 422) {
            this.staleModelIds.set(id, err.modelId);
          }
        }
      }
    }
    if (wasHidden) {
      this.emit();
    }
    this.pump();
  }

  private setStatus(id: string, status: UploadStatus): void {
    this.items = this.items.map((i) => (i.id === id ? { ...i, status } : i));
    this.emit();
  }

  private emit(): void {
    this.hiddenIds = this.computeHiddenIds();
    this.listeners.forEach((listener) => listener());
  }

  private computeHiddenIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const item of this.items) {
      const state = item.status.state;
      if (state === 'preparing' || state === 'uploading' || state === 'checking') {
        const modelId = this.modelIdByItemId.get(item.id);
        if (modelId !== undefined) {
          ids.add(modelId);
        }
      }
    }
    return ids;
  }
}

/** Maps a failed presigned upload to the user-facing message (Russian). */
function toErrorMessage(err: unknown): string {
  if (err instanceof PresignedUploadError) {
    if (err.status === 401) {
      return 'Сессия истекла — войдите снова.';
    }
    if (err.expiredLink) {
      return 'Ссылка для загрузки истекла или стала недействительной. Нажмите «Повторить», чтобы начать заново.';
    }
    if (err.status === 409) {
      return 'Файл не найден на сервере. Нажмите «Повторить», чтобы загрузить заново.';
    }
    if (err.detail !== undefined) {
      // Server wording (429 quota, 422 format/size, 400 validation).
      return err.detail;
    }
    if (err.status !== undefined && err.status >= 500) {
      return 'Сервер временно недоступен. Попробуйте ещё раз.';
    }
    if (err.kind === 'network') {
      return 'Нет соединения с сервером. Проверьте сеть и попробуйте ещё раз.';
    }
    if (err.status !== undefined) {
      return `Не удалось загрузить (код ${err.status}).`;
    }
  }
  return 'Не удалось загрузить. Попробуйте ещё раз.';
}

/**
 * Retry policy (step 5.3): the client already marks transport failures
 * (network, 5xx, 429 quota, 403 expired link, 409 missing object) and
 * content errors (400/422) accordingly; the queue only honors the flag.
 */
function isRetryable(err: unknown): boolean {
  if (err instanceof PresignedUploadError) {
    return err.retryable;
  }
  return true;
}
