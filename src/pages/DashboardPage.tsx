import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams, Link, Navigate } from 'react-router-dom';
import { motion, useReducedMotion } from 'motion/react';
import {
  Banknote, FileText, Target, AlertTriangle, Gift, Phone,
  Radar, CircuitBoard, Users,
} from 'lucide-react';
import {
  api, isAdminUser, scopeSuffix, userFacingErrorMessage,
  type CanonicalRole, type ContactMetrics,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../components/ui/card';
import { Skeleton } from '../components/ui/skeleton';
import { ErrorState } from '../components/ui/error-state';
import { DateRangePicker } from '../components/ui/date-range';
import { LiveFeed } from '../components/dashboard/LiveFeed';
import {
  AgentPerformanceTable,
  type AgentPerformanceRow,
} from '../components/dashboard/AgentPerformanceTable';
import { RadialProgress } from '../components/bits/RadialProgress';
import { MicroBar } from '../components/bits/MicroBar';
import { TrendDelta } from '../components/bits/TrendDelta';
import { FunnelChart, FunnelStep } from '../components/bits/FunnelChart';
import { ActionsPanel, type ActionItem } from '../components/bits/ActionsPanel';
import { CountUp } from '../components/bits/CountUp';
import { useToast } from '../components/ui/toast';
import { formatCurrency, formatDate, formatSource, CALL_RESULTS, OBJECTIONS } from '../lib/utils';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import type { ActivityItem, ObjectionBreakdown, PipelineData } from '../types';

/**
 * TABLEAU DE BORD — ESPACE ADMIN (E1.1).
 *
 * Three levels of reading, most decision first:
 *   1. vital metrics   — money in, money on the table, hit rate
 *   2. funnel          — where prospects are lost between stages
 *   3. tactical table  — which origin actually converts
 *
 * Every figure comes from a route that reads the database. Website visits,
 * inbound requests and ROI are absent on purpose: nothing here records traffic
 * or spend, so showing them would mean showing zeros.
 *
 * ROLE : cet écran est ADMIN. Il contient des agrégats d'équipe
 * (« Performance par démarcheur », pilotage par origine, activité des
 * collègues). Un agent n'y a rien à lire : il est renvoyé vers SON accueil,
 * `/today`, où il ne voit que ses propres chiffres. Le renvoi est fait ici,
 * dans la page, et pas seulement dans le routeur — ainsi, un montage direct
 * de `DashboardPage` (test, SSR, futur embed) reste sûr.
 */
/**
 * Destination d'un AGENT qui ouvre le dashboard d'administration.
 *
 * Écrite en une constante : la page l'utilise pour le renvoi, et le contrat
 * de routes la vérifie. Un agent qui tombe sur `/` atterrit donc chez lui,
 * sur son espace « Aujourd'hui ».
 */
export const AGENT_HOME_PATH = '/today';

/**
 * Le dashboard est-il destiné à l'admin ?
 *
 * Le rôle canonique (`admin` / `agent`) est le SEUL juge : un agent n'a rien
 * à lire dans un écran d'agrégats d'équipe.
 */
export function isDashboardAdminAudience(role: CanonicalRole | null | undefined): boolean {
  return role === 'admin';
}

export function DashboardPage() {
  const { role, status } = useAuth();

  // Session en cours de vérification : on n'affiche ni le dashboard admin ni
  // le renvoi, pour ne pas faire clignoter une destination qui change.
  if (status !== 'authenticated') return null;

  if (!isDashboardAdminAudience(role)) {
    return <Navigate to={AGENT_HOME_PATH} replace />;
  }

  return <AdminDashboard />;
}

function VitalCard({
  icon: Icon,
  title,
  value,
  sub,
  children,
  tone = 'text-primary',
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  value: React.ReactNode;
  sub: React.ReactNode;
  children?: React.ReactNode;
  tone?: string;
}) {
  return (
    <Card className="h-full">
      <CardContent className="p-5">
        <div className="flex items-start justify-between">
          <p className="text-sm font-medium text-muted-foreground">{title}</p>
          <div className={`flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 ${tone}`}>
            <Icon className="h-4 w-4" />
          </div>
        </div>
        <p className="mt-3 font-mono text-3xl font-semibold tabular-nums tracking-tight">{value}</p>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {sub}
        </div>
        {children}
      </CardContent>
    </Card>
  );
}

/**
 * Instantané ATOMIQUE du dashboard.
 *
 * Les douze appels sont enregistrés ensemble : un rafraîchissement raté ne
 * remplace donc jamais une partie des chiffres par des zéros. Un instantané
 * `null` signifie « rien n'a encore été chargé » (échec initial, ou premier
 * chargement en cours) ; l'écran ne doit alors afficher AUCUN compteur.
 */
export interface DashboardSnapshot {
  kpis: any;
  contactMetrics: ContactMetrics | null;
  funnel: FunnelStep[];
  funnelNote: string;
  sources: any[];
  diagnostics: any;
  friction: any;
  sourcesNote: string;
  pipelineData: PipelineData | null;
  agents: AgentPerformanceRow[];
  activity: ActivityItem[];
  objections: ObjectionBreakdown | null;
  actions: {
    total: number;
    counts: { followup: number; stale_quote: number; cold_hot: number };
    thresholds: { staleQuoteAfterDays: number; coldHotAfterDays: number };
    items: ActionItem[];
    note?: string;
  } | null;
}

/** Horodatage court et stable, partagé par l'en-tête et le bandeau d'erreur. */
export function formatDashboardTimestamp(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
}

/**
 * Le dashboard ADMIN proprement dit.
 *
 * Isolé dans son propre composant pour que le renvoi ci-dessus ne change
 * jamais l'ordre des hooks : React n'autorise pas un nombre de hooks variable
 * d'un rendu à l'autre.
 *
 * Le conteneur ne fait QUE charger et conserver le dernier instantané valide.
 * Tout le rendu vit dans `DashboardScreen`, pur et testable en SSR.
 */
function AdminDashboard() {
  const { toast } = useToast();

  const [searchParams, setSearchParams] = useSearchParams();
  const preset = searchParams.get('range') || 'month';
  const range = { from: searchParams.get('from') || '', to: searchParams.get('to') || '' };

  const onRangeChange = useCallback((next: { from: string; to: string }, nextPreset: string) => {
    setSearchParams(prev => {
      const params = new URLSearchParams(prev);
      params.set('range', nextPreset);
      if (next.from) params.set('from', next.from); else params.delete('from');
      if (next.to) params.set('to', next.to); else params.delete('to');
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  /** Réponses hors séquence (changement de période) : la dernière gagne. */
  const requestRef = useRef(0);

  const loadData = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    const params: Record<string, string> = {};
    if (preset !== 'all') {
      if (range.from) params.from = range.from;
      if (range.to) params.to = range.to;
    }
    try {
      // `summary` porte les KPI personnels par agent (E1.2) : c'est la même
      // source que l'accueil de chaque agent et que la vue lecture seule
      // `/admin/agents/:id`. Aucune méthode client nouvelle n'est nécessaire :
      // `api.dashboard.summary` existe déjà.
      const [k, f, src, diag, p, act, obj, cm, sum, due] = await Promise.all([
        api.dashboard.kpis(params),
        api.dashboard.funnel(params),
        api.dashboard.sources(params),
        api.dashboard.diagnostics(params),
        api.dashboard.pipeline(),
        api.dashboard.activity(params),
        api.dashboard.objections(params),
        api.metrics.contacts(),
        api.dashboard.summary(params),
        api.dashboard.actions(),
      ]);
      if (requestId !== requestRef.current) return;
      // Remplacer l'instantané d'un seul coup : jamais un mélange de chiffres
      // neufs et de zéros issus d'un échec partiel.
      setSnapshot({
        kpis: k,
        contactMetrics: cm,
        funnel: f.steps || [],
        friction: f.friction ?? null,
        diagnostics: diag ?? null,
        funnelNote: f.note || '',
        sources: src.rows || [],
        sourcesNote: src.note || '',
        pipelineData: p.pipeline,
        agents: sum?.agents || [],
        activity: act.activity || [],
        objections: obj,
        actions: due,
      });
      setError(null);
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      if (requestId !== requestRef.current) return;
      console.error('Dashboard load error:', err);
      // On NE touche PAS à `snapshot` : les derniers chiffres valides restent
      // affichés, accompagnés d'un bandeau d'erreur.
      setError(userFacingErrorMessage(err, 'Impossible de charger le tableau de bord.'));
      toast('Impossible de charger le tableau de bord', 'error');
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [preset, range.from, range.to, toast]);

  useEffect(() => { void loadData(); }, [loadData]);

  return (
    <DashboardScreen
      snapshot={snapshot}
      loading={loading}
      error={error}
      lastUpdated={lastUpdated}
      range={range}
      preset={preset}
      onRangeChange={onRangeChange}
      onRetry={loadData}
    />
  );
}

export interface DashboardScreenProps {
  /** `null` = aucun chargement réussi pour l'instant. */
  snapshot: DashboardSnapshot | null;
  loading: boolean;
  error: string | null;
  lastUpdated: string | null;
  range: { from: string; to: string };
  preset: string;
  onRangeChange: (next: { from: string; to: string }, preset: string) => void;
  onRetry: () => void;
}

/**
 * Rendu PUR du dashboard (aucun accès réseau).
 *
 * Règles d'erreur verrouillées ici :
 *   - échec initial (aucun instantané) → `ErrorState` pleine page, pas un
 *     tableau de bord à zéro ;
 *   - échec d'un rafraîchissement (instantané présent) → bandeau inline + les
 *     derniers chiffres valides et leur horodatage.
 */
export function DashboardScreen({
  snapshot,
  loading,
  error,
  lastUpdated,
  range,
  preset,
  onRangeChange,
  onRetry,
}: DashboardScreenProps) {
  const reduce = useReducedMotion();
  const item = {
    hidden: reduce ? {} : { opacity: 0, y: 8 },
    show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] as const } },
  };

  if (loading && !snapshot) {
    return (
      <div className="space-y-6">
        <Skeleton variant="card" className="h-16" />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map(i => <Skeleton key={i} variant="card" className="h-32" />)}
        </div>
        <Skeleton variant="card" className="h-[360px]" />
      </div>
    );
  }

  if (error && !snapshot) {
    return (
      <ErrorState
        variant="page"
        title="Impossible de charger le tableau de bord"
        description={error}
        onRetry={() => void onRetry()}
      />
    );
  }

  if (!snapshot) return null;

  const {
    kpis, contactMetrics, funnel, funnelNote, sources, diagnostics, friction, sourcesNote,
    pipelineData, agents, activity, objections, actions,
  } = snapshot;
  const lastUpdatedLabel = formatDashboardTimestamp(lastUpdated);

  const periodLabel = (() => {
    if (!kpis?.range) return '';
    const days = kpis.range.days > 0 ? ` (${kpis.range.days} jours)` : '';
    const compare = kpis.previousRange ? ` · comparaison ${kpis.previousRange.label}` : '';
    return `Période analysée : ${kpis.range.label}${days}${compare}`;
  })();

  const cycle = diagnostics?.cycle?.signedCount
    ? diagnostics.cycle
    : null;
  const stalled = diagnostics?.openQuotes?.count
    ? diagnostics.openQuotes
    : null;

  const pipelineChart = pipelineData
    ? Object.entries(pipelineData).map(([key, value]) => ({ name: key, value }))
    : [];

  const maxSigned = Math.max(...sources.map(r => r.signedAmount ?? 0), 1);
  const maxQuotes = Math.max(...sources.map(r => r.quotes ?? 0), 1);
  const maxProspects = Math.max(...sources.map(r => r.prospects ?? 0), 1);

  return (
    <motion.div className="space-y-6" initial="hidden" animate="show" variants={{ show: { transition: { staggerChildren: 0.05 } } }}>
      <motion.div variants={item} className="flex flex-wrap items-center justify-between gap-3">
        <DateRangePicker value={range} preset={preset} onChange={onRangeChange} />
        <div className="flex flex-col items-end gap-0.5">
          {kpis?.range && <p className="text-sm text-muted-foreground">{periodLabel}</p>}
          {lastUpdatedLabel && (
            <p className="text-xs text-muted-foreground">
              Dernière mise à jour : {lastUpdatedLabel}
            </p>
          )}
        </div>
      </motion.div>

      {error && (
        <ErrorState
          variant="inline"
          title="Mise à jour impossible — chiffres conservés"
          description={
            lastUpdatedLabel
              ? `${error} Dernière mise à jour réussie : ${lastUpdatedLabel}.`
              : error
          }
          onRetry={() => void onRetry()}
        />
      )}

      {contactMetrics && (
        <motion.div
          variants={item}
          className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg border border-border bg-muted/30 px-4 py-3 text-sm"
        >
          <span className="flex items-center gap-1.5">
            <Users className="h-4 w-4 text-primary" aria-hidden="true" />
            <strong className="tabular-nums">{contactMetrics.totals.portfolio.toLocaleString('fr-CH')}</strong>
            <span className="text-muted-foreground">prospects{scopeSuffix(isAdminUser())}</span>
          </span>
          <span className="text-muted-foreground">
            <strong className="tabular-nums text-foreground">{contactMetrics.totals.pipeline.toLocaleString('fr-CH')}</strong>
            {' '}dans le pipeline ouvert
          </span>
          <span className="text-muted-foreground">
            <strong className="tabular-nums text-foreground">{contactMetrics.totals.terminal.toLocaleString('fr-CH')}</strong>
            {' '}signés ou perdus
          </span>
          {(contactMetrics.totals.dnc > 0 || contactMetrics.totals.missingPhone > 0) && (
            <span className="text-muted-foreground">
              Exclus : {contactMetrics.totals.dnc.toLocaleString('fr-CH')} DNC ·{' '}
              {contactMetrics.totals.missingPhone.toLocaleString('fr-CH')} sans téléphone
            </span>
          )}
        </motion.div>
      )}

      {actions && actions.items.length > 0 && (
        <motion.div variants={item}>
          <ActionsPanel items={actions.items} thresholds={actions.thresholds} />
        </motion.div>
      )}

      <motion.div variants={item}>
        <LiveFeed />
      </motion.div>

      {/* NIVEAU 1 — métriques vitales */}
      <motion.section variants={item} aria-labelledby="niveau1">
        <h2 id="niveau1" className="sr-only">Métriques vitales</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <VitalCard
            icon={Banknote}
            title="CA signé"
            value={<><CountUp to={kpis?.revenueSigned || 0} duration={1.2} /> €</>}
            sub={<>
              <TrendDelta value={kpis?.revenueTrend} />
              <span>vs période précédente</span>
            </>}
          />
          <VitalCard
            icon={FileText}
            title="Devis en cours"
            value={<CountUp to={kpis?.openQuotes?.count || 0} duration={1.2} />}
            tone="text-info"
            sub={<>
              <span className="tabular-nums">{formatCurrency(kpis?.openQuotes?.amount || 0)}</span>
              <span>en jeu</span>
            </>}
          />
          <VitalCard
            icon={Target}
            title="Devis créés"
            value={<CountUp to={kpis?.dealsCreated || 0} duration={1.2} />}
            tone="text-warning"
            sub={<>
              <span className="tabular-nums">{kpis?.dealsSigned || 0}</span>
              <span>signés sur la période</span>
            </>}
          />
          <Card className="h-full">
            <CardContent className="flex h-full flex-col items-center justify-center gap-1 p-5">
              <p className="self-start text-sm font-medium text-muted-foreground">Taux de closing</p>
              <RadialProgress
                value={kpis?.closingRate ?? 0}
                caption="closing"
                tone="success"
                size={96}
              />
              <TrendDelta value={kpis?.closingRateTrend} />
            </CardContent>
          </Card>
        </div>
      </motion.section>


      {/* NIVEAU 2 — entonnoir */}
      <motion.div variants={item}>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Radar className="h-4 w-4 text-primary" /> Entonnoir de vente
            </CardTitle>
            <CardDescription>
              Où les prospects se perdent. Chaque barre est dimensionnée par rapport à l'étape
              précédente, sinon les dernières étapes disparaissent sous les 39 000 prospects.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {(friction || cycle || stalled) && (
              <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
                {friction && (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                    <p className="flex items-center gap-1.5 text-xs font-medium text-destructive">
                      <AlertTriangle className="h-3.5 w-3.5" /> Point de fuite
                    </p>
                    <p className="mt-1 text-sm">
                      {friction.conversion > 0 && friction.conversion < 1
                        ? '<1 %'
                        : `${Math.round(friction.conversion)} %`}
                      <span className="text-muted-foreground"> arrive à {friction.label.toLowerCase()}</span>
                    </p>
                  </div>
                )}
                {cycle && (
                  <div className="rounded-lg border border-border bg-muted/40 p-3">
                    <p className="text-xs font-medium text-muted-foreground">Cycle de vente</p>
                    <p className="mt-1 text-sm">
                      {cycle.medianDays ?? cycle.averageDays ?? '—'} jours
                      <span className="text-muted-foreground"> pour signer un devis</span>
                    </p>
                  </div>
                )}
                {stalled && (
                  <div className="rounded-lg border border-warning/30 bg-warning/5 p-3">
                    <p className="text-xs font-medium text-warning">Devis en attente</p>
                    <p className="mt-1 text-sm">
                      {stalled.oldestAgeDays} jours
                      <span className="text-muted-foreground"> sans réponse, {formatCurrency(stalled.oldestAmount)}</span>
                    </p>
                  </div>
                )}
              </div>
            )}
            {funnel.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">Aucune donnée</p>
            ) : (
              <FunnelChart steps={funnel} note={funnelNote} />
            )}
          </CardContent>
        </Card>
      </motion.div>

      {/* NIVEAU 3 — pilotage tactique */}
      <motion.div variants={item}>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CircuitBoard className="h-4 w-4 text-info" /> Pilotage par origine
            </CardTitle>
            <CardDescription>
              D'où viennent les prospects et lesquels convertissent. {sourcesNote}
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {sources.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">Aucune donnée</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="px-4 py-3 text-left font-medium text-muted-foreground">Origine</th>
                      <th className="px-4 py-3 text-left font-medium text-muted-foreground">Prospects</th>
                      <th className="px-4 py-3 text-left font-medium text-muted-foreground">Qualifiés</th>
                      <th className="px-4 py-3 text-left font-medium text-muted-foreground">Devis</th>
                      <th className="px-4 py-3 text-left font-medium text-muted-foreground">Signés (€)</th>
                      <th className="px-4 py-3 text-right font-medium text-muted-foreground">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sources.map(row => (
                      <tr key={row.source} className="border-b last:border-0">
                        <td className="px-4 py-3 font-medium">
                          {formatSource(row.source)}
                        </td>
                        <td className="px-4 py-3">
                          <MicroBar value={row.prospects} max={maxProspects} tone="muted" showLabel />
                        </td>
                        <td className="px-4 py-3">
                          <MicroBar value={row.qualified} max={maxProspects} tone="primary" showLabel />
                        </td>
                        <td className="px-4 py-3">
                          <MicroBar value={row.quotes} max={maxQuotes} tone="info" showLabel />
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {formatCurrency(row.quotesAmount)}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <MicroBar value={row.signedAmount} max={maxSigned} tone="success" showLabel={false} />
                          <span className="text-xs tabular-nums">{formatCurrency(row.signedAmount)}</span>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          {row.closingRate !== null ? (
                            <span className={row.closingRate >= 20 ? 'text-success' : 'text-muted-foreground'}>
                              {row.closingRate}%
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </motion.div>

      {/* Pilotage complémentaire */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <motion.div variants={item}>
          <Card className="h-full">
            <CardHeader>
              <CardTitle>Pipeline de vente</CardTitle>
              <CardDescription>Prospects par étape</CardDescription>
            </CardHeader>
            <CardContent>
              <ResponsiveContainer width="100%" height={260}>
                <BarChart data={pipelineChart} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                  <XAxis dataKey="name" tick={{ fontSize: 11 }} tickLine={false} axisLine={false} />
                  <YAxis tick={{ fontSize: 11 }} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip cursor={{ fill: 'hsl(var(--muted) / 0.4)' }} />
                  <Bar dataKey="value" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} animationDuration={1200} />
                </BarChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        </motion.div>

        <motion.div variants={item}>
          <Card className="h-full">
            <CardHeader>
              <CardTitle>Objections</CardTitle>
              <CardDescription>Ce qui bloque le plus sur la période</CardDescription>
            </CardHeader>
            <CardContent>
              {!objections || objections.objections.length === 0 ? (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  Aucune objection enregistrée sur la période
                </p>
              ) : (
                <div className="space-y-2">
                  {objections.objections.map(o => (
                    <div key={o.objection} className="flex items-center gap-3">
                      <AlertTriangle
                        className={`h-4 w-4 shrink-0 ${o.share >= 40 ? 'text-destructive' : 'text-muted-foreground'}`}
                      />
                      <span className="flex-1 truncate text-sm">
                        {OBJECTIONS[o.objection] || o.objection}
                      </span>
                      <div className="h-2 w-28 overflow-hidden rounded bg-muted">
                        <div className="h-full bg-primary/80" style={{ width: `${o.share}%` }} />
                      </div>
                      <span className="w-20 text-right text-xs tabular-nums text-muted-foreground">
                        {o.occurrences} · {o.share}%
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </motion.div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <motion.div variants={item} className="lg:col-span-2">
          {/* PERFORMANCE PAR AGENT — les KPI PERSONNELS de chaque agent, pas un
              agrégat « par commercial » recalculé ici. Chaque nom ouvre la vue
              lecture seule `/admin/agents/:id`. */}
          <AgentPerformanceTable rows={agents} />
        </motion.div>

        <motion.div variants={item}>
          <Card className="h-full">
            <CardHeader>
              <CardTitle>Activité récente</CardTitle>
              <CardDescription>20 derniers appels de la période</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-2">
                {activity.map(feed => (
                  <Link
                    key={feed.id}
                    to={feed.contactId ? `/contacts/${feed.contactId}` : '/contacts'}
                    className="flex items-center gap-3 rounded-lg border border-border/60 bg-muted/30 p-3 transition-colors hover:bg-muted/60"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10">
                      <Phone className="h-4 w-4 text-primary" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">
                        <span className="font-medium">{feed.userName || 'Utilisateur'}</span>
                        {' a appelé '}
                        <span className="font-medium">{feed.contactName || 'Prospect'}</span>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {CALL_RESULTS[feed.result] || feed.result} · {formatDate(feed.date)}
                      </p>
                    </div>
                    <Gift className="hidden h-4 w-4 shrink-0 text-muted-foreground/40 sm:block" />
                  </Link>
                ))}
                {activity.length === 0 && (
                  <p className="py-4 text-center text-sm text-muted-foreground">Aucune activité récente</p>
                )}
              </div>
            </CardContent>
          </Card>
        </motion.div>
      </div>
    </motion.div>
  );
}
