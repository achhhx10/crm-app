import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, CalendarCheck, PackageCheck } from 'lucide-react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent } from '../ui/card';
import { api, type PortfolioRules, type PortfolioSummaryView } from '../../lib/api';

type PortfolioPayload = PortfolioSummaryView & { rules: PortfolioRules };

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('fr-CH', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function daysLeft(dueAt: string | null): number | null {
  if (!dueAt) return null;
  return Math.ceil((new Date(dueAt).getTime() - Date.now()) / 86_400_000);
}

/**
 * CARTE « MON LOT » — le contrat de journée de l'agent.
 *
 * Affiche ce qu'il doit savoir sans ouvrir un rapport : le lot en cours, la
 * couverture, l'échéance, le rythme de la semaine et, s'il y en a un, le congé
 * qui gèle les compteurs. La carte disparaît s'il n'y a ni lot ni portefeuille :
 * elle ne doit pas devenir un bloc vide de plus.
 */
export function PortfolioCard() {
  const [data, setData] = useState<PortfolioPayload | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.portfolio
      .me()
      .then((payload) => {
        if (!cancelled) setData(payload);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed || !data) return null;

  const open = data.batches.filter((batch) => !batch.closedAt && batch.dueAt);
  const batch = open[0] ?? null;
  if (!batch && data.activeContacts === 0 && !data.onLeave) return null;

  const remaining = batch ? Math.max(0, batch.total - batch.worked) : 0;
  const left = daysLeft(batch?.dueAt ?? null);
  const coveragePct = batch ? Math.round(batch.coverage * 100) : 0;
  const rhythmRatio = Math.min(1, data.weeklyCalls / Math.max(1, data.weeklyMinCalls));

  const dueTone: BadgeVariant =
    left === null ? 'outline' : left <= 0 ? 'destructive' : left <= 3 ? 'warning' : 'outline';

  return (
    <Card data-testid="portfolio-card" data-tour="portfolio-card">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              <span className="flex items-center gap-2">
                <PackageCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                Mon lot
              </span>
              {batch && (
                <Badge variant={dueTone}>
                  {left === null
                    ? 'sans échéance'
                    : left <= 0
                      ? 'échéance dépassée'
                      : `J-${left}`}
                </Badge>
              )}
              {data.onLeave && <Badge variant="secondary">En congé · compteurs gelés</Badge>}
            </div>
            {batch ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {batch.worked} travaillées · {remaining} restantes · échéance {formatDate(batch.dueAt)}
              </p>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                Aucun lot actif. Tes règles s'appliquent dès qu'un lot t'est attribué.
              </p>
            )}
          </div>
          <Button asChild size="sm" variant="ghost">
            <Link to="/regles-portefeuille" data-tour="portfolio-rules-link">
              Mes règles
              <ArrowRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </Button>
        </div>

        {batch && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>Couverture du lot</span>
              <span className="tabular-nums">{coveragePct} %</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={coveragePct} aria-label="Couverture du lot">
              <div
                className={coveragePct >= 80 ? 'h-full bg-success' : 'h-full bg-primary'}
                style={{ width: `${coveragePct}%` }}
              />
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <CalendarCheck className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="tabular-nums font-medium text-foreground">{data.weeklyCalls}</span>
            /{data.weeklyMinCalls} appels cette semaine
          </span>
          <span className="inline-flex items-center gap-1.5" title="Objectif conseillé">
            Objectif : {data.weeklyTargetCalls}
          </span>
          {data.onLeave && data.leave && (
            <span className="inline-flex items-center gap-1.5 text-warning">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              Congé du {formatDate(data.leave.startDate)} au {formatDate(data.leave.endDate)}
            </span>
          )}
          {data.risk === 'critical' && !data.onLeave && (
            <span className="inline-flex items-center gap-1.5 text-destructive">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              Rythme insuffisant : les fiches non travaillées peuvent revenir à la file
            </span>
          )}
        </div>

        <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          <div className="h-full bg-primary/60" style={{ width: `${Math.round(rhythmRatio * 100)}%` }} />
        </div>
      </CardContent>
    </Card>
  );
}
