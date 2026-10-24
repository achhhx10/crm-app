import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Coaching 1.0 — l'ÉDITEUR de revues d'appels.
 *
 * La revue d'appel est un acte de formation : elle est écrite par
 * l'encadrement, lue par l'agent dans son parcours. `/coaching` est donc
 * réservé à l'admin et au manager (`coachingEditor`) :
 *   - admin : toutes les revues, toutes les écritures (`/api/coaching`) ;
 *   - manager : les appels de son périmètre, écritures scopées
 *     (`/api/manager`) — le serveur reste la barrière ;
 *   - agent : redirigé vers `/training?tab=retours`, où il lit SES retours
 *     publiés (jamais un brouillon, jamais l'appel d'un pair).
 *
 * La page répète le refus (décision pure `coachingAccessDecision`) pour rester
 * sûre montée hors routeur, comme les autres gardes du projet.
 */
const CoachingPage = lazyRetry(() =>
  import('../../pages/CoachingPage').then((m) => ({ default: m.CoachingPage })),
);

export const routes: AppRoute[] = [
  { path: '/coaching', element: <CoachingPage />, coachingEditor: true },
];
