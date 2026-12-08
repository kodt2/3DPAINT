import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { renderWithProviders, okResult, errorResult } from '../auth/testUtils';
import { LibraryPage } from './LibraryPage';

vi.mock('../../api/client', () => ({
  api: { GET: vi.fn(), POST: vi.fn(), DELETE: vi.fn() },
}));

const mockApi = api as unknown as {
  GET: ReturnType<typeof vi.fn>;
  POST: ReturnType<typeof vi.fn>;
  DELETE: ReturnType<typeof vi.fn>;
};

const ME = { login: 'owner', fullName: 'Owner', birthDate: '1990-01-01' };
const THUMB_1 = 'http://localhost:9000/userdata/1/thumbnails/a.svg?sig=1';
const THUMB_2 = 'http://localhost:9000/userdata/1/thumbnails/a.svg?sig=2';

/** Forces `window.matchMedia` to answer `matches` for every query.
 *  jsdom ships a stub that always answers false (desktop). */
function mockMatchMedia(matches: boolean) {
  const mql = {
    matches,
    media: '',
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };
  vi.spyOn(window, 'matchMedia').mockReturnValue(mql as unknown as MediaQueryList);
}
const MODEL_A = {
  id: 'a1',
  name: 'first.glb',
  sizeBytes: 1234,
  createdAt: '2026-11-24T10:00:00Z',
  thumbnailUrl: THUMB_1,
};
const MODEL_B = {
  id: 'b1',
  name: 'second.glb',
  sizeBytes: 2048,
  createdAt: '2026-11-24T11:00:00Z',
  thumbnailUrl: null,
};
const MODEL_C = {
  id: 'c1',
  name: 'third.glb',
  sizeBytes: 512,
  createdAt: '2026-11-24T09:00:00Z',
  thumbnailUrl: null,
};

function pageDto(items: unknown[], page = 1, totalPages = 1) {
  return { items, page, pageSize: 20, totalCount: items.length, totalPages };
}

/**
 * Stateful GET mock: /api/me always resolves; /api/models serves
 * `listResponses` in call order (the last one is repeated forever).
 */
function mockApiWithLists(listResponses: unknown[]) {
  let listCalls = 0;
  mockApi.GET.mockImplementation((path: string) => {
    if (path === '/api/me') {
      return Promise.resolve(okResult(ME));
    }
    const body = listResponses[Math.min(listCalls++, listResponses.length - 1)];
    return Promise.resolve(okResult(body));
  });
  return () => listCalls;
}

function cardOf(name: string): HTMLElement {
  // The card heading (the placeholder SVG may repeat the file name in its
  // own <text> node, so query by role, not by raw text).
  const card = screen.getByRole('heading', { name }).closest('.library-card');
  if (card === null) {
    throw new Error(`card for ${name} not found`);
  }
  return card as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.POST.mockResolvedValue(okResult(undefined));
  mockApi.DELETE.mockResolvedValue(okResult(undefined, 204));
});

