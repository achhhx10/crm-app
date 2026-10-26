import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  HeartPulse,
  ListChecks,
  Mail,
  Radio,
  RefreshCw,
  Upload,
  Users,
  Wifi,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Skeleton } from '../../components/ui/skeleton';
import { api, type ObservabilitySnapshot, type ObservabilityWorkerSummary } from '../../lib/api';
import { formatDateTime } from '../../lib/utils';
import { cn } from '../../lib/utils';

/**
 * SANTÉ DU SERVICE (admin) — `/admin/health`.
 *
 * Objectif : répondre en un écran à « qu'est-ce qui est cassé, et depuis
 * quand ? ». La page ne fait que LIRE `/api/admin/observability` ; elle ne
 * propose aucune action de maintenance (redémarrer un worker, relancer un
 * import) : une action destructive dans un cockpit consulté en pleine panne
 * est un piège. Les remèdes sont dans docs/operations.md.
 *
 * Rafraîchissement toutes les 10 s + bouton manuel. Le dernier état valide est
 * CONSERVÉ si un rafraîchissement échoue : l'incident ne doit pas effacer la
 * dernière mesure connue, sinon on perd le contexte au pire moment.
 */

const REFRESH_MS = 10_000;

export type HealthTone = 'ready' | 'degraded' | 'error';

export interface HealthStatus {
  tone: HealthTone;
  label: string;
  detail: string;
}

/** Dérivation PURE de l'état global, réutilisée par le rendu et les tests. */
export function deriveHealthStatus(snapshot: ObservabilitySnapshot): HealthStatus {
  if (!snapshot.db.ok) {
    return {
      tone: 'error',
      label: 'Erreur',
      detail: 'La base de données ne répond pas. Les compteurs de file et d’imports sont indisponibles.',
    };
  }
  const stopped = (Object.entries(snapshot.workers) as Array<[string, ObservabilityWorkerSummary]>)
    .filter(([, worker]) => !worker.running)
    .map(([name]) => name);
  const busDown = snapshot.eventBus.mode === 'pg' && !snapshot.eventBus.listening;
  if (stopped.length > 0 || busDown) {
    const parts: string[] = [];
    if (stopped.length > 0) parts.push(`${stopped.length} worker(s) arrêté(s)`);
    if (busDown) parts.push('bus PG non écouté');
    return {
      tone: 'degraded',
      label: 'Dégradé',
      detail: `${parts.join(' · ')}. Le service répond mais une partie du fond ne tourne pas.`,
    };
  }
  return {
    tone: 'ready',
    label: 'Opérationnel',
    detail: 'Base, bus d’événements et trois workers disponibles.',
  };
}

const TONE_STYLES: Record<HealthTone, { card: string; badge: 'success' | 'warning' | 'destructive'; icon: React.ComponentType<{ className?: string }> }> = {
  ready: { card: 'border-success/40 bg-success/5', badge: 'success', icon: CheckCircle2 },
  degraded: { card: 'border-warning/40 bg-warning/5', badge: 'warning', icon: AlertTriangle },
  error: { card: 'border-destructive/40 bg-destructive/5', badge: 'destructive', icon: AlertTriangle },
};

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) return `${days} j ${hours} h`;
  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, '0')} min`;
  return `${minutes} min`;
}

function formatMegabytes(bytes: number): string {
  return `${(Number(bytes || 0) / (1024 * 1024)).toFixed(1)} Mo`;
}

function Stat({ label, value, testId }: { label: string; value: React.ReactNode; testId?: string }) {
  return (
    <div className="rounded-md border bg-muted/30 p-3" data-testid={testId}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function StatusBadge({ ok, okLabel = 'OK', koLabel = 'Arrêté' }: { ok: boolean; okLabel?: string; koLabel?: string }) {
  return (
    <Badge variant={ok ? 'success' : 'destructive'} aria-label={ok ? okLabel : koLabel}>
      {ok ? okLabel : koLabel}
    </Badge>
  );
}

function workerResult(worker: ObservabilityWorkerSummary, kind: 'expiry' | 'cadence' | 'import'): string | null {
  const result = worker.lastResult;
  if (!result) return null;
  if (kind === 'expiry') {
    return `${result.expiredClaims ?? 0} claim(s) expiré(s), ${result.releasedItems ?? 0} fiche(s) remise(s)`;
  }
  if (kind === 'cadence') {
    return `${result.requeued ?? 0} relance(s) remise(s), ${result.slaBreaches ?? 0} SLA`;
  }
  return result.jobId
    ? `job #${result.jobId} — ${result.status ?? 'en cours'}`
    : 'aucun job pris';
}

