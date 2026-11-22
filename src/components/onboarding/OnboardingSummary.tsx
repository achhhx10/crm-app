import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CheckCircle2, Compass, Play, RotateCcw } from 'lucide-react';
import { useOnboarding } from './context';
import { onboardingStep, onboardingStepNumber, ONBOARDING_TOTAL } from '../../lib/onboardingSteps';

/**
 * Résumé de la prise en main dans Réglages.
 *
 * Le parcours se pilote depuis l'orchestrateur et la carte d'Aujourd'hui ; ici
 * on garde un état lisible, un bouton pour reprendre et un bouton pour rejouer
 * la visite depuis le début. « Refaire » n'efface que SA progression :
 * réinitialiser celle d'un autre reste une action d'admin (`OnboardingTeamCard`).
 */
export function OnboardingSummary() {
  const { state, loading, resume, restart } = useOnboarding();
  const navigate = useNavigate();
  const [replaying, setReplaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (loading || !state) return null;

  const step = onboardingStep(state.currentStep);
  const complete = state.status === 'completed';
  const number = step ? onboardingStepNumber(step.key) : ONBOARDING_TOTAL;

  const replay = async () => {
    const confirmed = window.confirm(
      'Rejouer la prise en main depuis le début ? Votre progression actuelle sera effacée.',
    );
    if (!confirmed) return;
    setReplaying(true);
    setError(null);
    try {
      await restart();
      navigate('/today');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de relancer la prise en main');
    } finally {
      setReplaying(false);
    }
  };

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

        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <button
            type="button"
            onClick={() => void replay()}
            disabled={replaying}
            data-testid="onboarding-replay"
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm font-medium hover:bg-accent disabled:opacity-50"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            {replaying ? 'Relance…' : 'Refaire la prise en main'}
          </button>
          <span className="text-xs text-muted-foreground">
            Repart de l’étape 1 et efface votre progression. Vos prospects et vos ventes ne sont pas touchés.
          </span>
        </div>

        {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      </div>
    </section>
  );
}
