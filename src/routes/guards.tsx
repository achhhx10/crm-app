import React, { Suspense } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { Layout } from '../components/layout/Layout';
import { useAuth } from '../lib/auth';
import { canAccessAdmin } from '../lib/permissions';
import { pageLoadingFallback } from './lazy';

/**
 * Garde des routes privées.
 *
 * Elle porte aussi le LAYOUT : c'est ce qui garantit qu'aucune page protégée
 * future ne puisse être ajoutée sans barre latérale et en-tête. Le Suspense est
 * ici également, autour de l'Outlet : chaque page peut rester un lazy() et le
 * fallback est décidé une seule fois.
 *
 * `status === 'loading'` n'est pas un détail : au rechargement, le jeton est
 * déjà dans localStorage mais `/auth/me` n'a pas répondu. Rediriger tout de
 * suite déconnecterait l'utilisateur à chaque F5.
 */
export function PrivateRoute() {
  const { status } = useAuth();
  const location = useLocation();

  if (status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="animate-pulse text-sm text-muted-foreground">Vérification de la session…</div>
      </div>
    );
  }

  if (status !== 'authenticated') {
    // On mémorise la destination pour y revenir après connexion.
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  return (
    <Layout>
      <Suspense fallback={pageLoadingFallback}>
        <Outlet />
      </Suspense>
    </Layout>
  );
}

/**
 * Garde des routes d'administration.
 *
 * Se comporte comme une garde privée si elle est utilisée seule, mais se place
 * normalement SOUS `PrivateRoute` (qui fournit le layout). Un agent qui tape
 * `/users` est renvoyé sur le tableau de bord, pas déconnecté : sa session est
 * valide, il n'a simplement pas le droit.
 */
export function AdminRoute({ children }: { children?: React.ReactNode }) {
  const { status, user } = useAuth();
  const location = useLocation();

  if (status === 'loading') {
    return (
      <div className="flex min-h-64 items-center justify-center">
        <div className="animate-pulse text-sm text-muted-foreground">Vérification de la session…</div>
      </div>
    );
  }

  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  if (!canAccessAdmin(user)) {
    return <Navigate to="/" replace />;
  }

  return <>{children ?? <Outlet />}</>;
}
