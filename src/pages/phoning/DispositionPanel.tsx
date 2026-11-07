import React from 'react';
import { AlertTriangle, CalendarClock, Check, Clock3, FileText, Timer } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Badge } from '../../components/ui/badge';
import { cn, OBJECTIONS } from '../../lib/utils';
import type { CallDisposition } from '../../lib/api';
import {
  DISPOSITIONS,
  NEXT_STEP_MODES,
  requiresNextStepAt,
  type DispositionDraft,
  type DraftErrors,
} from './dispositions';
import { Kbd } from './LeadCard';
import { formatElapsed } from './timer';
import { FIN_APPEL, RESULTAT_APPEL } from '../../lib/vocabulary';

interface DispositionPanelProps {
  draft: DispositionDraft;
  errors: DraftErrors;
  busy: boolean;
  online: boolean;
  /** Secondes écoulées (affichage seulement : le serveur fera foi). */
  elapsed: number;
  anomaly: boolean;
  onSelect: (disposition: CallDisposition) => void;
  onChange: (patch: Partial<DispositionDraft>) => void;
  onSubmit: () => void;
  onClose: () => void;
}

const TONE_STYLES: Record<string, { idle: string; active: string }> = {
  neutral: {
    idle: 'border-border hover:border-foreground/30 hover:bg-muted/40',
    active: 'border-foreground/60 bg-muted ring-2 ring-foreground/20',
  },
  negative: {
    idle: 'border-border hover:border-destructive/40 hover:bg-destructive/5',
    active: 'border-destructive/60 bg-destructive/10 ring-2 ring-destructive/20',
  },
  positive: {
    idle: 'border-border hover:border-success/50 hover:bg-success/5',
    active: 'border-success/60 bg-success/10 ring-2 ring-success/25',
  },
  callback: {
    idle: 'border-border hover:border-warning/50 hover:bg-warning/5',
    active: 'border-warning/60 bg-warning/10 ring-2 ring-warning/25',
  },
};

/**
 * PANNEAU DE COMPTE RENDU.
 *
 * Huit dispositions fermées, une note libre, et une SUITE OBLIGATOIRE.
 * Les raccourcis 1–8 sont affichés sur chaque bouton pour que l'agent n'ait
 * pas à mémoriser l'ordre.
 *
 * V2 E2.4 — la suite est désormais une DÉCISION : « relancer à une date »,
 * « relancer plus tard » ou « pas de relance justifiée ». Aucun appel ne se
 * termine sans elle, et l'absence de relance doit être justifiée.
 */
