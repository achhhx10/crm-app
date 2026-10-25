import React from 'react';
import { PhoneCall, PhoneIncoming, CalendarCheck2, Target } from 'lucide-react';
import { Card, CardContent } from '../../components/ui/card';
import { Skeleton } from '../../components/ui/skeleton';
import { cn } from '../../lib/utils';
import type { KpiPeriod, PersonalKpis } from '../../lib/api';
import { formatElapsed } from './timer';

const PERIOD_LABELS: Record<KpiPeriod, string> = {
  today: "Aujourd'hui",
  week: 'Cette semaine',
  month: 'Ce mois',
};

interface KpiStripProps {
  kpis: Record<KpiPeriod, PersonalKpis> | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

/**
 * Bandeau KPI du poste d'appel.
 *
 * Trois périodes côte à côte, jamais un classement : ces chiffres sont ceux de
 * l'agent (`/api/me/kpis`), pas ceux de l'équipe. Le taux de conversion est
 * affiché tel que le serveur le calcule (rdv / appels, borné à 1) ; l'écran ne
 * le recalcule pas, sinon deux écrans pourraient afficher deux vérités.
 */
export function KpiStrip({ kpis, loading, error, onRetry }: KpiStripProps) {
  return (
    <section aria-label="Mes indicateurs" className="grid gap-3 sm:grid-cols-3">
      {(['today', 'week', 'month'] as KpiPeriod[]).map((period) => {
        const data = kpis?.[period];
        return (
          <Card key={period} className="overflow-hidden">
            <CardContent className="p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {PERIOD_LABELS[period]}
              </p>

              {loading && !data ? (
                <div className="mt-3 space-y-2">
                  <Skeleton className="h-8 w-24" />
                  <Skeleton className="h-4 w-full" />
                </div>
              ) : error && !data ? (
                <button
                  type="button"
                  onClick={onRetry}
                  className="mt-2 text-left text-xs text-destructive underline-offset-2 hover:underline"
                >
                  Indicateurs indisponibles — réessayer
                </button>
              ) : (
                <>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="text-3xl font-semibold tabular-nums tracking-tight">
                      {data?.calls ?? 0}
                    </span>
                    <span className="text-xs text-muted-foreground">appels</span>
                  </div>
                  <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                    <KpiLine icon={PhoneIncoming} label="Décrochés" value={data?.connected ?? 0} />
                    <KpiLine icon={CalendarCheck2} label="RDV" value={data?.rdv ?? 0} tone="positive" />
                    <KpiLine
                      icon={Target}
                      label="Conversion"
                      value={`${Math.round((data?.conversionRate ?? 0) * 100)} %`}
                    />
                    <KpiLine
                      icon={PhoneCall}
                      label="Durée moy."
                      value={formatElapsed(data?.avgDurationSeconds ?? 0)}
                    />
                  </dl>
                </>
              )}
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}

function KpiLine({
  icon: Icon,
  label,
  value,
  tone,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: number | string;
  tone?: 'positive';
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <dt className="truncate text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'ml-auto font-medium tabular-nums',
          tone === 'positive' ? 'text-success' : 'text-foreground',
        )}
      >
        {value}
      </dd>
    </div>
  );
}
