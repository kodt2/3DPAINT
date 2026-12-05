import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMe } from '../../api/auth';
import { modelsListKey, useModels } from '../../api/models';
import { hiddenModelIds } from '../upload/hidden-model-ids';
import { UploadPanel } from '../upload/UploadPanel';
import { LibraryCard, SKELETON_COUNT, LibrarySkeletonGrid } from './LibraryCard';
import { Sidebar } from './Sidebar';
import './library.css';

/**
 * Library screen (step 3c.2; 3c.7b-2: the legacy "Premium Dark Asset Hub"
 * shell — a 320px sidebar on desktop, a hamburger + drawer on mobile).
 *
 * Data comes from GET /api/models (owner-scoped in the Models service,
 * ADR 0013). The 3D scene, the upload drawer redesign and the model card
 * content behavior are out of scope for 3c.7b-2 (steps 3c.7b-3/4).
 */
export function LibraryPage() {
  const { data: me } = useMe();
  const [page, setPage] = useState(1);
  const models = useModels(page);
  const queryClient = useQueryClient();

  // Mobile drawer state (the hamburger in the topbar opens it; the drawer
  // closes itself on Esc / backdrop / route change — see Sidebar).
  const [drawerOpen, setDrawerOpen] = useState(false);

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
      <Sidebar open={drawerOpen} onOpenChange={setDrawerOpen} />
      <div className="app-content" inert={drawerOpen}>
        <header className="app-topbar">
          <button
            type="button"
            className="app-menu-toggle"
            aria-label="Открыть меню"
            aria-expanded={drawerOpen}
            aria-controls="app-sidebar"
            onClick={() => setDrawerOpen(true)}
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
          <span className="app-topbar-brand">3DPAINT</span>
        </header>
        <main className="page library-page">
          <div className="library-head">
            <h1 className="library-title">Библиотека</h1>
            {me && <p className="library-greeting">Здравствуйте, {me.login}!</p>}
          </div>

          <UploadPanel />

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
    </div>
  );
}
