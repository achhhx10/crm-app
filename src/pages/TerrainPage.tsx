import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarDays, CloudOff, CloudUpload, Languages, MapPin, RefreshCw, Smartphone, ExternalLink,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Select } from '../components/ui/select';
import { api } from '../lib/api';
import { LANGUAGES } from '../lib/utils';
import {
  isOffline, pendingCount, readJournal, readQueue, syncQueue, type QueuedCall,
} from '../lib/offlineQueue';

/**
 * Terrain (cahier des charges §10, P5) : l'écran du rep en déplacement.
 * - file d'appels hors-ligne + synchronisation observable ;
 * - argumentaires par langue (le rep appelle en DE/IT/FR) ;
 * - agenda de la semaine + itinéraire (lien carte, 0 dépendance) ;
 * - devis partageables : le client ouvre, on voit qu'il a ouvert.
 */
export function TerrainPage() {
  const [online, setOnline] = useState(!isOffline());
  const [pending, setPending] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [syncInfo, setSyncInfo] = useState<string | null>(null);
  const [language, setLanguage] = useState('fr');
  const [scriptList, setScriptList] = useState<Array<{ id: number; kind: string; title: string; body: string }>>([]);
  const [meetings, setMeetings] = useState<Awaited<ReturnType<typeof api.agenda>>['meetings']>([]);
  const [quotes, setQuotes] = useState<Awaited<ReturnType<typeof api.quotes>>['quotes']>([]);

  const refreshLocal = useCallback(() => setPending(pendingCount()), []);

  // Connectivité : le navigateur peut mentir, on écoute ET on surveille.
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    refreshLocal();
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, [refreshLocal]);

  const doSync = useCallback(async () => {
    setSyncing(true);
    try {
      const report = await syncQueue(async (body) => { await api.calls.create(body); });
      setSyncInfo(`${report.sent} envoyé${report.sent > 1 ? 's' : ''}${report.failed ? `, ${report.failed} en échec` : ''}${report.remaining ? `, ${report.remaining} restant(s)` : ''}`);
      refreshLocal();
    } catch {
      setSyncInfo('Synchronisation impossible pour le moment.');
    } finally {
      setSyncing(false);
    }
  }, [refreshLocal]);

  // Retour du réseau : on rejoue automatiquement la file.
  useEffect(() => {
    if (online && pendingCount() > 0) void doSync();
  }, [online, doSync]);

  useEffect(() => {
    api.scripts({ language }).then((r) => setScriptList(r.scripts || [])).catch(() => setScriptList([]));
  }, [language]);

  useEffect(() => {
    const from = new Date(Date.now() - 86_400_000);
    const to = new Date(Date.now() + 7 * 86_400_000);
    api.agenda({ from: from.toISOString(), to: to.toISOString() })
      .then((r) => setMeetings(r.meetings || []))
      .catch(() => setMeetings([]));
    api.quotes().then((r) => setQuotes(r.quotes || [])).catch(() => setQuotes([]));
  }, []);

  const itinerary = meetings
    .filter((m) => m.latitude != null && m.longitude != null && m.status === 'planifie')
    .slice(0, 12);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div>
          <h1 className="text-2xl font-bold">Terrain</h1>
          <p className="text-sm text-muted-foreground">
            {online ? 'Connecté' : 'Hors ligne'} · {pending} appel{pending > 1 ? 's' : ''} en file
            · {meetings.length} rendez-vous sur 7 jours
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={online ? 'default' : 'destructive'}>
            {online ? <Smartphone className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> : <CloudOff className="mr-1 h-3.5 w-3.5" aria-hidden="true" />}
            {online ? 'En ligne' : 'Hors ligne'}
          </Badge>
          <Button variant="outline" onClick={() => void doSync()} disabled={syncing || pending === 0}>
            <CloudUpload className={`mr-2 h-4 w-4 ${syncing ? 'animate-pulse' : ''}`} aria-hidden="true" />
            {syncing ? 'Synchronisation…' : 'Synchroniser'}
          </Button>
        </div>
      </div>

      {syncInfo && (
        <p className="rounded-md bg-primary/5 px-3 py-2 text-sm">Synchronisation : {syncInfo}</p>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Argumentaires par langue */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <Languages className="h-4 w-4 text-primary" aria-hidden="true" />
                Argumentaires
              </CardTitle>
              <Select className="w-auto" value={language} onChange={(e) => setLanguage(e.target.value)} aria-label="Langue">
                {(Object.keys(LANGUAGES) as Array<keyof typeof LANGUAGES>).map((l) => (
                  <option key={l} value={l}>{LANGUAGES[l].label}</option>
                ))}
              </Select>
            </div>
            <CardDescription>Le script suit la langue du prospect : ouvrir la fiche avant d&apos;appeler.</CardDescription>
          </CardHeader>
          <CardContent className="max-h-[420px] space-y-3 overflow-y-auto">
            {scriptList.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucun argumentaire pour cette langue.</p>
            ) : scriptList.map((s) => (
              <details key={s.id} className="rounded-md border border-border p-3 text-sm">
                <summary className="cursor-pointer font-medium">{s.title}</summary>
                <p className="mt-2 whitespace-pre-wrap text-muted-foreground">{s.body}</p>
                <p className="mt-1 text-xs text-muted-foreground">{s.kind}</p>
              </details>
            ))}
          </CardContent>
        </Card>

        {/* Agenda + itinéraire */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CalendarDays className="h-4 w-4 text-primary" aria-hidden="true" />
              Agenda de la semaine
            </CardTitle>
            <CardDescription>
              {itinerary.length > 1 ? 'Plusieurs rendez-vous géolocalisés : un lien pour la feuille de route.' : 'Itinéraire disponible dès que 2 rendez-vous ont des coordonnées.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="max-h-[420px] space-y-2 overflow-y-auto">
            {itinerary.length > 1 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const pts = itinerary
                    .map((m) => `${m.latitude},${m.longitude}`)
                    .join('|');
                  window.open(`https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${pts}`, '_blank');
                }}
              >
                <MapPin className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Itinéraire ({itinerary.length} étapes)
              </Button>
            )}
            {meetings.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucun rendez-vous planifié.</p>
            ) : meetings.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center gap-2 border-b border-border/50 py-2 text-sm last:border-0">
                <span className="tabular-nums text-xs text-muted-foreground">
                  {new Date(m.at).toLocaleString('fr-CH', { weekday: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                </span>
                {m.contactId ? (
                  <Link to={`/contacts/${m.contactId}`} className="font-medium underline-offset-2 hover:underline">
                    {m.businessName ?? `Prospect #${m.contactId}`}
                  </Link>
                ) : <span>{m.mode}</span>}
                {m.city && <span className="text-muted-foreground">· {m.city}</span>}
                {m.address && (
                  <a
                    className="inline-flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline"
                    href={`https://www.openstreetmap.org/search?query=${encodeURIComponent(m.address)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <ExternalLink className="h-3 w-3" aria-hidden="true" /> carte
                  </a>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      {/* Devis partageables */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle>Devis partagés</CardTitle>
            <Button variant="ghost" size="sm" onClick={() => api.quotes().then((r) => setQuotes(r.quotes || []))}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> Actualiser
            </Button>
          </div>
          <CardDescription>Le compteur « vues » dit si le client a ouvert le lien.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {quotes.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">
              Aucun devis partagé. Depuis la fiche d&apos;un prospect ou d&apos;un deal, « Partager le devis » génère un lien client.
            </p>
          ) : (
            <ul className="divide-y text-sm">
              {quotes.map((q) => (
                <li key={q.id} className="flex flex-wrap items-center gap-2 px-6 py-2">
                  <span className="font-medium">{q.businessName ?? q.label}</span>
                  {q.amount != null && <span className="text-muted-foreground">{q.amount} EUR</span>}
                  <Badge variant={q.views > 0 ? 'default' : 'outline'}>{q.views} vue{q.views > 1 ? 's' : ''}</Badge>
                  <code className="truncate text-xs text-muted-foreground">/q/{q.token}</code>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto"
                    onClick={() => { void navigator.clipboard?.writeText(`${window.location.origin}/q/${q.token}`); }}
                  >
                    Copier le lien
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Journal de sync : le rep voit ce qui est parti et ce qui reste */}
      <Card>
        <CardHeader>
          <CardTitle>Journal de synchronisation</CardTitle>
          <CardDescription>Traçabilité terrain : ce qui est parti, ce qui reste en file.</CardDescription>
        </CardHeader>
        <CardContent className="max-h-56 overflow-y-auto">
          <SyncJournal />
        </CardContent>
      </Card>
    </div>
  );
}

function SyncJournal() {
  const [entries, setEntries] = useState(readJournal());
  const [queue, setQueue] = useState<QueuedCall[]>(readQueue());

  useEffect(() => {
    const t = setInterval(() => {
      setEntries(readJournal());
      setQueue(readQueue());
    }, 3000);
    return () => clearInterval(t);
  }, []);

  if (entries.length === 0 && queue.length === 0) {
    return <p className="text-sm text-muted-foreground">Rien à signaler : aucun appel mis en file.</p>;
  }

  return (
    <ul className="divide-y text-sm">
      {queue.slice(-8).reverse().map((c) => (
        <li key={c.clientRef} className="flex flex-wrap items-center gap-2 py-1.5">
          <Badge variant={c.state === 'sent' ? 'default' : c.state === 'failed' ? 'destructive' : 'secondary'}>
            {c.state === 'sent' ? 'envoyé' : c.state === 'failed' ? 'échec' : 'en attente'}
          </Badge>
          <span className="text-xs text-muted-foreground">prospect #{c.contactId}</span>
          <span className="text-xs text-muted-foreground">{new Date(c.createdAt).toLocaleTimeString('fr-CH')}</span>
          {c.error && <span className="text-xs text-destructive">{c.error}</span>}
          <code className="ml-auto truncate text-[10px] text-muted-foreground">{c.clientRef.slice(0, 8)}</code>
        </li>
      ))}
    </ul>
  );
}