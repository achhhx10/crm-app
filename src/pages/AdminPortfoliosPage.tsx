import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Boxes, Plus, RefreshCw, Users } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { Select } from '../components/ui/select';
import {
  api,
  userFacingErrorMessage,
  type PortfolioSummaryView,
} from '../lib/api';

type AgentRow = PortfolioSummaryView & { name: string; email: string; role: string };

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('fr-CH', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function daysLeft(dueAt: string | null): number | null {
  if (!dueAt) return null;
  return Math.ceil((new Date(dueAt).getTime() - Date.now()) / 86_400_000);
}

/**
 * PORTEFEUILLES — vue admin des charges et des lots.
 *
 * Volontairement séparée de l'attribution (sélection ligne à ligne) : ici on
 * pilote le STOCK (qui a combien, quel lot arrive à échéance, qui est en
 * congé) et on crée un lot par filtres. L'attribution manuelle reste sur
 * /contacts, où les fiches sont visibles.
 */
export function AdminPortfoliosPage() {
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [stats, setStats] = useState<{
    threshold: number | null;
    minCalls: number;
    median: number;
    quartile: number;
    agents: Array<{ userId: number; name: string; calls: number; answered: number; rdv: number; rate: number }>;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [target, setTarget] = useState('');
  const [dueInDays, setDueInDays] = useState('30');
  const [city, setCity] = useState('');
  const [activity, setActivity] = useState('');
  const [hasSite, setHasSite] = useState('');
  const [limit, setLimit] = useState('500');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [payload, quality] = await Promise.all([
        api.portfolio.overview(),
        api.portfolio.stats().catch(() => null),
      ]);
      setAgents(payload.agents);
      setStats(quality);
      setError('');
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Impossible de charger les portefeuilles.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const createBatch = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!target) {
      setError('Choisissez un agent.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api.portfolio.createBatch({
        targetUserId: Number(target),
        dueInDays: Number(dueInDays) || 30,
        limit: Number(limit) || 500,
        filters: {
          ...(city.trim() ? { city: city.trim() } : {}),
          ...(activity.trim() ? { activity: activity.trim() } : {}),
          ...(hasSite ? { hasSite } : {}),
          onlyUnassigned: true,
        },
      });
      setNotice(`Lot créé : ${result.matched} prospects, échéance ${formatDate(result.dueAt)}.`);
      setCity('');
      setActivity('');
      setHasSite('');
      await load();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Le lot n’a pas pu être créé.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 pb-24 md:pb-0">
      <PageHeader
        title="Portefeuilles"
        icon={Boxes}
        subtitle="Qui a combien de fiches, quel lot arrive à échéance, et où en est la couverture."
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`mr-1 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Actualiser
          </Button>
        }
      />

      {error && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success">
          {notice}
        </p>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Plus className="h-4 w-4 text-primary" aria-hidden="true" />
            Créer un lot
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={createBatch} className="grid gap-3 md:grid-cols-3">
            <label className="text-sm">
              <span className="font-medium">Commercial</span>
              <Select value={target} onChange={(e) => setTarget(e.target.value)} className="mt-1" required>
                <option value="">Choisir…</option>
                {agents.map((agent) => (
                  <option key={agent.userId} value={agent.userId}>
                    {agent.name} — {agent.activeContacts} fiche(s)
                  </option>
                ))}
              </Select>
            </label>
            <label className="text-sm">
              <span className="font-medium">Échéance (jours)</span>
              <Input
                type="number"
                min={1}
                max={180}
                value={dueInDays}
                onChange={(e) => setDueInDays(e.target.value)}
                className="mt-1"
              />
            </label>
            <label className="text-sm">
              <span className="font-medium">Taille maximale</span>
              <Input
                type="number"
                min={1}
                max={5000}
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
                className="mt-1"
              />
            </label>
            <label className="text-sm">
              <span className="font-medium">Ville <span className="font-normal text-muted-foreground">(facultatif)</span></span>
              <Input value={city} onChange={(e) => setCity(e.target.value)} placeholder="Neuchâtel" className="mt-1" />
            </label>
            <label className="text-sm">
              <span className="font-medium">Activité <span className="font-normal text-muted-foreground">(facultatif)</span></span>
              <Input value={activity} onChange={(e) => setActivity(e.target.value)} placeholder="Boulangerie" className="mt-1" />
            </label>
            <label className="text-sm">
              <span className="font-medium">Site web</span>
              <Select value={hasSite} onChange={(e) => setHasSite(e.target.value)} className="mt-1">
                <option value="">Peu importe</option>
                <option value="pas_de_site">Sans site</option>
                <option value="site_fonctionnel">Avec site</option>
              </Select>
            </label>
            <div className="md:col-span-3">
              <Button type="submit" loading={busy} disabled={!target}>
                Créer le lot
              </Button>
              <p className="mt-2 text-xs text-muted-foreground">
                Seuls les prospects non attribués, joignables et hors opt-out entrent dans le lot.
                Les fiches déjà travaillées ne sont jamais reprises.
              </p>
            </div>
          </form>
        </CardContent>
      </Card>

      <div>
        <h2 className="mb-3 flex items-center gap-2 text-base font-semibold">
          <Users className="h-4 w-4 text-primary" aria-hidden="true" />
          Charges par commercial
        </h2>
        {loading ? (
          <p className="text-sm text-muted-foreground">Chargement…</p>
        ) : agents.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun agent actif.</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {agents.map((agent) => {
              const open = agent.batches.filter((batch) => !batch.closedAt && batch.dueAt);
              const batch = open[0] ?? null;
              const left = daysLeft(batch?.dueAt ?? null);
              return (
                <Card key={agent.userId}>
                  <CardContent className="space-y-2 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-semibold">{agent.name}</p>
                        <p className="text-xs text-muted-foreground">{agent.email}</p>
                      </div>
                      {agent.onLeave ? (
                        <Badge variant="info">En congé</Badge>
                      ) : agent.risk === 'critical' ? (
                        <Badge variant="destructive">Rythme faible</Badge>
                      ) : agent.risk === 'warning' ? (
                        <Badge variant="warning">À surveiller</Badge>
                      ) : (
                        <Badge variant="success">OK</Badge>
                      )}
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-2xl font-semibold tabular-nums">{agent.activeContacts}</span>
                      <span className="text-xs text-muted-foreground">fiches actives</span>
                    </div>
                    {batch ? (
                      <div className="space-y-1">
                        <div className="flex justify-between text-xs text-muted-foreground">
                          <span>Lot · {batch.worked}/{batch.total}</span>
                          <span className={left !== null && left <= 3 ? 'text-warning' : ''}>
                            {left === null ? 'sans échéance' : left <= 0 ? 'échue' : `J-${left}`}
                          </span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className={batch.coverage >= 0.8 ? 'h-full bg-success' : 'h-full bg-primary'}
                            style={{ width: `${Math.round(batch.coverage * 100)}%` }}
                          />
                        </div>
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">Aucun lot actif.</p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {agent.weeklyCalls} appels / 7 j · minimum {agent.weeklyMinCalls}
                    </p>
                    <Link to="/contacts" className="inline-block text-xs underline">
                      Voir ses prospects
                    </Link>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Qualité — observation (R6)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p className="text-muted-foreground">
            Le seuil de coaching n’est pas fixé : aucun agent n’est signalé automatiquement.
            La distribution est mesurée sur 30 jours, agents avec au moins 20 appels.
          </p>
          {stats ? (
            <div className="flex flex-wrap gap-6">
              <div>
                <p className="text-xs text-muted-foreground">Agents mesurés</p>
                <p className="text-xl font-semibold tabular-nums">{stats.agents.length}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Taux de RDV médian</p>
                <p className="text-xl font-semibold tabular-nums">{(stats.median * 100).toFixed(1)} %</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Premier quartile</p>
                <p className="text-xl font-semibold tabular-nums">{(stats.quartile * 100).toFixed(1)} %</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Seuil</p>
                <p className="text-xl font-semibold">Non fixé</p>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Distribution indisponible.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
