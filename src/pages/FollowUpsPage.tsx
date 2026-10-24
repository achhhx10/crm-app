import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BellRing,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  Compass,
  ExternalLink,
  ListChecks,
  Minus,
  Phone,
  PhoneCall,
  RefreshCw,
  Target,
  TrendingUp,
} from 'lucide-react';
import {
  api,
  TRACKING_DAYS,
  type PersonalTracking,
  type TrackingCoachingAxis,
  type TrackingDays,
  type TrackingDayPoint,
  type TrackingMetricComparison,
  type TrackingNextAction,
} from '../lib/api';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { CallFormDialog } from '../components/ui/call-form-dialog';
import { useToast } from '../components/ui/toast';
import { formatDate } from '../lib/utils';
import type { DueFollowUp } from '../types';

/**
 * « Mon suivi » — L'HISTORIQUE PERSONNEL DE L'AGENT (V2).
 *
 * Deux idées, un seul écran :
 *   1. ce que l'agent a PRODUIT sur les derniers jours (appels, décrochés,
 *      RDV, affaires, conversion), sa tendance et ses axes de coaching ;
 *   2. ce qu'il lui reste à FAIRE (relances d'échues), avec le même appel à
 *      l'action que le poste de phoning.
 *
 * Aucun chiffre d'un pair, aucun agrégat d'équipe, aucun classement : le
 * serveur ne renvoie que les lignes de `req.user.userId`, et l'écran ne
 * recalcule aucun total (il affiche `GET /api/me/tracking`).
 *
 * « Aujourd'hui » (`/today`) reste l'accueil du jour ; « Mon suivi » est le
 * passé, pas un doublon de l'accueil.
 */

/* ------------------------------------------------------------------ *
 * Formatage — aucune donnée inventée, seulement une mise en forme
 * ------------------------------------------------------------------ */

/** Taux 0..1 → « 25 % ». */
export function formatTrackingRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)} %`;
}

/** Secondes → « 0 min », « 42 min », « 1 h 05 ». */
export function formatTalkTime(seconds: number | null | undefined): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total} s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${String(rest).padStart(2, '0')}`;
}

