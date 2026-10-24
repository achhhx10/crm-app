import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  DashboardScreen,
  type DashboardSnapshot,
} from '../../src/pages/DashboardPage';
import {
  ForecastView,
  TargetsTabView,
  TrainingBlock,
} from '../../src/pages/AdminPilotagePage';
import { SupervisionHeader } from '../../src/pages/AdminLivePage';
import { AdminTodayView } from '../../src/pages/AdminTodayPage';

/**
 * V1-E — ÉTATS D'ERREUR DES ÉCRANS ADMIN.
 *
 * Le harnais du projet n'a pas de navigateur et `renderToStaticMarkup`
 * n'exécute pas les `useEffect` : les pages sont donc testées à travers leurs
 * vues PURES, exactement dans l'état où le conteneur les rend après un échec
 * d'API. L'assertion centrale est toujours la même : une panne produit un
 * MESSAGE, jamais un zéro ou un « aucun » qui se lirait comme un fait métier.
 */

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(MemoryRouter, null, element));
}

const emptyDashboard: DashboardSnapshot = {
  kpis: null,
  contactMetrics: null,
  funnel: [],
  funnelNote: '',
  sources: [],
  diagnostics: null,
  friction: null,
  sourcesNote: '',
  pipelineData: null,
  agents: [],
  activity: [],
  objections: null,
  actions: null,
};

const loadedDashboard: DashboardSnapshot = {
  ...emptyDashboard,
  kpis: {
    revenueSigned: 1200,
    revenueTrend: 12,
    openQuotes: { count: 2, amount: 500 },
    dealsCreated: 3,
    dealsSigned: 1,
    closingRate: 0.5,
    closingRateTrend: 2,
    range: { label: 'Octobre 2026', days: 31 },
    previousRange: { label: 'Septembre 2026' },
  },
};

/* ------------------------------------------------------------------ *
 * 1. Dashboard
 * ------------------------------------------------------------------ */

