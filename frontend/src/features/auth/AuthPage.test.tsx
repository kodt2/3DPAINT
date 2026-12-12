import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/client', () => ({
  api: { GET: vi.fn(), POST: vi.fn() },
}));

import { api } from '../../api/client';
import App from '../../App';
import { LocationProbe } from './LocationProbe';
import { errorResult, okResult, renderWithProviders } from './testUtils';

/**
 * The vi.mock above replaces the generated client with plain vi.fn()s; cast
 * it once so queued results do not have to repeat openapi-fetch's strict
 * FetchResponse shape (the mock never runs the real client).
 */
const mockApi = api as unknown as {
  GET: ReturnType<typeof vi.fn>;
  POST: ReturnType<typeof vi.fn>;
};

const ME = { login: 'user1', fullName: 'User One', birthDate: '1990-05-01' };

function anonMe() {
  // /api/me answers 401 until the login is performed. Sticky: background
  // refetches must not break the test.
  mockApi.GET.mockResolvedValue(errorResult(401, { title: 'Unauthorized' }));
}

/**
 * The two faces share field labels ("Логин", "Пароль"), so label queries
 * are scoped to a face. The hidden face is inert + aria-hidden.
 */
function face(side: 'login' | 'register') {
  const el = document.querySelector<HTMLElement>(`[data-auth-face="${side}"]`);
  if (!el) throw new Error(`face "${side}" not found`);
  return within(el);
}

/**
 * Tests that start on "/" must wait for the IndexRedirect (it awaits
 * /api/me) before the auth screen — and therefore the faces — exist.
 */
async function awaitFace(side: 'login' | 'register') {
  await waitFor(() => {
    if (!document.querySelector(`[data-auth-face="${side}"]`)) {
      throw new Error(`face "${side}" not rendered yet`);
    }
  });
  return face(side);
}

/**
 * The tests start on "/": wait for the IndexRedirect to land on /login
 * (it awaits /api/me) before the form exists.
 */
async function fillLoginForm(user: ReturnType<typeof userEvent.setup>) {
  const f = await awaitFace('login');
  await user.type(await f.findByLabelText('Логин'), ME.login);
  await user.type(await f.findByLabelText('Пароль'), 'correct-pass');
}

async function fillRegisterForm(user: ReturnType<typeof userEvent.setup>) {
  const f = face('register');
  await user.type(await f.findByLabelText('Полное имя'), ME.fullName);
  await user.type(await f.findByLabelText('Дата рождения'), ME.birthDate);
  await user.type(await f.findByLabelText('Логин'), ME.login);
  await user.type(await f.findByLabelText('Пароль'), 'secret-pass-1');
}

function renderApp(initialEntries: string[] = ['/']) {
  renderWithProviders(
    <>
      <App />
      <LocationProbe />
    </>,
    initialEntries,
  );
}

describe('AuthPage — login side (behavior of the old LoginPage)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the 401 ProblemDetails message when credentials are wrong', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockResolvedValue(
      errorResult(401, {
        title: 'Unauthorized',
        status: 401,
        detail: 'Неверный логин или пароль',
      }),
    );

    renderApp();

    await fillLoginForm(user);
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Неверный логин или пароль');
    expect(screen.getByTestId('location')).toHaveTextContent('/login');
  });

  it('logs in and opens the library on success', async () => {
    const user = userEvent.setup();
    // Stateful mock mirroring the real cookie semantics: /api/me answers
    // 401 until the login POST succeeds (sets the cookie), then 200 —
    // the background refetch on the library page must see the session.
    let authenticated = false;
    mockApi.GET.mockImplementation(() =>
      Promise.resolve(authenticated ? okResult(ME) : errorResult(401, { title: 'Unauthorized' })),
    );
    mockApi.POST.mockImplementation(() => {
      authenticated = true;
      return Promise.resolve(okResult(ME));
    });

    renderApp();

    await fillLoginForm(user);
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/library'));
    expect(await screen.findByText('Здравствуйте, user1!')).toBeInTheDocument();
  });

  it('shows per-field errors for a 400 validation response', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockResolvedValue(
      errorResult(400, {
        title: 'One or more validation errors occurred.',
        status: 400,
        errors: { Password: ['The Password field is required.'] },
      }),
    );

    renderApp();

    await fillLoginForm(user);
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Проверьте правильность заполнения полей.',
    );
    expect(face('login').getByText('The Password field is required.')).toBeInTheDocument();
  });

  it('redirects an already authenticated user to the library', async () => {
    mockApi.GET.mockResolvedValue(okResult(ME));

    renderApp(['/login']);

    // The location probe exists immediately (pending state); wait until
    // /api/me resolves and the redirect is applied.
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/library'));
  });

  it('shows a connection error when the request fails', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockRejectedValue(new TypeError('fetch failed'));

    renderApp();

    await fillLoginForm(user);
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Не удалось соединиться с сервером.',
    );
  });
});

