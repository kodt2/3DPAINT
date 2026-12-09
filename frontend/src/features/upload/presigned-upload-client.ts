/**
 * Presigned upload client (step 5.3, ADR 0021 §8). The SPA no longer posts
 * file bytes to the Models service; instead:
 *
 *   1. POST /api/models            — the server creates the Pending row and
 *                                    returns the presigned S3 PUT URL;
 *   2. XHR PUT  -> uploadUrl       — the browser uploads directly to S3
 *                                    (cross-origin, signed URL, no cookie;
 *                                    xhr.upload.onprogress gives the %);
 *   3. POST /api/models/{id}/complete — the server validates the object
 *                                    (size, GLB header) and finalizes.
 *
 * XMLHttpRequest is used for step 2 (byte-level progress + abort); the
 * shared `api` client is used for steps 1 and 3, so the single-flight
 * 401/refresh from session.ts applies to them.
 *
 * Cancellation: once the model id is known, an abandoned upload gets a
 * best-effort DELETE /api/models/{id} (the row is Pending until then; the
 * server-side cleanup is the fallback when the delete fails or the page is
 * closed mid-upload). An expired presigned URL (403 on the PUT) is NOT
 * retried automatically — a new create would duplicate the record; the user
 * retries manually and the retry starts fresh (new create + delete of the
 * old Pending row).
 */

import { ApiError } from '../../api/auth';
import { completeModel, createModel, deleteModel, getModel } from '../../api/models';

/** The three observable stages of a presigned upload. */
export type PresignedPhase = 'prepare' | 'uploading' | 'checking' | 'processing';

/**
 * Fallback processing wait when `/api/config` omits `processingTimeoutSeconds`
 * (legacy/mocked test configs). In production the timeout comes from the
 * server's `PROCESSING_TIMEOUT_MINUTES` via `GET /api/config` (TD-46), so
 * the client, worker and server sweep stay aligned from one source.
 */
export const PROCESSING_POLL_INTERVAL_MS = 2000;
export const DEFAULT_PROCESSING_TIMEOUT_MS = 30 * 60 * 1000;

export interface PresignedUploadProgress {
  loaded: number;
  total: number;
}

export interface PresignedUploadErrorInit {
  /** http: the server (Models or S3) answered; network: no answer. */
  kind: 'http' | 'network';
  /** Where the failure happened (which step of the flow). */
  phase: PresignedPhase;
  status?: number;
  /** ProblemDetails `detail` when the error body was a problem document. */
  detail?: string;
  /** The model id, if the create step had already succeeded. */
  modelId?: string;
  /** The queue may offer «Повторить» for retryable failures. */
  retryable?: boolean;
  /**
   * The presigned PUT answered 403: the URL is expired (15 min) or invalid.
   * Never auto-retried (a new create would duplicate the record); the manual
   * retry starts fresh.
   */
  expiredLink?: boolean;
  /** The user cancelled; the queue settles the row as «Отменено». */
  canceled?: boolean;
}

export class PresignedUploadError extends Error {
  readonly kind: 'http' | 'network';
  readonly phase: PresignedPhase;
  readonly status: number | undefined;
  readonly detail: string | undefined;
  readonly modelId: string | undefined;
  readonly retryable: boolean;
  readonly expiredLink: boolean;
  readonly canceled: boolean;

  constructor(init: PresignedUploadErrorInit) {
    super(
      init.detail ??
        `presigned upload ${init.kind} failure (${init.phase})${
          init.status !== undefined ? `, status ${init.status}` : ''
        }`,
    );
    this.name = 'PresignedUploadError';
    this.kind = init.kind;
    this.phase = init.phase;
    this.status = init.status;
    this.detail = init.detail;
    this.modelId = init.modelId;
    this.retryable = init.retryable ?? false;
    this.expiredLink = init.expiredLink ?? false;
    this.canceled = init.canceled ?? false;
  }
}

export interface PresignedUploadResult {
  modelId: string;
}

export interface PresignedUploadHandle {
  /** Resolves when the model is finalized; rejects with PresignedUploadError. */
  readonly done: Promise<PresignedUploadResult>;
  /**
   * Cancels the upload. Aborts the in-flight PUT when one is running; the
   * short create/complete steps are settled once they answer. The model row
   * (if already created) is deleted best-effort. `done` rejects with a
   * `canceled` error.
   */
  abort(): void;
}

