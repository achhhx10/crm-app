import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  GraduationCap,
  Loader2,
  RotateCcw,
  Send,
  ShieldAlert,
  Timer,
  XCircle,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import type {
  TrainingV2Exam,
  TrainingV2ExamAttempt,
  TrainingV2ExamAttemptInput,
  TrainingV2ExamComposition,
} from '../../lib/api';
import { cn } from '../../lib/utils';
import { MarkdownContent } from './AcademyV2Markdown';
import {
  AcademyV2ErrorBanner,
  AcademyV2ProgressBar,
} from './AcademyV2Shared';

/**
 * EXAMEN FINAL A/B.
 *
 * L'écran de composition est COMPLET : volumes, durée, seuil, parties,
 * tentatives et meilleure note viennent de l'API. Le runner reçoit le plan
 * depuis `GET /training/v2/exams/:variantId` ou `POST .../start` : ids et
 * énoncés sont fournis par le serveur, sans aucun corrigé. Aucun adaptateur
 * ne recompose l'épreuve côté client.
 */

export interface ExamPlan {
  questions: Array<{ key: string; prompt: string; options: string[] }>;
  openAnswers: Array<{ key: string; prompt: string; maxScore: number }>;
  decisions: Array<{ key: string; context: string; options: string[] }>;
  simulations: Array<{ key: string; title: string; scenario: string; maxScore: number }>;
}

type ExamStep =
  | { kind: 'mcq'; key: string; prompt: string; options: string[] }
  | { kind: 'open'; key: string; prompt: string; maxScore: number }
  | { kind: 'decision'; key: string; context: string; options: string[] }
  | { kind: 'simulation'; key: string; title: string; scenario: string; maxScore: number };

const STEP_LABELS: Record<ExamStep['kind'], string> = {
  mcq: 'QCM',
  open: 'Réponse ouverte',
  decision: 'Cas décisionnel',
  simulation: 'Simulation',
};

/** Le plan de l'épreuve, concaténé dans l'ordre : QCM, ouvertes, décisions, simulations. */
export function examSteps(plan: ExamPlan): ExamStep[] {
  return [
    ...plan.questions.map<ExamStep>((item) => ({ kind: 'mcq', ...item })),
    ...plan.openAnswers.map<ExamStep>((item) => ({ kind: 'open', ...item })),
    ...plan.decisions.map<ExamStep>((item) => ({ kind: 'decision', ...item })),
    ...plan.simulations.map<ExamStep>((item) => ({ kind: 'simulation', ...item })),
  ];
}

/**
 * Traduit la composition SERVEUR en plan d'affichage. Ce n'est pas une
 * recomposition : les clés et les énoncés viennent tous de l'API, dans l'ordre
 * exact de la variante publiée.
 */
export function examPlanFromComposition(
  composition: TrainingV2ExamComposition,
): ExamPlan {
  return {
    questions: composition.questions.map((item) => ({
      key: item.key,
      prompt: item.prompt,
      options: item.options,
    })),
    openAnswers: composition.openAnswers.map((item) => ({
      key: item.key,
      prompt: item.prompt,
      maxScore: item.maxScore,
    })),
    decisions: composition.decisions.map((item) => ({
      key: item.key,
      context: item.context,
      options: item.options,
    })),
    simulations: composition.simulations.map((item) => ({
      key: item.key,
      title: item.title,
      scenario: item.scenario,
      maxScore: item.maxScore,
    })),
  };
}

function compositionLine(exam: TrainingV2Exam): string {
  const counts = exam.composition.counts;
  return `${counts.mcq} QCM · ${counts.open} réponse${counts.open > 1 ? 's' : ''} ouverte${counts.open > 1 ? 's' : ''} · ${counts.decision} cas décisionnel${counts.decision > 1 ? 's' : ''} · ${counts.simulation} simulation${counts.simulation > 1 ? 's' : ''}`;
}