describe('AuthPage — register side (behavior of the old RegisterPage)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers and lands on the library', async () => {
    const user = userEvent.setup();
    // Stateful mock mirroring the real cookie semantics: /api/me answers
    // 401 until the register POST succeeds (sets the cookie), then 200.
    let authenticated = false;
    mockApi.GET.mockImplementation(() =>
      Promise.resolve(authenticated ? okResult(ME) : errorResult(401, { title: 'Unauthorized' })),
    );
    mockApi.POST.mockImplementation(() => {
      authenticated = true;
      return Promise.resolve(okResult(ME, 201));
    });

    renderApp(['/register']);

    await fillRegisterForm(user);
    await user.click(screen.getByRole('button', { name: 'Зарегистрироваться' }));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/library'));
    expect(await screen.findByText('Здравствуйте, user1!')).toBeInTheDocument();
  });

  it('shows the 409 message when the login is taken', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockResolvedValue(
      errorResult(409, {
        title: 'Conflict',
        status: 409,
        detail: 'Такой логин уже существует',
      }),
    );

    renderApp(['/register']);

    await fillRegisterForm(user);
    await user.click(screen.getByRole('button', { name: 'Зарегистрироваться' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Такой логин уже существует');
    expect(screen.getByTestId('location')).toHaveTextContent('/register');
  });

  it('shows per-field errors for a 400 validation response', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockResolvedValue(
      errorResult(400, {
        title: 'One or more validation errors occurred.',
        status: 400,
        errors: {
          Password: ['The field Password must be a string with a minimum length of 6.'],
        },
      }),
    );

    renderApp(['/register']);

    await fillRegisterForm(user);
    await user.click(screen.getByRole('button', { name: 'Зарегистрироваться' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Проверьте правильность заполнения полей.',
    );
    expect(
      face('register').getByText('The field Password must be a string with a minimum length of 6.'),
    ).toBeInTheDocument();
  });

  it('redirects an already authenticated user to the library', async () => {
    mockApi.GET.mockResolvedValue(okResult(ME));

    renderApp(['/register']);

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/library'));
  });
});

describe('AuthPage — flip mechanics (3c.7b-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the login side on a direct /login load; the register face is inert', async () => {
    anonMe();
    renderApp(['/login']);

    await face('login').findByLabelText('Логин');

    const login = document.querySelector<HTMLElement>('[data-auth-face="login"]');
    const register = document.querySelector<HTMLElement>('[data-auth-face="register"]');
    expect(login).not.toHaveAttribute('inert');
    expect(register).toHaveAttribute('inert');
    expect(register).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows the register side on a direct /register load without flipping first', async () => {
    anonMe();
    renderApp(['/register']);

    const register = await face('register').findByLabelText('Полное имя');
    expect(register).toBeVisible();
    // The flip is armed only after the first frame; a direct load must not
    // animate, so the transform class is applied from the first render.
    const flip = document.querySelector<HTMLElement>('[data-auth-flip]');
    expect(flip?.className).toContain('flipped');
  });

  it('flips to register: the address changes and the first field gets focus', async () => {
    const user = userEvent.setup();
    anonMe();
    renderApp(['/login']);

    await face('login').findByLabelText('Логин');
    await user.click(screen.getByRole('link', { name: 'Регистрация' }));

    // The location probe and the (always mounted) register face exist
    // before the navigation — wait for the state, not for the element.
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/register'));
    const nameField = face('register').getByLabelText('Полное имя');
    await waitFor(() => expect(nameField).toHaveFocus());
    expect(screen.getByRole('status')).toHaveTextContent('Регистрация');
    expect(document.querySelector('[data-auth-face="login"]')).toHaveAttribute('inert');
  });

  it('flips back to login: the address changes and the first field gets focus', async () => {
    const user = userEvent.setup();
    anonMe();
    renderApp(['/register']);

    await face('register').findByLabelText('Полное имя');
    await user.click(screen.getByRole('link', { name: 'Вход' }));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/login'));
    const loginField = face('login').getByLabelText('Логин');
    await waitFor(() => expect(loginField).toHaveFocus());
    expect(screen.getByRole('status')).toHaveTextContent('Вход');
    expect(document.querySelector('[data-auth-face="register"]')).toHaveAttribute('inert');
  });

  it('keeps the form values when flipping back and forth', async () => {
    const user = userEvent.setup();
    anonMe();
    renderApp(['/login']);

    await user.type(await face('login').findByLabelText('Логин'), 'remembered');
    await user.click(screen.getByRole('link', { name: 'Регистрация' }));
    await face('register').findByLabelText('Полное имя');
    await user.click(screen.getByRole('link', { name: 'Вход' }));
    await face('login').findByLabelText('Логин');

    expect(face('login').getByLabelText('Логин')).toHaveValue('remembered');
  });

  it('renders inactive social buttons with a «Скоро» cue on both faces', async () => {
    anonMe();
    renderApp(['/login']);

    await face('login').findByLabelText('Логин');
    const buttons = screen.getAllByRole('button', { name: /скоро/ });
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button).toBeDisabled();
    }
    // Both faces carry the block (each face is self-contained). The
    // register face is inert + aria-hidden here, so its role queries need
    // the hidden flag.
    expect(face('register').getAllByRole('button', { name: /скоро/, hidden: true })).toHaveLength(
      3,
    );
  });

  it('renders each field error as its own list item linked via aria-describedby', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockResolvedValue(
      errorResult(400, {
        title: 'One or more validation errors occurred.',
        status: 400,
        errors: { Password: ['Первая ошибка', 'Вторая ошибка'] },
      }),
    );

    renderApp(['/register']);
    await fillRegisterForm(user);
    await user.click(screen.getByRole('button', { name: 'Зарегистрироваться' }));

    const list = await waitFor(() => {
      const el = document.getElementById('auth-register-password-error');
      if (!el) throw new Error('error list not rendered');
      return el;
    });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual(['Первая ошибка', 'Вторая ошибка']);
    expect(face('register').getByLabelText('Пароль')).toHaveAttribute(
      'aria-describedby',
      expect.stringContaining('auth-register-password-error'),
    );
  });

  it('shows the submitting label with aria-busy and ignores a second submit while in flight', async () => {
    const user = userEvent.setup();
    let authenticated = false;
    mockApi.GET.mockImplementation(() =>
      Promise.resolve(authenticated ? okResult(ME) : errorResult(401, { title: 'Unauthorized' })),
    );
    let resolvePost!: (value: unknown) => void;
    mockApi.POST.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePost = (value) => {
            authenticated = true;
            resolve(value);
          };
        }),
    );

    renderApp();
    await fillLoginForm(user);

    const submit = face('login').getByRole('button', { name: 'Войти' });
    await user.click(submit);
    // Double submit on the form itself while disabled/in flight must still
    // issue only one request.
    submit.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    expect(mockApi.POST).toHaveBeenCalledTimes(1);
    expect(face('login').getByRole('button', { name: 'Входим…' })).toHaveAttribute(
      'aria-busy',
      'true',
    );

    resolvePost(okResult(ME));
    expect(await screen.findByText('Здравствуйте, user1!')).toBeInTheDocument();
  });

  it('shows the password strength caption and still lets weak passwords submit', async () => {
    const user = userEvent.setup();
    anonMe();
    mockApi.POST.mockResolvedValue(okResult({ user: ME }));

    renderApp(['/register']);
    const f = await awaitFace('register');

    await user.type(f.getByLabelText('Полное имя'), 'Иван Иванов');
    await user.type(f.getByLabelText('Дата рождения'), '1990-01-01');
    await user.type(f.getByLabelText('Логин'), 'user1');
    await user.type(f.getByLabelText('Пароль'), '123');
    expect(f.getByText('Короткий (минимум 10 символов)')).toBeInTheDocument();

    await user.clear(f.getByLabelText('Пароль'));
    await user.type(f.getByLabelText('Пароль'), 'Str0ng-Passw0rd!');
    expect(f.getByText('Сильный')).toBeInTheDocument();

    await user.click(f.getByRole('button', { name: 'Зарегистрироваться' }));
    expect(mockApi.POST).toHaveBeenCalledTimes(1);
  });
});

