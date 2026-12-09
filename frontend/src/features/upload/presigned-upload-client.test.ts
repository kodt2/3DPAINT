import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The API layer (create/complete/delete) is mocked; the S3 PUT goes through
 * a controllable XMLHttpRequest fake, so the real xhr.upload.onprogress /
 * abort mechanics are exercised.
 */

type ProgressEvent = { loaded: number; total: number; lengthComputable: boolean };

class FakeXHR {
  static instances: FakeXHR[] = [];

  status = 0;
  responseText = '';
  timeout = 0;
  url = '';
  method = '';
  readonly headers = new Map<string, string>();
  sentBody: unknown = null;
  upload = {
    onprogress: null as ((event: ProgressEvent) => void) | null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  send(body: unknown): void {
    this.sentBody = body;
    FakeXHR.instances.push(this);
  }

  abort(): void {
    this.onabort?.();
  }

  // -- test helpers ---------------------------------------------------------
  respond(status: number, body = ''): void {
    this.status = status;
    this.responseText = body;
    this.onload?.();
  }

  failNetwork(): void {
    this.onerror?.();
  }

  fireProgress(loaded: number, total: number): void {
    this.upload.onprogress?.({ loaded, total, lengthComputable: true });
  }
}

vi.stubGlobal('XMLHttpRequest', FakeXHR);

const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly problem: { detail?: string; title?: string } | undefined,
    ) {
      super(problem?.detail ?? problem?.title ?? `HTTP ${status}`);
      this.name = 'ApiError';
    }
  }
  const calls = {
    create: vi.fn(),
    complete: vi.fn(),
    remove: vi.fn(),
    get: vi.fn(),
  };
  return {
    ApiError,
    calls,
    auth: { ApiError },
    models: {
      createModel: (body: unknown) => calls.create(body),
      completeModel: (id: string) => calls.complete(id),
      deleteModel: (id: string) => calls.remove(id),
      getModel: (id: string) => calls.get(id),
    },
  };
});

vi.mock('../../api/auth', () => api.auth);
vi.mock('../../api/models', () => api.models);

import {
  PresignedUploadError,
  startPresignedUpload,
  type PresignedPhase,
  type PresignedUploadProgress,
} from './presigned-upload-client';

function makeFile(name = 'model.glb', size = 1024, type = 'model/gltf-binary'): File {
  return new File([new Uint8Array(size)], name, type ? { type } : undefined);
}

function settled(promise: Promise<unknown>): Promise<
  | { ok: true; value: unknown }
  | { ok: false; err: unknown }
> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (err: unknown) => ({ ok: false, err }),
  );
}

function putUrl(): string {
  return 'https://s3.example/models/upload?sig=1';
}

const DEFAULT_CREATE = {
  id: 'm1',
  uploadUrl: putUrl(),
  headers: { 'Content-Type': 'model/gltf-binary' },
  expiresAt: '',
};

function startWith(overrides: {
  create?: unknown; // resolved value or thrown value
  complete?: unknown;
  remove?: unknown;
  /** getModel answers, consumed in order (the «Обработка» poll). */
  get?: unknown[];
}) {
  api.calls.create.mockImplementation(async () => {
    if (overrides.create instanceof Error) {
      throw overrides.create;
    }
    return (overrides.create ?? DEFAULT_CREATE) as never;
  });
  api.calls.complete.mockImplementation(async () => {
    if (overrides.complete instanceof Error) {
      throw overrides.complete;
    }
    return (overrides.complete ?? { id: 'm1', status: 'Ready' }) as never;
  });
  const statuses = overrides.get ?? [{ id: 'm1', status: 'Ready' }];
  let statusIndex = 0;
  api.calls.get.mockImplementation(async () => {
    const next = statuses[Math.min(statusIndex, statuses.length - 1)];
    statusIndex += 1;
    if (next instanceof Error) {
      throw next;
    }
    return next as never;
  });
  api.calls.remove.mockImplementation(async () => {
    if (overrides.remove instanceof Error) {
      throw overrides.remove;
    }
    return undefined as never;
  });
}

const apiError = (status: number, detail?: string) =>
  new api.ApiError(status, detail ? { detail } : undefined);

/** Waits for the n-th PUT XHR to be created (the create step is async). */
async function put(count = 1): Promise<FakeXHR> {
  await vi.waitFor(() => expect(FakeXHR.instances.length).toBeGreaterThanOrEqual(count));
  return FakeXHR.instances[count - 1];
}

beforeEach(() => {
  FakeXHR.instances.length = 0;
  api.calls.create.mockReset();
  api.calls.complete.mockReset();
  api.calls.remove.mockReset();
  // Defaults: the api layer always returns promises.
  api.calls.create.mockImplementation(async () => DEFAULT_CREATE);
  api.calls.complete.mockResolvedValue({ id: 'm1', status: 'Ready' });
  api.calls.remove.mockImplementation(async () => undefined);
});