/** `YYYY-MM-DD` (jour Zurich) → « 22 oct. », sans décalage de fuseau. */
export function formatTrackingDay(iso: string): string {
  if (!iso) return '—';
  const [year, month, day] = iso.split('-').map(Number);
  if (!year || !month || !day) return iso;
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('fr-CH', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

/**
 * La phrase de comparaison, calculée à partir du delta SERVEUR.
 *
 * On ne divise jamais par zéro côté écran : quand la période précédente était
 * vide, le serveur renvoie `delta: null` et l'écran dit « nouvelle activité ».
 */
export function trackingComparisonLabel(metric: TrackingMetricComparison, days: number): string {
  const previous = `${days} jours précédents`;
  if (metric.previous === 0 && metric.change === 0) {
    return `Aucune activité sur les deux périodes de ${days} jours.`;
  }
  if (metric.previous === 0) {
    return `Nouvelle activité : rien sur les ${previous}.`;
  }
  if (metric.change === 0) {
    return `Stable vs les ${previous}.`;
  }
  const pct = Math.round((metric.delta ?? 0) * 1000) / 10;
  const formatted = Number.isInteger(pct) ? String(pct) : pct.toFixed(1).replace('.', ',');
  return `${pct > 0 ? '+' : ''}${formatted} % vs les ${previous}.`;
}

/* ------------------------------------------------------------------ *
 * (a) Sélecteur de période
 * ------------------------------------------------------------------ */

export interface TrackingPeriodSelectorProps {
  days: TrackingDays;
  onChange: (days: TrackingDays) => void;
  disabled?: boolean;
}

export function TrackingPeriodSelector({ days, onChange, disabled = false }: TrackingPeriodSelectorProps) {
  return (
    <div
      role="group"
      aria-label="Période du suivi"
      data-testid="tracking-period-selector"
      className="inline-flex overflow-hidden rounded-lg border border-border"
    >
      {TRACKING_DAYS.map((value) => {
        const active = value === days;
        return (
          <button
            key={value}
            type="button"
            data-testid={`tracking-period-${value}`}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(value)}
            className={[
              'min-h-[44px] px-3 text-sm font-medium transition-colors',
              active
                ? 'bg-primary text-primary-foreground'
                : 'bg-background text-muted-foreground hover:bg-muted',
              disabled ? 'cursor-not-allowed opacity-60' : '',
            ].join(' ')}
          >
            {value} j
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * (b) KPI de la période + tendance journalière
 * ------------------------------------------------------------------ */

export interface TrackingKpiTilesProps {
  tracking: PersonalTracking | null;
  loading?: boolean;
}

/**
 * Les cinq chiffres de la fenêtre, tous servis par le serveur.
 *
 * Le composant ne dérive rien : même le taux de conversion est celui du
 * serveur (`totals.conversionRate`), pour qu'il ne puisse pas diverger du
 * contrat KPI.
 */
export function TrackingKpiTiles({ tracking, loading = false }: TrackingKpiTilesProps) {
  const totals = tracking?.totals ?? null;
  const hasActivity = !!totals && (totals.calls > 0 || totals.deals > 0);
  const days = tracking?.days ?? 14;

  const tiles = [
    { key: 'calls', label: 'Appels', value: totals ? String(totals.calls) : '—', hint: `sur ${days} jours` },
    { key: 'reached', label: 'Décrochés', value: totals ? String(totals.reached) : '—', hint: 'contact établi' },
    { key: 'rdv', label: 'RDV', value: totals ? String(totals.rdv) : '—', hint: 'obtenus' },
    { key: 'deals', label: 'Affaires', value: totals ? String(totals.deals) : '—', hint: 'signées' },
    {
      key: 'conversion',
      label: 'Conversion',
      value: totals ? formatTrackingRate(totals.conversionRate) : '—',
      hint: 'RDV / appels',
    },
  ];

  return (
    <section aria-labelledby="tracking-kpis" data-testid="tracking-kpis">
      <Card>
        <CardHeader>
          <CardTitle id="tracking-kpis" className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes chiffres sur la période
          </CardTitle>
          <CardDescription>
            Vos chiffres personnels, calculés par le serveur. Aucune donnée d&apos;un collègue.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!tracking && (
            <p className="mb-3 text-sm text-muted-foreground">
              {loading ? 'Chargement de vos chiffres…' : 'Chiffres indisponibles pour le moment.'}
            </p>
          )}
          {tracking && !hasActivity && (
            <p data-testid="tracking-empty" className="mb-3 text-sm text-muted-foreground">
              Pas encore d&apos;appel sur la période : vos chiffres se rempliront dès votre premier appel.
            </p>
          )}

          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {tiles.map((tile) => (
              <div
                key={tile.key}
                data-testid={`tracking-kpi-${tile.key}`}
                className="rounded-lg border border-border bg-muted/20 p-3"
              >
                <dt className="text-xs font-medium text-muted-foreground">{tile.label}</dt>
                <dd className="mt-1 font-mono text-2xl font-semibold tabular-nums">{tile.value}</dd>
                <p className="text-xs text-muted-foreground">{tile.hint}</p>
              </div>
            ))}
          </dl>

          {tracking && (
            <p
              data-testid="tracking-comparison"
              className={[
                'mt-4 flex items-center gap-2 text-sm',
                tracking.comparison.calls.direction === 'up'
                  ? 'text-success'
                  : tracking.comparison.calls.direction === 'down'
                    ? 'text-destructive'
                    : 'text-muted-foreground',
              ].join(' ')}
            >
              {tracking.comparison.calls.direction === 'up' ? (
                <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              ) : tracking.comparison.calls.direction === 'down' ? (
                <ArrowDownRight className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Minus className="h-4 w-4" aria-hidden="true" />
              )}
              {trackingComparisonLabel(tracking.comparison.calls, tracking.days)}
            </p>
          )}

          {totals && totals.calls > 0 && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="tracking-talk-time">
              Temps de parole cumulé : {formatTalkTime(totals.talkTimeSeconds)}.
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

export interface TrackingTrendProps {
  series: TrackingDayPoint[];
  days?: number;
}

/**
 * Tendance journalière — barres CSS, aucun graphique importé.
 *
 * Une barre par jour de la fenêtre, y compris les jours à zéro (un trou est un
 * zéro, pas une donnée manquante). Le maximum est calculé sur la série, donc
 * l'échelle reste lisible même à 2 appels par jour.
 */
export function TrackingTrend({ series, days }: TrackingTrendProps) {
  const max = useMemo(() => Math.max(1, ...series.map((point) => point.calls)), [series]);
  const windowDays = days ?? series.length;
  const totalCalls = useMemo(() => series.reduce((sum, point) => sum + point.calls, 0), [series]);
  const totalRdv = useMemo(() => series.reduce((sum, point) => sum + point.rdv, 0), [series]);

  if (series.length === 0) {
    return (
      <p className="mt-6 text-sm text-muted-foreground" data-testid="tracking-trend-empty">
        Pas encore de tendance sur la période.
      </p>
    );
  }

  return (
    <div className="mt-6" data-testid="tracking-trend">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium">Appels par jour</p>
        <p className="text-xs text-muted-foreground">
          {totalCalls} appel{totalCalls > 1 ? 's' : ''} · {totalRdv} RDV sur {windowDays} jours
        </p>
      </div>

      <div
        role="img"
        aria-label={`Appels par jour sur les ${windowDays} derniers jours : ${totalCalls} appels au total.`}
        className="flex h-40 items-end gap-[2px] rounded-lg border border-border bg-muted/10 p-2"
      >
        {series.map((point) => {
          const heightPct = point.calls === 0 ? 0 : Math.max(4, Math.round((point.calls / max) * 100));
          return (
            <div
              key={point.date}
              className="flex h-full flex-1 items-end"
              title={`${formatTrackingDay(point.date)} : ${point.calls} appel${point.calls > 1 ? 's' : ''}, ${point.rdv} RDV`}
            >
              <div
                data-testid={`tracking-bar-${point.date}`}
                data-date={point.date}
                data-calls={point.calls}
                aria-hidden="true"
                style={{ height: point.calls === 0 ? '2px' : `${heightPct}%` }}
                className={[
                  'w-full rounded-t',
                  point.calls === 0
                    ? 'bg-border'
                    : point.rdv > 0
                      ? 'bg-primary'
                      : 'bg-primary/50',
                ].join(' ')}
              />
            </div>
          );
        })}
      </div>

      <div className="mt-1 flex justify-between text-[11px] text-muted-foreground">
        <span>{formatTrackingDay(series[0].date)}</span>
        <span>{formatTrackingDay(series[series.length - 1].date)}</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * (c) Prochaines actions (relances dues DU LECTEUR)
 * ------------------------------------------------------------------ */

export interface TrackingNextActionsProps {
  nextActions: PersonalTracking['nextActions'] | null;
  onCall?: (item: TrackingNextAction) => void;
}

/**
 * Les relances les plus urgentes, avec deux portes de sortie : le cockpit de
 * phoning (reprendre l'appel dans le poste) et la fiche prospect. Le compteur
 * est celui du SERVEUR — la liste est plafonnée à cinq, le compteur non.
 */
export function TrackingNextActions({ nextActions, onCall }: TrackingNextActionsProps) {
  const count = nextActions?.count ?? null;
  const items = nextActions?.items ?? [];

  return (
    <section aria-labelledby="tracking-next-actions" data-testid="tracking-next-actions">
      <Card>
        <CardHeader>
          <CardTitle id="tracking-next-actions" className="flex items-center gap-2">
            <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes prochaines actions
          </CardTitle>
          <CardDescription>
            Vos relances échues, les plus anciennes d&apos;abord. Rien d&apos;autre que les vôtres.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {count === null ? (
            <p className="text-sm text-muted-foreground">Chargement de vos relances…</p>
          ) : count === 0 ? (
            <div data-testid="tracking-next-actions-empty" className="flex flex-col items-center gap-2 py-6 text-center">
              <CheckCircle2 className="h-7 w-7 text-success" aria-hidden="true" />
              <p className="font-medium">Aucune relance due</p>
              <p className="max-w-md text-sm text-muted-foreground">
                Rien à rattraper pour l&apos;instant. Une relance apparaît ici dès qu&apos;une date de
                rappel est échue.
              </p>
            </div>
          ) : (
            <>
              <p className="mb-3 text-sm text-muted-foreground">
                <span className="font-mono text-base font-semibold text-foreground tabular-nums">{count}</span>{' '}
                relance{count > 1 ? 's' : ''} à faire
                {count > items.length ? ` — les ${items.length} plus urgentes sont affichées.` : '.'}
              </p>
              <ul className="divide-y divide-border">
                {items.map((item) => (
                  <li
                    key={item.id}
                    data-testid={`tracking-next-action-${item.id}`}
                    className="flex flex-wrap items-center gap-3 py-3"
                  >
                    <div className="min-w-[160px] flex-1">
                      <div className="flex items-center gap-2">
                        <Link
                          to={`/contacts/${item.contactId}`}
                          className="font-medium underline-offset-2 hover:underline"
                        >
                          {item.businessName || `#${item.contactId}`}
                        </Link>
                        {item.overdue && <Badge variant="destructive">En retard</Badge>}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {[item.city, item.phone].filter(Boolean).join(' · ') || '—'}
                      </p>
                    </div>

                    <div className="min-w-[180px]">
                      <p className="flex items-center gap-1 text-sm">
                        <CalendarClock className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                        {formatDate(item.nextStepAt)}
                      </p>
                      {item.nextStep && <p className="text-xs text-muted-foreground">{item.nextStep}</p>}
                    </div>

                    <div className="flex gap-1">
                      {onCall && (
                        <Button size="sm" variant="outline" onClick={() => onCall(item)}>
                          Rappeler
                        </Button>
                      )}
                      <Link to={`/phoning?contact=${item.contactId}`}>
                        <Button size="sm" variant="ghost" className="gap-1">
                          <PhoneCall className="h-4 w-4" aria-hidden="true" />
                          Cockpit
                        </Button>
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * (d) Axes de coaching
 * ------------------------------------------------------------------ */

export interface CoachingAxesProps {
  coaching: PersonalTracking['coaching'] | null;
}

function axisLabel(axis: TrackingCoachingAxis): string {
  return axis.kind === 'tag' ? 'Tag' : 'Axe';
}

/**
 * Les axes de coaching agrégés par le serveur, à partir des revues PUBLIÉES
 * de l'agent. Un brouillon ou la revue d'un pair n'arrive jamais ici.
 */
export function CoachingAxes({ coaching }: CoachingAxesProps) {
  const axes = coaching?.axes ?? [];

  return (
    <section aria-labelledby="tracking-coaching" data-testid="tracking-coaching">
      <Card>
        <CardHeader>
          <CardTitle id="tracking-coaching" className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes axes de coaching
          </CardTitle>
          <CardDescription>
            Ce que vos retours d&apos;appel publiés disent de plus récurrent.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {coaching === null ? (
            <p className="text-sm text-muted-foreground">Chargement de vos axes…</p>
          ) : axes.length === 0 ? (
            <div data-testid="tracking-coaching-empty" className="text-sm text-muted-foreground">
              <p>Pas encore d&apos;axe de coaching publié.</p>
              <Link to="/coaching" className="mt-2 inline-block underline underline-offset-2">
                Voir mes revues d&apos;appels
              </Link>
            </div>
          ) : (
            <>
              <ul className="space-y-2">
                {axes.map((axis) => (
                  <li
                    key={`${axis.kind}:${axis.label}`}
                    data-testid={`tracking-axis-${axis.kind}`}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 p-3"
                  >
                    <Badge variant={axis.kind === 'tag' ? 'secondary' : 'outline'}>{axisLabel(axis)}</Badge>
                    <span className="flex-1 text-sm">{axis.label}</span>
                    {axis.occurrences > 1 && (
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        ×{axis.occurrences}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-muted-foreground">
                {coaching.publishedReviews} revue{coaching.publishedReviews > 1 ? 's' : ''} publiée
                {coaching.publishedReviews > 1 ? 's' : ''} prise{coaching.publishedReviews > 1 ? 's' : ''} en compte.
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * (e) Écran
 * ------------------------------------------------------------------ */

export function FollowUpsPage() {
  const { toast } = useToast();
  const navigate = useNavigate();

  const [days, setDays] = useState<TrackingDays>(14);
  const [tracking, setTracking] = useState<PersonalTracking | null>(null);
  const [trackingLoading, setTrackingLoading] = useState(true);
  const [trackingError, setTrackingError] = useState<string | null>(null);

  const [items, setItems] = useState<DueFollowUp[]>([]);
  const [dueLoading, setDueLoading] = useState(true);
  const [onlyOverdue, setOnlyOverdue] = useState(false);

  const [calling, setCalling] = useState<DueFollowUp | null>(null);

  const loadTracking = useCallback(async (windowDays: TrackingDays) => {
    setTrackingLoading(true);
    // Changer de fenêtre ne doit jamais laisser les chiffres de l'ancienne
    // période sous le nouveau sélecteur : on repart d'un état vide.
    setTracking((previous) => (previous && previous.days === windowDays ? previous : null));
    try {
      const res = await api.me.tracking(windowDays);
      setTracking(res);
      setTrackingError(null);
    } catch (err) {
      console.error('Personal tracking load error:', err);
      setTrackingError('Impossible de charger votre suivi');
      toast('Impossible de charger votre suivi', 'error');
    } finally {
      setTrackingLoading(false);
    }
  }, [toast]);

  const loadDue = useCallback(async () => {
    setDueLoading(true);
    try {
      const res = await api.calls.due();
      setItems(res.items || []);
    } catch (err) {
      console.error('Follow-ups load error:', err);
      toast('Impossible de charger les relances', 'error');
    } finally {
      setDueLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadTracking(days);
  }, [days, loadTracking]);

  useEffect(() => {
    void loadDue();
  }, [loadDue]);

  const visible = onlyOverdue ? items.filter((item) => item.overdue) : items;
  const overdueCount = items.filter((item) => item.overdue).length;

  const refreshAll = () => {
    void loadTracking(days);
    void loadDue();
  };

  const callFromNextAction = (item: TrackingNextAction) => {
    setCalling({
      id: item.id,
      contactId: item.contactId,
      callDate: item.callDate,
      nextStep: item.nextStep,
      nextStepAt: item.nextStepAt as DueFollowUp['nextStepAt'],
      businessName: item.businessName,
      city: item.city,
      phone: item.phone,
      overdue: item.overdue,
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Relances &amp; suivi</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Vos chiffres, votre tendance et vos prochaines actions. Uniquement les vôtres — cet
            écran ne montre ni les chiffres d&apos;un collègue ni un total d&apos;équipe.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <TrackingPeriodSelector days={days} onChange={setDays} disabled={trackingLoading} />
          {/* Le journal complet des appels reste accessible sans repasser par
              la barre latérale (route sans entrée de menu dédiée). */}
          <Button asChild variant="outline">
            <Link to="/calls">
              <PhoneCall className="mr-2 h-4 w-4" aria-hidden="true" />
              Journal des appels
            </Link>
          </Button>
          <Button variant="outline" onClick={refreshAll} disabled={trackingLoading || dueLoading}>
            <RefreshCw className={`mr-2 h-4 w-4 ${trackingLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Actualiser
          </Button>
        </div>
      </div>

      {trackingError && !tracking ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-10 text-center">
            <AlertTriangle className="h-7 w-7 text-destructive" aria-hidden="true" />
            <p className="font-medium">{trackingError}</p>
            <p className="text-sm text-muted-foreground">
              Vos chiffres n&apos;ont pas pu être chargés. Réessayez : rien n&apos;a été inventé.
            </p>
            <Button variant="outline" onClick={() => void loadTracking(days)}>
              Réessayer
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <TrackingKpiTiles tracking={tracking} loading={trackingLoading} />
          {tracking && tracking.series.length > 0 && (
            <Card>
              <CardContent className="pt-6">
                <TrackingTrend series={tracking.series} days={tracking.days} />
              </CardContent>
            </Card>
          )}
          <TrackingNextActions nextActions={tracking?.nextActions ?? null} onCall={callFromNextAction} />
          <CoachingAxes coaching={tracking?.coaching ?? null} />
        </>
      )}

      <section id="relances" aria-labelledby="tracking-all-followups" data-testid="tracking-all-followups">
        <Card>
          <CardHeader>
            <CardTitle id="tracking-all-followups" className="flex items-center gap-2">
              <BellRing className="h-4 w-4 text-primary" aria-hidden="true" />
              Toutes mes relances
            </CardTitle>
            <CardDescription>
              La liste complète des rappels échus, avec le filtre « en retard uniquement ».
            </CardDescription>
          </CardHeader>
          <CardContent>
            {dueLoading ? (
              <p className="text-sm text-muted-foreground">Chargement de vos relances…</p>
            ) : items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-6 text-center" data-testid="tracking-all-followups-empty">
                <CheckCircle2 className="h-8 w-8 text-success" aria-hidden="true" />
                <p className="font-medium">Rien à relancer</p>
                <p className="max-w-md text-sm text-muted-foreground">
                  Depuis le phoning, renseignez une date de rappel en enregistrant un appel : le
                  prospect apparaîtra ici à l&apos;échéance.
                </p>
                <Button variant="outline" className="mt-2" onClick={() => navigate('/phoning')}>
                  <PhoneCall className="mr-2 h-4 w-4" aria-hidden="true" /> Ouvrir le phoning
                </Button>
              </div>
            ) : (
              <details className="group" open={items.length <= 5}>
                <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm font-medium hover:bg-muted/40">
                  <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden="true" />
                  <span className="flex-1">
                    {items.length} relance{items.length > 1 ? 's' : ''} échue{items.length > 1 ? 's' : ''}
                  </span>
                  {overdueCount > 0 && <Badge variant="destructive">{overdueCount} en retard</Badge>}
                </summary>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <label className="flex min-h-[40px] items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={onlyOverdue}
                      onChange={(event) => setOnlyOverdue(event.target.checked)}
                      className="h-4 w-4 rounded border-input"
                    />
                    En retard uniquement
                  </label>
                  <Button variant="ghost" size="sm" onClick={() => void loadDue()}>
                    Actualiser la liste
                  </Button>
                </div>

                <ul className="divide-y divide-border">
                  {visible.map((item) => (
                    <li key={item.id} className="flex flex-wrap items-center gap-3 py-3">
                      <div className="min-w-[180px] flex-1">
                        <div className="flex items-center gap-2">
                          <Link
                            to={`/contacts/${item.contactId}`}
                            className="font-medium underline-offset-2 hover:underline"
                          >
                            {item.businessName || `#${item.contactId}`}
                          </Link>
                          {item.overdue && <Badge variant="destructive">En retard</Badge>}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {[item.city, item.phone].filter(Boolean).join(' · ') || '—'}
                        </p>
                      </div>

                      <div className="min-w-[200px]">
                        <p className="text-sm">
                          <span className="text-muted-foreground">Rappel : </span>
                          {formatDate(item.nextStepAt)}
                        </p>
                        {item.nextStep && <p className="text-xs text-muted-foreground">{item.nextStep}</p>}
                      </div>

                      <div className="flex gap-1">
                        {item.phone && (
                          <a href={`tel:${item.phone.replace(/\s/g, '')}`} aria-label={`Appeler ${item.businessName}`}>
                            <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px]" title={item.phone}>
                              <Phone className="h-4 w-4 text-success" />
                            </Button>
                          </a>
                        )}
                        <Button size="sm" variant="outline" onClick={() => setCalling(item)}>
                          Rappeler
                        </Button>
                        <Link to={`/phoning?contact=${item.contactId}`}>
                          <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px]" aria-label="Ouvrir le cockpit">
                            <Target className="h-4 w-4" />
                          </Button>
                        </Link>
                        <Link to={`/contacts/${item.contactId}`}>
                          <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px]" aria-label="Ouvrir la fiche">
                            <ExternalLink className="h-4 w-4" />
                          </Button>
                        </Link>
                      </div>
                    </li>
                  ))}
                </ul>

                {visible.length === 0 && (
                  <p className="py-8 text-center text-sm text-muted-foreground">
                    Aucune relance en retard. Décochez le filtre pour voir toutes les relances.
                  </p>
                )}
              </details>
            )}
          </CardContent>
        </Card>
      </section>

      <CallFormDialog
        open={!!calling}
        contact={calling ? {
          id: calling.contactId,
          businessName: calling.businessName,
          phone: calling.phone,
          nextStep: calling.nextStep,
        } : null}
        defaultResult="interesse"
        onClose={() => setCalling(null)}
        onSaved={() => {
          void loadDue();
          void loadTracking(days);
        }}
      />
    </div>
  );
}
