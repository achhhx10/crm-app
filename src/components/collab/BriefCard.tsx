import React from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, CheckCircle2, Clock, Megaphone } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import type { AgentBriefCard, BriefPriority } from '../../lib/api';
import { formatDateTime } from '../../lib/utils';

/**
 * CARTE DE BRIEF — le rendu unique, partagé par l'agent et l'aperçu admin.
 *
 * Une seule règle : les cinq rubriques sont affichées DANS L'ORDRE, puis une
 * éventuelle note complémentaire. Le `body` brut n'est JAMAIS rendu : c'est un
 * champ de compatibilité pour les anciens consommateurs (digest, notifications),
 * pas un second contenu à afficher. Sans cette règle, un brief structuré
 * apparaîtrait deux fois — une fois en rubriques, une fois en texte brut.
 *
 * Les composants sont purs : l'écran « Aujourd'hui » et l'aperçu temps réel de
 * l'admin rendent exactement le même HTML à partir de la même projection
 * serveur (`buildBriefCard`).
 */

export interface BriefCardViewProps {
  brief: AgentBriefCard;
  onAck?: (id: number) => void | Promise<void>;
  /** Brief pointé par un lien profond (`/today?brief=<id>`). */
  highlighted?: boolean;
  /** Aperçu admin : pas de bouton d'acquittement, pas de lien profond. */
  preview?: boolean;
}

const PRIORITY_META: Record<BriefPriority, { label: string; variant: 'secondary' | 'default' | 'destructive' }> = {
  normal: { label: 'Normale', variant: 'secondary' },
  important: { label: 'Important', variant: 'default' },
  urgent: { label: 'Urgent', variant: 'destructive' },
};

/**
 * Les rubriques affichées, dans l'ordre imposé par le cahier des charges.
 *
 * Les champs aplatis (`objective`, `action`…) sont la projection effective
 * documentée de la carte ; `sections` les transporte aussi pour les écrans qui
 * veulent l'objet complet, mais l'affichage ne le relit pas — une seule source.
 */
function cardRows(brief: AgentBriefCard): Array<{ key: string; label: string; value: string }> {
  return [
    { key: 'objective', label: 'Objectif', value: brief.objective || 'Non précisé' },
    { key: 'action', label: 'Quoi faire', value: brief.action ?? 'Non précisé' },
    { key: 'timing', label: 'Quand', value: brief.timing ?? 'Non précisé' },
    { key: 'audience', label: 'Qui', value: brief.audience || 'Non précisé' },
    { key: 'expected', label: 'Action attendue', value: brief.expected || 'Non précisé' },
    {
      key: 'ack',
      label: 'Accusé de lecture',
      value: brief.acked
        ? `Lu le ${brief.ackedAt ? formatDateTime(brief.ackedAt) : '—'}`
        : 'Pas encore lu',
    },
  ];
}

export function BriefCardView({ brief, onAck, highlighted = false, preview = false }: BriefCardViewProps) {
  const rows = cardRows(brief);
  const priority = PRIORITY_META[brief.priority] ?? PRIORITY_META.normal;
  const note = brief.note ?? brief.sections?.note ?? null;

  return (
    <article
      id={`brief-${brief.id}`}
      data-testid={`brief-card-${brief.id}`}
      data-acked={brief.acked ? 'true' : 'false'}
      data-priority={brief.priority}
      data-expired={brief.expired ? 'true' : 'false'}
      className={`rounded-lg border p-4 ${
        highlighted
          ? 'border-primary ring-2 ring-primary/30'
          : brief.expired
            ? 'border-border bg-muted/20'
            : 'border-border bg-card'
      }`}
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            <Megaphone className="h-3.5 w-3.5" aria-hidden="true" />
            Brief de l&apos;équipe
          </p>
          <h3 className={`mt-0.5 text-base font-semibold ${brief.expired ? 'text-muted-foreground' : ''}`}>
            {brief.title}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {brief.publishedBy ? `par ${brief.publishedBy}` : 'par l’administration'}
            {brief.publishedAt ? ` · ${formatDateTime(brief.publishedAt)}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Badge variant={priority.variant} data-testid="brief-priority">{priority.label}</Badge>
          {brief.expired ? (
            <Badge variant="destructive" data-testid="brief-expired">Expiré</Badge>
          ) : (
            <Badge variant={brief.acked ? 'secondary' : 'default'}>{brief.acked ? 'Lu' : 'À lire'}</Badge>
          )}
        </div>
      </header>

      {brief.expiresAt && (
        <p
          data-testid="brief-expiry"
          className={`mt-2 flex items-center gap-1.5 text-xs ${brief.expired ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {brief.expired ? <Clock className="h-3.5 w-3.5" aria-hidden="true" /> : <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />}
          {brief.expired ? 'Expiré le' : 'Valable jusqu’au'} {formatDateTime(brief.expiresAt)}
        </p>
      )}

      {/* Les cinq rubriques, dans l'ordre — jamais le corps brut en dessous. */}
      <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
        {rows.map((row) => (
          <div key={row.key} data-testid={`brief-${row.key}`}>
            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{row.label}</dt>
            <dd className="whitespace-pre-wrap text-sm leading-relaxed">{row.value}</dd>
          </div>
        ))}
      </dl>

      {/* Note libre : uniquement quand il en reste une, et à part. */}
      {note && (
        <div
          data-testid="brief-note"
          className="mt-3 rounded-md border border-border bg-muted/30 px-3 py-2"
        >
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Note complémentaire</p>
          <p className="mt-0.5 whitespace-pre-wrap text-sm leading-relaxed">{note}</p>
        </div>
      )}

      <footer className="mt-4 flex flex-wrap items-center gap-3">
        {!preview && (brief.acked ? (
          <span className="text-sm text-muted-foreground">Brief acquitté.</span>
        ) : (
          <Button size="sm" onClick={() => void onAck?.(brief.id)}>
            <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            J&apos;ai lu
          </Button>
        ))}
        {!preview && (
          <Link
            to={brief.link}
            className="text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            Ouvrir le brief
          </Link>
        )}
      </footer>
    </article>
  );
}
