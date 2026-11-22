import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Portefeuilles — vue admin des charges, des lots et des échéances.
 *
 * Séparée de l'attribution ligne à ligne (`/contacts`) : cet écran pilote le
 * stock et crée des lots par filtres, il ne remplace pas la sélection fine.
 */
const AdminPortfoliosPage = lazyRetry(() =>
  import('../../pages/AdminPortfoliosPage').then((m) => ({ default: m.AdminPortfoliosPage })),
);

export const routes: AppRoute[] = [
  { path: '/admin/portefeuilles', element: <AdminPortfoliosPage />, admin: true },
];
