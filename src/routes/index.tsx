import { Navigate, Route, Routes } from 'react-router-dom';
import { LoginPage } from '../pages/LoginPage';
import { adminRoutes } from './admin';
import { managerRoutes } from './manager';
import { agentRoutes } from './agent';
import { AdminRoute, AgentRoute, ManagerRoute, PrivateRoute } from './guards';
import type { AppRoute } from './types';

/**
 * Routes déclarées par les modules de `features/`.
 *
 * Chaque fichier `src/routes/features/<nom>.tsx` qui exporte
 *
 *   export const routes: AppRoute[] = [{ path: '/ma-page', element: <MaPage /> }]
 *
 * est monté automatiquement sous la garde privée (ou admin si `admin: true`).
 * Aucune modification de ce fichier ni de App.tsx n'est nécessaire.
 *
 * Vite remplace ce glob à la compilation : un dossier vide produit simplement
 * un tableau vide, pas une erreur.
 */
const featureModules = import.meta.glob<{ routes?: AppRoute[] }>('./features/*.tsx', { eager: true });
const featureRoutes: AppRoute[] = Object.values(featureModules).flatMap((mod) => mod.routes ?? []);

const allRoutes: AppRoute[] = [...agentRoutes, ...adminRoutes, ...managerRoutes, ...featureRoutes];

/**
 * Assemblage unique de l'application.
 *
 * Toutes les routes privées sont ENFANTS d'une seule route `PrivateRoute` :
 * le layout et le Suspense sont donc impossibles à oublier sur une nouvelle
 * page. Les routes `admin` sont en plus enveloppées dans AdminRoute.
 */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />

      <Route element={<PrivateRoute />}>
        {allRoutes.map((route) => (
          <Route
            key={`${route.path}-${route.admin ? 'admin' : route.manager ? 'manager' : route.agentOnly ? 'agent' : 'private'}`}
            path={route.path}
            element={
              route.admin
                ? <AdminRoute>{route.element}</AdminRoute>
                : route.manager
                  ? <ManagerRoute>{route.element}</ManagerRoute>
                  : route.agentOnly
                    ? <AgentRoute>{route.element}</AgentRoute>
                    : route.element
            }
          />
        ))}
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
