import { lazyRetry } from './lazy';
import type { AppRoute } from './types';

/** Espace manager scopé (D15/P10). Aucune route admin globale. */
const ManagerPage = lazyRetry(() => import('../pages/ManagerPage').then((m) => ({ default: m.ManagerPage })));

export const managerRoutes: AppRoute[] = [
  { path: '/manager', element: <ManagerPage />, manager: true },
];
