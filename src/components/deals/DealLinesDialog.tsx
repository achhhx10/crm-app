import React, { useCallback, useEffect, useState } from 'react';
import { Copy, Loader2, Plus, Trash2, Pencil, ListChecks } from 'lucide-react';
import { api, type DealLineItem, type Offer } from '../../lib/api';
import { Button } from '../ui/button';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { Textarea } from '../ui/textarea';
import { useToast } from '../ui/toast';

/**
 * LIGNES D'UN DEVIS (P06).
 *
 * Une ligne vient d'une offre active ou est libre. Le montant de l'affaire est
 * recalculé côté serveur à chaque ajout/modification/suppression : l'UI ne
 * décide jamais du total. Les offres inactives restent visibles dans les lignes
 * historiques mais ne sont plus proposées.
 */
export function DealLinesDialog({
  open,
  dealId,
  dealLabel,
  onClose,
  onChanged,
}: {
  open: boolean;
  dealId: number | null;
  dealLabel: string;
  onClose: () => void;
  onChanged?: () => Promise<unknown> | unknown;
}) {
  const { toast } = useToast();
  const [lines, setLines] = useState<DealLineItem[]>([]);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [amount, setAmount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [offerId, setOfferId] = useState('');
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [unitPrice, setUnitPrice] = useState('');
  const [busy, setBusy] = useState(false);

  const [editTarget, setEditTarget] = useState<DealLineItem | null>(null);
  const [editQuantity, setEditQuantity] = useState('1');
  const [editPrice, setEditPrice] = useState('');
  const [editLabel, setEditLabel] = useState('');

  const load = useCallback(async () => {
    if (!dealId) return;
    setLoading(true);
    setError(null);
    try {
      const [lineResult, offerResult] = await Promise.all([
        api.deals.lines(dealId),
        api.offers.list(false),
      ]);
      setLines(lineResult.lines ?? []);
      setAmount(lineResult.amount ?? null);
      setOffers(offerResult.offers ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des lignes impossible');
    } finally {
      setLoading(false);
    }
  }, [dealId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const resetAdd = () => {
    setOfferId('');
    setLabel('');
    setDescription('');
    setQuantity('1');
    setUnitPrice('');
  };

  const chooseOffer = (value: string) => {
    setOfferId(value);
    const offer = offers.find((item) => String(item.id) === value);
    if (offer) {
      setLabel(offer.name);
      setDescription(offer.description ?? '');
      setUnitPrice(String(offer.unitPrice));
    } else {
      setLabel('');
      setDescription('');
      setUnitPrice('');
    }
  };

  const addLine = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dealId || busy) return;
    const qty = Number(quantity);
    const price = Number(unitPrice);
    if (!Number.isFinite(qty) || qty <= 0) {
      setError('La quantité doit être supérieure à 0.');
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      setError('Le prix unitaire doit être positif ou nul.');
      return;
    }
    if (!offerId && !label.trim()) {
      setError('Le libellé est requis pour une ligne libre.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.deals.addLine(dealId, {
        offerId: offerId ? Number(offerId) : null,
        label: label.trim() || undefined,
        description: description.trim() || null,
        quantity: qty,
        unitPrice: price,
      });
      setLines(result.lines ?? []);
      setAmount(result.amount ?? null);
      setAddOpen(false);
      resetAdd();
      await Promise.resolve(onChanged?.());
      toast('Ligne ajoutée au devis.', 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ajout impossible';
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (line: DealLineItem) => {
    setEditTarget(line);
    setEditLabel(line.label);
    setEditQuantity(String(line.quantity));
    setEditPrice(String(line.unitPrice));
    setError(null);
  };

  const saveEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dealId || !editTarget || busy) return;
    const qty = Number(editQuantity);
    const price = Number(editPrice);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) {
      setError('Quantité > 0 et prix ≥ 0 requis.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.deals.updateLine(dealId, editTarget.id, {
        label: editLabel.trim() || editTarget.label,
        quantity: qty,
        unitPrice: price,
      });
      setLines(result.lines ?? []);
      setAmount(result.amount ?? null);
      setEditTarget(null);
      await Promise.resolve(onChanged?.());
      toast('Ligne mise à jour.', 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Mise à jour impossible';
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const removeLine = async (line: DealLineItem) => {
    if (!dealId) return;
    try {
      const result = await api.deals.deleteLine(dealId, line.id);
      setLines(result.lines ?? []);
      setAmount(result.amount ?? null);
      await Promise.resolve(onChanged?.());
      toast('Ligne supprimée.', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Suppression impossible', 'error');
    }
  };

  const copyQuote = async () => {
    const total = amount == null ? 'montant manuel' : `${amount.toLocaleString('fr-CH')} EUR HT`;
    const text = [
      `Devis — ${dealLabel}`,
      '',
      ...lines.map(
        (line) =>
          `- ${line.label} × ${line.quantity} : ${(line.quantity * line.unitPrice).toLocaleString('fr-CH')} EUR`,
      ),
      '',
      `Total : ${total}`,
      'Prix en EUR HT. Devis généré depuis Prospection.',
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('Devis copié dans le presse-papiers.', 'success');
    } catch {
      toast('Copie impossible. Sélectionnez le texte manuellement.', 'error');
    }
  };

  return (
    <>
      <Dialog open={open} onClose={onClose} className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
            Lignes du devis — {dealLabel}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">
              {lines.length} ligne(s) · total serveur :{' '}
              <strong>{amount == null ? 'montant manuel' : `${amount.toLocaleString('fr-CH')} EUR HT`}</strong>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => void copyQuote()}
                disabled={loading || (lines.length === 0 && amount == null)}
              >
                <Copy className="mr-1 h-3.5 w-3.5" /> Copier le devis
              </Button>
              <Button size="sm" onClick={() => { resetAdd(); setAddOpen(true); setError(null); }} disabled={loading}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Ajouter une ligne
              </Button>
            </div>
          </div>

          {error && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}

          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
            </div>
          ) : lines.length === 0 ? (
            <p className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">
              Aucune ligne. Le montant saisi manuellement sur l&apos;affaire reste la référence.
            </p>
          ) : (
            <Table
              caption="Lignes du devis, avec quantité, prix unitaire, total et actions."
              density="compact"
              containerClassName="rounded-lg border"
              className="min-w-[640px] text-sm"
            >
              <TableHeader className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                <TableRow>
                  <TableHead className="px-3 py-2 font-medium">Ligne</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">Qté</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">Prix unitaire</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">Total</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="divide-y">
                {lines.map((line) => (
                  <TableRow key={line.id}>
                    <TableCell className="px-3 py-2">
                      <p className="font-medium">{line.label}</p>
                      {line.description && (
                        <p className="max-w-md truncate text-xs text-muted-foreground">{line.description}</p>
                      )}
                      {line.offerId != null && (
                        <p className="text-[11px] text-muted-foreground">Offre catalogue #{line.offerId}</p>
                      )}
                    </TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums">{line.quantity}</TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums">{line.unitPrice.toLocaleString('fr-CH')} EUR</TableCell>
                    <TableCell className="px-3 py-2 text-right tabular-nums font-medium">
                      {(line.quantity * line.unitPrice).toLocaleString('fr-CH')} EUR
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <div className="flex justify-end gap-1">
                        <Button variant="ghost" size="sm" onClick={() => openEdit(line)} title="Modifier">
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => void removeLine(line)} title="Supprimer">
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fermer</Button>
        </DialogFooter>
      </Dialog>

      <Dialog open={addOpen} onClose={() => setAddOpen(false)}>
        <DialogHeader>
          <DialogTitle>Ajouter une ligne</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void addLine(event)} className="space-y-4">
          <div>
            <label htmlFor="line-offer" className="text-sm font-medium">Offre catalogue</label>
            <Select
              id="line-offer"
              className="mt-1 w-full"
              value={offerId}
              onChange={(event) => chooseOffer(event.target.value)}
              disabled={busy}
            >
              <option value="">Ligne libre</option>
              {offers.map((offer) => (
                <option key={offer.id} value={offer.id}>
                  {offer.name} — {offer.unitPrice.toLocaleString('fr-CH')} EUR
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="line-label" className="text-sm font-medium">Libellé *</label>
            <Input
              id="line-label"
              className="mt-1"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              maxLength={200}
              disabled={busy}
              required
            />
          </div>
          <div>
            <label htmlFor="line-description" className="text-sm font-medium">Description</label>
            <Textarea
              id="line-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={2000}
              rows={2}
              disabled={busy}
              className="mt-1"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="line-quantity" className="text-sm font-medium">Quantité *</label>
              <Input
                id="line-quantity"
                type="number"
                min="0.01"
                step="0.01"
                className="mt-1"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                disabled={busy}
                required
              />
            </div>
            <div>
              <label htmlFor="line-price" className="text-sm font-medium">Prix unitaire EUR HT *</label>
              <Input
                id="line-price"
                type="number"
                min="0"
                step="0.01"
                className="mt-1"
                value={unitPrice}
                onChange={(event) => setUnitPrice(event.target.value)}
                disabled={busy}
                required
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAddOpen(false)} disabled={busy}>Annuler</Button>
            <Button type="submit" loading={busy}>{busy ? 'Ajout…' : 'Ajouter'}</Button>
          </DialogFooter>
        </form>
      </Dialog>

      <Dialog open={editTarget !== null} onClose={() => setEditTarget(null)}>
        <DialogHeader>
          <DialogTitle>Modifier la ligne</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void saveEdit(event)} className="space-y-4">
          <div>
            <label htmlFor="line-edit-label" className="text-sm font-medium">Libellé</label>
            <Input
              id="line-edit-label"
              className="mt-1"
              value={editLabel}
              onChange={(event) => setEditLabel(event.target.value)}
              disabled={busy}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="line-edit-quantity" className="text-sm font-medium">Quantité</label>
              <Input
                id="line-edit-quantity"
                type="number"
                min="0.01"
                step="0.01"
                className="mt-1"
                value={editQuantity}
                onChange={(event) => setEditQuantity(event.target.value)}
                disabled={busy}
              />
            </div>
            <div>
              <label htmlFor="line-edit-price" className="text-sm font-medium">Prix unitaire EUR HT</label>
              <Input
                id="line-edit-price"
                type="number"
                min="0"
                step="0.01"
                className="mt-1"
                value={editPrice}
                onChange={(event) => setEditPrice(event.target.value)}
                disabled={busy}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditTarget(null)} disabled={busy}>Annuler</Button>
            <Button type="submit" loading={busy}>{busy ? 'Enregistrement…' : 'Enregistrer'}</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </>
  );
}