function WorkerRow({
  name,
  label,
  worker,
  kind,
}: {
  name: string;
  label: string;
  worker: ObservabilityWorkerSummary;
  kind: 'expiry' | 'cadence' | 'import';
}) {
  const result = workerResult(worker, kind);
  return (
    <div className="rounded-md border p-3" data-testid={`worker-${name}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        <StatusBadge ok={worker.running} okLabel="En marche" koLabel="Arrêté" />
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Dernier passage : {worker.lastRunAt ? formatDateTime(worker.lastRunAt) : 'jamais'}
      </p>
      {result && <p className="mt-1 text-xs text-muted-foreground">{result}</p>}
      {worker.lastError && (
        <p className="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive" data-testid={`worker-${name}-error`}>
          {worker.lastError}
        </p>
      )}
    </div>
  );
}

/**
 * Vue PURE (sans fetch) : c'est elle que les tests E2E rendent en SSR avec une
 * charge utile figée. La page se contente de l'alimenter.
 */
export function HealthDashboard({
  snapshot,
  lastUpdated,
  refreshing = false,
  error = null,
}: {
  snapshot: ObservabilitySnapshot;
  lastUpdated?: string | null;
  refreshing?: boolean;
  error?: string | null;
}) {
  const health = deriveHealthStatus(snapshot);
  const tone = TONE_STYLES[health.tone];
  const ToneIcon = tone.icon;
  const counters = snapshot.eventBus.counters ?? {};

  return (
    <div className="space-y-6" data-testid="health-dashboard">
      {error && (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Dernier rafraîchissement impossible : {error}. L’état affiché est le dernier état connu.
        </div>
      )}

      <Card className={cn('overflow-hidden', tone.card)} data-testid="health-overall">
        <CardContent className="flex flex-col gap-4 p-6 md:flex-row md:items-center md:justify-between">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 rounded-full bg-background/60 p-2">
              <ToneIcon className="h-6 w-6" aria-hidden="true" />
            </span>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">État global</p>
              <p className="text-2xl font-semibold" role="status" aria-live="polite" data-testid="health-status-label">
                {health.label}
              </p>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{health.detail}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Badge variant={tone.badge} aria-label={`État : ${health.label}`}>{health.label}</Badge>
            <div className="text-right text-xs text-muted-foreground">
              <p>Dernière mesure : {lastUpdated ? formatDateTime(lastUpdated) : formatDateTime(snapshot.timestamp)}</p>
              <p>{refreshing ? 'Rafraîchissement…' : 'Rafraîchissement auto toutes les 10 s'}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Card data-testid="health-db">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-base"><Database className="h-4 w-4" aria-hidden="true" />Base de données</CardTitle>
              <StatusBadge ok={snapshot.db.ok} okLabel="OK" koLabel="Erreur" />
            </div>
            <CardDescription>Latence de `SELECT 1` et pool applicatif.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Latence" value={snapshot.db.latencyMs === null ? '—' : `${snapshot.db.latencyMs} ms`} testId="health-db-latency" />
              <Stat label="Pool total" value={snapshot.db.pool.total} />
              <Stat label="Pool libres" value={snapshot.db.pool.idle} />
              <Stat label="En attente" value={snapshot.db.pool.waiting} />
            </div>
          </CardContent>
        </Card>

        <Card data-testid="health-event-bus">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-base"><Radio className="h-4 w-4" aria-hidden="true" />Bus d’événements</CardTitle>
              <Badge variant={snapshot.eventBus.listening || snapshot.eventBus.mode === 'memoire' ? 'success' : 'warning'}>
                {snapshot.eventBus.listening ? 'À l’écoute' : snapshot.eventBus.mode === 'memoire' ? 'Mémoire' : 'Non écouté'}
              </Badge>
            </div>
            <CardDescription>Mode {snapshot.eventBus.mode === 'pg' ? 'PostgreSQL LISTEN/NOTIFY' : 'mémoire (mono-instance)'} · canal {snapshot.eventBus.channel}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Publiés" value={counters.publies ?? 0} />
              <Stat label="Reçus" value={counters.recus ?? 0} />
              <Stat label="Perdus" value={counters.publiesPerdues ?? 0} />
              <Stat label="Erreurs" value={counters.erreurs ?? 0} />
            </div>
          </CardContent>
        </Card>

        <Card data-testid="health-sse">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base"><Wifi className="h-4 w-4" aria-hidden="true" />Temps réel (SSE)</CardTitle>
            <CardDescription>Connexions ouvertes sur CETTE instance.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Stat label="Connexions SSE" value={snapshot.sse.connections} testId="health-sse-connections" />
            <p className="text-xs text-muted-foreground">
              Chaque client reconnecte automatiquement après coupure et reprend via `Last-Event-ID` / `?cursor=`.
            </p>
          </CardContent>
        </Card>

        <Card className="md:col-span-2 xl:col-span-1" data-testid="health-workers">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base"><Cpu className="h-4 w-4" aria-hidden="true" />Workers</CardTitle>
            <CardDescription>Expiration des claims, cadence des relances, imports.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <WorkerRow name="expiry" label="Expiration des claims" worker={snapshot.workers.expiry} kind="expiry" />
            <WorkerRow name="cadence" label="Cadence & SLA" worker={snapshot.workers.cadence} kind="cadence" />
            <WorkerRow name="import" label="Imports" worker={snapshot.workers.import} kind="import" />
          </CardContent>
        </Card>

        <Card data-testid="health-queue">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base"><ListChecks className="h-4 w-4" aria-hidden="true" />File de travail</CardTitle>
            <CardDescription>Agrégats de toutes les campagnes.</CardDescription>
          </CardHeader>
          <CardContent>
            {snapshot.queue ? (
              <div className="grid grid-cols-2 gap-2">
                <Stat label="En attente" value={snapshot.queue.pending} testId="health-queue-pending" />
                <Stat label="Réservées" value={snapshot.queue.claimed} />
                <Stat label="En cours" value={snapshot.queue.inProgress} />
                <Stat label="Terminées" value={snapshot.queue.done} />
                <Stat label="Claims actifs" value={snapshot.queue.activeClaims} />
                <Stat label="Relances dues" value={snapshot.queue.dueFollowUps} />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground" role="status">Indisponible : la base ne répond pas.</p>
            )}
          </CardContent>
        </Card>

        <Card data-testid="health-imports">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base"><Upload className="h-4 w-4" aria-hidden="true" />Imports</CardTitle>
            <CardDescription>Jobs par état, toutes périodes.</CardDescription>
          </CardHeader>
          <CardContent>
            {snapshot.imports ? (
              <div className="grid grid-cols-2 gap-2">
                <Stat label="En file" value={snapshot.imports.queued} testId="health-imports-queued" />
                <Stat label="En cours" value={snapshot.imports.running} />
                <Stat label="Terminés" value={snapshot.imports.completed} />
                <Stat label="Échoués" value={snapshot.imports.failed} />
                <Stat label="Annulés" value={snapshot.imports.cancelled} />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground" role="status">Indisponible : la base ne répond pas.</p>
            )}
          </CardContent>
        </Card>

        <Card data-testid="health-process">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base"><Activity className="h-4 w-4" aria-hidden="true" />Processus</CardTitle>
            <CardDescription>Mémoire et version, sans identifiant sensible.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex items-center justify-between gap-2"><span className="text-muted-foreground">Mémoire (RSS)</span><span className="font-medium tabular-nums">{formatMegabytes(snapshot.memory.rssBytes)}</span></div>
            <div className="flex items-center justify-between gap-2"><span className="text-muted-foreground">Uptime</span><span className="font-medium tabular-nums">{formatUptime(snapshot.uptime)}</span></div>
            <div className="flex items-center justify-between gap-2"><span className="text-muted-foreground">Version</span><span className="font-medium">{snapshot.version}</span></div>
            <div className="flex items-center justify-between gap-2"><span className="text-muted-foreground">Node</span><span className="font-medium">{snapshot.node}</span></div>
            <div className="flex items-center justify-between gap-2"><span className="text-muted-foreground">PID</span><span className="font-medium tabular-nums">{snapshot.pid}</span></div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-busy="true" aria-label="Chargement de l’état du service">
      {Array.from({ length: 6 }).map((_value, index) => (
        <Card key={index}>
          <CardHeader><Skeleton className="h-5 w-40" /></CardHeader>
          <CardContent className="space-y-3">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-16 w-full" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

export function HealthPage() {
  const [snapshot, setSnapshot] = useState<ObservabilitySnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (auto = false) => {
    if (!auto) setRefreshing(true);
    try {
      const data = await api.observability();
      setSnapshot(data);
      setError(null);
    } catch (err) {
      // On garde `snapshot` : le dernier état connu vaut mieux qu'un écran vide.
      setError(err instanceof Error ? err.message : 'Erreur inconnue');
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => { void load(true); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <HeartPulse className="h-6 w-6 text-primary" aria-hidden="true" />
            Santé du service
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Sondes, base, bus, workers, file et imports. Lecture seule ; les procédures de remise en route sont dans{' '}
            <span className="font-medium">docs/operations.md</span>.
          </p>
        </div>
        <Button variant="outline" onClick={() => void load()} disabled={refreshing} aria-label="Rafraîchir l’état du service">
          <RefreshCw className={cn('mr-2 h-4 w-4', refreshing && 'animate-spin')} aria-hidden="true" />
          Rafraîchir
        </Button>
      </div>

      {loading && !snapshot ? (
        <LoadingState />
      ) : snapshot ? (
        <HealthDashboard snapshot={snapshot} lastUpdated={snapshot.timestamp} refreshing={refreshing} error={error} />
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 p-8 text-center">
            <Users className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
            <p className="font-medium">Cockpit indisponible</p>
            <p className="text-sm text-muted-foreground">{error ?? 'Aucune donnée reçue.'}</p>
          </CardContent>
        </Card>
      )}

      <OutboxCard />
    </div>
  );
}

/**
 * Derniers e-mails transactionnels et leur statut de livraison.
 *
 * La file `outbox` est la seule source : un e-mail « envoyé » n'est pas
 * réinventé ici. Un échec affiche son dernier message d'erreur pour que
 * l'admin sache s'il doit intervenir (SMTP, domaine, destinataire).
 */
function OutboxCard() {
  const [rows, setRows] = useState<Array<{
    id: number;
    toEmail: string;
    subject: string;
    status: string;
    attempts: number;
    lastError: string | null;
    createdAt: string;
  }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.outbox();
      setRows(result.outbox ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File d’envoi indisponible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  return (
    <Card data-testid="health-outbox">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Mail className="h-4 w-4" aria-hidden="true" /> File d’envoi e-mail
        </CardTitle>
        <CardDescription>
          Derniers messages transactionnels, tentatives et dernière erreur. Rafraîchissement 30 s.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loading && rows.length === 0 ? (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun e-mail en file.</p>
        ) : (
          <div className="space-y-2">
            {rows.slice(0, 10).map((row) => (
              <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium">{row.subject}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {row.toEmail} · {formatDateTime(row.createdAt)}
                  </p>
                  {row.lastError && <p className="truncate text-xs text-destructive">{row.lastError}</p>}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs tabular-nums text-muted-foreground">{row.attempts} essai(s)</span>
                  <Badge variant={row.status === 'sent' ? 'success' : row.status === 'failed' ? 'destructive' : 'warning'}>
                    {row.status === 'sent' ? 'Envoyé' : row.status === 'failed' ? 'Échec' : row.status}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
