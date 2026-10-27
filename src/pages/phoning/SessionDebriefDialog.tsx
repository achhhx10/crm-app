import React from 'react';
import { Link } from 'react-router-dom';
import { CalendarCheck2, CheckCircle2, Clock3, ListChecks, PhoneCall, PhoneIncoming, Sparkles } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import type { ProspectingSessionDebrief } from '../../lib/api';
import { formatSessionElapsed } from './session';

export interface SessionDebriefDialogProps {
  open: boolean;
  debrief: ProspectingSessionDebrief | null;
  onClose: () => void;
}

function Metric({
  icon: Icon,
  label,
  value,
  hint,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="rounded-lg border p-3">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * DÉBRIEF AUTOMATIQUE — la valeur de la session, pas un simple écran de sortie.
 *
 * Les chiffres viennent du serveur (call_sessions terminées dans la fenêtre).
 * Les axes de coaching sont dérivés des dispositions, jamais d'un score
 * opaque. L'agent peut repartir vers son bilan ou vers la journée.
 */
export function SessionDebriefDialog({ open, debrief, onClose }: SessionDebriefDialogProps) {
  if (!debrief) return null;
  const { session, stats, coaching } = debrief;
  const rate = Math.round(stats.connectedRate * 100);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      className="max-w-2xl"
      aria-label="Débrief de la session de prospection"
    >
      <DialogHeader>
        <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">Session terminée</p>
        <DialogTitle>Débrief de votre session</DialogTitle>
        <p className="text-sm text-muted-foreground">
          {formatSessionElapsed(stats.durationSeconds)} de travail · objectif{' '}
          {session.objectiveCalls} appels / {session.objectiveRdv} RDV.
        </p>
      </DialogHeader>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="session-debrief-metrics">
        <Metric icon={PhoneCall} label="Appels" value={String(stats.calls)} />
        <Metric icon={PhoneIncoming} label="Décrochés" value={String(stats.connected)} />
        <Metric icon={CheckCircle2} label="Taux de décroché" value={`${rate} %`} />
        <Metric icon={CalendarCheck2} label="RDV" value={String(stats.rdv)} />
        <Metric
          icon={ListChecks}
          label="Suites créées"
          value={String(stats.followUps)}
          hint="relances et actions enregistrées"
        />
        <Metric
          icon={Clock3}
          label="Encore réservé"
          value={String(stats.remainingClaims)}
          hint="fiches en cours dans votre file"
        />
      </div>

      <section className="mt-4 rounded-lg border bg-muted/25 p-3">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          À travailler pour la prochaine session
        </h3>
        <ul className="mt-2 space-y-1.5 text-sm" data-testid="session-debrief-coaching">
          {coaching.map((axis) => (
            <li key={axis} className="flex gap-2">
              <span aria-hidden="true" className="text-primary">•</span>
              <span>{axis}</span>
            </li>
          ))}
        </ul>
      </section>

      <DialogFooter className="justify-between sm:justify-between">
        <Button type="button" variant="ghost" onClick={onClose}>
          Fermer
        </Button>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button asChild variant="outline">
            <Link to="/followups">Voir mon bilan</Link>
          </Button>
          <Button asChild>
            <Link to="/today">Reprendre demain</Link>
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
}
