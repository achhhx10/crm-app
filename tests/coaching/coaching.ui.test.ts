import { describe, expect, it } from 'vitest';
import {
  SCORE_LABELS,
  coachingAccessDecision,
  coachingCallFromManager,
  coachingEditorRole,
  coachingRange,
  coachingRedirectTarget,
  formatScoreAverage,
  managerCallTiles,
  parseTags,
  scoreLabel,
  summaryTiles,
} from '../../src/pages/CoachingPage';

/**
 * COACHING 1.0 — fonctions pures de l'écran.
 *
 * Le harnais tourne en Node sans DOM : on teste ce qui décide du rendu (notes,
 * tags, tuiles de synthèse, bornes de période), pas le rendu React lui-même —
 * couvert par le parcours E2E `tests/e2e/coaching.spec.ts`.
 */

describe('Coaching — notes', () => {
  it('associe chaque note à son libellé métier', () => {
    expect(SCORE_LABELS).toEqual({
      1: 'À revoir',
      2: 'Insuffisant',
      3: 'Correct',
      4: 'Solide',
      5: 'Excellent',
    });
    expect(scoreLabel(1)).toBe('1 — À revoir');
    expect(scoreLabel(5)).toBe('5 — Excellent');
  });

  it('ne rend jamais NaN ni une note inventée', () => {
    expect(scoreLabel(null)).toBe('Non noté');
    expect(scoreLabel(undefined)).toBe('Non noté');
    expect(scoreLabel(Number.NaN)).toBe('Non noté');
    expect(formatScoreAverage(null)).toBe('—');
    expect(formatScoreAverage(0)).toBe('—');
    expect(formatScoreAverage(4.25)).toBe('4,3');
  });
});

describe('Coaching — tags', () => {
  it('découpe, nettoie et déduplique la saisie', () => {
    expect(parseTags(' écoute, closing , écoute, , Découverte ')).toEqual([
      'écoute',
      'closing',
      'Découverte',
    ]);
  });

  it('borne à 10 tags de 40 caractères, comme le serveur', () => {
    const tags = parseTags(Array.from({ length: 15 }, (_, index) => `tag-${index}`).join(','));
    expect(tags).toHaveLength(10);
    expect(parseTags('x'.repeat(80))[0]).toHaveLength(40);
    expect(parseTags('')).toEqual([]);
  });
});

describe('Coaching — synthèse et période', () => {
  it('rend les tuiles admin dans l’ordre du contrat', () => {
    expect(summaryTiles({
      role: 'admin',
      period: { from: '2026-10-01', to: '2026-10-20' },
      reviewedCalls: 12,
      averageScore: 3.5,
      drafts: 2,
      published: 10,
      pendingCalls: 4,
    })).toEqual([
      { label: 'Appels revus', value: '12' },
      { label: 'Note moyenne', value: '3,5' },
      { label: 'Brouillons', value: '2' },
      { label: 'Revues publiées', value: '10' },
    ]);
  });

  it('rend les tuiles agent sans exposer de donnée d’équipe', () => {
    expect(summaryTiles({
      role: 'agent',
      period: { from: '2026-10-01', to: '2026-10-20' },
      publishedCount: 3,
      averageScore: 4,
      latestScore: 5,
      latestPublishedAt: '2026-10-19T10:00:00.000Z',
    })).toEqual([
      { label: 'Revues publiées', value: '3' },
      { label: 'Note moyenne', value: '4,0' },
      { label: 'Dernière note', value: '5/5' },
    ]);
    expect(summaryTiles(null)).toEqual([]);
  });

  it('calcule 30 jours aujourd’hui inclus, sans dérive de fuseau', () => {
    const now = new Date(2026, 9, 20, 14, 30);
    expect(coachingRange(30, now)).toEqual({ from: '2026-09-21', to: '2026-10-20' });
    expect(coachingRange(1, now)).toEqual({ from: '2026-10-20', to: '2026-10-20' });
    // Borne de sécurité : 0 ou 999 ne produisent jamais une période vide/géante.
    expect(coachingRange(0, now)).toEqual({ from: '2026-10-20', to: '2026-10-20' });
    expect(coachingRange(999, now)).toEqual({ from: '2025-10-20', to: '2026-10-20' });
  });
});

describe('Coaching — accès à l’éditeur', () => {
  it('l’admin et le manager écrivent, l’agent est renvoyé vers ses retours', () => {
    expect(coachingAccessDecision('authenticated', 'admin')).toBe('allow-editor');
    expect(coachingAccessDecision('authenticated', 'manager')).toBe('allow-editor');
    expect(coachingAccessDecision('authenticated', 'agent')).toBe('redirect-training');
    expect(coachingRedirectTarget('redirect-training')).toBe('/training?tab=retours');
    expect(coachingRedirectTarget('redirect-login')).toBe('/login');
    expect(coachingRedirectTarget('allow-editor')).toBeNull();

    expect(coachingAccessDecision('loading', 'admin')).toBe('pending');
    expect(coachingAccessDecision('anonymous', null)).toBe('redirect-login');
    // Un rôle inconnu n'ouvre jamais l'écriture.
    expect(coachingEditorRole(false, null)).toBeNull();
    expect(coachingEditorRole(true, 'agent')).toBe('admin');
    expect(coachingEditorRole(false, 'manager')).toBe('manager');
    expect(coachingEditorRole(false, 'agent')).toBeNull();
  });

  it('ramène un appel manager sans inventer de note', () => {
    const call = coachingCallFromManager({
      id: 7,
      contactId: 3,
      contactName: 'Boulangerie Test',
      agentId: 5,
      agentName: 'Agent Test',
      result: 'rdv_obtenu',
      duration: 120,
      notes: null,
      date: '2026-10-18T10:00:00.000Z',
      reviewId: 11,
      reviewStatus: 'published',
    });
    expect(call.review).toEqual({ id: 11, score: 0, status: 'published' });
    expect(call.review?.score).toBe(0); // jamais affiché : `showScores={false}`.

    const pending = coachingCallFromManager({
      id: 8,
      contactId: null,
      contactName: null,
      agentId: null,
      agentName: null,
      result: 'injoignable',
      duration: null,
      notes: null,
      date: '2026-10-18T11:00:00.000Z',
      reviewId: null,
      reviewStatus: null,
    });
    expect(pending.review).toBeNull();
  });

  it('compte les tuiles du périmètre manager sur les appels chargés', () => {
    const calls = [
      coachingCallFromManager({
        id: 1, contactId: 1, contactName: 'A', agentId: 2, agentName: 'Agent',
        result: 'rdv_obtenu', duration: 60, notes: null, date: '2026-10-18',
        reviewId: 10, reviewStatus: 'published',
      }),
      coachingCallFromManager({
        id: 2, contactId: 1, contactName: 'A', agentId: 2, agentName: 'Agent',
        result: 'interesse', duration: 60, notes: null, date: '2026-10-18',
        reviewId: 11, reviewStatus: 'draft',
      }),
      coachingCallFromManager({
        id: 3, contactId: 1, contactName: 'A', agentId: 2, agentName: 'Agent',
        result: 'injoignable', duration: 30, notes: null, date: '2026-10-18',
        reviewId: null, reviewStatus: null,
      }),
    ];
    expect(managerCallTiles(calls)).toEqual([
      { label: 'Appels du périmètre', value: '3' },
      { label: 'Appels revus', value: '2' },
      { label: 'Brouillons', value: '1' },
      { label: 'Revues publiées', value: '1' },
    ]);
  });
});
