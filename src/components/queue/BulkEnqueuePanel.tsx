import React, { useMemo, useState } from 'react';
import { Eye, Plus, RotateCcw, Users } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { useToast } from '../ui/toast';
import { api, type QueueContactFilters, type QueueContactPreview } from '../../lib/api';
import { formatSource } from '../../lib/utils';

const ENQUEUE_LIMIT = 5_000;

interface BulkEnqueuePanelProps {
  campaignId: number;
  campaignName: string;
  cities: string[];
  activities: string[];
  sources: string[];
  /** Appelé après un ajout réussi (rafraîchit stats et items). */
  onEnqueued: () => void;
}

interface FilterForm {
  city: string;
  activity: string;
  minRating: string;
  source: string;
  search: string;
  onlyUnassigned: boolean;
}

const EMPTY_FORM: FilterForm = {
  city: '',
  activity: '',
  minRating: '',
  source: '',
  search: '',
  onlyUnassigned: false,
};

function toFilters(form: FilterForm): QueueContactFilters {
  const filters: QueueContactFilters = {};
  if (form.city.trim()) filters.city = form.city.trim();
  if (form.activity.trim()) filters.activity = form.activity.trim();
  if (form.source.trim()) filters.source = form.source.trim();
  if (form.search.trim()) filters.search = form.search.trim();
  if (form.minRating.trim()) {
    const rating = Number(form.minRating);
    if (Number.isFinite(rating)) filters.minRating = rating;
  }
  if (form.onlyUnassigned) filters.onlyUnassigned = true;
  return filters;
}

function hasFilter(filters: QueueContactFilters): boolean {
  return Object.keys(filters).length > 0;
}

/**
 * Ajout en masse par filtres, avec aperçu AVANT écriture.
 *
 * L'aperçu ne réutilise pas l'ajout : le serveur n'expose pas de route de
 * prévisualisation pour la file. On interroge donc la liste des prospects avec
 * les mêmes filtres ; la source est appliquée côté client car `GET /contacts`
 * ne la filtre pas encore (voir `api.queue.previewContacts`). Le bouton
 * d'ajout reste désactivé tant qu'aucun aperçu n'a été calculé : impossible de
 * lancer un import « au hasard » après avoir changé un filtre.
 */
