import React, { Suspense } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { Layout } from '../components/layout/Layout';
import { useAuth } from '../lib/auth';
import {
  canAccessAdmin,
  canAccessAgent,
  canAccessManager,
  canEditCoaching,
  homePathForRole,
  TRAINING_RETURNS_PATH,
} from '../lib/permissions';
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
    return <Navigate to={homePathForRole(user?.role)} replace />;
  }

  return <>{children ?? <Outlet />}</>;
}

/**
 * Garde de l'espace manager (`/manager`).
 *
 * Un manager est scopé département + pays ; un admin global n'entre pas dans
 * cet espace (il a ses propres pages), un agent reste dans son cockpit.
 */
export function ManagerRoute({ children }: { children?: React.ReactNode }) {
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

  if (!canAccessManager(user)) {
    return <Navigate to={homePathForRole(user?.role)} replace />;
  }

  return <>{children ?? <Outlet />}</>;
}

/**
 * Garde de l'éditeur de revues d'appels (`/coaching`).
 *
 * `/coaching` est un outil d'ENCADREMENT : l'admin (global) et le manager
 * (scopé) y créent, modifient et publient les revues. Un agent n'y a plus
 * d'écran : ses retours publiés sont l'onglet « Mes retours » de sa formation.
 * Il y est donc redirigé AVEC le bon onglet, jamais vers une page vide ni vers
 * son accueil.
 *
 * La page `CoachingPage` répète ce refus (fonction pure
 * `coachingAccessDecision`), pour rester sûre si elle est montée hors routeur
 * (test, rendu statique).
 */
export function CoachingEditorRoute({ children }: { children?: React.ReactNode }) {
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

  if (!canEditCoaching(user)) {
    return (
      <Navigate
        to={TRAINING_RETURNS_PATH}
        replace
        state={{ restrictedFrom: location.pathname, reason: 'coaching_editor_only' }}
      />
    );
  }

  return <>{children ?? <Outlet />}</>;
}

/**
 * Garde du cockpit agent (`/phoning`).
 *
 * Le poste d'appel est un espace d'ACTION (claim, appel, compte rendu). Par
 * défaut un admin n'y entre pas : il est renvoyé vers Supervision où chaque
 * agent dispose d'une vue strictement en lecture seule (`/admin/agents/:id`),
 * auditée côté serveur. Les autres routes `agentOnly` gardent ce refus.
 *
 * EXCEPTION C6 — `allowAdmin` : la route `/phoning` ouvre le cockpit à l'admin
 * pour qu'il puisse tester et superviser la file avec les mêmes actions qu'un
 * agent. La garde n'est pas retirée : elle accepte deux rôles pour cette seule
 * route. `/training` (également `agentOnly`) reste strictement agent.
 *
 * MP-2 — `allowManager` : le manager « player-coach » prospecte son
 * portefeuille personnel depuis `/phoning`. Même principe : une exception
 * explicite, portée par la route, jamais un élargissement de `canAccessAgent`.
 */
export function AgentRoute({
  children,
  allowAdmin = false,
  allowManager = false,
}: {
  children?: React.ReactNode;
  /** Cockpit de phoning : l'admin entre aussi (test/supervision, C6). */
  allowAdmin?: boolean;
  /** Cockpit de phoning : le manager entre aussi (portefeuille personnel). */
  allowManager?: boolean;
}) {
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

  const allowed =
    canAccessAgent(user)
    || (allowAdmin && canAccessAdmin(user))
    || (allowManager && canAccessManager(user));
  if (!allowed) {
    return (
      <Navigate
        to="/admin/live"
        replace
        state={{ restrictedFrom: location.pathname, reason: 'agent_only' }}
      />
    );
  }

  return <>{children ?? <Outlet />}</>;
}
