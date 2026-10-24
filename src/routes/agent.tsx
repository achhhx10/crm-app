import { lazyRetry } from './lazy';
import type { AppRoute } from './types';

/**
 * Routes de l'espace de travail (tout utilisateur authentifié).
 *
 * Ajouter une page : créer le fichier de page, puis ajouter une entrée ici (ou
 * dans `features/`, qui est monté automatiquement). Ne jamais toucher App.tsx.
 *
 * ACCUEIL PAR RÔLE (E1.1) : `/` et `/today` ne montrent pas la même chose à
 * tout le monde. Les deux pages décident elles-mêmes, à partir du rôle de la
 * session :
 *   - `/` (DashboardPage) est l'ESPACE ADMIN. Un agent y est renvoyé vers
 *     `/today` : le dashboard contient des agrégats d'équipe (« Performance par
 *     démarrpeur », pilotage par origine) qui n'ont aucun sens pour lui.
 *   - `/today` (TodayPage) est l'ESPACE AGENT. Un admin y est renvoyé vers
 *     `/admin/pilotage`, son propre accueil.
 * La décision vit dans les pages (et non ici) pour qu'un montage direct de
 * l'une d'elles reste sûr.
 */
const DashboardPage = lazyRetry(() => import('../pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const PipelinePage = lazyRetry(() => import('../pages/PipelinePage').then((m) => ({ default: m.PipelinePage })));
const ContactsPage = lazyRetry(() => import('../pages/ContactsPage').then((m) => ({ default: m.ContactsPage })));
// `/phoning` est désormais monté par `features/agent-workspace.tsx` (poste P1.3).
// `pages/PhoningPage.tsx` reste intact mais volontairement non routé.
const ContactDetailPage = lazyRetry(() => import('../pages/ContactDetailPage').then((m) => ({ default: m.ContactDetailPage })));
const CallsPage = lazyRetry(() => import('../pages/CallsPage').then((m) => ({ default: m.CallsPage })));
const FollowUpsPage = lazyRetry(() => import('../pages/FollowUpsPage').then((m) => ({ default: m.FollowUpsPage })));
const DealsPage = lazyRetry(() => import('../pages/DealsPage').then((m) => ({ default: m.DealsPage })));
const ReferralsPage = lazyRetry(() => import('../pages/ReferralsPage').then((m) => ({ default: m.ReferralsPage })));
const TodayPage = lazyRetry(() => import('../pages/TodayPage').then((m) => ({ default: m.TodayPage })));
const TerrainPage = lazyRetry(() => import('../pages/TerrainPage').then((m) => ({ default: m.TerrainPage })));
const SettingsPage = lazyRetry(() => import('../pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));

export const agentRoutes: AppRoute[] = [
  { path: '/', element: <DashboardPage /> },
  { path: '/pipeline', element: <PipelinePage /> },
  { path: '/contacts', element: <ContactsPage /> },
  { path: '/contacts/:id', element: <ContactDetailPage /> },
  { path: '/deals', element: <DealsPage /> },
  { path: '/calls', element: <CallsPage /> },
  { path: '/followups', element: <FollowUpsPage /> },
  { path: '/referrals', element: <ReferralsPage /> },
  { path: '/today', element: <TodayPage /> },
  { path: '/terrain', element: <TerrainPage /> },
  { path: '/settings', element: <SettingsPage /> },
];
