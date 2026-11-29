import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../api/config';

/**
 * The presigned upload client is replaced by a controllable fake: each
 * started upload is a promise the test settles or aborts (the abort
 * mimics the client: it rejects with a `canceled` error). The api/models
 * delete is mocked for the stale-Pending-row cleanup on retry.
 */
const h = vi.hoisted(() => {
  class PresignedUploadError extends Error {
    kind: 'http' | 'network';
    phase: 'prepare' | 'uploading' | 'checking';
    status?: number;
    detail?: string;
    modelId?: string;
    retryable: boolean;
    expiredLink: boolean;
    canceled: boolean;
    constructor(init: {
      kind: 'http' | 'network';
      phase: 'prepare' | 'uploading' | 'checking';
      status?: number;
      detail?: string;
      modelId?: string;
      retryable?: boolean;
      expiredLink?: boolean;
      canceled?: boolean;
    }) {
      super(init.detail ?? `${init.kind} ${init.phase}`);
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
  const started: {
    file: File;
    resolve: (value: void | PromiseLike<void>) => void;
    reject: (err: unknown) => void;
    aborted: boolean;
    onPhase: ((p: 'prepare' | 'uploading' | 'checking') => void) | null;
    onProgress: ((p: { loaded: number; total: number }) => void) | null;
    onModelId: ((id: string) => void) | null;
  }[] = [];
  const removeCalls: string[] = [];
  return { PresignedUploadError, started, removeCalls };
});

vi.mock('./presigned-upload-client', () => ({
  PresignedUploadError: h.PresignedUploadError,
  startPresignedUpload: (
    file: File,
    callbacks?: {
      onPhase?: (p: 'prepare' | 'uploading' | 'checking') => void;
      onProgress?: (p: { loaded: number; total: number }) => void;
      onModelId?: (id: string) => void;
    },
  ) => {
    const entry: {
      file: File;
      resolve: (value: void | PromiseLike<void>) => void;
      reject: (err: unknown) => void;
      aborted: boolean;
      onPhase: ((p: 'prepare' | 'uploading' | 'checking') => void) | null;
      onProgress: ((p: { loaded: number; total: number }) => void) | null;
      onModelId: ((id: string) => void) | null;
    } = {
      file,
      resolve: () => undefined,
      reject: () => undefined,
      aborted: false,
      onPhase: callbacks?.onPhase ?? null,
      onProgress: callbacks?.onProgress ?? null,
      onModelId: callbacks?.onModelId ?? null,
    };
    h.started.push(entry);
    return {
      done: new Promise<void>((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = reject;
      }),
      abort: () => {
        entry.aborted = true;
        // The client settles the cancel with a `canceled` error.
        entry.reject(new h.PresignedUploadError({ kind: 'http', phase: 'uploading', canceled: true }));
      },
    };
  },
}));

vi.mock('../../api/models', () => ({
  deleteModel: (id: string) => {
    h.removeCalls.push(id);
    return Promise.resolve();
  },
}));

import { UploadQueue, type UploadItem, type UploadStatus } from './upload-queue';

/** Narrows an item's status to the error variant (tests must read `message`). */
function errorStatus(item: UploadItem): Extract<UploadStatus, { state: 'error' }> {
  if (item.status.state !== 'error') {
    throw new Error(`expected an error status, got ${item.status.state}`);
  }
  return item.status;
}

const CONFIG: AppConfig = { maxUploadBytes: 10_000, allowedUploadExtensions: ['.glb'] };

function file(name = 'a.glb', size = 10): File {
  return new File([new Uint8Array(size)], name);
}

function makeQueue(options: { concurrency?: number; onSettled?: (ok: boolean) => void; onSessionExpired?: () => void } = {}) {
  return new UploadQueue({
    config: CONFIG,
    concurrency: options.concurrency ?? 2,
    onSettled: options.onSettled,
    onSessionExpired: options.onSessionExpired,
  });
}

function items(queue: UploadQueue) {
  return queue.getItems();
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  h.started.length = 0;
  h.removeCalls.length = 0;
});

describe('UploadQueue (presigned flow)', () => {
  it('uploads at most `concurrency` files in parallel', async () => {
    const queue = makeQueue({ concurrency: 2 });
    queue.addFiles([file('a.glb'), file('b.glb'), file('c.glb'), file('d.glb')]);
    await flush();

    expect(h.started.length).toBe(2);
    expect(items(queue)[2].status.state).toBe('queued');
    expect(items(queue)[3].status.state).toBe('queued');

    h.started[0].resolve();
    await flush();
    expect(h.started.length).toBe(3); // the third file started

    h.started[1].resolve();
    h.started[2].resolve();
    await flush();
    expect(h.started.length).toBe(4); // the fourth file started

    h.started[3].resolve();
    await flush();
    expect(items(queue).every((i) => i.status.state === 'done')).toBe(true);
  });

  it('maps the client phases to preparing / uploading / checking', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    expect(items(queue)[0].status.state).toBe('preparing');
    h.started[0].onPhase?.('uploading');
    await flush();
    expect(items(queue)[0].status).toEqual({ state: 'uploading', progress: 0 });
    h.started[0].onProgress?.({ loaded: 25, total: 100 });
    await flush();
    expect(items(queue)[0].status).toEqual({ state: 'uploading', progress: 0.25 });
    h.started[0].onPhase?.('checking');
    await flush();
    expect(items(queue)[0].status.state).toBe('checking');
  });

  it('tracks the model id from create and exposes it as hidden while in flight', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    expect(queue.getHiddenModelIds().size).toBe(0); // no id yet
    h.started[0].onModelId?.('model-1');
    await flush();
    expect([...queue.getHiddenModelIds()]).toEqual(['model-1']);

    h.started[0].resolve();
    await flush();
    expect(queue.getHiddenModelIds().size).toBe(0); // settled: unhide
  });

  it('reports a stable hidden-id snapshot between emissions', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();
    h.started[0].onModelId?.('model-1');
    await flush();
    const snapshot = queue.getHiddenModelIds();
    expect(queue.getHiddenModelIds()).toBe(snapshot);
  });

  it('calls onSettled for real outcomes (success and server error)', async () => {
    const settled: boolean[] = [];
    const queue = makeQueue({ onSettled: (ok) => settled.push(ok) });
    queue.addFiles([file('a.glb'), file('b.glb')]);
    await flush();

    h.started[0].resolve();
    h.started[1].reject(new h.PresignedUploadError({ kind: 'http', phase: 'checking', status: 500, retryable: true }));
    await flush();

    expect(settled).toEqual([true, false]);
  });

  it('aborts an in-flight upload and marks it canceled (one onSettled, no error)', async () => {
    const settled: boolean[] = [];
    const queue = makeQueue({ onSettled: (ok) => settled.push(ok) });
    queue.addFiles([file()]);
    await flush();

    queue.cancel(items(queue)[0].id);
    await flush();

    expect(items(queue)[0].status).toEqual({ state: 'canceled' });
    expect(h.started[0].aborted).toBe(true);
    expect(settled).toEqual([false]);
  });

  it('cancels a queued file without starting it', async () => {
    const queue = makeQueue({ concurrency: 1 });
    queue.addFiles([file('a.glb'), file('b.glb')]);
    await flush();
    expect(h.started.length).toBe(1);

    queue.cancel(items(queue)[1].id);
    await flush();
    expect(items(queue)[1].status).toEqual({ state: 'canceled' });

    h.started[0].resolve();
    await flush();
    expect(h.started.length).toBe(1); // b was never started
  });

  it('never uploads a file rejected by client validation', async () => {
    const queue = makeQueue();
    queue.addFiles([file('big.glb', 20_000)]); // over the 10 000 limit
    await flush();

    expect(h.started.length).toBe(0);
    const item = items(queue)[0];
    expect(errorStatus(item).retryable).toBe(false);
    expect(errorStatus(item).message).toContain('лимит');

    queue.retry(item.id);
    await flush();
    expect(h.started.length).toBe(0); // a non-retryable error stays
  });

  it('rejects a wrong extension before the network', async () => {
    const queue = makeQueue();
    queue.addFiles([file('model.stl')]);
    await flush();

    expect(h.started.length).toBe(0);
    const extItem = items(queue)[0];
    expect(extItem.status).toMatchObject({ state: 'error', retryable: false });
    expect(errorStatus(extItem).message).toContain('.glb');
  });

  it('retries a 500 error once the user asks', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({ kind: 'http', phase: 'checking', status: 500, retryable: true }),
    );
    await flush();
    const fiveHundred = items(queue)[0];
    expect(fiveHundred.status).toMatchObject({ state: 'error', retryable: true });
    expect(errorStatus(fiveHundred).message).toContain('Сервер временно недоступен');

    queue.retry(items(queue)[0].id);
    await flush();
    expect(h.started.length).toBe(2);
  });

  it('shows the server 429 quota detail and offers a retry', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({
        kind: 'http',
        phase: 'prepare',
        status: 429,
        detail: 'Слишком много незавершённых загрузок (лимит 20). Дождитесь завершения загрузки или удалите модель.',
        retryable: true,
      }),
    );
    await flush();
    const item = items(queue)[0];
    expect(item.status).toMatchObject({ state: 'error', retryable: true });
    expect(errorStatus(item).message).toContain('лимит 20');
  });

  it('shows the expired-link message for a 403 on the PUT and offers a retry', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({
        kind: 'http',
        phase: 'uploading',
        status: 403,
        modelId: 'm1',
        retryable: true,
        expiredLink: true,
      }),
    );
    await flush();
    const item = items(queue)[0];
    expect(item.status).toMatchObject({ state: 'error', retryable: true });
    expect(errorStatus(item).message).toContain('истекла');
    expect(errorStatus(item).message).toContain('Повторить');
  });

  it('offers a retry for a 409 (missing object)', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({
        kind: 'http',
        phase: 'checking',
        status: 409,
        modelId: 'm1',
        retryable: true,
      }),
    );
    await flush();
    const item = items(queue)[0];
    expect(item.status).toMatchObject({ state: 'error', retryable: true });
    expect(errorStatus(item).message).toContain('Повторить');
  });

  it('does not retry a 422 content error (the model is Failed on the server)', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({
        kind: 'http',
        phase: 'checking',
        status: 422,
        detail: 'Файл не является GLB: заголовок не соответствует контейнеру glTF.',
        modelId: 'm1',
      }),
    );
    await flush();
    const item = items(queue)[0];
    expect(item.status).toMatchObject({ state: 'error', retryable: false });
    expect(errorStatus(item).message).toContain('не является GLB');

    queue.retry(item.id);
    await flush();
    expect(h.started.length).toBe(1);
  });

  it('deletes the stale Pending row before a retry starts a fresh create', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    // The first attempt left a Pending row behind (409 after the PUT).
    h.started[0].onModelId?.('m-stale');
    h.started[0].reject(
      new h.PresignedUploadError({
        kind: 'http',
        phase: 'checking',
        status: 409,
        modelId: 'm-stale',
        retryable: true,
      }),
    );
    await flush();
    expect(h.removeCalls.length).toBe(0); // nothing deleted on failure itself

    queue.retry(items(queue)[0].id);
    await flush();
    expect(h.started.length).toBe(2);
    expect(h.removeCalls).toEqual(['m-stale']);
  });

  it('treats a network failure as retryable', async () => {
    const queue = makeQueue();
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({ kind: 'network', phase: 'uploading', retryable: true }),
    );
    await flush();
    expect(items(queue)[0].status).toMatchObject({ state: 'error', retryable: true });
    expect(errorStatus(items(queue)[0]).message).toContain('соединения');
  });

  it('fires onSessionExpired on 401 and does not offer a retry', async () => {
    let expired = false;
    const queue = makeQueue({ onSessionExpired: () => (expired = true) });
    queue.addFiles([file()]);
    await flush();

    h.started[0].reject(
      new h.PresignedUploadError({ kind: 'http', phase: 'prepare', status: 401 }),
    );
    await flush();

    expect(expired).toBe(true);
    expect(items(queue)[0].status).toMatchObject({ state: 'error', retryable: false });
    expect(errorStatus(items(queue)[0]).message).toContain('Сессия истекла');
  });

  it('emits a new snapshot on every change (useSyncExternalStore-friendly)', () => {
    const queue = makeQueue();
    const before = queue.getItems();
    queue.addFiles([file()]);
    expect(queue.getItems()).not.toBe(before);
  });
});
