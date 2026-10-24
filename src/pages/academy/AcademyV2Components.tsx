import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock,
  GraduationCap,
  Headphones,
  ListChecks,
  Loader2,
  Lock,
  MessageSquare,
  PhoneCall,
  PlayCircle,
  RotateCcw,
  Send,
  ShieldAlert,
  Target,
  UserCheck,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Link } from 'react-router-dom';
import { AGENT_COACHING_PATH, AGENT_PHONING_PATH } from '../../lib/permissions';
import type {
  TrainingV2Catalog,
  TrainingV2CatalogModule,
  TrainingV2DecisionAttempt,
  TrainingV2DecisionCase,
  TrainingV2Exam,
  TrainingV2Lesson,
  TrainingV2Me,
  TrainingV2ModuleDetail,
  TrainingV2OpenAnswer,
  TrainingV2PendingAttempt,
  TrainingV2QuizAttempt,
  TrainingV2QuizStart,
  TrainingV2Simulation,
} from '../../lib/api';
import { cn } from '../../lib/utils';
import { MarkdownContent } from './AcademyV2Markdown';
import {
  AcademyV2EmptyState,
  AcademyV2ErrorBanner,
  AcademyV2Loading,
  AcademyV2N1Badge,
  AcademyV2ProgressBar,
  AcademyV2StatusBadge,
  LESSON_KIND_LABELS,
} from './AcademyV2Shared';

/**
 * ACADÉMIE V2 — COMPOSANTS D'AFFICHAGE.
 *
 * Tous les composants de ce fichier sont PURS : ils reçoivent leurs données et
 * rendent du HTML, sans effet de bord ni requête. Le conteneur
 * (`AcademyV2Page`) est le seul à parler à l'API. C'est ce qui permet de figer
 * les écrans dans des tests de rendu sans navigateur.
 */

type QuizDetail = NonNullable<TrainingV2ModuleDetail['quiz']>;
type AttemptView = TrainingV2Me['attempts'][number];

/* ------------------------------------------------------------------ *
 * CERTIFICATION
 * ------------------------------------------------------------------ */

const MISSING_TYPE_LABELS: Record<string, string> = {
  program: 'Programme',
  module: 'Modules à terminer',
  quiz: 'Quiz à valider',
  exam: 'Examen final',
  review: 'Relectures en attente',
};

/**
 * L'état de certification, aligné sur le GATE.
 *
 * `gateCanCall` est la vérité du poste d'appel (`/api/training` historique) ;
 * `me.certified` est la vérité du parcours V2. Les deux peuvent diverger
 * pendant la migration : quand le gate refuse, l'écran ne dit jamais
 * « certifié », même si le parcours V2 est complet.
 */