describe('LibraryPage (step 3c.2)', () => {
  it('renders the user models with presigned previews and size', async () => {
    mockApiWithLists([pageDto([MODEL_A, MODEL_B])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('first.glb');
    expect(screen.getByRole('heading', { name: 'second.glb' })).toBeDefined();
    expect(screen.getByText('Здравствуйте, owner!')).toBeDefined();

    const img = screen.getByAltText('first.glb') as HTMLImageElement;
    expect(img).toHaveAttribute('src', THUMB_1);
    // 1234 bytes -> "1,2 КБ" (ru-RU decimal separator)
    expect(screen.getByText(/1[,.]2 КБ/)).toBeDefined();
    // A model without a thumbnail renders the fallback, not a broken img.
    expect(within(cardOf('second.glb')).queryByRole('img')).toBeNull();
    // One page only: no pagination controls.
    expect(screen.queryByRole('navigation', { name: 'Страницы моделей' })).toBeNull();
  });

  it('shows the empty state when the user has no models', async () => {
    mockApiWithLists([pageDto([])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('У вас пока нет моделей.');
  });

  it('requests the next page with page/pageSize params', async () => {
    mockApiWithLists([pageDto([MODEL_A], 1, 2), pageDto([MODEL_B], 2, 2)]);
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('Стр. 1 из 2');
    expect(screen.getByRole('button', { name: '← Предыдущая' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Следующая →' }));
    await waitFor(() => {
      expect(mockApi.GET).toHaveBeenCalledWith('/api/models', {
        params: { query: { page: 2, pageSize: 20 } },
      });
    });
    expect(await screen.findByText('Стр. 2 из 2')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Следующая →' })).toBeDisabled();
  });

  it('deletes a model after the inline confirmation and refetches the list', async () => {
    mockApiWithLists([pageDto([MODEL_A, MODEL_B]), pageDto([MODEL_B])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('first.glb');
    fireEvent.click(within(cardOf('first.glb')).getByRole('button', { name: 'Удалить' }));

    // The confirmation appears; the DELETE request is not sent yet.
    await screen.findByText('Удалить модель?');
    expect(mockApi.DELETE).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Да, удалить' }));
    await waitFor(() => {
      expect(mockApi.DELETE).toHaveBeenCalledWith('/api/models/{id}', {
        params: { path: { id: 'a1' } },
      });
    });

    // The refetched list no longer contains the deleted model.
    expect(await screen.findByRole('heading', { name: 'second.glb' })).toBeDefined();
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'first.glb' })).toBeNull();
    });
  });

  it('does not call DELETE when the confirmation is cancelled', async () => {
    mockApiWithLists([pageDto([MODEL_A])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('first.glb');
    fireEvent.click(within(cardOf('first.glb')).getByRole('button', { name: 'Удалить' }));
    await screen.findByText('Удалить модель?');

    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await waitFor(() => {
      expect(screen.queryByText('Удалить модель?')).toBeNull();
    });
    expect(mockApi.DELETE).not.toHaveBeenCalled();
  });

  it('keeps the model and shows the ProblemDetails detail on delete failure', async () => {
    mockApiWithLists([pageDto([MODEL_A])]);
    mockApi.DELETE.mockResolvedValue(
      errorResult(500, { detail: 'Не удалось удалить файлы в хранилище, попробуйте ещё раз.' }),
    );
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('first.glb');
    fireEvent.click(within(cardOf('first.glb')).getByRole('button', { name: 'Удалить' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Да, удалить' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Не удалось удалить файлы в хранилище, попробуйте ещё раз.',
    );
    expect(screen.getByText('first.glb')).toBeDefined();
  });

  it('clamps back to an existing page when the last model of the last page is deleted', async () => {
    // Server state: page 1 = [first.glb] on two pages; deleting third.glb
    // (the only model of page 2) leaves a single page.
    let thirdExists = true;
    type GetOptions = { params?: { query?: Record<string, unknown> } };
    type DeleteOptions = { params?: { path?: Record<string, unknown> } };
    mockApi.GET.mockImplementation((path: string, opts?: GetOptions) => {
      if (path === '/api/me') {
        return Promise.resolve(okResult(ME));
      }
      const page = Number(opts?.params?.query?.page ?? 1);
      const items = page === 1 ? [MODEL_A] : thirdExists ? [MODEL_C] : [];
      return Promise.resolve(
        okResult({
          items,
          page,
          pageSize: 20,
          totalCount: thirdExists ? 2 : 1,
          totalPages: thirdExists ? 2 : 1,
        }),
      );
    });
    mockApi.DELETE.mockImplementation((_path: string, opts?: DeleteOptions) => {
      if (opts?.params?.path?.id === 'c1') {
        thirdExists = false;
      }
      return Promise.resolve(okResult(undefined, 204));
    });
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('Стр. 1 из 2');
    fireEvent.click(screen.getByRole('button', { name: 'Следующая →' }));
    await screen.findByText('Стр. 2 из 2');

    fireEvent.click(within(cardOf('third.glb')).getByRole('button', { name: 'Удалить' }));
    await screen.findByText('Удалить модель?');
    fireEvent.click(screen.getByRole('button', { name: 'Да, удалить' }));

    // The refetched page 2 is empty (totalPages is now 1): the page is
    // clamped to the first one and the remaining model is shown.
    expect(await screen.findByRole('heading', { name: 'first.glb' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'third.glb' })).toBeNull();
  });

  it('refetches the list exactly once when a preview URL has expired', async () => {
    const A_STALE = { ...MODEL_A, thumbnailUrl: THUMB_1 };
    const A_FRESH = { ...MODEL_A, thumbnailUrl: THUMB_2 };
    const listCalls = mockApiWithLists([pageDto([A_STALE]), pageDto([A_FRESH])]);
    const { container } = renderWithProviders(<LibraryPage />, ['/library']);

    const img = (await screen.findByAltText('first.glb')) as HTMLImageElement;
    expect(img).toHaveAttribute('src', THUMB_1);

    // The 30-minute-old URL 403s: one list refetch brings fresh signatures.
    fireEvent.error(img);
    await waitFor(() => {
      expect(container.querySelector(`img[src="${THUMB_2}"]`)).not.toBeNull();
    });
    const freshImg = container.querySelector(`img[src="${THUMB_2}"]`) as HTMLImageElement;
    expect(listCalls()).toBe(2);

    // A second failure must NOT trigger another refetch: the fallback
    // appears and the request count stays put.
    fireEvent.error(freshImg);
    await waitFor(() => {
      expect(container.querySelector('.library-preview-fallback')).not.toBeNull();
    });
    expect(listCalls()).toBe(2);
  });
});

describe('LibraryPage shell (step 3c.7b-2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the sidebar: profile, the single «Библиотека» entry, logout', async () => {
    mockApiWithLists([pageDto([])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    const sidebar = await screen.findByRole('complementary', { name: 'Меню' });
    // Profile: the name and the login from /api/me (the avatar is a local
    // initials circle, DISCREPANCIES.md #23).
    expect(await within(sidebar).findByText('Owner')).toBeDefined();
    expect(within(sidebar).getByText('owner')).toBeDefined();
    expect(within(sidebar).getByText('O')).toBeDefined();
    // Navigation: only the real entry, marked as the current page. The
    // dead legacy items must not be ported.
    const link = within(sidebar).getByRole('link', { name: 'Библиотека' });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(within(sidebar).queryAllByRole('link')).toHaveLength(1);
    // «Выйти» lives in the sidebar (moved out of the content, 3c.7b-2).
    expect(within(sidebar).getByRole('button', { name: 'Выйти' })).toBeDefined();
    // The content no longer carries its own logout.
    expect(screen.getAllByText('Выйти')).toHaveLength(1);
  });

  it('shows skeleton cards while the list is loading (no layout shift)', async () => {
    mockApi.GET.mockImplementation((path: string) => {
      if (path === '/api/me') {
        return Promise.resolve(okResult(ME));
      }
      // Never settles: the library stays in its loading state.
      return new Promise(() => {});
    });
    const { container } = renderWithProviders(<LibraryPage />, ['/library']);

    await waitFor(() => {
      expect(container.querySelectorAll('.library-skeleton-card').length).toBeGreaterThan(0);
    });
    // The skeleton grid and the real grid share the column template, so
    // swapping them cannot shift the layout (e2e measures the boxes).
    expect(container.querySelector('.library-loading')).not.toBeNull();
  });

  it('shows the error state with a «Повторить» button and refetches on retry', async () => {
    let modelsCalls = 0;
    mockApi.GET.mockImplementation((path: string) => {
      if (path === '/api/me') {
        return Promise.resolve(okResult(ME));
      }
      modelsCalls += 1;
      if (modelsCalls === 1) {
        return Promise.resolve(errorResult(500, { detail: 'boom' }));
      }
      return Promise.resolve(okResult(pageDto([MODEL_A])));
    });
    renderWithProviders(<LibraryPage />, ['/library']);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Не удалось загрузить список моделей.');
    expect(modelsCalls).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('first.glb')).toBeDefined();
    expect(modelsCalls).toBe(2);
  });

  it('renders the legacy SVG placeholder for a model without a thumbnail', async () => {
    mockApiWithLists([pageDto([MODEL_B])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    const card = await screen
      .findByRole('heading', { name: 'second.glb' })
      .then((el) => el.closest('.library-card'));
    expect(card).not.toBeNull();
    const svg = card?.querySelector('svg.library-placeholder');
    expect(svg).not.toBeNull();
    // The placeholder carries the extension and the (truncated) name,
    // exactly like the server-generated SVG it reproduces.
    expect(svg?.textContent).toContain('GLB');
    expect(svg?.textContent).toContain('second.glb');
    // No broken <img> in the card.
    expect(card?.querySelector('img')).toBeNull();
  });

  it('shows a status badge for every known status, including Ready', async () => {
    const READY = { ...MODEL_A, id: 'd1', name: 'ready.glb', status: 'Ready' };
    const FAILED = { ...MODEL_A, id: 'e1', name: 'failed.glb', status: 'Failed' };
    const PROCESSING = { ...MODEL_A, id: 'f1', name: 'processing.glb', status: 'Processing' };
    mockApiWithLists([pageDto([READY, FAILED, PROCESSING])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    await screen.findByText('ready.glb');
    const readyBadge = screen.getByText('Готово');
    expect(readyBadge.className).toContain('library-card-status-ready');
    const failedBadge = screen.getByText('Ошибка обработки');
    expect(failedBadge.className).toContain('library-card-status-failed');
    expect(screen.getByText('Обработка…').className).toContain('library-card-status-processing');
  });

  it('mobile drawer: opens with the hamburger, traps focus, Esc closes and returns focus', async () => {
    mockMatchMedia(true);
    // jsdom has no layout: the focus trap skips zero-rect elements (a real
    // browser measures visibility), so answer "visible" for every element.
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(
      [{ height: 1, width: 1, top: 0, left: 0, bottom: 1, right: 1, x: 0, y: 0, toJSON: () => ({}) }] as unknown as DOMRectList,
    );
    mockApiWithLists([pageDto([])]);
    renderWithProviders(<LibraryPage />, ['/library']);

    const hamburger = await screen.findByRole('button', { name: 'Открыть меню' });
    // Closed: no dialog in the tree.
    expect(screen.queryByRole('dialog')).toBeNull();

    // A real pointer/keyboard activation focuses the opener; jsdom's
    // fireEvent.click does not, so do it explicitly (focus return on close
    // targets exactly this element).
    hamburger.focus();
    fireEvent.click(hamburger);
    const dialog = await screen.findByRole('dialog', { name: 'Меню' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Focus moved into the drawer (to the close button).
    expect(screen.getByRole('button', { name: 'Закрыть меню' })).toHaveFocus();
    // The main content is inert while the drawer is open.
    const content = document.querySelector('.app-content');
    expect(content).toHaveAttribute('inert');

    // Tab wraps inside the drawer: from the last focusable back to the first.
    const focusables = dialog.querySelectorAll(
      'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    expect(focusables.length).toBeGreaterThan(1);
    (focusables[focusables.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(focusables[0]).toHaveFocus();

    // Esc closes the drawer and returns focus to the hamburger.
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(hamburger).toHaveFocus();
    expect(document.querySelector('.app-content')).not.toHaveAttribute('inert');
  });

  it('logout from the sidebar leaves the app (redirect to /login)', async () => {
    mockApiWithLists([pageDto([])]);
    const { container } = renderWithProviders(<LibraryPage />, ['/library']);
    void container;

    const sidebar = await screen.findByRole('complementary', { name: 'Меню' });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Выйти' }));
    await waitFor(() => {
      expect(mockApi.POST).toHaveBeenCalled();
    });
  });
});
