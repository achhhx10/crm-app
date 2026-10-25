import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, Loader2, Pencil, Plus, RefreshCw, Tags } from 'lucide-react';
import { api, type Offer } from '../lib/api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { EmptyState } from '../components/ui/empty-state';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Textarea } from '../components/ui/textarea';
import { useToast } from '../components/ui/toast';
import { formatDateTime } from '../lib/utils';

/**
 * CATALOGUE D'OFFRES (P06).
 *
 * Offres simples : nom, description, prix unitaire HT, devise, actif. Une offre
 * n'est jamais supprimée : la désactiver la retire du sélecteur des devis sans
 * casser les lignes historiques. Les devis peuvent aussi ajouter des lignes
 * libres (gérées depuis la page Deals).
 */

/** Devise de référence du catalogue. Toute autre valeur est signalée à l'écran. */
export const CATALOGUE_CURRENCY = 'EUR';

/**
 * Les prix sont unitaires et HT : on impose TOUJOURS deux décimales, même sur
 * un montant rond (`500,00 EUR HT`), pour que deux offres ne se lisent pas
 * comme `500 EUR` et `500,5 EUR`.
 */
export const OFFER_PRICE_FORMAT = new Intl.NumberFormat('fr-CH', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function normalizeOfferCurrency(currency: string | null | undefined): string {
  const value = currency?.trim();
  return value ? value.toUpperCase() : CATALOGUE_CURRENCY;
}

export function isUnexpectedCurrency(currency: string | null | undefined): boolean {
  return normalizeOfferCurrency(currency) !== CATALOGUE_CURRENCY;
}

/** `500` -> `500,00 EUR HT` ; `1234.5` -> `1'234,50 EUR HT`. */
export function formatOfferPrice(
  amount: number | null | undefined,
  currency: string | null | undefined = CATALOGUE_CURRENCY,
): string {
  const safeAmount = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  return `${OFFER_PRICE_FORMAT.format(safeAmount)} ${normalizeOfferCurrency(currency)} HT`;
}

/**
 * Prix affiché + alerte de devise. Rend aussi le montant dans la modale
 * (aperçu sous le champ de saisie) et dans le tableau.
 */
export function OfferPrice({
  amount,
  currency,
  className = '',
}: {
  amount: number | null | undefined;
  currency: string | null | undefined;
  className?: string;
}) {
  const unexpected = isUnexpectedCurrency(currency);
  return (
    <span className={`inline-flex flex-wrap items-center gap-2 ${className}`.trim()}>
      <span data-testid="offer-price" className="tabular-nums">
        {formatOfferPrice(amount, currency)}
      </span>
      {unexpected && (
        <span
          data-testid="offer-currency-warning"
          title={`Devise inattendue : ${normalizeOfferCurrency(currency)} (référence ${CATALOGUE_CURRENCY})`}
          className="inline-flex items-center gap-1 rounded-full bg-warning px-2 py-0.5 text-xs font-medium text-warning-foreground"
        >
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          Devise inattendue : {normalizeOfferCurrency(currency)}
        </span>
      )}
    </span>
  );
}

/**
 * Conséquences réelles de la désactivation. La boîte de confirmation les
 * affiche avant l'appel API : un clic ne doit pas retirer une offre du
 * sélecteur des devis par surprise.
 */
export function deactivateOfferDescription(name: string): string {
  return (
    `L’offre « ${name} » sera désactivée.\n\n` +
    '• Elle disparaît immédiatement du sélecteur des devis : plus personne ne pourra l’ajouter à un nouveau devis.\n' +
    '• Elle reste dans l’historique : les devis et lignes déjà enregistrés avec cette offre gardent leur libellé et leur prix.\n' +
    '• Vous pourrez la réactiver à tout moment depuis ce catalogue.\n\n' +
    'Aucune donnée n’est supprimée.'
  );
}

/**
 * Décision du bouton « Désactiver / Réactiver ». Une offre ACTIVE passe
 * toujours par la confirmation ; une offre déjà inactive se réactive
 * directement (aucune perte possible).
 */
export function offerToggleAction(
  offer: Pick<Offer, 'active'>,
): 'confirm-deactivation' | 'reactivate' {
  return offer.active ? 'confirm-deactivation' : 'reactivate';
}

/** Confirmation de désactivation — jamais un clic direct. */
export function OfferDeactivateDialog({
  offer,
  onConfirm,
  onClose,
}: {
  offer: Pick<Offer, 'name'> | null;
  onConfirm: () => Promise<unknown> | unknown;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      open={offer !== null}
      title={offer ? `Désactiver l’offre « ${offer.name} » ?` : 'Désactiver l’offre ?'}
      description={deactivateOfferDescription(offer?.name ?? '')}
      confirmLabel="Désactiver l’offre"
      cancelLabel="Conserver active"
      destructive
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}

export type CatalogueSortDirection = 'asc' | 'desc';

/** Bandeau d'erreur du chargement, avec relance explicite. */
export function CatalogueErrorBanner({
  message,
  onRetry,
  retrying = false,
}: {
  message: string;
  onRetry: () => void;
  retrying?: boolean;
}) {
  return (
    <div
      role="alert"
      data-testid="catalogue-error"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <span>{message}</span>
      <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
        <RefreshCw className={`mr-1 h-3.5 w-3.5 ${retrying ? 'animate-spin' : ''}`} /> Réessayer
      </Button>
    </div>
  );
}

/**
 * Tri par dernière modification. Les dates invalides passent en dernier, sans
 * faire remonter l'offre en tête ; l'ordre du serveur (nom) sert d'arbitre.
 */
export function sortOffersByUpdatedAt(
  offers: Offer[],
  direction: CatalogueSortDirection,
): Offer[] {
  const timestamp = (offer: Offer) => {
    const parsed = Date.parse(offer.updatedAt ?? '');
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  const factor = direction === 'asc' ? 1 : -1;
  return [...offers].sort((a, b) => {
    const diff = timestamp(a) - timestamp(b);
    if (diff === 0) return a.name.localeCompare(b.name, 'fr');
    return diff * factor;
  });
}

/** Tableau présentationnel : testable sans navigateur (SSR). */
export function CatalogueOffersTable({
  offers,
  onEdit,
  onToggleActive,
}: {
  offers: Offer[];
  onEdit: (offer: Offer) => void;
  onToggleActive: (offer: Offer) => void;
}) {
  const [sortDirection, setSortDirection] = useState<CatalogueSortDirection | null>(null);
  const rows = useMemo(
    () => (sortDirection ? sortOffersByUpdatedAt(offers, sortDirection) : offers),
    [offers, sortDirection],
  );

  const toggleSort = () => {
    setSortDirection((current) => (current === 'desc' ? 'asc' : current === 'asc' ? null : 'desc'));
  };

  const ariaSort = sortDirection === 'asc' ? 'ascending' : sortDirection === 'desc' ? 'descending' : 'none';

  return (
    <Table
      caption="Offres du catalogue, avec prix unitaire HT dans la devise de l’offre et date de dernière modification."
      density="compact"
      className="min-w-[860px] text-sm"
    >
      <TableHeader>
        <TableRow className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
          <TableHead className="px-4 py-2.5 font-medium">Offre</TableHead>
          <TableHead className="px-4 py-2.5 font-medium">Prix unitaire</TableHead>
          <TableHead
            className="px-4 py-2.5 font-medium"
            sortDirection={ariaSort}
            data-testid="catalogue-updated-header"
          >
            <button
              type="button"
              onClick={toggleSort}
              aria-label="Trier par date de modification"
              data-testid="catalogue-sort-updated"
              className="inline-flex items-center gap-1 uppercase tracking-wide hover:text-foreground"
            >
              Modifiée le
              {sortDirection === 'desc' ? (
                <ArrowDown className="h-3 w-3" aria-hidden="true" />
              ) : sortDirection === 'asc' ? (
                <ArrowUp className="h-3 w-3" aria-hidden="true" />
              ) : null}
            </button>
          </TableHead>
          <TableHead className="px-4 py-2.5 font-medium">État</TableHead>
          <TableHead className="px-4 py-2.5 text-right font-medium">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="divide-y">
        {rows.map((offer) => (
          <TableRow key={offer.id} className="hover:bg-muted/40">
            <TableCell className="px-4 py-3">
              <p className="font-medium">{offer.name}</p>
              {offer.description && (
                <p className="max-w-xl truncate text-xs text-muted-foreground">{offer.description}</p>
              )}
            </TableCell>
            <TableCell className="px-4 py-3">
              <OfferPrice amount={offer.unitPrice} currency={offer.currency} />
            </TableCell>
            <TableCell className="whitespace-nowrap px-4 py-3 text-muted-foreground">
              <time dateTime={offer.updatedAt} title={offer.updatedAt}>
                {formatDateTime(offer.updatedAt)}
              </time>
            </TableCell>
            <TableCell className="px-4 py-3">
              <Badge variant={offer.active ? 'success' : 'secondary'}>
                {offer.active ? 'Active' : 'Désactivée'}
              </Badge>
            </TableCell>
            <TableCell className="px-4 py-3">
              <div className="flex justify-end gap-1.5">
                <Button variant="outline" size="sm" onClick={() => onEdit(offer)}>
                  <Pencil className="mr-1 h-3.5 w-3.5" /> Modifier
                </Button>
                <Button variant="ghost" size="sm" onClick={() => onToggleActive(offer)}>
                  {offer.active ? 'Désactiver' : 'Réactiver'}
                </Button>
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function AdminCataloguePage() {
  const { toast } = useToast();
  const [offers, setOffers] = useState<Offer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Offer | null>(null);
  const [deactivating, setDeactivating] = useState<Offer | null>(null);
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
      // Affiche directement deux décimales dans le champ d'édition.
      unitPrice: Number.isFinite(offer.unitPrice) ? offer.unitPrice.toFixed(2) : '',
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

  const applyToggle = async (offer: Offer) => {
    try {
      await api.offers.update(offer.id, { active: !offer.active });
      await load();
      toast(offer.active ? 'Offre désactivée.' : 'Offre réactivée.', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Mise à jour impossible', 'error');
      // ConfirmDialog reste ouvert en cas d'échec : on lui repasse l'erreur.
      throw err;
    }
  };

  const toggleActive = (offer: Offer) => {
    if (offerToggleAction(offer) === 'confirm-deactivation') {
      setDeactivating(offer);
      return;
    }
    void applyToggle(offer).catch(() => undefined);
  };

  const confirmDeactivate = async () => {
    if (!deactivating) return;
    await applyToggle(deactivating);
  };

  const formCurrency = editing && isUnexpectedCurrency(editing.currency)
    ? normalizeOfferCurrency(editing.currency)
    : CATALOGUE_CURRENCY;
  const parsedFormPrice = form.unitPrice.trim() === '' ? 0 : Number(form.unitPrice);

  return (
    <div className="space-y-4" data-testid="admin-catalogue-page">
      <PageHeader
        title="Catalogue"
        subtitleClassName="max-w-3xl"
        subtitle={
          <>
            Offres simples utilisables dans les devis, en complément des lignes libres. Prix en
            <strong> {CATALOGUE_CURRENCY} HT</strong> par défaut, affichés dans la devise de chaque offre
            et toujours avec deux décimales. Une offre désactivée reste dans l&apos;historique.
          </>
        }
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </Button>
            <Button size="sm" onClick={openCreate}>
              <Plus className="mr-1 h-3.5 w-3.5" /> Nouvelle offre
            </Button>
          </>
        }
      />

      {error && (
        <CatalogueErrorBanner message={error} onRetry={() => void load()} retrying={loading} />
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
        <CardContent className="p-0">
          {loading && offers.length === 0 ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
            </div>
          ) : offers.length === 0 ? (
            <EmptyState variant="inline" title="Aucune offre. Créez la première." />
          ) : (
            <CatalogueOffersTable
              offers={offers}
              onEdit={openEdit}
              onToggleActive={toggleActive}
            />
          )}
        </CardContent>
      </Card>

      <OfferDeactivateDialog
        offer={deactivating}
        onConfirm={confirmDeactivate}
        onClose={() => setDeactivating(null)}
      />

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
            <Textarea
              id="offer-description"
              value={form.description}
              onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
              maxLength={2000}
              rows={3}
              className="mt-1"
            />
          </div>
          <div>
            <label htmlFor="offer-price" className="text-sm font-medium">
              Prix unitaire {formCurrency} HT *
            </label>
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
            <p className="mt-1 text-xs text-muted-foreground">
              Aperçu :{' '}
              <OfferPrice
                amount={Number.isFinite(parsedFormPrice) ? parsedFormPrice : 0}
                currency={formCurrency}
              />
            </p>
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
            <Button type="submit" loading={busy}>
              {busy ? 'Enregistrement…' : 'Enregistrer'}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
