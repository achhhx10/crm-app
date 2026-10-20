import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Santé du service — cockpit admin.
 *
 * Montage automatique par `routes/index.tsx` (`import.meta.glob`). `admin: true`
 * applique `AdminRoute` : un agent qui tape `/admin/health` est renvoyé au
 * tableau de bord. Le serveur refuse de toute façon `/api/admin/observability`
 * en 403 : la garde front est un confort, pas la sécurité.
 */
const HealthPage = lazyRetry(() =>
  import('../../pages/admin/HealthPage').then((m) => ({ default: m.HealthPage })),
);

export const routes: AppRoute[] = [
  { path: '/admin/health', element: <HealthPage />, admin: true },
];
