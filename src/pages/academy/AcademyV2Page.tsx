import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/ui/toast';
import {
  api,
  type TrainingV2Catalog,
  type TrainingV2DecisionAttempt,
  type TrainingV2DecisionCase,
  type TrainingV2Exam,
  type TrainingV2ExamAttempt,
  type TrainingV2ExamAttemptInput,
  type TrainingV2ExamStart,
  type TrainingV2Lesson,
  type TrainingV2Me,
  type TrainingV2ModuleDetail,
  type TrainingV2OpenAnswer,
  type TrainingV2PendingAttempt,
  type TrainingV2QuizAttempt,
  type TrainingV2QuizStart,
  type TrainingV2Simulation,
} from '../../lib/api';
import {
  AcademyV2CatalogView,
  AcademyV2LessonReader,
  AcademyV2ModuleView,
  AcademyV2Nav,
  type AcademyV2ModuleTab,
  type AcademyV2View,
} from './AcademyV2Components';
import { AcademyV2ExamPanel, examPlanFromComposition, type ExamPlan } from './AcademyV2Exam';
import { AcademyV2EmptyState, AcademyV2ErrorBanner, v2ErrorMessage } from './AcademyV2Shared';
import { LegacyAcademyPage } from './LegacyAcademyPage';

/**
 * ACADÉMIE V2 — LE CONTENEUR.
 *
 * Il charge le catalogue publié pour la locale de l'agent, son état de
 * certification, les examens et le module ouvert. Toute la mise en page vit
 * dans les composants purs (`AcademyV2Components`, `AcademyV2Exam`).
 *
 * DEUX PARCOURS COEXISTENT. Tant que le programme V2 n'est pas publié, le
 * programme historique `crm-n1` reste accessible via « Programme actuel » ;
 * l'écran vide du V2 le dit explicitement et n'efface jamais cet accès.
 *
 * LE GATE EST LA VÉRITÉ DU PHONING. `api.training.catalog()` (historique) est
 * lu uniquement pour son `status.canCall` : c'est ce que le middleware de
 * phoning vérifie réellement. Si ce contrôle échoue, on ne prétend ni
 * « certifié » ni « ouvert ».
 */

function firstParam(value: string | null): string | null {
  return value && value.trim().length > 0 ? value : null;
}

function sortLessons(lessons: TrainingV2Lesson[]): TrainingV2Lesson[] {
  return [...lessons].sort((a, b) => a.orderIndex - b.orderIndex || a.id - b.id);
}

