import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { logout, meQueryKey, useMe } from '../../api/auth';

const MOBILE_QUERY = '(max-width: 768px)';

/** Focusable elements for the drawer focus trap (WCAG 2.4.3). */
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]), input, select, textarea';

/**
 * True when `query` currently matches. SSR-safe enough for the SPA
 * (window exists at render time; the initial state is read lazily).
 */
function useMediaQuery(query: string): boolean {
  // useSyncExternalStore keeps the hook in sync with the (external)
  // media-query engine without setState-in-effect.
  return useSyncExternalStore(
    (callback) => {
      const mql = window.matchMedia(query);
      mql.addEventListener('change', callback);
      return () => mql.removeEventListener('change', callback);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/**
 * Initials for the avatar circle: up to two leading letters of the
 * user's name words (legacy design: local initial, no external service,
 * DISCREPANCIES.md #23).
 */
function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  const initials = parts.map((part) => part[0]?.toUpperCase() ?? '').join('');
  return initials || '3D';
}

interface SidebarProps {
  /** Drawer open state (mobile only; the desktop sidebar is static). */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens the upload drawer (step 3c.7b-3); the mobile menu closes first. */
  onUploadClick: () => void;
  /** In-flight uploads — the badge on the «Загрузить» entry. */
  activeUploads: number;
}

/**
 * App sidebar (step 3c.7b-2, P4; the legacy .sidebar, LEGACY_UI.md §3).
 *
 * Desktop (>=769px): a static 320px column — profile (initials avatar +
 * name + login), navigation (only the real «Библиотека» entry), «Выйти».
 * Mobile (<=768px): the same column becomes a drawer with a backdrop:
 * focus moves into it on open (and back to the opener on close), Tab is
 * trapped, Esc / backdrop click / route change close it, and the main
 * content is inert while it is open (LibraryPage).
 *
 * The dead legacy entries («Избранное», «Общие проекты», «Мастерская
 * раскраски») and the order tracker are deliberately NOT ported
 * (PORT_PLAN.md P4).
 */
export function Sidebar({ open, onOpenChange, onUploadClick, activeUploads }: SidebarProps) {
  const { data: me } = useMe();
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const drawerOpen = isMobile && open;
  const location = useLocation();
  const asideRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);

  // Focus management: on open — focus the close button (and remember the
  // opener to return to); on close — return focus to the opener.
  useEffect(() => {
    if (drawerOpen) {
      openerRef.current = (document.activeElement as HTMLElement | null) ?? null;
      closeRef.current?.focus();
    } else if (openRef.current) {
      const opener = openerRef.current;
      if (opener && document.contains(opener)) {
        opener.focus();
      }
    }
    openRef.current = drawerOpen;
  }, [drawerOpen]);

  // Keyboard: Esc closes, Tab is trapped inside the drawer.
  useEffect(() => {
    if (!drawerOpen) {
      return;
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onOpenChange(false);
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const root = asideRef.current;
      if (!root) {
        return;
      }
      const focusables = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.getClientRects().length > 0,
      );
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen, onOpenChange]);

  // A route change closes the drawer (e.g. «Выйти» navigates to /login).
  const pathAtOpen = useRef<string | null>(null);
  useEffect(() => {
    if (drawerOpen) {
      if (pathAtOpen.current === null) {
        pathAtOpen.current = location.pathname;
      } else if (location.pathname !== pathAtOpen.current) {
        onOpenChange(false);
      }
    } else {
      pathAtOpen.current = null;
    }
  }, [drawerOpen, location.pathname, onOpenChange]);

  const displayName = me?.fullName ?? me?.login ?? 'Пользователь';
  const loginName = me?.login ?? '';

  const asideProps = drawerOpen
    ? { role: 'dialog' as const, 'aria-modal': true as const, 'aria-label': 'Меню' }
    : { 'aria-label': 'Меню' };

  return (
    <>
      {drawerOpen && (
        <div
          className="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => onOpenChange(false)}
        />
      )}
      <aside
        ref={asideRef}
        id="app-sidebar"
        className={drawerOpen ? 'app-sidebar app-sidebar-open' : 'app-sidebar'}
        {...asideProps}
      >
        <header className="sidebar-head">
          <button
            ref={closeRef}
            type="button"
            className="sidebar-close"
            aria-label="Закрыть меню"
            onClick={() => onOpenChange(false)}
          >
            <svg
              viewBox="0 0 24 24"
              width="1.3rem"
              height="1.3rem"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>
        <div className="sidebar-profile">
          <span className="sidebar-avatar" aria-hidden="true">
            {initialsOf(displayName)}
            <span className="sidebar-status-dot" />
          </span>
          <div className="sidebar-profile-meta">
            <p className="sidebar-name" title={displayName}>
              {displayName}
            </p>
            {loginName && (
              <p className="sidebar-login" title={loginName}>
                {loginName}
              </p>
            )}
          </div>
        </div>
        <nav className="sidebar-nav" aria-label="Разделы">
          <ul className="sidebar-nav-list">
            <li>
              <Link to="/library" className="sidebar-nav-item" aria-current="page">
                <svg
                  className="sidebar-nav-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="M12 3 3 8l9 5 9-5-9-5Z" />
                  <path d="M3 13l9 5 9-5" />
                </svg>
                <span>Библиотека</span>
              </Link>
            </li>
            <li className="sidebar-upload-item">
              <button
                type="button"
                className="sidebar-upload-trigger"
                aria-label={
                  activeUploads > 0
                    ? `Загрузить, активных загрузок: ${activeUploads}`
                    : 'Загрузить'
                }
                onClick={() => {
                  // Close the mobile menu first (otherwise the click is
                  // swallowed by the backdrop / focus trap), then open the
                  // upload drawer.
                  onOpenChange(false);
                  onUploadClick();
                }}
              >
                <svg
                  className="sidebar-nav-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="M12 16V4" />
                  <path d="m6 10 6-6 6 6" />
                  <path d="M4 20h16" />
                </svg>
                <span>Загрузить</span>
              </button>
              {activeUploads > 0 && (
                <span className="sidebar-upload-badge" aria-hidden="true">
                  {activeUploads}
                </span>
              )}
            </li>
          </ul>
        </nav>
        <div className="sidebar-footer">
          <LogoutButton />
        </div>
      </aside>
    </>
  );
}

/** «Выйти» (moved from the library content into the sidebar, 3c.7b-2). */
function LogoutButton() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function handleLogout() {
    setBusy(true);
    setFailed(false);
    try {
      await logout();
      queryClient.setQueryData(meQueryKey, null);
      navigate('/login', { replace: true });
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <div className="sidebar-logout-wrap">
      <button type="button" className="sidebar-logout" onClick={handleLogout} disabled={busy}>
        {busy ? 'Выход…' : 'Выйти'}
      </button>
      {failed && (
        <p role="alert" className="form-error">
          Не удалось завершить сеанс, попробуйте ещё раз.
        </p>
      )}
    </div>
  );
}
