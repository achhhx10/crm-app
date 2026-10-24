import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle, CheckCircle2, Clock, Megaphone, Pause, Pencil, Play, Plus, RefreshCw,
  Trash2, Users, XCircle, Activity, Gauge, ListOrdered, Upload,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
import { useToast } from '../../components/ui/toast';
import { CampaignFormDialog } from '../../components/queue/CampaignFormDialog';
import { BulkEnqueuePanel } from '../../components/queue/BulkEnqueuePanel';
import { QueueMonitor } from '../../components/queue/QueueMonitor';
import { QueueItemsPanel } from '../../components/queue/QueueItemsPanel';
import { QuotaPanel } from '../../components/queue/QuotaPanel';
import { ReorderDialog } from '../../components/queue/ReorderDialog';
import {
  CampaignStatusBadge,
  CAMPAIGN_STATUS_LABELS,
  STRATEGY_LABELS,
  StatTile,
  StrategyBadge,
} from '../../components/queue/queue-ui';
import { formatDate } from '../../lib/utils';
import {
  api,
  type CampaignStatus,
  type QueueCampaign,
  type QueueCampaignDetail,
  type QueueQuota,
  type QueueStats,
  type Team,
  type TeamUser,
} from '../../lib/api';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../../lib/tabParams';

export type Tab = TabOf<'campaigns'>;

/** Onglets exposés tels quels au contrat d'URL (`?tab=`). */
export const CAMPAIGN_TABS = PAGE_TABS.campaigns;

const TABS: Array<{ id: Tab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'monitor', label: 'Moniteur', icon: Gauge },
  { id: 'items', label: 'Prospects', icon: ListOrdered },
  { id: 'enqueue', label: 'Ajout en masse', icon: Upload },
  { id: 'quotas', label: 'Quotas', icon: Users },
];

/**
 * Campagnes & file de travail (admin).
 *
 * Trois lectures d'un même objet :
 *   - à gauche, les campagnes et leur cycle de vie ;
 *   - au centre, la campagne sélectionnée (moniteur, fiches, ajout, quotas) ;
 *   - en haut, les compteurs GLOBAUX (`/stats` sans campagne) pour ne jamais
 *     croire que la campagne affichée est toute l'activité de l'équipe.
 *
 * Route montée par `src/routes/features/campaigns.tsx` avec `admin: true` :
 * aucun écran agent ne pointe ici et App.tsx/admin.tsx restent intacts.
 */
