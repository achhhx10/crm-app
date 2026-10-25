import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  BadgeCheck,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  GraduationCap,
  Headphones,
  ListChecks,
  Loader2,
  MessageSquare,
  PhoneCall,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import {
  ApiError,
  api,
  isTrainingRequiredError,
  trainingRequiredMissing,
  type TrainingAttemptResult,
  type TrainingCatalog,
  type TrainingCatalogModule,
  type TrainingLesson,
  type TrainingModuleDetail,
  type TrainingProgressStatus,
  type TrainingQuizDetail,
  type TrainingRequirement,
  type TrainingRoleplay,
  type TrainingStatus,
} from '../../lib/api';
import { AGENT_PHONING_PATH, TRAINING_RETURNS_PATH } from '../../lib/permissions';
import { cn } from '../../lib/utils';

/**
 * ACADÉMIE DE FORMATION — PARCOURS HISTORIQUE (legacy `crm-n1`).
 *
 * Ce module est conservé TEL QUEL pendant la migration : tant que le parcours
 * V2 n'est pas publié pour la locale de l'agent, c'est encore lui qui porte la
 * certification N1. La nouvelle interface (`AcademyV2Page`) le monte sous
 * `?view=legacy` — jamais en remplacement silencieux.
 *
 * Les composants exportés ici restent utilisés par `tests/e2e/training.spec.ts`
 * et par la page historique : ne pas les renommer sans mettre à jour ce test.
 *
 * Cet écran est la porte d'entrée du parcours N1 : catalogue des modules,
 * leçons, quiz et jeux de rôle. Il est écrit pour être lu sur un téléphone
 * entre deux appels — pas de mur de texte, une action par écran.
 *
 * PRINCIPES DE L'ÉCRAN
 *
 * 1. LE SERVEUR EST LA VÉRITÉ. La progression, les notes de quiz et l'état de
 *    certification viennent de l'API ; le navigateur ne recompte rien.
 * 2. LE QUIZ NE RÉVÈLE LA RÉPONSE QU'APRÈS LA TENTATIVE. L'écran ne
 *    possède donc aucune bonne réponse : il n'affiche que ce que l'API
 *    renvoie, c'est-à-dire le débriefing d'une tentative déjà enregistrée.
 * 3. ON NE BLÂME JAMAIS L'AGENT. L'écart de certification est présenté comme
 *    un chemin à faire (« il vous reste 3 étapes »), jamais comme un échec.
 * 4. LE DÉGRADÉ EST LISIBLE. Si le serveur refuse l'appel parce que la
 *    formation manque, l'écran affiche un état « formation requise » avec le
 *    détail — jamais une page d'erreur rouge.
 *
 * Les composants d'affichage sont exportés séparément du conteneur : ils
 * sont purs (props en entrée, HTML en sortie), donc rendables sans navigateur
 * — c'est ce qui permet de les figer dans les tests E2E.
 */

/* ------------------------------------------------------------------ *
 * VOCABULAIRE
 * ------------------------------------------------------------------ */

/** Statut d'un module ou d'une leçon, traduit en langage courant. */
const PROGRESS_LABELS: Record<TrainingProgressStatus, string> = {
  not_started: 'Non commencé',
  in_progress: 'En cours',
  completed: 'Validé',
};

/** Variante de badge associée à un statut de progression. */
const PROGRESS_VARIANTS: Record<TrainingProgressStatus, 'outline' | 'info' | 'success'> = {
  not_started: 'outline',
  in_progress: 'info',
  completed: 'success',
};

/** Nature d'un bloc pédagogique, lisible sans jargon. */
const LESSON_KIND_LABELS: Record<string, string> = {
  lesson: 'Cours',
  exercise: 'Exercice',
  checklist: 'Checklist',
};

/**
 * Les étapes manquantes, regroupées par NATURE.
 *
 * Le serveur fournit des libellés déjà rédigés ; on les regroupe seulement
 * pour que l'agent voie ce qui se joue (terminer les cours, passer les quiz,
 * faire relire les jeux de rôle) plutôt qu'une liste à plat.
 */
const MISSING_GROUPS: Array<{ code: string; title: string; hint: string }> = [
  {
    code: 'module_not_completed',
    title: 'Modules à terminer',
    hint: 'Lisez le contenu et marquez chaque leçon comme terminée.',
  },
  {
    code: 'quiz_not_passed',
    title: 'Quiz à valider',
    hint: 'Chaque module se termine par un quiz noté par le serveur.',
  },
  {
    code: 'roleplays_missing',
    title: 'Jeux de rôle à faire relire',
    hint: 'Écrivez votre mise en situation : l’encadrant vous répond.',
  },
];

/** Ce que la certification N1 débloque — rappelé à chaque fois qu'il manque. */
const UNLOCKS: string[] = [
  'Composer et appeler depuis le poste d’appel.',
  'Accéder à la file de prospects et enregistrer vos comptes rendus.',
  'Suivre vos relances sans quitter votre espace de travail.',
];

/* ------------------------------------------------------------------ *
 * PETITS COMPOSANTS
 * ------------------------------------------------------------------ */

