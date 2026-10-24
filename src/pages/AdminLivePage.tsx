import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Activity, AlertTriangle, BellRing, CheckCircle2, RefreshCw, Radio, Users, TrendingUp,
  MessageCircleQuestion, Megaphone, ChevronDown, ChevronRight, Eye,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Select } from '../components/ui/select';
import { Input } from '../components/ui/input';
import { TeamLiveTable, TeamLiveTotals } from '../components/supervision/TeamLiveTable';
import { BriefReceiptList } from '../components/collab/BriefBanner';
import { BriefCardView } from '../components/collab/BriefCard';
import {
  buildBriefCard,
  hasBriefSectionContent,
  normalizeBriefSections,
  type BriefSectionKey,
} from '../../server/services/briefCards';
import { useLiveEvents } from '../hooks/useLiveEvents';
import {
  api, isRepActive,
  type AlertRow, type BriefPriority, type BriefReceipts, type BriefRow, type Team, type TeamUser,
} from '../lib/api';
import { useAuth } from '../lib/auth';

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

/**
 * Les cinq rubriques du formulaire, dans l'ordre de la carte agent.
 * `buildBriefCard` est la MÊME projection que celle consommée par
 * « Aujourd'hui » : l'aperçu ne peut pas diverger du rendu final.
 */
const BRIEF_FORM_SECTIONS: Array<{
  key: BriefSectionKey;
  label: string;
  placeholder: string;
  multiline: boolean;
}> = [
  { key: 'objective', label: 'Objectif', placeholder: 'But de la journée / de la semaine', multiline: true },
  { key: 'action', label: 'Quoi faire', placeholder: 'La consigne concrète, étape par étape', multiline: true },
  { key: 'timing', label: 'Quand', placeholder: 'Ex. avant 11 h, chaque jour', multiline: false },
  { key: 'audience', label: 'Qui', placeholder: 'Ex. équipe terrain, secteur DE', multiline: false },
  { key: 'expected', label: 'Action attendue', placeholder: 'Ex. confirmer la lecture et appliquer', multiline: false },
];

const EMPTY_BRIEF_SECTIONS: Record<BriefSectionKey, string> = {
  objective: '',
  action: '',
  timing: '',
  audience: '',
  expected: '',
};