export function CampaignsPage() {
  const { toast } = useToast();

  const [campaigns, setCampaigns] = useState<QueueCampaign[]>([]);
  const [globalStats, setGlobalStats] = useState<QueueStats | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<QueueCampaignDetail | null>(null);
  const [detailVersion, setDetailVersion] = useState(0);
  const [detailLoading, setDetailLoading] = useState(false);

  const [agents, setAgents] = useState<TeamUser[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [quotas, setQuotas] = useState<QueueQuota[]>([]);
  const [cities, setCities] = useState<string[]>([]);
  const [activities, setActivities] = useState<string[]>([]);
  const [sources, setSources] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<CampaignStatus | ''>('');
  const [includeClosed, setIncludeClosed] = useState(false);
  // L'onglet vit dans l'URL : F5, Retour et partage conservent la même vue.
  // Une valeur inconnue (`?tab=autre-ecran`) retombe sur « Moniteur ».
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('campaigns', searchParams);
  const selectTab = (next: Tab) =>
    setSearchParams((prev) => withTab('campaigns', prev, next));

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<QueueCampaign | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<QueueCampaign | null>(null);
  const [reorderOpen, setReorderOpen] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<number | null>(null);

  const loadGlobalStats = useCallback(async () => {
    try {
      setGlobalStats(await api.queue.stats());
    } catch {
      // Le bandeau global est un confort ; son échec ne doit pas masquer la page.
    }
  }, []);

  const loadCampaigns = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.queue.campaigns({
        status: statusFilter || undefined,
        includeClosed,
      });
      const list = res.campaigns ?? [];
      setCampaigns(list);
      setSelectedId((previous) => {
        if (previous !== null && list.some((campaign) => campaign.id === previous)) return previous;
        return list[0]?.id ?? null;
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des campagnes impossible.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, includeClosed]);

  const loadSupport = useCallback(async () => {
    try {
      const [usersRes, teamsRes, quotasRes, cityList, activityList, sourcesRes] = await Promise.all([
        api.auth.users(),
        api.auth.teams(),
        api.queue.quotas(),
        api.contacts.cities(),
        api.contacts.activities(),
        api.dashboard.sources(),
      ]);
      setAgents((usersRes ?? []).filter((user) => user.role === 'agent' && !user.disabledAt));
      setTeams(teamsRes ?? []);
      setQuotas(quotasRes.quotas ?? []);
      setCities(cityList ?? []);
      setActivities(activityList ?? []);
      const rows = (sourcesRes as { rows?: Array<{ source: string }> } | null)?.rows ?? [];
      setSources(rows.map((row) => row.source).filter((source) => source && source !== 'inconnu'));
    } catch (err) {
      // Les sélecteurs peuvent échouer indépendamment de la liste des campagnes.
      toast(err instanceof Error ? err.message : 'Chargement des agents impossible', 'error');
    }
  }, [toast]);

  const loadQuotas = useCallback(async () => {
    try {
      const res = await api.queue.quotas();
      setQuotas(res.quotas ?? []);
    } catch {
      // Quotas : le panneau affichera l’état précédent.
    }
  }, []);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  useEffect(() => {
    void loadSupport();
  }, [loadSupport]);

  useEffect(() => {
    void loadGlobalStats();
  }, [loadGlobalStats]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    api.queue
      .campaign(selectedId)
      .then((result) => {
        if (!cancelled) setDetail(result);
      })
      .catch((err) => {
        if (!cancelled) {
          setDetail(null);
          toast(err instanceof Error ? err.message : 'Détail de campagne indisponible', 'error');
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, detailVersion, toast]);

  const refreshSelected = useCallback(async () => {
    setDetailVersion((version) => version + 1);
  }, []);

  const refreshAll = useCallback(async () => {
    // Le référentiel (agents, équipes, sources) ne change pas pendant une
    // session admin : le recharger après chaque libération de fiche ferait six
    // requêtes pour un seul compteur. Les quotas ont leur propre rafraîchissement.
    await Promise.all([loadCampaigns(), loadGlobalStats()]);
    setDetailVersion((version) => version + 1);
  }, [loadCampaigns, loadGlobalStats]);

  const selectedCampaign = useMemo(
    () => campaigns.find((campaign) => campaign.id === selectedId) ?? null,
    [campaigns, selectedId],
  );

  const detailCampaign = detail && detail.campaign.id === selectedId ? detail.campaign : null;
  const campaign = detailCampaign ?? selectedCampaign ?? null;
  const strategy = detail?.rule?.strategy ?? selectedCampaign?.strategy ?? 'round_robin';
  const stats = detail && detail.campaign.id === selectedId ? detail.stats : null;

  const editingCampaign: QueueCampaign | null = campaign
    ? {
        ...campaign,
        strategy,
        ruleEnabled: detail?.rule?.enabled ?? selectedCampaign?.ruleEnabled ?? true,
      }
    : null;

  const teamName = campaign?.teamId
    ? teams.find((team) => team.id === campaign.teamId)?.name ?? `Équipe #${campaign.teamId}`
    : 'Toutes les équipes';

  const activeCount = campaigns.filter((item) => item.status === 'active').length;

  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };

  const openEdit = () => {
    if (!editingCampaign) return;
    setEditing(editingCampaign);
    setFormOpen(true);
  };

  const onSaved = async (saved: { id: number }) => {
    toast(editing ? 'Campagne mise à jour.' : 'Campagne créée.', 'success');
    setSelectedId(saved.id);
    await refreshAll();
  };

  const changeStatus = async (campaignId: number, action: 'pause' | 'resume' | 'close') => {
    setActionBusyId(campaignId);
    try {
      await api.queue.setCampaignStatus(campaignId, action);
      toast(
        action === 'pause' ? 'Campagne mise en pause.' : action === 'resume' ? 'Campagne reprise.' : 'Campagne fermée.',
        'success',
      );
      await refreshAll();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Action impossible', 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const removeCampaign = async () => {
    if (!deleteTarget) return;
    setActionBusyId(deleteTarget.id);
    try {
      await api.queue.deleteCampaign(deleteTarget.id);
      toast('Campagne supprimée.', 'success');
      if (selectedId === deleteTarget.id) setSelectedId(null);
      setDeleteTarget(null);
      await refreshAll();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Suppression impossible', 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3 px-1">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold">
            <Megaphone className="h-6 w-6 text-primary" aria-hidden="true" />
            Campagnes &amp; scripts
          </h1>
          <p className="text-sm text-muted-foreground">
            Créez des lots de prospects, pilotez la distribution et surveillez les prises en charge en direct.
          </p>
        </div>
        <Button type="button" onClick={openCreate}>
          <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Nouvelle campagne
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Campagnes actives" value={activeCount} icon={Activity} tone="success" hint="Parmi la vue courante" />
        <StatTile
          label="Fiches en file"
          value={globalStats?.pending ?? '—'}
          icon={Clock}
          tone="warning"
          hint="Toutes campagnes"
        />
        <StatTile
          label="Claims actifs"
          value={globalStats?.activeClaims ?? '—'}
          icon={CheckCircle2}
          hint={globalStats ? `${globalStats.activeAgents} agent(s) actif(s)` : 'Toutes campagnes'}
        />
        <StatTile
          label="Terminées aujourd’hui"
          value={globalStats?.completedToday ?? '—'}
          icon={Gauge}
          hint="Toutes campagnes"
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Select
          aria-label="Filtrer les campagnes par statut"
          className="w-auto min-w-44"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as CampaignStatus | '')}
        >
          <option value="">Tous les statuts</option>
          {(Object.keys(CAMPAIGN_STATUS_LABELS) as CampaignStatus[]).map((value) => (
            <option key={value} value={value}>{CAMPAIGN_STATUS_LABELS[value]}</option>
          ))}
        </Select>

        <label className="flex min-h-[40px] items-center gap-2 rounded-md border px-3 text-sm">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[hsl(var(--primary))]"
            checked={includeClosed}
            onChange={(e) => setIncludeClosed(e.target.checked)}
          />
          Inclure les campagnes fermées
        </label>

        <Button type="button" variant="ghost" size="sm" onClick={() => void refreshAll()} disabled={loading}>
          <RefreshCw className={`mr-1.5 h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Actualiser
        </Button>
      </div>

      {error && (
        <p role="alert" className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          {error}
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-4">
        {/* ---------------------------------------------------------- */}
        {/* Liste des campagnes                                        */}
        {/* ---------------------------------------------------------- */}
        <div className="space-y-2 lg:col-span-1">
          <p className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {campaigns.length} campagne(s)
          </p>

          {loading && campaigns.length === 0 ? (
            <div className="space-y-2">
              <Skeleton variant="card" className="h-28" />
              <Skeleton variant="card" className="h-28" />
              <Skeleton variant="card" className="h-28" />
            </div>
          ) : campaigns.length === 0 ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">
                Aucune campagne. Créez-en une pour commencer.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-2 lg:max-h-[70vh] lg:overflow-y-auto lg:pr-1">
              {campaigns.map((item) => {
                const isSelected = item.id === selectedId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    aria-current={isSelected ? 'true' : undefined}
                    className={`w-full rounded-lg border px-3 py-3 text-left transition-colors ${
                      isSelected
                        ? 'border-primary bg-primary/5 shadow-sm'
                        : 'bg-card hover:border-primary/40 hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{item.name}</span>
                      <CampaignStatusBadge status={item.status} />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <StrategyBadge strategy={item.strategy} />
                      <Badge variant="outline" className="font-normal">Prio {item.priority}</Badge>
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {item.startAt || item.endAt
                        ? `${formatDate(item.startAt)} → ${formatDate(item.endAt)}`
                        : 'Dates non définies'}
                    </p>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* ---------------------------------------------------------- */}
        {/* Détail de la campagne sélectionnée                         */}
        {/* ---------------------------------------------------------- */}
        <div className="space-y-4 lg:col-span-3">
          {!campaign ? (
            <Card>
              <CardContent className="flex min-h-64 flex-col items-center justify-center gap-3 py-12 text-center">
                <Megaphone className="h-10 w-10 text-muted-foreground/50" aria-hidden="true" />
                <p className="text-sm text-muted-foreground">
                  {detailLoading ? 'Chargement de la campagne…' : 'Sélectionnez une campagne ou créez-en une.'}
                </p>
                {!detailLoading && (
                  <Button type="button" variant="outline" onClick={openCreate}>
                    <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Nouvelle campagne
                  </Button>
                )}
              </CardContent>
            </Card>
          ) : (
            <>
              <Card>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-xl">{campaign.name}</CardTitle>
                        <CampaignStatusBadge status={campaign.status} />
                        <StrategyBadge strategy={strategy} />
                      </div>
                      <CardDescription className="mt-1">
                        {campaign.description || 'Aucune description.'}
                      </CardDescription>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <Button type="button" size="sm" variant="outline" onClick={openEdit}>
                        <Pencil className="mr-1.5 h-4 w-4" aria-hidden="true" />
                        Modifier
                      </Button>
                      {campaign.status === 'active' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={actionBusyId === campaign.id}
                          onClick={() => void changeStatus(campaign.id, 'pause')}
                        >
                          <Pause className="mr-1.5 h-4 w-4" aria-hidden="true" />
                          Pause
                        </Button>
                      )}
                      {campaign.status === 'paused' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="success"
                          disabled={actionBusyId === campaign.id}
                          onClick={() => void changeStatus(campaign.id, 'resume')}
                        >
                          <Play className="mr-1.5 h-4 w-4" aria-hidden="true" />
                          Reprendre
                        </Button>
                      )}
                      {campaign.status !== 'closed' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={actionBusyId === campaign.id}
                          onClick={() => void changeStatus(campaign.id, 'close')}
                        >
                          <XCircle className="mr-1.5 h-4 w-4" aria-hidden="true" />
                          Fermer
                        </Button>
                      )}
                      {(campaign.status === 'draft' || campaign.status === 'closed') && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="text-destructive hover:text-destructive"
                          disabled={actionBusyId === campaign.id}
                          onClick={() => setDeleteTarget(editingCampaign)}
                        >
                          <Trash2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
                          Supprimer
                        </Button>
                      )}
                    </div>
                  </div>
                </CardHeader>

                <CardContent>
                  <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 xl:grid-cols-6">
                    <div>
                      <dt className="text-xs text-muted-foreground">Début</dt>
                      <dd className="font-medium">{formatDate(campaign.startAt)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Fin</dt>
                      <dd className="font-medium">{formatDate(campaign.endAt)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Priorité</dt>
                      <dd className="font-medium tabular-nums">{campaign.priority}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Équipe</dt>
                      <dd className="font-medium">{teamName}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Distribution</dt>
                      <dd className="font-medium">{STRATEGY_LABELS[strategy]}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Créée le</dt>
                      <dd className="font-medium">{formatDate(campaign.createdAt)}</dd>
                    </div>
                  </dl>
                </CardContent>
              </Card>

              <div role="tablist" aria-label="Sections de la campagne" className="flex flex-wrap gap-2">
                {TABS.map((entry) => (
                  <Button
                    key={entry.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === entry.id}
                    variant={tab === entry.id ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => selectTab(entry.id)}
                  >
                    <entry.icon className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    {entry.label}
                  </Button>
                ))}
              </div>

              {tab === 'monitor' && (
                <QueueMonitor
                  campaignId={campaign.id}
                  stats={stats}
                  agents={agents}
                  onReorder={() => setReorderOpen(true)}
                  onRefresh={refreshSelected}
                  onChanged={refreshAll}
                />
              )}

              {tab === 'items' && (
                <QueueItemsPanel
                  campaignId={campaign.id}
                  campaignStatus={campaign.status}
                  agents={agents}
                  onReorder={() => setReorderOpen(true)}
                  onChanged={refreshAll}
                />
              )}

              {tab === 'enqueue' && (
                <BulkEnqueuePanel
                  campaignId={campaign.id}
                  campaignName={campaign.name}
                  cities={cities}
                  activities={activities}
                  sources={sources}
                  onEnqueued={refreshAll}
                />
              )}

              {tab === 'quotas' && (
                <QuotaPanel
                  campaignId={campaign.id}
                  agents={agents}
                  quotas={quotas}
                  onChanged={async () => {
                    await loadQuotas();
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>

      <CampaignFormDialog
        open={formOpen}
        initial={editing}
        teams={teams}
        onClose={() => setFormOpen(false)}
        onSaved={onSaved}
      />

      {campaign && (
        <ReorderDialog
          open={reorderOpen}
          campaignId={campaign.id}
          campaignName={campaign.name}
          agents={agents}
          onClose={() => setReorderOpen(false)}
          onSaved={refreshAll}
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Supprimer cette campagne ?"
        description={
          deleteTarget
            ? `« ${deleteTarget.name} » et ses fiches de file seront supprimées définitivement. Une campagne ayant du travail en cours doit d’abord être fermée.`
            : undefined
        }
        confirmLabel="Supprimer"
        destructive
        onConfirm={removeCampaign}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
