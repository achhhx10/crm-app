import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { LifeBuoy, MonitorCog, Send, UserRound, Wifi } from 'lucide-react';
import { api, userFacingErrorMessage, type ReportContext } from '../../lib/api';
import { Button } from '../ui/button';
import { Dialog, DialogHeader, DialogTitle } from '../ui/dialog';
import { Select } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { useToast } from '../ui/toast';
import {
  REPORT_CATEGORIES,
  buildReportContext,
  composeReportMessage,
  readReportContext,
  type ReportCategory,
} from './report-context';

export interface ReportProblemDialogProps {
  open: boolean;
  onClose: () => void;
  /** Rôle de la session, joint au contexte. */
  role?: string | null;
  /**
   * Contexte déjà résolu. En production il est lu au moment de l'ouverture
   * (URL, version, agent) ; les tests le fournissent pour rester en SSR pur.
   */
  context?: ReportContext;
  /** Appelé après un envoi réussi (fermeture, remise à zéro de l'appelant). */
  onSubmitted?: () => void;
}

const EMPTY_CONTEXT = buildReportContext();

function contextLine(label: string, value: React.ReactNode) {
  return (
    <div className="flex min-w-0 gap-2">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 truncate font-medium">{value}</dd>
    </div>
  );
}

/**
 * Dialogue « Signaler un problème ».
 *
 * Trois catégories guident le tri côté admin ; le contexte technique est
 * affiché AVANT l'envoi pour que l'utilisateur sache exactement ce qui part.
 * Aucune donnée sensible : page, rôle, version, agent, identifiants de
 * prospect/session quand l'URL les porte.
 */
export function ReportProblemDialog({
  open,
  onClose,
  role = null,
  context,
  onSubmitted,
}: ReportProblemDialogProps) {
  const { toast } = useToast();
  const [category, setCategory] = useState<ReportCategory>('bug');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<ReportContext>(() => context ?? EMPTY_CONTEXT);

  // Le contexte est figé à l'ouverture : si l'utilisateur change de page
  // pendant qu'il rédige, il ne signale pas une page qu'il n'a jamais vue.
  useEffect(() => {
    if (!open) return;
    setSnapshot(context ?? readReportContext(role));
  }, [open, context, role]);

  useEffect(() => {
    if (open) return;
    setDescription('');
    setError(null);
    setCategory('bug');
  }, [open]);

  const preview = useMemo(() => snapshot, [snapshot]);

  const submit = useCallback(async () => {
    const text = description.trim();
    if (text.length < 5) {
      setError('Décrivez le problème en quelques mots (5 caractères minimum).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.openRequest({
        reasonCode: 'bug_report',
        message: composeReportMessage(category, text),
        contactId: preview.contactId ?? undefined,
        context: preview,
      });
      toast('Problème signalé — l’équipe est prévenue.', 'success');
      onClose();
      onSubmitted?.();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Le signalement n’a pas pu être envoyé.'));
    } finally {
      setBusy(false);
    }
  }, [description, category, preview, toast, onClose, onSubmitted]);

  return (
    <Dialog open={open} onClose={onClose} className="max-w-lg" aria-describedby="report-problem-context-label">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <LifeBuoy className="h-5 w-5 text-primary" aria-hidden="true" />
          Signaler un problème
        </DialogTitle>
        <p className="text-sm text-muted-foreground">
          Décrivez ce qui bloque. Le contexte technique part avec votre message : personne ne
          vous demandera où vous étiez.
        </p>
      </DialogHeader>

      <div className="mt-4 space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="report-category" className="text-xs font-medium">
            Catégorie
          </label>
          <Select
            id="report-category"
            value={category}
            onChange={(event) => setCategory(event.target.value as ReportCategory)}
            disabled={busy}
          >
            {REPORT_CATEGORIES.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="report-description" className="block text-xs font-medium">
            Description <span className="text-destructive">*</span>
          </label>
          <Textarea
            id="report-description"
            rows={4}
            maxLength={900}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            disabled={busy}
            placeholder="Ex. le bouton « Enregistrer » reste grisé après avoir choisi une suite."
            error={error ?? undefined}
            description="Ce que vous faisiez, ce que vous attendiez, ce qui s’est produit."
          />
        </div>

        <section
          aria-labelledby="report-problem-context-label"
          className="rounded-lg border border-border bg-muted/40 p-3"
          data-testid="report-context"
        >
          <p
            id="report-problem-context-label"
            className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
          >
            <MonitorCog className="h-3.5 w-3.5" aria-hidden="true" />
            Contexte envoyé automatiquement
          </p>
          <dl className="mt-2 space-y-1 text-xs">
            {contextLine('Page', preview.page || '—')}
            {contextLine('Rôle', preview.role ?? '—')}
            {contextLine('Version', preview.appVersion ?? '—')}
            {contextLine(
              'Navigateur',
              <span className="inline-flex min-w-0 items-center gap-1">
                <Wifi className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate" title={preview.userAgent ?? ''}>
                  {preview.userAgent ?? '—'}
                </span>
              </span>,
            )}
            {preview.contactId != null && (
              <div className="flex min-w-0 gap-2">
                <dt className="w-24 shrink-0 text-muted-foreground">Prospect</dt>
                <dd className="inline-flex items-center gap-1 font-medium">
                  <UserRound className="h-3 w-3" aria-hidden="true" />#{preview.contactId}
                </dd>
              </div>
            )}
            {preview.callSessionId != null && contextLine('Session', `#${preview.callSessionId}`)}
          </dl>
        </section>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Annuler
        </Button>
        <Button type="button" className="ml-auto gap-2" onClick={() => void submit()} disabled={busy}>
          <Send className="h-4 w-4" aria-hidden="true" />
          {busy ? 'Envoi…' : 'Envoyer le signalement'}
        </Button>
      </div>
    </Dialog>
  );
}