export interface PresignedUploadCallbacks {
  /** A stage started (prepare -> uploading -> checking). */
  onPhase?: (phase: PresignedPhase) => void;
  /** Byte-level progress of the S3 PUT (only when the length is computable). */
  onProgress?: (progress: PresignedUploadProgress) => void;
  /** The create step returned the new model id. */
  onModelId?: (modelId: string) => void;
}

const PUT_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * The create/complete steps are short server calls; a 5-minute cap keeps a
 * hung connection from occupying a queue slot forever. A late-arriving
 * create (after the timeout) can leave an orphan Pending row — the same
 * residual case as a closed page, covered by the server cleanup.
 */
const STEP_TIMEOUT_MS = 5 * 60 * 1000;
const GLB_CONTENT_TYPE = 'model/gltf-binary';

/** Races a step promise against the step timeout (network error, retryable). */
function withStepTimeout<T>(promise: Promise<T>, phase: PresignedPhase): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new PresignedUploadError({ kind: 'network', phase, retryable: true })),
      STEP_TIMEOUT_MS,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export interface PresignedUploadOptions {
  /**
   * How often the «Обработка» stage re-reads the model status. Exposed for
   * the tests only (the queue uses the default); production must not poll
   * the single-model endpoint faster than the library list.
   */
  processingPollIntervalMs?: number;
  /**
   * Processing stage timeout in milliseconds (supplied from GET /api/config
   * `processingTimeoutSeconds`, TD-46).
   */
  processingTimeoutMs?: number;
}

