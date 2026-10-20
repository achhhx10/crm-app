import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Scripts 2.0 — bibliothèque d'argumentaires (admin).
 *
 * Montage automatique par `routes/index.tsx` (`import.meta.glob`). `admin: true`
 * applique `AdminRoute` : la page n'est jamais rendue pour un agent, et le
 * serveur refuse de toute façon ses écritures (403).
 */
const ScriptsPage = lazyRetry(() =>
  import('../../pages/admin/ScriptsPage').then((m) => ({ default: m.ScriptsPage })),
);

export const routes: AppRoute[] = [
  { path: '/admin/scripts', element: <ScriptsPage />, admin: true },
];
