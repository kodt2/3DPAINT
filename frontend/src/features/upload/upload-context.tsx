import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { appConfigQueryKey, getAppConfig, type AppConfig } from '../../api/config';
import { modelsListKey } from '../../api/models';
import { hiddenModelIds } from './hidden-model-ids';
import { UploadQueue, type UploadItem } from './upload-queue';
import { currentStageId, isActiveStatus, type StageId } from './upload-stages';

const NO_ITEMS: readonly UploadItem[] = [];
const noopSubscribe = () => () => undefined;

export interface UploadContextValue {
  /** Queue rows, oldest first. Empty until GET /api/config answers. */
  items: readonly UploadItem[];
  /** Rows in flight right now (preparing/uploading/checking) — the shell badge. */
  activeCount: number;
  /**
   * Deepest pipeline stage each row has reached. It survives the error
   * state, so a failed row can still mark the stage it died on.
   */
  stageById: ReadonlyMap<string, StageId>;
  addFiles: (files: FileList | File[]) => void;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  /** Model id of a row: live while in flight, final after it settles. */
  modelIdOf: (id: string) => string | undefined;
  config: AppConfig | undefined;
  configPending: boolean;
  configError: boolean;
}

const UploadContext = createContext<UploadContextValue | null>(null);

// eslint-disable-next-line react-refresh/only-export-components -- the hook is exported next to the provider on purpose: every consumer imports both from this one module
export function useUpload(): UploadContextValue {
  const value = useContext(UploadContext);
  if (!value) {
    throw new Error('useUpload must be used inside <UploadProvider>');
  }
  return value;
}

/** Test helper: inject an upload context value without a real provider. */
export function UploadContextTestProvider({
  value,
  children,
}: {
  value: UploadContextValue;
  children: ReactNode;
}) {
  return <UploadContext.Provider value={value}>{children}</UploadContext.Provider>;
}

/**
 * Page-level upload queue (step 3c.7b-3, P6). The queue lives as long as the
 * page — NOT as long as the upload drawer: closing the drawer must never
 * cancel an in-flight upload, so the queue, the hidden-model-id publishing
 * and the GET /api/config query all moved here from UploadPanel.
 */
export function UploadProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const configQuery = useQuery({ queryKey: appConfigQueryKey, queryFn: getAppConfig });

  const queue = useMemo(() => {
    if (!configQuery.data) {
      return null;
    }
    return new UploadQueue({
      config: configQuery.data,
      concurrency: 2,
      onSettled: () => {
        // A settled upload changes the library either way: a success adds
        // a Ready model, a 422 leaves a Failed row, a cancel/delete removes
        // the hidden Pending row.
        void queryClient.invalidateQueries({ queryKey: modelsListKey });
      },
      onSessionExpired: () => {
        // The cookie is gone: a full reload to the login screen is the
        // honest way out (no router needed here).
        window.location.assign('/spa/login');
      },
    });
  }, [configQuery.data, queryClient]);

  const items = useSyncExternalStore(
    queue ? (cb) => queue.subscribe(cb) : noopSubscribe,
    () => (queue ? queue.getItems() : NO_ITEMS),
  );

  // Publish the set of models the queue still works on; the library list
  // hides those rows (the queue row is the only widget for them).
  const hiddenIds = useSyncExternalStore(
    queue ? (cb) => queue.subscribe(cb) : noopSubscribe,
    () => (queue ? queue.getHiddenModelIds() : hiddenModelIds.EMPTY),
  );
  useEffect(() => {
    hiddenModelIds.set(hiddenIds);
  }, [hiddenIds]);

  // Remember the deepest stage of every row so the error state can still
  // mark the stage the row died on (the queue status itself is stage-less).
  const [stageById, setStageById] = useState<ReadonlyMap<string, StageId>>(() => new Map());
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the row stages are derived from an external store snapshot; recomputing them in an effect keeps the snapshot immutable
    setStageById((prev) => {
      let next: Map<string, StageId> | null = null;
      for (const item of items) {
        const stage = currentStageId(item.status);
        if (stage !== null && prev.get(item.id) !== stage) {
          next ??= new Map(prev);
          next.set(item.id, stage);
        }
      }
      return next ?? prev;
    });
  }, [items]);

  const activeCount = useMemo(
    () => items.filter((item) => isActiveStatus(item.status.state)).length,
    [items],
  );

  const value = useMemo<UploadContextValue>(
    () => ({
      items,
      activeCount,
      stageById,
      addFiles: (files) => {
        const list = Array.from(files);
        if (list.length > 0) {
          queue?.addFiles(list);
        }
      },
      cancel: (id) => queue?.cancel(id),
      retry: (id) => queue?.retry(id),
      modelIdOf: (id) => queue?.getModelId(id),
      config: configQuery.data,
      configPending: configQuery.isPending,
      configError: configQuery.isError,
    }),
    [items, activeCount, stageById, queue, configQuery.data, configQuery.isPending, configQuery.isError],
  );

  return <UploadContext.Provider value={value}>{children}</UploadContext.Provider>;
}
