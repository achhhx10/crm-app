import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity, ArrowDownUp, CheckCircle2, Clock, Gauge, RefreshCw, SkipForward, Timer, UserCheck, Users,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Select } from '../ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { useToast } from '../ui/toast';
import { formatDateTime } from '../../lib/utils';
import {
  api,
  type QueueCampaignItem,
  type QueueStats,
  type TeamUser,
} from '../../lib/api';
import { FICHE_EN_COURS, FICHES_EN_COURS } from '../../lib/vocabulary';
import { allowedQueueItemEvents } from '../../lib/queueMachine';
import { ProgressBar, QueueItemStatusBadge, StatTile } from './queue-ui';

const REFRESH_MS = 15_000;

function agentLabel(agents: TeamUser[], userId: number | null): string {
  if (userId === null) return 'Non assigné';
  return agents.find((agent) => agent.id === userId)?.name ?? `Agent #${userId}`;
}

/** « dans 12 min » est plus actionnable qu'une date pour un claim qui expire. */
function expiryLabel(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const diffMs = date.getTime() - Date.now();
  if (diffMs <= 0) return 'Expirée';
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes <= 120) return `dans ${minutes} min`;
  return formatDateTime(value);
}

function isExpired(value: string | null): boolean {
  return Boolean(value) && new Date(value as string).getTime() <= Date.now();
}

interface QueueMonitorProps {
  campaignId: number;
  stats: QueueStats | null;
  agents: TeamUser[];
  /** Ouvre le dialogue de réordonnancement porté par la page. */
  onReorder: () => void;
  /** Recharge les stats de la campagne dans la page. */
  onRefresh: () => void | Promise<void>;
  /** Recharge aussi la liste des campagnes (compteurs globaux). */
  onChanged: () => void | Promise<void>;
}

/**
 * Suivi en direct de la file — lecture + actions de régulation.
 *
 * Les compteurs viennent de `GET /api/queue/stats`. Les fiches en cours sont
 * reconstruites depuis les items `claimed` / `in_progress` de la campagne : il
 * n'existe pas encore de route admin « tous les claims », et cet écran ne doit
 * pas en inventer une côté client. L'expiration affichée est
 * `queue_items.claim_expires_at`, la même colonne que le worker d'expiration.
 */
