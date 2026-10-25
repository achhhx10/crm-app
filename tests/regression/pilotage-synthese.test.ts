import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  FUNNEL_CONVERSION_FORMULA,
  SyntheseView,
  type SyntheseSnapshot,
} from '../../src/pages/AdminPilotagePage';

/**
 * VAGUE 2 — UN SEUL ENTONNOIR, UNE SEULE CONVERSION.
 *
 * Le CRM exposait deux entonnoirs (4 étapes dans le résumé de pilotage,
 * 5 étapes dans `/api/dashboard/funnel`) et plusieurs taux appelés
 * « conversion » (campagnes : contrats/appels ; cohortes : RDV/appels).
 * Ce test verrouille la décision :
 *
 *   1. la Synthèse ne rend qu'UN entonnoir, en 5 étapes ;
 *   2. une seule étiquette « Conversion » est exposée, avec sa formule ;
 *   3. les autres taux portent leur formule comme nom ;
 *   4. le code ne lit plus `summary.funnel` (le 4 étapes).
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(projectRoot, 'src/pages/AdminPilotagePage.tsx'), 'utf8');

const snapshot: SyntheseSnapshot = {
  summary: {
    range: { label: 'Octobre 2026' },
    scripts: {
      total: 3,
      active: 2,
      performanceMeasurable: false,
      reason: 'Pas de script_id sur les appels.',
    },
    trainingPerformance: null,
  },
  // Vague 4 : la table par agent a son endpoint et vit dans l'instantané,
  // plus dans le résumé.
  agents: [],
  funnel: {
    steps: [
      { key: 'prospects', label: 'Prospects', value: 1000, conversionFromPrevious: null },
      { key: 'contactes', label: 'Contactés', value: 400, conversionFromPrevious: 40 },
      { key: 'qualifies', label: 'Qualifiés', value: 100, conversionFromPrevious: 25 },
      { key: 'devis', label: 'Devis envoyés', value: 40, conversionFromPrevious: 40 },
      { key: 'signes', label: 'Contrats signés', value: 10, conversionFromPrevious: 25 },
    ],
    friction: { from: 'prospects', to: 'contactes', label: 'Contactés', conversion: 40 },
    conversion: 0.01,
    conversionFormula: FUNNEL_CONVERSION_FORMULA,
  },
  sources: {
    rows: [
      {
        source: 'google_maps',
        prospects: 1000,
        qualified: 100,
        quotes: 40,
        quotesAmount: 40_000,
        signed: 10,
        signedAmount: 10_000,
        closingRate: 25,
      },
    ],
    note: 'Origine du prospect.',
  },
  objections: {
    range: { from: '2026-10-01', to: '2026-10-31', label: 'Octobre 2026', days: 31 },
    total: 4,
    objections: [{ objection: 'trop_cher', occurrences: 4, share: 100 }],
  },
  diagnostics: {
    cycle: { signedCount: 2, averageDays: 12, medianDays: 11 },
    openQuotes: { count: 3, averageAgeDays: 5, oldestAgeDays: 9, oldestAmount: 4500 },
  },
};

function renderSynthese(): string {
  return renderToStaticMarkup(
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
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('Synthèse — un seul entonnoir (5 étapes)', () => {
  it('rend exactement un entonnoir, avec les cinq étapes du contrat', () => {
    const html = renderSynthese();

    expect(occurrences(html, 'data-testid="pilotage-funnel"')).toBe(1);
    for (const label of ['Prospects', 'Contactés', 'Qualifiés', 'Devis envoyés', 'Contrats signés']) {
      expect(html, label).toContain(label);
    }
    // Le titre 4 étapes de l'ancien onglet a disparu.
    expect(html).not.toContain('prospects → appels → RDV → contrats');
    expect(html).not.toContain('Appels → RDV');
  });

  it('le code ne lit plus le funnel 4 étapes du résumé de pilotage', () => {
    expect(source).not.toMatch(/summary\.funnel/);
    expect(source).toMatch(/api\.dashboard\.funnel\(/);
    // Une seule carte d'entonnoir dans le composant.
    expect(occurrences(source, 'data-testid="pilotage-funnel"')).toBe(1);
  });

  it('affiche une seule conversion, avec sa formule en légende', () => {
    const html = renderSynthese();

    expect(occurrences(html, 'data-testid="funnel-conversion"')).toBe(1);
    expect(occurrences(html, 'Conversion :')).toBe(1);
    expect(occurrences(html, FUNNEL_CONVERSION_FORMULA)).toBe(1);
    expect(html).toContain('formule');
    expect(FUNNEL_CONVERSION_FORMULA).toBe('Signés ÷ Prospects');
  });

  it('nomme les autres taux par leur formule, jamais « conversion »', () => {
    const html = renderSynthese();

    // Origines : la sixième colonne porte son propre nom.
    expect(html).toContain('Signés / devis');
    // Sources : exactement six en-têtes.
    const sourcesStart = html.indexOf('data-testid="pilotage-sources"');
    const sourcesEnd = html.indexOf('</table>', sourcesStart);
    const sourcesTable = html.slice(sourcesStart, sourcesEnd);
    expect(occurrences(sourcesTable, '<th ')).toBe(6);
    // Aucune autre colonne « Conversion » (campagnes, cohortes).
    expect(occurrences(html, '>Conversion<')).toBe(0);
  });

  it('fusionne les blocs uniques du Dashboard : origines, objections, diagnostics', () => {
    const html = renderSynthese();

    expect(html).toContain('Pilotage par origine');
    expect(html).toContain('Objections');
    expect(html).toContain('Trop cher');
    expect(html).toContain('Point de fuite');
    expect(html).toContain('Cycle de vente');
    expect(html).toContain('Devis en attente');
    // Les blocs déjà couverts par d'autres onglets ne sont pas dupliqués.
    expect(html).not.toContain('Qualité des données');
    expect(html).not.toContain('campaign-performance-table');
  });
});
