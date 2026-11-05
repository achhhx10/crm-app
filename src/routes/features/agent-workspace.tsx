import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Poste d'appel agent (P1.3) — montage automatique.
 *
 * Ce module est découvert par `import.meta.glob('./features/*.tsx')` dans
 * `routes/index.tsx`. La route `/phoning` est déplacée ici depuis `agent.tsx`
 * pour que l'ancienne page reste dans le dépôt sans être montée : aucun écran
 * ne pointe encore vers elle, et la supprimer casserait les imports historiques.
 */
const AgentWorkspacePage = lazyRetry(() =>
  import('../../pages/phoning/AgentWorkspacePage').then((m) => ({ default: m.AgentWorkspacePage })),
);

export const routes: AppRoute[] = [
  // `agentOnly` + `agentAllowAdmin` : la garde AgentRoute reste en place, mais
  // accepte aussi l'admin pour que le cockpit de phoning serve au test et à la
  // supervision (C6). `/training` reste, lui, strictement agent.
  { path: '/phoning', element: <AgentWorkspacePage />, agentOnly: true, agentAllowAdmin: true },
];
