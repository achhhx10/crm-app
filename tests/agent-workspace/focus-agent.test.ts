import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ActiveProspectingSessionBanner,
  AgentTodayView,
  nextTrainingStep,
  SessionBlock,
  trainingPercent,
  type AgentTodayViewProps,
} from '../../src/pages/TodayPage';
import { trainingBadgeFor } from '../../src/components/layout/Sidebar';
import { ToastProvider } from '../../src/components/ui/toast';
import { LeadCard, type CockpitLead } from '../../src/pages/phoning/LeadCard';
import { SessionStartCard } from '../../src/pages/phoning/SessionStartCard';
import { SESSION_GOAL_CALLS, SESSION_GOAL_RDV, SessionGoalCard } from '../../src/pages/phoning/AgentWorkspacePage';
import { RowActionsMenu } from '../../src/pages/ContactsPage';
import { ProspectDrawer } from '../../src/components/contacts/ProspectDrawer';
import type {
  ContactDossier,
  PersonalKpiSummary,
  TrainingCatalog,
  TrainingMyTraining,
} from '../../src/lib/api';
import type { Contact } from '../../src/types';

/**
 * VAGUE 3 — FOCUS FORMATION ET PROSPECTION.
 *
 * Les tests figent les décisions qui font la plainte initiale :
 *   - « Ma session » précède les KPI, avec exactement deux CTA ;
 *   - le CTA formation pointe la prochaine leçon/quiz calculée côté serveur ;
 *   - le badge N1 suit le gate `canCall`, pas la seule progression ;
 *   - `/phoning` met la fiche avant les KPI et n'a qu'un CTA « Appeler » ;
 *   - Prospects expose « Appeler » dans la ligne ET dans le tiroir ;
 *   - « Aujourd'hui » délègue au serveur l'exclusion de signe, perdu et
 *     rdv_programme (le test d'intégration vit dans tests/contacts/*).
 */

const contact = (overrides: Partial<Contact> = {}): Contact => ({
  id: 11,
  businessName: 'Boulangerie Marten',
  contactName: 'Marten',
  phone: '+41 21 555 44 33',
  email: null,
  activity: 'boulangerie',
  city: 'Lausanne',
  country: 'CH',
  googleRating: 4.6,
  googleReviews: 42,
  hasSite: 'pas_de_site',
  siteUrl: null,
  siteStatus: 'pas_de_site',
  source: null,
  placeId: null,
  latitude: null,
  longitude: null,
  detailUrl: null,
  stage: 'interesse',
  assignedTo: 2,
  objection: null,
  notes: null,
  createdAt: null,
  updatedAt: null,
  ...overrides,
} as Contact);

const summary: PersonalKpiSummary = {
  user: { id: 2, name: 'Alice', email: 'alice@crm.com', role: 'agent', teamId: null },
  presence: { status: 'online', note: null, since: null, updatedAt: null },
  kpis: {
    today: {
      period: 'today',
      calls: 12,
      connected: 7,
      conversations: 5,
      rdv: 3,
      deals: 1,
      conversionRate: 0.25,
      dueFollowUps: 4,
      avgDurationSeconds: 95,
    },
    week: {
      period: 'week',
      calls: 0,
      connected: 0,
      conversations: 0,
      rdv: 0,
      deals: 0,
      conversionRate: 0,
      dueFollowUps: 0,
      avgDurationSeconds: 0,
    },
    month: {
      period: 'month',
      calls: 0,
      connected: 0,
      conversations: 0,
      rdv: 0,
      deals: 0,
      conversionRate: 0,
      dueFollowUps: 0,
      avgDurationSeconds: 0,
    },
  },
};