export function AcademyV2CertificationCard({
  me,
  gateCanCall,
  onRetryGate,
}: {
  me: TrainingV2Me | null;
  gateCanCall: boolean | null;
  onRetryGate?: () => void;
}) {
  if (!me) return null;

  const pending = me.pendingReviews;
  const v2Certified = me.certified;
  const gateClosed = gateCanCall === false;

  let title = 'Parcours N1 en cours';
  let description = 'Chaque module complété vous rapproche de l’ouverture du phoning.';
  let variant: 'success' | 'warning' | 'secondary' | 'destructive' = 'secondary';
  let Icon = GraduationCap;

  if (v2Certified && gateClosed) {
    title = 'Parcours v2 validé — accès au phoning fermé';
    description =
      'Votre parcours est complet, mais le contrôle d’accès au phoning ne l’a pas encore pris en compte. Rien à refaire : votre encadrant peut vérifier le déblocage.';
    variant = 'warning';
    Icon = Lock;
  } else if (v2Certified && gateCanCall === null) {
    title = 'Parcours v2 validé — état du phoning à vérifier';
    description =
      'Votre parcours est complet, mais le contrôle d’accès au phoning n’a pas pu être lu. Vérifiez avec votre encadrant avant d’appeler.';
    variant = 'warning';
    Icon = ShieldAlert;
  } else if (v2Certified && gateCanCall === true) {
    title = 'Certification N1 active';
    description = 'Le phoning est ouvert : votre parcours est validé.';
    variant = 'success';
    Icon = BadgeCheck;
  } else if (!v2Certified && gateCanCall === true) {
    title = 'Accès au phoning ouvert';
    description =
      'Votre certification N1 existante donne accès au phoning. Le parcours v2 reste disponible pour consolider vos acquis.';
    variant = 'success';
    Icon = BadgeCheck;
  } else if (pending > 0) {
    title = 'Parcours N1 — relectures en attente';
    description = `${pending} production${pending > 1 ? 's sont' : ' est'} en attente de correction. La certification sera recalculée après la relecture.`;
    variant = 'warning';
    Icon = Clock;
  }

  const groups = Object.entries(
    me.missing.reduce<Record<string, typeof me.missing>>((acc, item) => {
      (acc[item.type] ??= []).push(item);
      return acc;
    }, {}),
  );

  return (
    <Card data-testid="academy-v2-certification">
      <CardHeader className="pb-3">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
          {title}
        </CardTitle>
        <div>
          <AcademyV2N1Badge certified={v2Certified} gateCanCall={gateCanCall} />
        </div>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Modules terminés</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">
              {me.modules.filter((module) => module.status === 'completed').length} / {me.modules.length}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Relectures</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{pending}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Niveau</dt>
            <dd className="mt-0.5 font-semibold">{me.certification?.level ?? 'N1'}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Langue</dt>
            <dd className="mt-0.5 font-semibold uppercase">{me.locale}</dd>
          </div>
        </dl>

        {me.certification && (
          <p className="text-xs text-muted-foreground">
            {me.certification.source === 'legacy'
              ? 'Reprise d’activité'
              : me.certification.source === 'admin_override'
                ? 'Accordée par l’administration'
                : 'Parcours validé'}
            {me.certification.issuedAt
              ? ` · délivrée le ${new Date(me.certification.issuedAt).toLocaleDateString('fr-CH')}`
              : ''}
            {me.certification.contentVersion ? ` · contenu ${me.certification.contentVersion}` : ''}
          </p>
        )}

        {gateCanCall === null && (
          <p className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
            L’état du poste d’appel n’a pas pu être vérifié.
            {onRetryGate && (
              <Button variant="ghost" size="sm" onClick={onRetryGate} className="min-h-[44px]">
                Réessayer
              </Button>
            )}
          </p>
        )}

        {groups.length > 0 && (
          <div data-testid="academy-v2-missing">
            <p className="text-sm font-medium">
              Ce qu’il reste à faire
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                ({me.missing.length} étape{me.missing.length > 1 ? 's' : ''})
              </span>
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {groups.map(([type, items]) => (
                <div key={type} className="rounded-lg border border-border bg-card p-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {MISSING_TYPE_LABELS[type] ?? type}
                  </p>
                  <ul className="mt-1 space-y-1">
                    {items.map((item, index) => (
                      <li key={`${item.code}-${index}`} className="flex items-start gap-2 text-sm">
                        <ChevronRight
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span>
                          {item.label}
                          {item.count !== undefined && item.count > 1 ? ` (${item.count})` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * NAVIGATION DE L'ACADÉMIE
 * ------------------------------------------------------------------ */

export type AcademyV2View = 'catalog' | 'module' | 'lesson' | 'exam' | 'legacy';

/**
 * La navigation interne de l'académie porte le badge N1. Elle est distincte
 * de la sidebar : l'agent sait toujours où il se trouve et quel niveau il
 * prépare, sans ajouter un appel API global à chaque page du CRM.
 */
export function AcademyV2Nav({
  view,
  me,
  gateCanCall,
  onNavigate,
  onOpenLegacy,
}: {
  view: AcademyV2View;
  me: TrainingV2Me | null;
  gateCanCall: boolean | null;
  onNavigate: (view: 'catalog') => void;
  onOpenLegacy: () => void;
}) {
  const linkClass =
    'inline-flex min-h-[44px] items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

  return (
    <nav
      aria-label="Navigation de l’académie"
      className="flex flex-wrap items-center gap-x-1 gap-y-2 border-b border-border pb-3"
      data-testid="academy-v2-nav"
    >
      <button
        type="button"
        onClick={() => onNavigate('catalog')}
        aria-current={view !== 'legacy' ? 'page' : undefined}
        className={cn(linkClass, view !== 'legacy' ? 'text-primary' : 'text-muted-foreground')}
      >
        <GraduationCap className="h-3.5 w-3.5" aria-hidden="true" />
        Parcours
      </button>
      <button
        type="button"
        onClick={onOpenLegacy}
        aria-current={view === 'legacy' ? 'page' : undefined}
        className={cn(linkClass, view === 'legacy' ? 'text-primary' : 'text-muted-foreground')}
      >
        Programme actuel
      </button>
      <Link to={AGENT_COACHING_PATH} className={cn(linkClass, 'text-muted-foreground')}>
        <Headphones className="h-3.5 w-3.5" aria-hidden="true" />
        Revues d’appels
      </Link>
      <Link to={AGENT_PHONING_PATH} className={cn(linkClass, 'text-muted-foreground')}>
        <PhoneCall className="h-3.5 w-3.5" aria-hidden="true" />
        Poste d’appel
      </Link>
      <div className="ml-auto">
        <AcademyV2N1Badge certified={me?.certified ?? false} gateCanCall={gateCanCall} />
      </div>    </nav>
  );
}

/* ------------------------------------------------------------------ *
 * CATALOGUE
 * ------------------------------------------------------------------ */

/** La prochaine action utile d'un module, lue dans les données du serveur. */
export function moduleNextAction(module: TrainingV2CatalogModule): string {
  if (module.percent < 100) {
    return module.status === 'not_started' ? 'Commencer le module' : 'Reprendre le module';
  }
  if (module.quiz && !module.quiz.passed) return 'Passer le quiz';
  return 'Revoir le module';
}

/** Progression globale, pondérée par le nombre de leçons. */
export function globalCourseProgress(modules: TrainingV2CatalogModule[]): {
  completed: number;
  total: number;
  percent: number;
} {
  const completed = modules.reduce((sum, module) => sum + module.lessonsCompleted, 0);
  const total = modules.reduce((sum, module) => sum + module.lessonsTotal, 0);
  return { completed, total, percent: total > 0 ? Math.round((completed / total) * 100) : 0 };
}

function ModuleQuizLine({ module }: { module: TrainingV2CatalogModule }) {
  if (!module.quiz) return <span>Aucun quiz</span>;
  if (module.quiz.passed) {
    return (
      <span className="inline-flex items-center gap-1 text-success">
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        Quiz réussi{module.quiz.bestScore !== null ? ` (${module.quiz.bestScore} %)` : ''}
      </span>
    );
  }
  return (
    <span>
      Quiz à passer
      {module.quiz.bestScore !== null ? ` · meilleure tentative ${module.quiz.bestScore} %` : ''}
    </span>
  );
}

/** Carte d'un module : progression, évaluations et prochaine action. */
export function AcademyV2ModuleCard({
  module,
  onOpen,
}: {
  module: TrainingV2CatalogModule;
  onOpen: (moduleKey: string) => void;
}) {
  const action = moduleNextAction(module);
  const buttonLabel =
    module.percent >= 100 && module.quiz && !module.quiz.passed
      ? 'Passer le quiz'
      : module.percent > 0 && module.percent < 100
        ? 'Reprendre'
        : module.percent >= 100
          ? 'Revoir'
          : 'Commencer';
  const assessments = [
    module.openAnswersCount > 0 ? `${module.openAnswersCount} réponse${module.openAnswersCount > 1 ? 's' : ''} ouverte${module.openAnswersCount > 1 ? 's' : ''}` : null,
    module.decisionCasesCount > 0 ? `${module.decisionCasesCount} cas` : null,
    module.simulationsCount > 0 ? `${module.simulationsCount} simulation${module.simulationsCount > 1 ? 's' : ''}` : null,
  ].filter(Boolean);

  return (
    <li
      data-testid={`academy-v2-module-${module.key}`}
      className="flex h-full flex-col rounded-lg border border-border bg-card p-4 transition-colors hover:bg-muted/30"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Module {module.orderIndex}
            {!module.isRequired ? ' · optionnel' : ''}
          </p>
          <h3 className="mt-0.5 text-base font-semibold">{module.title}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{module.objective}</p>
        </div>
        <AcademyV2StatusBadge status={module.status} />
      </div>

      <div className="mt-3 space-y-1.5">
        <AcademyV2ProgressBar
          percent={module.percent}
          label={`Progression du module ${module.title} : ${module.percent} %`}
        />
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            {module.lessonsCompleted} / {module.lessonsTotal} leçons
          </span>
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3 w-3" aria-hidden="true" />
            {module.durationMinutes} min
          </span>
          <ModuleQuizLine module={module} />
        </p>
        {assessments.length > 0 && (
          <p className="text-xs text-muted-foreground">{assessments.join(' · ')}</p>
        )}
      </div>

      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-3">
        <span className="text-xs text-muted-foreground">
          Prochaine action : <span className="font-medium text-foreground">{action}</span>
        </span>
        <Button
          size="sm"
          className="min-h-[44px]"
          onClick={() => onOpen(module.key)}
          data-testid={`academy-v2-open-module-${module.key}`}
        >
          {buttonLabel}
          <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </li>
  );
}

/** Résumé compact d'un examen final, utilisé dans le catalogue et le module. */
export function AcademyV2ExamSummaryCard({
  exam,
  onOpen,
}: {
  exam: TrainingV2Exam;
  onOpen: (exam: TrainingV2Exam) => void;
}) {
  const counts = exam.composition.counts;
  return (
    <li className="rounded-lg border border-primary/30 bg-primary/5 p-4" data-testid={`academy-v2-exam-${exam.variant}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-primary">Examen final</p>
          <h3 className="mt-0.5 text-base font-semibold">{exam.title}</h3>
        </div>
        <div className="flex flex-wrap gap-1">
          <Badge variant="outline">Variante {exam.variant}</Badge>
          {exam.passed ? (
            <Badge variant="success">Réussi</Badge>
          ) : exam.attempts > 0 ? (
            <Badge variant="warning">Tentative enregistrée</Badge>
          ) : (
            <Badge variant="outline">Non passé</Badge>
          )}
        </div>
      </div>
      <p className="mt-2 text-sm text-muted-foreground">
        {counts.mcq} QCM · {counts.open} réponse{counts.open > 1 ? 's' : ''} ouverte{counts.open > 1 ? 's' : ''} ·{' '}
        {counts.decision} cas décisionnel{counts.decision > 1 ? 's' : ''} · {counts.simulation} simulation
        {counts.simulation > 1 ? 's' : ''} · seuil {exam.passingScore} %
      </p>
      {exam.bestScore !== null && (
        <p className="mt-1 text-xs text-muted-foreground">
          Meilleure tentative : {exam.bestScore} % · {exam.attempts} tentative{exam.attempts > 1 ? 's' : ''}
        </p>
      )}
      <Button
        variant="outline"
        size="sm"
        className="mt-3 min-h-[44px]"
        onClick={() => onOpen(exam)}
        data-testid={`academy-v2-open-exam-${exam.variant}`}
      >
        Ouvrir l’examen {exam.variant}
        <ArrowRight className="ml-1 h-4 w-4" aria-hidden="true" />
      </Button>
    </li>
  );
}

/**
 * Le catalogue : programme publié pour la locale de l'agent, progression,
 * certification et examens. Les états vides sont EXPLICITES.
 */
export function AcademyV2CatalogView({
  catalog,
  me,
  gateCanCall,
  exams,
  loading,
  error,
  examError,
  onRetry,
  onRetryGate,
  onRetryExams,
  onOpenModule,
  onOpenExam,
  onOpenLegacy,
}: {
  catalog: TrainingV2Catalog | null;
  me: TrainingV2Me | null;
  gateCanCall: boolean | null;
  exams: TrainingV2Exam[];
  loading: boolean;
  error: string | null;
  examError?: string | null;
  onRetry: () => void;
  onRetryGate?: () => void;
  onRetryExams?: () => void;
  onOpenModule: (moduleKey: string) => void;
  onOpenExam: (exam: TrainingV2Exam) => void;
  onOpenLegacy: () => void;
}) {
  if (loading && !catalog) return <AcademyV2Loading />;

  if (error && !catalog) {
    return (
      <Card data-testid="academy-v2-catalog-error">
        <CardHeader>
          <CardTitle className="text-base">Parcours indisponible</CardTitle>
          <CardDescription>{error}</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Vos données de formation sont conservées. Réessayez ; le programme actuel reste accessible.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={onRetry} className="min-h-[44px]">
              <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
              Réessayer
            </Button>
            <Button variant="outline" onClick={onOpenLegacy} className="min-h-[44px]">
              Ouvrir le programme actuel
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (!catalog) {
    return (
      <Card data-testid="academy-v2-catalog-unavailable">
        <CardHeader>
          <CardTitle className="text-base">Parcours indisponible</CardTitle>
          <CardDescription>Le catalogue n’a pas pu être chargé.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button onClick={onRetry} className="min-h-[44px]">
            <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
            Réessayer
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!catalog.program) {
    return (
      <div className="space-y-4">
        {error && <AcademyV2ErrorBanner message={error} onRetry={onRetry} scope="catalog" />}
        <AcademyV2EmptyState
          title="Aucun parcours publié pour votre langue"
          description={
            <>
              Le parcours V2 n’est pas encore publié pour la locale <strong>{catalog.locale}</strong>. Tant
              qu’il ne l’est pas, votre programme actuel reste disponible et votre certification N1 n’est
              pas remise en cause.
            </>
          }
          onRetry={onRetry}
          onOpenLegacy={onOpenLegacy}
          testId="academy-v2-empty-no-program"
        />
      </div>
    );
  }

  const program = catalog.program;
  const global = globalCourseProgress(catalog.modules);

  return (
    <div className="space-y-6" data-testid="academy-v2-catalog">
      <div>
        <h1 className="text-2xl font-bold">Académie de formation</h1>
        <p className="text-sm text-muted-foreground">
          {program.title} · version {program.version} · locale {program.locale.toUpperCase()}
        </p>
        <div className="mt-3 max-w-xl space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Progression globale</span>
            <span className="font-medium tabular-nums text-foreground">{global.percent} %</span>
          </div>
          <AcademyV2ProgressBar
            percent={global.percent}
            label={`Progression globale du parcours : ${global.percent} %`}
          />
          <p className="text-xs text-muted-foreground">
            {global.completed} / {global.total} leçons terminées · {catalog.modules.length} modules
          </p>
        </div>
      </div>

      {error && <AcademyV2ErrorBanner message={error} onRetry={onRetry} scope="catalog" />}

      <AcademyV2CertificationCard me={me} gateCanCall={gateCanCall} onRetryGate={onRetryGate} />

      {catalog.modules.length === 0 ? (
        <AcademyV2EmptyState
          title="Le parcours est en cours de publication"
          description="Le programme est créé, mais aucun module n’est encore publié. Revenez d’ici peu : rien n’est perdu."
          onRetry={onRetry}
          onOpenLegacy={onOpenLegacy}
          testId="academy-v2-empty-no-modules"
        />
      ) : (
        <section aria-labelledby="academy-v2-modules">
          <h2 id="academy-v2-modules" className="mb-3 text-lg font-semibold">
            Les modules du parcours
          </h2>
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2" data-testid="academy-v2-module-list">
            {catalog.modules.map((module) => (
              <AcademyV2ModuleCard key={module.key} module={module} onOpen={onOpenModule} />
            ))}
          </ul>
        </section>
      )}

      {examError && <AcademyV2ErrorBanner message={examError} onRetry={onRetryExams} scope="exams" />}

      {exams.length > 0 && (
        <section aria-labelledby="academy-v2-exams">
          <h2 id="academy-v2-exams" className="mb-3 text-lg font-semibold">
            Examen final
          </h2>
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {exams.map((exam) => (
              <AcademyV2ExamSummaryCard key={exam.id} exam={exam} onOpen={onOpenExam} />
            ))}
          </ul>
        </section>
      )}

      <p className="text-xs text-muted-foreground">
        Le programme actuel reste accessible depuis{' '}
        <button
          type="button"
          onClick={onOpenLegacy}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          cet accès
        </button>
        . Vos revues d’appels publiées restent disponibles{' '}
        <Link
          to={AGENT_COACHING_PATH}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          ici
        </Link>
        .
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * MODULE — LEÇONS
 * ------------------------------------------------------------------ */

/**
 * Les leçons, dans l'ordre du serveur.
 *
 * « Reprendre » pointe la PREMIÈRE leçon non terminée : c'est l'action que
 * l'agent cherche en revenant travailler son parcours.
 */
export function AcademyV2LessonList({
  lessons,
  moduleObjective,
  onOpenLesson,
}: {
  lessons: TrainingV2Lesson[];
  moduleObjective?: string;
  onOpenLesson: (lessonId: number) => void;
}) {
  const ordered = useMemo(
    () => [...lessons].sort((a, b) => a.orderIndex - b.orderIndex || a.id - b.id),
    [lessons],
  );
  const firstOpen = ordered.find((lesson) => lesson.status !== 'completed');
  const next = firstOpen ?? ordered[0];

  if (ordered.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="academy-v2-lessons-empty">
        Ce module ne contient aucune leçon publiée pour le moment.
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="academy-v2-lesson-list">
      {moduleObjective && (
        <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/20 p-3">
          <Target className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div>
            <p className="text-sm font-medium">Objectif du module</p>
            <p className="text-sm text-muted-foreground">{moduleObjective}</p>
          </div>
        </div>
      )}

      {next && (
        <Button
          onClick={() => onOpenLesson(next.id)}
          className="min-h-[44px]"
          data-testid="academy-v2-resume"
        >
          <BookOpen className="mr-1 h-4 w-4" aria-hidden="true" />
          {firstOpen ? 'Reprendre' : 'Relire'} : {next.title}
          <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
        </Button>
      )}

      <ol className="space-y-2">
        {ordered.map((lesson, index) => {
          const done = lesson.status === 'completed';
          const isResume = firstOpen?.id === lesson.id;
          return (
            <li
              key={lesson.id}
              data-testid={`academy-v2-lesson-${lesson.key}`}
              className={cn(
                'rounded-lg border bg-card p-3',
                isResume ? 'border-primary/50 bg-primary/5' : 'border-border',
              )}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold tabular-nums">
                      {index + 1}
                    </span>
                    {LESSON_KIND_LABELS[lesson.kind] ?? lesson.kind}
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      {lesson.durationMinutes > 0 ? `${lesson.durationMinutes} min` : 'Durée libre'}
                    </span>
                  </p>
                  <p className="mt-1 text-sm font-medium">{lesson.title}</p>
                </div>
                <AcademyV2StatusBadge status={lesson.status} />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  variant={done ? 'outline' : isResume ? 'default' : 'secondary'}
                  size="sm"
                  className="min-h-[44px]"
                  onClick={() => onOpenLesson(lesson.id)}
                  data-testid={`academy-v2-open-lesson-${lesson.key}`}
                >
                  {done ? 'Revoir' : 'Lire la leçon'}
                  <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
                </Button>
                {isResume && !done && (
                  <span className="text-xs font-medium text-primary">Reprendre ici</span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * LECTEUR DE LEÇON
 * ------------------------------------------------------------------ */

/** Le lecteur d'une leçon : markdown sûr, statut, navigation précédent/suivant. */
export function AcademyV2LessonReader({
  lesson,
  moduleTitle,
  position,
  total,
  previous,
  next,
  onBack,
  onOpenLesson,
  onMarkCompleted,
  seenSubmitting,
  completeSubmitting,
  error,
  onRetry,
}: {
  lesson: TrainingV2Lesson;
  moduleTitle: string;
  position: number;
  total: number;
  previous: TrainingV2Lesson | null;
  next: TrainingV2Lesson | null;
  onBack: () => void;
  onOpenLesson: (lessonId: number) => void;
  onMarkCompleted: () => void;
  seenSubmitting: boolean;
  completeSubmitting: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  return (
    <div className="space-y-4" data-testid="academy-v2-lesson-reader">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={onBack} className="min-h-[44px]">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Retour au module
        </Button>
        <p className="text-xs text-muted-foreground">
          Leçon {position} / {total} · {moduleTitle}
        </p>
      </div>

      <div>
        <h1 className="text-2xl font-bold">{lesson.title}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{LESSON_KIND_LABELS[lesson.kind] ?? lesson.kind}</span>
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3 w-3" aria-hidden="true" />
            {lesson.durationMinutes > 0 ? `${lesson.durationMinutes} min` : 'Durée libre'}
          </span>
          <AcademyV2StatusBadge status={lesson.status} />
          {seenSubmitting && (
            <span className="inline-flex items-center gap-1">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              Marquage de la lecture…
            </span>
          )}
        </div>
      </div>

      {error && <AcademyV2ErrorBanner message={error} onRetry={onRetry} scope="lesson" />}

      <Card>
        <CardContent className="p-4 sm:p-6">
          <MarkdownContent text={lesson.body} testId="academy-v2-lesson-body" />
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={() => previous && onOpenLesson(previous.id)}
          disabled={!previous}
          className="min-h-[44px]"
          data-testid="academy-v2-previous-lesson"
        >
          <ChevronLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Leçon précédente
        </Button>

        {lesson.status === 'completed' ? (
          <Badge variant="success" className="min-h-[28px]">
            <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            Leçon terminée
          </Badge>
        ) : (
          <Button
            onClick={onMarkCompleted}
            disabled={completeSubmitting}
            className="min-h-[44px]"
            data-testid="academy-v2-complete-lesson"
          >
            {completeSubmitting ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mr-1 h-4 w-4" aria-hidden="true" />
            )}
            Marquer comme terminée
          </Button>
        )}

        <Button
          variant="outline"
          onClick={() => next && onOpenLesson(next.id)}
          disabled={!next}
          className="min-h-[44px]"
          data-testid="academy-v2-next-lesson"
        >
          Leçon suivante
          <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * QUIZ
 * ------------------------------------------------------------------ */

/**
 * Le débriefing d'un quiz — rendu UNIQUEMENT après soumission.
 *
 * Le composant ne calcule rien : `correctIndex` et `explanation` viennent de
 * la réponse de l'API, qui ne les envoie qu'après la tentative.
 */
export function AcademyV2QuizResult({ result }: { result: TrainingV2QuizAttempt }) {
  const canRetry = result.attemptsRemaining === null || result.attemptsRemaining > 0;
  return (
    <div className="space-y-3" data-testid="academy-v2-quiz-result">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <p className="text-2xl font-bold tabular-nums" data-testid="academy-v2-quiz-score">
          {result.score} %
        </p>
        <div className="min-w-0">
          <p className="text-sm font-medium">{result.passed ? 'Quiz réussi' : 'Quiz à repasser'}</p>
          <p className="text-xs text-muted-foreground">
            Tentative {result.attemptsUsed}
            {result.attemptsRemaining === null
              ? ' · tentatives illimitées'
              : ` · ${result.attemptsRemaining} tentative${result.attemptsRemaining > 1 ? 's' : ''} restante${result.attemptsRemaining > 1 ? 's' : ''}`}
            {' '}· seuil {result.passingScore} %
          </p>
        </div>
      </div>

      <ul className="space-y-3">
        {result.results.map((item) => (
          <li
            key={item.questionKey}
            data-testid={`academy-v2-quiz-feedback-${item.questionKey}`}
            className={cn(
              'rounded-lg border p-3',
              item.correct ? 'border-success/50 bg-success/5' : 'border-destructive/40 bg-destructive/5',
            )}
          >
            <p className="text-sm font-medium">{item.prompt}</p>
            <p className="mt-1 text-sm">
              <span className="text-muted-foreground">Votre réponse : </span>
              {item.selectedIndex >= 0 && item.options[item.selectedIndex]
                ? item.options[item.selectedIndex]
                : 'Pas de réponse'}
            </p>
            {!item.correct && (
              <p className="text-sm" data-testid="academy-v2-quiz-correct-answer">
                <span className="text-muted-foreground">Réponse attendue : </span>
                {item.options[item.correctIndex] ?? '—'}
              </p>
            )}
            <p className="mt-2 whitespace-pre-line text-sm text-muted-foreground" data-testid="academy-v2-quiz-explanation">
              {item.explanation}
            </p>
          </li>
        ))}
      </ul>

      {!canRetry && (
        <p className="text-xs text-muted-foreground">
          Le nombre maximal de tentatives est atteint. Contactez votre encadrant.
        </p>
      )}
    </div>
  );
}

/**
 * Le quiz du module.
 *
 * Le serveur fige le tirage au `start` : l'écran affiche EXACTEMENT les 5
 * questions renvoyées (pas la banque des 10) et soumet la tentative associée.
 * Aucune bonne réponse n'est présente dans les données avant la soumission.
 */
export function AcademyV2QuizPanel({
  quiz,
  result,
  drawn,
  starting,
  startError,
  onStart,
  attemptsRemaining,
  bestScore,
  onSubmit,
  onRetry,
  submitting,
  error,
}: {
  quiz: QuizDetail;
  result: TrainingV2QuizAttempt | null;
  drawn: TrainingV2QuizStart | null;
  starting: boolean;
  startError: string | null;
  onStart: () => void;
  attemptsRemaining: number | null;
  bestScore: number | null;
  onSubmit: (answers: Array<{ questionKey: string; selectedIndex: number }>) => void;
  onRetry: () => void;
  submitting: boolean;
  error: string | null;
}) {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Record<string, number>>({});

  useEffect(() => {
    setStep(0);
    setAnswers({});
  }, [quiz.id, result?.id, drawn?.attemptId]);

  if (result) {
    return (
      <div className="space-y-3">
        <AcademyV2QuizResult result={result} />
        {(result.attemptsRemaining === null || result.attemptsRemaining > 0) && (
          <Button variant="outline" onClick={onRetry} className="min-h-[44px]" data-testid="academy-v2-quiz-retry">
            <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
            Recommencer le quiz
          </Button>
        )}
      </div>
    );
  }

  const exhausted = attemptsRemaining !== null && attemptsRemaining <= 0;
  if (exhausted) {
    return (
      <div className="space-y-2" data-testid="academy-v2-quiz-exhausted">
        <p className="text-sm font-medium">Nombre maximal de tentatives atteint</p>
        <p className="text-sm text-muted-foreground">
          Ce quiz accepte {quiz.maxAttempts} tentative{quiz.maxAttempts > 1 ? 's' : ''} ; les vôtres sont utilisées.
          {bestScore !== null ? ` Votre meilleure tentative : ${bestScore} %.` : ''}
        </p>
        <p className="text-xs text-muted-foreground">
          Contactez votre encadrant : il peut rouvrir une tentative ou revoir le module avec vous.
        </p>
      </div>
    );
  }

  const drawCount = quiz.drawCount > 0 ? quiz.drawCount : 5;

  if (!drawn) {
    return (
      <div className="space-y-3" data-testid="academy-v2-quiz-intro">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="info">Tirage : {drawCount} questions notées</Badge>
          <span>· banque de {quiz.questions.length} questions</span>
          <span>· score de passage {quiz.passingScore} %</span>
          {bestScore !== null && <span>· meilleure tentative {bestScore} %</span>}
          {attemptsRemaining !== null && (
            <span>
              · {attemptsRemaining} tentative{attemptsRemaining > 1 ? 's' : ''} restante
              {attemptsRemaining > 1 ? 's' : ''}
            </span>
          )}
        </div>

        <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Le serveur tire {drawCount} questions au départ et note uniquement celles-là. Vous ne verrez
          que les questions de votre tirage ; aucune réponse n’est transmise avant la soumission.
        </p>

        {startError && <AcademyV2ErrorBanner message={startError} onRetry={onStart} scope="quiz" />}

        <Button
          onClick={onStart}
          disabled={starting}
          className="min-h-[44px]"
          data-testid="academy-v2-quiz-start"
        >
          {starting ? (
            <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <PlayCircle className="mr-1 h-4 w-4" aria-hidden="true" />
          )}
          {starting ? 'Tirage en cours…' : 'Commencer le quiz'}
        </Button>
        <p className="text-xs text-muted-foreground">
          Une tentative ouverte reste valable 2 heures. Si vous revenez avant, vous reprenez le même
          tirage.
        </p>
      </div>
    );
  }

  const questions = drawn.questions;
  const current = questions[step];
  if (!current) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="academy-v2-quiz-empty">
        Ce quiz ne contient aucune question pour le moment. Contactez votre encadrant.
      </p>
    );
  }

  const selected = answers[current.key];
  const answeredCount = Object.keys(answers).length;
  const isLast = step === questions.length - 1;

  return (
    <div className="space-y-4" data-testid="academy-v2-quiz-panel">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="info">
          Tirage : {questions.length} questions notées
        </Badge>
        <span>
          Question {step + 1} / {questions.length}
        </span>
        <span>· score de passage {quiz.passingScore} %</span>
        {bestScore !== null && <span>· meilleure tentative {bestScore} %</span>}
        {attemptsRemaining !== null && (
          <span>
            · {attemptsRemaining} tentative{attemptsRemaining > 1 ? 's' : ''} restante
            {attemptsRemaining > 1 ? 's' : ''}
          </span>
        )}
      </div>

      <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        Questions tirées parmi {quiz.questions.length}. Seules ces {questions.length} questions sont
        notées ; votre tirage expire le {new Date(drawn.expiresAt).toLocaleString('fr-CH')}.
      </p>

      <fieldset>
        <legend className="text-sm font-medium">{current.prompt}</legend>
        <div className="mt-2 space-y-2">
          {current.options.map((option, index) => (
            <label
              key={`${current.key}-${index}`}
              className={cn(
                'flex min-h-[44px] cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors',
                selected === index ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40',
              )}
            >
              <input
                type="radio"
                name={`quiz-${current.key}`}
                value={index}
                checked={selected === index}
                onChange={() => setAnswers((previous) => ({ ...previous, [current.key]: index }))}
                className="mt-0.5 h-4 w-4"
              />
              <span>{option}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {error && <AcademyV2ErrorBanner message={error} scope="quiz" />}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={step === 0}
          onClick={() => setStep((value) => Math.max(0, value - 1))}
          className="min-h-[44px]"
        >
          <ChevronLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Précédente
        </Button>
        {!isLast ? (
          <Button
            size="sm"
            onClick={() => setStep((value) => Math.min(questions.length - 1, value + 1))}
            className="min-h-[44px]"
          >
            Suivante
            <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={submitting}
            onClick={() =>
              onSubmit(
                questions.map((question) => ({
                  questionKey: question.key,
                  selectedIndex: answers[question.key] ?? -1,
                })),
              )
            }
            className="min-h-[44px]"
            data-testid="academy-v2-quiz-submit"
          >
            {submitting ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="mr-1 h-4 w-4" aria-hidden="true" />
            )}
            Envoyer mes réponses
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          {answeredCount} / {questions.length} réponse{answeredCount > 1 ? 's' : ''}
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * RÉPONSES OUVERTES
 * ------------------------------------------------------------------ */

const MAX_PRODUCTION_LENGTH = 4000;

function latestAttempt(attempts: AttemptView[], type: string, assessmentId: number): AttemptView | null {
  return (
    attempts.find((attempt) => attempt.assessmentType === type && attempt.assessmentId === assessmentId) ?? null
  );
}

function PendingBadge({ label }: { label: string }) {
  return (
    <Badge variant="warning" data-testid="academy-v2-pending">
      <Clock className="mr-1 h-3 w-3" aria-hidden="true" />
      {label}
    </Badge>
  );
}

function GradedFeedback({
  attempt,
  maxScore,
}: {
  attempt: AttemptView;
  maxScore: number;
}) {
  return (
    <div className="mt-2 rounded-md border border-success/40 bg-success/5 p-3 text-sm" data-testid="academy-v2-graded">
      <p className="font-medium">
        Corrigé
        {attempt.score !== null ? ` · ${attempt.score} / ${maxScore}` : ''}
      </p>
      {attempt.feedback && <p className="mt-1 text-muted-foreground">{attempt.feedback}</p>}
    </div>
  );
}

/**
 * Une réponse ouverte : texte, compteur, envoi.
 *
 * Après l'envoi, l'écran affiche « En attente de correction » et AUCUN score :
 * la note n'existe qu'après la relecture humaine.
 */
export function AcademyV2OpenAnswersPanel({
  items,
  attempts,
  pending,
  submittingId,
  error,
  onSubmit,
}: {
  items: TrainingV2OpenAnswer[];
  attempts: AttemptView[];
  pending: Record<number, TrainingV2PendingAttempt>;
  submittingId: number | null;
  error: string | null;
  onSubmit: (item: TrainingV2OpenAnswer, text: string) => void;
}) {
  if (items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="academy-v2-open-empty">
        Aucune réponse ouverte dans ce module.
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="academy-v2-open-panel">
      {error && <AcademyV2ErrorBanner message={error} scope="open" />}
      {items.map((item) => (
        <OpenAnswerItem
          key={item.id}
          item={item}
          attempt={latestAttempt(attempts, 'open', item.id)}
          pending={pending[item.id] ?? null}
          submitting={submittingId === item.id}
          onSubmit={onSubmit}
        />
      ))}
    </div>
  );
}

function OpenAnswerItem({
  item,
  attempt,
  pending,
  submitting,
  onSubmit,
}: {
  item: TrainingV2OpenAnswer;
  attempt: AttemptView | null;
  pending: TrainingV2PendingAttempt | null;
  submitting: boolean;
  onSubmit: (item: TrainingV2OpenAnswer, text: string) => void;
}) {
  const [text, setText] = useState('');
  const awaitingReview = Boolean(pending) || (attempt?.status === 'pending_review' && !attempt?.score);

  return (
    <Card data-testid={`academy-v2-open-${item.key}`}>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <MessageSquare className="h-4 w-4 text-primary" aria-hidden="true" />
          {item.prompt}
        </CardTitle>
        {awaitingReview && (
          <div>
            <PendingBadge label="En attente de correction" />
          </div>
        )}
        <CardDescription>
          Réponse rédigée · {item.maxScore} points maximum · corrigée par un encadrant
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {attempt?.status === 'graded' && attempt.score !== null && (
          <GradedFeedback attempt={attempt} maxScore={item.maxScore} />
        )}

        {awaitingReview ? (
          <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
            <p className="font-medium">En attente de correction</p>
            <p className="mt-1 text-muted-foreground">
              Votre réponse a bien été envoyée. Aucun score n’est affiché avant la relecture par un
              encadrant.
            </p>
          </div>
        ) : (
          <>
            <label htmlFor={`open-${item.id}`} className="text-sm font-medium">
              Votre réponse
            </label>
            <textarea
              id={`open-${item.id}`}
              value={text}
              onChange={(event) => setText(event.target.value.slice(0, MAX_PRODUCTION_LENGTH))}
              rows={6}
              maxLength={MAX_PRODUCTION_LENGTH}
              placeholder="Rédigez votre réponse en vous appuyant sur le module…"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              data-testid={`academy-v2-open-input-${item.key}`}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs tabular-nums text-muted-foreground">
                {text.length} / {MAX_PRODUCTION_LENGTH} caractères
              </span>
              <Button
                onClick={() => onSubmit(item, text.trim())}
                disabled={submitting || text.trim().length === 0}
                className="min-h-[44px]"
                data-testid={`academy-v2-open-submit-${item.key}`}
              >
                {submitting ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="mr-1 h-4 w-4" aria-hidden="true" />
                )}
                Envoyer ma réponse
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * CAS DÉCISIONNEL
 * ------------------------------------------------------------------ */

export function AcademyV2DecisionPanel({
  items,
  results,
  submittingId,
  error,
  onSubmit,
  onReset,
}: {
  items: TrainingV2DecisionCase[];
  results: Record<number, TrainingV2DecisionAttempt>;
  submittingId: number | null;
  error: string | null;
  onSubmit: (item: TrainingV2DecisionCase, selectedIndex: number, justification: string) => void;
  onReset: (caseId: number) => void;
}) {
  if (items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="academy-v2-decision-empty">
        Aucun cas décisionnel dans ce module.
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="academy-v2-decision-panel">
      {error && <AcademyV2ErrorBanner message={error} scope="decision" />}
      {items.map((item) => (
        <DecisionCaseItem
          key={item.id}
          item={item}
          result={results[item.id] ?? null}
          submitting={submittingId === item.id}
          onSubmit={onSubmit}
          onReset={onReset}
        />
      ))}
    </div>
  );
}

function DecisionCaseItem({
  item,
  result,
  submitting,
  onSubmit,
  onReset,
}: {
  item: TrainingV2DecisionCase;
  result: TrainingV2DecisionAttempt | null;
  submitting: boolean;
  onSubmit: (item: TrainingV2DecisionCase, selectedIndex: number, justification: string) => void;
  onReset: (caseId: number) => void;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const [justification, setJustification] = useState('');

  useEffect(() => {
    if (!result) {
      setSelected(null);
      setJustification('');
    }
  }, [result]);

  const canSubmit = selected !== null && justification.trim().length > 0 && !submitting;

  return (
    <Card data-testid={`academy-v2-decision-${item.key}`}>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
          Cas décisionnel
        </CardTitle>
        <div>
          {result ? (
            <Badge variant={result.correct ? 'success' : 'destructive'}>
              {result.correct ? 'Bonne décision' : 'Décision à revoir'}
            </Badge>
          ) : (
            <Badge variant="outline">Justification obligatoire</Badge>
          )}
        </div>
        <CardDescription>Lisez le contexte, choisissez une option et justifiez votre décision.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <MarkdownContent text={item.context} testId={`academy-v2-decision-context-${item.key}`} />

        {result ? (
          <div
            className={cn(
              'space-y-2 rounded-lg border p-3 text-sm',
              result.correct ? 'border-success/50 bg-success/5' : 'border-destructive/40 bg-destructive/5',
            )}
            data-testid="academy-v2-decision-result"
          >
            <p className="font-medium">
              {result.correct ? 'Bonne décision' : 'Décision à revoir'}
              {result.score !== null ? ` · score ${result.score}` : ''}
            </p>
            <p>
              <span className="text-muted-foreground">Votre choix : </span>
              {item.options[result.selectedIndex] ?? '—'}
            </p>
            {!result.correct && (
              <p>
                <span className="text-muted-foreground">Décision attendue : </span>
                {item.options[result.correctIndex] ?? '—'}
              </p>
            )}
            <p className="whitespace-pre-line text-muted-foreground" data-testid="academy-v2-decision-explanation">
              {result.explanation}
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onReset(item.id)}
              className="min-h-[44px]"
              data-testid={`academy-v2-decision-reset-${item.key}`}
            >
              <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
              Recommencer ce cas
            </Button>
          </div>
        ) : (
          <>
            <fieldset>
              <legend className="text-sm font-medium">Votre décision</legend>
              <div className="mt-2 space-y-2">
                {item.options.map((option, index) => (
                  <label
                    key={`${item.key}-${index}`}
                    className={cn(
                      'flex min-h-[44px] cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors',
                      selected === index ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40',
                    )}
                  >
                    <input
                      type="radio"
                      name={`decision-${item.key}`}
                      checked={selected === index}
                      onChange={() => setSelected(index)}
                      className="mt-0.5 h-4 w-4"
                    />
                    <span>{option}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div>
              <label htmlFor={`decision-justification-${item.id}`} className="text-sm font-medium">
                Justification <span className="text-destructive">*</span>
              </label>
              <textarea
                id={`decision-justification-${item.id}`}
                value={justification}
                onChange={(event) => setJustification(event.target.value.slice(0, MAX_PRODUCTION_LENGTH))}
                rows={4}
                maxLength={MAX_PRODUCTION_LENGTH}
                placeholder="Expliquez pourquoi cette décision est la bonne…"
                className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                data-testid={`academy-v2-decision-justification-${item.key}`}
              />
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  La justification est obligatoire.
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {justification.length} / {MAX_PRODUCTION_LENGTH}
                </span>
              </div>
            </div>

            <Button
              onClick={() => selected !== null && onSubmit(item, selected, justification.trim())}
              disabled={!canSubmit}
              className="min-h-[44px]"
              data-testid={`academy-v2-decision-submit-${item.key}`}
            >
              {submitting ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Send className="mr-1 h-4 w-4" aria-hidden="true" />
              )}
              Valider ma décision
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * SIMULATION
 * ------------------------------------------------------------------ */

export function AcademyV2SimulationPanel({
  items,
  attempts,
  pending,
  submittingId,
  error,
  onSubmit,
}: {
  items: TrainingV2Simulation[];
  attempts: AttemptView[];
  pending: Record<number, TrainingV2PendingAttempt>;
  submittingId: number | null;
  error: string | null;
  onSubmit: (item: TrainingV2Simulation, trace: string) => void;
}) {
  if (items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="academy-v2-simulation-empty">
        Aucune simulation dans ce module.
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="academy-v2-simulation-panel">
      {error && <AcademyV2ErrorBanner message={error} scope="simulation" />}
      {items.map((item) => (
        <SimulationItem
          key={item.id}
          item={item}
          attempt={latestAttempt(attempts, 'simulation', item.id)}
          pending={pending[item.id] ?? null}
          submitting={submittingId === item.id}
          onSubmit={onSubmit}
        />
      ))}
    </div>
  );
}

function SimulationItem({
  item,
  attempt,
  pending,
  submitting,
  onSubmit,
}: {
  item: TrainingV2Simulation;
  attempt: AttemptView | null;
  pending: TrainingV2PendingAttempt | null;
  submitting: boolean;
  onSubmit: (item: TrainingV2Simulation, trace: string) => void;
}) {
  const [trace, setTrace] = useState('');
  const awaitingReview = Boolean(pending) || (attempt?.status === 'pending_review' && !attempt?.score);

  return (
    <Card data-testid={`academy-v2-simulation-${item.key}`}>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <UserCheck className="h-4 w-4 text-primary" aria-hidden="true" />
          {item.title}
        </CardTitle>
        {awaitingReview && (
          <div>
            <PendingBadge label="En attente d’évaluation" />
          </div>
        )}
        <CardDescription>{item.maxScore} points maximum · évaluée par un encadrant</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Consigne
          </p>
          <MarkdownContent text={item.scenario} testId={`academy-v2-simulation-scenario-${item.key}`} />
        </div>

        {attempt?.status === 'graded' && attempt.score !== null && (
          <GradedFeedback attempt={attempt} maxScore={item.maxScore} />
        )}

        {awaitingReview ? (
          <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
            <p className="font-medium">En attente d’évaluation</p>
            <p className="mt-1 text-muted-foreground">
              Votre trace a bien été envoyée. Aucun score n’est affiché avant l’évaluation par un encadrant.
            </p>
          </div>
        ) : (
          <>
            <label htmlFor={`simulation-trace-${item.id}`} className="text-sm font-medium">
              Votre trace / notes d’appel
            </label>
            <textarea
              id={`simulation-trace-${item.id}`}
              value={trace}
              onChange={(event) => setTrace(event.target.value.slice(0, MAX_PRODUCTION_LENGTH))}
              rows={6}
              maxLength={MAX_PRODUCTION_LENGTH}
              placeholder="Décrivez ce que vous dites, dans l’ordre, et pourquoi…"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              data-testid={`academy-v2-simulation-input-${item.key}`}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs tabular-nums text-muted-foreground">
                {trace.length} / {MAX_PRODUCTION_LENGTH} caractères
              </span>
              <Button
                onClick={() => onSubmit(item, trace.trim())}
                disabled={submitting || trace.trim().length === 0}
                className="min-h-[44px]"
                data-testid={`academy-v2-simulation-submit-${item.key}`}
              >
                {submitting ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="mr-1 h-4 w-4" aria-hidden="true" />
                )}
                Envoyer ma trace
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * MODULE — VUE D'ENSEMBLE
 * ------------------------------------------------------------------ */

export type AcademyV2ModuleTab = 'lessons' | 'quiz' | 'open' | 'decision' | 'simulation' | 'exam';

const TAB_LABELS: Record<AcademyV2ModuleTab, string> = {
  lessons: 'Leçons',
  quiz: 'Quiz',
  open: 'Réponses ouvertes',
  decision: 'Cas décisionnels',
  simulation: 'Simulations',
  exam: 'Examen final',
};

function Tabs({
  tabs,
  active,
  onChange,
}: {
  tabs: Array<{ key: AcademyV2ModuleTab; count?: number }>;
  active: AcademyV2ModuleTab;
  onChange: (tab: AcademyV2ModuleTab) => void;
}) {
  const refs = useRef<Partial<Record<AcademyV2ModuleTab, HTMLButtonElement | null>>>({});

  const move = (delta: number) => {
    const index = tabs.findIndex((tab) => tab.key === active);
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    if (!next) return;
    onChange(next.key);
    requestAnimationFrame(() => refs.current[next.key]?.focus());
  };

  return (
    <div
      role="tablist"
      aria-label="Sections du module"
      className="-mx-1 flex gap-1 overflow-x-auto pb-1"
      data-testid="academy-v2-tabs"
    >
      {tabs.map((tab) => {
        const selected = tab.key === active;
        return (
          <button
            key={tab.key}
            ref={(element) => {
              refs.current[tab.key] = element;
            }}
            type="button"
            role="tab"
            id={`academy-v2-tab-${tab.key}`}
            aria-selected={selected}
            aria-controls={`academy-v2-panel-${tab.key}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.key)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                move(1);
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                move(-1);
              } else if (event.key === 'Home') {
                event.preventDefault();
                const first = tabs[0];
                if (first) {
                  onChange(first.key);
                  requestAnimationFrame(() => refs.current[first.key]?.focus());
                }
              } else if (event.key === 'End') {
                event.preventDefault();
                const last = tabs[tabs.length - 1];
                if (last) {
                  onChange(last.key);
                  requestAnimationFrame(() => refs.current[last.key]?.focus());
                }
              }
            }}
            className={cn(
              'inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              selected ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted/60',
            )}
          >
            {TAB_LABELS[tab.key]}
            {tab.count !== undefined && (
              <span className="rounded-full bg-muted px-1.5 text-[11px] tabular-nums">{tab.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** La vue d'un module : leçons, quiz, productions humaines, examen. */
export function AcademyV2ModuleView({
  detail,
  me,
  loading,
  error,
  activeTab,
  onTabChange,
  onBack,
  onRetry,
  onOpenLesson,
  onOpenExam,
  quizResult,
  quizError,
  quizSubmitting,
  quizDrawn,
  quizStarting,
  quizStartError,
  onQuizStart,
  onQuizSubmit,
  onQuizRetry,
  openPending,
  openError,
  openSubmittingId,
  onOpenSubmit,
  decisionResults,
  decisionError,
  decisionSubmittingId,
  onDecisionSubmit,
  onDecisionReset,
  simulationPending,
  simulationError,
  simulationSubmittingId,
  onSimulationSubmit,
}: {
  detail: TrainingV2ModuleDetail | null;
  me: TrainingV2Me | null;
  loading: boolean;
  error: string | null;
  activeTab: AcademyV2ModuleTab;
  onTabChange: (tab: AcademyV2ModuleTab) => void;
  onBack: () => void;
  onRetry: () => void;
  onOpenLesson: (lessonId: number) => void;
  onOpenExam: (exam: TrainingV2Exam) => void;
  quizResult: TrainingV2QuizAttempt | null;
  quizError: string | null;
  quizSubmitting: boolean;
  quizDrawn: TrainingV2QuizStart | null;
  quizStarting: boolean;
  quizStartError: string | null;
  onQuizStart: () => void;
  onQuizSubmit: (answers: Array<{ questionKey: string; selectedIndex: number }>) => void;
  onQuizRetry: () => void;
  openPending: Record<number, TrainingV2PendingAttempt>;
  openError: string | null;
  openSubmittingId: number | null;
  onOpenSubmit: (item: TrainingV2OpenAnswer, text: string) => void;
  decisionResults: Record<number, TrainingV2DecisionAttempt>;
  decisionError: string | null;
  decisionSubmittingId: number | null;
  onDecisionSubmit: (item: TrainingV2DecisionCase, selectedIndex: number, justification: string) => void;
  onDecisionReset: (caseId: number) => void;
  simulationPending: Record<number, TrainingV2PendingAttempt>;
  simulationError: string | null;
  simulationSubmittingId: number | null;
  onSimulationSubmit: (item: TrainingV2Simulation, trace: string) => void;
}) {
  if (loading && !detail) return <AcademyV2Loading label="Chargement du module…" />;

  if (!detail && !error) return <AcademyV2Loading label="Chargement du module…" />;

  if (error && !detail) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" onClick={onBack} className="min-h-[44px]">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Retour au parcours
        </Button>
        <AcademyV2ErrorBanner message={error} onRetry={onRetry} scope="module" />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-3" data-testid="academy-v2-module-unavailable">
        <Button variant="ghost" size="sm" onClick={onBack} className="min-h-[44px]">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Retour au parcours
        </Button>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Module indisponible</CardTitle>
            <CardDescription>Le module n’a pas pu être chargé.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" onClick={onRetry} className="min-h-[44px]">
              <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
              Réessayer
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const tabs: Array<{ key: AcademyV2ModuleTab; count?: number }> = [
    { key: 'lessons', count: detail.lessons.length },
    ...(detail.quiz ? [{ key: 'quiz' as const }] : []),
    { key: 'open', count: detail.openAnswers.length },
    { key: 'decision', count: detail.decisionCases.length },
    { key: 'simulation', count: detail.simulations.length },
    ...(detail.exams.length > 0 ? [{ key: 'exam' as const, count: detail.exams.length }] : []),
  ];
  const effectiveTab = tabs.some((tab) => tab.key === activeTab) ? activeTab : 'lessons';

  return (
    <div className="space-y-4" data-testid="academy-v2-module">
      <div>
        <Button variant="ghost" size="sm" onClick={onBack} className="min-h-[44px]" data-testid="academy-v2-back">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Retour au parcours
        </Button>
        <h1 className="mt-1 text-2xl font-bold">{detail.module.title}</h1>
        <p className="text-sm text-muted-foreground">{detail.module.objective}</p>
        {detail.module.description && (
          <p className="mt-1 text-sm text-muted-foreground">{detail.module.description}</p>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            {detail.module.lessonsCompleted} / {detail.module.lessonsTotal} leçons terminées
          </span>
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3 w-3" aria-hidden="true" />
            {detail.module.durationMinutes} min
          </span>
          <span>Version {detail.module.contentVersion}</span>
          <AcademyV2StatusBadge status={detail.module.status} />
        </div>
        <AcademyV2ProgressBar
          className="mt-2 max-w-md"
          percent={detail.module.percent}
          label={`Progression du module ${detail.module.title} : ${detail.module.percent} %`}
        />
      </div>

      {error && <AcademyV2ErrorBanner message={error} onRetry={onRetry} scope="module" />}

      <Tabs tabs={tabs} active={effectiveTab} onChange={onTabChange} />

      <div
        role="tabpanel"
        id={`academy-v2-panel-${effectiveTab}`}
        aria-labelledby={`academy-v2-tab-${effectiveTab}`}
        tabIndex={0}
        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {effectiveTab === 'lessons' && (
          <AcademyV2LessonList
            lessons={detail.lessons}
            moduleObjective={detail.module.objective}
            onOpenLesson={onOpenLesson}
          />
        )}

        {effectiveTab === 'quiz' && (
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
                {detail.quiz?.title ?? 'Quiz du module'}
              </CardTitle>
              {detail.quiz && (
                <CardDescription>
                  Banque de {detail.quiz.questions.length} questions · tirage de{' '}
                  {detail.quiz.drawCount > 0 ? detail.quiz.drawCount : 5} · score de passage{' '}
                  {detail.quiz.passingScore} %
                </CardDescription>
              )}
            </CardHeader>
            <CardContent>
              {detail.quiz ? (
                <AcademyV2QuizPanel
                  quiz={detail.quiz}
                  result={quizResult}
                  drawn={quizDrawn}
                  starting={quizStarting}
                  startError={quizStartError}
                  onStart={onQuizStart}
                  attemptsRemaining={detail.quiz.attemptsRemaining}
                  bestScore={detail.quiz.bestScore}
                  onSubmit={onQuizSubmit}
                  onRetry={onQuizRetry}
                  submitting={quizSubmitting}
                  error={quizError}
                />
              ) : (
                <p className="text-sm text-muted-foreground">Ce module n’a pas de quiz publié.</p>
              )}
            </CardContent>
          </Card>
        )}

        {effectiveTab === 'open' && (
          <AcademyV2OpenAnswersPanel
            items={detail.openAnswers}
            attempts={me?.attempts ?? []}
            pending={openPending}
            submittingId={openSubmittingId}
            error={openError}
            onSubmit={onOpenSubmit}
          />
        )}

        {effectiveTab === 'decision' && (
          <AcademyV2DecisionPanel
            items={detail.decisionCases}
            results={decisionResults}
            submittingId={decisionSubmittingId}
            error={decisionError}
            onSubmit={onDecisionSubmit}
            onReset={onDecisionReset}
          />
        )}

        {effectiveTab === 'simulation' && (
          <AcademyV2SimulationPanel
            items={detail.simulations}
            attempts={me?.attempts ?? []}
            pending={simulationPending}
            submittingId={simulationSubmittingId}
            error={simulationError}
            onSubmit={onSimulationSubmit}
          />
        )}

        {effectiveTab === 'exam' && (
          <div className="space-y-3">
            {detail.exams.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Aucun examen final publié pour ce programme.
              </p>
            ) : (
              <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {detail.exams.map((exam) => (
                  <AcademyV2ExamSummaryCard key={exam.id} exam={exam} onOpen={onOpenExam} />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