/** Barre de progression : un pourcentage, jamais recalculé côté client. */
export function TrainingProgressBar({
  percent,
  className,
  label,
}: {
  percent: number;
  className?: string;
  label?: string;
}) {
  const value = Math.max(0, Math.min(100, percent));
  return (
    <div
      className={cn('h-2 w-full overflow-hidden rounded-full bg-muted', className)}
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label ?? `Progression : ${value} %`}
    >
      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${value}%` }} />
    </div>
  );
}

/** Badge de statut d'un module ou d'une leçon. */
export function ModuleStatusBadge({ status }: { status: TrainingProgressStatus }) {
  return (
    <Badge variant={PROGRESS_VARIANTS[status] ?? 'outline'}>
      {PROGRESS_LABELS[status] ?? status}
    </Badge>
  );
}

/* ------------------------------------------------------------------ *
 * ÉTAT DE LA CERTIFICATION
 * ------------------------------------------------------------------ */

/** D'où vient la certification — une précision factuelle, jamais un reproche. */
const CERTIFICATION_SOURCE_LABELS: Record<string, string> = {
  legacy: "Reprise d'activité",
  assessment: 'Parcours validé',
  admin_override: 'Accordée par l’administration',
};

/**
 * L'état de la certification N1, tel que le serveur le calcule.
 *
 * Les quatre situations possibles (obtenue, reprise d'activité, révoquée,
 * manquante) sont dites explicitement. La révoquée et l'expirée sont
 * accompagnées de la marche à suivre, jamais d'un reproche : l'agent n'a
 * pas « raté » sa certification, il doit la reconstruire.
 */
export function CertificationStateCard({ status }: { status: TrainingStatus | null }) {
  if (!status) return null;

  const cert = status.certification;
  const revoked = cert?.status === 'revoked';
  const expired = cert?.status === 'expired';
  const active = cert?.status === 'active';

  let title = 'Certification N1 en cours';
  let description = 'Le parcours se construit module par module. Chaque étape compte.';
  let variant: 'success' | 'warning' | 'destructive' | 'secondary' = 'secondary';
  let Icon = GraduationCap;

  if (revoked) {
    title = 'Certification N1 révoquée';
    description =
      'La certification a été retirée. Le parcours peut être repris : il se reconstruit module par module.';
    variant = 'destructive';
    Icon = ShieldAlert;
  } else if (expired) {
    title = 'Certification N1 expirée';
    description = 'Un nouveau passage dans le parcours permet de la renouveler.';
    variant = 'warning';
    Icon = ShieldAlert;
  } else if (active) {
    title = 'Certification N1 active';
    description = 'Vous êtes certifié : le phoning est ouvert.';
    variant = 'success';
    Icon = BadgeCheck;
  } else if (status.certified) {
    title = 'Parcours validé';
    description = 'Votre parcours est complet : la certification N1 est enregistrée.';
    variant = 'success';
    Icon = BadgeCheck;
  }

  return (
    <Card data-testid="certification-state">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
          {title}
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Modules</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">
              {status.modules.completed} / {status.modules.total}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Quiz validés</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">
              {status.modules.quizzesPassed} / {status.modules.quizzesTotal}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Jeux de rôle</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">
              {status.roleplays.published} / {status.roleplays.required}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs text-muted-foreground">Niveau</dt>
            <dd className="mt-0.5 font-semibold">{status.level}</dd>
          </div>
        </dl>

        {cert && (
          <p className="text-xs text-muted-foreground">
            {CERTIFICATION_SOURCE_LABELS[cert.source] ?? cert.source}
            {cert.issuedAt ? ` · délivrée le ${new Date(cert.issuedAt).toLocaleDateString('fr-CH')}` : ''}
            {cert.contentVersion ? ` · contenu ${cert.contentVersion}` : ''}
          </p>
        )}
        {revoked && cert?.revokeReason && (
          <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            Motif indiqué par l’administration : {cert.revokeReason}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * BANNIÈRE « FORMATION REQUISE »
 * ------------------------------------------------------------------ */

/**
 * L'écran d'accueil de l'agent quand la certification N1 n'est pas complète.
 *
 * Il répond à deux questions, dans cet ordre : « qu'est-ce qui manque ? » et
 * « à quoi cela sert-il ? ». La deuxième question est celle que l'agent se
 * pose en premier — et c'est elle qui rend l'écran motivant plutôt que
 * bloquant.
 */
export function TrainingRequiredBanner({
  missing,
  onStart,
  className,
}: {
  missing: TrainingRequirement[];
  onStart?: () => void;
  className?: string;
}) {
  const groups = MISSING_GROUPS.map((group) => ({
    ...group,
    items: missing.filter((item) => item.code === group.code),
  })).filter((group) => group.items.length > 0);

  const others = missing.filter(
    (item) => !MISSING_GROUPS.some((group) => group.code === item.code),
  );

  const steps = missing.length;

  return (
    <Card
      data-testid="training-required-banner"
      className={cn('border-warning/60 bg-warning/5', className)}
    >
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldAlert className="h-4 w-4 text-warning" aria-hidden="true" />
          Formation requise avant le phoning
        </CardTitle>
        <CardDescription>
          {steps > 0
            ? `Il vous reste ${steps} étape${steps > 1 ? 's' : ''} pour obtenir la certification N1. Voici le chemin, et ce qu’il vous débloque.`
            : 'La certification N1 est en cours de validation. Voici ce qu’elle vous débloque.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {(groups.length > 0 || others.length > 0) && (
          <ul className="space-y-3" data-testid="training-missing-list">
            {groups.map((group) => (
              <li key={group.code} className="rounded-lg border border-border bg-card p-3">
                <p className="text-sm font-medium">
                  {group.title}
                  <span className="ml-2 text-xs font-normal text-muted-foreground">
                    ({group.items.length})
                  </span>
                </p>
                <p className="text-xs text-muted-foreground">{group.hint}</p>
                <ul className="mt-2 space-y-1">
                  {group.items.map((item, index) => (
                    <li key={`${item.code}-${index}`} className="flex items-start gap-2 text-sm">
                      <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span>{item.label}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
            {others.length > 0 && (
              <li className="rounded-lg border border-border bg-card p-3">
                <p className="text-sm font-medium">Autres étapes</p>
                <ul className="mt-2 space-y-1">
                  {others.map((item, index) => (
                    <li key={`${item.code}-${index}`} className="flex items-start gap-2 text-sm">
                      <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span>{item.label}</span>
                    </li>
                  ))}
                </ul>
              </li>
            )}
          </ul>
        )}

        <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
            Ce que la certification N1 vous débloque
          </p>
          <ul className="mt-2 space-y-1">
            {UNLOCKS.map((item) => (
              <li key={item} className="flex items-start gap-2 text-sm">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>

        {onStart && (
          <Button onClick={onStart} data-testid="training-required-start">
            Commencer le parcours
            <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * CATALOGUE
 * ------------------------------------------------------------------ */

/**
 * Une carte de module : où j'en suis, et la seule action qui compte.
 *
 * « Reprendre » n'est proposé que si le module a commencé : c'est l'action
 * que l'agent cherche quand il revient travailler son parcours.
 */
export function TrainingModuleCard({
  module,
  onOpen,
}: {
  module: TrainingCatalogModule;
  onOpen: (moduleKey: string) => void;
}) {
  const { progress, quiz, quizResult } = module;
  const actionLabel =
    progress.status === 'completed'
      ? 'Revoir'
      : progress.status === 'in_progress'
        ? 'Reprendre'
        : 'Commencer';

  const quizLabel = !quiz
    ? null
    : quizResult?.passed
      ? 'Quiz réussi'
      : quizResult
        ? `Quiz à repasser (${quizResult.bestScore ?? 0} %)`
        : 'Quiz à passer';

  return (
    <li
      data-testid={`module-card-${module.key}`}
      className="rounded-lg border border-border bg-card p-4 transition-colors hover:bg-muted/40"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Module {module.orderIndex}
          </p>
          <h3 className="mt-0.5 text-base font-semibold">{module.title}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{module.objective}</p>
        </div>
        <ModuleStatusBadge status={progress.status} />
      </div>

      <div className="mt-3 space-y-1.5">
        <TrainingProgressBar
          percent={progress.percent}
          label={`Progression du module ${module.title} : ${progress.percent} %`}
        />
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            {progress.lessonsCompleted} / {progress.lessonsTotal} leçons
          </span>
          <span>{module.durationMinutes} min</span>
          {quizLabel && <span>{quizLabel}</span>}
        </p>
      </div>

      <div className="mt-3">
        <Button
          size="sm"
          onClick={() => onOpen(module.key)}
          data-testid={`module-open-${module.key}`}
        >
          {actionLabel}
          <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </li>
  );
}

/**
 * Le catalogue : les modules publiés, dans l'ordre du parcours.
 *
 * L'ordre de lecture est celui du serveur (`orderIndex`) : le parcours est
 * séquentiel, on ne le réordonne pas côté client.
 */
export function AcademyCatalogView({
  catalog,
  loading,
  error,
  onOpenModule,
}: {
  catalog: TrainingCatalog | null;
  loading: boolean;
  error: string | null;
  onOpenModule: (moduleKey: string) => void;
}) {
  const status = catalog?.status ?? null;
  const missing: TrainingRequirement[] = status?.missing ?? [];

  if (loading && !catalog) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="academy-loading">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Chargement du parcours…
      </p>
    );
  }

  if (error && !catalog) {
    return (
      <Card data-testid="academy-error">
        <CardHeader>
          <CardTitle className="text-base">Parcours indisponible</CardTitle>
          <CardDescription>{error}</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            Réessayez dans un instant. Vos données de formation sont conservées.
          </p>
        </CardContent>
      </Card>
    );
  }

  if (!catalog) return null;

  const firstOpen = catalog.modules.find(
    (module) => module.progress.status !== 'completed',
  );

  return (
    <div className="space-y-6" data-testid="academy-catalog">
      <div>
        <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Formation</h1>
        <p className="text-sm text-muted-foreground">
          Parcours de certification {catalog.level} · {catalog.modules.length} modules · version{' '}
          {catalog.contentVersion}
        </p>
      </div>

      <CertificationStateCard status={status} />

      {!status?.certified && (
        <TrainingRequiredBanner
          missing={missing}
          onStart={firstOpen ? () => onOpenModule(firstOpen.key) : undefined}
        />
      )}

      <section aria-labelledby="academy-modules">
        <h2 id="academy-modules" className="mb-3 text-lg font-semibold">
          Les modules du parcours
        </h2>
        {catalog.modules.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Le parcours est en cours de publication. Revenez d’ici peu.
          </p>
        ) : (
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2" data-testid="academy-module-list">
            {catalog.modules.map((module) => (
              <TrainingModuleCard key={module.key} module={module} onOpen={onOpenModule} />
            ))}
          </ul>
        )}
      </section>

      <p className="text-xs text-muted-foreground">
        Vos revues d’appels publiées par l’encadrant restent accessibles{' '}
        <Link
          to={TRAINING_RETURNS_PATH}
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
 * Les blocs d'un module, groupés par nature.
 *
 * Le contenu d'une leçon est replié (`<details>`) : l'agent voit d'abord le
 * titre et l'action, il ouvre ce dont il a besoin. Un module entier tient
 * ainsi dans un écran de téléphone.
 */
export function LessonList({
  lessons,
  onMarkLesson,
  busyLessonId,
}: {
  lessons: TrainingLesson[];
  onMarkLesson: (lessonId: number) => void;
  busyLessonId?: number | null;
}) {
  const groups: Array<{ kind: string; title: string; icon: React.ComponentType<{ className?: string }> }> = [
    { kind: 'lesson', title: 'Le contenu', icon: BookOpen },
    { kind: 'exercise', title: 'Exercice', icon: ListChecks },
    { kind: 'checklist', title: 'Checklist', icon: ClipboardCheck },
  ];

  return (
    <div className="space-y-5">
      {groups.map((group) => {
        const items = lessons.filter((lesson) => (lesson.kind || 'lesson') === group.kind);
        if (items.length === 0) return null;
        const Icon = group.icon;
        return (
          <section key={group.kind} aria-labelledby={`academy-group-${group.kind}`}>
            <h3
              id={`academy-group-${group.kind}`}
              className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground"
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              {group.title}
            </h3>
            <ul className="space-y-2">
              {items.map((lesson) => {
                const done = lesson.progress?.status === 'completed';
                return (
                  <li
                    key={lesson.id}
                    data-testid={`lesson-${lesson.key}`}
                    className="rounded-lg border border-border bg-card p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">{lesson.title}</p>
                        <p className="text-xs text-muted-foreground">
                          {LESSON_KIND_LABELS[lesson.kind || 'lesson'] ?? lesson.kind} ·{' '}
                          {lesson.durationMinutes} min
                        </p>
                      </div>
                      {done ? (
                        <Badge variant="success">
                          <CheckCircle2 className="mr-1 h-3 w-3" aria-hidden="true" />
                          Terminée
                        </Badge>
                      ) : (
                        <Badge variant="outline">
                          {PROGRESS_LABELS[lesson.progress?.status ?? 'not_started']}
                        </Badge>
                      )}
                    </div>

                    {lesson.body && (
                      <details className="mt-2">
                        <summary className="cursor-pointer text-xs font-medium text-primary">
                          Lire le contenu
                        </summary>
                        <div className="mt-2 whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
                          {lesson.body}
                        </div>
                      </details>
                    )}

                    {!done && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="mt-3"
                        disabled={busyLessonId === lesson.id}
                        onClick={() => onMarkLesson(lesson.id)}
                        data-testid={`lesson-complete-${lesson.key}`}
                      >
                        {busyLessonId === lesson.id ? (
                          <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        Marquer comme terminé
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * MODULE — QUIZ
 * ------------------------------------------------------------------ */

/**
 * Le débriefing d'une tentative.
 *
 * C'est le SEUL endroit où la bonne réponse et l'explication apparaissent :
 * elles viennent du serveur, après l'enregistrement de la tentative. Le
 * composant ne fait que les mettre en page.
 */
export function QuizResultPanel({ result }: { result: TrainingAttemptResult }) {
  const canRetry = result.attemptsRemaining === null || result.attemptsRemaining > 0;

  return (
    <div className="space-y-3" data-testid="quiz-result">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <p className="text-2xl font-bold tabular-nums" data-testid="quiz-score">
          {result.score} %
        </p>
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {result.passed ? 'Quiz réussi' : 'Quiz à repasser'}
          </p>
          <p className="text-xs text-muted-foreground">
            Tentative {result.attemptsUsed}
            {result.attemptsRemaining === null
              ? ' · nombre de tentatives illimité'
              : ` · ${result.attemptsRemaining} tentative${result.attemptsRemaining > 1 ? 's' : ''} restante${
                  result.attemptsRemaining > 1 ? 's' : ''
                }`}
          </p>
        </div>
      </div>

      <ul className="space-y-3">
        {result.results.map((item) => (
          <li
            key={item.questionKey}
            data-testid={`quiz-feedback-${item.questionKey}`}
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
              <p className="text-sm">
                <span className="text-muted-foreground">Réponse attendue : </span>
                {item.options[item.correctIndex] ?? '—'}
              </p>
            )}
            <p className="mt-2 whitespace-pre-line text-sm text-muted-foreground" data-testid="quiz-explanation">
              {item.explanation}
            </p>
          </li>
        ))}
      </ul>

      {!canRetry && (
        <p className="text-xs text-muted-foreground">
          Le nombre maximal de tentatives est atteint pour ce quiz. Contactez votre encadrant.
        </p>
      )}
    </div>
  );
}

/**
 * Le quiz : une question à la fois, puis le débriefing.
 *
 * Le serveur note : le client n'envoie QUE les choix. L'écran ne connaît
 * donc jamais la bonne réponse avant la tentative — il ne peut pas en
 * afficher une par accident.
 *
 * Le nombre de tentatives est celui du SERVEUR (`attemptsRemaining`) : quand
 * il est atteint, l'écran ne propose plus le questionnaire. Le serveur
 * refuserait de toute façon la tentative (409 `max_attempts_reached`) ; mieux
 * vaut ne pas offrir une action qui échoue.
 */
export function QuizPanel({
  quiz,
  result,
  onSubmit,
  onRetry,
  submitting,
  error,
  attemptsRemaining = null,
  bestScore = null,
}: {
  quiz: TrainingQuizDetail;
  result: TrainingAttemptResult | null;
  onSubmit: (answers: Array<{ questionKey: string; selectedIndex: number }>) => void;
  onRetry: () => void;
  submitting: boolean;
  error: string | null;
  /** Tentatives restantes d'après le serveur (`null` = illimité). */
  attemptsRemaining?: number | null;
  /** Meilleure tentative connue du serveur (`null` = aucune tentative). */
  bestScore?: number | null;
}) {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Record<string, number>>({});

  // Un nouveau quiz (ou un nouveau débriefing) repart de la première question.
  useEffect(() => {
    setStep(0);
    setAnswers({});
  }, [quiz.id, result?.id]);

  if (result) {
    return (
      <div className="space-y-3">
        <QuizResultPanel result={result} />
        {(result.attemptsRemaining === null || result.attemptsRemaining > 0) && (
          <Button variant="outline" size="sm" onClick={onRetry} data-testid="quiz-retry">
            <RotateCcw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            Recommencer le quiz
          </Button>
        )}
      </div>
    );
  }

  const exhausted = attemptsRemaining !== null && attemptsRemaining <= 0;
  if (exhausted) {
    return (
      <div className="space-y-2" data-testid="quiz-exhausted">
        <p className="text-sm font-medium">Nombre maximal de tentatives atteint</p>
        <p className="text-sm text-muted-foreground">
          Ce quiz accepte {quiz.maxAttempts} tentative{quiz.maxAttempts > 1 ? 's' : ''} : les
          vôtres sont utilisées.
          {bestScore !== null ? ` Votre meilleure tentative : ${bestScore} %.` : ''}
        </p>
        <p className="text-xs text-muted-foreground">
          Contactez votre encadrant : il peut rouvrir une tentative ou revoir le module avec vous.
        </p>
      </div>
    );
  }

  const questions = quiz.questions;
  const current = questions[step];
  if (!current) {
    // Un quiz sans question ne peut pas être passé : on le dit, plutôt que
    // d'afficher un panneau vide qui semble cassé.
    return (
      <p className="text-sm text-muted-foreground" data-testid="quiz-empty">
        Ce quiz ne contient aucune question pour le moment. Contactez votre encadrant.
      </p>
    );
  }

  const selected = answers[current.key];
  const answeredCount = Object.keys(answers).length;
  const isLast = step === questions.length - 1;

  return (
    <div className="space-y-4" data-testid="quiz-panel">
      <p className="text-xs text-muted-foreground">
        Question {step + 1} / {questions.length} · score de passage {quiz.passingScore} %
        {bestScore !== null ? ` · meilleure tentative : ${bestScore} %` : ''}
        {attemptsRemaining !== null
          ? ` · ${attemptsRemaining} tentative${attemptsRemaining > 1 ? 's' : ''} restante${
              attemptsRemaining > 1 ? 's' : ''
            }`
          : ''}
      </p>

      <fieldset>
        <legend className="text-sm font-medium">{current.prompt}</legend>
        <div className="mt-2 space-y-2">
          {current.options.map((option, index) => (
            <label
              key={`${current.key}-${index}`}
              className={cn(
                'flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors',
                selected === index ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40',
              )}
            >
              <input
                type="radio"
                name={current.key}
                value={index}
                checked={selected === index}
                onChange={() => setAnswers((prev) => ({ ...prev, [current.key]: index }))}
                className="mt-0.5"
              />
              <span>{option}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {error && (
        <p role="alert" className="text-sm text-destructive" data-testid="quiz-error">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={step === 0}
          onClick={() => setStep((s) => Math.max(0, s - 1))}
        >
          <ChevronLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          Précédente
        </Button>
        {!isLast ? (
          <Button size="sm" onClick={() => setStep((s) => Math.min(questions.length - 1, s + 1))}>
            Suivante
            <ChevronRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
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
            data-testid="quiz-submit"
          >
            {submitting ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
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
 * MODULE — JEU DE RÔLE
 * ------------------------------------------------------------------ */

/**
 * Situations proposées pour le jeu de rôle.
 *
 * Le contenu pédagogique ne vit pas dans l'interface : ce sont des SITUATIONS
 * de travail plausibles, que l'agent peut remplacer par la sienne. Elles
 * servent de point de départ, pas de scénario imposé.
 */
const ROLEPLAY_SCENARIOS: Record<string, string[]> = {
  'm1-preparation': [
    'Préparer ma cible : douze prospects, je dois choisir par qui commencer.',
    'Préparer mes arguments : j’ai le script, mais pas mes chiffres.',
    'Reprendre un dossier interrompu depuis la veille.',
  ],
  'm2-ouverture': [
    'La ligne est mauvaise : je me présente et je cadre l’appel en vingt secondes.',
    'Le prospect répond « c’est pas pour moi » dès le départ.',
    'J’atteins la bonne interlocutrice dès la première phrase.',
  ],
  'm3-decouverte': [
    'Le prospect a un site mais ne répond plus aux e-mails.',
    'Le prospect n’a pas de site : je lui fais réaliser ce que cela coûte.',
    'Le prospect est pressé : je reformule pour obtenir une vraie réponse.',
  ],
  'm4-argumentation': [
    'Le prospect compare avec un concurrent moins cher.',
    'Le prospect demande des références d’un client comparable.',
    'Le prospect veut un exemple concret avant de se décider.',
  ],
  'm5-objections': [
    '« C’est trop cher » : je traite le prix sans le contourner.',
    '« J’ai déjà un prestataire » : je creuse ce qui ne va pas.',
    '« Je dois en parler à mon associé » : je garde le fil de l’échange.',
  ],
  'm6-closing-suivi': [
    'Le prospect est d’accord sur le principe mais ne fixe aucune date.',
    'Le prospect demande un devis écrit : je décris la suite.',
    'Rendez-vous fixé : je prépare le compte rendu et la relance.',
  ],
  'm7-conformite': [
    'Le prospect me demande qui je suis et d’où viennent mes données.',
    'Le prospect refuse de donner son numéro : je n’insiste pas.',
    'Un prospect figure en « ne pas appeler » : je ne l’appelle pas.',
  ],
};

const GENERIC_SCENARIOS: string[] = [
  'Un appel de découverte difficile, avec un prospect qui répond à peine.',
  'Une objection que je n’ai pas l’habitude de traiter.',
  'Un prospect intéressé mais pas encore prêt à décider.',
];

export interface RoleplaySubmitInput {
  scenario: string;
  script: string;
}

/**
 * Le bloc « jeu de rôle » : une situation, mes notes, envoi à l'encadrant.
 *
 * Le circuit est court et lisible : choisir (ou écrire) une situation, dire ce
 * que j’ai dit, envoyer. L’encadrant relit et publie — c'est son retour qui
 * compte pour la certification.
 */
export function RoleplayPanel({
  moduleKey,
  moduleTitle,
  roleplays,
  onSubmit,
  submitting,
  error,
}: {
  moduleKey: string;
  moduleTitle: string;
  roleplays: TrainingRoleplay[];
  onSubmit: (input: RoleplaySubmitInput) => void;
  submitting: boolean;
  error: string | null;
}) {
  const scenarios = ROLEPLAY_SCENARIOS[moduleKey] ?? GENERIC_SCENARIOS;
  const [scenario, setScenario] = useState(scenarios[0] ?? '');
  const [custom, setCustom] = useState('');
  const [notes, setNotes] = useState('');

  const effectiveScenario = scenario === '__custom__' ? custom.trim() : scenario;
  const canSubmit = effectiveScenario.length > 0 && notes.trim().length > 0;

  return (
    <div className="space-y-4" data-testid="roleplay-panel">
      <div>
        <label htmlFor="roleplay-scenario" className="text-sm font-medium">
          Situation de jeu de rôle
        </label>
        <select
          id="roleplay-scenario"
          value={scenario}
          onChange={(event) => setScenario(event.target.value)}
          className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        >
          {scenarios.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
          <option value="__custom__">Autre situation…</option>
        </select>
        {scenario === '__custom__' && (
          <textarea
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            rows={3}
            placeholder="Décrivez la situation que vous voulez travailler"
            className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            data-testid="roleplay-custom-scenario"
          />
        )}
      </div>

      <div>
        <label htmlFor="roleplay-notes" className="text-sm font-medium">
          Vos notes : ce que vous avez dit et comment
        </label>
        <textarea
          id="roleplay-notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          rows={5}
          placeholder="Votre accroche, vos arguments, ce qui a fonctionné ou non…"
          className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          data-testid="roleplay-notes"
        />
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive" data-testid="roleplay-error">
          {error}
        </p>
      )}

      <Button
        disabled={!canSubmit || submitting}
        onClick={() => onSubmit({ scenario: effectiveScenario, script: notes.trim() })}
        data-testid="roleplay-submit"
      >
        {submitting ? (
          <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <Send className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        )}
        Envoyer pour relecture
      </Button>

      {roleplays.length > 0 && (
        <div>
          <p className="text-sm font-medium">Vos jeux de rôle</p>
          <ul className="mt-2 space-y-2" data-testid="roleplay-list">
            {roleplays.map((roleplay) => (
              <li key={roleplay.id} className="rounded-lg border border-border bg-card p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 text-sm">{roleplay.scenario}</p>
                  <Badge
                    variant={
                      roleplay.status === 'published'
                        ? 'success'
                        : roleplay.status === 'submitted'
                          ? 'info'
                          : 'outline'
                    }
                  >
                    {roleplay.status === 'published'
                      ? 'Relu'
                      : roleplay.status === 'submitted'
                        ? 'Envoyé'
                        : 'Brouillon'}
                  </Badge>
                </div>
                {roleplay.script && (
                  <p className="mt-1 whitespace-pre-line text-sm text-muted-foreground">{roleplay.script}</p>
                )}
                {roleplay.status === 'published' && roleplay.feedback && (
                  <p className="mt-2 rounded-md bg-success/10 p-2 text-sm" data-testid="roleplay-feedback">
                    <span className="font-medium">Retour de l’encadrant : </span>
                    {roleplay.feedback}
                    {roleplay.score !== null ? ` (${roleplay.score} %)` : ''}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        {moduleTitle} — un jeu de rôle relu par l’encadrant compte pour la certification N1.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * MODULE — VUE D'ENSEMBLE
 * ------------------------------------------------------------------ */

/** L'écran d'un module : contenu, quiz, jeu de rôle. */
export function AcademyModuleView({
  detail,
  loading,
  error,
  busyLessonId,
  quizResult,
  quizError,
  quizSubmitting,
  roleplayError,
  roleplaySubmitting,
  onBack,
  onMarkLesson,
  onSubmitQuiz,
  onRetryQuiz,
  onSubmitRoleplay,
}: {
  detail: TrainingModuleDetail | null;
  loading: boolean;
  error: string | null;
  busyLessonId: number | null;
  quizResult: TrainingAttemptResult | null;
  quizError: string | null;
  quizSubmitting: boolean;
  roleplayError: string | null;
  roleplaySubmitting: boolean;
  onBack: () => void;
  onMarkLesson: (lessonId: number) => void;
  onSubmitQuiz: (answers: Array<{ questionKey: string; selectedIndex: number }>) => void;
  onRetryQuiz: () => void;
  onSubmitRoleplay: (input: RoleplaySubmitInput) => void;
}) {
  if (loading && !detail) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="module-loading">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Chargement du module…
      </p>
    );
  }

  if (error && !detail) {
    return (
      <Card data-testid="module-error">
        <CardHeader>
          <CardTitle className="text-base">Module indisponible</CardTitle>
          <CardDescription>{error}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" size="sm" onClick={onBack}>
            <ArrowLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            Retour au parcours
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!detail) return null;

  return (
    <div className="space-y-6" data-testid="academy-module">
      <div>
        <Button variant="ghost" size="sm" onClick={onBack} data-testid="module-back">
          <ArrowLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          Retour au parcours
        </Button>
        <h1 className="mt-2 text-2xl font-bold">{detail.module.title}</h1>
        <p className="text-sm text-muted-foreground">{detail.module.objective}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {detail.module.durationMinutes} min · {detail.progress.lessonsCompleted} /{' '}
          {detail.progress.lessonsTotal} leçons terminées
        </p>
        <TrainingProgressBar
          className="mt-2 max-w-md"
          percent={detail.progress.percent}
          label={`Progression du module ${detail.module.title} : ${detail.progress.percent} %`}
        />
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <BookOpen className="h-4 w-4 text-primary" aria-hidden="true" />
            Contenu du module
          </CardTitle>
        </CardHeader>
        <CardContent>
          <LessonList
            lessons={detail.lessons}
            onMarkLesson={onMarkLesson}
            busyLessonId={busyLessonId}
          />
        </CardContent>
      </Card>

      {detail.quiz && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
              {detail.quiz.title}
            </CardTitle>
            <CardDescription>
              {detail.quiz.questionCount} questions · score de passage {detail.quiz.passingScore} %
              {detail.quizResult?.attempts
                ? ` · ${detail.quizResult.attempts} tentative${detail.quizResult.attempts > 1 ? 's' : ''}`
                : ''}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <QuizPanel
              quiz={detail.quiz}
              result={quizResult}
              onSubmit={onSubmitQuiz}
              onRetry={onRetryQuiz}
              submitting={quizSubmitting}
              error={quizError}
              attemptsRemaining={detail.quizResult?.attemptsRemaining ?? null}
              bestScore={detail.quizResult?.bestScore ?? null}
            />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <MessageSquare className="h-4 w-4 text-primary" aria-hidden="true" />
            Jeu de rôle
          </CardTitle>
          <CardDescription>
            Rejouez une situation, écrivez ce que vous dites, l’encadrant vous répond.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RoleplayPanel
            moduleKey={detail.module.key}
            moduleTitle={detail.module.title}
            roleplays={detail.roleplays}
            onSubmit={onSubmitRoleplay}
            submitting={roleplaySubmitting}
            error={roleplayError}
          />
        </CardContent>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * CONTENEUR
 * ------------------------------------------------------------------ */

/** Message d'erreur lisible, quelle que soit l'erreur reçue. */
function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Une erreur est survenue.';
}

/**
 * L'ACADÉMIE — le conteneur.
 *
 * Il charge le catalogue, ouvre un module, et relaie les actions (terminer
 * une leçon, passer le quiz, envoyer un jeu de rôle) vers l'API. Toute la
 * mise en page vit dans les composants purs au-dessus.
 *
 * Le module ouvert est porté par l'URL (`?module=<clé>`) : le lien est
 * partageable, et le retour arrière du navigateur ramène au catalogue.
 */
export function LegacyAcademyPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const moduleKey = searchParams.get('module');

  const [catalog, setCatalog] = useState<TrainingCatalog | null>(null);
  const [detail, setDetail] = useState<TrainingModuleDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busyLessonId, setBusyLessonId] = useState<number | null>(null);
  const [quizResult, setQuizResult] = useState<TrainingAttemptResult | null>(null);
  const [quizError, setQuizError] = useState<string | null>(null);
  const [quizSubmitting, setQuizSubmitting] = useState(false);
  const [roleplayError, setRoleplayError] = useState<string | null>(null);
  const [roleplaySubmitting, setRoleplaySubmitting] = useState(false);
  const [gateMissing, setGateMissing] = useState<TrainingRequirement[] | null>(null);

  const loadCatalog = useCallback(async () => {
    try {
      const data = await api.training.catalog();
      setCatalog(data);
      setError(null);
    } catch (err) {
      if (isTrainingRequiredError(err)) {
        // Refus métier « formation requise » : ce n'est pas une panne.
        setGateMissing(trainingRequiredMissing(err));
        setError(null);
        return;
      }
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadModule = useCallback(async (key: string) => {
    setDetailLoading(true);
    try {
      const data = await api.training.module(key);
      setDetail(data);
      setDetailError(null);
    } catch (err) {
      if (isTrainingRequiredError(err)) {
        // Refus métier « formation requise » : on affiche l'état lisible,
        // pas une erreur.
        setGateMissing(trainingRequiredMissing(err));
        setDetailError(null);
        return;
      }
      setDetailError(errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    if (!moduleKey) {
      setDetail(null);
      setQuizResult(null);
      return;
    }
    setQuizResult(null);
    setQuizError(null);
    void loadModule(moduleKey);
  }, [moduleKey, loadModule]);

  const openModule = useCallback((key: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('module', key);
      return next;
    });
  }, [setSearchParams]);

  const backToCatalog = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('module');
      return next;
    });
  }, [setSearchParams]);

  const markLesson = useCallback(
    async (lessonId: number) => {
      setBusyLessonId(lessonId);
      setDetailError(null);
      try {
        await api.training.markLesson(lessonId, 'completed');
        if (moduleKey) await loadModule(moduleKey);
        await loadCatalog();
      } catch (err) {
        setDetailError(errorMessage(err));
      } finally {
        setBusyLessonId(null);
      }
    },
    [loadCatalog, loadModule, moduleKey],
  );

  const submitQuiz = useCallback(
    async (answers: Array<{ questionKey: string; selectedIndex: number }>) => {
      if (!detail?.quiz) return;
      setQuizSubmitting(true);
      setQuizError(null);
      try {
        const result = await api.training.attemptQuiz(detail.quiz.id, answers);
        setQuizResult(result);
        // Le module est rechargé aussi : l'en-tête du quiz annonce le nombre
        // de tentatives, il doit rester vrai juste après une tentative.
        if (moduleKey) await loadModule(moduleKey);
        await loadCatalog();
      } catch (err) {
        setQuizError(errorMessage(err));
      } finally {
        setQuizSubmitting(false);
      }
    },
    [detail, loadCatalog, loadModule, moduleKey],
  );

  const submitRoleplay = useCallback(
    async (input: RoleplaySubmitInput) => {
      if (!moduleKey) return;
      setRoleplaySubmitting(true);
      setRoleplayError(null);
      try {
        await api.training.createRoleplay({
          moduleKey,
          scenario: input.scenario,
          script: input.script,
          status: 'submitted',
        });
        await loadModule(moduleKey);
        await loadCatalog();
      } catch (err) {
        setRoleplayError(errorMessage(err));
      } finally {
        setRoleplaySubmitting(false);
      }
    },
    [loadCatalog, loadModule, moduleKey],
  );

  const header = useMemo(
    () => (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <GraduationCap className="h-3.5 w-3.5" aria-hidden="true" />
          Académie
        </span>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1">
          <Headphones className="h-3.5 w-3.5" aria-hidden="true" />
          <Link to={TRAINING_RETURNS_PATH} className="hover:text-primary">
            Mes retours
          </Link>
        </span>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1">
          <PhoneCall className="h-3.5 w-3.5" aria-hidden="true" />
          <Link to={AGENT_PHONING_PATH} className="hover:text-primary">
            Poste d’appel
          </Link>
        </span>
      </div>
    ),
    [],
  );

  if (gateMissing) {
    return (
      <div className="space-y-4" data-testid="academy-gate">
        {header}
        <TrainingRequiredBanner missing={gateMissing} />
      </div>
    );
  }

  if (moduleKey) {
    return (
      <div className="space-y-4">
        {header}
        <AcademyModuleView
          detail={detail}
          loading={detailLoading}
          error={detailError}
          busyLessonId={busyLessonId}
          quizResult={quizResult}
          quizError={quizError}
          quizSubmitting={quizSubmitting}
          roleplayError={roleplayError}
          roleplaySubmitting={roleplaySubmitting}
          onBack={backToCatalog}
          onMarkLesson={markLesson}
          onSubmitQuiz={submitQuiz}
          onRetryQuiz={() => setQuizResult(null)}
          onSubmitRoleplay={submitRoleplay}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {header}
      <AcademyCatalogView
        catalog={catalog}
        loading={loading}
        error={error}
        onOpenModule={openModule}
      />
    </div>
  );
}