export function startPresignedUpload(
  file: File,
  callbacks: PresignedUploadCallbacks = {},
  options: PresignedUploadOptions = {},
): PresignedUploadHandle {
  const pollIntervalMs = options.processingPollIntervalMs ?? PROCESSING_POLL_INTERVAL_MS;
  const processingTimeoutMs = options.processingTimeoutMs ?? DEFAULT_PROCESSING_TIMEOUT_MS;
  let resolveDone: (result: PresignedUploadResult) => void = () => undefined;
  let rejectDone: (err: PresignedUploadError) => void = () => undefined;
  let settled = false;
  let abortRequested = false;
  let modelId: string | undefined;
  let activeXhr: XMLHttpRequest | null = null;

  const done = new Promise<PresignedUploadResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const settle = (fn: () => void) => {
    if (settled) {
      return;
    }
    settled = true;
    fn();
  };

  const fail = (err: PresignedUploadError) => settle(() => rejectDone(err));

  /**
   * The cancel settlement. When the model row exists it is deleted
   * best-effort (a failure only means the row stays Pending until the
   * server cleanup); the queue row is removed either way.
   */
  const cancel = () => {
    if (modelId !== undefined) {
      void deleteModel(modelId).catch(() => {
        // Best effort: the background cleanup removes expired Pending rows.
      });
    }
    settle(() =>
      rejectDone(
        new PresignedUploadError({
          kind: 'http',
          phase: 'uploading',
          modelId,
          canceled: true,
        }),
      ),
    );
  };

  const run = async (): Promise<void> => {
    // -- step 1: create ------------------------------------------------------
    callbacks.onPhase?.('prepare');
    let created;
    try {
      created = await withStepTimeout(
        createModel({
          name: file.name,
          fileName: file.name,
          sizeBytes: file.size,
          contentType: file.type === '' ? GLB_CONTENT_TYPE : file.type,
        }),
        'prepare',
      );
    } catch (err) {
      // Cancel wins: with or without a created row the row is removed from
      // the list (cancel() settles; it deletes only when the id is known).
      if (abortRequested) {
        cancel();
        return;
      }
      fail(toCreateError(err));
      return;
    }
    const { id, uploadUrl, headers } = created;
    if (id === undefined || id === null || uploadUrl === undefined || uploadUrl === null) {
      // Malformed response: if the row was created, remove it (best
      // effort), then fail.
      if (abortRequested) {
        if (id !== undefined && id !== null) {
          modelId = id;
          callbacks.onModelId?.(id);
        }
        cancel();
        return;
      }
      if (id !== undefined && id !== null) {
        void deleteModel(id).catch(() => {
          // Best effort: the background cleanup removes the row.
        });
      }
      fail(new PresignedUploadError({ kind: 'http', phase: 'prepare' }));
      return;
    }
    if (abortRequested) {
      // Cancelled while the create was in flight: the row now exists, so
      // delete it and settle.
      modelId = id;
      callbacks.onModelId?.(id);
      cancel();
      return;
    }
    modelId = id;
    callbacks.onModelId?.(id);

    // -- step 2: direct PUT to S3 --------------------------------------------
    callbacks.onPhase?.('uploading');
    try {
      await putToS3(
        uploadUrl,
        headers ?? {},
        file,
        () => abortRequested,
        {
          onProgress: callbacks.onProgress,
          onXhr: (x) => {
            activeXhr = x;
          },
          onAbort: () => {
            if (!settled) {
              cancel();
            }
          },
        },
      );
    } catch (err) {
      if (abortRequested) {
        // Either onAbort already settled, or the retry was skipped because
        // of the cancel; settle if needed.
        cancel();
        return;
      }
      fail(toPutError(err));
      return;
    }

    // -- step 3: complete ------------------------------------------------------
    callbacks.onPhase?.('checking');
    try {
      await withStepTimeout(completeModel(id), 'checking');
    } catch (err) {
      if (abortRequested) {
        cancel();
        return;
      }
      fail(toCompleteError(err, id));
      return;
    }
    // -- step 4: processing (step 6.1) -------------------------------------
    // complete() answers with the status of the model: "Ready" in the TEMP
    // synchronous mode, "Processing" when the event went to the worker. The
    // row keeps its «Обработка» stage until the model reaches a terminal
    // status, so the panel never claims «Готово» for a model that failed in
    // the worker.
    callbacks.onPhase?.('processing');
    let status = 'Processing';
    try {
      status = (await withStepTimeout(getModel(id), 'processing')).status ?? 'Processing';
    } catch {
      if (abortRequested) {
        cancel();
        return;
      }
      // A read failure after a successful complete is not a failed upload:
      // the library list keeps polling and shows the real status, so the row
      // is reported as done (the model is queued, not lost).
      settle(() => resolveDone({ modelId: id }));
      return;
    }

    const deadline = Date.now() + processingTimeoutMs;
    while (status === 'Processing' || status === 'Uploaded') {
      if (abortRequested) {
        cancel();
        return;
      }
      if (Date.now() > deadline) {
        fail(
          new PresignedUploadError({
            kind: 'http',
            phase: 'processing',
            modelId: id,
            detail:
              'Обработка занимает слишком много времени. Модель останется в библиотеке — ' +
              'её можно запустить повторно из карточки.',
            retryable: true,
          }),
        );
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, pollIntervalMs);
      });
      try {
        status = (await getModel(id)).status ?? 'Processing';
      } catch {
        // Transient read error: keep waiting until the deadline.
      }
    }

    if (status === 'Ready') {
      settle(() => resolveDone({ modelId: id }));
      return;
    }

    // Failed in the worker: the model card in the library shows the reason
    // and offers «Повторить», so the row fails with the state it reached.
    fail(
      new PresignedUploadError({
        kind: 'http',
        phase: 'processing',
        modelId: id,
        detail: 'Обработка модели завершилась ошибкой. Её можно повторить из карточки в библиотеке.',
        retryable: true,
      }),
    );
  };

  void run();

  return {
    done,
    abort: () => {
      if (settled || abortRequested) {
        return;
      }
      abortRequested = true;
      if (activeXhr !== null) {
        // Aborts the PUT; onAbort settles the cancel (with the delete).
        activeXhr.abort();
      } else if (modelId !== undefined) {
        // Between create and the PUT, or during complete: settle now.
        cancel();
      }
      // During the create step (no id yet): nothing to settle yet — once
      // the create answers, the abortRequested branch in run() deletes the
      // fresh row (or settles without one) and the promise cannot hang.
    },
  };
}

/**
 * The S3 PUT. One automatic retry on a transport failure (the first attempt
 * may have been cut mid-transfer; a re-PUT overwrites the object, which is
 * safe). Any HTTP answer is final. A requested cancel stops the retry:
 * re-sending after the row was deleted would orphan the S3 object.
 */