describe('startPresignedUpload', () => {
  it('runs create -> PUT (with the signed headers) -> complete and resolves the model id', async () => {
    startWith({});
    const phases: PresignedPhase[] = [];
    const progress: PresignedUploadProgress[] = [];
    const modelIds: string[] = [];
    const file = makeFile('model.glb', 512);
    const handle = startPresignedUpload(file, {
      onPhase: (p) => phases.push(p),
      onProgress: (p) => progress.push(p),
      onModelId: (id) => modelIds.push(id),
    });

    const xhr = await put();
    xhr.fireProgress(256, 512);
    xhr.respond(200);

    const result = await settled(handle.done);
    expect(result).toEqual({ ok: true, value: { modelId: 'm1' } });

    expect(api.calls.create).toHaveBeenCalledWith({
      name: 'model.glb',
      fileName: 'model.glb',
      sizeBytes: 512,
      contentType: 'model/gltf-binary',
    });
    expect(xhr.method).toBe('PUT');
    expect(xhr.url).toBe(putUrl());
    // Only the server-recommended headers are sent — nothing extra that
    // could break the signature or the CORS preflight.
    expect([...xhr.headers.entries()]).toEqual([['Content-Type', 'model/gltf-binary']]);
    expect(xhr.sentBody).toBe(file);
    expect(api.calls.complete).toHaveBeenCalledWith('m1');
    expect(phases).toEqual(['prepare', 'uploading', 'checking', 'processing']);
    expect(modelIds).toEqual(['m1']);
    expect(progress).toEqual([{ loaded: 256, total: 512 }]);
  });

  it('keeps the row on «Обработка» until the worker reports Ready (step 6.1)', async () => {
    startWith({
      complete: { id: 'm1', status: 'Processing' },
      get: [{ id: 'm1', status: 'Processing' }, { id: 'm1', status: 'Processing' }, { id: 'm1', status: 'Ready' }],
    });
    const phases: PresignedPhase[] = [];
    api.calls.get.mockClear(); // earlier tests in this file poll too
    const handle = startPresignedUpload(
      makeFile('model.glb', 512),
      { onPhase: (p) => phases.push(p) },
      { processingPollIntervalMs: 1 },
    );
    (await put()).respond(200);

    const result = await settled(handle.done);
    expect(result).toEqual({ ok: true, value: { modelId: 'm1' } });
    expect(phases).toEqual(['prepare', 'uploading', 'checking', 'processing']);
    expect(api.calls.get).toHaveBeenCalledTimes(3);
  });

  it('fails the «Обработка» stage when the worker reports Failed (step 6.1)', async () => {
    startWith({
      complete: { id: 'm1', status: 'Processing' },
      get: [{ id: 'm1', status: 'Processing' }, { id: 'm1', status: 'Failed' }],
    });
    const handle = startPresignedUpload(
      makeFile('model.glb', 512),
      {},
      { processingPollIntervalMs: 1 },
    );
    (await put()).respond(200);

    const result = await settled(handle.done);
    expect(result.ok).toBe(false);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.phase).toBe('processing');
    expect(err.retryable).toBe(true);
    expect(err.modelId).toBe('m1');
  });

  it('defaults the content type to model/gltf-binary when the file has none', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile('model.glb', 10, ''));
    (await put()).respond(200);
    await settled(handle.done);
    expect(api.calls.create.mock.calls[0]?.[0]).toMatchObject({ contentType: 'model/gltf-binary' });
  });

  it('maps a 429 from create to a retryable error with the server detail', async () => {
    startWith({ create: apiError(429, 'Слишком много незавершённых загрузок (лимит 20).') });
    const handle = startPresignedUpload(makeFile());
    const result = await settled(handle.done);
    expect(result.ok).toBe(false);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(429);
    expect(err.retryable).toBe(true);
    expect(err.phase).toBe('prepare');
    expect(err.detail).toContain('лимит 20');
    expect(FakeXHR.instances.length).toBe(0); // the PUT was never attempted
  });

  it('maps a 400 from create to a non-retryable content error', async () => {
    startWith({ create: apiError(400, 'Недопустимый формат.') });
    const handle = startPresignedUpload(makeFile());
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
  });

  it('maps a create transport failure to a retryable network error', async () => {
    startWith({ create: new TypeError('fetch failed') });
    const handle = startPresignedUpload(makeFile());
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.kind).toBe('network');
    expect(err.retryable).toBe(true);
  });

  it('retries the PUT once on a transport failure and succeeds on the second attempt', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile());
    (await put(1)).failNetwork();
    (await put(2)).respond(200);
    const result = await settled(handle.done);
    expect(result.ok).toBe(true);
    expect(FakeXHR.instances.length).toBe(2);
  });

  it('gives up after the second transport failure of the PUT', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile());
    (await put(1)).failNetwork();
    (await put(2)).failNetwork();
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.kind).toBe('network');
    expect(err.phase).toBe('uploading');
    expect(err.retryable).toBe(true);
    expect(FakeXHR.instances.length).toBe(2);
  });

  it('treats a 403 on the PUT as an expired link (retryable, never auto-retried)', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(403, '<Error>AccessDenied</Error>');
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(403);
    expect(err.expiredLink).toBe(true);
    expect(err.retryable).toBe(true);
    // No automatic re-PUT: a new create would duplicate the record.
    expect(FakeXHR.instances.length).toBe(1);
    expect(api.calls.complete).not.toHaveBeenCalled();
  });

  it('treats a 500 on the PUT as retryable without an automatic re-PUT', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(500);
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(500);
    expect(err.retryable).toBe(true);
    expect(FakeXHR.instances.length).toBe(1);
  });

  it('maps a 409 from complete (missing object) to a retryable error with the model id', async () => {
    startWith({ complete: apiError(409, 'Объект не найден.') });
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(200);
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(409);
    expect(err.phase).toBe('checking');
    expect(err.retryable).toBe(true);
    expect(err.modelId).toBe('m1');
  });

  it('maps a 422 from complete (rejected object) to a NON-retryable error', async () => {
    startWith({ complete: apiError(422, 'Файл не является GLB.') });
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(200);
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(422);
    expect(err.retryable).toBe(false);
    expect(err.detail).toBe('Файл не является GLB.');
    expect(err.modelId).toBe('m1');
  });

  it('maps a 404 from complete to a retryable error (start fresh)', async () => {
    startWith({ complete: apiError(404) });
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(200);
    const result = await settled(handle.done);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.status).toBe(404);
    expect(err.retryable).toBe(true);
  });

  it('cancels before the create answers: deletes the fresh row and settles as canceled', async () => {
    let resolveCreate: (value: unknown) => void = () => undefined;
    api.calls.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    api.calls.complete.mockResolvedValue({ id: 'm1', status: 'Ready' });
    const handle = startPresignedUpload(makeFile());
    handle.abort();
    // The create answers after the cancel: the row must be deleted.
    resolveCreate(DEFAULT_CREATE);
    const result = await settled(handle.done);
    expect(result.ok).toBe(false);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.canceled).toBe(true);
    expect(api.calls.remove).toHaveBeenCalledWith('m1');
    expect(FakeXHR.instances.length).toBe(0);
    expect(api.calls.complete).not.toHaveBeenCalled();
  });

  it('cancels mid-PUT: aborts the XHR, deletes the row, settles as canceled', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile());
    await put();
    handle.abort();
    const result = await settled(handle.done);
    expect(result.ok).toBe(false);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.canceled).toBe(true);
    expect(api.calls.remove).toHaveBeenCalledWith('m1');
    expect(api.calls.complete).not.toHaveBeenCalled();
  });

  it('cancels during complete: deletes the row and settles as canceled', async () => {
    api.calls.create.mockResolvedValue(DEFAULT_CREATE);
    let resolveComplete: (value: unknown) => void = () => undefined;
    api.calls.complete.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveComplete = resolve;
        }),
    );
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(200);
    // Let the flow reach the complete step.
    await vi.waitFor(() => expect(api.calls.complete).toHaveBeenCalled());
    handle.abort();
    const result = await settled(handle.done);
    expect(result.ok).toBe(false);
    const err = (result as { err: PresignedUploadError }).err;
    expect(err.canceled).toBe(true);
    expect(api.calls.remove).toHaveBeenCalledWith('m1');
    // The late-arriving complete must not change the outcome.
    resolveComplete({ id: 'm1', status: 'Ready' });
    await vi.waitFor(() => expect(api.calls.complete).toHaveBeenCalledTimes(1));
  });

  it('never resurrects a settled upload (a second abort is a no-op)', async () => {
    startWith({});
    const handle = startPresignedUpload(makeFile());
    (await put()).respond(200);
    const result = await settled(handle.done);
    expect(result.ok).toBe(true);
    handle.abort();
    expect(api.calls.remove).not.toHaveBeenCalled();
  });

  it('survives a failed best-effort delete on cancel', async () => {
    startWith({ remove: new Error('network down') });
    const handle = startPresignedUpload(makeFile());
    await put();
    handle.abort();
    const result = await settled(handle.done);
    expect(result.ok).toBe(false);
    expect((result as { err: PresignedUploadError }).err.canceled).toBe(true);
    // The delete was attempted once and its failure swallowed.
    expect(api.calls.remove).toHaveBeenCalledTimes(1);
  });
});
