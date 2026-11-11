import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowDownUp, ChevronLeft, ChevronRight, ListOrdered, RefreshCw, Shuffle, Users,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Select } from '../ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { Skeleton } from '../ui/skeleton';
import { useToast } from '../ui/toast';
import { formatDateTime } from '../../lib/utils';
import {
  api,
  type CampaignStatus,
  type QueueCampaignItem,
  type QueueItemStatus,
  type TeamUser,
} from '../../lib/api';
import {
  ITEM_STATUS_LABELS,
  QueueItemStatusBadge,
  formatScore,
} from './queue-ui';
import { allowedQueueItemEvents, isTerminalQueueItemState } from '../../lib/queueMachine';

const PAGE_SIZE = 50;

function agentLabel(agents: TeamUser[], userId: number | null): string {
  if (userId === null) return 'Non assigné';
  return agents.find((agent) => agent.id === userId)?.name ?? `Agent #${userId}`;
}

const STATUS_VALUES: QueueItemStatus[] = ['pending', 'claimed', 'in_progress', 'done', 'skipped'];

interface QueueItemsPanelProps {
  campaignId: number;
  campaignStatus: CampaignStatus;
  agents: TeamUser[];
  /** Ouvre le dialogue de réordonnancement porté par la page. */
  onReorder: () => void;
  /** Rafraîchit les compteurs de la page après une action. */
  onChanged: () => void | Promise<void>;
}

/**
 * Liste opérationnelle d'une campagne : filtre par statut, réaffectation,
 * libération, répartition et réordonnancement.
 *
 * La réaffectation passe par `PATCH /api/queue/items/:id` : le serveur libère
 * lui-même le claim actif (`release_reason = reassigned`) avant de réserver la
 * fiche. L'écran n'a donc jamais à « libérer puis affecter » en deux appels,
 * ce qui laisserait une fenêtre où la fiche est visible par tout le monde.
 */
