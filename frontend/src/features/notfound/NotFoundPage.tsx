import { Link } from 'react-router';

/**
 * SPA 404 (step 3c.6, ADR 0022).
 *
 * Before 3c.6 unknown SPA paths silently redirected to the index (guests to
 * login, users to the library), so a broken link looked like "the page
 * loaded somewhere else". The catch-all now renders this screen; the index
 * redirect still owns the bare "/" path.
 */
export function NotFoundPage() {
  return (
    <main className="page">
      <div className="auth-card notfound-card">
        <p className="notfound-code" aria-hidden="true">
          404
        </p>
        <h1>Страница не найдена</h1>
        <p>Такого раздела нет — возможно, в адресе опечатка или ссылка устарела.</p>
        <Link className="notfound-home" to="/">
          На главную
        </Link>
      </div>
    </main>
  );
}
