import React, { useEffect, useMemo, useState } from 'react';
import { Gauge, Loader2, Save, Trash2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Badge } from '../ui/badge';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { useToast } from '../ui/toast';
import { api, type QueueQuota, type TeamUser } from '../../lib/api';

interface Draft {
  dailyCalls: string;
  dailyRdv: string;
  maxConcurrent: string;
}

const EMPTY_DRAFT: Draft = { dailyCalls: '', dailyRdv: '', maxConcurrent: '' };

function draftFromQuota(quota: QueueQuota | undefined): Draft {
  if (!quota) return EMPTY_DRAFT;
  return {
    dailyCalls: quota.dailyCalls === null ? '' : String(quota.dailyCalls),
    dailyRdv: quota.dailyRdv === null ? '' : String(quota.dailyRdv),
    maxConcurrent: quota.maxConcurrent === null ? '' : String(quota.maxConcurrent),
  };
}

function parseQuotaValue(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.trunc(parsed);
}

interface QuotaPanelProps {
  campaignId: number;
  agents: TeamUser[];
  quotas: QueueQuota[];
  onChanged: () => void | Promise<void>;
}

/**
 * Quotas par agent, pour CETTE campagne.
 *
 * Le serveur résout chaque champ séparément : une ligne de campagne qui ne
 * fixe que `max_concurrent` laisse `daily_calls` hériter du quota global. Les
 * champs vides sont donc enregistrés `null` (= « hérite / pas de plafond »),
 * pas zéro. « Supprimer » retire la ligne de campagne et rend toutes les
 * valeurs au global.
 */
export function QuotaPanel({ campaignId, agents, quotas, onChanged }: QuotaPanelProps) {
  const { toast } = useToast();
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [savingId, setSavingId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ userId: number; name: string; quotaId: number } | null>(null);

  const campaignQuotas = useMemo(
    () => new Map(quotas.filter((quota) => quota.campaignId === campaignId).map((quota) => [quota.userId, quota])),
    [quotas, campaignId],
  );
  const globalQuotas = useMemo(
    () => new Map(quotas.filter((quota) => quota.campaignId === null).map((quota) => [quota.userId, quota])),
    [quotas],
  );

  useEffect(() => {
    const next: Record<number, Draft> = {};
    for (const agent of agents) next[agent.id] = draftFromQuota(campaignQuotas.get(agent.id));
    setDrafts(next);
  }, [agents, campaignQuotas]);

  const patch = (userId: number, field: keyof Draft, value: string) => {
    setDrafts((previous) => ({
      ...previous,
      [userId]: { ...(previous[userId] ?? EMPTY_DRAFT), [field]: value },
    }));
  };

  const save = async (agent: TeamUser) => {
    const draft = drafts[agent.id] ?? EMPTY_DRAFT;
    const existing = campaignQuotas.get(agent.id);
    const payload = {
      campaignId,
      dailyCalls: parseQuotaValue(draft.dailyCalls),
      dailyRdv: parseQuotaValue(draft.dailyRdv),
      maxConcurrent: parseQuotaValue(draft.maxConcurrent),
    };

    if (!existing && payload.dailyCalls === null && payload.dailyRdv === null && payload.maxConcurrent === null) {
      toast('Aucun quota à enregistrer : les champs sont vides.', 'info');
      return;
    }

    setSavingId(agent.id);
    try {
      await api.queue.upsertQuota(agent.id, payload);
      toast(`Quotas de ${agent.name} enregistrés pour la campagne.`, 'success');
      await onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Enregistrement impossible', 'error');
    } finally {
      setSavingId(null);
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    try {
      await api.queue.deleteQuota(deleteTarget.quotaId);
      toast(`Quota de campagne de ${deleteTarget.name} supprimé (retour au global).`, 'success');
      setDeleteTarget(null);
      await onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Suppression impossible', 'error');
    }
  };

  if (agents.length === 0) {
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          Aucun agent actif. Créez ou réactivez un compte agent pour définir des quotas.
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Gauge className="h-4 w-4 text-primary" aria-hidden="true" />
          Quotas par agent
        </CardTitle>
        <CardDescription>
          Plafonds appliqués à cette campagne. Un champ vide hérite du quota global ; laissez tout vide pour
          ne poser aucun plafond de campagne.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        {agents.map((agent) => {
          const draft = drafts[agent.id] ?? EMPTY_DRAFT;
          const existing = campaignQuotas.get(agent.id);
          const global = globalQuotas.get(agent.id);
          return (
            <div key={agent.id} className="rounded-lg border px-3 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-medium">{agent.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {existing ? (
                      <>Quota de campagne</>
                    ) : global ? (
                      <>Hérite du global : {global.dailyCalls ?? '∞'} appels · {global.dailyRdv ?? '∞'} RDV · {global.maxConcurrent ?? '∞'} simultanés</>
                    ) : (
                      <>Aucun quota global</>
                    )}
                  </p>
                </div>
                {existing ? <Badge variant="info">Campagne</Badge> : <Badge variant="outline">Global</Badge>}
              </div>

              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <label className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">Appels / jour</span>
                  <Input
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={draft.dailyCalls}
                    placeholder={global?.dailyCalls === null || global?.dailyCalls === undefined ? '∞' : String(global.dailyCalls)}
                    onChange={(e) => patch(agent.id, 'dailyCalls', e.target.value)}
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">RDV / jour</span>
                  <Input
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={draft.dailyRdv}
                    placeholder={global?.dailyRdv === null || global?.dailyRdv === undefined ? '∞' : String(global.dailyRdv)}
                    onChange={(e) => patch(agent.id, 'dailyRdv', e.target.value)}
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">Fiches simultanées</span>
                  <Input
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={draft.maxConcurrent}
                    placeholder={global?.maxConcurrent === null || global?.maxConcurrent === undefined ? '∞' : String(global.maxConcurrent)}
                    onChange={(e) => patch(agent.id, 'maxConcurrent', e.target.value)}
                  />
                </label>
              </div>

              <div className="mt-3 flex justify-end gap-2">
                {existing && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setDeleteTarget({ userId: agent.id, name: agent.name, quotaId: existing.id })}
                  >
                    <Trash2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Supprimer le quota de campagne
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void save(agent)}
                  disabled={savingId === agent.id}
                >
                  {savingId === agent.id ? (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Save className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  )}
                  {savingId === agent.id ? 'Enregistrement…' : 'Enregistrer'}
                </Button>
              </div>
            </div>
          );
        })}
      </CardContent>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Supprimer le quota de campagne ?"
        description={
          deleteTarget
            ? `${deleteTarget.name} repassera sur son quota global (ou sans plafond s’il n’en a pas).`
            : undefined
        }
        confirmLabel="Supprimer"
        destructive
        onConfirm={remove}
        onClose={() => setDeleteTarget(null)}
      />
    </Card>
  );
}
