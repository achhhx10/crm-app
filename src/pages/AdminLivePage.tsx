import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Activity, AlertTriangle, BellRing, CheckCircle2, RefreshCw, Radio, Users, TrendingUp, CalendarClock,
  MessageCircleQuestion, Megaphone,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Select } from '../components/ui/select';
import { Input } from '../components/ui/input';
import { useLiveEvents } from '../hooks/useLiveEvents';
import { api, type AlertRow } from '../lib/api';

/**
 * Poste de commandement (cahier des charges §4 A-P0-1, P1).
 * Trois zones : le fil d'activité live, l'équipe en direct, les alertes actives.
 * Aucun onglet à surveiller : la page reacts aux événements SSE reçus.
 */
const KIND_FILTERS: Array<{ value: string; label: string }> = [
  { value: 'all', label: 'Tout' },
  { value: 'call.logged', label: 'Appels' },
  { value: 'contact.stage_changed', label: 'Stages' },
  { value: 'deal.signed', label: 'Contrats' },
  { value: 'contact.created', label: 'Nouveaux prospects' },
  { value: 'alert.triggered', label: 'Alertes' },
  { value: 'contact.blocked', label: 'Opt-out' },
  { value: 'contact.assigned', label: 'Assignations' },
];

const timeFmt = new Intl.DateTimeFormat('fr-CH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function AdminLivePage() {
  const user = JSON.parse(localStorage.getItem('crm_user') || '{}');
  const navigate = useNavigate();
  const [members, setMembers] = useState<Awaited<ReturnType<typeof api.teamsLive>>['members']>([]);
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);
  const [kind, setKind] = useState('all');
  const [actor, setActor] = useState('all');
  const [busy, setBusy] = useState(false);
  const [requests, setRequests] = useState<Awaited<ReturnType<typeof api.requests>>['requests']>([]);
  const [replyFor, setReplyFor] = useState<number | null>(null);
  const [replyText, setReplyText] = useState('');
  const [briefTitle, setBriefTitle] = useState('');
  const [briefBody, setBriefBody] = useState('');
  const [digestHtml, setDigestHtml] = useState<string | null>(null);
  const { events, connected } = useLiveEvents(200);

  const loadTeam = useCallback(async () => {
    try {
      const res = await api.teamsLive();
      setMembers(res.members || []);
      setGeneratedAt(res.generatedAt);
    } catch {
      /* on garde le dernier instantané */
    }
  }, []);

  const loadAlerts = useCallback(async () => {
    try {
      const res = await api.adminAlerts('open');
      setAlerts(res.alerts || []);
    } catch {
      /* idem */
    }
  }, []);

  const loadRequests = useCallback(async () => {
    try {
      const res = await api.requests('open');
      setRequests(res.requests || []);
    } catch {
      /* idem */
    }
  }, []);

  const sendReply = async (id: number) => {
    try {
      await api.answerRequest(id, replyText);
      setReplyFor(null);
      setReplyText('');
      await loadRequests();
    } catch {
      /* on retentera */
    }
  };

  const closeRequest = async (id: number) => {
    try {
      await api.closeRequest(id);
      await loadRequests();
    } catch {
      /* idem */
    }
  };

  const publishBrief = async () => {
    if (!briefTitle.trim()) return;
    try {
      await api.publishBrief({ title: briefTitle.trim(), body: briefBody.trim() || null });
      setBriefTitle('');
      setBriefBody('');
    } catch {
      /* idem */
    }
  };

  const previewDigest = async () => {
    try {
      const res = await api.digestPreview();
      setDigestHtml(res.html);
    } catch {
      /* idem */
    }
  };

  const evaluate = useCallback(async () => {
    setBusy(true);
    try {
      await api.evaluateAlerts();
      await Promise.all([loadAlerts(), loadTeam()]);
    } finally {
      setBusy(false);
    }
  }, [loadAlerts, loadTeam]);

  // Rafraîchissement automatique : le flux met à jour le fil ; l'équipe et
  // les alertes suivent un rythme plus lent (60 s) + à chaque événement notable.
  useEffect(() => {
    void loadTeam();
    void loadAlerts();
    void loadRequests();
    const t = setInterval(() => {
      void loadTeam();
      void loadAlerts();
      void loadRequests();
    }, 60_000);
    return () => clearInterval(t);
  }, [loadTeam, loadAlerts, loadRequests]);

  useEffect(() => {
    const notable = events.some((e) => e.kind === 'deal.signed' || e.kind === 'alert.triggered');
    if (notable) {
      void loadAlerts();
      void loadTeam();
    }
  }, [events, loadAlerts, loadTeam]);

  const ack = async (id: number) => {
    try {
      await api.ackAlert(id);
      setAlerts((prev) => prev.filter((a) => a.id !== id));
    } catch {
      /* on retentera au prochain rafraîchissement */
    }
  };

  const filteredEvents = useMemo(
    () => events
      .filter((e) => (kind === 'all' ? true : e.kind === kind))
      .filter((e) => (actor === 'all' ? true : String(e.actorUserId ?? '') === actor))
      .slice(0, 50),
    [events, kind, actor],
  );

  const totals = useMemo(() => members.reduce((acc, m) => ({
    calls: acc.calls + m.callsToday,
    rdv: acc.rdv + m.rdvToday,
    revenue: acc.revenue + m.revenue,
    overdue: acc.overdue + m.overdue,
  }), { calls: 0, rdv: 0, revenue: 0, overdue: 0 }), [members]);

  // Garde de rôle APRÈS tous les hooks : les hooks ne doivent jamais être
  // conditionnels (crash React si le rôle change en cours de session).
  if (user.role !== 'admin') {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div>
          <h1 className="text-2xl font-bold">Poste de commandement</h1>
          <p className="text-sm text-muted-foreground">
            {members.length} commercial{members.length > 1 ? 's' : ''} · {totals.calls} appel{totals.calls > 1 ? 's' : ''} aujourd'hui ·{' '}
            {totals.rdv} RDV · {totals.revenue.toLocaleString('fr-CH')} CHF signés ce mois
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={connected ? 'default' : 'secondary'}>
            <Radio className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {connected ? 'Direct' : 'Polling'}
          </Badge>
          <Button variant="outline" onClick={() => void evaluate()} disabled={busy}>
            <RefreshCw className={`mr-2 h-4 w-4 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />
            {busy ? 'Vérification…' : 'Vérifier maintenant'}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Zone (a) — fil d'activité live */}
        <Card className="lg:col-span-2">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-primary" aria-hidden="true" />
                Fil d'activité
              </CardTitle>
              <div className="flex gap-2">
                <Select className="w-auto" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Filtrer par type">
                  {KIND_FILTERS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                </Select>
                <Select className="w-auto" value={actor} onChange={(e) => setActor(e.target.value)} aria-label="Filtrer par commercial">
                  <option value="all">Toute l'équipe</option>
                  {members.map((m) => <option key={m.userId} value={String(m.userId)}>{m.name}</option>)}
                </Select>
              </div>
            </div>
            <CardDescription>Mises à jour poussées, sans actualiser.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul aria-live="polite" className="max-h-[420px] divide-y overflow-y-auto">
              {filteredEvents.length === 0 && (
                <li className="py-3 text-sm text-muted-foreground">Aucune activité pour ce filtre.</li>
              )}
              {filteredEvents.map((e) => (
                <li key={e.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2 text-sm">
                  <time className="w-16 shrink-0 text-xs tabular-nums text-muted-foreground" dateTime={e.createdAt}>
                    {timeFmt.format(new Date(e.createdAt))}
                  </time>
                  <span className="font-medium">{e.actorName ?? 'Système'}</span>
                  <span className="min-w-0 flex-1 text-muted-foreground">
                    {e.contactId ? (
                      <Link to={`/contacts/${e.contactId}`} className="underline-offset-2 hover:underline">{e.summary}</Link>
                    ) : e.summary}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>

        {/* Zone (c) — alertes actives */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BellRing className="h-4 w-4 text-primary" aria-hidden="true" />
              Alertes {alerts.length > 0 && <Badge variant="destructive">{alerts.length}</Badge>}
            </CardTitle>
            <CardDescription>Acquitter, traiter ou ouvrir la fiche.</CardDescription>
          </CardHeader>
          <CardContent>
            {alerts.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucune alerte ouverte. Le poste est calme.</p>
            ) : (
              <ul className="max-h-[420px] divide-y overflow-y-auto">
                {alerts.map((a) => (
                  <li key={a.id} className="py-3">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm">{a.summary}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {a.ruleCode} · {timeFmt.format(new Date(a.openedAt))}
                        </p>
                        <div className="mt-1.5 flex gap-2">
                          <Button size="sm" variant="outline" onClick={() => void ack(a.id)}>
                            <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Acquitter
                          </Button>
                          {a.contactId && (
                            <Button size="sm" variant="ghost" onClick={() => navigate(`/contacts/${a.contactId}`)}>
                              Ouvrir la fiche
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Zone (d) — demandes des reps + briefs + digest */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <MessageCircleQuestion className="h-4 w-4 text-primary" aria-hidden="true" />
              Demandes des commerciaux {requests.length > 0 && <Badge variant="destructive">{requests.length}</Badge>}
            </CardTitle>
            <CardDescription>Répondre notifie le rep dans la seconde.</CardDescription>
          </CardHeader>
          <CardContent>
            {requests.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucune demande en attente.</p>
            ) : (
              <ul className="max-h-[420px] divide-y overflow-y-auto">
                {requests.map((r) => (
                  <li key={r.id} className="py-3">
                    <p className="text-sm">
                      <span className="font-medium">{r.requestedByName ?? 'Rep'}</span> — {r.reasonCode}
                      {r.contactName ? ` · ${r.contactName}` : ''}
                    </p>
                    {r.message && <p className="mt-1 text-sm text-muted-foreground">{r.message}</p>}
                    {replyFor === r.id ? (
                      <div className="mt-2 space-y-2">
                        <textarea
                          className="min-h-[70px] w-full rounded-md border border-input bg-background p-2 text-sm"
                          placeholder="Ta réponse…"
                          value={replyText}
                          onChange={(e) => setReplyText(e.target.value)}
                          aria-label={`Réponse à la demande ${r.id}`}
                        />
                        <div className="flex gap-2">
                          <Button size="sm" onClick={() => void sendReply(r.id)} disabled={!replyText.trim()}>Répondre</Button>
                          <Button size="sm" variant="ghost" onClick={() => setReplyFor(null)}>Annuler</Button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-2 flex gap-2">
                        <Button size="sm" variant="outline" onClick={() => { setReplyFor(r.id); setReplyText(''); }}>Répondre</Button>
                        <Button size="sm" variant="ghost" onClick={() => void closeRequest(r.id)}>Clôturer</Button>
                        {r.contactId && (
                          <Button size="sm" variant="ghost" onClick={() => navigate(`/contacts/${r.contactId}`)}>Voir le prospect</Button>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Megaphone className="h-4 w-4 text-primary" aria-hidden="true" />
              Briefs & digest
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Input placeholder="Titre du brief" value={briefTitle} onChange={(e) => setBriefTitle(e.target.value)} aria-label="Titre du brief" />
              <textarea
                className="min-h-[70px] w-full rounded-md border border-input bg-background p-2 text-sm"
                placeholder="Instruction à l'équipe (ex. Semaine pro DE : script allemand en priorité)"
                value={briefBody}
                onChange={(e) => setBriefBody(e.target.value)}
                aria-label="Corps du brief"
              />
              <Button size="sm" onClick={() => void publishBrief()} disabled={!briefTitle.trim()}>Publier à l&apos;équipe</Button>
            </div>
            <div className="space-y-2 border-t border-border pt-3">
              <Button size="sm" variant="outline" onClick={() => void previewDigest()}>Aperçu du digest du jour</Button>
              <Button size="sm" variant="ghost" onClick={() => void api.digestSend().then(() => alert('Digest mis en file d’envoi.'))}>Envoyer le digest</Button>
              {digestHtml && (
                <iframe
                  title="Aperçu du digest"
                  className="h-72 w-full rounded-md border border-border bg-white"
                  srcDoc={digestHtml}
                />
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Zone (b) — tableau d'équipe */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" aria-hidden="true" />
            Équipe en direct
          </CardTitle>
          <CardDescription>
            {generatedAt ? `Instantané de ${timeFmt.format(new Date(generatedAt))}` : 'Chargement…'}
            {totals.overdue > 0 && ` · ${totals.overdue} relances échues en cours`}
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-6 py-2 font-medium">Commercial</th>
                  <th className="px-3 py-2 font-medium">Statut</th>
                  <th className="px-3 py-2 text-right font-medium">Appels</th>
                  <th className="px-3 py-2 text-right font-medium">RDV</th>
                  <th className="px-3 py-2 text-right font-medium">Devis</th>
                  <th className="px-3 py-2 text-right font-medium">Signés (mois)</th>
                  <th className="px-3 py-2 text-right font-medium">CA mois</th>
                  <th className="px-6 py-2 text-right font-medium">Retards</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {members.map((m) => (
                  <tr key={m.userId}>
                    <td className="px-6 py-2.5">
                      <span className="font-medium">{m.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {m.lastActivityAt
                          ? `dernière action ${timeFmt.format(new Date(m.lastActivityAt))}`
                          : 'aucune activité enregistrée'}
                      </span>
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge variant={m.status === 'actif' ? 'default' : m.status === 'inactif' ? 'secondary' : 'outline'}>
                        {m.status === 'actif' ? 'En poste' : m.status === 'inactif' ? 'Inactif' : 'Hors ligne'}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{m.callsToday}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{m.rdvToday}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{m.dealsOpen}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{m.dealsSigned}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {m.revenue.toLocaleString('fr-CH')} CHF
                    </td>
                    <td className="px-6 py-2.5 text-right tabular-nums">
                      {m.overdue > 0 ? (
                        <span className="inline-flex items-center gap-1 text-destructive">
                          <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" /> {m.overdue}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                ))}
                {members.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-6 py-6 text-center text-muted-foreground">
                      Aucun commercial avec le rôle « demarcheur ». Créez-les dans Utilisateurs.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <p className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
        <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
        Compteurs = journée en cours (heure locale) ; CA = contrats signés du mois en cours.
      </p>
    </div>
  );
}