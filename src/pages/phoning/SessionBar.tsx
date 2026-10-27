import React, { useEffect, useState } from 'react';
import { CalendarCheck2, Pause, PhoneCall, Play, Settings2, Square, Target, Timer } from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent } from '../../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import type { ProspectingSessionRow, ProspectingSessionStats } from '../../lib/api';
import { formatSessionElapsed, sessionElapsedSeconds, sessionRatio } from './session';

export interface SessionObjectives {
  objectiveCalls: number;
  objectiveRdv: number;
}

export interface SessionBarProps {
  session: ProspectingSessionRow;
  stats: ProspectingSessionStats | null;
  /** Pause/reprise/terminer sont interdits pendant un appel. */
  locked?: boolean;
  busy?: boolean;
  onPause: () => void;
  onResume: () => void;
  onEnd: () => void;
  onUpdateObjectives: (values: SessionObjectives) => Promise<boolean> | boolean;
}

function Progress({
  label,
  icon: Icon,
  done,
  goal,
}: {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  done: number;
  goal: number;
}) {
  const ratio = sessionRatio(done, goal);
  return (
    <div className="min-w-[9.5rem] flex-1" data-testid={`session-progress-${label.toLowerCase()}`}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          {label}
        </span>
        <span className="font-semibold tabular-nums">
          {done} / {goal}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${label} de la session`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
        className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={ratio >= 1 ? 'h-full rounded-full bg-success' : 'h-full rounded-full bg-primary'}
          style={{ width: `${Math.round(ratio * 100)}%` }}
        />
      </div>
    </div>
  );
}

/**
 * BARRE DE SESSION — le pouls du cockpit.
 *
 * Elle affiche le temps de travail hors pauses, les objectifs et les compteurs
 * calculés par le serveur. Un F5 reconstruit exactement la même barre depuis
 * `/me/prospecting-sessions/current`.
 */
export function SessionBar({
  session,
  stats,
  locked = false,
  busy = false,
  onPause,
  onResume,
  onEnd,
  onUpdateObjectives,
}: SessionBarProps) {
  const [now, setNow] = useState(() => Date.now());
  const [objectiveOpen, setObjectiveOpen] = useState(false);
  const [objectiveCalls, setObjectiveCalls] = useState(String(session.objectiveCalls));
  const [objectiveRdv, setObjectiveRdv] = useState(String(session.objectiveRdv));
  const [objectiveError, setObjectiveError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const openObjectives = () => {
    setObjectiveCalls(String(session.objectiveCalls));
    setObjectiveRdv(String(session.objectiveRdv));
    setObjectiveError(null);
    setObjectiveOpen(true);
  };

  const saveObjectives = async (event: React.FormEvent) => {
    event.preventDefault();
    const calls = Number(objectiveCalls);
    const rdv = Number(objectiveRdv);
    if (
      !Number.isInteger(calls) || calls < 0 || calls > 500
      || !Number.isInteger(rdv) || rdv < 0 || rdv > 100
    ) {
      setObjectiveError('Objectifs attendus : 0–500 appels et 0–100 RDV, en nombres entiers.');
      return;
    }
    setObjectiveError(null);
    const ok = await onUpdateObjectives({ objectiveCalls: calls, objectiveRdv: rdv });
    if (ok) setObjectiveOpen(false);
  };

  const paused = session.status === 'paused';
  const elapsed = sessionElapsedSeconds(session, now);
  const calls = stats?.calls ?? 0;
  const rdv = stats?.rdv ?? 0;

  return (
    <>
      <Card data-testid="session-bar" className={paused ? 'border-warning/40' : 'border-primary/30'}>
        <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-3 p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10">
            <Timer className="h-5 w-5 text-primary" aria-hidden="true" />
          </span>
          <div>
            <p className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Session de prospection
              <Badge variant={paused ? 'outline' : 'secondary'} className={paused ? 'border-warning/40 text-warning' : 'border-success/40 bg-success/10 text-success'}>
                {paused ? 'En pause' : 'En cours'}
              </Badge>
            </p>
            <p className="font-mono text-2xl font-semibold tabular-nums" role="timer" aria-live="off">
              {formatSessionElapsed(elapsed)}
            </p>
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-wrap gap-4">
          <Progress
            label="Appels"
            icon={PhoneCall}
            done={calls}
            goal={session.objectiveCalls}
          />
          <Progress
            label="RDV"
            icon={CalendarCheck2}
            done={rdv}
            goal={session.objectiveRdv}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={openObjectives}
            disabled={busy}
            className="gap-2 text-muted-foreground hover:text-foreground"
            title="Ajuster les objectifs de la session"
          >
            <Settings2 className="h-4 w-4" aria-hidden="true" />
            Objectif
          </Button>
          {paused ? (
            <Button
              type="button"
              variant="success"
              onClick={onResume}
              disabled={busy || locked}
              className="gap-2"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              Reprendre
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              onClick={onPause}
              disabled={busy || locked}
              className="gap-2"
              title={locked ? 'Terminez l’appel en cours avant de mettre la session en pause' : undefined}
            >
              <Pause className="h-4 w-4" aria-hidden="true" />
              Pause
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            onClick={onEnd}
            disabled={busy || locked}
            className="gap-2 text-muted-foreground hover:text-foreground"
            title={locked ? 'Terminez l’appel en cours avant de clôturer la session' : undefined}
          >
            <Square className="h-3.5 w-3.5" aria-hidden="true" />
            Terminer
          </Button>
        </div>
        </CardContent>
      </Card>

      <Dialog
        open={objectiveOpen}
        onClose={() => setObjectiveOpen(false)}
        aria-label="Ajuster les objectifs de la session"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Target className="h-4 w-4 text-primary" aria-hidden="true" />
            Objectifs de la session
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void saveObjectives(event)} className="mt-4 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="session-edit-calls" className="text-sm font-medium">Appels</label>
              <Input
                id="session-edit-calls"
                type="number"
                inputMode="numeric"
                min={0}
                max={500}
                step={1}
                className="mt-1"
                value={objectiveCalls}
                onChange={(event) => setObjectiveCalls(event.target.value)}
                disabled={busy}
              />
            </div>
            <div>
              <label htmlFor="session-edit-rdv" className="text-sm font-medium">RDV</label>
              <Input
                id="session-edit-rdv"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                step={1}
                className="mt-1"
                value={objectiveRdv}
                onChange={(event) => setObjectiveRdv(event.target.value)}
                disabled={busy}
              />
            </div>
          </div>
          {objectiveError && (
            <p role="alert" className="text-sm text-destructive">{objectiveError}</p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setObjectiveOpen(false)} disabled={busy}>
              Annuler
            </Button>
            <Button type="submit" loading={busy}>
              Enregistrer les objectifs
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </>
  );
}
