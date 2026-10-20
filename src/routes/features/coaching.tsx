import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Coaching 1.0 — revue des appels.
 *
 * Route montée pour TOUS les rôles authentifiés : la page adapte son contenu
 * au rôle (admin = pilotage et écriture, agent = ses seuls feedbacks publiés).
 * La garde reste côté serveur : agent et admin ne voient pas le même payload,
 * quelle que soit l'URL appelée.
 */
const CoachingPage = lazyRetry(() =>
  import('../../pages/CoachingPage').then((m) => ({ default: m.CoachingPage })),
);

export const routes: AppRoute[] = [
  { path: '/coaching', element: <CoachingPage /> },
];
