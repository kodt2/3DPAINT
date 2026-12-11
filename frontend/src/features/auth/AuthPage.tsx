import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, login, meQueryKey, register, useMe } from '../../api/auth';
import { EffectsToggle } from './EffectsToggle';
import { evaluatePasswordStrength } from './password-strength';
import { readEffectsMode, writeEffectsMode } from './scene/effects';
import { AUTH_SCENE_STILL_URL } from './scene/auth-scene-still';
import type { AuthVisualStage } from './scene/auth-scene-renderer';
import type { EffectsMode } from './scene/quality';
import { isWebGLAvailable } from '../viewer/webgl';
import './auth.css';

/**
 * The scene chunk is imported only when it is needed and only after the form
 * has painted (see the scheduling effect below): three.js must stay out of
 * the initial bundle (PORT_PLAN §5). `AuthScene` is the only module that
 * reaches into `scene/auth-scene-renderer`, so the dynamic import is the
 * single chunk boundary.
 */
const AuthScene = lazy(() => import('./AuthScene'));

type AuthSide = 'login' | 'register';

/**
 * Legacy hero copy (Views/Account/Auth.cshtml + wwwroot/js/auth-logic.js;
 * inventory: docs/design/LEGACY_UI.md). The register title keeps the legacy
 * U+2011 non-breaking hyphen ("3D‑ресурсов").
 */
const HERO: Record<AuthSide, { title: string; subtitle: string }> = {
  login: {
    title: 'С возвращением в Студию',
    subtitle: 'Открой проекты, ассеты и рабочие сцены за пару секунд.',
  },
  register: {
    title: 'Твоя Вселенная 3D\u2011ресурсов',
    subtitle: 'Зарегистрируйся и создай свой первый мир в 3D',
  },
};

/** Legacy hero text switch: out (CSS transition), swap, in (180 ms, auth-logic.js). */
const HERO_SWAP_DELAY_MS = 180;

/**
 * The single auth screen (3c.7b-1, P2/P3): login and register are two faces
 * of one flipping glass card. The route decides the side (/spa/login,
 * /spa/register — both preserved); flipping pushes the new address, so the
 * back button flips back.
 *
 * Mechanics (validated in docs/design/FLIP_PROTOTYPE.md):
 * - the static .auth-shell carries the backdrop-filter (never transformed);
 *   the 3D flip lives on .auth-flip, so the blur cannot flicker;
 * - the transition is armed only after the first frame (.is-ready), so a
 *   direct load of either route shows the right face without animating;
 * - the hidden face is `inert` + `aria-hidden` (outside the Tab order and
 *   the accessibility tree);
 * - after a flip the first field of the visible face is focused and the
 *   new side is announced through an aria-live region;
 * - prefers-reduced-motion: crossfade instead of the rotation (CSS).
 *
 * The behavior (endpoints, error mapping, navigation) is unchanged from the
 * old LoginPage/RegisterPage (step 3c.1).
 */
