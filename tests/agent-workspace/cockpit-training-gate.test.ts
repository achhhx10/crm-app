import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/lib/api';
import { TrainingRequiredCard } from '../../src/pages/phoning/AgentWorkspacePage';
import {
  classifyLeadError,
  isTrainingRequiredPayload,
  trainingMissingLines,
  type QueuePreview,
  type TrainingGatePayload,
} from '../../src/pages/phoning/trainingGate';

/**
 * E1.2 — POSTE D'APPEL : L'ÉTAT « FORMATION REQUISE ».
 *
 * Le gate serveur refuse `/api/queue/next` à un agent sans certification N1
 * (403 `training_required`). Le cockpit doit alors :
 *   - classer l'échec comme un PARCOURS À REPRENDRE, pas comme une panne ni
 *     comme un refus de rôle ;
 *   - afficher « Formation requise », ce qui MANQUE, et un lien vers
 *     `/training` ;
 *   - montrer ce qui attend l'agent dans la file, en LECTURE SEULE.
 *
 * On fige ici la DÉCISION (fonction pure) et le HTML RENDU
 * (`renderToStaticMarkup`, comme le fait déjà `tests/agent-workspace/today.test.ts`).
 */

vi.mock('../../src/lib/auth', () => ({
  useAuth: () => ({
    user: { id: 1, name: 'Agent Test', email: 'agent@test.ch', role: 'agent' },
    role: 'agent',
    teamId: null,
    token: 'test-token',
    status: 'authenticated',
    isAuthenticated: true,
    isAdmin: false,
    canAccessAdmin: false,
    canAccessAgent: true,
    login: async () => {
      throw new Error('hors sujet dans un test de rendu');
    },
    logout: () => undefined,
    refresh: async () => null,
  }),
}));

const PAYLOAD: TrainingGatePayload = {
  error: 'training_required',
  level: 'N1',
  missing: { modules: ['m1-preparation'], quizzes: ['m2-ouverture'], roleplays: 3 },
  resumeUrl: '/training',
  blockReason: 'Module « M1 » non terminé · 3 jeux de rôle à publier',
  details: [
    { code: 'module_not_completed', label: 'Module « M1 » non terminé', moduleKey: 'm1-preparation' },
    { code: 'quiz_not_passed', label: 'Quiz « M2 » non réussi', moduleKey: 'm2-ouverture' },
    { code: 'roleplays_missing', label: '3 jeux de rôle à publier', count: 3 },
  ],
};

const PREVIEW: QueuePreview = {
  readOnly: true,
  certified: false,
  level: 'N1',
  missing: PAYLOAD.missing,
  resumeUrl: '/training',
  blockReason: PAYLOAD.blockReason ?? null,
  details: PAYLOAD.details ?? [],
  counts: { queue: 1, portfolio: 1 },
  queue: [
    {
      item: { id: 12, campaignId: 3, contactId: 42, attempts: 0, lastOutcome: null },
      contact: { id: 42, businessName: 'Menuiserie Du Lac', city: 'Lausanne', phone: '+41790000000', activity: 'menuiserie' },
      campaign: { id: 3, name: 'Campagne/demo' },
    },
  ],
  portfolio: [
    { id: 43, businessName: 'Atelier Corton', city: 'Sion', phone: null, activity: 'peinture' },
  ],
};

function render(payload: TrainingGatePayload | null, preview: QueuePreview | null): string {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(TrainingRequiredCard, { payload, preview }),
    ),
  );
}

describe('E1.2 — classification de l’échec du gate', () => {
  it('un 403 « training_required » est un parcours à reprendre, pas une panne', () => {
    const error = new ApiError(403, 'training_required', PAYLOAD as unknown as Record<string, unknown>);
    const decision = classifyLeadError(error);
    expect(decision.outcome).toBe('training');
    expect(decision.payload).toBeTruthy();
    expect(decision.payload?.resumeUrl).toBe('/training');
  });

  it('un 403 qui vient d’une autre règle reste un refus de rôle', () => {
    const error = new ApiError(403, 'Accès interdit', { error: 'forbidden' });
    expect(classifyLeadError(error).outcome).toBe('forbidden');
  });

  it('toute autre erreur reste une erreur', () => {
    expect(classifyLeadError(new ApiError(500, 'Erreur serveur')).outcome).toBe('error');
    expect(classifyLeadError(new TypeError('Failed to fetch')).outcome).toBe('error');
  });

  it('un corps 403 incomplet n’est pas pris pour un refus de formation', () => {
    expect(isTrainingRequiredPayload({ error: 'training_required' })).toBe(false);
    expect(isTrainingRequiredPayload(null)).toBe(false);
    expect(
      isTrainingRequiredPayload({ error: 'training_required', missing: { modules: [], quizzes: [] } }),
    ).toBe(false);
  });

  it('les lignes de manque sont lisibles', () => {
    expect(trainingMissingLines(PAYLOAD)).toEqual([
      'Module « M1 » non terminé',
      'Quiz « M2 » non réussi',
      '3 jeux de rôle à publier',
    ]);
    // Sans détail du serveur, on retombe sur les COMPTEURS.
    expect(
      trainingMissingLines({ ...PAYLOAD, details: [] }),
    ).toEqual([
      '1 module de formation à terminer',
      '1 quiz à réussir',
      '3 jeux de rôle à publier',
    ]);
  });
});

describe('E1.2 — rendu de l’état « Formation requise »', () => {
  it('affiche le titre, ce qui manque et le lien vers le parcours', () => {
    const html = render(PAYLOAD, PREVIEW);
    expect(html).toContain('Formation requise');
    expect(html).toContain('N1');
    expect(html).toContain('Module « M1 » non terminé');
    expect(html).toContain('Quiz « M2 » non réussi');
    expect(html).toContain('3 jeux de rôle à publier');
    expect(html).toContain('href="/training"');
    expect(html).toContain('Poursuivre ma formation');
  });

  it('montre ce qui attend l’agent, en lecture seule', () => {
    const html = render(PAYLOAD, PREVIEW);
    expect(html).toContain('Menuiserie Du Lac');
    expect(html).toContain('Atelier Corton');
    expect(html).toContain('Lecture seule');
    expect(html).toContain('Mon portefeuille');
    // Aucune action de prise en charge n'est proposée.
    expect(html).not.toContain('Démarrer l&#x27;appel');
  });

  it('reste lisible quand l’aperçu n’a pas pu être chargé', () => {
    const html = render(PAYLOAD, null);
    expect(html).toContain('Formation requise');
    expect(html).toContain('href="/training"');
  });
});
