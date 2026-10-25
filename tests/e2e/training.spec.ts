import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  TRAINING_MODULES,
  applyTrainingContent,
} from '../../server/services/trainingContent.js';
import {
  AcademyCatalogView,
  AcademyModuleView,
  CertificationStateCard,
  QuizPanel,
  QuizResultPanel,
  RoleplayPanel,
  TrainingRequiredBanner,
} from '../../src/pages/academy/AcademyPage';
import { TrainingPage, trainingAccessDecision, trainingRedirectTarget } from '../../src/pages/TrainingPage';
import {
  TrainingFeedbackView,
  feedbackRange,
  publishedReviewsOnly,
  readTrainingTab,
  recommendedModule,
  reviewTrainingTarget,
  trainingTargetHref,
} from '../../src/pages/academy/TrainingFeedback';
import { CoachingPage, coachingAccessDecision, coachingRedirectTarget } from '../../src/pages/CoachingPage';
import { routes as trainingRoutes } from '../../src/routes/features/training';
import { routes as coachingRoutes } from '../../src/routes/features/coaching';
import { ADMIN_HOME_PATH, NAV_MATRIX, canEditCoaching, navigationForRole, TRAINING_RETURNS_PATH } from '../../src/lib/permissions';
import type {
  CoachingReview,
  TrainingAttemptResult,
  TrainingCatalog,
  TrainingModuleDetail,
  TrainingRoleplay,
  TrainingStatus,
  TrainingV2Catalog,
} from '../../src/lib/api';

/**
 * ACADÉMIE DE FORMATION (V2 lot 2) — PARCOURS DE BOUT EN BOUT.
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur : on exerce l'Express
 * RÉEL sur PGlite (catalogue, progression, quiz, jeu de rôle), puis on rend
 * les composants de l'interface avec `renderToStaticMarkup`, comme le font
 * déjà `coaching.spec.ts` et `briefs.spec.ts`.
 *
 * Ce que ce test fige :
 *   1. le catalogue rend les 7 modules DU PARCOURS avec la progression de
 *      l'agent connecté ;
 *   2. « marquer une leçon comme terminée » met à jour la progression
 *      (le serveur recalcule, le client ne recompte rien) ;
 *   3. une tentative de quiz RENVOIE une note ET les explications — jamais
 *      avant la tentative ;
 *   4. un jeu de rôle peut être écrit et envoyé à l'encadrant ;
 *   5. la bannière « formation requise » dit CE QUI MANQUE et ce que la
 *      certification débloque, sans mettre en cause l'agent ;
 *   6. un admin n'atterrit pas sur l'académie, un visiteur non authentifié
 *      est refusé, et la navigation mène à la bonne page.
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

/** Session simulée : l'écran lit le rôle depuis le contexte d'authentification. */
const authState = vi.hoisted(() => ({
  role: 'agent' as 'admin' | 'agent',
  status: 'authenticated' as 'authenticated' | 'loading' | 'anonymous',
}));

vi.mock('../../src/lib/auth', () => ({
  useAuth: () => ({
    user: { id: 1, name: 'Agent Test', email: 'agent@test.ch', role: authState.role },
    role: authState.role,
    teamId: null,
    token: 'test-token',
    status: authState.status,
    isAuthenticated: authState.status === 'authenticated',
    isAdmin: authState.role === 'admin',
    canAccessAdmin: authState.role === 'admin',
    canAccessAgent: authState.role === 'agent',
    login: async () => {
      throw new Error('hors sujet dans un test de rendu');
    },
    logout: () => undefined,
    refresh: async () => null,
  }),
}));

const PASSWORD = 'academy-e2e-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';

const auth = (req: request.Test, token = agentToken) => req.set('Authorization', `Bearer ${token}`);

/** Le premier module du parcours (M1) et son contenu éditorial. */
const M1 = TRAINING_MODULES[0];

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token as string;
}

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

/** Le catalogue tel que le serveur le renvoie pour l'agent connecté. */
async function fetchCatalog(): Promise<TrainingCatalog> {
  const res = await auth(request(app).get('/api/training/catalog'));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as TrainingCatalog;
}

