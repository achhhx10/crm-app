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

export const adminRoutes: AppRoute[] = [
  { path: '/import', element: <ImportPage />, admin: true },
  { path: '/users', element: <UsersPage />, admin: true },
  { path: '/admin/pilotage', element: <AdminPilotagePage />, admin: true },
  { path: '/admin/live', element: <AdminLivePage />, admin: true },
];
