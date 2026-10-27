import React, { useState } from 'react';
import { Play, Target } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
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

/**
 * CARTE DE DÉMARRAGE — l'objectif se règle AVANT la session.
 *
 * L'agent voit la file, mais aucun bouton d'appel n'est actif tant que la
 * session n'est pas ouverte. Cela évite de claimer une fiche pour rien et
 * rend l'objectif explicite.
 */
export function SessionStartCard({
  busy = false,
  error = null,
  defaultCalls = 15,
  defaultRdv = 2,
  onStart,
}: SessionStartCardProps) {
  const [calls, setCalls] = useState(String(defaultCalls));
  const [rdv, setRdv] = useState(String(defaultRdv));
  const [localError, setLocalError] = useState<string | null>(null);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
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
      setLocalError('Objectifs attendus : 0–500 appels et 0–100 RDV, en nombres entiers.');
      return;
    }
    setLocalError(null);
    onStart({ objectiveCalls, objectiveRdv });
  };

  return (
    <Card data-testid="session-start" className="border-primary/30">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Target className="h-4 w-4 text-primary" aria-hidden="true" />
          Démarrer ma session de prospection
        </CardTitle>
        <CardDescription>
          La session est enregistrée côté serveur : elle résiste au F5 et produit
          un débrief automatique.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-3">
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
          {(localError || error) && (
            <p role="alert" className="text-sm text-destructive">
              {localError ?? error}
            </p>
          )}
          <Button type="submit" loading={busy} className="min-h-[44px] gap-2">
            <Play className="h-4 w-4" aria-hidden="true" />
            Démarrer la session
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
