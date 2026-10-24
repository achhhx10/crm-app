import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { affairesLandingForRole } from '../lib/permissions';

/**
 * REDIRECTION DES SIGNETS — `/deals` et `/pipeline` → `/affaires`.
 *
 * Le module des affaires (`deals`) et le kanban d'étapes de prospection étaient
 * deux écrans pour un seul sujet commercial. La décision de la Vague 2 :
 *
 *   - `/affaires` est l'écran UNIQUE (vues Liste et Kanban) ;
 *   - `/deals` et `/pipeline` ne sont plus des écrans, seulement des
 *     redirections role-aware — un signet de la V1 continue de fonctionner ;
 *   - un manager n'a pas de périmètre commercial : il est renvoyé vers son
 *     espace (`/manager`), comme toute route hors de son scope.
 *
 * Ce composant est volontairement LÉGER (aucun import de l'écran) : la route
 * `/deals` est montée dans le bundle principal, et la page des affaires reste
 * un `lazy()`.
 */
export function AffairesRedirect() {
  const { user } = useAuth();
  return <Navigate to={affairesLandingForRole(user?.role)} replace />;
}

/**
 * Ancien nom conservé pour les imports existants.
 * @deprecated Utiliser `AffairesRedirect` (ou la page `/affaires`).
 */
export const DealsPage = AffairesRedirect;