export function BulkEnqueuePanel({
  campaignId,
  campaignName,
  cities,
  activities,
  sources,
  onEnqueued,
}: BulkEnqueuePanelProps) {
  const { toast } = useToast();
  const [form, setForm] = useState<FilterForm>(EMPTY_FORM);
  const [preview, setPreview] = useState<QueueContactPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);

  const filters = useMemo(() => toFilters(form), [form]);
  const canPreview = hasFilter(filters) && !previewing;
  const sourceOptions = useMemo(() => {
    const set = new Set(sources.filter(Boolean));
    if (form.source.trim()) set.add(form.source.trim());
    return [...set].sort((a, b) => formatSource(a).localeCompare(formatSource(b), 'fr'));
  }, [sources, form.source]);

  const patch = (changes: Partial<FilterForm>) => {
    setForm((previous) => ({ ...previous, ...changes }));
    setPreview(null);
  };

  const reset = () => {
    setForm(EMPTY_FORM);
    setPreview(null);
  };

  const runPreview = async () => {
    if (!hasFilter(filters)) return;
    setPreviewing(true);
    try {
      const result = await api.queue.previewContacts(filters);
      setPreview(result);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Aperçu impossible', 'error');
    } finally {
      setPreviewing(false);
    }
  };

  const apply = async () => {
    setApplying(true);
    try {
      const result = await api.queue.enqueue(campaignId, { filters, limit: ENQUEUE_LIMIT });
      toast(
        `${result.added} prospect(s) ajouté(s)${result.skipped > 0 ? `, ${result.skipped} doublon(s) ignoré(s)` : ''}. Total : ${result.total}.`,
        'success',
      );
      setPreview(null);
      setForm(EMPTY_FORM);
      onEnqueued();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Ajout impossible', 'error');
    } finally {
      setApplying(false);
    }
  };

  const toAdd = preview ? Math.min(preview.total, ENQUEUE_LIMIT) : 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Users className="h-4 w-4 text-primary" aria-hidden="true" />
          Ajout en masse
        </CardTitle>
        <CardDescription>
          Filtrez la base, vérifiez le nombre exact, puis confirmez. Les opt-out, fiches archivées, fusionnées
          et les prospects déjà présents dans la campagne sont exclus automatiquement.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Ville</span>
            <Input
              list="queue-cities"
              value={form.city}
              onChange={(e) => patch({ city: e.target.value })}
              placeholder="Toutes"
            />
            <datalist id="queue-cities">
              {cities.map((city) => <option key={city} value={city} />)}
            </datalist>
          </label>

          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Activité</span>
            <Select value={form.activity} onChange={(e) => patch({ activity: e.target.value })}>
              <option value="">Toutes</option>
              {activities.map((activity) => <option key={activity} value={activity}>{activity}</option>)}
            </Select>
          </label>

          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Note Google minimale</span>
            <Select value={form.minRating} onChange={(e) => patch({ minRating: e.target.value })}>
              <option value="">Toutes</option>
              <option value="3">3,0 +</option>
              <option value="3.5">3,5 +</option>
              <option value="4">4,0 +</option>
              <option value="4.5">4,5 +</option>
              <option value="4.8">4,8 +</option>
            </Select>
          </label>

          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Source</span>
            <Input
              list="queue-sources"
              value={form.source}
              onChange={(e) => patch({ source: e.target.value })}
              placeholder="Toutes"
            />
            <datalist id="queue-sources">
              {sourceOptions.map((source) => <option key={source} value={source}>{formatSource(source)}</option>)}
            </datalist>
          </label>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-56 flex-1 space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Recherche libre</span>
            <Input
              value={form.search}
              onChange={(e) => patch({ search: e.target.value })}
              placeholder="Nom, contact, ville…"
            />
          </label>

          <label className="flex min-h-[40px] items-center gap-2 rounded-md border px-3 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[hsl(var(--primary))]"
              checked={form.onlyUnassigned}
              onChange={(e) => patch({ onlyUnassigned: e.target.checked })}
            />
            Prospects non assignés uniquement
          </label>

          <div className="ml-auto flex gap-2">
            <Button type="button" variant="ghost" onClick={reset} disabled={previewing || applying}>
              <RotateCcw className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Réinitialiser
            </Button>
            <Button type="button" variant="outline" onClick={runPreview} disabled={!canPreview}>
              <Eye className="mr-1.5 h-4 w-4" aria-hidden="true" />
              {previewing ? 'Calcul…' : 'Aperçu'}
            </Button>
          </div>
        </div>

        {preview && (
          <div className="rounded-lg border bg-muted/30 px-4 py-3" aria-live="polite">
            <p className="text-sm">
              <span className="text-2xl font-semibold tabular-nums">{preview.total}</span>
              {' '}prospect(s) éligible(s) pour ces filtres.
            </p>
            {!preview.complete && (
              <p className="mt-1 text-xs text-warning">
                Aperçu limité aux {preview.scanned.toLocaleString('fr-CH')} premières fiches
                (base : {preview.eligibleTotal.toLocaleString('fr-CH')}). Le total réel est au moins celui affiché ;
                l’ajout reste plafonné à {ENQUEUE_LIMIT.toLocaleString('fr-CH')} prospects.
              </p>
            )}
            {preview.total > ENQUEUE_LIMIT && (
              <p className="mt-1 text-xs text-muted-foreground">
                Seuls {ENQUEUE_LIMIT.toLocaleString('fr-CH')} prospects seront ajoutés à cette passe ;
                relancez l’ajout pour le reste.
              </p>
            )}
            {preview.total === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                Aucun prospect ne correspond. Élargissez un filtre avant de confirmer.
              </p>
            )}
            <div className="mt-3">
              <Button
                type="button"
                disabled={toAdd === 0 || applying}
                onClick={() => setConfirmOpen(true)}
              >
                <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Ajouter {toAdd > 0 ? toAdd.toLocaleString('fr-CH') : ''} prospect(s)
              </Button>
            </div>
          </div>
        )}
      </CardContent>

      <ConfirmDialog
        open={confirmOpen}
        title="Confirmer l’ajout en masse"
        description={
          `Ajouter ${toAdd.toLocaleString('fr-CH')} prospect(s) à la campagne « ${campaignName} » ?\n\n` +
          'Les doublons déjà présents et les prospects en opt-out seront ignorés. Cette action alimente la file des agents.'
        }
        confirmLabel={`Ajouter ${toAdd.toLocaleString('fr-CH')} prospect(s)`}
        onConfirm={apply}
        onClose={() => setConfirmOpen(false)}
      />
    </Card>
  );
}