export function AuthPage() {
  const location = useLocation();
  const { data: me, isPending: mePending } = useMe();

  const side: AuthSide = location.pathname.endsWith('/register') ? 'register' : 'login';

  // Flip transition is armed after the first frame (direct loads do not
  // animate — see .auth-flip.is-ready in auth.css).
  const [flipReady, setFlipReady] = useState(false);

  // --- 3D scene (3c.7b-4) ----------------------------------------------
  // The WebGL probe is NOT taken during the first render: right after the
  // document loads, the browser's GPU process may not be ready, and a one-shot
  // "false" would silently disable the scene for the whole session (measured:
  // plain headless Chromium answers null at first paint and a working context
  // ~300 ms later). It is probed again when the idle callback fires — still
  // after the first frame of the form, which is what PORT_PLAN §5 requires.
  const [webglAvailable, setWebglAvailable] = useState(false);
  const [effectsMode, setEffectsMode] = useState<EffectsMode>(() => readEffectsMode());
  const [sceneEnabled, setSceneEnabled] = useState(false);
  const [sceneLive, setSceneLive] = useState(false);
  const [stillVisible, setStillVisible] = useState(true);
  // Number of filled register fields: it drives the material stages.
  const [registerFilled, setRegisterFilled] = useState(0);

  const effectsOff = effectsMode === 'off';

  /**
   * Start the scene only after the first frame of the form: the login screen
   * must paint (and stay interactive) before three.js is even fetched.
   */
  useEffect(() => {
    const enableScene = () => {
      if (!isWebGLAvailable()) return;
      // The probe result also decides whether the «Эффекты» switch exists —
      // it must appear even when the scene is off, otherwise the user could
      // never turn the effects back on.
      setWebglAvailable(true);
      if (!effectsOff) setSceneEnabled(true);
    };
    const idle = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
        cancelIdleCallback?: (handle: number) => void;
      }
    ).requestIdleCallback;
    if (idle) {
      const handle = idle(enableScene, { timeout: 2_000 });
      return () => (window as unknown as { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(enableScene, 200);
    return () => window.clearTimeout(timer);
  }, [effectsOff]);

  const handleEffectsMode = useCallback((mode: EffectsMode) => {
    writeEffectsMode(mode);
    setEffectsMode(mode);
  }, []);

  const stage = useMemo<AuthVisualStage>(
    () => ({ mode: side, filled: side === 'register' ? registerFilled : 0 }) as AuthVisualStage,
    [side, registerFilled],
  );
  useEffect(() => {
    const raf = requestAnimationFrame(() => setFlipReady(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Hero text: switched with the side (see HERO_SWAP_DELAY_MS).
  const [heroSide, setHeroSide] = useState<AuthSide>(side);
  const heroSideRef = useRef(heroSide);
  const [heroSwitching, setHeroSwitching] = useState(false);

  // Side change: announce + move focus to the first field of the visible
  // face. The first render is skipped (a direct load does not announce).
  const firstRender = useRef(true);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    setAnnouncement(side === 'register' ? 'Регистрация' : 'Вход');
    const face = document.querySelector<HTMLElement>(`[data-auth-face="${side}"]`);
    face?.querySelector<HTMLElement>('input')?.focus({ preventScroll: true });
  }, [side]);

  useEffect(() => {
    if (heroSideRef.current === side) return;
    setHeroSwitching(true);
    const timer = setTimeout(() => {
      heroSideRef.current = side;
      setHeroSide(side);
      requestAnimationFrame(() => setHeroSwitching(false));
    }, HERO_SWAP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [side]);

  if (me) return <Navigate to="/library" replace />;

  return (
    <main className="auth-page">
      {/* 3c.7b-2b: the neon lamps live on this full-viewport layer, not in
          the clipped .auth-panel — their glow crosses the 60% boundary
          continuously instead of being cut into a vertical seam. */}
      <div className="auth-lamps" aria-hidden="true" />
      <div className="auth-visual">
        {/* 3c.7b-4: the still image is always there; the live scene fades in
            over it once the lazy chunk has drawn its first frame. */}
        <div
          className="auth-scene"
          data-auth-scene
          data-auth-scene-state={sceneLive ? 'live' : 'still'}
          aria-hidden="true"
        >
          {stillVisible && (
            <img
              className="auth-scene-still"
              data-auth-scene-still
              src={AUTH_SCENE_STILL_URL}
              alt=""
              draggable={false}
              onError={() => setStillVisible(false)}
            />
          )}
          {webglAvailable && sceneEnabled && !effectsOff && (
            <Suspense fallback={null}>
              <AuthScene stage={stage} mode={effectsMode} onLiveChange={setSceneLive} />
            </Suspense>
          )}
        </div>
        <header className="auth-brand">
          <div className="auth-brand-logo">
            3D<span>PAINT</span>
          </div>
          <p className="auth-brand-hint">Первая интерактивная платформа для 3D-раскраски</p>
        </header>
        <div className={'auth-hero' + (heroSwitching ? ' is-switching' : '')}>
          <h1>{HERO[heroSide].title}</h1>
          <p>{HERO[heroSide].subtitle}</p>
        </div>
        {webglAvailable && (
          <EffectsToggle mode={effectsMode} onChange={handleEffectsMode} />
        )}
        <div className="auth-sr-only" role="status" aria-live="polite">
          {announcement}
        </div>
      </div>

      <div className="auth-panel">
        <div className="auth-shell" data-auth-card data-auth-side={side}>
          <div className="auth-toggle" role="group" aria-label="Форма аутентификации">
            {side === 'login' ? (
              <span className="auth-toggle-item auth-toggle-item-active" aria-current="true">
                Вход
              </span>
            ) : (
              <Link className="auth-toggle-item" to="/login" data-auth-toggle="login">
                Вход
              </Link>
            )}
            {side === 'register' ? (
              <span className="auth-toggle-item auth-toggle-item-active" aria-current="true">
                Регистрация
              </span>
            ) : (
              <Link className="auth-toggle-item" to="/register" data-auth-toggle="register">
                Регистрация
              </Link>
            )}
            <span className="auth-toggle-pill" aria-hidden="true" />
          </div>

          <div
            className={[
              'auth-flip',
              flipReady ? 'is-ready' : '',
              side === 'register' ? 'flipped' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-auth-flip
          >
            <LoginFace hidden={side !== 'login'} active={side === 'login'} busy={mePending} />
            <RegisterFace
              hidden={side !== 'register'}
              active={side === 'register'}
              busy={mePending}
              onFilledChange={setRegisterFilled}
            />
          </div>
        </div>
      </div>
    </main>
  );
}

/** The hidden/visible state of a flip face. */
function Face({
  back,
  hidden,
  active,
  children,
}: {
  back?: boolean;
  hidden: boolean;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={
        'auth-face' + (back ? ' auth-face-back' : '') + (active ? ' auth-face-active' : '')
      }
      data-auth-face={back ? 'register' : 'login'}
      inert={hidden}
      aria-hidden={hidden}
    >
      {children}
    </section>
  );
}

/** Per-field validation messages of a 400 (empty object when none). */
type FieldErrors = Record<string, string[]>;

/**
 * One form field: floating label (legacy .input-group), icon, per-field
 * error line. The <label> wraps the input and the floating label only, so
 * the accessible name is exactly the label text.
 */
function AuthField({
  id,
  label,
  icon,
  type = 'text',
  value,
  onChange,
  errors,
  autoComplete,
  describedBy,
  children,
}: {
  id: string;
  label: string;
  icon: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  errors?: string[];
  autoComplete?: string;
  /** Additional aria-describedby id (e.g. password strength gauge). */
  describedBy?: string;
  children?: ReactNode;
}) {
  const errorId = `${id}-error`;
  const hasErrors = Boolean(errors && errors.length > 0);
  const ariaDescribedBy =
    [hasErrors ? errorId : null, describedBy].filter(Boolean).join(' ') || undefined;
  return (
    <div className="auth-field">
      <div className="auth-field-control">
        <span className="auth-field-icon" aria-hidden="true">
          {icon}
        </span>
        <label className="auth-field-label">
          <input
            id={id}
            className="auth-input"
            type={type}
            placeholder=" "
            value={value}
            onChange={(e) => onChange(e.target.value)}
            autoComplete={autoComplete}
            aria-invalid={hasErrors || undefined}
            aria-describedby={ariaDescribedBy}
          />
          <span className="auth-label">{label}</span>
        </label>
      </div>
      {children}
      {hasErrors && (
        <ul className="auth-field-errors" id={errorId}>
          {errors!.map((message, index) => (
            <li key={`${index}-${message}`} className="auth-field-error">
              {message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Q4: social login is not implemented yet — the buttons are inactive and
 * carry a visible «Скоро» cue. Disabled buttons are outside the Tab order.
 */
function SocialBlock() {
  return (
    <>
      <div className="auth-social-divider">
        <span>Или войдите через</span>
      </div>
      <div className="auth-social-grid">
        {/*
         * The full brand name sits in parentheses: axe's
         * label-content-name-mismatch strips parentheticals before comparing
         * the visible text ("G"/"GH"/"D" + the «Скоро» badge) with the
         * accessible name, while screen readers still hear the full brand.
         */}
        <button type="button" className="auth-social-btn" disabled aria-label="G (Google) — скоро">
          G
        </button>
        <button type="button" className="auth-social-btn" disabled aria-label="GH (GitHub) — скоро">
          GH
        </button>
        <button type="button" className="auth-social-btn" disabled aria-label="D (Discord) — скоро">
          D
        </button>
      </div>
    </>
  );
}

function LoginFace({ hidden, active, busy }: { hidden: boolean; active: boolean; busy: boolean }) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const from = (location.state as { from?: string } | null)?.from ?? '/library';

  const [loginValue, setLoginValue] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current || !loginValue || !password) return;
    submittingRef.current = true;
    setError(null);
    setFieldErrors({});
    setSubmitting(true);
    try {
      const user = await login(loginValue, password);
      queryClient.setQueryData(meQueryKey, user);
      navigate(from, { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 400) {
          setFieldErrors(err.fieldErrors);
          setError('Проверьте правильность заполнения полей.');
        } else {
          setError(err.message);
        }
      } else {
        setError('Не удалось соединиться с сервером.');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Face hidden={hidden} active={active}>
      <h2 className="auth-title">Вход</h2>
      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        {error && (
          <p className="auth-form-error" role="alert">
            {error}
          </p>
        )}
        <AuthField
          id="auth-login-login"
          label="Логин"
          icon="✉"
          value={loginValue}
          onChange={setLoginValue}
          errors={fieldErrors.login}
          autoComplete="username"
        />
        <AuthField
          id="auth-login-password"
          label="Пароль"
          icon="🔒"
          type="password"
          value={password}
          onChange={setPassword}
          errors={fieldErrors.password}
          autoComplete="current-password"
        />
        <button
          type="submit"
          className={'auth-submit' + (submitting ? ' loading' : '')}
          disabled={submitting || busy}
          aria-busy={submitting || undefined}
        >
          <span className="auth-btn-text">{submitting ? 'Входим…' : 'Войти'}</span>
          {submitting && <span className="auth-btn-loader" aria-hidden="true" />}
        </button>
      </form>
      <SocialBlock />
      <p className="auth-switch">
        Нет аккаунта? <Link to="/register">Зарегистрироваться</Link>
      </p>
    </Face>
  );
}

function RegisterFace({
  hidden,
  active,
  busy,
  onFilledChange,
}: {
  hidden: boolean;
  active: boolean;
  busy: boolean;
  /** Number of non-empty fields -> the scene's material stage (3c.7b-4). */
  onFilledChange?: (filled: number) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [fullName, setFullName] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [loginValue, setLoginValue] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const strength = evaluatePasswordStrength(password);
  const strengthId = 'auth-register-password-strength';

  const filled = [fullName, birthDate, loginValue, password].filter(
    (value) => value.trim().length > 0,
  ).length;
  useEffect(() => {
    onFilledChange?.(filled);
  }, [filled, onFilledChange]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current || !fullName || !birthDate || !loginValue || !password) return;
    submittingRef.current = true;
    setError(null);
    setFieldErrors({});
    setSubmitting(true);
    try {
      const user = await register({ fullName, birthDate, login: loginValue, password });
      queryClient.setQueryData(meQueryKey, user);
      navigate('/library', { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 400) {
          setFieldErrors(err.fieldErrors);
          setError('Проверьте правильность заполнения полей.');
        } else {
          setError(err.message);
        }
      } else {
        setError('Не удалось соединиться с сервером.');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Face hidden={hidden} active={active} back>
      <h2 className="auth-title">Регистрация</h2>
      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        {error && (
          <p className="auth-form-error" role="alert">
            {error}
          </p>
        )}
        <AuthField
          id="auth-register-name"
          label="Полное имя"
          icon="👤"
          value={fullName}
          onChange={setFullName}
          errors={fieldErrors.fullName}
          autoComplete="name"
        />
        <AuthField
          id="auth-register-birth-date"
          label="Дата рождения"
          icon="📅"
          type="date"
          value={birthDate}
          onChange={setBirthDate}
          errors={fieldErrors.birthDate}
        />
        <AuthField
          id="auth-register-login"
          label="Логин"
          icon="✉"
          value={loginValue}
          onChange={setLoginValue}
          errors={fieldErrors.login}
          autoComplete="username"
        />
        <AuthField
          id="auth-register-password"
          label="Пароль"
          icon="🔐"
          type="password"
          value={password}
          onChange={setPassword}
          errors={fieldErrors.password}
          autoComplete="new-password"
          describedBy={strength.level > 0 ? strengthId : undefined}
        >
          <div
            id={strengthId}
            className="auth-strength"
            data-strength={strength.level}
            aria-live="polite"
            hidden={strength.level === 0}
          >
            <div className="auth-strength-bars" aria-hidden="true">
              {[1, 2, 3, 4].map((bar) => (
                <span
                  key={bar}
                  className={
                    'auth-strength-bar' +
                    (bar <= strength.level ? ' auth-strength-bar-filled' : '')
                  }
                />
              ))}
            </div>
            <span className="auth-strength-label">{strength.label}</span>
          </div>
        </AuthField>
        <button
          type="submit"
          className={'auth-submit auth-submit-cyan' + (submitting ? ' loading' : '')}
          disabled={submitting || busy}
          aria-busy={submitting || undefined}
        >
          <span className="auth-btn-text">
            {submitting ? 'Регистрируем…' : 'Зарегистрироваться'}
          </span>
          {submitting && <span className="auth-btn-loader" aria-hidden="true" />}
        </button>
      </form>
      <SocialBlock />
      <p className="auth-switch">
        Уже есть аккаунт? <Link to="/login">Войти</Link>
      </p>
    </Face>
  );
}
