import React from 'react';
import { Link } from 'react-router-dom';
import { Compass, Lock } from 'lucide-react';
import { useOnboarding } from './context';
import { onboardingStep, onboardingStepNumber, ONBOARDING_TOTAL } from '../../lib/onboardingSteps';

/**
 * Porte du poste d'appel tant que le cœur de la prise en main n'est pas fait.
 *
 * Le mode démo et la visite restent accessibles : cette porte ne s'affiche que
 * lorsque le parcours est en pause ou abandonné. Un agent qui n'a jamais
 * ouvert la visite n'est pas bloqué ici : la carte d'Aujourd'hui l'oriente
 * d'abord.
 */
export function OnboardingGate() {
  const { state } = useOnboarding();
  if (!state) return null;

  const step = onboardingStep(state.currentStep);
  const number = step ? onboardingStepNumber(step.key) : 1;

  return (
    <div className="mx-auto max-w-xl py-10">
      <div className="rounded-xl border border-primary/25 bg-card p-6 shadow-card">
        <div className="flex items-center gap-2 text-primary">
          <Lock className="h-4 w-4" aria-hidden="true" />
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em]">Poste d’appel verrouillé</p>
        </div>
        <h1 className="mt-2 font-display text-xl font-semibold tracking-[-0.02em]">
          Terminez d’abord la prise en main
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Le poste s’ouvrira après les étapes de découverte de l’outil. Vous en êtes à
          l’étape {number} sur {ONBOARDING_TOTAL} : {step?.title ?? 'la visite guidée'}.
        </p>
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary" style={{ width: `${state.progress.percent}%` }} />
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link
            to={step?.href ?? '/today'}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
          >
            <Compass className="h-4 w-4" aria-hidden="true" />
            Reprendre la prise en main
          </Link>
          <Link
            to="/today"
            className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-sm hover:bg-accent"
          >
            Retour à Ma journée
          </Link>
        </div>
      </div>
    </div>
  );
}