const trainingModules = (status: TrainingCatalog['status']) => ([
  {
    id: 1,
    key: 'm1-preparation',
    title: 'M1 — Préparer sa session',
    objective: 'Préparer',
    description: null,
    durationMinutes: 30,
    orderIndex: 1,
    isRequired: true,
    contentVersion: 'fr-v1',
    lessons: [
      {
        id: 1,
        key: 'm1-lecon-01',
        title: 'Définir la cible',
        kind: 'lesson',
        durationMinutes: 8,
        orderIndex: 1,
        progress: { status: 'completed', completedAt: null, lastSeenAt: null },
      },
      {
        id: 2,
        key: 'm1-lecon-02',
        title: 'Construire l’argumentaire',
        kind: 'lesson',
        durationMinutes: 10,
        orderIndex: 2,
        progress: { status: 'not_started', completedAt: null, lastSeenAt: null },
      },
    ],
    quiz: { id: 1, key: 'quiz-m1', title: 'Quiz — Préparer', passingScore: 80, maxAttempts: 0, questionCount: 5 },
    progress: {
      moduleId: 1,
      moduleKey: 'm1-preparation',
      title: 'M1 — Préparer sa session',
      isRequired: true,
      percent: 50,
      status: 'in_progress',
      lessonsCompleted: 1,
      lessonsTotal: 2,
      completedAt: null,
      updatedAt: null,
    },
    quizResult: null,
  },
  {
    id: 2,
    key: 'm2-ouverture',
    title: 'M2 — Ouvrir',
    objective: 'Ouvrir',
    description: null,
    durationMinutes: 30,
    orderIndex: 2,
    isRequired: true,
    contentVersion: 'fr-v1',
    lessons: [
      {
        id: 3,
        key: 'm2-lecon-01',
        title: 'Accroche',
        kind: 'lesson',
        durationMinutes: 8,
        orderIndex: 1,
        progress: { status: 'not_started', completedAt: null, lastSeenAt: null },
      },
    ],
    quiz: null,
    progress: {
      moduleId: 2,
      moduleKey: 'm2-ouverture',
      title: 'M2 — Ouvrir',
      isRequired: true,
      percent: 0,
      status: 'not_started',
      lessonsCompleted: 0,
      lessonsTotal: 1,
      completedAt: null,
      updatedAt: null,
    },
    quizResult: null,
  },
]) as unknown as TrainingCatalog['modules'];

const catalog: TrainingCatalog = {
  contentVersion: 'fr-v1',
  level: 'N1',
  generatedAt: '2026-10-24T10:00:00.000Z',
  status: {
    userId: 2,
    certified: false,
    eligible: false,
    capabilities: [],
    canCall: false,
    canBookMeeting: false,
    canCloseDeal: false,
    canViewAmounts: false,
    fullyCertified: false,
    level: 'N1',
    contentVersion: 'fr-v1',
    certification: null,
    modules: { total: 2, completed: 0, quizzesPassed: 0, quizzesTotal: 2 },
    roleplays: { published: 0, required: 3 },
    missing: [],
    blockReason: null,
  },
  modules: trainingModules({} as TrainingCatalog['status']),
} as TrainingCatalog;

const todayData: AgentTodayViewProps['data'] = {
  items: [
    { kind: 'rdv', contactId: 11, businessName: 'RDV SA', city: 'Lausanne', phone: '+41', priority: 95, label: 'RDV visio · 14:00', ageDays: null, link: '/contacts/11' },
    { kind: 'relance', contactId: 12, businessName: 'Relance SA', city: 'Genève', phone: '+41', priority: 90, label: 'Rappeler', ageDays: 3, link: '/contacts/12' },
    { kind: 'lead', contactId: 13, businessName: 'Fiche chaude SA', city: 'Berne', phone: '+41', priority: 50, label: 'Sans site · joignable', ageDays: null, link: '/contacts/13' },
    { kind: 'devis', contactId: 14, businessName: 'Devis SA', city: 'Fribourg', phone: '+41', priority: 60, label: 'Devis sans réponse', ageDays: 6, link: '/contacts/14' },
  ],
  done: { calls: 12, rdv: 3 },
  followUps: { definition: 'test', total: 4, overdue: 2, today: 2 },
  remaining: 4,
  generatedAt: '2026-10-24T10:00:00.000Z',
};

