import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMe } from '../../api/auth';
import { modelsListKey, useModels } from '../../api/models';
import { hiddenModelIds } from '../upload/hidden-model-ids';
import { UploadProvider, useUpload } from '../upload/upload-context';
import { UploadDrawer } from '../upload/UploadDrawer';
import { UploadDropZone } from '../upload/UploadDropZone';
import { UploadPanel } from '../upload/UploadPanel';
import '../upload/upload-drawer.css';
import { LibraryCard, SKELETON_COUNT, LibrarySkeletonGrid } from './LibraryCard';
import { useModelPolling } from './useModelPolling';
import { Sidebar } from './Sidebar';
import './library.css';

/**
 * Library screen (step 3c.2; 3c.7b-2: the legacy "Premium Dark Asset Hub"
 * shell — a 320px sidebar on desktop, a hamburger + drawer on mobile;
 * 3c.7b-3: the upload queue is page-level, see UploadProvider).
 *
 * Data comes from GET /api/models (owner-scoped in the Models service,
 * ADR 0013). The 3D scene and the model card content behavior are out of
 * scope (steps 3c.7b-4/5).
 */
export function LibraryPage() {
  // The upload queue lives as long as the PAGE, not the upload drawer:
  // closing the drawer must never cancel an in-flight upload, so the
  // provider (queue + GET /api/config + hidden-model publishing) wraps
  // the content and unmounts only with the page.
  return (
    <UploadProvider>
      <LibraryPageContent />
    </UploadProvider>
  );
}

