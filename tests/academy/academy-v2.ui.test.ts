import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AcademyV2CatalogView,
  AcademyV2LessonList,
  AcademyV2LessonReader,
  AcademyV2ModuleView,
  AcademyV2OpenAnswersPanel,
  AcademyV2QuizPanel,
} from '../../src/pages/academy/AcademyV2Components';
import { AcademyV2ExamPanel, AcademyV2ExamResult, examPlanFromComposition } from '../../src/pages/academy/AcademyV2Exam';
import { AcademyPage } from '../../src/pages/academy/AcademyPage';
import { ToastProvider } from '../../src/components/ui/toast';
import { MarkdownContent } from '../../src/pages/academy/AcademyV2Markdown';
import { AcademyV2ErrorBanner } from '../../src/pages/academy/AcademyV2Shared';
import type {
  TrainingV2Catalog,
  TrainingV2Exam,
  TrainingV2ExamAttempt,
  TrainingV2ExamComposition,
  TrainingV2Lesson,
  TrainingV2Me,
  TrainingV2ModuleDetail,
  TrainingV2OpenAnswer,
  TrainingV2PendingAttempt,
  TrainingV2QuizAttempt,
  TrainingV2QuizStart,
} from '../../src/lib/api';

/**
 * TESTS DE RENDU — ACADÉMIE V2.
 *
 * Le harnais du projet n'ouvre pas de navigateur : on rend les composants
 * présentationnels avec `renderToStaticMarkup`, exactement comme les specs E2E
 * existantes. Les tests figent les trois parcours critiques :
 *   - catalogue vide -> état explicite, pas un écran blanc ;
 *   - module avec leçon -> titre, durée, statut, reprise ;
 *   - quiz -> aucun corrigé visible avant la soumission.
 */

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/training'] }, element),
  );
}

const noop = () => undefined;

const baseProgram: TrainingV2Catalog['program'] = {
  id: 11,
  key: 'prospection-academy',
  title: 'Prospection Academy 1.0.0 — fr-CH',
  version: '1.0.0',
  locale: 'fr-CH',
  market: 'CH',
  status: 'published',
};

const baseModule: TrainingV2ModuleDetail['module'] = {
  id: 1,
  key: 'M1',
  title: 'Préparer son appel',
  objective: 'Arriver préparé et choisir la bonne cible.',
  description: 'Module de préparation.',
  durationMinutes: 35,
  orderIndex: 1,
  isRequired: true,
  contentVersion: '1.0.0',
  lessonsTotal: 2,
  lessonsCompleted: 0,
  percent: 0,
  status: 'not_started',
};

const lessons: TrainingV2Lesson[] = [
  {
    id: 101,
    key: 'M1-L1',
    title: 'Choisir sa cible',
    body: '# Choisir sa cible\n\nUn appel préparé vaut **deux fois** un appel improvisé.',
    kind: 'lesson',
    orderIndex: 1,
    durationMinutes: 15,
    status: 'not_started',
    completedAt: null,
    lastSeenAt: null,
  },
  {
    id: 102,
    key: 'M1-L2',
    title: 'Préparer ses arguments',
    body: '## Les trois arguments\n\n- Le besoin\n- La preuve\n- La suite',
    kind: 'exercise',
    orderIndex: 2,
    durationMinutes: 20,
    status: 'not_started',
    completedAt: null,
    lastSeenAt: null,
  },
];