/** Le détail d'un module, tel que le serveur le renvoie. */
async function fetchModule(key: string): Promise<TrainingModuleDetail> {
  const res = await auth(request(app).get(`/api/training/modules/${encodeURIComponent(key)}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as TrainingModuleDetail;
}

/** Rendu statique d'un composant d'interface (pas de navigateur). */
function render(element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/training'] }, element),
  );
}

/**
 * Échappement du texte comme React le fait dans le HTML rendu.
 *
 * `renderToStaticMarkup` produit `&#x27;` pour l'apostrophe ASCII : sans
 * cette étape, une assertion sur un texte français contenant `'` échouerait
 * alors que l'écran affiche bien la bonne phrase.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  // Le catalogue est publié comme au démarrage de l'application.
  await applyTrainingContent(db);

  await insertUser('Admin Formation E2E', 'admin-academy-e2e@test.ch', 'admin');
  await insertUser('Agent Formation E2E', 'agent-academy-e2e@test.ch', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-academy-e2e@test.ch');
  agentToken = await login('agent-academy-e2e@test.ch');
  // Les migrations PGlite + la publication du catalogue prennent une
  // vingtaine de secondes : on laisse une marge, sinon la suite peut tomber
  // sur le timeout de hook quand la machine est déjà chargée (les autres
  // workers de la swarm lancent leurs propres suites en parallèle).
}, 120_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(() => {
  authState.role = 'agent';
  authState.status = 'authenticated';
});

describe('Académie de formation — catalogue et progression', () => {
  it('rend les 7 modules du parcours avec leur statut et une action de reprise', async () => {
    const catalog = await fetchCatalog();

    expect(catalog.modules).toHaveLength(7);
    expect(catalog.level).toBe('N1');
    expect(catalog.contentVersion).toBe('fr-v1');

    const html = render(
      React.createElement(AcademyCatalogView as any, {
        catalog,
        loading: false,
        error: null,
        onOpenModule: () => undefined,
      }),
    );

    // Chaque module publié est présent, avec son objectif.
    for (const module of catalog.modules) {
      expect(html).toContain(module.title);
    }
    // Un parcours vierge : rien de commencé, une action pour commencer.
    expect(html).toContain('Non commencé');
    expect(html).toContain('Commencer');
    // Le bandeau de certification est là, et il ne met pas en cause l'agent.
    expect(html).toContain('Formation requise avant le phoning');
    expect(html).not.toContain('échec');
    expect(html).not.toContain('Vous n’avez pas');
  });

  it('marquer une leçon comme terminée met à jour la progression du module', async () => {
    const before = await fetchCatalog();
    const module = before.modules.find((item) => item.key === M1.key);
    expect(module).toBeDefined();
    expect(module!.progress.lessonsCompleted).toBe(0);
    expect(module!.progress.status).toBe('not_started');

    const detail = await fetchModule(M1.key);
    const lesson = detail.lessons[0];

    const marked = await auth(
      request(app).post(`/api/training/lessons/${lesson.id}/progress`),
    ).send({ status: 'completed' });
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body.lesson.status).toBe('completed');
    expect(marked.body.module.lessonsCompleted).toBe(1);

    const after = await fetchCatalog();
    const updated = after.modules.find((item) => item.key === M1.key)!;
    expect(updated.progress.lessonsCompleted).toBe(1);
    expect(updated.progress.status).toBe('in_progress');
    expect(updated.progress.percent).toBeGreaterThan(0);

    // L'interface dit exactement cela : « en cours », et l'action devient
    // « Reprendre ».
    const html = render(
      React.createElement(AcademyCatalogView as any, {
        catalog: after,
        loading: false,
        error: null,
        onOpenModule: () => undefined,
      }),
    );
    expect(html).toContain('En cours');
    expect(html).toContain('Reprendre');
    expect(html).toContain('1 /');
  });
});

describe('Académie de formation — vue d’un module', () => {
  it('montre le contenu, l’exercice, la checklist, le quiz et le jeu de rôle', async () => {
    const detail = await fetchModule(M1.key);

    const html = render(
      React.createElement(AcademyModuleView as any, {
        detail,
        loading: false,
        error: null,
        busyLessonId: null,
        quizResult: null,
        quizError: null,
        quizSubmitting: false,
        roleplayError: null,
        roleplaySubmitting: false,
        onBack: () => undefined,
        onMarkLesson: () => undefined,
        onSubmitQuiz: () => undefined,
        onRetryQuiz: () => undefined,
        onSubmitRoleplay: () => undefined,
      }),
    );

    // Les trois natures de contenu, séparées : cours, exercice, checklist.
    expect(html).toContain('Le contenu');
    expect(html).toContain('Exercice');
    expect(html).toContain('Checklist');
    // L'action de progression est là, une par leçon non terminée.
    expect(html).toContain('Marquer comme terminé');
    // Le quiz et le jeu de rôle ont leur place.
    expect(html).toContain('Jeu de rôle');
    expect(html).toContain('Envoyer pour relecture');
    // Et rien ne divulgue une bonne réponse avant la tentative.
    expect(html).not.toContain('Réponse attendue');
  });
});

describe('Académie de formation — quiz', () => {
  it('ne révèle ni la bonne réponse ni l’explication avant la tentative', async () => {
    const detail = await fetchModule(M1.key);
    expect(detail.quiz).not.toBeNull();
    expect(detail.quiz!.questions.length).toBeGreaterThan(0);

    for (const question of detail.quiz!.questions) {
      expect((question as Record<string, unknown>).correctIndex).toBeUndefined();
      expect((question as Record<string, unknown>).explanation).toBeUndefined();
    }
  });

  it('une tentative renvoie une note et les explications', async () => {
    const detail = await fetchModule(M1.key);
    const quiz = detail.quiz!;

    // Les bonnes réponses sont lues dans le contenu éditorial : le test
    // vérifie la NOTE SERVEUR, pas une devinette.
    const answers = M1.quiz.questions.map((question) => ({
      questionKey: question.key,
      selectedIndex: question.correctIndex,
    }));

    const attempt = await auth(
      request(app).post(`/api/training/quizzes/${quiz.id}/attempt`),
    ).send({ answers });
    expect(attempt.status, JSON.stringify(attempt.body)).toBe(200);

    const result = attempt.body as TrainingAttemptResult;
    expect(result.score).toBe(100);
    expect(result.passed).toBe(true);
    expect(result.results).toHaveLength(quiz.questions.length);

    // Le débriefing porte les explications : c'est ce que l'agent lit.
    const explanation = M1.quiz.questions[0].explanation;
    expect(result.results[0].explanation).toBe(explanation);
    expect(result.results[0].correct).toBe(true);

    const html = render(React.createElement(QuizResultPanel as any, { result }));
    expect(html).toContain('100 %');
    expect(html).toContain('Quiz réussi');
    expect(html).toContain(escapeHtml(explanation));
  });

  it('le quiz n’est plus repassable une fois le nombre de tentatives atteint', async () => {
    const detail = await fetchModule(M1.key);
    const quiz = detail.quiz!;

    // Le serveur refuse une tentative au-delà de la limite (409
    // `max_attempts_reached`) : l'écran ne doit pas proposer le
    // questionnaire dans ce cas.
    const exhausted = render(
      React.createElement(QuizPanel as any, {
        quiz,
        result: null,
        onSubmit: () => undefined,
        onRetry: () => undefined,
        submitting: false,
        error: null,
        attemptsRemaining: 0,
        bestScore: 60,
      }),
    );
    expect(exhausted).toContain('Nombre maximal de tentatives atteint');
    expect(exhausted).toContain('60 %');
    // Pas de questionnaire : pas d'action qui échoue.
    expect(exhausted).not.toContain('Envoyer mes réponses');
    expect(exhausted).not.toContain('Recommencer le quiz');

    // Tant qu'une tentative reste, le questionnaire est proposé — et il dit
    // combien il en reste.
    const available = render(
      React.createElement(QuizPanel as any, {
        quiz,
        result: null,
        onSubmit: () => undefined,
        onRetry: () => undefined,
        submitting: false,
        error: null,
        attemptsRemaining: 2,
        bestScore: 60,
      }),
    );
    expect(available).toContain('data-testid="quiz-panel"');
    expect(available).toContain('2 tentatives restantes');
    expect(available).toContain('meilleure tentative : 60 %');
    expect(available).not.toContain('Nombre maximal de tentatives atteint');
  });
});

describe('Académie de formation — jeu de rôle', () => {
  it('un jeu de rôle peut être écrit et envoyé pour relecture', async () => {
    const created = await auth(request(app).post('/api/training/roleplays')).send({
      moduleKey: M1.key,
      scenario: 'Le prospect compare avec un concurrent moins cher.',
      script: 'J’ai repris le prix par la valeur, puis proposé un créneau.',
      status: 'submitted',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.status).toBe('submitted');
    expect(created.body.moduleKey).toBe(M1.key);

    const detail = await fetchModule(M1.key);
    const roleplay = detail.roleplays.find((item) => item.id === created.body.id) as
      | TrainingRoleplay
      | undefined;
    expect(roleplay).toBeDefined();
    expect(roleplay!.status).toBe('submitted');

    const html = render(
      React.createElement(RoleplayPanel as any, {
        moduleKey: M1.key,
        moduleTitle: M1.title,
        roleplays: detail.roleplays,
        onSubmit: () => undefined,
        submitting: false,
        error: null,
      }),
    );
    expect(html).toContain('Le prospect compare avec un concurrent moins cher.');
    expect(html).toContain('Envoyé');
    expect(html).toContain('Envoyer pour relecture');
  });
});

describe('Académie de formation — état « formation requise »', () => {
  it('la bannière montre ce qui manque et ce que la certification débloque', async () => {
    const catalog = await fetchCatalog();
    const status: TrainingStatus = catalog.status;

    // L'agent de ce test n'a pas de certification : il lui en faut.
    expect(status.certified).toBe(false);
    expect(status.missing.length).toBeGreaterThan(0);

    const html = render(
      React.createElement(TrainingRequiredBanner as any, {
        missing: status.missing,
        onStart: () => undefined,
      }),
    );

    expect(html).toContain('Formation requise avant le phoning');
    expect(html).toContain('Modules à terminer');
    expect(html).toContain('Quiz à valider');
    expect(html).toContain('Jeux de rôle à faire relire');
    expect(html).toContain('Ce que la certification N1 vous débloque');
    expect(html).toContain('Composer et appeler depuis le poste d’appel.');
    // Ton : aucune mise en cause de l'agent.
    expect(html).not.toContain('échoué');
    expect(html).not.toContain('manquant');
  });

  it('l’état de certification est affiché sans reproche', async () => {
    const catalog = await fetchCatalog();
    const html = render(
      React.createElement(CertificationStateCard as any, { status: catalog.status }),
    );
    expect(html).toContain('Certification N1 en cours');
    expect(html).toContain('Chaque étape compte');
  });

  it('la certification obtenue, reprise d’activité et révoquée sont distinguées', async () => {
    const catalog = await fetchCatalog();
    const base = catalog.status;

    // Obtenue : l'agent est certifié, le phoning est ouvert.
    const obtained = render(
      React.createElement(CertificationStateCard as any, {
        status: {
          ...base,
          certified: true,
          certification: {
            id: 1,
            level: 'N1',
            source: 'assessment',
            status: 'active',
            score: 92,
            issuedAt: '2026-10-01T08:00:00.000Z',
            expiresAt: null,
            grantedBy: null,
            revokedAt: null,
            revokeReason: null,
            contentVersion: 'fr-v1',
          },
        },
      }),
    );
    expect(obtained).toContain('Certification N1 active');
    expect(obtained).toContain('le phoning est ouvert');
    // La certification est celle du parcours : la source est dite.
    expect(obtained).toContain(escapeHtml('Parcours validé'));

    // Reprise d’activité : la certification vient de la reprise, pas du parcours.
    const legacy = render(
      React.createElement(CertificationStateCard as any, {
        status: {
          ...base,
          certified: true,
          certification: {
            id: 2,
            level: 'N1',
            source: 'legacy',
            status: 'active',
            score: null,
            issuedAt: '2026-09-01T08:00:00.000Z',
            expiresAt: null,
            grantedBy: null,
            revokedAt: null,
            revokeReason: null,
            contentVersion: 'fr-v1',
          },
        },
      }),
    );
    expect(legacy).toContain('Certification N1 active');
    // La source de la certification est dite : ici, une reprise d'activité.
    expect(legacy).toContain(escapeHtml("Reprise d'activité"));

    // Révoquée : le parcours se reconstruit, l’agent n’est pas blâmé.
    const revoked = render(
      React.createElement(CertificationStateCard as any, {
        status: {
          ...base,
          certified: false,
          certification: {
            id: 3,
            level: 'N1',
            source: 'assessment',
            status: 'revoked',
            score: 74,
            issuedAt: '2026-09-01T08:00:00.000Z',
            expiresAt: null,
            grantedBy: null,
            revokedAt: '2026-10-10T08:00:00.000Z',
            revokeReason: 'conformité à rejouer',
            contentVersion: 'fr-v1',
          },
        },
      }),
    );
    expect(revoked).toContain('Certification N1 révoquée');
    expect(revoked).toContain('conformité à rejouer');
    expect(revoked).toContain('reconstruit module par module');
    expect(revoked).not.toContain('échec');
  });
});

describe('Académie de formation — accès et navigation', () => {
  it('un admin est renvoyé hors de l’académie', () => {
    expect(trainingAccessDecision('authenticated', true)).toBe('redirect-admin');

    // La destination est l'espace d'administration, pas la page d'accueil
    // de l'agent : un admin qui atterrit sur /training doit retrouver SON
    // poste de travail, jamais le parcours d'un agent.
    const adminTarget = trainingRedirectTarget(trainingAccessDecision('authenticated', true));
    expect(adminTarget).toBe(ADMIN_HOME_PATH);
    expect(adminTarget).toBe('/admin/pilotage');

    // La route elle-même réserve `/training` aux agents.
    const route = trainingRoutes.find((item) => item.path === '/training');
    expect(route).toBeDefined();
    expect(route!.agentOnly).toBe(true);

    // Et l'écran, monté hors routeur, refuse aussi de s'afficher pour un admin.
    authState.role = 'admin';
    const html = render(React.createElement(TrainingPage as any, {}));
    expect(html).not.toContain('Académie de formation');
    expect(html).not.toContain('Parcours de certification');
  });

  it('un visiteur non authentifié est refusé', () => {
    expect(trainingAccessDecision('anonymous', false)).toBe('redirect-login');
    expect(trainingAccessDecision('loading', false)).toBe('pending');

    // Un visiteur anonyme part vers la connexion ; pendant le rechargement de
    // session, on n'envoie personne nulle part (le jeton est déjà là).
    expect(trainingRedirectTarget(trainingAccessDecision('anonymous', false))).toBe('/login');
    expect(trainingRedirectTarget(trainingAccessDecision('loading', false))).toBeNull();

    // Un agent, lui, entre.
    expect(trainingAccessDecision('authenticated', false)).toBe('allow');
    expect(trainingRedirectTarget(trainingAccessDecision('authenticated', false))).toBeNull();
  });

  it('la navigation agent ne porte plus d’entrée « Revues d’appels »', () => {
    const agentNav = navigationForRole({ role: 'agent' });
    const training = agentNav.find((entry) => entry.key === 'agent-training');

    expect(training?.to).toBe('/training');
    expect(training?.label).toBe('Formation');
    // La revue d'appel est devenue un onglet de la formation : l'agent a
    // 6 entrées d'espace de travail (hors messagerie), plus 7 avec celle-ci.
    expect(agentNav.some((entry) => entry.to === '/coaching')).toBe(false);
    expect(agentNav.filter((entry) => entry.to !== '/chat')).toHaveLength(6);
    expect(NAV_MATRIX.some((entry) => entry.role === 'agent' && entry.to === '/coaching')).toBe(false);

    // L'éditeur reste accessible à l'encadrement par deep link, sans entrée
    // de menu : la navigation en sections ne le liste plus.
    expect(canEditCoaching({ role: 'admin' })).toBe(true);
    expect(canEditCoaching({ role: 'manager' })).toBe(true);
    expect(navigationForRole({ role: 'admin' }).some((entry) => entry.to === '/coaching')).toBe(false);
    expect(navigationForRole({ role: 'manager' }).some((entry) => entry.to === '/coaching')).toBe(false);
    expect(navigationForRole({ role: 'admin' }).some((entry) => entry.to === '/training')).toBe(false);
  });

  it('un agent qui ouvre /coaching est redirigé vers ses retours', () => {
    expect(coachingAccessDecision('authenticated', 'agent')).toBe('redirect-training');
    expect(coachingRedirectTarget('redirect-training')).toBe(TRAINING_RETURNS_PATH);
    expect(TRAINING_RETURNS_PATH).toBe('/training?tab=retours');

    // L'encadrement, lui, entre : admin global et manager scopé.
    expect(coachingAccessDecision('authenticated', 'admin')).toBe('allow-editor');
    expect(coachingAccessDecision('authenticated', 'manager')).toBe('allow-editor');
    expect(coachingAccessDecision('anonymous', null)).toBe('redirect-login');
    expect(coachingAccessDecision('loading', null)).toBe('pending');

    // La route porte la même règle et la page répète le refus.
    const route = coachingRoutes.find((item) => item.path === '/coaching');
    expect(route?.coachingEditor).toBe(true);
    expect(route?.agentOnly).toBeFalsy();

    authState.role = 'agent';
    const html = render(React.createElement(CoachingPage as any, {}));
    expect(html).not.toContain('Revoyez les appels récents');
    expect(html).not.toContain('Créer la revue');

    authState.role = 'admin';
    const adminHtml = render(React.createElement(CoachingPage as any, {}));
    expect(adminHtml).toContain('Revues d’appels');
  });
});

describe('Formation — onglets Parcours et Mes retours', () => {
  const noop = () => undefined;

  function makeReview(overrides: Partial<CoachingReview> = {}): CoachingReview {
    return {
      id: 1,
      callId: 10,
      agentId: 2,
      agentName: 'Agent Test',
      reviewerId: 1,
      reviewerName: 'Manager Test',
      score: 4,
      strengths: 'Écoute active et reformulation claire',
      improvements: 'Annoncer le tarif dès la découverte',
      tags: ['écoute', 'découverte'],
      status: 'published',
      publishedAt: '2026-10-20T09:00:00.000Z',
      createdAt: '2026-10-19T09:00:00.000Z',
      updatedAt: '2026-10-20T09:00:00.000Z',
      call: {
        id: 10,
        date: '2026-10-18T10:00:00.000Z',
        result: 'rdv_obtenu',
        duration: 120,
        notes: null,
        contactId: 5,
        contactName: 'Boulangerie Test',
        campaignName: null,
      },
      ...overrides,
    };
  }

  const catalog: TrainingV2Catalog = {
    locale: 'fr-CH',
    program: {
      id: 1,
      key: 'prospection-academy',
      title: 'Prospection Academy',
      version: '1.0.0',
      locale: 'fr-CH',
      market: 'CH',
      status: 'published',
    },
    modules: [
      {
        id: 1,
        key: 'M1',
        title: 'Préparer son appel',
        objective: 'Arriver préparé.',
        description: null,
        durationMinutes: 30,
        orderIndex: 1,
        isRequired: true,
        contentVersion: '1.0.0',
        lessonsTotal: 3,
        lessonsCompleted: 3,
        percent: 100,
        status: 'completed',
        quiz: null,
        openAnswersCount: 0,
        decisionCasesCount: 0,
        simulationsCount: 0,
      },
      {
        id: 2,
        key: 'M2',
        title: 'Traiter les objections',
        objective: 'Répondre sans défendre.',
        description: null,
        durationMinutes: 40,
        orderIndex: 2,
        isRequired: true,
        contentVersion: '1.0.0',
        lessonsTotal: 4,
        lessonsCompleted: 1,
        percent: 25,
        status: 'in_progress',
        quiz: null,
        openAnswersCount: 0,
        decisionCasesCount: 0,
        simulationsCount: 0,
      },
      {
        id: 3,
        key: 'M3',
        title: 'Conclure',
        objective: 'Proposer la suite.',
        description: null,
        durationMinutes: 25,
        orderIndex: 3,
        isRequired: true,
        contentVersion: '1.0.0',
        lessonsTotal: 2,
        lessonsCompleted: 0,
        percent: 0,
        status: 'not_started',
        quiz: null,
        openAnswersCount: 0,
        decisionCasesCount: 0,
        simulationsCount: 0,
      },
    ],
    generatedAt: '2026-10-20T09:00:00.000Z',
  };

  it('lit l’onglet dans l’URL, avec « Parcours » par défaut', () => {
    expect(readTrainingTab(new URLSearchParams('tab=retours'))).toBe('retours');
    expect(readTrainingTab(new URLSearchParams('tab=parcours'))).toBe('parcours');
    expect(readTrainingTab(new URLSearchParams())).toBe('parcours');
    expect(readTrainingTab(new URLSearchParams('tab=inconnu'))).toBe('parcours');
  });

  it('rend les deux onglets et sélectionne « Mes retours » par deep-link', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/training?tab=retours'] },
        React.createElement(TrainingPage as any, {}),
      ),
    );
    expect(html).toContain('training-tabs');
    expect(html).toContain('Parcours');
    expect(html).toContain('Mes retours');
    expect(html).toMatch(/aria-selected="true"[^>]*data-testid="training-tab-retours"/);
    // L'académie n'est pas montée sous l'onglet des retours.
    expect(html).not.toContain('data-testid="academy-v2-nav"');
  });

  it('affiche les revues publiées et JAMAIS un brouillon', () => {
    const published = makeReview();
    const draft = makeReview({
      id: 2,
      status: 'draft',
      publishedAt: null,
      strengths: 'BROUILLON INTERNE À NE PAS DIVULGUER',
      improvements: 'Brouillon axe',
    });

    const html = render(
      React.createElement(TrainingFeedbackView as any, {
        reviews: [published, draft],
        catalog,
        loading: false,
        error: null,
        onRefresh: noop,
      }),
    );

    expect(html).toContain('Mes retours');
    expect(html).toContain('Boulangerie Test');
    expect(html).toContain('4/5');
    expect(html).toContain('Écoute active et reformulation claire');
    expect(html).toContain('Annoncer le tarif dès la découverte');
    expect(html).toContain('écoute');
    expect(html).not.toContain('BROUILLON INTERNE');
    expect(html).not.toContain('Publier');
    expect(html).not.toContain('Modifier');
    // Le module recommandé vient du PARCOURS réel, pas d'une correspondance
    // inventée avec un tag de la revue.
    expect(html).toContain('Module recommandé');
    expect(html).toContain('Traiter les objections');
    expect(html).toContain('Reprendre le module');
  });

  it('ne fabrique pas de lien revue → module sans donnée explicite', () => {
    expect(reviewTrainingTarget(makeReview())).toBeNull();
    const html = render(
      React.createElement(TrainingFeedbackView as any, {
        reviews: [makeReview()],
        catalog,
        loading: false,
        error: null,
        onRefresh: noop,
      }),
    );
    expect(html).not.toContain('Revoir :');

    const linked = {
      ...makeReview(),
      moduleKey: 'M2',
      moduleTitle: 'Traiter les objections',
      lessonId: 42,
      lessonTitle: 'Le prix trop élevé',
    } as CoachingReview;
    const target = reviewTrainingTarget(linked);
    expect(target).toEqual({
      moduleKey: 'M2',
      moduleTitle: 'Traiter les objections',
      lessonId: 42,
      lessonTitle: 'Le prix trop élevé',
    });
    expect(trainingTargetHref(target!)).toBe('/training?tab=parcours&view=lesson&module=M2&lesson=42');

    const linkedHtml = render(
      React.createElement(TrainingFeedbackView as any, {
        reviews: [linked],
        catalog,
        loading: false,
        error: null,
        onRefresh: noop,
      }),
    );
    expect(linkedHtml).toContain('Revoir : Traiter les objections · Le prix trop élevé');
  });

  it('filtre et trie les retours sans dépendre du serveur pour le brouillon', () => {
    const reviews = [
      makeReview({ id: 1, publishedAt: '2026-10-01T09:00:00.000Z' }),
      makeReview({ id: 2, publishedAt: '2026-10-20T09:00:00.000Z', strengths: 'Le plus récent' }),
      makeReview({ id: 3, status: 'draft', publishedAt: null }),
    ];
    const visible = publishedReviewsOnly(reviews);
    expect(visible.map((review) => review.id)).toEqual([1, 2]);
  });

  it('recommande le module commencé, sinon le premier non terminé, jamais un module inventé', () => {
    expect(recommendedModule(catalog.modules)?.key).toBe('M2');
    expect(recommendedModule([catalog.modules[2]])?.key).toBe('M3');
    expect(recommendedModule([catalog.modules[0]])).toBeNull();
  });

  it('borne la fenêtre des retours à 365 jours (limite serveur : 366)', () => {
    const range = feedbackRange(new Date(2026, 9, 24, 12, 0));
    expect(range).toEqual({ from: '2025-10-25', to: '2026-10-24' });
  });
});
