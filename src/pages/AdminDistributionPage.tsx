import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Building2, MapPin, RefreshCw, Search, UserX, Users, type LucideIcon } from 'lucide-react';
import {
  api,
  ApiError,
  type DistributionAgent,
  type DistributionSnapshot,
} from '../lib/api';
import { cn, formatDateTime } from '../lib/utils';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Dialog, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { EmptyState } from '../components/ui/empty-state';
import { ErrorState } from '../components/ui/error-state';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { Skeleton } from '../components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table';

/**
 * RÉPARTITION DES PROSPECTS — `/admin/repartition`.
 *
 * Répond à la question de l'exploitant : « quel agent a combien de prospects,
 * et dans quelles villes ? ». L'écran est strictement en LECTURE SEULE :
 * aucune affectation n'est modifiée ici, aucun bouton ne déplace un prospect.
 *
 * - le tableau desktop donne l'essentiel en un regard (portefeuille, villes,
 *   top villes) ;
 * - le tiroir « Voir » ouvre la liste COMPLÈTE des villes et leurs volumes ;
 * - les cartes mobiles reprennent les mêmes informations sous 768 px ;
 * - une recherche filtre les agents par nom ou e-mail ;
 * - les états skeleton / erreur-réessayer / vide ne fabriquent jamais un
 *   chiffre : une panne reste une panne, une liste vide reste un fait.
 */

/** Normalise une recherche (casse et accents ignorés). */
function normalizeSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Filtre les agents par nom ou e-mail, sans modifier la source. */
export function filterDistributionAgents(
  agents: readonly DistributionAgent[],
  query: string,
): DistributionAgent[] {
  const needle = normalizeSearch(query);
  if (!needle) return [...agents];
  return agents.filter((agent) =>
    normalizeSearch(`${agent.name} ${agent.email}`).includes(needle),
  );
}

/** Message français d'une erreur de chargement, sans code technique brut. */
export function distributionErrorMessage(err: unknown): string {
  if (err instanceof TypeError) {
    return "Connexion à l'API impossible. Vérifiez votre accès réseau puis réessayez.";
  }
  if (err instanceof ApiError) {
    if (err.status === 403) {
      return 'Cette répartition est réservée à l’administration.';
    }
    const serverMessage = typeof err.payload?.error === 'string' ? err.payload.error : '';
    return serverMessage || `Erreur serveur (${err.status}).`;
  }
  if (err instanceof Error) return err.message;
  return 'Erreur inconnue.';
}

function formatCount(value: number): string {
  return value.toLocaleString('fr-CH');
}

function plural(value: number, singular: string, pluralForm: string): string {
  return value > 1 ? pluralForm : singular;
}

function cityLabel(count: number): string {
  return `${formatCount(count)} ${plural(count, 'prospect', 'prospects')}`;
}

/** Un portefeuille sans appel récent est le vrai signal d'alerte de cet écran. */
const DORMANT_DAYS = 7;

export function isDormantPortfolio(
  agent: { totalProspects: number; lastCallAt: string | null },
  now = Date.now(),
): boolean {
  if (agent.totalProspects === 0) return false;
  if (!agent.lastCallAt) return true;
  const last = new Date(agent.lastCallAt).getTime();
  return Number.isFinite(last) && now - last > DORMANT_DAYS * 86_400_000;
}

export interface AdminDistributionViewProps {
  snapshot: DistributionSnapshot | null;
  loading: boolean;
  error: string | null;
  search: string;
  onSearchChange: (value: string) => void;
  onRetry: () => void;
  selectedAgentId: number | null;
  onOpenAgent: (id: number) => void;
  onCloseAgent: () => void;
}

function StatCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = 'default',
}: {
  label: string;
  value: number;
  hint: string;
  icon: LucideIcon;
  tone?: 'default' | 'warning';
}) {
  return (
    <Card className="p-card" data-testid={`distribution-stat-${label}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
          <p className="font-display text-2xl font-semibold tabular-nums text-foreground">
            {formatCount(value)}
          </p>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </div>
        <span
          aria-hidden="true"
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-md',
            tone === 'warning'
              ? 'bg-warning/15 text-warning'
              : 'bg-primary/10 text-primary',
          )}
        >
          <Icon className="h-4 w-4" />
        </span>
      </div>
    </Card>
  );
}

function LoadingState() {
  return (
    <div className="space-y-4" aria-busy="true" data-testid="distribution-skeleton">
      <div className="grid gap-3 sm:grid-cols-3">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} variant="card" className="h-28" />
        ))}
      </div>
      <Skeleton variant="text" className="h-control w-full max-w-sm" />
      <div className="space-y-2 rounded-lg bg-card p-3">
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} variant="row" />
        ))}
      </div>
    </div>
  );
}

function CityChips({
  agent,
  className = '',
}: {
  agent: DistributionAgent;
  className?: string;
}) {
  if (agent.topCities.length === 0) {
    return <span className="text-sm text-muted-foreground">Aucune ville renseignée</span>;
  }
  const remaining = agent.cityCount - agent.topCities.length;
  return (
    <div className={cn('flex flex-wrap gap-1', className)}>
      {agent.topCities.map((city) => (
        <span
          key={city.city}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground"
        >
          {city.city}
          <span className="font-medium tabular-nums text-muted-foreground">{formatCount(city.count)}</span>
        </span>
      ))}
      {remaining > 0 && (
        <span className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
          +{formatCount(remaining)}
        </span>
      )}
    </div>
  );
}

export function AdminDistributionView({
  snapshot,
  loading,
  error,
  search,
  onSearchChange,
  onRetry,
  selectedAgentId,
  onOpenAgent,
  onCloseAgent,
}: AdminDistributionViewProps) {
  const agents = useMemo(
    () => (snapshot ? filterDistributionAgents(snapshot.agents, search) : []),
    [snapshot, search],
  );
  const selectedAgent = useMemo(
    () =>
      snapshot?.agents.find((agent) => agent.id === selectedAgentId) ?? null,
    [snapshot, selectedAgentId],
  );

  const initialLoading = loading && snapshot === null;
  const initialError = error !== null && snapshot === null;

  return (
    <div className="space-y-5" data-testid="admin-distribution-page">
      <PageHeader
        icon={MapPin}
        title="Répartition"
        subtitle="Qui détient combien de prospects, et dans quelles villes. Cet écran ne modifie rien : « Attribuer » ouvre l’assistant d’attribution avec l’agent déjà choisi."
        actions={
          <Button variant="outline" size="sm" onClick={onRetry} loading={loading}>
            <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
            Rafraîchir
          </Button>
        }
      />

      {initialLoading ? (
        <LoadingState />
      ) : initialError ? (
        <ErrorState
          title="Impossible de charger la répartition"
          description={error}
          onRetry={onRetry}
        />
      ) : snapshot ? (
        <>
          {error && (
            <ErrorState
              variant="inline"
              title="Rafraîchissement impossible"
              description={error}
              onRetry={onRetry}
            />
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <StatCard
              label="Non assignés"
              value={snapshot.totals.unassigned}
              hint="Prospects actifs dans la file partagée"
              icon={UserX}
              tone="warning"
            />
            <StatCard
              label="Assignés"
              value={snapshot.totals.assigned}
              hint={`${formatCount(snapshot.totals.activeAgentProspects)} chez les agents actifs`}
              icon={Users}
            />
            <StatCard
              label="Agents actifs"
              value={snapshot.totals.activeAgents}
              hint="Comptes agent non désactivés"
              icon={Building2}
            />
          </div>

          {/* Réconciliation : un total qui ne boucle pas avec le tableau
              ressemble à un chiffre faux, même quand il est juste. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground" data-testid="distribution-reconciliation">
            <span>
              {formatCount(snapshot.totals.assigned)} assignés ={' '}
              {formatCount(snapshot.totals.activeAgentProspects)} chez les agents actifs
              {snapshot.totals.inactiveOwnerProspects > 0 && (
                <>
                  {' '}+ {formatCount(snapshot.totals.inactiveOwnerProspects)}{' '}
                  {plural(snapshot.totals.inactiveOwnerProspects, 'prospect détenu', 'prospects détenus')} par{' '}
                  {formatCount(snapshot.totals.inactiveOwnerAccounts)}{' '}
                  {plural(snapshot.totals.inactiveOwnerAccounts, 'compte hors tableau', 'comptes hors tableau')}{' '}
                  (désactivé, admin ou rôle non commercial)
                </>
              )}
              .
            </span>
            <span className="tabular-nums">
              Actualisé à {new Date(snapshot.generatedAt).toLocaleTimeString('fr-CH')}
            </span>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="w-full max-w-sm space-y-1">
              <label htmlFor="distribution-search" className="text-sm font-medium text-foreground">
                Rechercher un agent
              </label>
              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  id="distribution-search"
                  type="search"
                  value={search}
                  onChange={(event) => onSearchChange(event.target.value)}
                  placeholder="Nom ou e-mail"
                  className="pl-9"
                />
              </div>
            </div>
            <p className="text-sm text-muted-foreground" role="status">
              {formatCount(agents.length)} {plural(agents.length, 'agent affiché', 'agents affichés')}
            </p>
          </div>

          {snapshot.agents.length === 0 ? (
            <EmptyState
              icon={Users}
              title="Aucun agent actif"
              description="Aucun compte agent non désactivé n’existe pour le moment. Créez une équipe depuis l’écran Équipe pour voir apparaître la répartition."
            />
          ) : agents.length === 0 ? (
            <EmptyState
              variant="inline"
              icon={Search}
              title="Aucun agent ne correspond"
              description={`Aucun nom ni e-mail ne contient « ${search.trim()} ».`}
            />
          ) : (
            <>
              <div className="hidden md:block" data-testid="distribution-table">
                <Table
                  density="compact"
                  caption="Prospects et villes par agent actif"
                  containerClassName="border border-border/70 shadow-card"
                >
                  <TableHeader>
                    <TableRow>
                      <TableHead>Agent</TableHead>
                      <TableHead className="text-right">Prospects</TableHead>
                      <TableHead className="text-right">Villes</TableHead>
                      <TableHead>Top villes</TableHead>
                      <TableHead>Dernier appel</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {agents.map((agent) => (
                      <TableRow key={agent.id}>
                        <TableCell>
                          <div className="space-y-0.5">
                            <p className="font-medium text-foreground">{agent.name}</p>
                            <p className="text-xs text-muted-foreground">{agent.email}</p>
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-medium tabular-nums">
                          {formatCount(agent.totalProspects)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatCount(agent.cityCount)}
                        </TableCell>
                        <TableCell className="max-w-[420px]">
                          <CityChips agent={agent} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {agent.lastCallAt ? (
                            formatDateTime(agent.lastCallAt)
                          ) : (
                            <span className="text-warning">jamais appelé</span>
                          )}
                          {isDormantPortfolio(agent) && (
                            <span
                              className="ml-1.5 rounded-full border border-warning/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-warning"
                              title={`Aucun appel depuis plus de ${DORMANT_DAYS} jours alors que le portefeuille n’est pas vide.`}
                            >
                              dormant
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => onOpenAgent(agent.id)}
                              aria-label={`Voir les villes de ${agent.name}`}
                            >
                              Voir
                            </Button>
                            <Link
                              to={`/admin/attribution?agent=${agent.id}`}
                              className="inline-flex h-8 items-center rounded-md border border-border px-2 text-xs text-muted-foreground hover:text-foreground"
                              aria-label={`Attribuer des prospects à ${agent.name}`}
                              data-testid={`distribution-assign-${agent.id}`}
                            >
                              Attribuer
                            </Link>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="grid gap-3 md:hidden" data-testid="distribution-mobile-cards">
                {agents.map((agent) => (
                  <Card key={agent.id} className="space-y-3 p-card">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <p className="truncate font-medium text-foreground">{agent.name}</p>
                        <p className="truncate text-xs text-muted-foreground">{agent.email}</p>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onOpenAgent(agent.id)}
                        aria-label={`Voir les villes de ${agent.name}`}
                      >
                        Voir
                      </Button>
                    </div>
                    <dl className="grid grid-cols-2 gap-2 text-sm">
                      <div className="rounded-md bg-muted/40 px-3 py-2">
                        <dt className="text-xs text-muted-foreground">Prospects</dt>
                        <dd className="font-semibold tabular-nums">{formatCount(agent.totalProspects)}</dd>
                      </div>
                      <div className="rounded-md bg-muted/40 px-3 py-2">
                        <dt className="text-xs text-muted-foreground">Villes</dt>
                        <dd className="font-semibold tabular-nums">{formatCount(agent.cityCount)}</dd>
                      </div>
                    </dl>
                    <CityChips agent={agent} />
                  </Card>
                ))}
              </div>
            </>
          )}
        </>
      ) : null}

      <Dialog open={selectedAgent !== null} onClose={onCloseAgent}>
        {selectedAgent && (
          <>
            <DialogHeader>
              <DialogTitle>Villes de {selectedAgent.name}</DialogTitle>
              <p className="text-sm text-muted-foreground">
                {cityLabel(selectedAgent.totalProspects)} ·{' '}
                {formatCount(selectedAgent.cityCount)}{' '}
                {plural(selectedAgent.cityCount, 'ville', 'villes')} · Dernier appel :{' '}
                {selectedAgent.lastCallAt
                  ? formatDateTime(selectedAgent.lastCallAt)
                  : 'aucun appel enregistré'}
              </p>
            </DialogHeader>

            <div className="mt-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium text-foreground">Répartition par ville</h3>
                <Button variant="ghost" size="sm" onClick={onCloseAgent}>
                  Fermer
                </Button>
              </div>

              {selectedAgent.cities.length === 0 ? (
                <EmptyState
                  variant="inline"
                  icon={MapPin}
                  title="Aucune ville renseignée"
                  description="Tous les prospects de cet agent sont actifs mais sans ville : la répartition géographique ne peut pas être établie."
                />
              ) : (
                <ul className="divide-y divide-border rounded-md border border-border/70">
                  {selectedAgent.cities.map((city) => (
                    <li
                      key={city.city}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                    >
                      <span className="min-w-0 truncate text-foreground">{city.city}</span>
                      <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
                        {formatCount(city.count)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </Dialog>
    </div>
  );
}

/** Conteneur : charge la lecture seule, sans jamais écrire côté serveur. */
export function AdminDistributionPage() {
  const [snapshot, setSnapshot] = useState<DistributionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selectedAgentId, setSelectedAgentId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.distribution.get();
      setSnapshot(next);
    } catch (err) {
      setError(distributionErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <AdminDistributionView
      snapshot={snapshot}
      loading={loading}
      error={error}
      search={search}
      onSearchChange={setSearch}
      onRetry={() => void load()}
      selectedAgentId={selectedAgentId}
      onOpenAgent={setSelectedAgentId}
      onCloseAgent={() => setSelectedAgentId(null)}
    />
  );
}