/** Le résultat d'une tentative : provisoire tant que l'humain n'a pas noté. */
export function AcademyV2ExamResult({ result }: { result: TrainingV2ExamAttempt }) {
  return (
    <div className="space-y-4" data-testid="academy-v2-exam-result">
      <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border bg-muted/20 p-4">
        <p className="text-3xl font-bold tabular-nums">{result.score} %</p>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
            {result.pendingReview ? (
              <Badge variant="warning">Résultat provisoire</Badge>
            ) : result.passed ? (
              <Badge variant="success">Examen réussi</Badge>
            ) : (
              <Badge variant="destructive">Examen à repasser</Badge>
            )}
            <span className="text-xs font-normal text-muted-foreground">
              Seuil {result.passingScore} % · variante {result.variant}
            </span>
          </div>
          {result.pendingReview && (
            <p className="mt-1 text-sm text-muted-foreground" data-testid="academy-v2-exam-provisional">
              Le score est provisoire : {result.sections.openAnswers.pending} réponse
              {result.sections.openAnswers.pending > 1 ? 's' : ''} ouverte
              {result.sections.openAnswers.pending > 1 ? 's' : ''} et{' '}
              {result.sections.simulations.pending} simulation
              {result.sections.simulations.pending > 1 ? 's' : ''} attendent une notation humaine. La note
              finale sera recomposée après correction.
            </p>
          )}
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <dt className="text-xs text-muted-foreground">QCM</dt>
          <dd className="mt-0.5 font-semibold tabular-nums">
            {result.sections.mcq.correct} / {result.sections.mcq.total}
          </dd>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <dt className="text-xs text-muted-foreground">Décisions</dt>
          <dd className="mt-0.5 font-semibold tabular-nums">
            {result.sections.decisions.correct} / {result.sections.decisions.total}
          </dd>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <dt className="text-xs text-muted-foreground">Ouvertes</dt>
          <dd className="mt-0.5 font-semibold tabular-nums">
            {result.sections.openAnswers.pending} en attente
          </dd>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <dt className="text-xs text-muted-foreground">Simulations</dt>
          <dd className="mt-0.5 font-semibold tabular-nums">
            {result.sections.simulations.pending} en attente
          </dd>
        </div>
      </dl>

      <ul className="space-y-2">
        {result.results.map((item) => (
          <li
            key={item.questionKey}
            className={cn(
              'flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm',
              item.pendingReview
                ? 'border-warning/40 bg-warning/5'
                : item.correct
                  ? 'border-success/40 bg-success/5'
                  : 'border-destructive/40 bg-destructive/5',
            )}
          >
            {item.pendingReview ? (
              <Clock className="h-4 w-4 text-warning" aria-hidden="true" />
            ) : item.correct ? (
              <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" />
            ) : (
              <XCircle className="h-4 w-4 text-destructive" aria-hidden="true" />
            )}
            <span className="font-medium">{item.questionKey}</span>
            <span className="text-muted-foreground">
              {item.pendingReview ? 'En attente de notation humaine' : item.correct ? 'Correct' : 'Incorrect'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * L'écran d'un examen : composition, seuil, état des tentatives.
 *
 * `plan` vient de la composition renvoyée par le serveur. S'il est `null`
 * après un échec de chargement, l'écran explique le blocage au lieu de
 * proposer un départ qui soumettrait une épreuve vide.
 */
export function AcademyV2ExamPanel({
  exam,
  plan,
  started,
  planLoading = false,
  planError = null,
  result,
  submitting,
  error,
  onBack,
  onStart,
  onCancel,
  onSubmit,
  onRetry,
  onRetryExam,
  onRetryPlan,
}: {
  exam: TrainingV2Exam;
  plan: ExamPlan | null;
  started: boolean;
  planLoading?: boolean;
  planError?: string | null;
  result: TrainingV2ExamAttempt | null;
  submitting: boolean;
  error: string | null;
  onBack: () => void;
  onStart: () => void;
  onCancel: () => void;
  onSubmit: (input: TrainingV2ExamAttemptInput) => void;
  onRetry?: () => void;
  onRetryExam?: () => void;
  onRetryPlan?: () => void;
}) {
  if (started && planLoading) {
    return (
      <div className="space-y-4" data-testid="academy-v2-exam-preparing" aria-busy="true">
        <Button variant="ghost" size="sm" onClick={onCancel} className="min-h-[44px]">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Annuler
        </Button>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Préparation de l’épreuve…
        </div>
        <div className="h-48 animate-pulse rounded-lg border border-border/40 bg-muted/60" />
      </div>
    );
  }

  if (started && plan) {
    return (
      <AcademyV2ExamRunner
        exam={exam}
        plan={plan}
        result={result}
        submitting={submitting}
        error={error}
        onCancel={onCancel}
        onSubmit={onSubmit}
      />
    );
  }

  if (started && !plan) {
    return (
      <div className="space-y-4" data-testid="academy-v2-exam-unavailable">
        <Button variant="ghost" size="sm" onClick={onCancel} className="min-h-[44px]">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Retour à la composition
        </Button>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldAlert className="h-4 w-4 text-warning" aria-hidden="true" />
              Épreuve indisponible dans cette version
            </CardTitle>
            <CardDescription>
              {planError ??
                'La composition de l’épreuve n’a pas pu être chargée depuis le serveur.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Aucune réponse ne peut être composée sans risquer un score faux. Votre progression, votre
              seuil et vos tentatives déjà enregistrées sont conservés. Prévenez votre encadrant.
            </p>
            {error && <AcademyV2ErrorBanner message={error} onRetry={onRetryExam} scope="exam" />}
            <div className="flex flex-wrap gap-2">
              {onRetryPlan && (
                <Button variant="outline" onClick={onRetryPlan} className="min-h-[44px]">
                  <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
                  Réessayer
                </Button>
              )}
              <Button variant="outline" onClick={onCancel} className="min-h-[44px]">
                Revenir à la composition
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="academy-v2-exam-panel">
      <Button variant="ghost" size="sm" onClick={onBack} className="min-h-[44px]">
        <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
        Retour au parcours
      </Button>

      {error && <AcademyV2ErrorBanner message={error} onRetry={onRetry} scope="exam" />}

      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">{exam.title}</h1>
          <Badge variant="info">Variante {exam.variant}</Badge>
          {exam.passed ? (
            <Badge variant="success">Réussi</Badge>
          ) : exam.attempts > 0 ? (
            <Badge variant="warning">Tentative enregistrée</Badge>
          ) : (
            <Badge variant="outline">Non passé</Badge>
          )}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Seuil de réussite : {exam.passingScore} % · {exam.attempts} tentative
          {exam.attempts > 1 ? 's' : ''}
          {exam.bestScore !== null ? ` · meilleure note ${exam.bestScore} %` : ''}
        </p>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
            Composition de l’épreuve
          </CardTitle>
          <CardDescription>{compositionLine(exam)}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: 'QCM', value: exam.composition.counts.mcq },
              { label: 'Ouvertes', value: exam.composition.counts.open },
              { label: 'Décisions', value: exam.composition.counts.decision },
              { label: 'Simulations', value: exam.composition.counts.simulation },
            ].map((item) => (
              <div key={item.label} className="rounded-lg border border-border bg-muted/20 p-3">
                <dt className="text-xs text-muted-foreground">{item.label}</dt>
                <dd className="mt-0.5 text-lg font-semibold tabular-nums">{item.value}</dd>
              </div>
            ))}
          </dl>

          {exam.composition.estimatedMinutes !== null && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Timer className="h-4 w-4" aria-hidden="true" />
              Durée estimée : {exam.composition.estimatedMinutes} minutes
            </p>
          )}

          {exam.composition.parts.length > 0 && (
            <div>
              <p className="text-sm font-medium">Parties</p>
              <ul className="mt-1 space-y-1">
                {exam.composition.parts.map((part) => (
                  <li key={part.name} className="flex items-center justify-between gap-2 text-sm">
                    <span className="capitalize text-muted-foreground">{part.name}</span>
                    <span className="tabular-nums">{part.timeMinutes} min</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {exam.composition.criticalComplianceMustPass && (
            <p className="rounded-md border border-warning/40 bg-warning/5 p-3 text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Conformité critique :</span> les questions
              critiques doivent être réussies pour valider l’examen.
            </p>
          )}

          <div className="rounded-md border border-border bg-muted/20 p-3 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Résultat provisoire</p>
            <p className="mt-1">
              Les réponses ouvertes et les simulations sont notées par un encadrant. Après envoi, le score
              affiché reste provisoire jusqu’à la notation humaine ; il est alors recomposé
              automatiquement.
            </p>
          </div>

          <Button onClick={onStart} className="min-h-[44px]" data-testid="academy-v2-exam-start">
            <Send className="mr-1 h-4 w-4" aria-hidden="true" />
            Commencer l’examen
          </Button>
          <p className="text-xs text-muted-foreground">
            Les questions ne sont affichées qu’au départ de l’épreuve. Un résultat reste provisoire
            jusqu’à la notation des productions humaines.
          </p>
        </CardContent>
      </Card>

      {result && <AcademyV2ExamResult result={result} />}
    </div>
  );
}

/**
 * Le runner de l'épreuve : une question à la fois, progression visible,
 * soumission unique à la fin. Il ne connaît ni l'API ni les corrigés.
 */
export function AcademyV2ExamRunner({
  exam,
  plan,
  result,
  submitting,
  error,
  onCancel,
  onSubmit,
}: {
  exam: TrainingV2Exam;
  plan: ExamPlan;
  result: TrainingV2ExamAttempt | null;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (input: TrainingV2ExamAttemptInput) => void;
}) {
  const steps = useMemo(() => examSteps(plan), [plan]);
  const [index, setIndex] = useState(0);
  const [mcq, setMcq] = useState<Record<string, number>>({});
  const [decisions, setDecisions] = useState<Record<string, { selectedIndex: number; justification: string }>>({});
  const [opens, setOpens] = useState<Record<string, string>>({});
  const [simulations, setSimulations] = useState<Record<string, string>>({});

  if (result) {
    return (
      <div className="space-y-4">
        <AcademyV2ExamResult result={result} />
        <Button variant="outline" onClick={onCancel} className="min-h-[44px]">
          Retour au parcours
        </Button>
      </div>
    );
  }

  const current = steps[index];
  if (!current) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="academy-v2-exam-empty">
        Cet examen ne contient aucune question publiée.
      </p>
    );
  }

  const percent = Math.round(((index + 1) / steps.length) * 100);
  const answered =
    current.kind === 'mcq'
      ? mcq[current.key] !== undefined
      : current.kind === 'decision'
        ? decisions[current.key] !== undefined &&
          decisions[current.key].selectedIndex !== undefined &&
          decisions[current.key].justification.trim().length > 0
        : current.kind === 'open'
          ? Boolean(opens[current.key]?.trim())
          : Boolean(simulations[current.key]?.trim());

  const isLast = index === steps.length - 1;

  const submit = () => {
    onSubmit({
      mcq: Object.entries(mcq).map(([questionKey, selectedIndex]) => ({ questionKey, selectedIndex })),
      decisions: Object.entries(decisions).map(([questionKey, value]) => ({
        questionKey,
        selectedIndex: value.selectedIndex,
        justification: value.justification.trim(),
      })),
      openAnswers: Object.entries(opens)
        .filter(([, text]) => text.trim().length > 0)
        .map(([key, text]) => ({ key, text: text.trim() })),
      simulations: Object.entries(simulations)
        .filter(([, trace]) => trace.trim().length > 0)
        .map(([key, trace]) => ({ key, trace: trace.trim() })),
    });
  };

  return (
    <div className="space-y-4" data-testid="academy-v2-exam-runner">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel} className="min-h-[44px]">
          <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Quitter l’épreuve
        </Button>
        <p className="text-xs text-muted-foreground">
          {exam.title} · {STEP_LABELS[current.kind]} · {index + 1} / {steps.length}
        </p>
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>Progression dans l’examen</span>
          <span className="tabular-nums">{percent} %</span>
        </div>
        <AcademyV2ProgressBar percent={percent} label={`Progression dans l’examen : ${percent} %`} />
      </div>

      {error && <AcademyV2ErrorBanner message={error} scope="exam" />}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{STEP_LABELS[current.kind]}</CardTitle>
          <CardDescription>Seuil de réussite : {exam.passingScore} %</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {current.kind === 'mcq' && (
            <>
              <fieldset>
                <legend className="text-sm font-medium">{current.prompt}</legend>
                <div className="mt-2 space-y-2">
                  {current.options.map((option, optionIndex) => (
                    <label
                      key={`${current.key}-${optionIndex}`}
                      className={cn(
                        'flex min-h-[44px] cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm',
                        mcq[current.key] === optionIndex
                          ? 'border-primary bg-primary/5'
                          : 'border-border hover:bg-muted/40',
                      )}
                    >
                      <input
                        type="radio"
                        name={`exam-${current.key}`}
                        checked={mcq[current.key] === optionIndex}
                        onChange={() => setMcq((previous) => ({ ...previous, [current.key]: optionIndex }))}
                        className="mt-0.5 h-4 w-4"
                      />
                      <span>{option}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </>
          )}

          {current.kind === 'decision' && (
            <>
              <MarkdownContent text={current.context} />
              <fieldset>
                <legend className="text-sm font-medium">Votre décision</legend>
                <div className="mt-2 space-y-2">
                  {current.options.map((option, optionIndex) => (
                    <label
                      key={`${current.key}-${optionIndex}`}
                      className={cn(
                        'flex min-h-[44px] cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm',
                        decisions[current.key]?.selectedIndex === optionIndex
                          ? 'border-primary bg-primary/5'
                          : 'border-border hover:bg-muted/40',
                      )}
                    >
                      <input
                        type="radio"
                        name={`exam-decision-${current.key}`}
                        checked={decisions[current.key]?.selectedIndex === optionIndex}
                        onChange={() =>
                          setDecisions((previous) => ({
                            ...previous,
                            [current.key]: {
                              selectedIndex: optionIndex,
                              justification: previous[current.key]?.justification ?? '',
                            },
                          }))
                        }
                        className="mt-0.5 h-4 w-4"
                      />
                      <span>{option}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <label htmlFor={`exam-justification-${current.key}`} className="text-sm font-medium">
                Justification <span className="text-destructive">*</span>
              </label>
              <textarea
                id={`exam-justification-${current.key}`}
                value={decisions[current.key]?.justification ?? ''}
                onChange={(event) =>
                  setDecisions((previous) => ({
                    ...previous,
                    [current.key]: {
                      selectedIndex: previous[current.key]?.selectedIndex ?? -1,
                      justification: event.target.value.slice(0, 4000),
                    },
                  }))
                }
                rows={4}
                maxLength={4000}
                placeholder="Expliquez votre décision…"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
            </>
          )}

          {current.kind === 'open' && (
            <>
              <p className="text-sm font-medium">{current.prompt}</p>
              <label htmlFor={`exam-open-${current.key}`} className="text-sm font-medium">
                Votre réponse ({current.maxScore} points)
              </label>
              <textarea
                id={`exam-open-${current.key}`}
                value={opens[current.key] ?? ''}
                onChange={(event) =>
                  setOpens((previous) => ({ ...previous, [current.key]: event.target.value.slice(0, 4000) }))
                }
                rows={6}
                maxLength={4000}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
              <p className="text-right text-xs tabular-nums text-muted-foreground">
                {(opens[current.key] ?? '').length} / 4000 caractères
              </p>
            </>
          )}

          {current.kind === 'simulation' && (
            <>
              <p className="text-sm font-medium">{current.title}</p>
              <MarkdownContent text={current.scenario} />
              <label htmlFor={`exam-simulation-${current.key}`} className="text-sm font-medium">
                Votre trace ({current.maxScore} points)
              </label>
              <textarea
                id={`exam-simulation-${current.key}`}
                value={simulations[current.key] ?? ''}
                onChange={(event) =>
                  setSimulations((previous) => ({
                    ...previous,
                    [current.key]: event.target.value.slice(0, 4000),
                  }))
                }
                rows={6}
                maxLength={4000}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
              <p className="text-right text-xs tabular-nums text-muted-foreground">
                {(simulations[current.key] ?? '').length} / 4000 caractères
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          disabled={index === 0}
          onClick={() => setIndex((value) => Math.max(0, value - 1))}
          className="min-h-[44px]"
        >
          <ChevronLeft className="mr-1 h-4 w-4" aria-hidden="true" />
          Précédente
        </Button>
        {!isLast ? (
          <Button
            onClick={() => setIndex((value) => Math.min(steps.length - 1, value + 1))}
            disabled={!answered}
            className="min-h-[44px]"
          >
            Suivante
            <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            onClick={submit}
            disabled={!answered || submitting}
            className="min-h-[44px]"
            data-testid="academy-v2-exam-submit"
          >
            {submitting ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="mr-1 h-4 w-4" aria-hidden="true" />
            )}
            Envoyer l’examen
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          Répondez à chaque étape avant de passer à la suivante.
        </span>
      </div>
    </div>
  );
}

/** Bouton de reprise d'une épreuve déjà tentée (utile après une notation). */
export function AcademyV2ExamRetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="outline" onClick={onClick} className="min-h-[44px]">
      <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
      Repasser l’examen
      <ArrowRight className="ml-1 h-4 w-4" aria-hidden="true" />
    </Button>
  );
}
