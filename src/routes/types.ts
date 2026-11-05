import type { ReactNode } from 'react';

/**
 * Déclaration d'une route d'application.
 *
 * Un module de routes (agent.tsx, admin.tsx, ou un fichier de `features/`)
 * exporte un tableau de `AppRoute`. `routes/index.tsx` assemble ces tableaux et
 * applique la garde correspondante :
 *   - `admin: true`          → AdminRoute (admin uniquement) ;
 *   - `manager: true`        → ManagerRoute (manager uniquement) ;
 *   - `agentOnly: true`      → AgentRoute (agent uniquement, garde du cockpit) ;
 *   - `coachingEditor: true` → CoachingEditorRoute (admin + manager) ;
 *   - aucun des quatre       → PrivateRoute (tout utilisateur authentifié).
 *
 * `agentAllowAdmin` est un MODIFICATEUR de `agentOnly` (et seulement de lui) :
 * il élargit la garde AgentRoute à l'admin pour le cockpit de phoning, sans
 * toucher aux autres routes agent (l'académie reste strictement agent).
 *
 * Ces drapeaux sont mutuellement exclusifs : une route ne peut pas être à la
 * fois réservée à l'admin et au cockpit agent.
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
  /**
   * Avec `agentOnly: true` : autorise aussi l'admin sur cette route.
   *
   * Utilisé par `/phoning` : l'admin doit pouvoir tester et superviser la file
   * avec les mêmes actions qu'un agent (C6), tandis que `/training` reste
   * strictement agent. La garde reste en place ; elle accepte simplement les
   * deux rôles pour cette route.
   */
  agentAllowAdmin?: boolean;
  /**
   * Réserve la route à l'ENCADREMENT (admin + manager).
   *
   * Utilisé par `/coaching` : la revue d'appel est un outil d'écriture, pas un
   * écran de consultation agent. Un agent qui ouvre l'URL est renvoyé vers
   * `?tab=retours` de sa formation, où il lit ses retours publiés.
   */
  coachingEditor?: boolean;
}
