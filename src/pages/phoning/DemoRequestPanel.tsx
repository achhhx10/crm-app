import React, { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, MonitorPlay, Send, XCircle } from 'lucide-react';
import type { DemoRequest } from '../../lib/api';
import { DEFAULT_DEMO_NOTE, demoAge, demoStatusLabel } from '../../lib/demos';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Dialog, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Textarea } from '../../components/ui/textarea';

export interface DemoRequestPanelProps {
  request: DemoRequest | null;
  loading?: boolean;
  error?: string | null;
  busy?: boolean;
  /** Renvoie `true` quand la demande a été créée (le dialogue se ferme). */
  onCreate?: (note: string) => Promise<boolean>;
  /** Renvoie `true` quand l'annulation a été acceptée par le serveur. */
  onCancel?: () => Promise<boolean>;
  /** Ouvre le dialogue d'emblée — utile aux tests SSR. */
  initialDialogOpen?: boolean;
}

/**
 * PANNEAU DÉMO — compact, dans la zone « Résultat de l'appel ».
 *
 * L'agent ne quitte jamais sa fiche : il demande une démo, l'admin est notifié
 * en temps réel, et la demande reste visible avec sa note tant qu'elle vit.
 * Rien n'est stocké localement : l'état affiché est la ligne serveur.
 */
export function DemoRequestPanel({
  request,
  loading = false,
  error = null,
  busy = false,
  onCreate,
  onCancel,
  initialDialogOpen = false,
}: DemoRequestPanelProps) {
  const [open, setOpen] = useState(initialDialogOpen);
  const [note, setNote] = useState(DEFAULT_DEMO_NOTE);
  const [localError, setLocalError] = useState<string | null>(null);

  // À chaque ouverture, la note proposée repart de la phrase validée. Un
  // brouillon abandonné ne doit pas devenir le message par défaut du suivant.
  useEffect(() => {
    if (!open) return;
    setNote(DEFAULT_DEMO_NOTE);
    setLocalError(null);
  }, [open]);

  const submit = async () => {
    const text = note.trim();
    if (!text) {
      setLocalError('Ajoutez une note : l’admin doit savoir quoi préparer.');
      return;
    }
    const ok = onCreate ? await onCreate(text) : false;
    if (ok) setOpen(false);
    else if (onCreate) setLocalError('La demande n’a pas pu être envoyée. Réessayez.');
  };

  const cancel = async () => {
    if (onCancel) await onCancel();
  };

  const status = request?.status ?? null;
  const canCancel = status === 'requested';
  const canRequestAgain = status === 'cancelled';

  return (
    <div
      data-testid="demo-request-panel"
      data-demo-status={status ?? 'none'}
      className="rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <MonitorPlay className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <p className="text-sm font-medium">Démo du site</p>
        {request && (
          <span className="text-xs text-muted-foreground">
            {demoStatusLabel(request.status)} · {demoAge(request.createdAt)}
          </span>
        )}
      </div>

      {loading ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          Chargement de la demande…
        </p>
      ) : request && !canRequestAgain ? (
        <>
          <p
            className={cn(
              'mt-2 flex items-start gap-1.5 text-sm',
              request.status === 'ready' ? 'font-medium text-success' : 'font-medium',
            )}
          >
            {request.status === 'ready' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            )}
            {request.status === 'requested'
              ? 'Démo demandée ✓'
              : request.status === 'ready'
                ? 'Démo prête ✓'
                : request.status === 'preparing'
                  ? 'Démo en préparation'
                  : 'Démo terminée'}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{request.note}</p>
          <p className="mt-1 text-[11px] text-muted-foreground">L’admin est notifié en temps réel.</p>
          {canCancel && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mt-2 gap-1.5 px-2"
              onClick={() => void cancel()}
              disabled={busy}
            >
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              Annuler la demande
            </Button>
          )}
        </>
      ) : (
        <>
          {canRequestAgain && (
            <p className="mt-2 text-xs text-muted-foreground">
              Demande annulée. Vous pouvez en ouvrir une nouvelle pour ce prospect.
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-1.5"
              onClick={() => setOpen(true)}
              disabled={busy}
            >
              <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" />
              Préparer une démo
            </Button>
            <span className="text-[11px] text-muted-foreground">L’admin est notifié en temps réel.</span>
          </div>
        </>
      )}

      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}

      <Dialog open={open} onClose={() => setOpen(false)} className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MonitorPlay className="h-5 w-5 text-primary" aria-hidden="true" />
            Préparer une démo
          </DialogTitle>
          <p className="text-sm text-muted-foreground">
            La note part avec la demande. L’admin la voit dans Supervision, sans que vous
            quittiez l’appel.
          </p>
        </DialogHeader>

        <div className="mt-4 space-y-1.5">
          <label htmlFor="demo-request-note" className="block text-xs font-medium">
            Note pour l’admin
          </label>
          <Textarea
            id="demo-request-note"
            rows={3}
            maxLength={1000}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            disabled={busy}
            error={localError ?? undefined}
            description="Précisez le besoin si le prospect a mentionné quelque chose de particulier."
          />
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4">
          <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
            Annuler
          </Button>
          <Button type="button" className="ml-auto gap-2" onClick={() => void submit()} disabled={busy}>
            <Send className="h-4 w-4" aria-hidden="true" />
            {busy ? 'Envoi…' : 'Envoyer la demande'}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
