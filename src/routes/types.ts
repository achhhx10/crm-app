import type { ReactNode } from 'react';

/**
 * Déclaration d'une route d'application.
 *
 * Un module de routes (agent.tsx, admin.tsx, ou un fichier de `features/`)
 * exporte un tableau de `AppRoute`. `routes/index.tsx` assemble ces tableaux et
 * applique la garde correspondante :
 *   - `admin: true`     → AdminRoute (admin uniquement) ;
 *   - `agentOnly: true` → AgentRoute (agent uniquement, garde du cockpit) ;
 *   - aucun des deux    → PrivateRoute (tout utilisateur authentifié).
 *
 * `admin` et `agentOnly` sont mutuellement exclusifs : une route ne peut pas
 * être à la fois réservée à l'admin et au cockpit agent.
 */
export interface AppRoute {
  /** Chemin React Router (`/contacts/:id`, `/admin/live`…). */
  path: string;
  /** Page déjà instanciée (lazy ou non), rendue sous Suspense. */
  element: ReactNode;
  /** Réserve la route aux administrateurs. */
  admin?: boolean;
  /** Route réservée au rôle manager (scope département/pays). */
  manager?: boolean;
  /** Réserve la route aux agents (poste d'appel, actions de file). */
  agentOnly?: boolean;
}
