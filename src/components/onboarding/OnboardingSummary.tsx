import React from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Compass, Play } from 'lucide-react';
import { useOnboarding } from './context';
import { onboardingStep, onboardingStepNumber, ONBOARDING_TOTAL } from '../../lib/onboardingSteps';

/**
 * Résumé de la prise en main dans Réglages.
 *
 * Le parcours se pilote depuis l'orchestrateur et la carte d'Aujourd'hui ; ici
 * on ne garde qu'un état lisible et un bouton pour reprendre. Aucun bouton
 * « Réinitialiser » pour l'agent : la remise à zéro est une action d'admin.
 */
export function OnboardingSummary() {
  const { state, loading, resume } = useOnboarding();
  if (loading || !state) return null;

  const step = onboardingStep(state.currentStep);
  const complete = state.status === 'completed';
  const number = step ? onboardingStepNumber(step.key) : ONBOARDING_TOTAL;

  return (
    <section id="settings-onboarding" aria-labelledby="settings-onboarding-heading" className="space-y-4">
      <div>
        <h2 id="settings-onboarding-heading" className="text-lg font-semibold">
          Prise en main
        </h2>
        <p className="text-sm text-muted-foreground">
          Découvrir l’outil écran par écran : où tout se trouve et où cliquer.
        </p>
      </div>

      <div className="rounded-lg border border-border bg-card p-4 shadow-card">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-primary" aria-hidden="true" />
            <p className="text-sm font-medium">{complete ? 'Prise en main terminée' : `Étape ${number} sur ${ONBOARDING_TOTAL}`}</p>
          </div>
          <span className="text-sm font-semibold tabular-nums text-muted-foreground">{state.progress.percent} %</span>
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

        {complete ? (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-success">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            Toutes les étapes sont faites. L’admin a été informé.
          </p>
        ) : (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Link
              to={step?.href ?? '/today'}
              onClick={() => {
                if (state.status === 'paused') void resume();
              }}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              {state.status === 'paused' ? 'Reprendre' : 'Continuer'}
            </Link>
            <span className="text-xs text-muted-foreground">
              {step ? step.title : ''}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
