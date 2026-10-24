import { Navigate } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { ADMIN_HOME_REDIRECT, homePathForRole, normalizeRole } from '../lib/permissions';

/**
 * `/` — REDIRECTION D'ACCUEIL, plus un écran.
 *
 * Le Tableau de bord historique faisait doublon avec le Pilotage : deux accueils
 * admin, deux entonnoirs et deux définitions de la conversion. Il n'y a plus
 * qu'un accueil d'administration (`/admin/pilotage`, onglet Synthèse) et un
 * accueil par rôle :
 *
 *   - admin   → `/admin/pilotage?tab=synthese` ;
 *   - manager → `/manager` ;
 *   - agent   → `/today`.
 *
 * La route `/` reste déclarée pour les signets et les anciens liens : elle ne
 * rend aucun contenu, elle redirige seulement. La décision est extraite dans
 * `homeRedirectForRole` pour être testable sans navigateur.
 */
export const AGENT_HOME_PATH = '/today';

/** Destination de `/` pour un rôle donné. */
export function homeRedirectForRole(role: string | null | undefined): string {
  const canonical = normalizeRole(role);
  if (canonical === 'admin') return ADMIN_HOME_REDIRECT;
  return homePathForRole(canonical);
}

export function DashboardPage() {
  const { user, status } = useAuth();

  // Session en cours de vérification : ne rien rendre plutôt que faire
  // clignoter une destination qui pourrait changer.
  if (status !== 'authenticated') return null;

  return <Navigate to={homeRedirectForRole(user?.role)} replace />;
}
