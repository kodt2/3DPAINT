import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { useMe } from './api/auth';
import { AuthPage } from './features/auth/AuthPage';
import { ProtectedRoute } from './features/auth/ProtectedRoute';
import { LibraryPage } from './features/library/LibraryPage';
import { NotFoundPage } from './features/notfound/NotFoundPage';

/**
 * Lazy chunk (step 3c.3): three.js is only bundled into this route, so the
 * login and library screens do not download it.
 */
const ViewerPage = lazy(() => import('./features/viewer/ViewerPage'));

/**
 * SPA routes (step 3c.1). The SPA is served under /spa/** by the Gateway
 * (React Router basename in main.tsx); the Razor UI keeps the site root.
 */
export default function App() {
  return (
    <Routes>
      {/*
       * Both auth routes render the same flipping card (3c.7b-1); the path
       * decides the side. The routes themselves are preserved.
       */}
      <Route path="/" element={<IndexRedirect />} />
      <Route path="/login" element={<AuthPage />} />
      <Route path="/register" element={<AuthPage />} />
      <Route
        path="/library"
        element={
          <ProtectedRoute>
            <LibraryPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/models/:id"
        element={
          <ProtectedRoute>
            <Suspense
              fallback={
                <main className="page">
                  <p>Загрузка 3D-вьюера…</p>
                </main>
              }
            >
              <ViewerPage />
            </Suspense>
          </ProtectedRoute>
        }
      />
      {/* Unknown SPA paths: a proper 404 screen (step 3c.6, ADR 0022). */}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}

/**
 * Landing: authenticated users go to the library, guests to the login
 * screen (waiting for /api/me, no flash of the wrong destination).
 */
function IndexRedirect() {
  const { data: me, isPending } = useMe();

  if (isPending) {
    return (
      <main className="page">
        <p>Загрузка…</p>
      </main>
    );
  }

  return <Navigate to={me ? '/library' : '/login'} replace />;
}
