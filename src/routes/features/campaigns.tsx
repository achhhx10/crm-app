import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Campagnes & file de travail (P1.1) — montage automatique.
 *
 * Ce module est découvert par `import.meta.glob('./features/*.tsx')` dans
 * `routes/index.tsx`. Aucune modification de `App.tsx` ni de `admin.tsx` :
 * `admin: true` applique AdminRoute, la garde privée et le Layout étant déjà
 * portés par la route parente.
 */
const CampaignsPage = lazyRetry(() =>
  import('../../pages/admin/CampaignsPage').then((m) => ({ default: m.CampaignsPage })),
);

export const routes: AppRoute[] = [
  { path: '/admin/campaigns', element: <CampaignsPage />, admin: true },
];
