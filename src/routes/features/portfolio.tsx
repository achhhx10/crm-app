import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Règles de portefeuille — page partagée par les trois rôles.
 *
 * L'agent y lit le contrat de son lot et gère ses congés ; le manager et
 * l'admin y tranchent les demandes. Aucune garde de rôle : la page adapte son
 * contenu à `user.role`, et l'API borne déjà chaque action.
 */
const PortfolioRulesPage = lazyRetry(() =>
  import('../../pages/PortfolioRulesPage').then((m) => ({ default: m.PortfolioRulesPage })),
);

export const routes: AppRoute[] = [
  { path: '/regles-portefeuille', element: <PortfolioRulesPage /> },
];
