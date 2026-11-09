import { lazyRetry } from './lazy';
import type { AppRoute } from './types';

/**
 * Routes réservées à l'administration.
 *
 * `admin: true` suffit : `routes/index.tsx` applique AdminRoute. La garde
 * privée (session valide) est déjà portée par la route parente.
 */
const ImportPage = lazyRetry(() => import('../pages/ImportPage').then((m) => ({ default: m.ImportPage })));
const UsersPage = lazyRetry(() => import('../pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const AdminPilotagePage = lazyRetry(() => import('../pages/AdminPilotagePage').then((m) => ({ default: m.AdminPilotagePage })));
const AdminLivePage = lazyRetry(() => import('../pages/AdminLivePage').then((m) => ({ default: m.AdminLivePage })));
const AdminAgentViewPage = lazyRetry(() => import('../pages/AdminAgentViewPage').then((m) => ({ default: m.AdminAgentViewPage })));
// Console de formation (certification N1) : l'écran qui répond à « mon rep a-t-il
// fini sa formation ? » et qui permet de valider, certifier et révoquer.
const AdminTrainingPage = lazyRetry(() => import('../pages/AdminTrainingPage').then((m) => ({ default: m.AdminTrainingPage })));
// Socle D20/D21 : état lecture seule des modules production/commissions.
const AdminProductionPage = lazyRetry(() => import('../pages/AdminProductionPage').then((m) => ({ default: m.AdminProductionPage })));
// P06 — catalogue d'offres simples (admin).
const AdminCataloguePage = lazyRetry(() => import('../pages/AdminCataloguePage').then((m) => ({ default: m.AdminCataloguePage })));
// Conformité : page canonique dédiée, séparée de Pilotage. L'ancienne URL
// `?tab=conformite` redirige ici depuis AdminPilotagePage.
const AdminCompliancePage = lazyRetry(() => import('../pages/AdminCompliancePage').then((m) => ({ default: m.AdminCompliancePage })));
// Modération des signalements de messages (Lot 4b). Même garde admin que
// l'API `/api/admin/chat/reports` : un agent ne voit jamais la file.
const AdminModerationPage = lazyRetry(() => import('../pages/AdminModerationPage').then((m) => ({ default: m.AdminModerationPage })));
// Attribution de masse : filtres → aperçu → confirmation → annulation 5 min.
// Réservé à l'admin, comme les deux routes API correspondantes.
const AdminAttributionPage = lazyRetry(() => import('../pages/AdminAttributionPage').then((m) => ({ default: m.AdminAttributionPage })));
// Répartition : lecture seule « qui a combien de prospects, dans quelles
// villes ». Même garde admin que l'API `/api/admin/distribution`.
const AdminDistributionPage = lazyRetry(() => import('../pages/AdminDistributionPage').then((m) => ({ default: m.AdminDistributionPage })));

export const adminRoutes: AppRoute[] = [
  { path: '/import', element: <ImportPage />, admin: true },
  { path: '/users', element: <UsersPage />, admin: true },
  { path: '/admin/pilotage', element: <AdminPilotagePage />, admin: true },
  { path: '/admin/live', element: <AdminLivePage />, admin: true },
  // Console de formation de l'encadrant : mêmes règles que l'API
  // `/api/admin/training/*` (admin seul, chaque action auditée).
  { path: '/admin/formation', element: <AdminTrainingPage />, admin: true },
  { path: '/admin/production', element: <AdminProductionPage />, admin: true },
  { path: '/admin/catalogue', element: <AdminCataloguePage />, admin: true },
  { path: '/admin/conformite', element: <AdminCompliancePage />, admin: true },
  // File de signalements : admin seul, y compris pour un DM (métadonnées
  // uniquement, le serveur ne renvoie jamais le corps d'un direct).
  { path: '/admin/moderation', element: <AdminModerationPage />, admin: true },
  // Attribution par filtres : admin seul, plafond 5 000 et annulation 5 min.
  { path: '/admin/attribution', element: <AdminAttributionPage />, admin: true },
  // Répartition par agent et par ville : consultation admin, lecture seule.
  { path: '/admin/repartition', element: <AdminDistributionPage />, admin: true },
  // Supervision en LECTURE SEULE d'un agent : support/diagnostic sans prise
  // de contrôle. La page et l'API refusent toute mutation.
  { path: '/admin/agents/:id', element: <AdminAgentViewPage />, admin: true },
];
