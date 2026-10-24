import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, Pencil, Plus, RefreshCw, Tags } from 'lucide-react';
import { api, type Offer } from '../lib/api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { useToast } from '../components/ui/toast';

/**
 * CATALOGUE D'OFFRES (P06).
 *
 * Offres simples : nom, description, prix unitaire EUR HT, actif. Une offre
 * n'est jamais supprimée : la désactiver la retire du sélecteur des devis sans
 * casser les lignes historiques. Les devis peuvent aussi ajouter des lignes
 * libres (gérées depuis la page Deals).
 */
export function AdminCataloguePage() {
  const { toast } = useToast();
  const [offers, setOffers] = useState<Offer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Offer | null>(null);
  const [form, setForm] = useState({ name: '', description: '', unitPrice: '', active: true });
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.offers.list(true);
      setOffers(result.offers ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement du catalogue impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    setEditing(null);
    setForm({ name: '', description: '', unitPrice: '', active: true });
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (offer: Offer) => {
    setEditing(offer);
    setForm({
      name: offer.name,
      description: offer.description ?? '',
      unitPrice: String(offer.unitPrice),
      active: offer.active,
    });
    setFormError(null);
    setFormOpen(true);
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const unitPrice = Number(form.unitPrice);
    if (!form.name.trim()) {
      setFormError('Le nom de l’offre est requis.');
      return;
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      setFormError('Le prix doit être un nombre positif ou nul.');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const payload = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        unitPrice,
        active: form.active,
      };
      if (editing) await api.offers.update(editing.id, payload);
      else await api.offers.create(payload);
      await load();
      setFormOpen(false);
      toast(editing ? 'Offre mise à jour.' : 'Offre créée.', 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Enregistrement impossible';
      setFormError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (offer: Offer) => {
    try {
      await api.offers.update(offer.id, { active: !offer.active });
      await load();
      toast(offer.active ? 'Offre désactivée.' : 'Offre réactivée.', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Mise à jour impossible', 'error');
    }
  };

  return (
    <div className="space-y-4" data-testid="admin-catalogue-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Catalogue</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Offres simples utilisables dans les devis, en complément des lignes libres. Prix en
            <strong> EUR HT</strong> (P02). Une offre désactivée reste dans l&apos;historique.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus className="mr-1 h-3.5 w-3.5" /> Nouvelle offre
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Tags className="h-4 w-4 text-primary" aria-hidden="true" />
            Offres
          </CardTitle>
          <CardDescription>
            {offers.length} offre(s). Le prix est une valeur unitaire ; les lignes de devis gèrent
            la quantité.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          {loading && offers.length === 0 ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
            </div>
          ) : offers.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">Aucune offre. Créez la première.</p>
          ) : (
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">Offre</th>
                  <th className="px-4 py-2.5 font-medium">Prix unitaire</th>
                  <th className="px-4 py-2.5 font-medium">État</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {offers.map((offer) => (
                  <tr key={offer.id} className="hover:bg-muted/40">
                    <td className="px-4 py-3">
                      <p className="font-medium">{offer.name}</p>
                      {offer.description && (
                        <p className="max-w-xl truncate text-xs text-muted-foreground">{offer.description}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 tabular-nums">{offer.unitPrice.toLocaleString('fr-CH')} EUR HT</td>
                    <td className="px-4 py-3">
                      <Badge variant={offer.active ? 'success' : 'secondary'}>
                        {offer.active ? 'Active' : 'Désactivée'}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        <Button variant="outline" size="sm" onClick={() => openEdit(offer)}>
                          <Pencil className="mr-1 h-3.5 w-3.5" /> Modifier
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => void toggleActive(offer)}>
                          {offer.active ? 'Désactiver' : 'Réactiver'}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Dialog open={formOpen} onClose={() => setFormOpen(false)}>
        <DialogHeader>
          <DialogTitle>{editing ? 'Modifier l’offre' : 'Nouvelle offre'}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void save(event)} className="space-y-4">
          {formError && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </p>
          )}
          <div>
            <label htmlFor="offer-name" className="text-sm font-medium">Nom *</label>
            <Input
              id="offer-name"
              value={form.name}
              onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              maxLength={200}
              className="mt-1"
              required
            />
          </div>
          <div>
            <label htmlFor="offer-description" className="text-sm font-medium">Description</label>
            <textarea
              id="offer-description"
              value={form.description}
              onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
              maxLength={2000}
              rows={3}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <div>
            <label htmlFor="offer-price" className="text-sm font-medium">Prix unitaire EUR HT *</label>
            <Input
              id="offer-price"
              type="number"
              min={0}
              step="0.01"
              value={form.unitPrice}
              onChange={(event) => setForm((prev) => ({ ...prev, unitPrice: event.target.value }))}
              className="mt-1"
              required
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.active}
              onChange={(event) => setForm((prev) => ({ ...prev, active: event.target.checked }))}
              className="h-4 w-4 rounded border-input"
            />
            Offre active (visible dans le sélecteur des devis)
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setFormOpen(false)} disabled={busy}>
              Annuler
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Enregistrement…' : 'Enregistrer'}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
