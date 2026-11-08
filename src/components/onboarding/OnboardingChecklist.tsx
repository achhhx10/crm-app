import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Check, Play } from 'lucide-react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from '../ui/focus';
import { GuidedTour } from './GuidedTour';
import {
  ONBOARDING_STEPS,
  isOnboardingComplete,
  onboardingProgress,
  requestTourReplay,
  setOnboardingStepCompleted,
  useOnboardingState,
  type OnboardingState,
  type OnboardingStepId,
} from './onboardingStore';

/**
 * CHECKLIST « PREMIERS PAS » — carte compacte pour l'écran Aujourd'hui.
 *
 * Elle ne bloque rien : pas de modale, pas de backdrop, pas de scroll forcé.
 * Elle disparaît dès que les quatre étapes sont faites ; la section Réglages
 * garde alors le seul accès à la visite et à la réinitialisation.
 *
 * Elle est réservée aux agents par construction : le parent décide de la
 * monter (P-1 sur `/today`), ce composant ne lit aucun rôle.
 */

export interface OnboardingChecklistViewProps {
  state: OnboardingState;
  onToggleStep: (id: OnboardingStepId, done: boolean) => void;
  onStartTour: () => void;
  className?: string;
}

export function OnboardingChecklistView({
  state,
  onToggleStep,
  onStartTour,
  className,
}: OnboardingChecklistViewProps) {
  // Tout est fait : la carte n'a plus de raison d'occuper l'écran.
  if (isOnboardingComplete(state)) return null;

  const progress = onboardingProgress(state);

  return (
    <section
      aria-labelledby="onboarding-checklist-title"
      data-testid="onboarding-checklist"
      className={cn('rounded-lg bg-card p-card shadow-card', className)}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-primary">
            Prise en main
          </p>
          <h2
            id="onboarding-checklist-title"
            className="mt-1 font-display text-base font-semibold tracking-[-0.02em]"
          >
            Vos premiers pas
          </h2>
        </div>
        <span
          className="shrink-0 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-foreground"
          aria-label={`Progression : ${progress.completed} sur ${progress.total} étapes terminées`}
        >
          {progress.completed} / {progress.total}
        </span>
      </div>

      <div
        role="progressbar"
        aria-label="Progression de la prise en main"
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.completed}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-200"
          style={{ width: `${progress.percent}%` }}
        />
      </div>

      <ul className="mt-2 divide-y divide-border/70">
        {ONBOARDING_STEPS.map((step) => {
          const done = state.completed[step.id];
          return (
            <li key={step.id} className="flex items-start gap-2 py-2.5">
              <input
                id={`onboarding-step-${step.id}`}
                type="checkbox"
                checked={done}
                onChange={(event) => onToggleStep(step.id, event.target.checked)}
                className={cn(
                  'mt-0.5 h-5 w-5 shrink-0 cursor-pointer rounded border-border accent-primary',
                  FOCUS_RING,
                )}
              />
              <div className="min-w-0 flex-1">
                <label
                  htmlFor={`onboarding-step-${step.id}`}
                  className={cn(
                    'cursor-pointer text-sm font-medium leading-5',
                    done && 'text-muted-foreground line-through',
                  )}
                >
                  {step.label}
                </label>
                <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
                  {step.description}
                </p>
              </div>

              {step.id === 'tour' ? (
                <button
                  type="button"
                  onClick={onStartTour}
                  aria-label="Rejouer la visite guidée"
                  title="Rejouer la visite guidée"
                  className={cn(
                    'inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                    FOCUS_RING,
                  )}
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : (
                <Link
                  to={step.href}
                  aria-label={`Ouvrir : ${step.label}`}
                  title={step.label}
                  className={cn(
                    'inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                    FOCUS_RING,
                  )}
                >
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              )}
            </li>
          );
        })}
      </ul>

      <p className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
        Cochez une étape quand elle est faite — la carte disparaît à la dernière.
      </p>
    </section>
  );
}

export interface OnboardingChecklistProps {
  className?: string;
}

/** Version connectée : lit l'état local et écrit chaque coche. */
export function OnboardingChecklist({ className }: OnboardingChecklistProps) {
  const state = useOnboardingState();

  return (
    <>
      <OnboardingChecklistView
        state={state}
        onToggleStep={(id, done) => {
          setOnboardingStepCompleted(id, done);
        }}
        onStartTour={requestTourReplay}
        className={className}
      />
      {/* La visite est livrée avec la checklist : P-1 n'a qu'un composant à
          monter sur Aujourd'hui pour que la première connexion soit couverte.
          Si les quatre étapes sont déjà faites, elle ne s'ouvre pas seule. */}
      <GuidedTour autoStart={!isOnboardingComplete(state)} />
    </>
  );
}
