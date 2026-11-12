import React, { useEffect, useMemo, useState } from 'react';
import { Check, Copy, ChevronDown, PhoneOutgoing, Quote, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { api, type ScriptRow } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { buildNextActionReminder, buildOpener, SCRIPT_OBJECTIONS } from './script';
import { renderScriptBody, selectScripts } from './scriptSelection';
import type { CockpitLead } from './LeadCard';
import { requiresNextStep } from './dispositions';
import type { DispositionDraft } from './dispositions';

interface ScriptPanelProps {
  lead: CockpitLead;
  draft: DispositionDraft;
  onClose?: () => void;
}

interface RenderedObjection {
  id: string;
  label: string;
  reply: string;
}

/**
 * SCRIPT CONTEXTUEL — visible pendant toute la conversation.
 *
 * Deux sources, une seule section de chaque type :
 *   1. les scripts actifs servis par `/api/scripts` pour la langue du prospect
 *      (stade, objection courante, relance, RDV) ;
 *   2. à défaut — API en erreur, aucun script, réseau coupé — le contenu
 *      historique codé dans `script.ts`, rendu exactement comme avant.
 *
 * Le panneau ne mélange jamais les deux : `selectScripts` décide, le rendu
 * suit. Il reste compact : les objections sont des `<details>` fermés, et le
 * texte d'ouverture est copiable en un clic.
 */
export function ScriptPanel({ lead, draft, onClose }: ScriptPanelProps) {
  const { user } = useAuth();
  const language = (lead.contact.language || 'fr').trim() || 'fr';

  /**
   * `null` = chargement en cours ; `[]` = API vide ou en erreur (fallback).
   * On ne conserve pas la langue précédente : afficher un script italien sur
   * un prospect allemand serait pire que le fallback générique.
   */
  const [remoteScripts, setRemoteScripts] = useState<ScriptRow[] | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRemoteScripts(null);

    const load = async () => {
      try {
        let result = await api.scripts.list({ language });
        // Repli explicite fr : un référentiel allemand vide ne doit pas priver
        // l'agent d'ouverture (le serveur ne fait pas ce repli).
        if ((result.scripts ?? []).length === 0 && language !== 'fr') {
          result = await api.scripts.list({ language: 'fr' });
        }
        if (!cancelled) setRemoteScripts(result.scripts ?? []);
      } catch {
        // Erreur réseau / 500 : le fallback historique prend le relais.
        if (!cancelled) setRemoteScripts([]);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
    // Refetch au changement de fiche ET de langue. `lead.contact.id` couvre la
    // fiche suivante dont la langue n'aurait pas changé.
  }, [lead.contact.id, language]);

  const selection = useMemo(
    () => selectScripts(remoteScripts ?? [], lead.contact, draft, language),
    [remoteScripts, lead.contact, draft, language],
  );

  const renderContext = { contact: lead.contact, userName: user?.name };

  // Ouverture : script serveur si disponible, sinon construction historique.
  const opener = selection.opener
    ? renderScriptBody(selection.opener.body, renderContext)
    : buildOpener(lead.contact);

  // Objections : les trois du serveur si elles existent, sinon les historiques.
  // Jamais les deux listes à la fois.
  const objections: RenderedObjection[] =
    selection.objections.length > 0
      ? selection.objections.map((script) => ({
          id: `api-${script.id}`,
          label: script.title,
          reply: renderScriptBody(script.body, renderContext),
        }))
      : SCRIPT_OBJECTIONS;

  const relance = selection.relance
    ? renderScriptBody(selection.relance.body, renderContext)
    : null;
  const rdv = selection.rdv ? renderScriptBody(selection.rdv.body, renderContext) : null;

  const reminder = buildNextActionReminder(lead.contact.nextStepAt);
  const nextStepNeeded = requiresNextStep(draft.disposition);
  const loading = remoteScripts === null;

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
    } catch {
      // Presse-papiers refusé (permission navigateur) : le texte reste lisible.
    }
  };

  const copyButton = (key: string, text: string) => (
    <button
      type="button"
      onClick={() => void copy(key, text)}
      className="inline-flex min-h-11 items-center gap-1 px-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      aria-label="Copier le script"
    >
      {copied === key ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      {copied === key ? 'Copié' : 'Copier'}
    </button>
  );

  return (
    <Card className="overflow-hidden border-y border-r border-primary/30 border-l-[3px] border-l-primary bg-gradient-to-br from-primary/[0.07] via-card to-card shadow-card-hover">
      <CardHeader className="flex-row items-center gap-2.5 border-b border-primary/20 bg-primary/10 p-4">
        <CardTitle className="flex items-center gap-2.5 text-base text-primary-text">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <PhoneOutgoing className="h-4 w-4" aria-hidden="true" />
          </span>
          Script d’appel
        </CardTitle>
        {loading && (
          <span
            className="ml-1 animate-pulse text-[11px] text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            chargement…
          </span>
        )}
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="ml-auto"
            onClick={onClose}
            aria-label="Fermer le script"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </CardHeader>

      <CardContent className="space-y-4 p-4">
        <div className="rounded-lg border bg-muted/25 p-3">
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              <Quote className="h-3.5 w-3.5" /> Ouverture
            </p>
            {copyButton('opener', opener)}
          </div>
          <p className="text-sm leading-relaxed">{opener}</p>
        </div>

        <div>
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Objections fréquentes
          </p>
          <div className="space-y-2">
            {objections.map((objection) => (
              <details key={objection.id} className="group rounded-lg border">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 p-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2">
                  <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
                  {objection.label}
                </summary>
                <p className="border-t px-3 py-2.5 text-sm leading-relaxed text-foreground/90">
                  {objection.reply}
                </p>
              </details>
            ))}
          </div>
        </div>

        {relance && (
          <div className="rounded-lg border bg-muted/25 p-3">
            <div className="mb-1 flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Relance — suite planifiée
              </p>
              {copyButton('relance', relance)}
            </div>
            <p className="text-sm leading-relaxed">{relance}</p>
          </div>
        )}

        {rdv && (
          <div className="rounded-lg border border-success/40 bg-success/5 p-3">
            <div className="mb-1 flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Prise de RDV
              </p>
              {copyButton('rdv', rdv)}
            </div>
            <p className="text-sm leading-relaxed">{rdv}</p>
          </div>
        )}

        <div
          className={
            nextStepNeeded
              ? 'rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm'
              : 'rounded-lg border bg-muted/25 p-3 text-sm'
          }
        >
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Prochaine action
          </p>
          <p className="leading-relaxed">{reminder}</p>
        </div>
      </CardContent>
    </Card>
  );
}