export function AcademyV2Page() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { toast } = useToast();

  const viewParam = firstParam(searchParams.get('view'));
  const moduleKey = firstParam(searchParams.get('module'));
  const lessonParam = firstParam(searchParams.get('lesson'));
  const variantParam = firstParam(searchParams.get('variant'));

  const view: AcademyV2View =
    viewParam === 'legacy'
      ? 'legacy'
      : viewParam === 'exam'
        ? 'exam'
        : viewParam === 'lesson' && moduleKey
          ? 'lesson'
          : viewParam === 'module' && moduleKey
            ? 'module'
            : 'catalog';

  /* ---------------- État des chargements ---------------- */

  const [catalog, setCatalog] = useState<TrainingV2Catalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [me, setMe] = useState<TrainingV2Me | null>(null);
  const [meError, setMeError] = useState<string | null>(null);

  const [gateCanCall, setGateCanCall] = useState<boolean | null>(null);

  const [exams, setExams] = useState<TrainingV2Exam[]>([]);
  const [examsLoading, setExamsLoading] = useState(false);
  const [examsError, setExamsError] = useState<string | null>(null);

  const [detail, setDetail] = useState<TrainingV2ModuleDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [moduleReloadToken, setModuleReloadToken] = useState(0);

  const [activeTab, setActiveTab] = useState<AcademyV2ModuleTab>('lessons');

  const [seenBusy, setSeenBusy] = useState(false);
  const [seenError, setSeenError] = useState<string | null>(null);
  const seenLessons = useRef<Set<number>>(new Set());
  const [completeBusy, setCompleteBusy] = useState(false);

  const [quizResult, setQuizResult] = useState<TrainingV2QuizAttempt | null>(null);
  const [quizError, setQuizError] = useState<string | null>(null);
  const [quizSubmitting, setQuizSubmitting] = useState(false);
  const [quizDrawn, setQuizDrawn] = useState<TrainingV2QuizStart | null>(null);
  const [quizStarting, setQuizStarting] = useState(false);
  const [quizStartError, setQuizStartError] = useState<string | null>(null);

  const [openPending, setOpenPending] = useState<Record<number, TrainingV2PendingAttempt>>({});
  const [openError, setOpenError] = useState<string | null>(null);
  const [openSubmittingId, setOpenSubmittingId] = useState<number | null>(null);

  const [decisionResults, setDecisionResults] = useState<Record<number, TrainingV2DecisionAttempt>>({});
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionSubmittingId, setDecisionSubmittingId] = useState<number | null>(null);

  const [simulationPending, setSimulationPending] = useState<Record<number, TrainingV2PendingAttempt>>({});
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [simulationSubmittingId, setSimulationSubmittingId] = useState<number | null>(null);

  const [examStarted, setExamStarted] = useState(false);
  const [examPlan, setExamPlan] = useState<ExamPlan | null>(null);
  const [examStart, setExamStart] = useState<TrainingV2ExamStart | null>(null);
  const [examPlanLoading, setExamPlanLoading] = useState(false);
  const [examPlanError, setExamPlanError] = useState<string | null>(null);
  const [examResult, setExamResult] = useState<TrainingV2ExamAttempt | null>(null);
  const [examSubmitting, setExamSubmitting] = useState(false);
  const [examError, setExamError] = useState<string | null>(null);

  /* ---------------- Chargements ---------------- */

  const loadCatalog = useCallback(async (options: { silent?: boolean } = {}) => {
    if (!options.silent) setCatalogLoading(true);
    try {
      const data = await api.trainingV2.catalog();
      setCatalog(data);
      setCatalogError(null);
      return data;
    } catch (error) {
      setCatalogError(v2ErrorMessage(error));
      return null;
    } finally {
      if (!options.silent) setCatalogLoading(false);
    }
  }, []);

  const loadMe = useCallback(async (options: { silent?: boolean } = {}) => {
    try {
      const data = await api.trainingV2.me();
      setMe(data);
      setMeError(null);
      return data;
    } catch (error) {
      setMeError(v2ErrorMessage(error));
      return null;
    } finally {
      void options;
    }
  }, []);

  /**
   * Le gate du phoning est porté par l'API historique. On ne lit QUE son
   * `canCall` : c'est la même valeur que le middleware vérifie à l'appel.
   */
  const loadGate = useCallback(async () => {
    try {
      const legacy = await api.training.catalog();
      setGateCanCall(legacy.status.canCall);
    } catch {
      // Le parcours V2 reste utilisable : on signale seulement que l'état du
      // phoning n'a pas pu être vérifié (jamais « certifié » par défaut).
      setGateCanCall(null);
    }
  }, []);

  const loadExams = useCallback(async (programModules: TrainingV2Catalog['modules'] | undefined) => {
    const first = programModules?.[0];
    if (!first) {
      setExams([]);
      setExamsError(null);
      return;
    }
    setExamsLoading(true);
    try {
      const data = await api.trainingV2.module(first.key);
      setExams(data.exams);
      setExamsError(null);
    } catch (error) {
      setExamsError(v2ErrorMessage(error));
    } finally {
      setExamsLoading(false);
    }
  }, []);

  const refreshCore = useCallback(async () => {
    const [nextCatalog] = await Promise.all([loadCatalog(), loadMe(), loadGate()]);
    if (nextCatalog) await loadExams(nextCatalog.modules);
  }, [loadCatalog, loadExams, loadGate, loadMe]);

  useEffect(() => {
    void refreshCore();
    // Une seule fois au montage : les rafraîchissements suivants sont explicites.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadModule = useCallback(
    async (key: string, options: { silent?: boolean } = {}) => {
      if (!options.silent) setDetailLoading(true);
      try {
        const data = await api.trainingV2.module(key);
        setDetail(data);
        setDetailError(null);
        return data;
      } catch (error) {
        setDetailError(v2ErrorMessage(error));
        return null;
      } finally {
        if (!options.silent) setDetailLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!moduleKey) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setDetail(null);
    setDetailLoading(true);
    setDetailError(null);
    void api.trainingV2
      .module(moduleKey)
      .then((data) => {
        if (cancelled) return;
        setDetail(data);
      })
      .catch((error) => {
        if (cancelled) return;
        setDetailError(v2ErrorMessage(error));
      })
      .finally(() => {
        if (cancelled) return;
        setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [moduleKey, moduleReloadToken]);

  // Changer de module remet à zéro les tentatives locales (elles ne valent que
  // pour le module affiché).
  useEffect(() => {
    setQuizResult(null);
    setQuizError(null);
    setQuizDrawn(null);
    setQuizStartError(null);
    setOpenPending({});
    setOpenError(null);
    setDecisionResults({});
    setDecisionError(null);
    setSimulationPending({});
    setSimulationError(null);
    setActiveTab('lessons');
    setSeenError(null);
  }, [moduleKey]);

  useEffect(() => {
    setExamStarted(false);
    setExamPlan(null);
    setExamStart(null);
    setExamPlanError(null);
    setExamResult(null);
    setExamError(null);
  }, [variantParam]);

  useEffect(() => {
    if (view === 'exam') return;
    setExamStarted(false);
    setExamPlan(null);
    setExamStart(null);
    setExamPlanError(null);
    setExamResult(null);
    setExamError(null);
  }, [view]);

  /* ---------------- Navigation ---------------- */

  const navigate = useCallback(
    (next: { view?: string | null; module?: string | null; lesson?: string | null; variant?: string | null }) => {
      setSearchParams((previous) => {
        const params = new URLSearchParams(previous);
        params.delete('view');
        params.delete('module');
        params.delete('lesson');
        params.delete('variant');
        if (next.view) params.set('view', next.view);
        if (next.module) params.set('module', next.module);
        if (next.lesson) params.set('lesson', next.lesson);
        if (next.variant) params.set('variant', next.variant);
        return params;
      });
    },
    [setSearchParams],
  );

  const openCatalog = useCallback(() => {
    setActiveTab('lessons');
    navigate({});
  }, [navigate]);

  const openModule = useCallback(
    (key: string) => {
      setActiveTab('lessons');
      navigate({ view: 'module', module: key });
    },
    [navigate],
  );

  const openLesson = useCallback(
    (lessonId: number) => {
      if (!moduleKey) return;
      navigate({ view: 'lesson', module: moduleKey, lesson: String(lessonId) });
    },
    [moduleKey, navigate],
  );

  const openExam = useCallback(
    (exam: TrainingV2Exam) => {
      navigate({ view: 'exam', variant: String(exam.id) });
    },
    [navigate],
  );

  const openLegacy = useCallback(() => {
    navigate({ view: 'legacy' });
  }, [navigate]);

  /* ---------------- Leçon ---------------- */

  const orderedLessons = useMemo(
    () => (detail ? sortLessons(detail.lessons) : []),
    [detail],
  );
  const lessonId = lessonParam ? Number(lessonParam) : null;
  const lesson = lessonId !== null ? orderedLessons.find((item) => item.id === lessonId) ?? null : null;
  const lessonIndex = lesson ? orderedLessons.findIndex((item) => item.id === lesson.id) : -1;

  const markSeen = useCallback(
    async (target: TrainingV2Lesson, force = false) => {
      if (!force && (seenLessons.current.has(target.id) || target.status === 'completed')) return;
      seenLessons.current.add(target.id);
      setSeenBusy(true);
      setSeenError(null);
      try {
        await api.trainingV2.markLesson(target.id, 'seen');
        setDetail((previous) =>
          previous
            ? {
                ...previous,
                lessons: previous.lessons.map((item) =>
                  item.id === target.id && item.status === 'not_started'
                    ? { ...item, status: 'in_progress' }
                    : item,
                ),
              }
            : previous,
        );
      } catch (error) {
        seenLessons.current.delete(target.id);
        setSeenError(v2ErrorMessage(error));
      } finally {
        setSeenBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (view !== 'lesson' || !lesson) return;
    if (lesson.status === 'completed') return;
    void markSeen(lesson);
    // `markSeen` est stable et `lesson.id` suffit : la lecture ne doit pas
    // repartir à chaque recalcul d'objet du serveur.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, lesson?.id]);

  const completeLesson = useCallback(async () => {
    if (!lesson) return;
    setCompleteBusy(true);
    setSeenError(null);
    try {
      await api.trainingV2.markLesson(lesson.id, 'completed');
      setDetail((previous) =>
        previous
          ? {
              ...previous,
              lessons: previous.lessons.map((item) =>
                item.id === lesson.id ? { ...item, status: 'completed' } : item,
              ),
            }
          : previous,
      );
      toast('Leçon marquée comme terminée.', 'success');
      if (moduleKey) void loadModule(moduleKey, { silent: true });
      void loadCatalog({ silent: true });
      void loadMe();
    } catch (error) {
      setSeenError(v2ErrorMessage(error));
    } finally {
      setCompleteBusy(false);
    }
  }, [lesson, loadCatalog, loadMe, loadModule, moduleKey, toast]);

  /* ---------------- Quiz ---------------- */

  const startQuiz = useCallback(async () => {
    if (!detail?.quiz) return;
    setQuizStarting(true);
    setQuizStartError(null);
    try {
      const drawn = await api.trainingV2.startQuiz(detail.quiz.id);
      setQuizDrawn(drawn);
    } catch (error) {
      setQuizStartError(v2ErrorMessage(error));
    } finally {
      setQuizStarting(false);
    }
  }, [detail?.quiz]);

  const submitQuiz = useCallback(
    async (answers: Array<{ questionKey: string; selectedIndex: number }>) => {
      if (!detail?.quiz || !quizDrawn) return;
      setQuizSubmitting(true);
      setQuizError(null);
      try {
        const result = await api.trainingV2.submitQuizAttempt(quizDrawn.attemptId, answers);
        setQuizResult(result);
        toast(
          result.passed ? 'Quiz réussi.' : 'Quiz enregistré — vous pouvez le repasser.',
          result.passed ? 'success' : 'info',
        );
        if (moduleKey) void loadModule(moduleKey, { silent: true });
        void loadCatalog({ silent: true });
        void loadMe();
      } catch (error) {
        setQuizError(v2ErrorMessage(error));
      } finally {
        setQuizSubmitting(false);
      }
    },
    [detail?.quiz, loadCatalog, loadMe, loadModule, moduleKey, quizDrawn, toast],
  );

  const retryQuiz = useCallback(() => {
    setQuizResult(null);
    setQuizDrawn(null);
    setQuizError(null);
    setQuizStartError(null);
  }, []);

  /* ---------------- Productions humaines ---------------- */

  const submitOpen = useCallback(
    async (item: TrainingV2OpenAnswer, text: string) => {
      setOpenSubmittingId(item.id);
      setOpenError(null);
      try {
        const pending = await api.trainingV2.attemptOpenAnswer(item.id, text);
        setOpenPending((previous) => ({ ...previous, [item.id]: pending }));
        toast('Réponse envoyée — en attente de correction.', 'success');
        void loadMe();
      } catch (error) {
        setOpenError(v2ErrorMessage(error));
      } finally {
        setOpenSubmittingId(null);
      }
    },
    [loadMe, toast],
  );

  const submitDecision = useCallback(
    async (item: TrainingV2DecisionCase, selectedIndex: number, justification: string) => {
      setDecisionSubmittingId(item.id);
      setDecisionError(null);
      try {
        const result = await api.trainingV2.attemptDecision(item.id, selectedIndex, justification);
        setDecisionResults((previous) => ({ ...previous, [item.id]: result }));
        toast(result.correct ? 'Bonne décision.' : 'Décision enregistrée.', result.correct ? 'success' : 'info');
        void loadMe();
      } catch (error) {
        setDecisionError(v2ErrorMessage(error));
      } finally {
        setDecisionSubmittingId(null);
      }
    },
    [loadMe, toast],
  );

  const resetDecision = useCallback((caseId: number) => {
    setDecisionResults((previous) => {
      const next = { ...previous };
      delete next[caseId];
      return next;
    });
  }, []);

  const submitSimulation = useCallback(
    async (item: TrainingV2Simulation, trace: string) => {
      setSimulationSubmittingId(item.id);
      setSimulationError(null);
      try {
        const pending = await api.trainingV2.attemptSimulation(item.id, trace);
        setSimulationPending((previous) => ({ ...previous, [item.id]: pending }));
        toast('Trace envoyée — en attente d’évaluation.', 'success');
        void loadMe();
      } catch (error) {
        setSimulationError(v2ErrorMessage(error));
      } finally {
        setSimulationSubmittingId(null);
      }
    },
    [loadMe, toast],
  );

  /* ---------------- Examen ---------------- */

  const exam = useMemo(() => {
    if (variantParam === null) return null;
    return exams.find((item) => String(item.id) === variantParam) ?? null;
  }, [exams, variantParam]);

  /**
   * Le départ de l'épreuve demande sa composition au serveur. Plus aucun
   * adaptateur ne recompose les questions côté client : les clés et énoncés
   * viennent de `POST /exams/:variantId/start`, sans corrigé.
   */
  const startExam = useCallback(async (options: { force?: boolean } = {}) => {
    if (!exam) return;
    setExamStarted(true);
    if (!options.force && examPlan && examStart) return;
    setExamPlanLoading(true);
    setExamPlanError(null);
    try {
      const started = await api.trainingV2.startExam(exam.id);
      setExamStart(started);
      setExamPlan(examPlanFromComposition(started.composition));
    } catch (error) {
      setExamPlan(null);
      setExamPlanError(v2ErrorMessage(error));
    } finally {
      setExamPlanLoading(false);
    }
  }, [exam, examPlan, examStart]);

  const submitExam = useCallback(
    async (input: TrainingV2ExamAttemptInput) => {
      if (!exam || !examStart) return;
      setExamSubmitting(true);
      setExamError(null);
      try {
        const result = await api.trainingV2.submitExamAttempt(examStart.attemptId, input);
        setExamResult(result);
        toast(
          result.pendingReview
            ? 'Examen envoyé — résultat provisoire en attente de notation humaine.'
            : result.passed
              ? 'Examen réussi.'
              : 'Examen enregistré.',
          result.pendingReview ? 'info' : result.passed ? 'success' : 'info',
        );
        void loadMe();
        void loadCatalog({ silent: true });
        void loadExams(catalog?.modules);
      } catch (error) {
        setExamError(v2ErrorMessage(error));
      } finally {
        setExamSubmitting(false);
      }
    },
    [catalog?.modules, exam, examStart, loadCatalog, loadExams, loadMe, toast],
  );

  /* ---------------- Rendu ---------------- */

  const nav = (
    <AcademyV2Nav
      view={view}
      me={me}
      gateCanCall={gateCanCall}
      onNavigate={openCatalog}
      onOpenLegacy={openLegacy}
    />
  );

  if (view === 'legacy') {
    return (
      <div className="space-y-4">
        {nav}
        <LegacyAcademyPage />
      </div>
    );
  }

  if (view === 'lesson') {
    if (detailLoading || (!detail && !detailError)) {
      return (
        <div className="space-y-4">
          {nav}
          <div className="space-y-2" aria-busy="true">
            <div className="h-8 w-2/3 animate-pulse rounded bg-muted" />
            <div className="h-4 w-1/3 animate-pulse rounded bg-muted" />
            <div className="h-64 animate-pulse rounded-lg border border-border/40 bg-muted/60" />
          </div>
        </div>
      );
    }

    if (!detail || !lesson) {
      return (
        <div className="space-y-4">
          {nav}
          {detailError ? (
            <AcademyV2ErrorBanner
              message={detailError}
              onRetry={() => setModuleReloadToken((token) => token + 1)}
              scope="lesson"
            />
          ) : (
            <AcademyV2EmptyState
              title="Leçon introuvable"
              description="Cette leçon n’existe plus ou n’est pas publiée pour votre langue."
              onRetry={() => setModuleReloadToken((token) => token + 1)}
              onOpenLegacy={openLegacy}
              testId="academy-v2-lesson-missing"
            />
          )}
          <button
            type="button"
            onClick={() => navigate({ view: 'module', module: moduleKey })}
            className="min-h-[44px] text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            Retour au module
          </button>
        </div>
      );
    }

    return (
      <div className="space-y-4">
        {nav}
        <AcademyV2LessonReader
          lesson={lesson}
          moduleTitle={detail.module.title}
          position={lessonIndex + 1}
          total={orderedLessons.length}
          previous={lessonIndex > 0 ? orderedLessons[lessonIndex - 1] : null}
          next={lessonIndex >= 0 && lessonIndex < orderedLessons.length - 1 ? orderedLessons[lessonIndex + 1] : null}
          onBack={() => navigate({ view: 'module', module: moduleKey })}
          onOpenLesson={openLesson}
          onMarkCompleted={completeLesson}
          seenSubmitting={seenBusy}
          completeSubmitting={completeBusy}
          error={seenError}
          onRetry={() => void markSeen(lesson, true)}
        />
      </div>
    );
  }

  if (view === 'exam') {
    if (examsLoading && !exam) {
      return (
        <div className="space-y-4">
          {nav}
          <div className="h-40 animate-pulse rounded-lg border border-border/40 bg-muted/60" />
        </div>
      );
    }

    if (!exam) {
      return (
        <div className="space-y-4">
          {nav}
          {examsError ? (
            <AcademyV2ErrorBanner
              message={examsError}
              onRetry={() => void loadExams(catalog?.modules)}
              scope="exam"
            />
          ) : (
            <AcademyV2EmptyState
              title="Examen introuvable"
              description="Cet examen n’est plus publié pour votre programme. Retournez au parcours pour voir les épreuves disponibles."
              onRetry={() => void loadExams(catalog?.modules)}
              testId="academy-v2-exam-missing"
            />
          )}
          <button
            type="button"
            onClick={openCatalog}
            className="min-h-[44px] text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            Retour au parcours
          </button>
        </div>
      );
    }

    return (
      <div className="space-y-4">
        {nav}
        {meError && <AcademyV2ErrorBanner message={meError} onRetry={() => void loadMe()} scope="me" />}
        <AcademyV2ExamPanel
          exam={exam}
          plan={examPlan}
          started={examStarted}
          planLoading={examPlanLoading}
          planError={examPlanError}
          result={examResult}
          submitting={examSubmitting}
          error={examError}
          onBack={openCatalog}
          onStart={() => void startExam()}
          onCancel={() => {
            setExamStarted(false);
            setExamPlan(null);
            setExamStart(null);
          }}
          onSubmit={submitExam}
          onRetry={() => void loadExams(catalog?.modules)}
          onRetryExam={() => {
            setExamStarted(false);
            setExamPlan(null);
            setExamStart(null);
            setExamPlanError(null);
            void loadExams(catalog?.modules);
          }}
          onRetryPlan={() => void startExam({ force: true })}
        />
      </div>
    );
  }

  if (view === 'module') {
    return (
      <div className="space-y-4">
        {nav}
        {meError && <AcademyV2ErrorBanner message={meError} onRetry={() => void loadMe()} scope="me" />}
        <AcademyV2ModuleView
          detail={detail}
          me={me}
          loading={detailLoading}
          error={detailError}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          onBack={openCatalog}
          onRetry={() => setModuleReloadToken((token) => token + 1)}
          onOpenLesson={openLesson}
          onOpenExam={openExam}
          quizResult={quizResult}
          quizError={quizError}
          quizSubmitting={quizSubmitting}
          quizDrawn={quizDrawn}
          quizStarting={quizStarting}
          quizStartError={quizStartError}
          onQuizStart={() => void startQuiz()}
          onQuizSubmit={submitQuiz}
          onQuizRetry={retryQuiz}
          openPending={openPending}
          openError={openError}
          openSubmittingId={openSubmittingId}
          onOpenSubmit={submitOpen}
          decisionResults={decisionResults}
          decisionError={decisionError}
          decisionSubmittingId={decisionSubmittingId}
          onDecisionSubmit={submitDecision}
          onDecisionReset={resetDecision}
          simulationPending={simulationPending}
          simulationError={simulationError}
          simulationSubmittingId={simulationSubmittingId}
          onSimulationSubmit={submitSimulation}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {nav}
      {meError && <AcademyV2ErrorBanner message={meError} onRetry={() => void loadMe()} scope="me" />}
      <AcademyV2CatalogView
        catalog={catalog}
        me={me}
        gateCanCall={gateCanCall}
        exams={exams}
        loading={catalogLoading}
        error={catalogError}
        examError={examsError}
        onRetry={() => void refreshCore()}
        onRetryGate={() => void loadGate()}
        onRetryExams={() => void loadExams(catalog?.modules)}
        onOpenModule={openModule}
        onOpenExam={openExam}
        onOpenLegacy={openLegacy}
      />
    </div>
  );
}
