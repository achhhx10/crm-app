import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Check, Circle, Compass, Play, RotateCcw } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { useAuth } from '../../lib/auth';
import { GuidedTour } from '../onboarding/GuidedTour';
import {
  ONBOARDING_STEPS,
  isOnboardingComplete,
  onboardingProgress,
  requestTourReplay,
  resetOnboarding,
  useOnboardingState,
  type OnboardingState,
} from '../onboarding/onboardingStore';

/**
 * SECTION « PRISE EN MAIN » DES RÉGLAGES.
 *
 * Elle existe pour deux raisons : rendre la progression consultable après la
 * disparition de la checklist d'Aujourd'hui, et offrir une relance de la
 * visite. Elle est réservée aux agents — un admin ou un manager n'a pas de
 * poste d'appel ni de file de prospects à découvrir.
 *
 * La visite est montée ICI avec `autoStart={false}` : la section ne déclenche
 * que la relance explicite. Le shell agent peut monter sa propre instance pour
 * la première connexion ; le conteneur de la visite garantit qu'une seule
 * répond à l'événement.
 */

export interface OnboardingSectionViewProps {
  state: OnboardingState;
  onReplayTour: () => void;
  onReset?: () => void;
  className?: string;
}

export function OnboardingSectionView({
  state,
  onReplayTour,
  onReset,
  className,
}: OnboardingSectionViewProps) {
  const progress = onboardingProgress(state);
  const complete = isOnboardingComplete(state);

  return (
    <section
      id="settings-onboarding"
      aria-labelledby="settings-onboarding-heading"
      className={cn('space-y-4', className)}
    >
      <div>
        <h2 id="settings-onboarding-heading" className="text-lg font-semibold">
          Prise en main
        </h2>
        <p className="text-sm text-muted-foreground">
          Quatre étapes pour prendre vos marques : visite guidée, prospects, premier appel et
          premier compte rendu.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-medium">
            <Compass className="h-4 w-4 text-primary" aria-hidden="true" />
            Votre progression
            <Badge variant={complete ? 'success' : 'secondary'} className="ml-auto">
              {complete ? 'Terminée' : 'En cours'}
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-end justify-between gap-4">
            <div>
              <p className="text-sm font-medium">
                {progress.completed} étape{progress.completed > 1 ? 's' : ''} sur {progress.total}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Ces étapes sont enregistrées sur cet appareil, sans requête serveur.
              </p>
            </div>
            <p
              className="shrink-0 font-display text-2xl font-semibold tabular-nums"
              aria-hidden="true"
            >
              {progress.percent} %
            </p>
          </div>

          <div
            role="progressbar"
            aria-label="Progression de la prise en main"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.completed}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200"
              style={{ width: `${progress.percent}%` }}
            />
          </div>

          <ul className="space-y-2">
            {ONBOARDING_STEPS.map((step) => {
              const done = state.completed[step.id];
              return (
                <li key={step.id} className="flex items-start gap-2 text-sm">
                  {done ? (
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />
                  ) : (
                    <Circle
                      className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/60"
                      aria-hidden="true"
                    />
                  )}
                  <span className={cn(done ? 'text-muted-foreground' : 'font-medium')}>
                    {step.label}
                  </span>
                  <span className="sr-only">{done ? '— terminée' : '— à faire'}</span>
                </li>
              );
            })}
          </ul>

          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={onReplayTour}>
              <Play className="h-4 w-4" aria-hidden="true" />
              Rejouer la visite
            </Button>
            <Button type="button" variant="outline" asChild>
              <Link to="/contacts">
                Voir mes prospects
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </Button>
            {onReset && (
              <Button type="button" variant="ghost" onClick={onReset} className="ml-auto">
                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                Réinitialiser
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

/** Version connectée : lit l'état local et écrit la réinitialisation. */
export function OnboardingSection() {
  const state = useOnboardingState();

  return (
    <>
      <OnboardingSectionView
        state={state}
        onReplayTour={requestTourReplay}
        onReset={() => {
          resetOnboarding();
        }}
      />
      <GuidedTour autoStart={false} />
    </>
  );
}

/**
 * Porte d'accès agent.
 *
 * Le rôle vient du contexte d'authentification (source unique) ; `return null`
 * plutôt qu'un message : un admin qui ouvre Réglages ne doit pas voir une
 * section qui ne le concerne pas.
 */
export function AgentOnboardingSection() {
  const { canAccessAgent } = useAuth();
  if (!canAccessAgent) return null;
  return <OnboardingSection />;
}