function LibraryPageContent() {
  const { data: me } = useMe();
  const upload = useUpload();
  const [page, setPage] = useState(1);
  const models = useModels(page);
  const queryClient = useQueryClient();

  // Step 6.1: while a model is in the pipeline (Uploaded/Processing) the list
  // refetches until every visible model reaches Ready/Failed. The hook stops
  // when the page unmounts, when no model is non-terminal any more, and
  // pauses itself while the tab is hidden (document.visibilityState).
  useModelPolling(models.data?.items ?? undefined, models.refetch);

  // A retried model goes back to Processing: pull the list once so the
  // badge flips without waiting for the next poll tick.
  const handleRetried = (): void => {
    void models.refetch();
  };

  // The mobile menu drawer (hamburger in the topbar) and the upload
  // drawer (the «Загрузить» trigger in the topbar or the sidebar opens
  // it; both close on Esc / backdrop — see Sidebar / UploadDrawer).
  const [menuOpen, setMenuOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);

  // Step 5.3: models the upload queue is still working on are hidden from
  // the list — the queue row is the only widget for them (no second,
  // flickering «Ожидание загрузки» card). The set is empty before the
  // create step answers and again once the upload settles.
  const hidden = useSyncExternalStore(
    (cb) => hiddenModelIds.subscribe(cb),
    () => hiddenModelIds.current,
  );
  const visibleModels = (models.data?.items ?? []).filter(
    (model) => model.id !== undefined && !hidden.has(model.id),
  );

  // Presigned URLs live for 30 minutes. An expired URL is healed by ONE
  // list refetch per page (fresh signatures); a second failure on the same
  // page renders the fallback and stays quiet. The flag is reset on page
  // change only — not on every refetch — otherwise the "one retry" rule
  // would never hold.
  const previewRetried = useRef(false);
  useEffect(() => {
    previewRetried.current = false;
  }, [page]);

  // After a delete shrinks the list the current page may no longer exist
  // (the last model of the last page was removed); clamp back to the last
  // existing page so the user is not stranded on an empty one.
  useEffect(() => {
    const totalPages = models.data?.totalPages;
    if (totalPages !== undefined && page > totalPages) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the new totalPages are only known after the post-delete refetch; clamping here is the minimal fix (a render-time clamp would require a second query round-trip)
      setPage(Math.max(1, totalPages));
    }
  }, [models.data, page]);

  // Global drag & drop (step 3c.7b-3): while the OS drags FILES over the
  // window, an overlay invites the drop; dropping queues the files and
  // opens the upload drawer. dragenter/dragleave fire on every element
  // boundary, so the counter keeps the overlay up while the drag moves
  // across child elements.
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  // The context value (addFiles with it) is re-created on every queue
  // tick; the window listeners register once and read the latest through
  // a ref.
  const addFilesRef = useRef(upload.addFiles);
  useEffect(() => {
    addFilesRef.current = upload.addFiles;
  });

  useEffect(() => {
    function draggingFiles(event: DragEvent) {
      return Array.from(event.dataTransfer?.types ?? []).includes('Files');
    }
    function onDragEnter(event: DragEvent) {
      if (!draggingFiles(event)) {
        return;
      }
      dragDepth.current += 1;
      setDragActive(true);
    }
    function onDragOver(event: DragEvent) {
      // Without preventDefault the browser would navigate on the drop.
      if (draggingFiles(event)) {
        event.preventDefault();
      }
    }
    function onDragLeave(event: DragEvent) {
      if (!draggingFiles(event)) {
        return;
      }
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) {
        setDragActive(false);
      }
    }
    function onDrop(event: DragEvent) {
      if (!draggingFiles(event) || event.dataTransfer === null) {
        return;
      }
      event.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      addFilesRef.current(event.dataTransfer.files);
      setUploadOpen(true);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        dragDepth.current = 0;
        setDragActive(false);
      }
    }
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  function handlePreviewError() {
    if (previewRetried.current) {
      return;
    }
    previewRetried.current = true;
    void queryClient.invalidateQueries({ queryKey: modelsListKey });
  }

  function handleDeleted() {
    void queryClient.invalidateQueries({ queryKey: modelsListKey });
  }

  function handleRetry() {
    void queryClient.invalidateQueries({ queryKey: modelsListKey });
  }

  return (
    <div className="app-shell">
      <Sidebar
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onUploadClick={() => setUploadOpen(true)}
        activeUploads={upload.activeCount}
      />
      {/* Both drawers close the content with `inert` (WCAG 2.4.3); the
          upload drawer lives OUTSIDE this container, so it stays
          interactive while the content is inert. */}
      <div className="app-content" inert={menuOpen || uploadOpen}>
        <header className="app-topbar">
          <button
            type="button"
            className="app-menu-toggle"
            aria-label="Открыть меню"
            aria-expanded={menuOpen}
            aria-controls="app-sidebar"
            onClick={() => setMenuOpen(true)}
          >
            <svg
              className="app-menu-toggle-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <button
            type="button"
            className="app-upload-toggle"
            aria-label={
              upload.activeCount > 0
                ? `Загрузить, активных загрузок: ${upload.activeCount}`
                : 'Загрузить'
            }
            onClick={() => setUploadOpen(true)}
          >
            <svg
              className="app-upload-toggle-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M12 16V4" />
              <path d="m6 10 6-6 6 6" />
              <path d="M4 20h16" />
            </svg>
            {upload.activeCount > 0 && (
              <span className="app-upload-badge" aria-hidden="true">
                {upload.activeCount}
              </span>
            )}
          </button>
          <span className="app-topbar-brand">3DPAINT</span>
        </header>
        <main className="page library-page">
          <div className="library-head">
            <h1 className="library-title">Библиотека</h1>
            {me && <p className="library-greeting">Здравствуйте, {me.login}!</p>}
          </div>

          {models.isPending && <LibrarySkeletonGrid count={SKELETON_COUNT} />}
          {models.isError && (
            <div className="library-error" role="alert">
              <p>Не удалось загрузить список моделей.</p>
              <button type="button" onClick={handleRetry}>
                Повторить
              </button>
            </div>
          )}

          {models.data && visibleModels.length === 0 && hidden.size === 0 && (
            <div className="library-empty">
              <svg
                className="library-empty-icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M12 3 3 8l9 5 9-5-9-5Z" />
                <path d="M3 13l9 5 9-5" />
              </svg>
              <p>У вас пока нет моделей.</p>
            </div>
          )}

          {visibleModels.length > 0 && (
            <ul className="library-grid">
              {visibleModels.map((model) => (
                <LibraryCard
                  key={model.id}
                  model={model}
                  onPreviewError={handlePreviewError}
                  onDeleted={handleDeleted}
                  onRetried={handleRetried}
                />
              ))}
            </ul>
          )}

          {models.data && (models.data.totalPages ?? 0) > 1 && (
            <nav className="library-pagination" aria-label="Страницы моделей">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
              >
                ← Предыдущая
              </button>
              <span>
                Стр. {models.data.page} из {models.data.totalPages}
              </span>
              <button
                type="button"
                disabled={page >= (models.data.totalPages ?? 1)}
                onClick={() => setPage((p) => p + 1)}
              >
                Следующая →
              </button>
            </nav>
          )}
        </main>
      </div>
      <UploadDrawer open={uploadOpen} onClose={() => setUploadOpen(false)}>
        <UploadDropZone />
        <UploadPanel />
      </UploadDrawer>
      {dragActive && (
        <div className="upload-global-overlay" aria-hidden="true">
          <span>Отпустите файлы, чтобы загрузить</span>
        </div>
      )}
    </div>
  );
}
