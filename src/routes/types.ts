import type { ReactNode } from 'react';

/**
 * Déclaration d'une route d'application.
 *
 * Un module de routes (agent.tsx, admin.tsx, ou un fichier de `features/`)
 * exporte un tableau de `AppRoute`. `routes/index.tsx` assemble ces tableaux et
 * applique la garde correspondante :
 *   - `admin: true`  → AdminRoute (admin uniquement) ;
 *   - `admin` absent → PrivateRoute (tout utilisateur authentifié).
 */
export interface AppRoute {
  /** Chemin React Router (`/contacts/:id`, `/admin/live`…). */
  path: string;
  /** Page déjà instanciée (lazy ou non), rendue sous Suspense. */
  element: ReactNode;
  /** Réserve la route aux administrateurs. */
  admin?: boolean;
}