async function putToS3(
  url: string,
  headers: Record<string, string>,
  file: File,
  isAborted: () => boolean,
  opts: {
    onProgress?: (progress: PresignedUploadProgress) => void;
    onXhr: (xhr: XMLHttpRequest | null) => void;
    onAbort: () => void;
  },
): Promise<void> {
  let lastError: PresignedUploadError | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (isAborted()) {
      throw lastError ?? new PresignedUploadError({ kind: 'network', phase: 'uploading' });
    }
    try {
      await putOnce(url, headers, file, opts);
      return;
    } catch (err) {
      if (err instanceof PresignedUploadError && err.kind === 'network' && attempt === 0) {
        lastError = err;
        continue; // one retry on a transport failure
      }
      throw err;
    }
  }
  throw lastError ?? new PresignedUploadError({ kind: 'network', phase: 'uploading' });
}

function putOnce(
  url: string,
  headers: Record<string, string>,
  file: File,
  opts: {
    onProgress?: (progress: PresignedUploadProgress) => void;
    onXhr: (xhr: XMLHttpRequest | null) => void;
    onAbort: () => void;
  },
): Promise<void> {
  const xhr = new XMLHttpRequest();
  // Visible to the handle so abort() can cut the PUT.
  opts.onXhr(xhr);

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      opts.onXhr(null);
      fn();
    };

    xhr.open('PUT', url);
    xhr.timeout = PUT_TIMEOUT_MS;
    // Strictly the headers the server recommended; no extras — an unsigned
    // header can break the signature check or the CORS preflight.
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        opts.onProgress?.({ loaded: event.loaded, total: event.total });
      }
    };
    xhr.onload = () => {
      finish(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        reject(
          new PresignedUploadError({
            kind: 'http',
            phase: 'uploading',
            status: xhr.status,
            detail: parseErrorDetail(xhr.responseText),
            retryable: xhr.status === 403 || xhr.status >= 500,
            expiredLink: xhr.status === 403,
          }),
        );
      });
    };
    xhr.onerror = () => finish(() => reject(new PresignedUploadError({ kind: 'network', phase: 'uploading', retryable: true })));
    xhr.ontimeout = () => finish(() => reject(new PresignedUploadError({ kind: 'network', phase: 'uploading', retryable: true })));
    xhr.onabort = () => finish(() => opts.onAbort());

    xhr.send(file);
  });
}

function toCreateError(err: unknown): PresignedUploadError {
  if (err instanceof PresignedUploadError) {
    return err;
  }
  if (err instanceof ApiError) {
    // 429: the pending quota is a momentary state (retryable); 400: the
    // request content is the problem (not retryable).
    return new PresignedUploadError({
      kind: 'http',
      phase: 'prepare',
      status: err.status,
      detail: err.problem?.detail ?? undefined,
      retryable: err.status === 429 || err.status >= 500,
    });
  }
  return new PresignedUploadError({ kind: 'network', phase: 'prepare', retryable: true });
}

function toPutError(err: unknown): PresignedUploadError {
  if (err instanceof PresignedUploadError) {
    return err;
  }
  return new PresignedUploadError({ kind: 'network', phase: 'uploading', retryable: true });
}

function toCompleteError(err: unknown, id: string): PresignedUploadError {
  if (err instanceof PresignedUploadError) {
    return err;
  }
  if (err instanceof ApiError) {
    // 409: the object is missing (retryable), 404: the row is gone (start
    // fresh), 422: the object was rejected — not retryable, the file
    // itself is the problem (the model is now Failed).
    return new PresignedUploadError({
      kind: 'http',
      phase: 'checking',
      status: err.status,
      detail: err.problem?.detail ?? undefined,
      modelId: id,
      retryable: err.status === 404 || err.status === 409 || err.status === 429 || err.status >= 500,
    });
  }
  return new PresignedUploadError({ kind: 'network', phase: 'checking', modelId: id, retryable: true });
}

/**
 * ProblemDetails `detail` from a JSON error body; undefined for anything
 * else (S3 error bodies are XML and not user-friendly).
 */
function parseErrorDetail(body: string): string | undefined {
  if (!body) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(body) as { detail?: unknown };
    if (typeof parsed.detail === 'string' && parsed.detail.length > 0) {
      return parsed.detail;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
