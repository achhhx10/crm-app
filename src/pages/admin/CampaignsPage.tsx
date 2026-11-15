import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Activity, CheckCircle2, ChevronLeft, Clock, Gauge, ListOrdered, Megaphone, Pause, Pencil, Play,
  Plus, RefreshCw, Settings, Trash2, Users, XCircle,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
import { ContextMenu, type ContextMenuItem } from '../../components/ui/context-menu';
import { EmptyState } from '../../components/ui/empty-state';
import { ErrorState } from '../../components/ui/error-state';
import { FOCUS_RING } from '../../components/ui/focus';
import { PageHeader } from '../../components/ui/page-header';
import { ScreenTabs, TabPanel } from '../../components/ui/screen-tabs';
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
  ProgressBar,
  STRATEGY_LABELS,
  StatTile,
  StrategyBadge,
} from '../../components/queue/queue-ui';
import { FICHES_EN_COURS, PROSPECT } from '../../lib/vocabulary';
import { cn, formatDate } from '../../lib/utils';
import {
  api,
  type CampaignStatus,
  type QueueCampaign,
  type QueueCampaignBase,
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
  { id: 'overview', label: 'Vue d’ensemble', icon: Gauge },
  { id: 'queue', label: 'File d’appel', icon: ListOrdered },
  { id: 'settings', label: 'Réglages', icon: Settings },
];

const DESKTOP_QUERY = '(min-width: 1024px)';

function isDesktopViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(DESKTOP_QUERY).matches;
  }
  return window.innerWidth >= 1024;
}

/**
 * Campagnes (admin) — un seul écran, trois questions :
 *   - où en est chaque campagne (liste compacte) ;
 *   - que se passe-t-il maintenant (vue d'ensemble) ;
 *   - que faire ensuite (file d'appel, réglages).
 *
 * La liste et le détail partagent le même espace : sur mobile le détail
 * remplace la liste (bouton « Toutes les campagnes »), sur desktop ils sont
 * côte à côte. Les données viennent des mêmes routes serveur ; seule la
 * présentation change.
 */
