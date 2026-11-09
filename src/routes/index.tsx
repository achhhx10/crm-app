import { Route, Routes } from 'react-router-dom';
import { LoginPage } from '../pages/LoginPage';
import { ForgotPasswordPage } from '../pages/ForgotPasswordPage';
import { ResetPasswordPage } from '../pages/ResetPasswordPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { InvitationPage } from '../pages/InvitationPage';
import { SetPasswordPage } from '../pages/SetPasswordPage';
import { adminRoutes } from './admin';
import { managerRoutes } from './manager';
import { agentRoutes } from './agent';
import { AdminRoute, AgentRoute, CoachingEditorRoute, ManagerRoute, PrivateRoute } from './guards';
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
 *
 * La route `*` est elle aussi SOUS `PrivateRoute` — et non plus en dehors :
 *   • un visiteur non authentifié est renvoyé vers `/login` par la garde ;
 *   • un utilisateur authentifié voit une vraie page 404, DANS le layout (donc
 *     avec sa navigation), qui affiche l'adresse demandée et propose un retour
 *     adapté à son rôle.
 * Auparavant, `*` faisait `<Navigate to="/" replace />` : l'URL fautive était
 * silencieusement remplacée par l'accueil, sans que l'utilisateur puisse savoir
 * qu'il s'était trompé d'adresse.
 */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      {/* Réinitialisation libre-service : publiques, le jeton du lien EST
          l'authentification. Elles restent hors de PrivateRoute. */}
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
      {/* Liens publics envoyés par email : le token EST l'authentification. */}
      <Route path="/invitation/:token" element={<InvitationPage />} />
      <Route path="/set-password/:token" element={<SetPasswordPage />} />

      <Route element={<PrivateRoute />}>
        {allRoutes.map((route) => (
          <Route
            key={`${route.path}-${
              route.admin
                ? 'admin'
                : route.manager
                  ? 'manager'
                  : route.agentOnly
                    ? route.agentAllowManager
                      ? 'agent-manager'
                      : 'agent'
                    : route.coachingEditor
                      ? 'coaching-editor'
                      : 'private'
            }`}
            path={route.path}
            element={
              route.admin
                ? <AdminRoute>{route.element}</AdminRoute>
                : route.manager
                  ? <ManagerRoute>{route.element}</ManagerRoute>
                  : route.agentOnly
                    ? <AgentRoute allowAdmin={route.agentAllowAdmin} allowManager={route.agentAllowManager}>{route.element}</AgentRoute>
                    : route.coachingEditor
                      ? <CoachingEditorRoute>{route.element}</CoachingEditorRoute>
                      : route.element
            }
          />
        ))}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