const viewProps: AgentTodayViewProps = {
  data: todayData,
  summary,
  briefs: [],
  pendingBriefs: 0,
  training: catalog,
  presence: 'online',
  error: null,
  deepLinkId: null,
  onChangePresence: () => undefined,
  onAckBrief: () => undefined,
};

const render = (element: React.ReactElement) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(ToastProvider, null, element),
    ),
  );

describe('V3 — Ma session avant les KPI', () => {
  it('place le bloc de session AVANT les chiffres et les actions', () => {
    const html = render(React.createElement(AgentTodayView, viewProps));
    const session = html.indexOf('data-testid="today-session"');
    const kpis = html.indexOf('data-testid="today-kpis-details"');
    const priorities = html.indexOf('data-testid="today-priorities"');

    expect(session).toBeGreaterThanOrEqual(0);
    expect(kpis).toBeGreaterThan(session);
    expect(priorities).toBeGreaterThan(session);
    // Le premier bouton de la page est le CTA de formation, pas un KPI.
    expect(html.indexOf('session-training-cta')).toBeLessThan(html.indexOf('today-kpis-details'));
  });

  it('expose exactement deux CTA dans « Ma session »', () => {
    const html = render(React.createElement(SessionBlock, { summary, data: todayData, training: catalog }));

    expect(html.match(/data-testid="session-training-cta"/g)).toHaveLength(1);
    expect(html.match(/data-testid="session-prospecting-cta"/g)).toHaveLength(1);
    expect(html).toContain('href="/training?view=legacy&amp;module=m1-preparation"');
    expect(html).toContain('href="/phoning"');
    expect(html).toContain('Reprendre ma formation');
    expect(html).toContain('Démarrer ma prospection');
    // Non certifié : la formation reste le CTA primaire, la prospection secondaire.
    expect(html.indexOf('session-training-cta')).toBeLessThan(html.indexOf('session-prospecting-cta'));
    // La ligne de contexte demandée : appels, RDV, relances, progression de la
    // formation initiale.
    expect(html).toContain('12 appels aujourd’hui');
    expect(html).toContain('3 RDV');
    expect(html).toContain('4 relances dues');
    expect(html).toContain('Formation initiale : 0/2 modules');
  });

  it('inverse les CTA quand l’agent est certifié : prospection d’abord', () => {
    const html = render(
      React.createElement(SessionBlock, {
        summary,
        data: todayData,
        training: catalog,
        v2Certified: true,
      }),
    );

    expect(html).toContain('Ma prochaine action');
    expect(html).toContain('Démarrer ma prospection');
    expect(html).toContain('Voir mon parcours');
    expect(html).toContain('href="/phoning"');
    expect(html.indexOf('session-prospecting-cta')).toBeLessThan(
      html.indexOf('session-training-cta'),
    );
    // La formation reste accessible, sans redevenir le chemin principal.
    expect(html).toContain('href="/training?view=legacy&amp;module=m1-preparation"');
  });

  it('propose de reprendre la session serveur quand elle existe', () => {
    const html = render(
      React.createElement(SessionBlock, {
        summary,
        data: todayData,
        training: catalog,
        v2Certified: true,
        hasActiveSession: true,
      }),
    );

    expect(html).toContain('Reprendre ma session');
    expect(html).not.toContain('Démarrer ma prospection');
    expect(html).toContain('href="/phoning"');
  });

  it('affiche le bandeau de session active avec les compteurs serveur', () => {
    const html = render(
      React.createElement(ActiveProspectingSessionBanner, {
        data: {
          session: {
            id: 1,
            userId: 2,
            status: 'active',
            objectiveCalls: 5,
            objectiveRdv: 1,
            queueSource: 'queue',
            campaignId: null,
            language: null,
            startedAt: '2026-10-27T08:00:00.000Z',
            pausedAt: null,
            pausedSeconds: 0,
            endedAt: null,
            createdAt: '2026-10-27T08:00:00.000Z',
            updatedAt: '2026-10-27T08:00:00.000Z',
          },
          stats: {
            calls: 3,
            connected: 2,
            rdv: 1,
            followUps: 1,
            connectedRate: 2 / 3,
            durationSeconds: 600,
            remainingClaims: 1,
          },
        },
      }),
    );

    expect(html).toContain('Session de prospection en cours');
    expect(html).toContain('3 / 5 appels');
    expect(html).toContain('1 / 1 RDV');
    expect(html).toContain('Retour au poste d’appel');
  });

  it('limite la liste à TROIS actions, dans l’ordre du serveur', () => {
    const html = render(React.createElement(AgentTodayView, viewProps));

    expect(html.match(/data-testid="priority-call-/g)).toHaveLength(3);
    expect(html).toContain('RDV SA'); // garde-fou : le fixture est bien rendu
    expect(html.indexOf('priority-rdv-11')).toBeLessThan(html.indexOf('priority-relance-12'));
    expect(html.indexOf('priority-relance-12')).toBeLessThan(html.indexOf('priority-lead-13'));
    expect(html).not.toContain('priority-devis-14');
  });
});

describe('F2 — Today : erreur explicite avec relance', () => {
  it('remplace l’écran vide par ErrorState et propose « Réessayer »', () => {
    const html = render(
      React.createElement(AgentTodayView, {
        ...viewProps,
        data: null,
        summary: null,
        briefs: [],
        error: 'Chargement impossible',
        onRetry: () => undefined,
      }),
    );

    expect(html).toContain('data-slot="error-state"');
    expect(html).toContain('Impossible de charger votre journée');
    expect(html).toContain('Réessayer');
    // Le contenu métier n’est pas rendu derrière une alerte : pas de faux
    // « chargement » ni de session vide qui laisserait croire à une panne.
    expect(html).not.toContain('data-testid="today-session"');
  });

  it('garde un seul h1, porté par le PageHeader partagé', () => {
    const html = render(
      React.createElement(AgentTodayView, {
        ...viewProps,
        data: null,
        summary: null,
        briefs: [],
        error: 'Chargement impossible',
      }),
    );

    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain('data-slot="page-header"');
    // L'en-tête dit « Bonjour » (le prénom vient du résumé ; ici il est null)
    // et le titre de navigation reste « Ma journée » dans le shell.
    expect(html).toContain('>Bonjour</h1>');
  });
});

describe('V3 — prochaine étape de formation', () => {
  it('pointe la première leçon non terminée du premier module ouvert', () => {
    const step = nextTrainingStep(catalog);
    expect(step.kind).toBe('lesson');
    expect(step.detail).toBe('M1 — Préparer sa session — Construire l’argumentaire');
    expect(step.href).toBe('/training?view=legacy&module=m1-preparation');
    expect(trainingPercent(catalog)).toBe(0);
  });

  it('bascule sur le quiz quand les leçons du module sont terminées', () => {
    const finishedLessons = {
      ...catalog,
      modules: [
        {
          ...catalog.modules[0],
          lessons: catalog.modules[0].lessons.map((lesson) => ({
            ...lesson,
            progress: { status: 'completed' as const, completedAt: null, lastSeenAt: null },
          })),
        },
        catalog.modules[1],
      ],
    } as TrainingCatalog;

    const step = nextTrainingStep(finishedLessons);
    expect(step.kind).toBe('quiz');
    expect(step.detail).toContain('Quiz — Préparer');
  });

  it('ne propose jamais un module terminé', () => {
    const allDone = {
      ...catalog,
      modules: catalog.modules.map((module) => ({
        ...module,
        progress: { ...module.progress, status: 'completed' as const },
        lessons: module.lessons.map((lesson) => ({
          ...lesson,
          progress: { status: 'completed' as const, completedAt: null, lastSeenAt: null },
        })),
        quizResult: module.quiz
          ? { quizId: module.quiz.id, quizKey: module.quiz.key, moduleKey: module.key, title: module.quiz.title, passingScore: 80, maxAttempts: 0, attempts: 1, attemptsRemaining: null, bestScore: 90, passed: true, lastAttemptAt: null }
          : null,
      })),
    } as TrainingCatalog;
    const step = nextTrainingStep(allDone);
    expect(step.kind).toBe('roleplay');
    expect(step.detail).toContain('0/3');
  });
});

describe('V3 — badge N1 cohérent avec le gate', () => {
  it('affiche « N1 ✓ » quand canCall est vrai', () => {
    const status = { ...catalog.status, canCall: true } as TrainingMyTraining['status'];
    const badge = trainingBadgeFor(status);
    expect(badge.label).toBe('N1 ✓');
    expect(badge.tone).toBe('success');
    expect(badge.ariaLabel).toContain('poste d’appel ouvert');
  });

  it('affiche la progression (et non un faux N1) quand le gate est fermé', () => {
    const status = {
      ...catalog.status,
      canCall: false,
      modules: { total: 7, completed: 3, quizzesPassed: 1, quizzesTotal: 7 },
    } as TrainingMyTraining['status'];
    const badge = trainingBadgeFor(status);
    expect(badge.label).toBe('N1 43 %');
    expect(badge.tone).toBe('progress');
    expect(badge.ariaLabel).toContain('poste d’appel fermé');
  });

  it('reste lisible avant le chargement', () => {
    expect(trainingBadgeFor(null).label).toBe('N1');
  });
});

describe('V3 — /phoning : fiche d’abord, CTA unique', () => {
  const lead: CockpitLead = {
    item: { id: 5, campaignId: 1, contactId: 11, attempts: 2, lastOutcome: null },
    contact: {
      id: 11,
      businessName: 'Boulangerie Marten',
      contactName: null,
      phone: '+41 21 555 44 33',
      email: null,
      city: 'Lausanne',
      activity: 'boulangerie',
      googleRating: 4.6,
      googleReviews: 42,
      hasSite: null,
      siteUrl: null,
      siteStatus: null,
      stage: 'interesse',
      language: 'fr',
      notes: null,
      assignedTo: 2,
      lastCallAt: null,
      nextStepAt: null,
      dnc: null,
    },
    campaign: { id: 1, name: 'Campagne test' },
    reasoning: {
      primary: 'Relance due',
      details: ['Relance échue le 27.10.', '2 tentatives · dernier résultat : À rappeler.'],
      timeBucket: 'morning',
      languageMatch: true,
      source: 'queue',
    },
  };

  it('un seul CTA « Appeler », aucun tel: séparé ni « Démarrer l’appel »', () => {
    const html = render(
      React.createElement(LeadCard, {
        lead,
        callPhase: 'idle',
        busy: false,
        online: true,
        onStart: () => undefined,
        onSkip: () => undefined,
        onRelease: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="lead-card"');
    expect(html.match(/data-testid="lead-call"/g)).toHaveLength(1);
    expect(html).toContain('Appeler · +41 21 555 44 33');
    expect(html).not.toContain('href="tel:');
    expect(html).not.toContain('Démarrer l’appel');
  });

  it('affiche les actions dans la fiche, sans menu à trois points', () => {
    const html = render(
      React.createElement(LeadCard, {
        lead,
        callPhase: 'idle',
        busy: false,
        online: true,
        onStart: () => undefined,
        onSkip: () => undefined,
        onRelease: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="lead-actions"');
    expect(html).toContain('data-testid="lead-skip"');
    expect(html).toContain('data-testid="lead-release"');
    expect(html).toContain('data-testid="lead-open"');
    expect(html).toContain('data-testid="lead-google"');
    expect(html).toContain('Passer la fiche');
    expect(html).toContain('Libérer la fiche');
    expect(html).toContain('Ouvrir la fiche complète');
    expect(html).toContain('Rechercher sur Google');
    expect(html).not.toContain('Passer ou libérer la fiche depuis le menu.');
    expect(html).not.toContain('Plus d’actions sur ce prospect');
  });

  it('ne propose pas « Libérer » pour un prospect du portefeuille', () => {
    const html = render(
      React.createElement(LeadCard, {
        lead: {
          ...lead,
          item: { ...lead.item, id: 0 },
          origin: 'portfolio',
        } satisfies CockpitLead,
        callPhase: 'idle',
        busy: false,
        online: true,
        onStart: () => undefined,
        onSkip: () => undefined,
        onRelease: () => undefined,
      }),
    );

    expect(html).toContain('Prospect suivant');
    expect(html).not.toContain('data-testid="lead-release"');
  });

  it('désactive Passer et Libérer pendant un appel, sans cacher les autres actions', () => {
    const html = render(
      React.createElement(LeadCard, {
        lead,
        callPhase: 'in_call',
        busy: false,
        online: true,
        onStart: () => undefined,
        onSkip: () => undefined,
        onRelease: () => undefined,
      }),
    );

    const skipTag = html.match(/<button[^>]*data-testid="lead-skip"[^>]*>/)?.[0] ?? '';
    const releaseTag = html.match(/<button[^>]*data-testid="lead-release"[^>]*>/)?.[0] ?? '';
    const openTag = html.match(/<button[^>]*data-testid="lead-open"[^>]*>/)?.[0] ?? '';
    const googleTag = html.match(/<button[^>]*data-testid="lead-google"[^>]*>/)?.[0] ?? '';

    const hasDisabledAttribute = (tag: string) => /\sdisabled(?:="")?(?=[\s>])/.test(tag);
    expect(hasDisabledAttribute(skipTag)).toBe(true);
    expect(hasDisabledAttribute(releaseTag)).toBe(true);
    expect(hasDisabledAttribute(openTag)).toBe(false);
    expect(hasDisabledAttribute(googleTag)).toBe(false);
  });

  it('explique pourquoi ce lead est servi et combien restent', () => {
    const html = render(
      React.createElement(LeadCard, {
        lead,
        callPhase: 'idle',
        busy: false,
        online: true,
        queueRemaining: 4,
        onStart: () => undefined,
        onSkip: () => undefined,
        onRelease: () => undefined,
      }),
    );

    expect(html).toContain('Pourquoi ce prospect');
    expect(html).toContain('Relance due');
    expect(html).toContain('4 restantes');
  });

  it('montre un objectif de SESSION, pas l’objectif du mois', () => {
    const html = render(React.createElement(SessionGoalCard, { calls: 3, rdv: 1 }));
    expect(html).toContain('Objectif de session');
    expect(html).toContain(`${3} / ${SESSION_GOAL_CALLS}`);
    expect(html).toContain(`${1} / ${SESSION_GOAL_RDV}`);
    expect(html).not.toContain('Objectif du mois');
  });

  it('démarre la session en UN clic sans bloquer la fiche', () => {
    const html = render(
      React.createElement(SessionStartCard, { onStart: () => undefined }),
    );
    expect(html).toContain('data-testid="session-start"');
    expect(html).toContain('Démarrer ma session');
    // Le formulaire d'objectifs est derrière un dialogue : il n'occupe plus
    // l'écran avant l'appel et ne bloque plus le CTA.
    expect(html).not.toContain('id="session-goal-calls"');
  });

  it('le poste mobile expose trois onglets et une barre d’appel collante', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/pages/phoning/AgentWorkspacePage.tsx'),
      'utf8',
    );
    // Un seul panneau visible à la fois sous `md`.
    expect(source).toContain('data-panel="prospect"');
    expect(source).toContain('data-panel="script"');
    expect(source).toContain('data-panel="result"');
    expect(source).toContain("activePanel !== 'prospect' && 'hidden md:block'");
    expect(source).toContain("activePanel !== 'script' && 'hidden md:block'");
    expect(source).toContain("activePanel !== 'result' && 'hidden md:block'");
    // Le bouton principal est collé en bas, au-dessus des onglets, ≥ 56 px.
    expect(source).toContain('data-testid="mobile-call-dock"');
    expect(source).toContain('data-testid="workspace-tabs"');
    expect(source).toContain('min-h-14');
    expect(source).toContain('role="tablist"');
    // L'appel n'exige plus une session ouverte : il la démarre au premier clic.
    expect(source).toContain('ensureProspectingSession');
    expect(source).not.toContain('Démarrez votre session de prospection avant d’appeler.');
  });

  it('ne confirme que l’abandon d’un appel et la libération d’une fiche', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/pages/phoning/AgentWorkspacePage.tsx'),
      'utf8',
    );
    expect((source.match(/<ConfirmDialog/g) ?? []).length).toBe(2);
    expect(source).not.toContain('skipConfirmOpen');
    expect(source).not.toContain('endSessionConfirmOpen');
    expect(source).toContain('releaseConfirmOpen');
  });

  it('la fiche est rendue avant les KPI dans l’écran', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/pages/phoning/AgentWorkspacePage.tsx'),
      'utf8',
    );
    const leadBlock = source.indexOf("{lead && leadStatus === 'ready'");
    const targetBlock = source.indexOf('<TargetProgressCard');
    const kpiBlock = source.indexOf('data-testid="phoning-kpis"');
    expect(leadBlock).toBeGreaterThan(-1);
    expect(kpiBlock).toBeGreaterThan(leadBlock);
    // L'objectif du mois reste sous la fiche, jamais en péage avant l'appel.
    expect(targetBlock).toBeGreaterThan(leadBlock);
    expect(targetBlock).toBeLessThan(kpiBlock);
  });
});

describe('V3 — Prospects : appel et étapes terminales', () => {
  it('délègue l’exclusion des étapes terminales au serveur', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/pages/ContactsPage.tsx'), 'utf8');

    // Le filtre de défense UI a été retiré : la page envoie `dueToday=true`
    // et affiche directement la réponse serveur. La preuve fonctionnelle que
    // signe/perdu/rdv_programme n'y figurent plus est le test d'intégration
    // `tests/contacts/contacts.export.test.ts`.
    expect(source).toContain("params.dueToday = 'true'");
    expect(source).not.toContain('filterActionableToday');
    expect(source).not.toContain('TERMINAL_TODAY');
  });

  it('propose « Appeler » en PREMIÈRE action du menu de ligne', () => {
    const html = render(
      React.createElement(RowActionsMenu, {
        contact: contact(),
        isHidden: false,
        isAdmin: false,
        onCall: () => undefined,
        onView: () => undefined,
        onEdit: () => undefined,
        onHide: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        initialOpen: true,
      }),
    );

    expect(html).toContain('data-testid="contact-row-call"');
    expect(html.indexOf('contact-row-call')).toBeLessThan(html.indexOf('Ouvrir le panneau prospect'));
  });

  it('ouvre le poste d’appel depuis le tiroir prospect', () => {
    const dossier: ContactDossier = {
      contact: contact({ id: 42 }),
      hidden: false,
      hiddenAt: null,
      campaign: null,
      calls: [],
      notes: [],
      briefs: [],
      coaching: { reviews: [], objections: [] },
    };

    const html = render(
      React.createElement(ProspectDrawer, {
        open: true,
        contact: contact({ id: 42 }),
        isAdmin: false,
        initialDossier: dossier,
        onClose: () => undefined,
        onEdit: () => undefined,
        onToggleHidden: () => undefined,
        onArchive: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="prospect-drawer-call"');
    expect(html).toContain('href="/phoning?contact=42"');
  });

  it('n’élargit plus la fenêtre à 500 lignes pour compenser côté client', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/pages/ContactsPage.tsx'), 'utf8');

    // Le compteur et la pagination viennent du serveur : plus de fenêtre de
    // 500 lignes ni de découpe locale qui faisait mentir `total` au-delà.
    expect(source).not.toContain("limit: isTodayView ? '500'");
    expect(source).toContain('setTotal(result.total)');
  });
});