export function QueueItemsPanel({
  campaignId,
  campaignStatus,
  agents,
  onReorder,
  onChanged,
}: QueueItemsPanelProps) {
  const { toast } = useToast();
  const [status, setStatus] = useState<QueueItemStatus | ''>('');
  const [order, setOrder] = useState<'position' | 'score' | 'recent'>('position');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ items: QueueCampaignItem[]; total: number }>({ items: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<QueueCampaignItem | null>(null);
  const [busyItemId, setBusyItemId] = useState<number | null>(null);
  const [distributing, setDistributing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.queue.items(campaignId, {
        status: status || undefined,
        order,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      });
      setData({ items: result.items ?? [], total: result.total ?? 0 });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement impossible.');
    } finally {
      setLoading(false);
    }
  }, [campaignId, status, order, page]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setPage(1);
  }, [campaignId, status, order]);

  const refresh = async () => {
    await load();
    await onChanged();
  };

  const reassign = async (row: QueueCampaignItem, assignedTo: number | null) => {
    setBusyItemId(row.item.id);
    try {
      await api.queue.reassign(row.item.id, assignedTo);
      toast(
        assignedTo === null
          ? `« ${row.contact.businessName} » remis en file.`
          : `« ${row.contact.businessName} » réservé à ${agentLabel(agents, assignedTo)}.`,
        'success',
      );
      await refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Réaffectation impossible', 'error');
    } finally {
      setBusyItemId(null);
    }
  };

  const release = async () => {
    if (!releaseTarget) return;
    setBusyItemId(releaseTarget.item.id);
    try {
      await api.queue.release(releaseTarget.item.id);
      toast(`« ${releaseTarget.contact.businessName} » libéré.`, 'success');
      setReleaseTarget(null);
      await refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Libération impossible', 'error');
    } finally {
      setBusyItemId(null);
    }
  };

  const distribute = async () => {
    setDistributing(true);
    try {
      const result = await api.queue.distribute(campaignId);
      if (result.reason === 'manual') {
        toast('Répartition manuelle : affectez les fiches une par une.', 'info');
      } else if (result.reason === 'no_agents') {
        toast('Aucun agent actif dans le périmètre de la campagne.', 'error');
      } else if (result.reason === 'no_items') {
        toast('Aucune fiche en attente non réservée à répartir.', 'info');
      } else {
        toast(`${result.assigned} fiche(s) répartie(s) entre ${result.agents.length} agent(s).`, 'success');
      }
      await refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Répartition impossible', 'error');
    } finally {
      setDistributing(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const from = data.total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(page * PAGE_SIZE, data.total);
  const isClosed = campaignStatus === 'closed';

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ListOrdered className="h-4 w-4 text-primary" aria-hidden="true" />
              File de la campagne
            </CardTitle>
            <CardDescription>
              {data.total} fiche(s) · l’ordre manuel pilote le tirage des fiches en attente.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onReorder}
              disabled={isClosed}
              title={isClosed ? 'Une campagne fermée ne se réordonne plus' : undefined}
            >
              <ArrowDownUp className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Réordonner
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void distribute()}
              disabled={distributing || campaignStatus !== 'active'}
              title={campaignStatus !== 'active' ? 'Activez la campagne pour répartir' : undefined}
            >
              <Shuffle className="mr-1.5 h-4 w-4" aria-hidden="true" />
              {distributing ? 'Répartition…' : 'Répartir'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw className={`mr-1.5 h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              Actualiser
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Select
            aria-label="Filtrer par statut"
            className="w-auto min-w-40"
            value={status}
            onChange={(e) => setStatus(e.target.value as QueueItemStatus | '')}
          >
            <option value="">Tous les statuts</option>
            {STATUS_VALUES.map((value) => (
              <option key={value} value={value}>{ITEM_STATUS_LABELS[value]}</option>
            ))}
          </Select>

          <Select
            aria-label="Ordre d’affichage"
            className="w-auto min-w-44"
            value={order}
            onChange={(e) => setOrder(e.target.value as 'position' | 'score' | 'recent')}
          >
            <option value="position">Ordre manuel</option>
            <option value="score">Score décroissant</option>
            <option value="recent">Ajout le plus récent</option>
          </Select>
        </div>

        {agents.length === 0 && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            Aucun agent actif : la réaffectation et la répartition resteront sans effet.
          </p>
        )}

        {error && (
          <ErrorState
            variant="inline"
            title="Impossible de charger la file"
            description={error}
            onRetry={() => void load()}
          />
        )}

        {loading && data.items.length === 0 ? (
          <div className="space-y-2">
            {Array.from({ length: 5 }).map((_, index) => (
              <Skeleton key={index} variant="row" />
            ))}
          </div>
        ) : data.items.length === 0 ? (
          <EmptyState
            variant="inline"
            icon={ListOrdered}
            title="Aucune fiche pour ce filtre"
            description="Ajoutez des prospects à la campagne ou élargissez le filtre."
            action={
              <Button asChild variant="outline" size="sm">
                <a href="#campaign-enqueue">Ajouter des prospects</a>
              </Button>
            }
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16">Pos.</TableHead>
                <TableHead>Prospect</TableHead>
                <TableHead>Statut</TableHead>
                <TableHead className="w-52">Agent</TableHead>
                <TableHead className="w-20">Score</TableHead>
                <TableHead className="w-20">Essais</TableHead>
                <TableHead>Échéance / résultat</TableHead>
                <TableHead className="w-28 text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map(({ item, contact }) => {
                const canReassign = !isTerminalQueueItemState(item.status);
                // Dérivé du manifeste : jamais de bouton « Libérer » sur un état
                // qui ne déclare pas la transition `release`.
                const canRelease = allowedQueueItemEvents(item.status).includes('release');
                return (
                  <TableRow key={item.id}>
                    <TableCell className="tabular-nums text-muted-foreground">{item.position}</TableCell>
                    <TableCell>
                      <p className="font-medium">{contact.businessName}</p>
                      <p className="text-xs text-muted-foreground">
                        {[contact.city, contact.activity, contact.phone].filter(Boolean).join(' · ') || '—'}
                      </p>
                    </TableCell>
                    <TableCell><QueueItemStatusBadge status={item.status} /></TableCell>
                    <TableCell>
                      {canReassign ? (
                        <Select
                          aria-label={`Agent pour ${contact.businessName}`}
                          value={item.assignedTo === null ? '' : String(item.assignedTo)}
                          disabled={busyItemId === item.id}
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
                      ) : (
                        <span className="text-sm text-muted-foreground">{agentLabel(agents, item.assignedTo)}</span>
                      )}
                    </TableCell>
                    <TableCell className="tabular-nums">{formatScore(item.priorityScore)}</TableCell>
                    <TableCell className="tabular-nums">{item.attempts}</TableCell>
                    <TableCell>
                      {item.claimExpiresAt ? (
                        <span className={new Date(item.claimExpiresAt).getTime() <= Date.now() ? 'text-destructive' : ''}>
                          {formatDateTime(item.claimExpiresAt)}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">{item.lastOutcome || '—'}</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {canRelease ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busyItemId === item.id}
                          onClick={() => setReleaseTarget({ item, contact })}
                        >
                          Libérer
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
          <span>
            {data.total === 0 ? '0 fiche' : `${from}–${to} sur ${data.total}`}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setPage((previous) => Math.max(1, previous - 1))}
              disabled={page <= 1 || loading}
            >
              <ChevronLeft className="mr-1 h-4 w-4" aria-hidden="true" />
              Précédent
            </Button>
            <span className="tabular-nums">{page} / {totalPages}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setPage((previous) => Math.min(totalPages, previous + 1))}
              disabled={page >= totalPages || loading}
            >
              Suivant
              <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </CardContent>

      <ConfirmDialog
        open={releaseTarget !== null}
        title="Libérer cette fiche ?"
        description={
          releaseTarget
            ? `« ${releaseTarget.contact.businessName} » tenue par ${agentLabel(agents, releaseTarget.item.assignedTo)} repartira en file.`
            : undefined
        }
        confirmLabel="Libérer"
        onConfirm={release}
        onClose={() => setReleaseTarget(null)}
      />
    </Card>
  );
}
