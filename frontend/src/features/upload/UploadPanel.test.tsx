import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../auth/testUtils';
import { hiddenModelIds } from './hidden-model-ids';
import { UploadPanel } from './UploadPanel';

type Entry = {
  file: File;
  resolve: () => void;
  reject: (err: unknown) => void;
  abort: () => void;
  phase: (p: 'prepare' | 'uploading' | 'checking') => void;
  progress: (loaded: number, total: number) => void;
  modelId: (id: string) => void;
};

const h = vi.hoisted(() => {
  const started: Entry[] = [];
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
  return { started, PresignedUploadError };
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
    const entry: Entry = {
      file,
      resolve: () => undefined,
      reject: () => undefined,
      abort: () => undefined,
      phase: (p) => callbacks?.onPhase?.(p),
      progress: (loaded, total) => callbacks?.onProgress?.({ loaded, total }),
      modelId: (id) => callbacks?.onModelId?.(id),
    };
    entry.abort = () => entry.reject(new h.PresignedUploadError({ kind: 'http', phase: 'uploading', canceled: true }));
    h.started.push(entry);
    return {
      done: new Promise<void>((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = (err: unknown) => reject(err);
      }),
      abort: () => entry.abort(),
    };
  },
}));

vi.mock('../../api/config', () => ({
  appConfigQueryKey: ['appConfig'],
  getAppConfig: vi.fn(() =>
    Promise.resolve({ maxUploadBytes: 10_000, allowedUploadExtensions: ['.glb'] }),
  ),
}));

function pickFiles(name: string, size = 10) {
  const input = screen.getByLabelText('Файлы для загрузки (GLB)') as HTMLInputElement;
  const file = new File([new Uint8Array(size)], name);
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

async function openDropzone() {
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Выбрать файлы (GLB)' })).toBeTruthy();
  });
}

beforeEach(() => {
  h.started.length = 0;
  hiddenModelIds.set(new Set());
});

describe('UploadPanel (presigned flow)', () => {
  it('uploads a valid GLB and shows the done state', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.glb');
    await waitFor(() => expect(h.started.length).toBe(1));
    h.started[0].resolve();
    await waitFor(() => expect(screen.getByText('Готово')).toBeTruthy());
    expect(h.started.length).toBe(1);
    expect(h.started[0].file.name).toBe('model.glb');
  });

  it('walks through the phases: preparation, progress percent, checking', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.glb', 100);
    await waitFor(() => expect(h.started.length).toBe(1));

    await waitFor(() => expect(screen.getByText('Подготовка…')).toBeTruthy());
    h.started[0].phase('uploading');
    await waitFor(() => expect(screen.getByText('Загрузка… 0%')).toBeTruthy());
    h.started[0].progress(50, 100);
    await waitFor(() => expect(screen.getByText('Загрузка… 50%')).toBeTruthy());
    h.started[0].phase('checking');
    await waitFor(() => expect(screen.getByText('Проверка…')).toBeTruthy());

    h.started[0].resolve();
    await waitFor(() => expect(screen.getByText('Готово')).toBeTruthy());
  });

  it('rejects a non-GLB file locally, without any upload', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.stl');
    await waitFor(() =>
      expect(screen.getByText('Допускается только формат .glb.')).toBeTruthy(),
    );
    expect(h.started.length).toBe(0);
    // A client-side rejection offers no retry.
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('rejects an oversized file locally and names the limit', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('big.glb', 20_000);
    await waitFor(() => expect(screen.getByText(/лимит/)).toBeTruthy());
    expect(h.started.length).toBe(0);
  });

  it('lets the user cancel a queued file', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('a.glb');
    pickFiles('b.glb');
    pickFiles('c.glb'); // the third waits: max 2 in flight
    await waitFor(() => expect(screen.getByText('В очереди')).toBeTruthy());

    const cancelButtons = screen.getAllByRole('button', { name: 'Отменить' });
    fireEvent.click(cancelButtons[cancelButtons.length - 1]);
    await waitFor(() => expect(screen.getByText('Отменено')).toBeTruthy());
    expect(h.started.length).toBe(2);
  });

  it('offers a retry for a 500 and re-uploads on click', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.glb');
    await waitFor(() => expect(h.started.length).toBe(1));
    h.started[0].reject(
      new h.PresignedUploadError({ kind: 'http', phase: 'checking', status: 500, retryable: true }),
    );

    await waitFor(() =>
      expect(screen.getByText('Сервер временно недоступен. Попробуйте ещё раз.')).toBeTruthy(),
    );
    expect(h.started.length).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => expect(h.started.length).toBe(2));
  });

  it('aborts a preparing upload on Отменить', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.glb');
    await waitFor(() => expect(h.started.length).toBe(1));
    await waitFor(() => expect(screen.getByText('Подготовка…')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Отменить' }));
    await waitFor(() => expect(screen.getByText('Отменено')).toBeTruthy());
  });

  it('aborts an uploading file on Отменить', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.glb');
    await waitFor(() => expect(h.started.length).toBe(1));
    h.started[0].phase('uploading');
    await waitFor(() => expect(screen.getByText(/Загрузка…/)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Отменить' }));
    await waitFor(() => expect(screen.getByText('Отменено')).toBeTruthy());
  });

  it('publishes the in-flight model id as hidden for the library list', async () => {
    renderWithProviders(<UploadPanel />);
    await openDropzone();

    pickFiles('model.glb');
    await waitFor(() => expect(h.started.length).toBe(1));
    h.started[0].modelId('model-1');

    await waitFor(() =>
      expect(hiddenModelIds.current.has('model-1')).toBe(true),
    );

    h.started[0].resolve();
    await waitFor(() => expect(hiddenModelIds.current.size).toBe(0));
  });
});
