import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CalendarClock, CheckCircle2, CircleSlash, Coffee, Phone, Target, UserCheck, XCircle } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Select } from '../components/ui/select';
import { api } from '../lib/api';

/**
 * « Ma journée » (cahier des charges §3 D-P0-1/D-P0-2/D-P1-8, P2).
 * Une seule file triée par priorité + le statut de présence en un clic :
 * le rep sait quoi appeler maintenant, l'admin sait qui est en poste.
 */

type Item = Awaited<ReturnType<typeof api.today>>['items'][number];

const KIND_META: Record<string, { label: string; icon: React.ComponentType<{ className?: string }>; badge: 'default' | 'secondary' | 'outline' | 'destructive' }> = {
  rdv: { label: 'Rendez-vous', icon: CalendarClock, badge: 'default' },
  relance: { label: 'Relance', icon: Phone, badge: 'destructive' },
  devis: { label: 'Devis', icon: Target, badge: 'secondary' },
  lead: { label: 'Lead', icon: UserCheck, badge: 'outline' },
};

const PRESENCE_OPTIONS = [
  { value: 'online', label: 'En poste' },
  { value: 'pause', label: 'En pause' },
  { value: 'off', label: 'Hors ligne' },
];

export function TodayPage() {
  const navigate = useNavigate();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.today>> | null>(null);
  const [presence, setPresence] = useState<'online' | 'pause' | 'off'>('off');
  const [target, setTarget] = useState<Awaited<ReturnType<typeof api.myTarget>> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [today, pres, tgt] = await Promise.all([
        api.today(),
        api.presence().catch(() => ({ status: 'off' })),
        api.myTarget().catch(() => null),
      ]);
      setData(today);
      setPresence((pres.status as 'online' | 'pause' | 'off') || 'off');
      setTarget(tgt);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Chargement impossible');
    }
  }, []);

  useEffect(() => {
    void load();
    // Rafraîchissement discret : la file évolue avec les autres écrans du rep.
    const t = setInterval(() => void load(), 120_000);
    return () => clearInterval(t);
  }, [load]);

  const changePresence = async (value: string) => {
    const next = value as 'online' | 'pause' | 'off';
    setPresence(next); // optimiste : le statut est l'action la plus fréquente
    try {
      await api.setPresence(next);
    } catch {
      setPresence((p) => (p === next ? 'off' : p));
    }
  };

  const pct = (done: number, goal: number) => (goal > 0 ? Math.min(100, Math.round((done / goal) * 100)) : 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div>
          <h1 className="text-2xl font-bold">Ma journée</h1>
          <p className="text-sm text-muted-foreground">
            {data ? `${data.remaining} action${data.remaining > 1 ? 's' : ''} à mener · ${data.done.calls} appel${data.done.calls > 1 ? 's' : ''} fait${data.done.calls > 1 ? 's' : ''} aujourd'hui (${data.done.rdv} RDV)` : 'Chargement…'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Coffee className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Select
            className="w-auto"
            value={presence}
            onChange={(e) => void changePresence(e.target.value)}
            aria-label="Statut de présence"
          >
            {PRESENCE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
        </div>
      </div>

      {/* Briefs de l'admin (acquittement explicite) */}
      <BriefsCard />

      {/* Objectif du mois (lecture) */}
      {target?.target && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Target className="h-4 w-4 text-primary" aria-hidden="true" />
              Objectif du mois
            </CardTitle>
            <CardDescription>Réalisé en direct, sans rechargement.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {([
              ['Appels', target.progress.calls, target.target.calls, ''],
              ['RDV', target.progress.rdv, target.target.rdv, ''],
              ['Contrats', target.progress.deals, target.target.deals, ''],
              ['CA signé', target.progress.revenue, target.target.revenue, ' CHF'],
            ] as const).map(([label, done, goal, unit]) => (
              <div key={label}>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="tabular-nums font-medium">{done}{unit} / {goal}{unit}</span>
                </div>
                <div className="mt-1 h-2 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct(done, goal)}%` }} />
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* La file */}
      <Card>
        <CardHeader>
          <CardTitle>File de priorité</CardTitle>
          <CardDescription>RDV à préparer, puis relances échues, devis et leads sans site.</CardDescription>
        </CardHeader>
        <CardContent>
          {error && <p className="text-sm text-destructive">{error}</p>}
          {!error && data?.items.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Rien à faire pour l'instant : ni relance échue, ni devis sans réponse. Profitez pour prospecter.
            </p>
          )}
          <ul className="divide-y">
            {data?.items.map((item: Item) => {
              const meta = KIND_META[item.kind] ?? KIND_META.lead;
              const Icon = meta.icon;
              return (
                <li key={`${item.kind}-${item.contactId}`} className="flex flex-wrap items-center gap-3 py-3">
                  <Badge variant={meta.badge} className="flex items-center gap-1">
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {meta.label}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <Link to={item.link} className="font-medium underline-offset-2 hover:underline">
                      {item.businessName ?? `Prospect #${item.contactId}`}
                    </Link>
                    <p className="text-sm text-muted-foreground">
                      {item.city ? `${item.city} · ` : ''}{item.label}
                      {item.ageDays != null && item.ageDays > 0 ? ` · ${item.ageDays} j` : ''}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => navigate(`/phoning?contact=${item.contactId}`)}>
                      <Phone className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Appeler
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => navigate(item.link)}>
                      Ouvrir
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>

      {/* Rendez-vous à venir */}
      <MyMeetings />

      {/* Demandes à l'admin */}
      <MyRequests />
    </div>
  );
}

function BriefsCard() {
  const [briefs, setBriefs] = useState<Awaited<ReturnType<typeof api.briefs>>['briefs']>([]);
  const [reload, setReload] = useState(0);

  // Briefs 2.0 — la carte ne charge que les non-acquittés : c'est le pendant
  // « page Ma journée » de la bannière globale, qui elle vit dans Layout.
  useEffect(() => {
    api.briefs(true).then((r) => setBriefs(r.briefs || [])).catch(() => setBriefs([]));
  }, [reload]);

  const pending = briefs.filter((b) => !b.acked);
  if (pending.length === 0) return null;

  const ack = async (id: number) => {
    try { await api.ackBrief(id); setReload((n) => n + 1); } catch { /* ignoré */ }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Brief de l&apos;équipe</CardTitle>
        <CardDescription>Instruction de l&apos;admin — à lire une fois.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {pending.map((b) => (
          <div key={b.id} className="rounded-md border border-border p-3 text-sm">
            <p className="font-medium">{b.title}</p>
            {b.body && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{b.body}</p>}
            <div className="mt-2 flex items-center gap-3">
              <Button size="sm" variant="outline" onClick={() => void ack(b.id)}>J&apos;ai lu</Button>
              {b.createdByName && <span className="text-xs text-muted-foreground">par {b.createdByName}</span>}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function MyRequests() {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof api.requests>>['requests']>([]);
  useEffect(() => { api.requests('all').then((r) => setRows(r.requests || [])).catch(() => setRows([])); }, []);
  if (rows.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Mes demandes à l&apos;admin</CardTitle>
        <CardDescription>Réponses reçues ici (et en notification).</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {rows.map((r) => (
            <li key={r.id} className="py-2">
              <p className="font-medium">{r.reasonCode} — {r.contactName ?? 'sans prospect'}</p>
              {r.message && <p className="text-muted-foreground">{r.message}</p>}
              {r.answer && (
                <p className="mt-1 rounded-md bg-primary/5 p-2 text-sm">
                  <span className="font-medium">Réponse : </span>{r.answer}
                </p>
              )}
              <p className="mt-0.5 text-xs text-muted-foreground">{r.status} · {new Date(r.openedAt).toLocaleString('fr-CH')}</p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function MyMeetings() {
  const [meetings, setMeetings] = useState<Awaited<ReturnType<typeof api.myMeetings>>['meetings']>([]);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    api.myMeetings().then((r) => setMeetings(r.meetings || [])).catch(() => setMeetings([]));
  }, [reload]);

  const setStatus = async (id: number, status: string) => {
    try {
      await api.setMeetingStatus(id, status);
      setReload((n) => n + 1);
    } catch {
      /* l'état se resynchronisera au prochain rafraîchissement */
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CalendarClock className="h-4 w-4 text-primary" aria-hidden="true" />
          Mes rendez-vous
        </CardTitle>
        <CardDescription>Planifiés depuis une fiche prospect.</CardDescription>
      </CardHeader>
      <CardContent>
        {meetings.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun rendez-vous à venir.</p>
        ) : (
          <ul className="divide-y">
            {meetings.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <span className="tabular-nums text-muted-foreground">
                  {new Date(m.at).toLocaleString('fr-CH', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                </span>
                <span className="min-w-0 flex-1">
                  {m.businessName && (
                    <Link to={`/contacts/${m.contactId}`} className="font-medium underline-offset-2 hover:underline">
                      {m.businessName}
                    </Link>
                  )}{' '}
                  <span className="text-muted-foreground">· {m.mode}{m.address ? ` · ${m.address}` : ''}</span>
                </span>
                {m.status === 'planifie' ? (
                  <span className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => void setStatus(m.id, 'honore')}>
                      <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Honoré
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void setStatus(m.id, 'annule')}>
                      <XCircle className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Annulé
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void setStatus(m.id, 'manque')}>
                      <CircleSlash className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Raté
                    </Button>
                  </span>
                ) : (
                  <Badge variant="secondary">{m.status}</Badge>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}