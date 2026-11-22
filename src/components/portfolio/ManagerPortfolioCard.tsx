import React, { useEffect, useState } from 'react';
import { AlertTriangle, CalendarOff, Users } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { api, type PortfolioSummaryView } from '../../lib/api';

type AgentRow = PortfolioSummaryView & { name: string; email: string; role: string };

/**
 * RISQUES DE PORTEFEUILLE — la seule information dont un manager a besoin
 * pour agir avant la fin du mois : qui est en congé, qui n'a pas atteint son
 * rythme, quel lot arrive à échéance. Lecture seule : la reprise de fiches
 * est une règle serveur, pas un bouton de manager.
 */
export function ManagerPortfolioCard() {
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.portfolio
      .overview()
      .then((payload) => {
        if (!cancelled) setAgents(payload.agents);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) return null;
  if (agents.length === 0) return null;

  const atRisk = agents.filter((agent) => agent.risk === 'critical' && !agent.onLeave);
  const onLeave = agents.filter((agent) => agent.onLeave);
  const dueSoon = agents.filter((agent) =>
    agent.batches.some((batch) => {
      if (batch.closedAt || !batch.dueAt) return false;
      const left = (new Date(batch.dueAt).getTime() - Date.now()) / 86_400_000;
      return left >= 0 && left <= 3;
    }),
  );

  if (atRisk.length === 0 && onLeave.length === 0 && dueSoon.length === 0) return null;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4 text-primary" aria-hidden="true" />
          Portefeuilles de l’équipe
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-3 text-sm">
        {atRisk.length > 0 && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 text-destructive" aria-hidden="true" />
            <div>
              <p className="font-medium">Rythme insuffisant</p>
              <p className="text-xs text-muted-foreground">
                {atRisk.map((agent) => agent.name).join(', ')} — moins de 100 appels sur 7 jours.
                Les fiches non travaillées peuvent revenir à la file.
              </p>
            </div>
          </div>
        )}
        {dueSoon.length > 0 && (
          <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/5 p-3">
            <Badge variant="warning">J-3</Badge>
            <div>
              <p className="font-medium">Lot à échéance</p>
              <p className="text-xs text-muted-foreground">
                {dueSoon.map((agent) => agent.name).join(', ')} — échéance dans 3 jours ou moins.
              </p>
            </div>
          </div>
        )}
        {onLeave.length > 0 && (
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3">
            <CalendarOff className="mt-0.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <div>
              <p className="font-medium">En congé</p>
              <p className="text-xs text-muted-foreground">
                {onLeave.map((agent) => agent.name).join(', ')} — compteurs gelés.
              </p>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
