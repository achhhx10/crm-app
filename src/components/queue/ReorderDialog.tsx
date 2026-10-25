import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDownUp, ChevronDown, ChevronUp, GripVertical, Loader2, Save } from 'lucide-react';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Button } from '../ui/button';
import { useToast } from '../ui/toast';
import { api, type QueueCampaignItem, type TeamUser } from '../../lib/api';
import { formatScore } from './queue-ui';

const PAGE_SIZE = 500;
const MAX_ITEMS = 5_000;

async function loadPendingItems(campaignId: number): Promise<{ rows: QueueCampaignItem[]; total: number }> {
  const rows: QueueCampaignItem[] = [];
  let offset = 0;
  let total = 0;
  while (offset < MAX_ITEMS) {
    const res = await api.queue.items(campaignId, {
      status: 'pending',
      order: 'position',
      limit: PAGE_SIZE,
      offset,
    });
    total = res.total;
    const batch = res.items ?? [];
    rows.push(...batch);
    offset += batch.length;
    if (batch.length === 0 || offset >= total) break;
  }
  return { rows, total };
}

function agentLabel(agents: TeamUser[], userId: number | null): string {
  if (userId === null) return 'Non assigné';
  return agents.find((agent) => agent.id === userId)?.name ?? `Agent #${userId}`;
}

interface ReorderDialogProps {
  open: boolean;
  campaignId: number;
  campaignName: string;
  agents: TeamUser[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

/**
 * Réordonnancement manuel de la file.
 *
 * On ne charge QUE les fiches `pending` : `position` ne pilote que l'ordre de
 * tirage des fiches en attente. Envoyer aussi les fiches terminées ferait
 * entrer des identifiants inutiles dans la limite de 5 000 du serveur et
 * déplacerait des lignes sans effet observable.
 */
export function ReorderDialog({ open, campaignId, campaignName, agents, onClose, onSaved }: ReorderDialogProps) {
  const { toast } = useToast();
  const [rows, setRows] = useState<QueueCampaignItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setRows([]);
    setTotal(0);
    setError(null);
    setLoading(true);
    loadPendingItems(campaignId)
      .then((result) => {
        if (cancelled) return;
        setRows(result.rows);
        setTotal(result.total);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Chargement impossible.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, campaignId]);

  const truncated = rows.length < total;

  const move = (index: number, direction: -1 | 1) => {
    setRows((previous) => {
      const target = index + direction;
      if (target < 0 || target >= previous.length) return previous;
      const next = [...previous];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const sortByScore = () => {
    setRows((previous) => [...previous].sort((a, b) => {
      if (b.item.priorityScore !== a.item.priorityScore) return b.item.priorityScore - a.item.priorityScore;
      return a.item.id - b.item.id;
    }));
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const result = await api.queue.reorder(campaignId, rows.map((row) => row.item.id));
      toast(`${result.reordered} fiche(s) réordonnée(s).`, 'success');
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Réordonnancement impossible.');
    } finally {
      setSaving(false);
    }
  };

  const assignedCount = useMemo(
    () => rows.filter((row) => row.item.assignedTo !== null).length,
    [rows],
  );

  return (
    <Dialog open={open} onClose={onClose} className="max-w-3xl">
      <DialogHeader>
        <DialogTitle>Réordonner la file — {campaignName}</DialogTitle>
      </DialogHeader>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{total} fiche(s) en attente</span>
        {assignedCount > 0 && <span>· {assignedCount} déjà réservée(s) à un agent</span>}
        {truncated && (
          <span className="text-warning">
            · seules les {rows.length} premières fiches sont affichées (limite de réordonnancement)
          </span>
        )}
      </div>

      <div className="mt-3">
        <Button type="button" size="sm" variant="outline" onClick={sortByScore} disabled={loading || saving}>
          <ArrowDownUp className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Trier par score décroissant
        </Button>
      </div>

      <div className="mt-3 max-h-[52vh] overflow-y-auto rounded-md border">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Chargement de la file…
          </div>
        ) : rows.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            Aucune fiche en attente à réordonner.
          </p>
        ) : (
          <ul className="divide-y">
            {rows.map((row, index) => (
              <li key={row.item.id} className="flex items-center gap-2 px-3 py-2">
                <span className="w-8 shrink-0 text-right text-xs font-medium tabular-nums text-muted-foreground">
                  {index + 1}
                </span>
                <GripVertical className="h-4 w-4 shrink-0 text-muted-foreground/50" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{row.contact.businessName}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[row.contact.city, row.contact.activity].filter(Boolean).join(' · ') || '—'}
                    {' · '}score {formatScore(row.item.priorityScore)}
                    {' · '}{agentLabel(agents, row.item.assignedTo)}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    aria-label={`Monter ${row.contact.businessName}`}
                    disabled={index === 0 || saving}
                    onClick={() => move(index, -1)}
                  >
                    <ChevronUp className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    aria-label={`Descendre ${row.contact.businessName}`}
                    disabled={index === rows.length - 1 || saving}
                    onClick={() => move(index, 1)}
                  >
                    <ChevronDown className="h-4 w-4" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
          Annuler
        </Button>
        <Button type="button" onClick={() => void save()} disabled={loading || saving || rows.length === 0}>
          <Save className="mr-1.5 h-4 w-4" aria-hidden="true" />
          {saving ? 'Enregistrement…' : 'Enregistrer l’ordre'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
