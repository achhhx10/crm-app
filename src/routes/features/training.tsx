import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Académie de formation (V2 lot 2) — montage automatique.
 *
 * `/training` est un espace AGENT : le parcours de certification N1 est
 * personnel. La route est donc marquée `agentOnly` :
 *   - un visiteur non authentifié est renvoyé vers la connexion ;
 *   - un administrateur est renvoyé vers la zone d'administration, il
 *     n'atterrit jamais sur le parcours d'un agent.
 *
 * La page (`pages/TrainingPage.tsx`) répète ce refus — vers `/admin/pilotage`,
 * l'accueil de l'admin — : une page montée hors routeur doit rester sûre.
 *
 * Les REVUES D'APPELS gardent leur route (`/coaching`) : elles sont publiées
 * par l'administration et restent accessibles à l'agent sous l'entrée « Revues
 * d'appels ».
 */
const TrainingPage = lazyRetry(() =>
  import('../../pages/TrainingPage').then((m) => ({ default: m.TrainingPage })),
);

export const routes: AppRoute[] = [
  { path: '/training', element: <TrainingPage />, agentOnly: true },
];
