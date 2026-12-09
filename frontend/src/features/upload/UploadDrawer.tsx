import { useEffect, useRef, type ReactNode } from 'react';

/** Focusable elements for the drawer focus trap (WCAG 2.4.3). */
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]), input, select, textarea';

interface UploadDrawerProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}

/**
 * Upload drawer (step 3c.7b-3, P6).
 *
 * Desktop (>=769px): a 420px column docked to the right edge of
 * .app-shell. Mobile (<=768px): a bottom sheet (full width, max-height
 * 88dvh, rounded top). It is position: absolute inside the shell, so
 * opening it never stretches the document.
 *
 * The upload queue does NOT live here: it lives in <UploadProvider>
 * (LibraryPage), so closing the drawer never cancels an in-flight
 * upload. The drawer is only a surface — it unmounts when closed.
 *
 * Accessibility (mirrors the Sidebar mobile drawer): on open, focus
 * moves into the drawer (the close button) and the opener is remembered;
 * on close, focus returns to the opener. Tab/Shift+Tab wrap inside; Esc
 * and a backdrop click close it.
 */
export function UploadDrawer({ open, onClose, children }: UploadDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);

  // Focus management: on open — focus the close button (and remember the
  // opener to return to); on close — return focus to the opener.
  useEffect(() => {
    if (open) {
      openerRef.current = (document.activeElement as HTMLElement | null) ?? null;
      closeRef.current?.focus();
    } else if (openRef.current) {
      const opener = openerRef.current;
      if (opener && document.contains(opener)) {
        opener.focus();
      }
    }
    openRef.current = open;
  }, [open]);

  // Keyboard: Esc closes, Tab is trapped inside the drawer (only while open).
  useEffect(() => {
    if (!open) {
      return;
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const root = panelRef.current;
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
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <>
      <div className="upload-drawer-backdrop" aria-hidden="true" onClick={onClose} />
      <div
        ref={panelRef}
        className="upload-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Загрузка моделей"
      >
        <header className="upload-drawer-head">
          <h2 className="upload-drawer-title">Загрузка моделей</h2>
          <button
            ref={closeRef}
            type="button"
            className="upload-drawer-close"
            aria-label="Закрыть"
            onClick={onClose}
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
        <div className="upload-drawer-body">{children}</div>
      </div>
    </>
  );
}
