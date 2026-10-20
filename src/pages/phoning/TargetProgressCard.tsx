import React, { useCallback, useEffect, useState } from 'react';
import { CalendarCheck2, Coins, PhoneCall, Target, Handshake } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { Skeleton } from '../../components/ui/skeleton';
import { cn } from '../../lib/utils';
import { api } from '../../lib/api';

/**
 * OBJECTIF DU MOIS — poste d'appel agent (P3.1)
 *
 * Cette carte ne lit QUE `/api/me/target` : le serveur calcule l'objectif posé
 * par l'admin et le réalisé de l'agent connecté. Aucun chiffre d'un pair, aucun
 * agrégat d'équipe, aucun montant d'affaire hors de son propre périmètre — la
 * règle de confidentialité du cockpit reste intacte.
 *
 * Rafraîchissement : toutes les 60 s (un objectif bouge lentement) ET à chaque
 * compte rendu enregistré, via `refreshKey` fourni par `AgentWorkspacePage`.
 * Le cockpit n'émet pas d'événement `crm:call-saved` ; on ne fabrique pas un
 * canal parallèle alors qu'une prop explicite suffit.
 */

type TargetData = Awaited<ReturnType<typeof api.myTarget>>;

export type TargetMetricKey = 'calls' | 'rdv' | 'deals' | 'revenue';

export interface TargetProgressRow {
  key: TargetMetricKey;
  label: string;
  done: number;
  target: number;
  /** Part réalisée, bornée à [0, 1]. 0 si l'objectif est nul/absent. */
  ratio: number;
  /** Reste à faire, jamais négatif (un dépassement ne doit pas s'afficher « -3 »). */
  remaining: number;
}

const METRICS: Array<{ key: TargetMetricKey; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { key: 'calls', label: 'Appels', icon: PhoneCall },
  { key: 'rdv', label: 'RDV', icon: CalendarCheck2 },
  { key: 'deals', label: 'Contrats', icon: Handshake },
  { key: 'revenue', label: 'CA', icon: Coins },
];

export function progressRatio(done: number, target: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(target) || target <= 0) return 0;
  return Math.min(1, Math.max(0, done / target));
}

export function remainingToTarget(done: number, target: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(target)) return 0;
  return Math.max(0, target - done);
}

/** Lignes affichées, calculées à partir de la réponse serveur (aucun arrondi métier). */
export function buildTargetRows(data: Pick<TargetData, 'target' | 'progress'> | null): TargetProgressRow[] {
  if (!data) return [];
  return METRICS.map(({ key, label }) => {
    const target = Number(data.target?.[key] ?? 0);
    const done = Number(data.progress?.[key] ?? 0);
    return {
      key,
      label,
      done,
      target,
      ratio: progressRatio(done, target),
      remaining: remainingToTarget(done, target),
    };
  });
}

/** « 2026-10-01 » → « octobre 2026 » (sans dépendre du fuseau du navigateur). */
export function monthLabel(periodStart: string | null | undefined): string {
  if (!periodStart) return 'ce mois';
  const match = /^(\d{4})-(\d{2})/.exec(periodStart);
  if (!match) return 'ce mois';
  const date = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  return date.toLocaleDateString('fr-CH', { month: 'long', year: 'numeric' });
}

function formatValue(key: TargetMetricKey, value: number): string {
  if (key === 'revenue') return value.toLocaleString('fr-CH');
  return String(Math.round(value));
}

export function TargetProgressView({
  data,
  loading,
  error,
  onRetry,
}: {
  data: TargetData | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const rows = buildTargetRows(data);
  const hasTarget = Boolean(data?.target);

  return (
    <Card data-testid="target-progress-card" aria-label="Objectif du mois">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Target className="h-4 w-4 text-primary" aria-hidden="true" />
          Objectif du mois
          <span className="ml-auto text-xs font-normal text-muted-foreground">
            {monthLabel(data?.periodStart)}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="p-4 pt-1">
        {loading && !data ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {METRICS.map(({ key }) => <Skeleton key={key} className="h-14" />)}
          </div>
        ) : error && !data ? (
          <button
            type="button"
            onClick={onRetry}
            className="text-left text-xs text-destructive underline-offset-2 hover:underline"
          >
            Objectif indisponible — réessayer
          </button>
        ) : !hasTarget ? (
          <p className="text-xs text-muted-foreground">
            Aucun objectif défini pour {monthLabel(data?.periodStart)}. Réalisé :
            {' '}{rows.map((row) => `${row.label} ${formatValue(row.key, row.done)}`).join(' · ')}.
          </p>
        ) : (
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {rows.map((row) => {
              const Icon = METRICS.find((metric) => metric.key === row.key)!.icon;
              const percent = Math.round(row.ratio * 100);
              return (
                <div key={row.key} className="min-w-0" data-testid={`target-${row.key}`}>
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <dt className="truncate">{row.label}</dt>
                  </div>
                  <dd className="mt-0.5 flex items-baseline gap-1 text-sm">
                    <span className="font-semibold tabular-nums">
                      {formatValue(row.key, row.done)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      / {formatValue(row.key, row.target)}
                    </span>
                  </dd>
                  <div
                    role="progressbar"
                    aria-label={`${row.label} réalisés`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        'h-full rounded-full transition-all',
                        row.ratio >= 1 ? 'bg-success' : 'bg-primary',
                      )}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                    {row.remaining > 0
                      ? `Reste ${formatValue(row.key, row.remaining)}`
                      : 'Objectif atteint'}
                  </p>
                </div>
              );
            })}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}

export function TargetProgressCard({ refreshKey = 0 }: { refreshKey?: number }) {
  const [data, setData] = useState<TargetData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await api.myTarget());
    } catch (err) {
      // Un objectif non défini n'est pas une erreur : seul le réseau/HTTP l'est.
      setError(err instanceof Error ? err.message : 'Erreur inconnue');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    const timer = window.setInterval(() => { void load(); }, 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  return <TargetProgressView data={data} loading={loading} error={error} onRetry={() => void load()} />;
}
