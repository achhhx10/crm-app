import React, { useState } from 'react';
import { Play, Settings2, Target } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Card, CardContent } from '../../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';

export interface SessionStartValues {
  objectiveCalls: number;
  objectiveRdv: number;
}

export interface SessionStartCardProps {
  busy?: boolean;
  error?: string | null;
  defaultCalls?: number;
  defaultRdv?: number;
  onStart: (values: SessionStartValues) => void;
}

function parseObjectives(calls: string, rdv: string): SessionStartValues | null {
  const objectiveCalls = Number(calls);
  const objectiveRdv = Number(rdv);
  if (
    !Number.isInteger(objectiveCalls) ||
    objectiveCalls < 0 ||
    objectiveCalls > 500 ||
    !Number.isInteger(objectiveRdv) ||
    objectiveRdv < 0 ||
    objectiveRdv > 100
  ) {
    return null;
  }
  return { objectiveCalls, objectiveRdv };
}

/**
 * BARRE DE DÉMARRAGE — une session en un clic.
 *
 * L'ancienne carte bloquait le poste tant que l'agent n'avait pas réglé ses
 * objectifs : formulaire au-dessus de la fiche, appel impossible. Ici la barre
 * reste compacte, démarre avec les derniers objectifs connus en UN clic, et
 * laisse les objectifs derrière un bouton secondaire. L'écran n'est jamais
 * bloqué : la fiche et le bouton d'appel restent utilisables, et appeler
 * démarre la session automatiquement.
 */
export function SessionStartCard({
  busy = false,
  error = null,
  defaultCalls = 15,
  defaultRdv = 2,
  onStart,
}: SessionStartCardProps) {
  const [objectiveOpen, setObjectiveOpen] = useState(false);
  const [calls, setCalls] = useState(String(defaultCalls));
  const [rdv, setRdv] = useState(String(defaultRdv));
  const [localError, setLocalError] = useState<string | null>(null);

  const startWithDefaults = () => {
    const values = parseObjectives(calls, rdv);
    if (!values) {
      setObjectiveOpen(true);
      setLocalError('Objectifs attendus : 0–500 appels et 0–100 RDV, en nombres entiers.');
      return;
    }
    setLocalError(null);
    onStart(values);
  };

  const saveObjectives = (event: React.FormEvent) => {
    event.preventDefault();
    const values = parseObjectives(calls, rdv);
    if (!values) {
      setLocalError('Objectifs attendus : 0–500 appels et 0–100 RDV, en nombres entiers.');
      return;
    }
    setLocalError(null);
    setObjectiveOpen(false);
    onStart(values);
  };

  return (
    <>
      <Card data-testid="session-start" className="border-primary/30">
        <CardContent className="flex flex-wrap items-center gap-3 p-3 sm:p-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
            <Target className="h-5 w-5 text-primary" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">Aucune session en cours</p>
            <p className="text-xs text-muted-foreground">
              Démarrez pour compter vos appels et obtenir votre débrief — un clic suffit.
            </p>
            {(localError || error) && (
              <p role="alert" className="mt-1 text-xs font-medium text-destructive">
                {localError ?? error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-2"
              onClick={() => {
                setLocalError(null);
                setObjectiveOpen(true);
              }}
              disabled={busy}
            >
              <Settings2 className="h-4 w-4" aria-hidden="true" />
              Objectifs
            </Button>
            <Button
              type="button"
              className="min-h-[44px] gap-2"
              onClick={startWithDefaults}
              loading={busy}
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              Démarrer ma session
            </Button>
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={objectiveOpen}
        onClose={() => setObjectiveOpen(false)}
        aria-label="Régler les objectifs de la session"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Target className="h-4 w-4 text-primary" aria-hidden="true" />
            Objectifs de la session
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={saveObjectives} className="mt-4 space-y-3">
          <p className="text-sm text-muted-foreground">
            Ces objectifs servent au débrief. Vous pourrez les ajuster pendant la session.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="session-goal-calls" className="text-sm font-medium">
                Objectif appels
              </label>
              <Input
                id="session-goal-calls"
                type="number"
                inputMode="numeric"
                min={0}
                max={500}
                step={1}
                className="mt-1"
                value={calls}
                onChange={(event) => setCalls(event.target.value)}
                disabled={busy}
              />
            </div>
            <div>
              <label htmlFor="session-goal-rdv" className="text-sm font-medium">
                Objectif RDV
              </label>
              <Input
                id="session-goal-rdv"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                step={1}
                className="mt-1"
                value={rdv}
                onChange={(event) => setRdv(event.target.value)}
                disabled={busy}
              />
            </div>
          </div>
          {localError && (
            <p role="alert" className="text-sm text-destructive">
              {localError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setObjectiveOpen(false)}
              disabled={busy}
            >
              Annuler
            </Button>
            <Button type="submit" loading={busy}>
              Démarrer la session
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </>
  );
}