export function CampaignsPage() {
  const { toast } = useToast();

  const [campaigns, setCampaigns] = useState<QueueCampaign[]>([]);
  const [campaignStats, setCampaignStats] = useState<Record<number, QueueStats>>({});
  const [globalStats, setGlobalStats] = useState<QueueStats | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<QueueCampaignDetail | null>(null);
  const [detailVersion, setDetailVersion] = useState(0);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [agents, setAgents] = useState<TeamUser[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [quotas, setQuotas] = useState<QueueQuota[]>([]);
  const [cities, setCities] = useState<string[]>([]);
  const [activities, setActivities] = useState<string[]>([]);
  const [sources, setSources] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<CampaignStatus | ''>('');
  const [includeClosed, setIncludeClosed] = useState(false);
  // L'onglet vit dans l'URL : F5, Retour et partage conservent la même vue.
  // Une valeur inconnue (`?tab=autre-ecran`) retombe sur « Vue d’ensemble ».
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('campaigns', searchParams);
  const selectTab = (next: Tab) =>
    setSearchParams((prev) => withTab('campaigns', prev, next));

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<QueueCampaign | null>(null);
  const [closeTarget, setCloseTarget] = useState<QueueCampaignBase | null>(null);
  const [closingStatsLoading, setClosingStatsLoading] = useState(false);
  const [closingStatsError, setClosingStatsError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<QueueCampaign | null>(null);
  const [reorderOpen, setReorderOpen] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<number | null>(null);

  // Évite qu'une réponse de liste plus ancienne écrase un filtre plus récent.
  const listRequest = useRef(0);

  const loadGlobalStats = useCallback(async () => {
    try {
      setGlobalStats(await api.queue.stats());
    } catch {
      // Le bandeau global est un confort ; son échec ne doit pas masquer la page.
    }
  }, []);

  const loadCampaigns = useCallback(async () => {
    const requestId = listRequest.current + 1;
    listRequest.current = requestId;
    setLoading(true);
    setListError(null);
    try {
      const res = await api.queue.campaigns({
        status: statusFilter || undefined,
        includeClosed,
      });
      if (requestId !== listRequest.current) return;
      const list = res.campaigns ?? [];
      setCampaigns(list);
      setSelectedId((previous) => {
        if (previous !== null && list.some((campaign) => campaign.id === previous)) return previous;
        return null;
      });
      setListError(null);

      // Progression + agents de chaque carte, avec les routes existantes.
      // Un échec ponctuel laisse simplement la carte sans chiffres.
      const results = await Promise.allSettled(list.map((campaign) => api.queue.stats(campaign.id)));
      if (requestId !== listRequest.current) return;
      const next: Record<number, QueueStats> = {};
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') next[list[index].id] = result.value;
      });
      setCampaignStats((previous) => ({ ...previous, ...next }));
    } catch (err) {
      if (requestId !== listRequest.current) return;
      setListError(err instanceof Error ? err.message : 'Chargement des campagnes impossible.');
    } finally {
      if (requestId === listRequest.current) setLoading(false);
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
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    api.queue
      .campaign(selectedId)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        setCampaignStats((previous) => ({ ...previous, [result.campaign.id]: result.stats }));
      })
      .catch((err) => {
        if (cancelled) return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : 'Détail de campagne indisponible.');
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, detailVersion]);

  // Sur desktop, la première campagne s'ouvre d'office. Sur mobile, la liste
  // reste le point d'entrée : le détail ne s'affiche qu'après un clic.
  useEffect(() => {
    if (selectedId !== null || campaigns.length === 0) return;
    if (isDesktopViewport()) setSelectedId(campaigns[0].id);
  }, [campaigns, selectedId]);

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
  const openCampaignStats = campaign ? stats ?? campaignStats[campaign.id] ?? null : null;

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

  const changeStatus = async (campaignId: number, action: 'pause' | 'resume') => {
    setActionBusyId(campaignId);
    try {
      await api.queue.setCampaignStatus(campaignId, action);
      toast(action === 'pause' ? 'Campagne mise en pause.' : 'Campagne reprise.', 'success');
      await refreshAll();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Action impossible', 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  /**
   * Ouvre la confirmation de fermeture avec le travail restant. Si les
   * compteurs n'ont pas encore été chargés, on les demande avant d'afficher
   * le résumé — sans jamais bloquer la fermeture si la requête échoue.
   */
  const openCloseDialog = async (target: QueueCampaignBase) => {
    setCloseTarget(target);
    setClosingStatsError(null);
    if (campaignStats[target.id]) return;
    setClosingStatsLoading(true);
    try {
      const result = await api.queue.stats(target.id);
      setCampaignStats((previous) => ({ ...previous, [target.id]: result }));
    } catch (err) {
      setClosingStatsError(err instanceof Error ? err.message : 'Compteurs indisponibles.');
    } finally {
      setClosingStatsLoading(false);
    }
  };

  /**
   * Fermeture : l'action est définitive. La confirmation affiche le travail
   * restant ; en cas d'échec, ConfirmDialog reste ouvert pour que le message
   * d'erreur ne se perde pas.
   */
  const closeCampaign = async () => {
    if (!closeTarget) return;
    setActionBusyId(closeTarget.id);
    try {
      await api.queue.setCampaignStatus(closeTarget.id, 'close');
      toast('Campagne fermée.', 'success');
      setCloseTarget(null);
      await refreshAll();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Fermeture impossible', 'error');
      throw err;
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

  const closeStats = closeTarget ? stats ?? campaignStats[closeTarget.id] ?? null : null;
  const closeInProgress = closeStats ? closeStats.claimed + closeStats.inProgress : 0;
  const closePending = closeStats ? closeStats.pending : 0;

  const actionItems: ContextMenuItem[] = [];
  if (campaign) {
    actionItems.push({
      id: 'edit',
      label: 'Modifier la campagne',
      icon: <Pencil aria-hidden="true" className="h-4 w-4" />,
      onSelect: openEdit,
    });
    if (campaign.status === 'active' || campaign.status === 'paused') {
      actionItems.push({
        id: 'close',
        label: 'Fermer la campagne',
        icon: <XCircle aria-hidden="true" className="h-4 w-4" />,
        disabled: actionBusyId === campaign.id,
        onSelect: () => void openCloseDialog(campaign),
      });
    }
    if (campaign.status === 'draft' || campaign.status === 'closed') {
      actionItems.push({ type: 'separator', id: 'campaign-actions-separator' });
      actionItems.push({
        id: 'delete',
        label: 'Supprimer la campagne',
        icon: <Trash2 aria-hidden="true" className="h-4 w-4" />,
        destructive: true,
        onSelect: () => setDeleteTarget(editingCampaign),
      });
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Megaphone}
        title="Campagnes"
        subtitle="Créez une campagne, suivez sa file d’appel et fermez-la sans perdre de fiche."
        actions={
          <Button type="button" onClick={openCreate}>
            <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Nouvelle campagne
          </Button>
        }
      />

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
          label={FICHES_EN_COURS}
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

        <label className="flex min-h-11 items-center gap-2 rounded-md border px-3 text-sm">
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

      {listError && campaigns.length === 0 && !loading ? (
        <ErrorState
          title="Impossible de charger les campagnes"
          description={listError}
          onRetry={() => void loadCampaigns()}
        />
      ) : (
        <>
          {listError && (
            <ErrorState
              variant="inline"
              title="Impossible d’actualiser les campagnes"
              description={listError}
              onRetry={() => void loadCampaigns()}
            />
          )}

          <div className="grid gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        {/* ---------------------------------------------------------- */}
        {/* Liste compacte des campagnes                               */}
        {/* ---------------------------------------------------------- */}
        <section
          aria-label="Liste des campagnes"
          className={cn('space-y-2', campaign && 'hidden lg:block')}
        >
          <p className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {campaigns.length} campagne(s)
          </p>

          {loading && campaigns.length === 0 ? (
            <div className="space-y-2">
              <Skeleton variant="card" className="h-24" />
              <Skeleton variant="card" className="h-24" />
              <Skeleton variant="card" className="h-24" />
            </div>
          ) : campaigns.length === 0 ? (
            <EmptyState
              icon={Megaphone}
              title="Aucune campagne"
              description={`Créez une campagne pour rassembler les ${PROSPECT.toLowerCase()}s à appeler.`}
              action={
                <Button type="button" onClick={openCreate}>
                  <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Nouvelle campagne
                </Button>
              }
            />
          ) : (
            <div className="space-y-2 lg:max-h-[70vh] lg:overflow-y-auto lg:pr-1">
              {campaigns.map((item) => {
                const isSelected = item.id === selectedId;
                const itemStats = campaignStats[item.id] ?? null;
                const progress = itemStats && itemStats.total > 0
                  ? itemStats.done / itemStats.total
                  : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    aria-current={isSelected ? 'page' : undefined}
                    className={`min-h-11 w-full rounded-lg border px-3 py-3 text-left transition-colors ${FOCUS_RING} ${
                      isSelected
                        ? 'border-primary bg-primary/5 shadow-sm'
                        : 'bg-card hover:border-primary/40 hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{item.name}</span>
                      <CampaignStatusBadge status={item.status} />
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="font-normal">Priorité {item.priority}</Badge>
                    </div>

                    {itemStats ? (
                      <div className="mt-2 space-y-1">
                        <ProgressBar
                          value={progress}
                          label={`${itemStats.done} sur ${itemStats.total} traitées`}
                        />
                        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <Users className="h-3.5 w-3.5" aria-hidden="true" />
                          {itemStats.activeAgents} agent(s) actif(s)
                        </p>
                      </div>
                    ) : (
                      <p className="mt-2 text-xs text-muted-foreground">Progression en cours de calcul…</p>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* ---------------------------------------------------------- */}
        {/* Détail de la campagne sélectionnée                         */}
        {/* ---------------------------------------------------------- */}
        <section
          aria-label="Détail de la campagne"
          className={cn('space-y-4', !campaign && 'hidden lg:block')}
        >
          {campaign ? (
            <>
              <div className="lg:hidden">
                <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedId(null)}>
                  <ChevronLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Toutes les campagnes
                </Button>
              </div>

              <Card>
                <CardContent className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="font-display text-xl font-semibold leading-tight tracking-[-0.02em]">
                          {campaign.name}
                        </h2>
                        <CampaignStatusBadge status={campaign.status} />
                        <StrategyBadge strategy={strategy} />
                        <Badge variant="outline" className="font-normal">Priorité {campaign.priority}</Badge>
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {campaign.description || 'Aucune description.'}
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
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
                      <ContextMenu
                        label={`Actions pour ${campaign.name}`}
                        kebabLabel="Actions de la campagne"
                        items={actionItems}
                        disabled={actionBusyId === campaign.id}
                      >
                        <span aria-hidden="true" />
                      </ContextMenu>
                    </div>
                  </div>
                </CardContent>
              </Card>

              {detailError && (
                <ErrorState
                  variant="inline"
                  title="Détail indisponible"
                  description={detailError}
                  onRetry={() => void refreshSelected()}
                />
              )}

              <ScreenTabs
                idPrefix="campaign"
                ariaLabel="Sections de la campagne"
                tabs={TABS}
                value={tab}
                onChange={selectTab}
              />

              <TabPanel idPrefix="campaign" tab="overview" active={tab === 'overview'}>
                <QueueMonitor
                  campaignId={campaign.id}
                  stats={openCampaignStats}
                  agents={agents}
                  onReorder={() => setReorderOpen(true)}
                  onRefresh={refreshSelected}
                  onChanged={refreshAll}
                />
              </TabPanel>

              <TabPanel idPrefix="campaign" tab="queue" active={tab === 'queue'}>
                <div className="space-y-4">
                  <QueueItemsPanel
                    campaignId={campaign.id}
                    campaignStatus={campaign.status}
                    agents={agents}
                    onReorder={() => setReorderOpen(true)}
                    onChanged={refreshAll}
                  />
                  <div id="campaign-enqueue">
                    <BulkEnqueuePanel
                      campaignId={campaign.id}
                      campaignName={campaign.name}
                      cities={cities}
                      activities={activities}
                      sources={sources}
                      onEnqueued={refreshAll}
                    />
                  </div>
                </div>
              </TabPanel>

              <TabPanel idPrefix="campaign" tab="settings" active={tab === 'settings'}>
                <div className="space-y-4">
                  <Card>
                    <CardHeader>
                      <CardTitle>Réglages de la campagne</CardTitle>
                      <CardDescription>
                        Dates, priorité, équipe et répartition des fiches. Les quotas par agent suivent.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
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
                          <dt className="text-xs text-muted-foreground">Répartition</dt>
                          <dd className="font-medium">{STRATEGY_LABELS[strategy]}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">Créée le</dt>
                          <dd className="font-medium">{formatDate(campaign.createdAt)}</dd>
                        </div>
                      </dl>
                      <Button type="button" variant="outline" onClick={openEdit}>
                        <Pencil className="mr-1.5 h-4 w-4" aria-hidden="true" />
                        Modifier les réglages
                      </Button>
                    </CardContent>
                  </Card>

                  <QuotaPanel
                    campaignId={campaign.id}
                    agents={agents}
                    quotas={quotas}
                    onChanged={async () => {
                      await loadQuotas();
                    }}
                  />
                </div>
              </TabPanel>
            </>
          ) : detailLoading ? (
            <div className="space-y-4">
              <Skeleton variant="card" className="h-32" />
              <Skeleton variant="card" className="h-64" />
            </div>
          ) : (
            <Card>
              <CardContent>
                <EmptyState
                  icon={Megaphone}
                  title="Sélectionnez une campagne"
                  description="Choisissez une campagne dans la liste pour voir sa file d’appel."
                  action={
                    <Button type="button" variant="outline" onClick={openCreate}>
                      <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
                      Nouvelle campagne
                    </Button>
                  }
                />
              </CardContent>
            </Card>
          )}
        </section>
          </div>
        </>
      )}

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
        open={closeTarget !== null}
        title="Fermer cette campagne ?"
        description={
          closeTarget && closeStats
            ? `Fermer « ${closeTarget.name} » ?\n\n` +
              `${closeInProgress} fiche(s) en cours · ${closePending} fiche(s) non traitée(s).\n\n` +
              (closeInProgress > 0
                ? 'Les fiches en cours ne sont pas interrompues : les agents peuvent terminer leur appel. La campagne ne proposera plus de nouvelle fiche.'
                : 'La campagne ne proposera plus aucune fiche. Vous pourrez toujours la consulter ou la supprimer.')
            : closeTarget
              ? closingStatsLoading
                ? 'Chargement du travail restant…'
                : closingStatsError
                  ? 'Les compteurs sont indisponibles. La fermeture reste possible ; les fiches en cours ne seront pas interrompues.'
                  : 'Chargement du travail restant…'
              : undefined
        }
        confirmLabel="Fermer la campagne"
        onConfirm={closeCampaign}
        onClose={() => {
          setCloseTarget(null);
          setClosingStatsError(null);
        }}
      />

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