export function QueueMonitor({ campaignId, stats, agents, onReorder, onRefresh, onChanged }: QueueMonitorProps) {
  const { toast } = useToast();
  const [claims, setClaims] = useState<QueueCampaignItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<QueueCampaignItem | null>(null);
  const [reassigningId, setReassigningId] = useState<number | null>(null);

  const loadClaims = useCallback(async () => {
    try {
      const [claimed, inProgress] = await Promise.all([
        api.queue.items(campaignId, { status: 'claimed', limit: 200, order: 'recent' }),
        api.queue.items(campaignId, { status: 'in_progress', limit: 200, order: 'recent' }),
      ]);
      const byId = new Map<number, QueueCampaignItem>();
      for (const row of [...claimed.items, ...inProgress.items]) byId.set(row.item.id, row);
      setClaims([...byId.values()]);
      setLastUpdated(new Date());
    } catch {
      // Un échec ponctuel ne doit pas effacer le dernier instantané : l'admin
      // préfère des chiffres datés à un écran vide.
    } finally {
      setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    setLoading(true);
    setClaims([]);
    void loadClaims();
  }, [loadClaims]);

  useEffect(() => {
    const timer = setInterval(() => {
      void loadClaims();
      void onRefresh();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [loadClaims, onRefresh]);

  const sortedClaims = useMemo(
    () => [...claims].sort((a, b) => {
      const aTime = a.item.claimExpiresAt ? new Date(a.item.claimExpiresAt).getTime() : Number.MAX_SAFE_INTEGER;
      const bTime = b.item.claimExpiresAt ? new Date(b.item.claimExpiresAt).getTime() : Number.MAX_SAFE_INTEGER;
      return aTime - bTime;
    }),
    [claims],
  );

  const refreshAll = async () => {
    await Promise.all([loadClaims(), onRefresh()]);
  };

  const release = async () => {
    if (!releaseTarget) return;
    try {
      await api.queue.release(releaseTarget.item.id);
      toast(`Fiche « ${releaseTarget.contact.businessName} » libérée.`, 'success');
      setReleaseTarget(null);
      await Promise.all([loadClaims(), onRefresh(), onChanged()]);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Libération impossible', 'error');
    }
  };

  const reassign = async (row: QueueCampaignItem, assignedTo: number | null) => {
    const { item, contact } = row;
    setReassigningId(item.id);
    try {
      await api.queue.reassign(item.id, assignedTo);
      toast(
        assignedTo === null
          ? `Fiche « ${contact.businessName} » remise en file.`
          : `Fiche « ${contact.businessName} » réaffectée à ${agentLabel(agents, assignedTo)}. La fiche en cours est libérée.`,
        'success',
      );
      await Promise.all([loadClaims(), onRefresh(), onChanged()]);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Réaffectation impossible', 'error');
    } finally {
      setReassigningId(null);
    }
  };

  if (!stats) {
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          Chargement des statistiques…
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold">Suivi en direct</h3>
          <p className="text-xs text-muted-foreground">
            {lastUpdated ? `Actualisé à ${lastUpdated.toLocaleTimeString('fr-CH')}` : 'Chargement…'}
            {' · '}rafraîchissement automatique toutes les 15 s
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => void refreshAll()} disabled={loading}>
          <RefreshCw className={`mr-1.5 h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Actualiser
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onReorder}>
          <ArrowDownUp className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Réordonner
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <StatTile label="En attente" value={stats.pending} icon={Clock} tone="warning" />
        <StatTile label="Réservées" value={stats.claimed} icon={UserCheck} tone="primary" />
        <StatTile label="En cours" value={stats.inProgress} icon={Activity} />
        <StatTile label="Terminées" value={stats.done} icon={CheckCircle2} tone="success" />
        <StatTile label="Ignorées" value={stats.skipped} icon={SkipForward} tone="destructive" />
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="md:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Gauge className="h-4 w-4 text-primary" aria-hidden="true" />
              Taux de la campagne
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <ProgressBar value={stats.claimRate} label="Taux de prise en charge (réservées + terminées + ignorées)" />
            <ProgressBar value={stats.completionRate} label="Taux de complétion (terminées)" />
            <p className="text-xs text-muted-foreground">
              {stats.completedToday} terminée(s) aujourd’hui · {stats.expiredToday} fiche(s) expirée(s) aujourd’hui
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Users className="h-4 w-4 text-primary" aria-hidden="true" />
              Agents
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p className="flex items-baseline justify-between gap-2">
              <span className="text-muted-foreground">Agents actifs</span>
              <span className="text-xl font-semibold tabular-nums">{stats.activeAgents}</span>
            </p>
            <p className="flex items-baseline justify-between gap-2">
              <span className="text-muted-foreground">{FICHES_EN_COURS}</span>
              <span className="text-xl font-semibold tabular-nums">{stats.activeClaims}</span>
            </p>
            <p className="pt-1 text-xs text-muted-foreground">
              Total de la campagne : {stats.total} fiche(s)
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Timer className="h-4 w-4 text-primary" aria-hidden="true" />
            {FICHES_EN_COURS}
            <span className="ml-1 rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums">{sortedClaims.length}</span>
          </CardTitle>
          <CardDescription>
            Fiches actuellement tenues par un agent, avec leur échéance. Libérer remet la fiche en file ;
            réaffecter clôt la fiche en cours et réserve la fiche pour un autre agent.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading && claims.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">Chargement des fiches en cours…</p>
          ) : sortedClaims.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">
              Aucune {FICHE_EN_COURS.toLowerCase()}. Les agents n’ont rien en cours sur cette campagne.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Agent</TableHead>
                  <TableHead>Prospect</TableHead>
                  <TableHead>Statut</TableHead>
                  <TableHead>Expiration</TableHead>
                  <TableHead className="w-52">Réaffecter</TableHead>
                  <TableHead className="w-28 text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedClaims.map(({ item, contact }) => (
                  <TableRow key={item.id}>
                    <TableCell className="font-medium">{agentLabel(agents, item.assignedTo)}</TableCell>
                    <TableCell>
                      <p className="font-medium">{contact.businessName}</p>
                      <p className="text-xs text-muted-foreground">
                        {[contact.city, contact.phone].filter(Boolean).join(' · ') || '—'}
                      </p>
                    </TableCell>
                    <TableCell><QueueItemStatusBadge status={item.status} /></TableCell>
                    <TableCell>
                      <span className={isExpired(item.claimExpiresAt) ? 'text-destructive' : ''}>
                        {expiryLabel(item.claimExpiresAt)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Select
                        aria-label={`Réaffecter ${contact.businessName}`}
                        value={item.assignedTo === null ? '' : String(item.assignedTo)}
                        disabled={reassigningId === item.id}
                        onChange={(e) => {
                          const value = e.target.value;
                          void reassign({ item, contact }, value ? Number(value) : null);
                        }}
                      >
                        <option value="">Non assigné</option>
                        {agents.map((agent) => (
                          <option key={agent.id} value={agent.id}>{agent.name}</option>
                        ))}
                      </Select>
                    </TableCell>
                    <TableCell className="text-right">
                      {allowedQueueItemEvents(item.status).includes('release') ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setReleaseTarget({ item, contact })}
                        >
                          Libérer
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={releaseTarget !== null}
        title="Libérer cette fiche ?"
        description={
          releaseTarget
            ? `La fiche « ${releaseTarget.contact.businessName} », tenue par ${agentLabel(agents, releaseTarget.item.assignedTo)}, repartira en file et pourra être tirée par un autre agent.`
            : undefined
        }
        confirmLabel="Libérer la fiche"
        onConfirm={release}
        onClose={() => setReleaseTarget(null)}
      />
    </div>
  );
}
