import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Compass, Play } from 'lucide-react';
import { useOnboarding } from './context';
import { onboardingStep, onboardingStepNumber, ONBOARDING_TOTAL } from '../../lib/onboardingSteps';

/**
 * Carte « Prise en main » d'Aujourd'hui.
 *
 * Elle lit l'état serveur via le contexte global. Elle ne monte aucune visite :
 * c'est l'orchestrateur du shell qui affiche le spotlight. Cliquer sur
 * « Continuer » ouvre simplement la route de l'étape courante.
 */
export function OnboardingCard() {
  const { state, loading, resume } = useOnboarding();
  if (loading || !state || state.status === 'completed') return null;

  const step = onboardingStep(state.currentStep);
  if (!step) return null;
  const number = onboardingStepNumber(step.key);
  const paused = state.status === 'paused';

  return (
    <section
      data-testid="onboarding-card"
      aria-labelledby="onboarding-card-title"
      className="rounded-lg border border-primary/25 bg-card p-card shadow-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-primary">Prise en main</p>
          <h2 id="onboarding-card-title" className="mt-1 font-display text-base font-semibold tracking-[-0.02em]">
            {state.progress.completed} sur {ONBOARDING_TOTAL} étapes
          </h2>
        </div>
        <span className="shrink-0 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-foreground">
          {number} / {ONBOARDING_TOTAL}
        </span>
      </div>

      <div
        role="progressbar"
        aria-label="Progression de la prise en main"
        aria-valuemin={0}
        aria-valuemax={state.progress.total}
        aria-valuenow={state.progress.completed}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-primary" style={{ width: `${state.progress.percent}%` }} />
      </div>

      <div className="mt-3 flex items-start gap-2">
        <Compass className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-medium">{step.title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{step.where}</p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Link
          to={step.href}
          onClick={() => {
            if (paused) void resume();
          }}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
        >
          <Play className="h-4 w-4" aria-hidden="true" />
          {paused ? 'Reprendre' : 'Continuer'}
        </Link>
        <Link
          to="/onboarding/demo"
          className="inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          Revoir la démonstration
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
        <Link
          to="/regles-portefeuille"
          className="inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          Règles de portefeuille
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      </div>

      {state.coreComplete && (
        <p className="mt-3 flex items-center gap-1.5 text-[11px] text-success">
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          Le cœur de la prise en main est terminé.
        </p>
      )}
    </section>
  );
}
