import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Compass, Home } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { homePathForRole, roleLabel } from '../lib/permissions';

/**
 * 404 RÉELLE.
 *
 * L'ancienne configuration renvoyait `<Navigate to="/" replace />` pour toute
 * URL inconnue : un lien mort ou un signet périmé téléportait silencieusement
 * l'utilisateur vers l'accueil, qui décidait ensuite de le renvoyer ailleurs.
 * Résultat : impossible de comprendre qu'on s'était trompé d'adresse, et
 * l'historique du navigateur perdait la trace du clic.
 *
 * Ici, la page est AFFICHÉE (avec l'adresse demandée), et propose un retour
 * adapté au rôle — sans jamais rediriger d'elle-même.
 */

export interface NotFoundDestination {
  /** Chemin de retour, décidé par le rôle. */
  homePath: string;
  /** Libellé du bouton, cohérent avec la destination. */
  homeLabel: string;
}

/**
 * Destination de retour d'une URL inconnue, selon le rôle.
 *
 *   • agent   → `/today` (sa journée de travail) ;
 *   • manager → `/manager` (son espace département/pays) ;
 *   • admin   → `/admin/pilotage` (l'accueil unique de l'administration) ;
 *   • anonyme → `/login` (il n'y a rien à afficher avant l'authentification).
 *
 * `homePathForRole` reste la source unique de la règle : cette fonction ne fait
 * que choisir le libellé qui va avec.
 */
export function notFoundDestination(role: string | null | undefined): NotFoundDestination {
  const homePath = role ? homePathForRole(role) : '/login';
  switch (homePath) {
    case '/today':
      return { homePath, homeLabel: 'Retour à ma journée' };
    case '/manager':
      return { homePath, homeLabel: 'Retour à mon équipe' };
    case '/admin/pilotage':
      return { homePath, homeLabel: 'Retour au pilotage' };
    default:
      return { homePath, homeLabel: 'Aller à la connexion' };
  }
}

export interface NotFoundViewProps {
  /** Adresse demandée, telle que l'utilisateur l'a tapée (query comprise). */
  requestedPath: string;
  /** Destination de retour (déjà décidée par `notFoundDestination`). */
  homePath: string;
  homeLabel?: string;
  /** Rôle lisible, affiché pour expliquer POURQUOI cette destination. */
  roleLabel?: string | null;
}

/**
 * Vue pure, exportée pour les tests SSR du projet (`renderToStaticMarkup`).
 *
 * Elle ne lit ni le routeur ni le contexte : on peut la rendre pour chaque rôle
 * et vérifier la destination sans navigateur.
 */
export function NotFoundView({
  requestedPath,
  homePath,
  homeLabel = 'Retour à l’accueil',
  roleLabel: role,
}: NotFoundViewProps) {
  return (
    <div
      data-testid="not-found-page"
      className="flex min-h-[60vh] flex-col items-center justify-center px-4 text-center"
    >
      <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10">
        <Compass className="h-7 w-7 text-primary" aria-hidden="true" />
      </div>
      <p className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Erreur 404</p>
      <h1 className="mt-1 text-2xl font-semibold tracking-tight">Page introuvable</h1>
      <p className="mt-2 max-w-xl text-sm text-muted-foreground">
        L’adresse demandée n’existe pas ou n’est plus disponible. Elle a peut-être été déplacée.
      </p>
      <p className="mt-3 max-w-xl break-all rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
        <span className="sr-only">Adresse demandée : </span>
        <span data-testid="not-found-path">{requestedPath}</span>
      </p>
      <Link
        to={homePath}
        className="mt-6 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        <Home className="h-4 w-4" aria-hidden="true" />
        {homeLabel}
      </Link>
      {role && (
        <p className="mt-3 text-xs text-muted-foreground">
          Espace {role} · cette adresse ne fait partie d’aucune de vos pages.
        </p>
      )}
    </div>
  );
}

/**
 * Conteneur monté par le routeur sur la route `*` (sous `PrivateRoute`).
 *
 * Un visiteur non authentifié est pris en charge par la garde privée AVANT
 * d'arriver ici : il part vers `/login`. Si la page est montée hors garde
 * (test, SSR), on retombe explicitement sur `/login` plutôt que d'afficher un
 * « retour à l'accueil » qui n'existerait pas.
 */
export function NotFoundPage() {
  const location = useLocation();
  const { user, status } = useAuth();

  const requestedPath = `${location.pathname}${location.search ?? ''}${location.hash ?? ''}`;
  const authenticated = status === 'authenticated' && !!user;
  const destination = notFoundDestination(authenticated ? user?.role : null);

  return (
    <NotFoundView
      requestedPath={requestedPath}
      homePath={destination.homePath}
      homeLabel={destination.homeLabel}
      roleLabel={authenticated ? roleLabel(user?.role) : null}
    />
  );
}