describe('Dashboard — une panne ne devient jamais un tableau de zéros', () => {
  it('échec initial : ErrorState pleine page, aucun compteur', () => {
    const html = render(
      React.createElement(DashboardScreen, {
        snapshot: null,
        loading: false,
        error: 'API indisponible',
        lastUpdated: null,
        range: { from: '', to: '' },
        preset: 'month',
        onRangeChange: () => {},
        onRetry: () => {},
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible de charger le tableau de bord');
    expect(html).toContain('API indisponible');
    expect(html).toContain('Réessayer');
    // Pas de faux zéros : les cartes ne sont pas rendues du tout.
    expect(html).not.toContain('CA signé');
    expect(html).not.toContain('Taux de closing');
    expect(html).not.toContain('Devis en cours');
  });

  it('échec d’un rafraîchissement : bandeau inline + derniers chiffres conservés', () => {
    const html = render(
      React.createElement(DashboardScreen, {
        snapshot: loadedDashboard,
        loading: false,
        error: 'Délai dépassé',
        lastUpdated: '2026-10-24T12:30:00.000Z',
        range: { from: '', to: '' },
        preset: 'month',
        onRangeChange: () => {},
        onRetry: () => {},
      }),
    );

    expect(html).toContain('Mise à jour impossible — chiffres conservés');
    expect(html).toContain('Délai dépassé');
    expect(html).toContain('CA signé');
    expect(html).toContain('Devis en cours');
    // L'horodatage de la dernière lecture réussie est écrit noir sur blanc.
    expect(html).toContain('Dernière mise à jour');
  });
});

/* ------------------------------------------------------------------ *
 * 2. Pilotage — Objectifs / Prévisionnel
 * ------------------------------------------------------------------ */

describe('Pilotage — les onglets sortent de « Chargement… » en cas d’échec', () => {
  it('Objectifs : erreur API → message + reprise, aucun objectif à zéro', () => {
    const html = render(
      React.createElement(TargetsTabView, {
        board: null,
        loading: false,
        error: 'Service objectifs indisponible',
        saveError: null,
        savingUserId: null,
        lastUpdated: null,
        onRetry: () => {},
        onSave: async () => {},
      }),
    );

    expect(html).toContain('Impossible de charger les objectifs');
    expect(html).toContain('Service objectifs indisponible');
    expect(html).toContain('Réessayer');
    expect(html).not.toContain('Objectifs du mois');
  });

  it('Objectifs : échec de sauvegarde → message persistant, tableau conservé', () => {
    const html = render(
      React.createElement(TargetsTabView, {
        board: {
          periodStart: '2026-10-01',
          rows: [
            {
              userId: 7,
              name: 'Camille',
              progress: { calls: 10, rdv: 2, deals: 1, revenue: 500 },
              target: { calls: 20, rdv: 4, deals: 2, revenue: 1000 },
              gapPercent: 50,
            },
          ],
        } as any,
        loading: false,
        error: null,
        saveError: 'Écriture refusée par le serveur',
        savingUserId: null,
        lastUpdated: '2026-10-24T12:30:00.000Z',
        onRetry: () => {},
        onSave: async () => {},
      }),
    );

    expect(html).toContain('Objectifs non enregistrés');
    expect(html).toContain('Écriture refusée par le serveur');
    // Les valeurs déjà chargées restent visibles.
    expect(html).toContain('Objectifs du mois');
    expect(html).toContain('Camille');
  });

  it('Prévisionnel : erreur API → message, pas de scénarios à zéro', () => {
    const html = render(
      React.createElement(ForecastView, {
        data: null,
        loading: false,
        error: 'Service prévisionnel injoignable',
        saveError: null,
        lastUpdated: null,
        onRetry: () => {},
        onCommit: async () => {},
      }),
    );

    expect(html).toContain('Impossible de calculer le prévisionnel');
    expect(html).toContain('Service prévisionnel injoignable');
    expect(html).not.toContain('Scénario central');
  });

  it('Prévisionnel : échec d’une probabilité → message persistant, calcul conservé', () => {
    const html = render(
      React.createElement(ForecastView, {
        data: {
          totals: {
            scenarios: { low: 1000, central: 2000, high: 3000 },
            openDeals: 2,
            openAmount: 4000,
          },
          byStage: [{ stage: 'quote', count: 2, amount: 4000, weighted: 2000 }],
          probabilities: [{ stage: 'quote', probability: 0.5 }],
          byRep: [{ userId: 7, name: 'Camille', deals: 2, amount: 4000, weighted: 2000 }],
        } as any,
        loading: false,
        error: null,
        saveError: 'Probabilité refusée',
        lastUpdated: '2026-10-24T12:30:00.000Z',
        onRetry: () => {},
        onCommit: async () => {},
      }),
    );

    expect(html).toContain('Probabilité non enregistrée');
    expect(html).toContain('Probabilité refusée');
    expect(html).toContain('Scénario central');
  });

  it('Formation : panne → « indisponible », jamais « 0 certifié »', () => {
    const html = render(
      React.createElement(TrainingBlock, {
        overview: null,
        error: 'Service de formation injoignable',
      }),
    );

    expect(html).toContain('Chiffres de formation indisponibles');
    expect(html).not.toContain('certifié');
  });
});

/* ------------------------------------------------------------------ *
 * 3. Supervision
 * ------------------------------------------------------------------ */

describe('Supervision — panne ≠ équipe vide, et badge Direct coupé', () => {
  it('échec de la lecture : aucun compteur, pas de badge Direct', () => {
    const html = render(
      React.createElement(SupervisionHeader, {
        memberCount: 0,
        calls: 0,
        rdv: 0,
        revenue: 0,
        teamLoaded: false,
        teamError: 'Flux d’équipe indisponible',
        connected: true,
        generatedAt: null,
        busy: false,
        onEvaluate: () => {},
      }),
    );

    expect(html).toContain('Supervision indisponible');
    expect(html).toContain('Hors ligne');
    expect(html).not.toContain('Direct');
    expect(html).not.toContain('0 commercial');
  });

  it('lecture réussie et équipe vide : « aucun commercial », distinct de la panne', () => {
    const html = render(
      React.createElement(SupervisionHeader, {
        memberCount: 0,
        calls: 0,
        rdv: 0,
        revenue: 0,
        teamLoaded: true,
        teamError: null,
        connected: true,
        generatedAt: '2026-10-24T12:30:00.000Z',
        busy: false,
        onEvaluate: () => {},
      }),
    );

    expect(html).toContain('Aucun commercial dans l’équipe');
    expect(html).toContain('Direct');
    expect(html).not.toContain('Hors ligne');
  });
});

/* ------------------------------------------------------------------ *
 * 4. Ma journée admin
 * ------------------------------------------------------------------ */

describe('Ma journée — formation en panne ≠ « aucun agent bloqué »', () => {
  it('échec global : page d’erreur, aucun état vide affiché', () => {
    const html = render(
      React.createElement(AdminTodayView, {
        data: { actions: null, training: null, unassigned: null },
        errors: {
          actions: 'Actions indisponibles',
          training: 'Formation indisponible',
          unassigned: 'Prospects indisponibles',
        },
        loading: false,
        lastUpdated: null,
        onRetry: () => {},
        onRefresh: () => {},
        today: 'samedi 24 octobre',
      }),
    );

    expect(html).toContain('Impossible de charger votre journée');
    expect(html).not.toContain('Aucun agent bloqué');
    expect(html).not.toContain('Aucune action due');
    expect(html).not.toContain('Aucun prospect non assigné');
  });

  it('seule la formation échoue : erreur ciblée, les autres blocs restent vrais', () => {
    const html = render(
      React.createElement(AdminTodayView, {
        data: {
          actions: {
            total: 0,
            counts: { followup: 0, stale_quote: 0, cold_hot: 0 },
            thresholds: { staleQuoteAfterDays: 7, coldHotAfterDays: 14 },
            items: [],
          },
          training: null,
          unassigned: { contacts: [], total: 0 },
        },
        errors: { training: 'Formation indisponible' },
        loading: false,
        lastUpdated: '2026-10-24T12:30:00.000Z',
        onRetry: () => {},
        onRefresh: () => {},
        today: 'samedi 24 octobre',
      }),
    );

    expect(html).toContain('Certifications indisponibles');
    expect(html).toContain('Formation indisponible');
    expect(html).not.toContain('Aucun agent bloqué');
    // Ces deux-là ont bien été lues : « aucune » est un fait, pas une panne.
    expect(html).toContain('Aucune action due');
    expect(html).toContain('Aucun prospect non assigné');
  });
});