export function DispositionPanel({
  draft,
  errors,
  busy,
  online,
  elapsed,
  anomaly,
  onSelect,
  onChange,
  onSubmit,
  onClose,
}: DispositionPanelProps) {
  const mode = draft.nextStepMode;
  // « À rappeler » engage à une DATE : l'absence de relance n'y a pas de sens.
  const noneForbidden = requiresNextStepAt(draft.disposition);

  return (
    <Card className="overflow-hidden border-primary/20">
      <CardHeader className="gap-2 border-b bg-primary/5 p-4">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-base">{RESULTAT_APPEL}</CardTitle>
          <Badge variant={anomaly ? 'destructive' : 'secondary'} className="tabular-nums">
            <Clock3 className="mr-1 h-3 w-3" />
            {FIN_APPEL} · {formatElapsed(elapsed)}
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          Choisissez le résultat. La durée est calculée par le serveur, jamais par le poste.
        </p>
        {anomaly && (
          <p className="flex items-center gap-1.5 rounded-md bg-destructive/10 p-2 text-xs text-destructive">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            Appel de plus de 2 h : vérifiez que le téléphone a bien raccroché.
          </p>
        )}
      </CardHeader>

      <CardContent className="space-y-4 p-4">
        <div role="group" aria-label={`${RESULTAT_APPEL} — choix de l’issue`} className="grid grid-cols-2 gap-2">
          {DISPOSITIONS.map((item) => {
            const active = draft.disposition === item.key;
            const styles = TONE_STYLES[item.tone] ?? TONE_STYLES.neutral;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onSelect(item.key)}
                aria-pressed={active}
                aria-keyshortcuts={item.shortcut}
                className={cn(
                  'flex min-h-[62px] flex-col items-start rounded-lg border p-2.5 text-left transition-colors',
                  active ? styles.active : styles.idle,
                )}
              >
                <span className="flex w-full items-center justify-between gap-1">
                  <span className="text-sm font-semibold leading-tight">{item.label}</span>
                  <Kbd>{item.shortcut}</Kbd>
                </span>
                <span className="mt-1 text-[11px] leading-snug text-muted-foreground">
                  {item.description}
                </span>
              </button>
            );
          })}
        </div>
        {errors.disposition && <p className="text-xs font-medium text-destructive">{errors.disposition}</p>}

        <div className="space-y-1.5">
          <label htmlFor="wrapup-notes" className="flex items-center gap-1.5 text-xs font-medium">
            <FileText className="h-3.5 w-3.5" /> Notes <span className="text-muted-foreground">(optionnel)</span>
          </label>
          <textarea
            id="wrapup-notes"
            value={draft.notes}
            onChange={(event) => onChange({ notes: event.target.value })}
            rows={3}
            maxLength={20_000}
            placeholder="Ce que le prospect a dit, ce qu’il faut retenir…"
            className="flex w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="wrapup-objection" className="text-xs font-medium">
            Objection principale <span className="text-muted-foreground">(optionnel)</span>
          </label>
          <Select
            id="wrapup-objection"
            value={draft.objection}
            onChange={(event) => onChange({ objection: event.target.value })}
          >
            <option value="">Aucune / non relevée</option>
            {Object.entries(OBJECTIONS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-3 rounded-lg border border-primary/25 bg-primary/5 p-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-primary">
            Prochaine action <span className="text-destructive">*</span>
          </p>
          <p className="text-[11px] text-muted-foreground">
            Un appel se termine toujours par une suite : une relance à une date, une relance plus
            tard, ou une absence de relance justifiée.
          </p>

          <div role="radiogroup" aria-label="Prochaine action" className="space-y-2">
            {NEXT_STEP_MODES.map((item) => {
              const active = mode === item.key;
              const disabled = busy || (item.key === 'none' && noneForbidden);
              return (
                <label
                  key={item.key}
                  className={cn(
                    'flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-sm transition-colors',
                    active ? 'border-foreground/60 bg-muted ring-2 ring-foreground/20' : 'border-border hover:bg-muted/40',
                    disabled && 'cursor-not-allowed opacity-60',
                  )}
                >
                  <input
                    type="radio"
                    name="wrapup-next-step-mode"
                    value={item.key}
                    className="mt-1"
                    checked={active}
                    disabled={disabled}
                    onChange={() => onChange({ nextStepMode: item.key })}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold leading-tight">{item.label}</span>
                    <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                      {item.key === 'none' && noneForbidden
                        ? '« À rappeler » engage à une date : choisissez une relance.'
                        : item.description}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
          {errors.nextStepMode && (
            <p className="text-xs font-medium text-destructive">{errors.nextStepMode}</p>
          )}

          {mode === 'date' && (
            <div className="space-y-1.5">
              <label htmlFor="wrapup-next-step-at" className="flex items-center gap-1.5 text-xs font-medium">
                <CalendarClock className="h-3.5 w-3.5" /> Date de relance{' '}
                <span className="text-destructive">*</span>
              </label>
              <Input
                id="wrapup-next-step-at"
                type="date"
                value={draft.nextStepAt}
                onChange={(event) => onChange({ nextStepAt: event.target.value })}
                aria-invalid={Boolean(errors.nextStepAt)}
                required
              />
              {errors.nextStepAt ? (
                <p className="text-xs text-destructive">{errors.nextStepAt}</p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  La date est conservée sur l’appel : la relance apparaît dans « À relancer ».
                </p>
              )}
            </div>
          )}

          {mode === 'later' && (
            <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
              <Timer className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              Sans date, le serveur programme la relance selon la cadence de l’équipe.
            </p>
          )}

          {(mode === 'date' || mode === 'later') && (
            <div className="space-y-1.5">
              <label htmlFor="wrapup-next-step" className="text-xs font-medium">
                Action annoncée <span className="text-destructive">*</span>
              </label>
              <Input
                id="wrapup-next-step"
                value={draft.nextStep}
                onChange={(event) => onChange({ nextStep: event.target.value })}
                maxLength={500}
                placeholder="Ex. envoyer une proposition, préparer le RDV…"
                aria-invalid={Boolean(errors.nextStep)}
              />
              {errors.nextStep && <p className="text-xs text-destructive">{errors.nextStep}</p>}
            </div>
          )}

          {mode === 'none' && (
            <div className="space-y-1.5">
              <label htmlFor="wrapup-next-step-reason" className="text-xs font-medium">
                Pourquoi pas de relance ? <span className="text-destructive">*</span>
              </label>
              <textarea
                id="wrapup-next-step-reason"
                value={draft.nextStepReason}
                onChange={(event) => onChange({ nextStepReason: event.target.value })}
                rows={2}
                maxLength={500}
                placeholder="Ex. opposition explicite, dossier clos…"
                className="flex w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                aria-invalid={Boolean(errors.nextStepReason)}
              />
              {errors.nextStepReason && (
                <p className="text-xs text-destructive">{errors.nextStepReason}</p>
              )}
              <p className="text-[11px] text-muted-foreground">
                La justification est conservée sur l’appel : elle reste traçable, elle n’est pas
                un oubli.
              </p>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Fermer <Kbd>Échap</Kbd>
          </Button>
          <Button
            type="button"
            className="ml-auto"
            onClick={onSubmit}
            disabled={busy || !online}
            title={!online ? 'Hors ligne — aucune écriture locale' : undefined}
          >
            <Check className="h-4 w-4" />
            {busy ? 'Enregistrement…' : 'Enregistrer et continuer'}
          </Button>
        </div>
        {!online && (
          <p className="text-xs text-destructive">
            Hors ligne : le compte rendu ne peut pas être enregistré. Reconnectez-vous avant de valider.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
