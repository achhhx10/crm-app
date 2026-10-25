import { describe, expect, it } from 'vitest';
import {
  CONVERSION_PRESETS,
  conversionHighlights,
  conversionRange,
  formatConversionRate,
} from '../../src/pages/AdminPilotagePage';
import {
  buildTargetRows,
  monthLabel,
  progressRatio,
  remainingToTarget,
} from '../../src/pages/phoning/TargetProgressCard';

/**
 * P3.1 — fonctions pures des deux écrans. Le harnais du projet tourne en Node
 * (pas de DOM) : on teste les calculs qui décident de ce que l'écran affiche,
 * pas le rendu React lui-même (couvert en SSR dans tests/e2e/conversion.spec.ts).
 */

describe('onglet Conversion — bornes de période', () => {
  const now = new Date(2026, 4, 20, 14, 30); // 20 mai 2026

  it('propose les trois presets du contrat', () => {
    expect(CONVERSION_PRESETS.map((preset) => preset.id)).toEqual(['month', '30d', 'quarter']);
  });

  it('« mois courant » démarre le 1er du mois local', () => {
    expect(conversionRange('month', now)).toEqual({ from: '2026-05-01', to: '2026-05-20' });
  });

  it('« 30 derniers jours » inclut aujourd’hui et remonte de 29 jours', () => {
    expect(conversionRange('30d', now)).toEqual({ from: '2026-04-21', to: '2026-05-20' });
  });

  it('« trimestre » démarre au premier mois du trimestre', () => {
    expect(conversionRange('quarter', now)).toEqual({ from: '2026-04-01', to: '2026-05-20' });
    // Janvier → 1er janvier, avril → 1er avril, pas de décalage de trimestre civil.
    expect(conversionRange('quarter', new Date(2026, 0, 5))).toEqual({ from: '2026-01-01', to: '2026-01-05' });
    expect(conversionRange('quarter', new Date(2026, 11, 31))).toEqual({ from: '2026-10-01', to: '2026-12-31' });
  });
});

describe('onglet Conversion — formats et goulot', () => {
  it('formate les taux en pourcentage borné', () => {
    expect(formatConversionRate(0)).toContain('0');
    expect(formatConversionRate(0.5)).toContain('50');
    expect(formatConversionRate(1)).toContain('100');
    // Une donnée incohérente ne doit pas afficher 150 %.
    expect(formatConversionRate(1.5)).toContain('100');
    expect(formatConversionRate(Number.NaN)).toContain('0');
  });

  const campaign = (overrides: Record<string, unknown>) => ({
    id: 1,
    name: 'C',
    status: 'active',
    leads: 10,
    calls: 10,
    connected: 8,
    rdv: 2,
    deals: 1,
    revenue: 1000,
    callToRdv: 0.2,
    rdvToDeal: 0.5,
    conversion: 0.1,
    avgDurationSeconds: 90,
    ...overrides,
  });

  it('désigne la meilleure conversion et le goulot parmi les campagnes mesurées', () => {
    const best = campaign({ id: 1, name: 'Meilleure', conversion: 0.4 });
    const bottleneck = campaign({ id: 2, name: 'Goulot', callToRdv: 0.05 });
    const unmeasured = campaign({ id: 3, name: 'Sans appels', calls: 0, callToRdv: 0, conversion: 0 });

    const highlights = conversionHighlights([best, bottleneck, unmeasured] as any);
    expect(highlights.best?.name).toBe('Meilleure');
    expect(highlights.bottleneck?.name).toBe('Goulot');
  });

  it('ne désigne personne quand aucune campagne n’a d’appel', () => {
    const highlights = conversionHighlights([campaign({ calls: 0, conversion: 0 })] as any);
    expect(highlights).toEqual({ best: null, bottleneck: null });
  });
});

describe('carte Objectif du mois — progression', () => {
  it('borne la progression à [0, 1] et ne rend jamais un reste négatif', () => {
    expect(progressRatio(50, 100)).toBe(0.5);
    expect(progressRatio(120, 100)).toBe(1);
    expect(progressRatio(10, 0)).toBe(0);
    expect(remainingToTarget(50, 100)).toBe(50);
    expect(remainingToTarget(120, 100)).toBe(0);
    expect(remainingToTarget(10, 0)).toBe(0);
  });

  it('construit une ligne par métrique, réalisé et objectif lus tels quels', () => {
    const rows = buildTargetRows({
      target: { calls: 100, rdv: 10, deals: 4, revenue: 8000 },
      progress: { calls: 50, rdv: 12, deals: 0, revenue: 9000 },
    });

    expect(rows.map((row) => row.key)).toEqual(['calls', 'rdv', 'deals', 'revenue']);
    expect(rows[0]).toMatchObject({ done: 50, target: 100, ratio: 0.5, remaining: 50 });
    expect(rows[1]).toMatchObject({ done: 12, target: 10, ratio: 1, remaining: 0 });
    expect(rows[2]).toMatchObject({ done: 0, target: 4, ratio: 0, remaining: 4 });
    expect(rows[3]).toMatchObject({ done: 9000, target: 8000, ratio: 1, remaining: 0 });
  });

  it('sans objectif défini, les lignes restent à 0 (aucune division par zéro)', () => {
    const rows = buildTargetRows({
      target: null,
      progress: { calls: 7, rdv: 1, deals: 0, revenue: 0 },
    });
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.target).toBe(0);
      expect(row.ratio).toBe(0);
      expect(row.remaining).toBe(0);
    }
    expect(buildTargetRows(null)).toEqual([]);
  });

  it('affiche le mois de la période sans dépendre du fuseau navigateur', () => {
    expect(monthLabel('2026-10-01').toLowerCase()).toContain('octobre');
    expect(monthLabel('2026-10-01').toLowerCase()).toContain('2026');
    expect(monthLabel(null)).toBe('ce mois');
  });
});
