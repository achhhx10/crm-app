import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { homeRedirectForRole } from '../../src/pages/DashboardPage';
import {
  SyntheseView,
  type SyntheseSnapshot,
} from '../../src/pages/AdminPilotagePage';

/**
 * VAGUE 2 — ACCUEIL ADMIN UNIQUE (e2e, harnais SSR).
 *
 * Le harnais n'ouvre pas de navigateur : `renderToStaticMarkup` n'exécute pas
 * les `useEffect`, donc `<Navigate>` ne produit aucun balisage. La destination
 * de `/` est donc testée via la fonction PURE qui la décide, et le contenu de
 * `/admin/pilotage?tab=synthese` via la vue PURE que le conteneur rend après
 * réception des API (même méthode que `tests/e2e/conversion.spec.ts`).
 */

const snapshot: SyntheseSnapshot = {
  summary: {
    range: { label: 'Octobre 2026' },
    scripts: {
      total: 2,
      active: 1,
      performanceMeasurable: false,
      reason: 'Pas de script_id sur les appels.',
    },
    trainingPerformance: null,
  },
  // Vague 4 : les agents viennent de leur endpoint, pas du résumé.
  agents: [],
  funnel: {
    steps: [
      { key: 'prospects', label: 'Prospects', value: 120, conversionFromPrevious: null },
      { key: 'contactes', label: 'Contactés', value: 60, conversionFromPrevious: 50 },
      { key: 'qualifies', label: 'Qualifiés', value: 20, conversionFromPrevious: 33.3 },
      { key: 'devis', label: 'Devis envoyés', value: 8, conversionFromPrevious: 40 },
      { key: 'signes', label: 'Contrats signés', value: 2, conversionFromPrevious: 25 },
    ],
    friction: { from: 'prospects', to: 'contactes', label: 'Contactés', conversion: 50 },
    conversion: 2 / 120,
    conversionFormula: 'Signés ÷ Prospects',
  },
  sources: {
    rows: [
      {
        source: 'google_maps',
        prospects: 120,
        qualified: 20,
        quotes: 8,
        quotesAmount: 8000,
        signed: 2,
        signedAmount: 2000,
        closingRate: 25,
      },
      {
        source: 'recommandation',
        prospects: 30,
        qualified: 6,
        quotes: 2,
        quotesAmount: 2000,
        signed: 1,
        signedAmount: 1000,
        closingRate: 50,
      },
    ],
    note: 'Origine du prospect.',
  },
  objections: {
    range: { from: '2026-10-01', to: '2026-10-31', label: 'Octobre 2026', days: 31 },
    total: 5,
    objections: [{ objection: 'trop_cher', occurrences: 5, share: 100 }],
  },
  diagnostics: {
    cycle: { signedCount: 1, averageDays: 9, medianDays: 9 },
    openQuotes: { count: 2, averageAgeDays: 4, oldestAgeDays: 7, oldestAmount: 1500 },
  },
};

describe('VAGUE 2 — `/` redirige selon le rôle', () => {
  it('admin → Pilotage/Synthèse, manager → /manager, agent → /today', () => {
    expect(homeRedirectForRole('admin')).toBe('/admin/pilotage?tab=synthese');
    expect(homeRedirectForRole('manager')).toBe('/manager');
    expect(homeRedirectForRole('agent')).toBe('/today');
    expect(homeRedirectForRole('demarcheur')).toBe('/today');
  });

  it('l’accueil admin ne dépend pas d’un second écran', () => {
    // Aucune destination de `/` ne renvoie vers `/` : la redirection converge.
    for (const role of ['admin', 'manager', 'agent']) {
      expect(homeRedirectForRole(role)).not.toBe('/');
    }
  });
});

describe('VAGUE 2 — `/admin/pilotage?tab=synthese` affiche origines et objections', () => {
  it('rend les six colonnes d’origine et le bloc objections', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(SyntheseView, {
          snapshot,
          loading: false,
          error: null,
          lastUpdated: '2026-10-24T12:30:00.000Z',
          range: { from: '', to: '' },
          preset: 'month',
          onRangeChange: () => {},
          onRetry: () => {},
          trainingOverview: null,
        }),
      ),
    );

    expect(html).toContain('Pilotage par origine');
    for (const header of ['Origine', 'Prospects', 'Qualifiés', 'Devis', 'Signés (€)', 'Signés / devis']) {
      expect(html, header).toContain(header);
    }
    expect(html).toContain('Objections');
    expect(html).toContain('Trop cher');
    expect(html).toContain('5 · 100%');
  });
});
