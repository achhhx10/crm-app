import React from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '../ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';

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
          <Table
            density="compact"
            data-testid="agent-performance-table"
            caption="Performance par agent : appels, décrochés, rendez-vous, contrats et relances"
          >
            <TableHeader>
              <TableRow>
                <TableHead>Commercial</TableHead>
                <TableHead className="text-right">Appels aujourd&apos;hui</TableHead>
                <TableHead className="text-right">Appels ce mois</TableHead>
                <TableHead className="text-right">Décrochés</TableHead>
                <TableHead className="text-right">RDV</TableHead>
                <TableHead className="text-right">Contrats</TableHead>
                <TableHead className="text-right">RDV / appels</TableHead>
                <TableHead className="text-right">Relances dues</TableHead>
                <TableHead className="text-right">Durée moy.</TableHead>
                <TableHead>Détail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.userId}>
                  <TableCell>
                    <span className="font-medium">{row.name}</span>
                    {row.disabled && (
                      <Badge variant="secondary" className="ml-2">
                        désactivé
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{row.kpis.today.calls}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.kpis.month.calls}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.kpis.month.connected}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.kpis.month.rdv}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.kpis.month.deals}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatRate(row.kpis.month.conversionRate)}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.kpis.month.dueFollowUps}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatDuration(row.kpis.month.avgDurationSeconds)}</TableCell>
                  <TableCell>
                    <Link
                      to={row.workspacePath}
                      className="underline-offset-2 hover:underline"
                      aria-label={`Ouvrir la vue lecture seule de ${row.name}`}
                    >
                      Vue lecture seule
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
