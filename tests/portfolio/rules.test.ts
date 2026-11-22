import { describe, expect, it } from 'vitest';
import {
  businessDaysBetween,
  coverageRatio,
  leaveDayCount,
  PORTFOLIO_RULES,
} from '../../server/services/portfolioRules.js';

/**
 * Règles de portefeuille — calculs purs.
 *
 * Ces tests figent les bornes qui décident d'une reprise de fiches. Une erreur
 * d'un jour ici ne casse pas un écran : elle retire du travail à un agent.
 */
describe('businessDaysBetween', () => {
  it('compte les jours ouvrés, bornes incluses', () => {
    // lundi 2026-11-16 → vendredi 2026-11-20
    expect(businessDaysBetween(new Date('2026-11-16T10:00:00Z'), new Date('2026-11-20T09:00:00Z'))).toBe(5);
  });

  it('ignore le week-end', () => {
    // vendredi → lundi = 2 jours ouvrés
    expect(businessDaysBetween(new Date('2026-11-20T18:00:00Z'), new Date('2026-11-23T09:00:00Z'))).toBe(2);
  });

  it('renvoie 0 pour une date antérieure', () => {
    expect(businessDaysBetween(new Date('2026-11-20T09:00:00Z'), new Date('2026-11-18T09:00:00Z'))).toBe(0);
  });
});

describe('leaveDayCount', () => {
  it('compte les jours calendaires, bornes incluses', () => {
    expect(leaveDayCount('2026-12-02', '2026-12-09')).toBe(8);
    expect(leaveDayCount('2026-12-02', '2026-12-02')).toBe(1);
  });
});

describe('coverageRatio', () => {
  it('vaut 1 pour un lot vide (rien à couvrir)', () => {
    expect(coverageRatio(0, 0)).toBe(1);
  });

  it('plafonne à 1 et ne descend pas sous 0', () => {
    expect(coverageRatio(5, 10)).toBe(0.5);
    expect(coverageRatio(12, 10)).toBe(1);
    expect(coverageRatio(-1, 10)).toBe(0);
  });
});

describe('seuils', () => {
  it('reste aligné sur la règle validée', () => {
    expect(PORTFOLIO_RULES.activationDays).toBe(7);
    expect(PORTFOLIO_RULES.activationMinCalls).toBe(100);
    expect(PORTFOLIO_RULES.weeklyMinCalls).toBe(100);
    expect(PORTFOLIO_RULES.weeklyTargetCalls).toBe(300);
    expect(PORTFOLIO_RULES.batchDays).toBe(30);
    expect(PORTFOLIO_RULES.coverageTarget).toBe(0.8);
  });
});