function makeQuiz(overrides: Partial<NonNullable<TrainingV2ModuleDetail['quiz']>> = {}) {
  return {
    id: 501,
    key: 'M1-QUIZ',
    title: 'Quiz — Préparer son appel',
    passingScore: 80,
    maxAttempts: 3,
    drawCount: 5,
    durationMinutes: 10,
    questions: Array.from({ length: 10 }, (_, index) => ({
      id: 1000 + index,
      key: `Q-M1-${String(index + 1).padStart(3, '0')}`,
      prompt: `Question ${index + 1} — quel est le bon réflexe ?`,
      options: ['Réponse A', 'Réponse B', 'Réponse C', 'Réponse D'],
      orderIndex: index + 1,
    })),
    attempts: 0,
    attemptsRemaining: 3,
    bestScore: null,
    passed: false,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<TrainingV2ModuleDetail> = {}): TrainingV2ModuleDetail {
  return {
    locale: 'fr-CH',
    program: baseProgram!,
    module: baseModule,
    lessons,
    quiz: makeQuiz(),
    openAnswers: [],
    decisionCases: [],
    simulations: [],
    exams: [makeExam()],
    generatedAt: '2026-10-24T04:00:00.000Z',
    ...overrides,
  };
}

const emptyMe: TrainingV2Me = {
  locale: 'fr-CH',
  program: null,
  modules: [],
  attempts: [],
  certifications: [],
  certification: null,
  certified: false,
  pendingReviews: 0,
  missing: [
    {
      type: 'program',
      code: 'program_not_published',
      label: 'Aucun programme publié pour votre locale',
    },
  ],
  generatedAt: '2026-10-24T04:00:00.000Z',
};

const catalogWithProgram: TrainingV2Catalog = {
  locale: 'fr-CH',
  program: baseProgram,
  modules: [
    {
      ...baseModule,
      quiz: {
        id: 501,
        key: 'M1-QUIZ',
        title: 'Quiz — Préparer son appel',
        passingScore: 80,
        maxAttempts: 3,
        drawCount: 5,
        attempts: 0,
        attemptsRemaining: 3,
        bestScore: null,
        passed: false,
        lastAttemptAt: null,
      },
      openAnswersCount: 1,
      decisionCasesCount: 1,
      simulationsCount: 0,
    },
  ],
  generatedAt: '2026-10-24T04:00:00.000Z',
};

function makeExam(overrides: Partial<TrainingV2Exam> = {}): TrainingV2Exam {
  return {
    id: 901,
    key: 'FINAL-A',
    variant: 'A',
    title: 'Examen final A',
    passingScore: 80,
    composition: {
      counts: { mcq: 14, open: 2, decision: 2, simulation: 2 },
      estimatedMinutes: 40,
      parts: [
        { name: 'written', timeMinutes: 20 },
        { name: 'simulation', timeMinutes: 16 },
        { name: 'feedback', timeMinutes: 4 },
      ],
      criticalComplianceMustPass: true,
    },
    passed: false,
    bestScore: null,
    attempts: 0,
    ...overrides,
  };
}

describe('Académie V2 — catalogue', () => {
  it('affiche un état vide explicite quand aucun programme n’est publié', () => {
    const html = render(
      React.createElement(AcademyV2CatalogView, {
        catalog: {
          locale: 'fr-CH',
          program: null,
          modules: [],
          generatedAt: '2026-10-24T04:00:00.000Z',
        },
        me: emptyMe,
        gateCanCall: false,
        exams: [],
        loading: false,
        error: null,
        onRetry: noop,
        onRetryGate: noop,
        onRetryExams: noop,
        onOpenModule: noop,
        onOpenExam: noop,
        onOpenLegacy: noop,
      }),
    );

    expect(html).toContain('Aucun parcours publié pour votre langue');
    expect(html).toContain('fr-CH');
    expect(html).toContain('Ouvrir le programme actuel');
    expect(html).toContain('Réessayer');
    // Jamais un écran blanc : l'état vide porte un titre et une action.
    expect(html).toContain('data-testid="academy-v2-empty-no-program"');
    expect(html.length).toBeGreaterThan(200);
  });

  it('affiche les modules, la progression, la prochaine action et le badge N1', () => {
    const html = render(
      React.createElement(AcademyV2CatalogView, {
        catalog: catalogWithProgram,
        me: {
          ...emptyMe,
          program: baseProgram,
          modules: [
            {
              id: 1,
              key: 'M1',
              title: 'Préparer son appel',
              percent: 0,
              status: 'not_started',
              lessonsCompleted: 0,
              lessonsTotal: 2,
            },
          ],
        },
        gateCanCall: false,
        exams: [makeExam()],
        loading: false,
        error: null,
        onRetry: noop,
        onRetryGate: noop,
        onRetryExams: noop,
        onOpenModule: noop,
        onOpenExam: noop,
        onOpenLegacy: noop,
      }),
    );

    // Libellé unifié avec la matrice de navigation (`/training` = « Formation »).
    expect(html).toContain('Formation');
    expect(html).toContain('Préparer son appel');
    expect(html).toContain('Prochaine action');
    expect(html).toContain('Commencer le module');
    expect(html).toContain('N1 · à valider');
    expect(html).toContain('Examen final');
    expect(html).toContain('14 QCM');
    expect(html).toContain('Progression globale');
  });

  it('n’affiche pas un faux état vide quand le chargement échoue', () => {
    const html = render(
      React.createElement(AcademyV2CatalogView, {
        catalog: null,
        me: null,
        gateCanCall: null,
        exams: [],
        loading: false,
        error: 'Le serveur est indisponible.',
        onRetry: noop,
        onRetryGate: noop,
        onRetryExams: noop,
        onOpenModule: noop,
        onOpenExam: noop,
        onOpenLegacy: noop,
      }),
    );

    expect(html).toContain('Parcours indisponible');
    expect(html).toContain('Le serveur est indisponible.');
    expect(html).toContain('Réessayer');
    expect(html).not.toContain('Aucun parcours publié');
  });
});

describe('Académie V2 — module et leçon', () => {
  it('liste les leçons avec durée, statut et bouton « Reprendre »', () => {
    const html = render(
      React.createElement(AcademyV2LessonList, {
        lessons,
        moduleObjective: baseModule.objective,
        onOpenLesson: noop,
      }),
    );

    expect(html).toContain('Choisir sa cible');
    expect(html).toContain('Préparer ses arguments');
    expect(html).toContain('15 min');
    expect(html).toContain('20 min');
    expect(html).toContain('Non commencé');
    expect(html).toContain('Reprendre');
    expect(html).toContain('Objectif du module');
    // Une liste ordonnée, jamais un tableau large.
    expect(html).toContain('<ol');
    expect(html).not.toContain('<table');
  });

  it('rend le module avec ses onglets accessibles et le lecteur markdown', () => {
    const detail = makeDetail();
    const html = render(
      React.createElement(AcademyV2ModuleView, {
        detail,
        me: { ...emptyMe, program: baseProgram },
        loading: false,
        error: null,
        activeTab: 'lessons',
        onTabChange: noop,
        onBack: noop,
        onRetry: noop,
        onOpenLesson: noop,
        onOpenExam: noop,
        quizResult: null,
        quizError: null,
        quizSubmitting: false,
        onQuizSubmit: noop,
        onQuizRetry: noop,
        openPending: {},
        openError: null,
        openSubmittingId: null,
        onOpenSubmit: noop,
        decisionResults: {},
        decisionError: null,
        decisionSubmittingId: null,
        onDecisionSubmit: noop,
        onDecisionReset: noop,
        simulationPending: {},
        simulationError: null,
        simulationSubmittingId: null,
        onSimulationSubmit: noop,
      }),
    );

    expect(html).toContain('data-testid="academy-v2-tabs"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-controls="academy-v2-panel-lessons"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('Reprendre');
    expect(html).toContain('Leçons');
    expect(html).toContain('Quiz');
  });

  it('le lecteur affiche le markdown et les navigations précédente/suivante', () => {
    const html = render(
      React.createElement(AcademyV2LessonReader, {
        lesson: lessons[0],
        moduleTitle: baseModule.title,
        position: 1,
        total: 2,
        previous: null,
        next: lessons[1],
        onBack: noop,
        onOpenLesson: noop,
        onMarkCompleted: noop,
        seenSubmitting: false,
        completeSubmitting: false,
        error: null,
        onRetry: noop,
      }),
    );

    expect(html).toContain('Choisir sa cible');
    expect(html).toContain('Leçon 1 / 2');
    expect(html).toContain('<strong>deux fois</strong>');
    expect(html).toContain('Leçon suivante');
    expect(html).toContain('Marquer comme terminée');
    expect(html).toContain('disabled=""'); // « précédente » au premier écran
  });

  it('le markdown n’interprète jamais de HTML importé', () => {
    const html = render(
      React.createElement(MarkdownContent, {
        text: '# Titre\n\n<script>alert("xss")</script>\n\n**gras**',
      }),
    );

    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<strong>gras</strong>');
  });
});

describe('Académie V2 — quiz', () => {
  function makeDrawn(): TrainingV2QuizStart {
    const quiz = makeQuiz();
    return {
      attemptId: 1234,
      quizId: quiz.id,
      quizKey: quiz.key,
      title: quiz.title,
      passingScore: quiz.passingScore,
      drawnCount: 5,
      startedAt: '2026-10-24T04:00:00.000Z',
      expiresAt: '2026-10-24T06:00:00.000Z',
      resumed: false,
      attemptsUsed: 0,
      attemptsRemaining: 3,
      questions: quiz.questions.slice(0, 5),
    };
  }

  it('affiche l’écran de départ avant le tirage', () => {
    const html = render(
      React.createElement(AcademyV2QuizPanel, {
        quiz: makeQuiz(),
        result: null,
        drawn: null,
        starting: false,
        startError: null,
        onStart: noop,
        attemptsRemaining: 3,
        bestScore: null,
        onSubmit: noop,
        onRetry: noop,
        submitting: false,
        error: null,
      }),
    );

    expect(html).toContain('Tirage : 5 questions notées');
    expect(html).toContain('banque de 10 questions');
    expect(html).toContain('Commencer le quiz');
    expect(html).toContain('data-testid="academy-v2-quiz-start"');
  });

  it('affiche exactement les 5 questions du tirage, sans corrigé', () => {
    const html = render(
      React.createElement(AcademyV2QuizPanel, {
        quiz: makeQuiz(),
        result: null,
        drawn: makeDrawn(),
        starting: false,
        startError: null,
        onStart: noop,
        attemptsRemaining: 3,
        bestScore: null,
        onSubmit: noop,
        onRetry: noop,
        submitting: false,
        error: null,
      }),
    );

    expect(html).toContain('Tirage : 5 questions notées');
    expect(html).toContain('Question 1 / 5');
    expect(html).toContain('Question 1 — quel est le bon réflexe ?');
    expect(html).toContain('Questions tirées parmi 10');
    // Le corrigé n'existe pas dans les données avant la tentative.
    expect(html).not.toContain('Réponse attendue');
    expect(html).not.toContain('Bonne réponse');
    expect(html).not.toContain('Explication');
    expect(html).not.toContain('quiz-feedback');
    expect(html).not.toContain('Question 10 — quel est le bon réflexe ?');
  });

  it('montre le score et les corrections APRÈS la soumission', () => {
    const result: TrainingV2QuizAttempt = {
      id: 77,
      quizId: 501,
      score: 80,
      passed: true,
      passingScore: 80,
      createdAt: '2026-10-24T04:00:00.000Z',
      drawnCount: 5,
      attemptsUsed: 1,
      attemptsRemaining: 2,
      results: [
        {
          questionKey: 'Q-M1-001',
          prompt: 'Question 1 — quel est le bon réflexe ?',
          options: ['Réponse A', 'Réponse B', 'Réponse C', 'Réponse D'],
          selectedIndex: 1,
          correctIndex: 1,
          correct: true,
          explanation: 'Le bon réflexe est de préparer sa cible avant d’appeler.',
        },
      ],
    };
    const html = render(
      React.createElement(AcademyV2QuizPanel, {
        quiz: makeQuiz(),
        result,
        drawn: makeDrawn(),
        starting: false,
        startError: null,
        onStart: noop,
        attemptsRemaining: 2,
        bestScore: 80,
        onSubmit: noop,
        onRetry: noop,
        submitting: false,
        error: null,
      }),
    );

    expect(html).toContain('80 %');
    expect(html).toContain('Quiz réussi');
    expect(html).toContain('Le bon réflexe est de préparer sa cible avant d’appeler.');
    expect(html).toContain('Recommencer le quiz');
  });
});

describe('Académie V2 — productions humaines', () => {
  const openItem: TrainingV2OpenAnswer = {
    id: 601,
    key: 'OPEN-M1-01',
    prompt: 'Comment préparez-vous votre appel ?',
    maxScore: 10,
    orderIndex: 1,
  };
  const pending: TrainingV2PendingAttempt = {
    id: 9001,
    assessmentType: 'open',
    assessmentId: 601,
    status: 'pending_review',
    score: null,
    passingScore: null,
    submittedAt: '2026-10-24T04:00:00.000Z',
    maxScore: 10,
  };

  it('affiche « en attente de correction » et jamais un score avant relecture', () => {
    const html = render(
      React.createElement(AcademyV2OpenAnswersPanel, {
        items: [openItem],
        attempts: [],
        pending: { 601: pending },
        submittingId: null,
        error: null,
        onSubmit: noop,
      }),
    );

    expect(html).toContain('En attente de correction');
    expect(html).toContain('Aucun score n’est affiché avant la relecture');
    expect(html).not.toContain('/ 10');
    expect(html).not.toContain('Corrigé');
  });
});

describe('Académie V2 — examen final', () => {
  it('affiche la composition, le seuil et le résultat provisoire', () => {
    const exam = makeExam();
    const landing = render(
      React.createElement(AcademyV2ExamPanel, {
        exam,
        plan: null,
        started: false,
        result: null,
        submitting: false,
        error: null,
        onBack: noop,
        onStart: noop,
        onCancel: noop,
        onSubmit: noop,
        onRetry: noop,
        onRetryExam: noop,
      }),
    );

    expect(landing).toContain('Examen final A');
    expect(landing).toContain('14 QCM');
    expect(landing).toContain('2 réponses ouvertes');
    expect(landing).toContain('2 cas décisionnels');
    expect(landing).toContain('2 simulations');
    expect(landing).toContain('Seuil de réussite : 80 %');
    expect(landing).toContain('Conformité critique');
    expect(landing).toContain('Résultat provisoire');

    const provisional: TrainingV2ExamAttempt = {
      id: 1,
      variantId: 901,
      variant: 'A',
      score: 62,
      passingScore: 80,
      passed: false,
      pendingReview: true,
      createdAt: '2026-10-24T04:00:00.000Z',
      sections: {
        mcq: { total: 14, correct: 9 },
        decisions: { total: 2, correct: 1 },
        openAnswers: { total: 2, pending: 2, attemptIds: [11, 12] },
        simulations: { total: 2, pending: 2, attemptIds: [13, 14] },
      },
      results: [
        {
          questionKey: 'Q-M00-001',
          selectedIndex: 1,
          correctIndex: 1,
          correct: true,
          pendingReview: false,
        },
      ],
    };
    const resultHtml = render(React.createElement(AcademyV2ExamResult, { result: provisional }));
    expect(resultHtml).toContain('Résultat provisoire');
    expect(resultHtml).toContain('attendent une notation humaine');
    expect(resultHtml).toContain('62 %');
  });

  it('le runner montre la progression dans l’examen', () => {
    const exam = makeExam();
    const html = render(
      React.createElement(AcademyV2ExamPanel, {
        exam,
        plan: {
          questions: [
            {
              key: 'Q-M00-001',
              prompt: 'Quelle est la première étape ?',
              options: ['A', 'B', 'C'],
            },
          ],
          openAnswers: [{ key: 'OPEN-M00-01', prompt: 'Expliquez.', maxScore: 10 }],
          decisions: [
            { key: 'CASE-14', context: 'Un prospect dit stop.', options: ['Raccrocher', 'Insister'] },
          ],
          simulations: [
            { key: 'SIM-03', title: 'Appel difficile', scenario: 'Le prospect est pressé.', maxScore: 20 },
          ],
        },
        started: true,
        result: null,
        submitting: false,
        error: null,
        onBack: noop,
        onStart: noop,
        onCancel: noop,
        onSubmit: noop,
        onRetry: noop,
        onRetryExam: noop,
      }),
    );

    expect(html).toContain('Progression dans l’examen');
    expect(html).toContain('QCM');
    expect(html).toContain('Quelle est la première étape ?');
    expect(html).toContain('1 / 4');
  });
});

describe('Académie V2 — composition d’examen servie par l’API', () => {
  const composition: TrainingV2ExamComposition = {
    counts: { mcq: 2, open: 1, decision: 1, simulation: 1 },
    estimatedMinutes: 40,
    parts: [
      { name: 'written', timeMinutes: 20 },
      { name: 'simulation', timeMinutes: 16 },
    ],
    criticalComplianceMustPass: true,
    questions: [
      {
        id: 1,
        key: 'Q-M00-001',
        prompt: 'Quelle est la première étape ?',
        options: ['A', 'B', 'C'],
        orderIndex: 1,
      },
      {
        id: 2,
        key: 'Q-M00-003',
        prompt: 'Que faire ensuite ?',
        options: ['A', 'B'],
        orderIndex: 2,
      },
    ],
    openAnswers: [
      { id: 3, key: 'OPEN-M00-01', prompt: 'Expliquez.', maxScore: 10, orderIndex: 1 },
    ],
    decisions: [
      {
        id: 4,
        key: 'CASE-14',
        context: 'Un prospect dit stop.',
        options: ['Raccrocher', 'Insister'],
        orderIndex: 1,
      },
    ],
    simulations: [
      {
        id: 5,
        key: 'SIM-03',
        title: 'Appel difficile',
        scenario: 'Le prospect est pressé.',
        maxScore: 20,
        orderIndex: 1,
      },
    ],
  };

  it('traduit la composition serveur sans recomposer ni filtrer', () => {
    const plan = examPlanFromComposition(composition);

    expect(plan.questions.map((item) => item.key)).toEqual(['Q-M00-001', 'Q-M00-003']);
    expect(plan.questions[0].prompt).toBe('Quelle est la première étape ?');
    expect(plan.openAnswers).toEqual([
      { key: 'OPEN-M00-01', prompt: 'Expliquez.', maxScore: 10 },
    ]);
    expect(plan.decisions).toEqual([
      { key: 'CASE-14', context: 'Un prospect dit stop.', options: ['Raccrocher', 'Insister'] },
    ]);
    expect(plan.simulations).toEqual([
      {
        key: 'SIM-03',
        title: 'Appel difficile',
        scenario: 'Le prospect est pressé.',
        maxScore: 20,
      },
    ]);
  });

  it('conserve l’ordre exact fourni par le serveur, sans table de clés codée en dur', () => {
    const reversed = examPlanFromComposition({
      ...composition,
      questions: [...composition.questions].reverse(),
    });
    expect(reversed.questions.map((item) => item.key)).toEqual(['Q-M00-003', 'Q-M00-001']);
  });
});

describe('Académie V2 — conteneur', () => {
  it('monte la page V2 avec sa navigation et son état de chargement', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/training'] },
        React.createElement(ToastProvider, null, React.createElement(AcademyPage)),
      ),
    );

    expect(html).toContain('Navigation de l’académie');
    expect(html).toContain('Programme actuel');
    expect(html).toContain('data-testid="academy-loading"');
    expect(html).toContain('N1 · en cours');
  });
});

describe('Académie V2 — erreurs', () => {
  it('le bandeau d’erreur est persistant et propose de réessayer', () => {
    const html = render(
      React.createElement(AcademyV2ErrorBanner, {
        message: 'Réseau indisponible.',
        onRetry: noop,
        scope: 'catalog',
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Réseau indisponible.');
    expect(html).toContain('Réessayer');
    expect(html).toContain('data-testid="academy-error-catalog"');
  });
});
