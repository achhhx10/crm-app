import React from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '../ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';

/**
 * PERFORMANCE PAR AGENT — les KPI PERSONNELS de chaque commercial.
 *
 * CE QU'EST CE TABLEAU, ET CE QU'IL N'EST PAS :
 *
 *   - Ce sont les KPI que le commercial voit sur SON accueil (`/today`),
 *     produits par le même service que la vue lecture seule
 *     `/admin/agents/:id` : `getPersonalKpiSummary`.
 *   - Ce n'est PAS un agrégat recompté par le dashboard. Un total
 *     d'appels « par commercial » recalculé à part peut diverger de l'écran
 *     de l'agent ; ici, la ligne EST l'écran de l'agent.
 *
 * Le composant est purement présentiel : il reçoit les lignes déjà
 * calculées par le serveur. Il ne recompute aucun total, et il ne déduit
 * aucun « nombre masqué » d'un plafond de cartes.
 */

/** Les trois périodes du service KPI personnel, avec leurs définitions. */
export interface AgentKpiSet {
  period: 'today' | 'week' | 'month';
  /** Appels journalisés sur la période. */
  calls: number;
  /** Appels décrochés (ni non-réponse, ni messagerie, ni numéro invalide). */
  connected: number;
  /** Échanges réellement qualifiés. */
  conversations: number;
  /** Appels dont la disposition est `rdv_obtenu`. */
  rdv: number;
  /** Affaires signées sur la période. */
  deals: number;
  /** rdv / calls, borné à [0, 1]. */
  conversionRate: number;
  /** Relances échues, une par prospect. */
  dueFollowUps: number;
  /** Durée moyenne d'appel, en secondes. */
  avgDurationSeconds: number;
}

export interface AgentPerformanceRow {
  userId: number;
  name: string;
  /** Compte désactivé : ses chiffres sont gelés. */
  disabled: boolean;
  /** Chemin de la vue lecture seule : le seul accès au détail d'un agent. */
  workspacePath: string;
  kpis: {
    today: AgentKpiSet;
    week: AgentKpiSet;
    month: AgentKpiSet;
  };
}

const PERCENT = new Intl.NumberFormat('fr-CH', {
  style: 'percent',
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

function formatRate(rate: number): string {
  const value = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0;
  return PERCENT.format(value);
}

function formatDuration(seconds: number): string {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds)) : 0;
  if (value === 0) return '—';
  if (value < 60) return `${value} s`;
  return `${Math.round(value / 60)} min`;
}

export function AgentPerformanceTable({
  rows,
  title = 'Performance par agent',
  description = "KPI personnels de chaque commercial — les mêmes chiffres que sur son propre accueil. Un nom ouvre la vue lecture seule de l'agent.",
  emptyLabel = 'Aucun commercial à afficher.',
}: {
  rows: AgentPerformanceRow[];
  title?: string;
  description?: string;
  emptyLabel?: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        {rows.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">{emptyLabel}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm" data-testid="agent-performance-table">
              <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Commercial</th>
                  <th className="px-3 py-2 text-right font-medium">Appels aujourd&apos;hui</th>
                  <th className="px-3 py-2 text-right font-medium">Appels ce mois</th>
                  <th className="px-3 py-2 text-right font-medium">Décrochés</th>
                  <th className="px-3 py-2 text-right font-medium">RDV</th>
                  <th className="px-3 py-2 text-right font-medium">Contrats</th>
                  <th className="px-3 py-2 text-right font-medium">RDV / appels</th>
                  <th className="px-3 py-2 text-right font-medium">Relances dues</th>
                  <th className="px-3 py-2 text-right font-medium">Durée moy.</th>
                  <th className="px-4 py-2 font-medium">Détail</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((row) => (
                  <tr key={row.userId}>
                    <td className="px-4 py-2.5">
                      <span className="font-medium">{row.name}</span>
                      {row.disabled && (
                        <Badge variant="secondary" className="ml-2">
                          désactivé
                        </Badge>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{row.kpis.today.calls}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{row.kpis.month.calls}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{row.kpis.month.connected}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{row.kpis.month.rdv}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{row.kpis.month.deals}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatRate(row.kpis.month.conversionRate)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{row.kpis.month.dueFollowUps}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatDuration(row.kpis.month.avgDurationSeconds)}</td>
                    <td className="px-4 py-2.5">
                      <Link
                        to={row.workspacePath}
                        className="underline-offset-2 hover:underline"
                        aria-label={`Ouvrir la vue lecture seule de ${row.name}`}
                      >
                        Vue lecture seule
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