export function AdminLivePage() {
  const { isAdmin } = useAuth();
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
  const [briefSections, setBriefSections] = useState<Record<BriefSectionKey, string>>({ ...EMPTY_BRIEF_SECTIONS });
  const [briefNote, setBriefNote] = useState('');
  const [briefPriority, setBriefPriority] = useState<BriefPriority>('normal');
  /** Valeur d'un `<input type="datetime-local">` (heure locale, sans fuseau). */
  const [briefExpiresAt, setBriefExpiresAt] = useState('');
  const [briefMode, setBriefMode] = useState<'all' | 'teams' | 'users'>('all');
  const [teams, setTeams] = useState<Team[]>([]);
  const [agents, setAgents] = useState<TeamUser[]>([]);
  const [selectedTeamIds, setSelectedTeamIds] = useState<number[]>([]);
  const [selectedUserIds, setSelectedUserIds] = useState<number[]>([]);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefs, setBriefs] = useState<BriefRow[]>([]);
  const [expandedBrief, setExpandedBrief] = useState<number | null>(null);
  const [receiptsByBrief, setReceiptsByBrief] = useState<Record<number, BriefReceipts>>({});
  const [loadingReceipts, setLoadingReceipts] = useState<number | null>(null);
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

  const loadBriefs = useCallback(async () => {
    try {
      const res = await api.briefs();
      setBriefs(res.briefs || []);
    } catch {
      /* on garde la dernière liste */
    }
  }, []);

  const loadBriefReferenceData = useCallback(async () => {
    try {
      const [teamRows, userRows] = await Promise.all([api.auth.teams(), api.auth.users()]);
      setTeams(Array.isArray(teamRows) ? teamRows : []);
      // Un admin ne reçoit jamais de brief et un compte désactivé est exclu
      // côté serveur : on ne les propose pas non plus comme cibles.
      setAgents((userRows || []).filter((user: TeamUser) => user.role !== 'admin' && isRepActive(user)));
    } catch {
      /* le sélecteur restera vide ; « toute l'équipe » reste utilisable */
    }
  }, []);

  const toggleTeam = (id: number) => {
    setSelectedTeamIds((prev) => (prev.includes(id) ? prev.filter((value) => value !== id) : [...prev, id]));
  };

  const toggleAgent = (id: number) => {
    setSelectedUserIds((prev) => (prev.includes(id) ? prev.filter((value) => value !== id) : [...prev, id]));
  };

  const targetCount = briefMode === 'teams'
    ? selectedTeamIds.length
    : briefMode === 'users'
      ? selectedUserIds.length
      : agents.length;

  /** Rubriques normalisées : trimées, vides → null. */
  const normalizedSections = useMemo(
    () => normalizeBriefSections({ ...briefSections, note: briefNote }),
    [briefSections, briefNote],
  );

  const expiresAtIso = useMemo(() => {
    if (!briefExpiresAt) return null;
    const date = new Date(briefExpiresAt);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }, [briefExpiresAt]);

  const hasPreviewContent = Boolean(
    briefTitle.trim() || briefNote.trim() || hasBriefSectionContent(normalizedSections),
  );

  /**
   * APERÇU LIVE — construit par le même `buildBriefCard` que le serveur.
   *
   * L'admin voit donc exactement les rubriques, la priorité, l'expiration et
   * la note que le commercial lira, avant de publier.
   */
  const previewCard = useMemo(() => buildBriefCard({
    id: 0,
    title: briefTitle.trim() || 'Titre du brief',
    body: null,
    sections: normalizedSections,
    priority: briefPriority,
    expiresAt: expiresAtIso,
    publishedAt: new Date().toISOString(),
    publishedBy: 'Aperçu admin',
    acked: false,
    ackedAt: null,
    targetCount: Math.max(targetCount, 1),
  }), [briefTitle, normalizedSections, briefPriority, expiresAtIso, targetCount]);

  const publishBrief = async () => {
    if (!briefTitle.trim()) {
      setBriefError('Le titre du brief est requis.');
      return;
    }
    if (briefMode !== 'all' && targetCount === 0) {
      setBriefError(briefMode === 'teams' ? 'Sélectionnez au moins une équipe.' : 'Sélectionnez au moins un agent.');
      return;
    }
    if (!hasBriefSectionContent(normalizedSections)) {
      setBriefError('Renseignez au moins une rubrique : objectif, quoi faire, quand, qui ou action attendue.');
      return;
    }
    setBriefError(null);
    try {
      await api.publishBrief({
        title: briefTitle.trim(),
        // Briefs 2.0 : le formulaire est STRUCTURÉ. `body` n'est plus envoyé ;
        // le serveur dérive un corps lisible depuis les rubriques pour les
        // consommateurs historiques.
        sections: normalizedSections,
        priority: briefPriority,
        expiresAt: expiresAtIso,
        // Un seul mode à la fois ; le serveur combine malgré tout userIds et
        // teamIds en union (contrat Briefs 2.0).
        ...(briefMode === 'teams' ? { teamIds: selectedTeamIds } : {}),
        ...(briefMode === 'users' ? { userIds: selectedUserIds } : {}),
      });
      setBriefTitle('');
      setBriefSections({ ...EMPTY_BRIEF_SECTIONS });
      setBriefNote('');
      setBriefPriority('normal');
      setBriefExpiresAt('');
      await loadBriefs();
    } catch (error: any) {
      setBriefError(error?.message || 'Publication impossible.');
    }
  };

  const toggleReceipts = async (briefId: number) => {
    if (expandedBrief === briefId) {
      setExpandedBrief(null);
      return;
    }
    setExpandedBrief(briefId);
    if (receiptsByBrief[briefId]) return;
    setLoadingReceipts(briefId);
    try {
      const receipts = await api.briefReceipts(briefId);
      setReceiptsByBrief((prev) => ({ ...prev, [briefId]: receipts }));
    } catch {
      /* le détail reste indisponible, la ligne de résumé suffit */
    } finally {
      setLoadingReceipts(null);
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
    void loadBriefs();
    void loadBriefReferenceData();
    const t = setInterval(() => {
      void loadTeam();
      void loadAlerts();
      void loadRequests();
      void loadBriefs();
    }, 60_000);
    return () => clearInterval(t);
  }, [loadTeam, loadAlerts, loadRequests, loadBriefs, loadBriefReferenceData]);

  /**
   * Rafraîchissement instantané mais groupé.
   *
   * Un événement métier (début/fin d'appel, claim libéré, alerte, contrat
   * signé) invalide l'instantané d'équipe. On attend 500 ms : un agent qui
   * enchaîne claim → appel → fin ne déclenche qu'un seul GET, pas trois.
   * Le polling de 60 s reste le filet de sécurité si le SSE se coupe.
   */
  const lastNotableEventRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const NOTABLE_KINDS = new Set([
      'call.started',
      'call.completed',
      'queue.claimed',
      'queue.completed',
      'queue.released',
      'alert.triggered',
      'deal.signed',
      // Briefs 2.0 : la liste des reçus se rafraîchit dès la publication.
      'brief.published',
    ]);
    const notable = events.filter((e) => NOTABLE_KINDS.has(e.kind) && e.id > lastNotableEventRef.current);
    if (notable.length === 0) return;
    lastNotableEventRef.current = Math.max(...notable.map((e) => e.id));
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void loadTeam();
      void loadAlerts();
      void loadBriefs();
    }, 500);
  }, [events, loadAlerts, loadTeam, loadBriefs]);

  useEffect(() => () => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
  }, []);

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
    overdue: acc.overdue + m.dueFollowUps,
  }), { calls: 0, rdv: 0, revenue: 0, overdue: 0 }), [members]);

  // Garde de rôle APRÈS tous les hooks : les hooks ne doivent jamais être
  // conditionnels (crash React si le rôle change en cours de session).
  if (!isAdmin) {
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
          <h1 className="text-2xl font-bold">Supervision</h1>
          <p className="text-sm text-muted-foreground">
            {members.length} commercial{members.length > 1 ? 's' : ''} · {totals.calls} appel{totals.calls > 1 ? 's' : ''} aujourd'hui ·{' '}
            {totals.rdv} RDV · {totals.revenue.toLocaleString('fr-CH')} EUR signés ce mois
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

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label htmlFor="brief-priority" className="text-xs font-medium text-muted-foreground">Priorité</label>
                  <Select
                    id="brief-priority"
                    className="w-full"
                    value={briefPriority}
                    onChange={(e) => setBriefPriority(e.target.value as BriefPriority)}
                  >
                    <option value="normal">Normale</option>
                    <option value="important">Importante</option>
                    <option value="urgent">Urgente</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="brief-expiry" className="text-xs font-medium text-muted-foreground">Expiration</label>
                  <Input
                    id="brief-expiry"
                    type="datetime-local"
                    value={briefExpiresAt}
                    onChange={(e) => setBriefExpiresAt(e.target.value)}
                    aria-label="Date d'expiration du brief"
                  />
                </div>
              </div>

              {/* Les cinq rubriques : le brief est une fiche, pas un pavé. */}
              <fieldset className="space-y-2 rounded-md border border-border p-2">
                <legend className="px-1 text-xs font-medium text-muted-foreground">Rubriques du brief</legend>
                {BRIEF_FORM_SECTIONS.map((section) => (
                  <div key={section.key} className="space-y-0.5">
                    <label htmlFor={`brief-section-${section.key}`} className="text-xs font-medium text-muted-foreground">
                      {section.label}
                    </label>
                    {section.multiline ? (
                      <textarea
                        id={`brief-section-${section.key}`}
                        className="min-h-[52px] w-full rounded-md border border-input bg-background p-2 text-sm"
                        placeholder={section.placeholder}
                        value={briefSections[section.key]}
                        onChange={(e) => setBriefSections((prev) => ({ ...prev, [section.key]: e.target.value }))}
                        aria-label={section.label}
                      />
                    ) : (
                      <Input
                        id={`brief-section-${section.key}`}
                        placeholder={section.placeholder}
                        value={briefSections[section.key]}
                        onChange={(e) => setBriefSections((prev) => ({ ...prev, [section.key]: e.target.value }))}
                        aria-label={section.label}
                      />
                    )}
                  </div>
                ))}
                <div className="space-y-0.5">
                  <label htmlFor="brief-note" className="text-xs font-medium text-muted-foreground">
                    Note complémentaire (optionnelle)
                  </label>
                  <textarea
                    id="brief-note"
                    className="min-h-[44px] w-full rounded-md border border-input bg-background p-2 text-sm"
                    placeholder="Précision libre, affichée à part sur la carte"
                    value={briefNote}
                    onChange={(e) => setBriefNote(e.target.value)}
                    aria-label="Note complémentaire"
                  />
                </div>
              </fieldset>

              {/* Ciblage Briefs 2.0 : toute l'équipe, des équipes, ou des agents. */}
              <div className="space-y-1.5">
                <label htmlFor="brief-target-mode" className="text-xs font-medium text-muted-foreground">
                  Destinataires
                </label>
                <Select
                  id="brief-target-mode"
                  className="w-full"
                  value={briefMode}
                  onChange={(e) => {
                    setBriefMode(e.target.value as 'all' | 'teams' | 'users');
                    setBriefError(null);
                  }}
                >
                  <option value="all">Toute l&apos;équipe</option>
                  <option value="teams">Équipes</option>
                  <option value="users">Agents</option>
                </Select>

                {briefMode === 'teams' && (
                  <fieldset className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                    <legend className="sr-only">Équipes destinataires</legend>
                    {teams.length === 0 ? (
                      <p className="text-xs text-muted-foreground">Aucune équipe disponible.</p>
                    ) : teams.map((team) => (
                      <label key={team.id} className="flex cursor-pointer items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-input accent-primary"
                          checked={selectedTeamIds.includes(team.id)}
                          onChange={() => toggleTeam(team.id)}
                          aria-label={`Cibler l'équipe ${team.name}`}
                        />
                        <span className="min-w-0 truncate">{team.name}</span>
                        {team.members && (
                          <span className="ml-auto text-xs text-muted-foreground">{team.members.length}</span>
                        )}
                      </label>
                    ))}
                  </fieldset>
                )}

                {briefMode === 'users' && (
                  <fieldset className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                    <legend className="sr-only">Agents destinataires</legend>
                    {agents.length === 0 ? (
                      <p className="text-xs text-muted-foreground">Aucun agent actif.</p>
                    ) : agents.map((agent) => (
                      <label key={agent.id} className="flex cursor-pointer items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-input accent-primary"
                          checked={selectedUserIds.includes(agent.id)}
                          onChange={() => toggleAgent(agent.id)}
                          aria-label={`Cibler ${agent.name}`}
                        />
                        <span className="min-w-0 truncate">{agent.name}</span>
                        {agent.teamId != null && (
                          <span className="ml-auto text-xs text-muted-foreground">
                            {teams.find((team) => team.id === agent.teamId)?.name ?? ''}
                          </span>
                        )}
                      </label>
                    ))}
                  </fieldset>
                )}

                <p data-testid="brief-target-summary" className="text-xs text-muted-foreground">
                  {briefMode === 'all'
                    ? `${agents.length} agent${agents.length > 1 ? 's' : ''} actif${agents.length > 1 ? 's' : ''} — toute l'équipe`
                    : briefMode === 'teams'
                      ? `${selectedTeamIds.length} équipe${selectedTeamIds.length > 1 ? 's' : ''} sélectionnée${selectedTeamIds.length > 1 ? 's' : ''}`
                      : `${selectedUserIds.length} agent${selectedUserIds.length > 1 ? 's' : ''} sélectionné${selectedUserIds.length > 1 ? 's' : ''}`}
                </p>
              </div>

              {briefError && (
                <p role="alert" className="text-xs text-destructive">{briefError}</p>
              )}
              <Button
                size="sm"
                onClick={() => void publishBrief()}
                disabled={!briefTitle.trim() || (briefMode !== 'all' && targetCount === 0)}
              >
                Publier le brief
              </Button>

              {/* Aperçu live : MÊME projection et MÊME composant que l'agent. */}
              {hasPreviewContent && (
                <div className="space-y-1.5 border-t border-border pt-3" data-testid="brief-live-preview">
                  <p className="text-xs font-medium text-muted-foreground">Aperçu — ce que le commercial lira</p>
                  <BriefCardView brief={previewCard} preview />
                </div>
              )}
            </div>

            {/* Briefs 2.0 — accusés de lecture des derniers briefs. */}
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-xs font-medium text-muted-foreground">Derniers briefs — accusés de lecture</p>
              {briefs.length === 0 ? (
                <p className="text-sm text-muted-foreground">Aucun brief publié.</p>
              ) : (
                <ul className="max-h-64 divide-y overflow-y-auto">
                  {briefs.slice(0, 8).map((brief) => {
                    const open = expandedBrief === brief.id;
                    return (
                      <li key={brief.id} className="py-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="truncate text-sm font-medium">{brief.title}</p>
                              {brief.priority === 'urgent' && <Badge variant="destructive">Urgent</Badge>}
                              {brief.priority === 'important' && <Badge variant="default">Important</Badge>}
                              {brief.expired && <Badge variant="outline">Expiré</Badge>}
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {brief.ackedBy}/{brief.targetCount} ont lu
                              {brief.targetCount > brief.ackedBy ? ` · ${brief.targetCount - brief.ackedBy} en attente` : ''}
                            </p>
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-expanded={open}
                            onClick={() => void toggleReceipts(brief.id)}
                          >
                            {open ? (
                              <ChevronDown className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            Détails
                          </Button>
                        </div>
                        {open && (
                          <BriefReceiptList
                            receipts={receiptsByBrief[brief.id] ?? null}
                            loading={loadingReceipts === brief.id}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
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
          <TeamLiveTotals members={members} />
        </CardHeader>
        <CardContent className="p-0">
          <TeamLiveTable
            members={members}
            renderAction={(member) => (
              <Button asChild size="sm" variant="outline">
                <Link
                  to={`/admin/agents/${member.userId}`}
                  title={`Voir ${member.name} en lecture seule`}
                  aria-label={`Voir ${member.name} en lecture seule`}
                  className="whitespace-nowrap"
                >
                  <Eye className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  Vue agent
                </Link>
              </Button>
            )}
          />
        </CardContent>
      </Card>

      <p className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
        <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
        Compteurs = journée en cours (heure locale) ; CA = contrats signés du mois en cours.
      </p>
    </div>
  );
}