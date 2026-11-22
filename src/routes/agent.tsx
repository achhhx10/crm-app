import { lazyRetry } from './lazy';
// Redirections de signets : `/deals` et `/pipeline` mènent au même écran.
// Import statique assumé : ce module ne contient QUE le `<Navigate>`.
import { AffairesRedirect } from '../pages/DealsPage';
import type { AppRoute } from './types';

/**
 * Routes de l'espace de travail (tout utilisateur authentifié).
 *
 * ACCUEIL PAR RÔLE (VAGUE 2) : `/` n'est plus un écran, seulement une
 * redirection pour les signets. Chaque rôle a UN accueil :
 *   - `/` → `/admin/pilotage?tab=synthese` pour l'admin, `/manager` pour un
 *     manager, `/today` pour un agent ;
 *   - `/today` (TodayPage) est l'ESPACE AGENT. Un admin y voit sa journée
 *     personnelle, pas le Pilotage.
 * La décision vit dans la page `/` (et non ici) pour qu'un montage direct
 * reste sûr.
 */
const DashboardPage = lazyRetry(() => import('../pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
// VAGUE 2 — un seul écran commercial : les affaires (deals). Le kanban
// d'ÉTAPES (`PipelinePage`) reste dans le dépôt mais n'est plus routé : le
// suivi par étape se fait sur la fiche Prospect.
const AffairesPage = lazyRetry(() => import('../pages/AffairesPage').then((m) => ({ default: m.AffairesPage })));
const ContactsPage = lazyRetry(() => import('../pages/ContactsPage').then((m) => ({ default: m.ContactsPage })));
// `/phoning` est désormais monté par `features/agent-workspace.tsx` (poste P1.3).
const ContactDetailPage = lazyRetry(() => import('../pages/ContactDetailPage').then((m) => ({ default: m.ContactDetailPage })));
const CallsPage = lazyRetry(() => import('../pages/CallsPage').then((m) => ({ default: m.CallsPage })));
const FollowUpsPage = lazyRetry(() => import('../pages/FollowUpsPage').then((m) => ({ default: m.FollowUpsPage })));
const ReferralsPage = lazyRetry(() => import('../pages/ReferralsPage').then((m) => ({ default: m.ReferralsPage })));
const TodayPage = lazyRetry(() => import('../pages/TodayPage').then((m) => ({ default: m.TodayPage })));
const TerrainPage = lazyRetry(() => import('../pages/TerrainPage').then((m) => ({ default: m.TerrainPage })));
const SettingsPage = lazyRetry(() => import('../pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const OnboardingDemoPage = lazyRetry(() => import('../pages/OnboardingDemoPage').then((m) => ({ default: m.OnboardingDemoPage })));

export const agentRoutes: AppRoute[] = [
  { path: '/', element: <DashboardPage /> },
  // Écran unique commercial : liste + kanban des AFFAIRES (deals).
  { path: '/affaires', element: <AffairesPage /> },
  // Signets V1 : même destination role-aware, aucun second écran.
  { path: '/pipeline', element: <AffairesRedirect /> },
  { path: '/deals', element: <AffairesRedirect /> },
  { path: '/contacts', element: <ContactsPage /> },
  { path: '/contacts/:id', element: <ContactDetailPage /> },
  { path: '/calls', element: <CallsPage /> },
  { path: '/followups', element: <FollowUpsPage /> },
  { path: '/referrals', element: <ReferralsPage /> },
  { path: '/today', element: <TodayPage /> },
  { path: '/onboarding/demo', element: <OnboardingDemoPage /> },
  { path: '/terrain', element: <TerrainPage /> },
  { path: '/settings', element: <SettingsPage /> },
];
