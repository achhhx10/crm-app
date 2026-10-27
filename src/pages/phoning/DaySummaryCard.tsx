import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarCheck2, ChevronDown, Clock3, ListChecks, PhoneCall } from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { CardContent } from '../../components/ui/card';
import { api, type QueuePreview } from '../../lib/api';
import { dispositionMeta } from './dispositions';

interface DayCall {
  id: number;
  date: string | null;
  result: string | null;
  nextStep: string | null;
  businessName: string | null;
  contactId: number | null;
}

function dayKey(value: string | Date | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function timeLabel(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
}

/**
 * RÉSUMÉ DU JOUR — replié par défaut, en bas de la fiche.
 *
 * Déplié : tous les appels de la journée (pas seulement la session) et les
 * trois prochaines fiches. Les données viennent de `/calls` et de l'aperçu de
 * file ; aucun compteur n'est inventé côté navigateur.
 */
export function DaySummaryCard({
  refreshKey = 0,
  today = null,
}: {
  refreshKey?: number;
  today?: { calls: number; connected: number; rdv: number } | null;
}) {
  const [calls, setCalls] = useState<DayCall[]>([]);
  const [preview, setPreview] = useState<QueuePreview | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      api.calls.list({ limit: '100' }).catch(() => ({ calls: [], total: 0 })),
      api.queue.preview({ limit: 100 }).catch(() => null),
    ]).then(([callResult, queuePreview]) => {
      if (cancelled) return;
      const today = dayKey(new Date());
      setCalls(
        ((callResult.calls ?? []) as DayCall[]).filter((call) => dayKey(call.date) === today),
      );
      setPreview(queuePreview);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [refreshKey]);

  const counts = useMemo(() => {
    if (today) return today;
    const connected = calls.filter(
      (call) => call.result && !['pas_decroche', 'messagerie', 'numero_invalide'].includes(call.result),
    ).length;
    const rdv = calls.filter((call) => call.result === 'rdv_obtenu').length;
    return { calls: calls.length, connected, rdv };
  }, [calls, today]);

  const next = useMemo(() => {
    if (!preview) return [];
    const rows = [
      ...preview.queue.map((lead) => ({
        key: `q-${lead.item.id}`,
        contactId: lead.contact.id,
        businessName: lead.contact.businessName,
        phone: lead.contact.phone,
        reason: lead.item.attempts > 0 ? 'Relance' : 'Nouvelle fiche',
      })),
      ...preview.portfolio.map((contact) => ({
        key: `p-${contact.id}`,
        contactId: contact.id,
        businessName: contact.businessName,
        phone: contact.phone,
        reason: 'Portefeuille',
      })),
    ];
    return rows.slice(0, 3);
  }, [preview]);

  const remaining = preview ? preview.counts.queue + preview.counts.portfolio : null;

  return (
    <details className="group rounded-lg border bg-card" data-testid="day-summary">
      <summary className="flex min-h-[44px] cursor-pointer list-none flex-wrap items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
        <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
        <span>Aujourd’hui : {loading ? '…' : `${counts.calls} appels · ${counts.connected} décrochés · ${counts.rdv} RDV`}</span>
        <Badge variant="outline" className="ml-auto">
          {remaining === null ? 'file' : `${remaining >= 100 ? '100+' : remaining} en attente`}
        </Badge>
        <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <CardContent className="space-y-4 border-t p-4 pt-3">
        <section>
          <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <PhoneCall className="h-3.5 w-3.5" /> Appels de la journée
          </p>
          {calls.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucun appel enregistré aujourd’hui.</p>
          ) : (
            <ul className="divide-y">
              {calls.map((call) => {
                const meta = dispositionMeta(call.result);
                return (
                  <li key={call.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                    <span className="w-12 tabular-nums text-muted-foreground">{timeLabel(call.date)}</span>
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {call.businessName ?? `Prospect #${call.contactId ?? '—'}`}
                    </span>
                    <Badge variant="outline">{meta?.label ?? call.result ?? '—'}</Badge>
                    {call.nextStep && (
                      <span className="w-full text-xs text-muted-foreground sm:w-auto">{call.nextStep}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section>
          <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <CalendarCheck2 className="h-3.5 w-3.5" /> Prochaines fiches
          </p>
          {next.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucune fiche en attente.</p>
          ) : (
            <ul className="space-y-1.5">
              {next.map((row) => (
                <li key={row.key} className="flex flex-wrap items-center gap-2 rounded-md border px-2 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 truncate font-medium">{row.businessName ?? 'Prospect'}</span>
                  <span className="text-xs text-muted-foreground">{row.reason}</span>
                  <span className="tabular-nums text-muted-foreground">{row.phone ?? '—'}</span>
                  <Link to={`/contacts/${row.contactId}`} className="text-xs font-medium text-primary hover:underline">
                    Fiche
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Clock3 className="h-3 w-3" /> Les appels affichés sont ceux de toute la journée.
        </p>
      </CardContent>
    </details>
  );
}
