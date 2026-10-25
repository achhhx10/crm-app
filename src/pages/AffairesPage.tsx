import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import {
  Check,
  ChevronDown,
  ChevronUp,
  DollarSign,
  ListChecks,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  TrendingUp,
  X,
} from 'lucide-react';
import { api, ApiError, isTimeoutError, type TeamUser } from '../lib/api';
import { useAuth } from '../lib/auth';
import { MANAGER_HOME_PATH, canAccessAdmin, isManager } from '../lib/permissions';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { EmptyState } from '../components/ui/empty-state';
import { ErrorState } from '../components/ui/error-state';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Dialog, DialogHeader, DialogTitle, DialogFooter } from '../components/ui/dialog';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Pagination } from '../components/ui/pagination';
import { PageHeader } from '../components/ui/page-header';
import { Segmented } from '../components/ui/segmented';
import { DateRangePicker, rangeForPreset } from '../components/ui/date-range';
import { ContactPicker, type PickedContact } from '../components/ui/contact-picker';
import { DealLinesDialog } from '../components/deals/DealLinesDialog';
import { DealStatusBadge, DEAL_STATUSES } from '../components/ui/status-badges';
import { useToast } from '../components/ui/toast';
import { formatDate } from '../lib/utils';

/* ------------------------------------------------------------------ *
 * Modèle
 * ------------------------------------------------------------------ */

/**
 * Une AFFAIRE est un `deal` : c'est le même objet et la même table. L'écran
 * `/affaires` est la seule porte d'entrée de ce module ; `/deals` et
 * `/pipeline` ne sont plus que des redirections pour les signets.
 */
export interface Affaire {
  id: number;
  contactId: number | null;
  amount: number | null;
  siteType: string | null;
  status: string | null;
  assignedTo: number | null;
  createdAt: string | number | Date | null;
  signedAt: string | number | Date | null;
  contactName?: string | null;
  contactCity?: string | null;
}

export const AFFAIRES_STATUS_ORDER = ['en_cours', 'signe', 'perdu'] as const;
export type AffaireStatus = (typeof AFFAIRES_STATUS_ORDER)[number];

export type AffaireSortKey = 'amount' | 'createdAt' | 'signedAt';
export type SortDirection = 'asc' | 'desc';

/** Délai de récupération : côté serveur, `limit` est plafonné à 100. */
export const AFFAIRES_FETCH_PAGE_SIZE = 100;
/**
 * Plafond de chargement. Le filtre « période » et le tri s'appliquent sur la
 * fenêtre chargée : au-delà, l'écran le DIT au lieu de laisser croire que le
 * portefeuille est complet. Le tri serveur étant `created_at DESC`, la fenêtre
 * conservée est toujours la plus récente.
 */
export const AFFAIRES_MAX_FETCH = 1_000;
/** Taille d'une page de la vue Liste. */
export const AFFAIRES_PAGE_SIZE = 20;

export const AFFAIRES_SITE_TYPES: Record<string, string> = {
  vitrine_simple: 'Vitrine Simple',
  vitrine_complete: 'Vitrine Complète',
  ecommerce: 'E-commerce',
  sur_mesure: 'Sur Mesure',
};

/** Libellé d'une action de changement de statut (kanban). */
const STATUS_ACTION_LABELS: Record<AffaireStatus, string> = {
  en_cours: 'Rouvrir',
  signe: 'Signer',
  perdu: 'Perdre',
};

const STATUS_ACTION_ICONS: Record<AffaireStatus, React.ComponentType<{ className?: string }>> = {
  en_cours: RotateCcw,
  signe: Check,
  perdu: X,
};

/* ------------------------------------------------------------------ *
 * Erreurs — contrats purs, testables sans DOM
 * ------------------------------------------------------------------ */

/** Traduit un échec de chargement sans jamais le lire comme un portefeuille vide. */
export function affairesLoadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return 'Trop de requêtes : patientez quelques secondes avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur a rencontré une erreur. La liste affichée n’a pas été modifiée.';
    }
    const serverMessage = typeof error.payload?.error === 'string' ? error.payload.error : '';
    return serverMessage || `Le chargement des affaires a échoué (HTTP ${error.status}).`;
  }
  if (isTimeoutError(error)) {
    return 'Le serveur n’a pas répondu à temps. Vérifiez votre connexion puis réessayez.';
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.';
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Le chargement des affaires a échoué.';
}

/**
 * Message explicite d'un changement de statut refusé (drop ou bouton).
 * Il nomme l'affaire, le statut visé et la cause, puis dit que l'état
 * précédent a été restauré — un simple « erreur » laisserait croire que le
 * changement est passé.
 */
export function affairesMoveErrorMessage(
  dealLabel: string,
  targetStatus: string,
  error: unknown,
): string {
  const target = DEAL_STATUSES[targetStatus]?.label ?? targetStatus;
  const cause =
    error instanceof ApiError && error.payload?.code === 'close_deal_required'
      ? 'le droit de conclure ne vous est pas accordé'
      : error instanceof TypeError
        ? 'connexion au serveur impossible'
        : isTimeoutError(error)
          ? 'le serveur n’a pas répondu à temps'
          : error instanceof ApiError && error.status === 429
            ? 'trop de requêtes'
            : error instanceof ApiError && error.status === 403
              ? 'vos droits ne permettent pas ce changement'
              : error instanceof ApiError && error.status >= 500
                ? 'erreur serveur'
                : 'le serveur a refusé la modification';
  return `« ${dealLabel} » n’a pas pu passer à « ${target} » : ${cause}. Le statut précédent a été restauré.`;
}

export type AffairesViewState = 'loading' | 'error' | 'empty' | 'content';

/** L'ERREUR prime sur le VIDE : une panne ne s'écrit jamais « Aucune affaire ». */
export function affairesViewState(
  loading: boolean,
  hasData: boolean,
  error: string | null,
): AffairesViewState {
  if (hasData) return 'content';
  if (error) return 'error';
  if (loading) return 'loading';
  return 'empty';
}

/** Heure du dernier chargement réussi, pour dater un bandeau d'échec. */
export function affairesUpdatedLabel(timestamp: number | null): string | null {
  if (!timestamp) return null;
  try {
    return new Date(timestamp).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Montants et dates
 * ------------------------------------------------------------------ */

/**
 * Montant d'une affaire en euros, TOUJOURS avec deux décimales.
 *
 * `formatCurrency` de `lib/utils` retombait sur « 0 € » (zéro sans décimales)
 * et ne distinguait pas un montant absent d'un montant nul. Ici :
 *   - `formatDealAmount(1234.5)` → « 1 234,50 € » ;
 *   - `dealAmountLabel(null)` → « — » (aucun montant renseigné).
 */
export function formatDealAmount(amount: number): string {
  return new Intl.NumberFormat('fr-FR', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function dealAmountLabel(amount: number | null | undefined): string {
  return typeof amount === 'number' && Number.isFinite(amount) ? formatDealAmount(amount) : '—';
}

/** Équivalent de `toDate` de utils pour les comparaisons (date/heure/ISO). */
export function affaireEpochMs(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') {
    const ms = value < 1e11 ? value * 1000 : value;
    return Number.isNaN(ms) ? null : ms;
  }
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** Jour calendaire local `yyyy-mm-dd`, comparable comme une chaîne. */
export function affaireDayKey(value: string | number | Date | null | undefined): string | null {
  const ms = affaireEpochMs(value);
  if (ms === null) return null;
  const date = new Date(ms);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isoDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/* ------------------------------------------------------------------ *
 * Filtres, tri, pagination — purs et testables
 * ------------------------------------------------------------------ */

export interface AffaireFilterState {
  search: string;
  /** '' = tous, sinon `en_cours` / `signe` / `perdu`. */
  status: string;
  /** '' = tous, 'none' = non attribuées, sinon l'id du propriétaire. */
  owner: string;
  /** Bornes `yyyy-mm-dd` incluses, vides = pas de borne. */
  from: string;
  to: string;
}

/** Minuscules sans accents : « Léman » et « leman » doivent se rencontrer. */
export function normalizeSearchText(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function normalizeAffaireStatus(status: string | null | undefined): AffaireStatus {
  return status === 'signe' || status === 'perdu' ? status : 'en_cours';
}

function matchesSearch(deal: Affaire, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = normalizeSearchText(
    [deal.contactName ?? '', deal.contactCity ?? '', `#${deal.id}`, String(deal.id)].join(' '),
  );
  return terms.every((term) => haystack.includes(term));
}

/**
 * Applique recherche, statut, propriétaire et période de CRÉATION.
 *
 * La période est comparée en jour local (pas en UTC) : une affaire créée le
 * 1er à 00 h 30 à Genève ne doit pas basculer au 31 du mois précédent.
 */
export function filterAffaires(deals: Affaire[], filters: AffaireFilterState): Affaire[] {
  const terms = normalizeSearchText(filters.search).split(/\s+/).filter(Boolean);
  return deals.filter((deal) => {
    if (!matchesSearch(deal, terms)) return false;
    if (filters.status && normalizeAffaireStatus(deal.status) !== filters.status) return false;
    if (filters.owner === 'none') {
      if (deal.assignedTo !== null && deal.assignedTo !== undefined) return false;
    } else if (filters.owner) {
      if (String(deal.assignedTo ?? '') !== filters.owner) return false;
    }
    if (filters.from || filters.to) {
      const day = affaireDayKey(deal.createdAt);
      if (day === null) return false;
      if (filters.from && day < filters.from) return false;
      if (filters.to && day > filters.to) return false;
    }
    return true;
  });
}

/**
 * Tri par montant ou par date. Les valeurs absentes (montant null, jamais
 * signée) restent TOUJOURS en fin de liste, quel que soit le sens : trier par
 * montant croissant ne doit pas commencer par une colonne de tirets.
 */
export function sortAffaires(
  deals: Affaire[],
  sort: AffaireSortKey,
  direction: SortDirection,
): Affaire[] {
  const factor = direction === 'asc' ? 1 : -1;
  return [...deals].sort((a, b) => {
    if (sort === 'amount') {
      const av = typeof a.amount === 'number' && Number.isFinite(a.amount) ? a.amount : null;
      const bv = typeof b.amount === 'number' && Number.isFinite(b.amount) ? b.amount : null;
      if (av === null && bv === null) return a.id - b.id;
      if (av === null) return 1;
      if (bv === null) return -1;
      const cmp = av - bv;
      return cmp !== 0 ? cmp * factor : a.id - b.id;
    }
    const av = affaireEpochMs(a[sort]);
    const bv = affaireEpochMs(b[sort]);
    if (av === null && bv === null) return a.id - b.id;
    if (av === null) return 1;
    if (bv === null) return -1;
    const cmp = av - bv;
    return cmp !== 0 ? cmp * factor : a.id - b.id;
  });
}

export interface PaginatedAffaires {
  rows: Affaire[];
  page: number;
  totalPages: number;
  total: number;
}

/** Pagination locale de la vue Liste (20 par défaut). */
export function paginateAffaires(
  deals: Affaire[],
  page: number,
  pageSize: number = AFFAIRES_PAGE_SIZE,
): PaginatedAffaires {
  const size = Math.max(1, Math.trunc(pageSize) || AFFAIRES_PAGE_SIZE);
  const total = deals.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Math.min(Math.max(1, Math.trunc(page) || 1), totalPages);
  const start = (safePage - 1) * size;
  return { rows: deals.slice(start, start + size), page: safePage, totalPages, total };
}

export function groupAffairesByStatus(deals: Affaire[]): Record<AffaireStatus, Affaire[]> {
  const grouped: Record<AffaireStatus, Affaire[]> = { en_cours: [], signe: [], perdu: [] };
  for (const deal of deals) grouped[normalizeAffaireStatus(deal.status)].push(deal);
  return grouped;
}

export interface AffaireStatusTotal {
  count: number;
  amount: number;
}

export function affairesStatusTotals(deals: Affaire[]): Record<AffaireStatus, AffaireStatusTotal> {
  const totals: Record<AffaireStatus, AffaireStatusTotal> = {
    en_cours: { count: 0, amount: 0 },
    signe: { count: 0, amount: 0 },
    perdu: { count: 0, amount: 0 },
  };
  for (const deal of deals) {
    const bucket = totals[normalizeAffaireStatus(deal.status)];
    bucket.count += 1;
    if (typeof deal.amount === 'number' && Number.isFinite(deal.amount)) bucket.amount += deal.amount;
  }
  return totals;
}

/**
 * Filtres « actionnables » : recherche, statut, propriétaire.
 *
 * La PÉRIODE n'en fait pas partie : elle est toujours active (preset « Ce
 * mois » par défaut) et « Réinitialiser les filtres » ne la change pas.
 * La compter affichait un bouton de réinitialisation sans effet et faisait
 * dire « ne correspond aux filtres » à un portefeuille simplement vide.
 */
export function countActiveAffaireFilters(filters: AffaireFilterState): number {
  let count = 0;
  if (filters.search.trim()) count += 1;
  if (filters.status) count += 1;
  if (filters.owner) count += 1;
  return count;
}

/**
 * Message d'un tableau vide. Trois causes, trois phrases : des filtres
 * actionnables, une période bornée, ou réellement aucune affaire. Dire
 * « aucun résultat » dans les trois cas ferait passer une période trop étroite
 * pour un portefeuille vide.
 */
export function affairesEmptyMessage(activeFilterCount: number, boundedPeriod: boolean): string {
  if (activeFilterCount > 0) return 'Aucune affaire ne correspond aux filtres.';
  if (boundedPeriod) {
    return 'Aucune affaire sur cette période. Choisissez « Tout » pour voir tout le portefeuille.';
  }
  return 'Aucune affaire pour le moment. Créez la première avec « Nouvelle affaire ».';
}

export function affaireOwnerLabel(
  assignedTo: number | null | undefined,
  owners: ReadonlyArray<Pick<TeamUser, 'id' | 'name'>>,
): string {
  if (assignedTo === null || assignedTo === undefined) return 'Non attribuée';
  const owner = owners.find((candidate) => candidate.id === assignedTo);
  return owner?.name || `Commercial #${assignedTo}`;
}

export function affaireSiteTypeLabel(siteType: string | null | undefined): string {
  if (!siteType) return '—';
  return AFFAIRES_SITE_TYPES[siteType] || siteType;
}

export function affaireDealLabel(deal: Affaire): string {
  return deal.contactName || `Affaire #${deal.id}`;
}

/* ------------------------------------------------------------------ *
 * Période
 * ------------------------------------------------------------------ */

export interface AffaireRange {
  from: string;
  to: string;
}

/**
 * Fenêtre réellement appliquée. `custom` lit les champs de l'URL ; `all`
 * n'impose aucune borne ; les autres presets sont calculés localement avec la
 * MÊME fonction que le sélecteur, pour que le filtre et le libellé du bouton
 * ne puissent pas diverger.
 */
export function effectiveAffaireRange(
  preset: string,
  range: AffaireRange,
  now: Date = new Date(),
): AffaireRange {
  if (preset === 'custom') return range;
  if (preset === 'all') return { from: '', to: '' };
  return rangeForPreset(preset, now);
}

/**
 * Paramètres de statistiques.
 *
 * Avant, seuls `month` et `custom` étaient transmis ; « 7 jours » ou « Cette
 * année » retombaient silencieusement sur le mois courant côté serveur. Les
 * bornes sont maintenant toujours explicites. `all` prend une borne basse
 * volontairement ancienne au lieu d'un mois par défaut.
 */
export function statsParamsForPeriod(
  preset: string,
  range: AffaireRange,
  now: Date = new Date(),
): Record<string, string> {
  const effective = effectiveAffaireRange(preset, range, now);
  if (!effective.from && !effective.to) {
    return { from: '1970-01-01', to: isoDay(now) };
  }
  return {
    ...(effective.from ? { from: effective.from } : {}),
    ...(effective.to ? { to: effective.to } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * Chargement complet de la fenêtre
 * ------------------------------------------------------------------ */

export interface AllAffaires {
  deals: Affaire[];
  total: number;
  truncated: boolean;
}

/**
 * Charge toutes les pages utiles (100 par requête, plafond 1 000).
 *
 * Les filtres et le tri sont locaux : sans cette fenêtre complète, filtrer par
 * statut ne verrait que la page courante — c'est-à-dire un mensonge. Le
 * plafond est affiché à l'écran dès qu'il est atteint.
 */
export async function fetchAllAffaires(
  fetchPage: (params: Record<string, string>) => Promise<{ deals: Affaire[]; total: number }>,
): Promise<AllAffaires> {
  const first = await fetchPage({ page: '1', limit: String(AFFAIRES_FETCH_PAGE_SIZE) });
  const deals: Affaire[] = Array.isArray(first.deals) ? [...first.deals] : [];
  const total = Number(first.total) || deals.length;
  let page = 1;

  while (deals.length < total && deals.length < AFFAIRES_MAX_FETCH) {
    page += 1;
    const next = await fetchPage({ page: String(page), limit: String(AFFAIRES_FETCH_PAGE_SIZE) });
    const rows: Affaire[] = Array.isArray(next.deals) ? next.deals : [];
    if (rows.length === 0) break;
    deals.push(...rows);
  }

  const capped = deals.slice(0, AFFAIRES_MAX_FETCH);
  return { deals: capped, total, truncated: total > capped.length };
}

/* ------------------------------------------------------------------ *
 * Vues
 * ------------------------------------------------------------------ */

export interface AffaireStats {
  total: number;
  signed: number;
  totalRevenue: number;
  periodRevenue: number;
  openPipeline: number;
  closingRate: number;
}

export function AffairesStatsCards({ stats }: { stats: AffaireStats | null }) {
  const cards = [
    { title: 'Total affaires', value: String(stats?.total ?? 0), icon: DollarSign },
    { title: 'Affaires signées', value: String(stats?.signed ?? 0), icon: TrendingUp },
    { title: 'Chiffre d’affaires total', value: formatDealAmount(stats?.totalRevenue ?? 0), icon: DollarSign },
    { title: 'CA signé sur la période', value: formatDealAmount(stats?.periodRevenue ?? 0), icon: DollarSign },
    { title: 'Taux de closing', value: `${stats?.closingRate ?? 0}%`, icon: TrendingUp },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-5">
      {cards.map(({ title, value, icon: Icon }) => (
        <Card key={title}>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">{title}</CardTitle>
            <Icon className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold tabular-nums">{value}</div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function SortableHead({
  label,
  column,
  sort,
  direction,
  onSort,
  className = '',
}: {
  label: string;
  column: AffaireSortKey;
  sort: AffaireSortKey;
  direction: SortDirection;
  onSort: (column: AffaireSortKey) => void;
  className?: string;
}) {
  const active = sort === column;
  return (
    <TableHead
      className={className}
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        className="inline-flex min-h-[44px] items-center gap-1 text-left font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        {label}
        {active ? (
          direction === 'asc' ? (
            <ChevronUp aria-hidden="true" className="h-3.5 w-3.5" />
          ) : (
            <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
          )
        ) : null}
      </button>
    </TableHead>
  );
}

export interface AffairesListViewProps {
  deals: Affaire[];
  owners: ReadonlyArray<Pick<TeamUser, 'id' | 'name'>>;
  isAdmin: boolean;
  sort: AffaireSortKey;
  direction: SortDirection;
  onSort: (column: AffaireSortKey) => void;
  onStatusChange: (deal: Affaire, status: string) => void;
  onEdit: (deal: Affaire) => void;
  onDelete: (deal: Affaire) => void;
  onLines: (deal: Affaire) => void;
  emptyMessage?: string;
}

export function AffairesListView({
  deals,
  owners,
  isAdmin,
  sort,
  direction,
  onSort,
  onStatusChange,
  onEdit,
  onDelete,
  onLines,
  emptyMessage = 'Aucune affaire trouvée.',
}: AffairesListViewProps) {
  if (deals.length === 0) {
    return (
      <Card>
        <EmptyState title={emptyMessage} className="border-0" />
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="p-0">
        <Table caption="Affaires, avec montant, type de site, statut, propriétaire et dates de création et de signature.">
          <TableHeader>
            <TableRow>
              <TableHead>Contact</TableHead>
              <SortableHead label="Montant" column="amount" sort={sort} direction={direction} onSort={onSort} />
              <TableHead>Type de site</TableHead>
              <TableHead>Statut</TableHead>
              <TableHead>Propriétaire</TableHead>
              <SortableHead label="Création" column="createdAt" sort={sort} direction={direction} onSort={onSort} />
              <SortableHead label="Signature" column="signedAt" sort={sort} direction={direction} onSort={onSort} />
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deals.map((deal) => (
              <TableRow key={deal.id}>
                <TableCell className="font-medium">
                  {deal.contactId ? (
                    <Link to={`/contacts/${deal.contactId}`} className="hover:underline">
                      {affaireDealLabel(deal)}
                    </Link>
                  ) : (
                    affaireDealLabel(deal)
                  )}
                  {deal.contactCity && (
                    <span className="block text-xs text-muted-foreground">{deal.contactCity}</span>
                  )}
                </TableCell>
                <TableCell className="tabular-nums">{dealAmountLabel(deal.amount)}</TableCell>
                <TableCell>{affaireSiteTypeLabel(deal.siteType)}</TableCell>
                <TableCell>
                  <Select
                    aria-label={`Statut de « ${affaireDealLabel(deal)} »`}
                    value={normalizeAffaireStatus(deal.status)}
                    onChange={(event) => onStatusChange(deal, event.target.value)}
                    className="h-8 w-36 text-xs"
                  >
                    {AFFAIRES_STATUS_ORDER.map((status) => (
                      <option key={status} value={status}>
                        {DEAL_STATUSES[status]?.label ?? status}
                      </option>
                    ))}
                  </Select>
                </TableCell>
                <TableCell className="text-sm">{affaireOwnerLabel(deal.assignedTo, owners)}</TableCell>
                <TableCell>{formatDate(deal.createdAt)}</TableCell>
                <TableCell>{deal.signedAt ? formatDate(deal.signedAt) : '—'}</TableCell>
                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-11 w-11"
                      title="Lignes du devis"
                      aria-label={`Lignes du devis de « ${affaireDealLabel(deal)} »`}
                      onClick={() => onLines(deal)}
                    >
                      <ListChecks className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-11 w-11"
                      title="Modifier"
                      aria-label={`Modifier « ${affaireDealLabel(deal)} »`}
                      onClick={() => onEdit(deal)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {isAdmin && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-11 w-11"
                        title="Supprimer"
                        aria-label={`Supprimer « ${affaireDealLabel(deal)} »`}
                        onClick={() => onDelete(deal)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export interface AffairesKanbanViewProps {
  deals: Affaire[];
  owners: ReadonlyArray<Pick<TeamUser, 'id' | 'name'>>;
  onMove: (deal: Affaire, status: AffaireStatus) => void;
  onDragStart?: (deal: Affaire) => void;
  onDragEnd?: () => void;
  onDragOver?: (status: AffaireStatus) => void;
  onDragLeave?: () => void;
  onDrop?: (status: AffaireStatus) => void;
  draggingId?: number | null;
  dragOverStatus?: string | null;
}

/**
 * Kanban commercial : TROIS colonnes (En cours / Signé / Perdu), pas sept.
 *
 * Accessibilité : la carte est un `div`, le nom du contact un `Link`, et les
 * boutons d'action sont ses FRÈRES. Aucun `<button>` n'est imbriqué dans un
 * lien cliquable (contrairement à l'ancien kanban d'étapes).
 */
export function AffairesKanbanView({
  deals,
  owners,
  onMove,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  draggingId = null,
  dragOverStatus = null,
}: AffairesKanbanViewProps) {
  const grouped = groupAffairesByStatus(deals);
  const totals = affairesStatusTotals(deals);

  return (
    <div className="flex gap-4 overflow-x-auto pb-4">
      {AFFAIRES_STATUS_ORDER.map((status) => {
        const columnDeals = grouped[status];
        const columnTotal = totals[status];
        const isDragOver = dragOverStatus === status;
        const statusLabel = DEAL_STATUSES[status]?.label ?? status;

        return (
          <section
            key={status}
            aria-label={`Colonne ${statusLabel}`}
            className={`min-w-[280px] flex-1 rounded-xl border bg-card transition-colors ${
              isDragOver ? 'border-2 border-primary bg-primary/5' : 'border-border'
            }`}
            onDragOver={onDragOver ? (event) => { event.preventDefault(); onDragOver(status); } : undefined}
            onDragLeave={onDragLeave}
            onDrop={onDrop ? (event) => { event.preventDefault(); onDrop(status); } : undefined}
          >
            <header className="flex items-start justify-between gap-2 border-b px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold">{statusLabel}</h2>
                <p className="text-xs text-muted-foreground">
                  {columnTotal.count} affaire{columnTotal.count > 1 ? 's' : ''} ·{' '}
                  {formatDealAmount(columnTotal.amount)}
                </p>
              </div>
              <DealStatusBadge status={status} />
            </header>

            <div className="max-h-[560px] space-y-2 overflow-y-auto p-3">
              {columnDeals.map((deal) => {
                const label = affaireDealLabel(deal);
                const otherStatuses = AFFAIRES_STATUS_ORDER.filter((candidate) => candidate !== status);
                return (
                  <article
                    key={deal.id}
                    data-deal-id={deal.id}
                    draggable
                    aria-label={`Affaire ${label} — ${dealAmountLabel(deal.amount)}`}
                    onDragStart={
                      onDragStart
                        ? (event) => {
                            event.dataTransfer.effectAllowed = 'move';
                            event.dataTransfer.setData('text/plain', String(deal.id));
                            onDragStart(deal);
                          }
                        : undefined
                    }
                    onDragEnd={onDragEnd}
                    className={`cursor-grab rounded-lg border bg-background p-3 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-card-hover active:cursor-grabbing ${
                      draggingId === deal.id ? 'opacity-50' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        {deal.contactId ? (
                          <Link
                            to={`/contacts/${deal.contactId}`}
                            className="block truncate text-sm font-medium hover:underline"
                          >
                            {label}
                          </Link>
                        ) : (
                          <p className="truncate text-sm font-medium">{label}</p>
                        )}
                        {deal.contactCity && (
                          <p className="truncate text-xs text-muted-foreground">{deal.contactCity}</p>
                        )}
                      </div>
                      <p className="shrink-0 text-sm font-semibold tabular-nums">
                        {dealAmountLabel(deal.amount)}
                      </p>
                    </div>

                    <p className="mt-2 text-xs text-muted-foreground">
                      {affaireOwnerLabel(deal.assignedTo, owners)}
                      {' · '}
                      {affaireSiteTypeLabel(deal.siteType)}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Créée le {formatDate(deal.createdAt)}
                      {deal.signedAt ? ` · signée le ${formatDate(deal.signedAt)}` : ''}
                    </p>

                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {otherStatuses.map((target) => {
                        const Icon = STATUS_ACTION_ICONS[target];
                        return (
                          <button
                            key={target}
                            type="button"
                            onClick={() => onMove(deal, target)}
                            title={`${STATUS_ACTION_LABELS[target]} — ${label}`}
                            aria-label={`${STATUS_ACTION_LABELS[target]} « ${label} »`}
                            className="inline-flex min-h-[36px] items-center gap-1 rounded-md border border-input px-2 py-1 text-xs transition-colors hover:bg-muted active:scale-[0.98]"
                          >
                            <Icon aria-hidden="true" className="h-3 w-3" />
                            {STATUS_ACTION_LABELS[target]}
                          </button>
                        );
                      })}
                    </div>
                  </article>
                );
              })}

              {columnDeals.length === 0 && (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  Aucune affaire dans cette colonne.
                </p>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Vue URL
 * ------------------------------------------------------------------ */

export type AffairesViewMode = 'liste' | 'kanban';

export function readAffairesView(params: { get: (key: string) => string | null }): AffairesViewMode {
  return params.get('vue') === 'kanban' ? 'kanban' : 'liste';
}

/* ------------------------------------------------------------------ *
 * Page
 * ------------------------------------------------------------------ */

export function AffairesPage() {
  const { user } = useAuth();
  const admin = canAccessAdmin(user);
  const manager = isManager(user);
  const { toast } = useToast();
  const location = useLocation();
  const createPrefillHandled = useRef(false);

  const [deals, setDeals] = useState<Affaire[]>([]);
  const [stats, setStats] = useState<AffaireStats | null>(null);
  const [adminOwners, setAdminOwners] = useState<Array<Pick<TeamUser, 'id' | 'name'>>>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [moveRetry, setMoveRetry] = useState<{ deal: Affaire; status: AffaireStatus } | null>(null);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const [availableTotal, setAvailableTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [ownerFilter, setOwnerFilter] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<AffaireSortKey>('createdAt');
  const [direction, setDirection] = useState<SortDirection>('desc');
  const [draggedDeal, setDraggedDeal] = useState<Affaire | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [editingDeal, setEditingDeal] = useState<Affaire | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Affaire | null>(null);
  const [lostTarget, setLostTarget] = useState<{ deal: Affaire; status: string } | null>(null);
  const [linesDeal, setLinesDeal] = useState<Affaire | null>(null);
  const [pickedContact, setPickedContact] = useState<PickedContact | null>(null);
  const [form, setForm] = useState({ amount: '', siteType: 'vitrine_simple', status: 'en_cours' });
  const [formError, setFormError] = useState('');
  const [editForm, setEditForm] = useState({ amount: '', siteType: 'vitrine_simple', status: 'en_cours' });
  const [editError, setEditError] = useState('');

  const [searchParams, setSearchParams] = useSearchParams();
  const rangePreset = searchParams.get('range') || 'month';
  const range = {
    from: searchParams.get('from') || '',
    to: searchParams.get('to') || '',
  };
  const view = readAffairesView(searchParams);
  const effectiveRange = useMemo(
    () => effectiveAffaireRange(rangePreset, range),
    // `range` est reconstruit à chaque rendu : comparer ses deux bornes suffit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rangePreset, range.from, range.to],
  );
  const statsParams = useMemo(
    () => statsParamsForPeriod(rangePreset, range),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rangePreset, range.from, range.to],
  );

  const onRangeChange = (next: AffaireRange, nextPreset: string) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set('range', nextPreset);
      if (next.from && nextPreset === 'custom') params.set('from', next.from);
      else params.delete('from');
      if (next.to && nextPreset === 'custom') params.set('to', next.to);
      else params.delete('to');
      return params;
    }, { replace: true });
  };

  const setView = (next: AffairesViewMode) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next === 'kanban') params.set('vue', 'kanban');
      else params.delete('vue');
      return params;
    }, { replace: true });
  };

  const loadData = useCallback(async () => {
    // Premier chargement ou reprise après erreur : squelette. Un
    // rafraîchissement avec des lignes déjà affichées ne les fait pas clignoter.
    if (deals.length === 0 && !stats) setLoading(true);
    try {
      const [loaded, contract] = await Promise.all([
        fetchAllAffaires((params) => api.deals.list(params)),
        api.deals.stats(statsParams),
      ]);
      setDeals(loaded.deals);
      setAvailableTotal(loaded.total);
      setTruncated(loaded.truncated);
      setStats(contract);
      setLoadError(null);
      setLastLoadedAt(Date.now());
    } catch (err) {
      // Les lignes déjà chargées restent affichées sous le bandeau daté.
      setLoadError(affairesLoadErrorMessage(err));
    } finally {
      setLoading(false);
    }
    // `deals` et `stats` ne servent qu'à choisir le squelette : les inclure
    // relancerait la requête à chaque réponse.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statsParams]);

  useEffect(() => {
    if (manager) return;
    void loadData();
  }, [loadData, manager]);

  useEffect(() => {
    if (!admin) return;
    let cancelled = false;
    api.auth
      .users()
      .then((rows) => {
        if (!cancelled) setAdminOwners(rows.map((row) => ({ id: row.id, name: row.name })));
      })
      .catch(() => {
        // Le filtre reste utilisable sans la liste : seules les options
        // manquent. Ne pas faire échouer l'écran pour un confort secondaire.
        if (!cancelled) setAdminOwners([]);
      });
    return () => {
      cancelled = true;
    };
  }, [admin]);

  // Un changement de filtre ou de tri repart de la première page : sinon on
  // peut rester sur une page 4 devenue vide et croire que tout a disparu.
  useEffect(() => {
    setPage(1);
  }, [
    search,
    statusFilter,
    ownerFilter,
    effectiveRange.from,
    effectiveRange.to,
    sort,
    direction,
    view,
  ]);

  const filteredDeals = useMemo(() => {
    const filters: AffaireFilterState = {
      search,
      status: statusFilter,
      owner: ownerFilter,
      from: effectiveRange.from,
      to: effectiveRange.to,
    };
    return sortAffaires(filterAffaires(deals, filters), sort, direction);
  }, [deals, search, statusFilter, ownerFilter, effectiveRange.from, effectiveRange.to, sort, direction]);

  const paginated = useMemo(
    () => paginateAffaires(filteredDeals, page, AFFAIRES_PAGE_SIZE),
    [filteredDeals, page],
  );

  const activeFilters = countActiveAffaireFilters({
    search,
    status: statusFilter,
    owner: ownerFilter,
    from: effectiveRange.from,
    to: effectiveRange.to,
  });
  const boundedPeriod = Boolean(effectiveRange.from || effectiveRange.to);

  /**
   * Annuaire des propriétaires.
   *
   * Admin : le roster complet (`GET /auth/users`, admin uniquement). Agent :
   * son propre nom seulement — l'API ne lui renvoie que SES affaires, et le
   * roster lui répondrait 403. Sans cette dérivation, chaque ligne d'un agent
   * afficherait « Commercial #12 » au lieu de son nom.
   */
  const owners = useMemo<Array<Pick<TeamUser, 'id' | 'name'>>>(() => {
    if (admin) return adminOwners;
    return user?.id ? [{ id: user.id, name: user.name || `Commercial #${user.id}` }] : [];
  }, [admin, adminOwners, user?.id, user?.name]);

  const resetFilters = () => {
    setSearch('');
    setStatusFilter('');
    setOwnerFilter('');
  };

  const changeSort = (column: AffaireSortKey) => {
    if (sort === column) {
      setDirection((current) => (current === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSort(column);
    setDirection('desc');
  };

  const refreshStats = useCallback(() => {
    api.deals
      .stats(statsParams)
      .then(setStats)
      .catch(() => {
        // Le bandeau principal couvre déjà un échec de chargement ; un
        // rafraîchissement de statistiques raté ne doit pas masquer la liste.
      });
  }, [statsParams]);

  /**
   * Changement de statut optimiste, partagé par le kanban (bouton ET drop) et
   * la liste. En cas d'échec, SEULE la ligne concernée revient à son état
   * précédent, et l'écran explique précisément pourquoi.
   */
  const applyStatus = useCallback(
    async (deal: Affaire, nextStatus: string) => {
      if (normalizeAffaireStatus(deal.status) === nextStatus) return;
      const previousStatus = deal.status;
      const previousSignedAt = deal.signedAt;
      const label = affaireDealLabel(deal);
      const next = normalizeAffaireStatus(nextStatus);

      setDeals((prev) =>
        prev.map((candidate) =>
          candidate.id === deal.id
            ? {
                ...candidate,
                status: next,
                signedAt:
                  next === 'signe' && !candidate.signedAt
                    ? new Date().toISOString()
                    : candidate.signedAt,
              }
            : candidate,
        ),
      );

      try {
        await api.deals.update(deal.id, { status: next });
        setActionError(null);
        setMoveRetry(null);
        toast(`« ${label} » → ${DEAL_STATUSES[next]?.label ?? next}`, 'success');
        refreshStats();
      } catch (err) {
        setDeals((prev) =>
          prev.map((candidate) =>
            candidate.id === deal.id
              ? { ...candidate, status: previousStatus, signedAt: previousSignedAt }
              : candidate,
          ),
        );
        const message = affairesMoveErrorMessage(label, next, err);
        setActionError(message);
        setMoveRetry({ deal: { ...deal, status: previousStatus }, status: next });
        toast(message, 'error');
      }
    },
    [refreshStats, toast],
  );

  /**
   * Quick win UX : « Perdu » est une décision commerciale, pas un simple
   * changement de colonne. On demande confirmation ; les autres statuts
   * restent optimistes pour ne pas ralentir le kanban.
   */
  const requestStatusChange = (deal: Affaire, nextStatus: string) => {
    if (
      normalizeAffaireStatus(nextStatus) === 'perdu' &&
      normalizeAffaireStatus(deal.status) !== 'perdu'
    ) {
      setLostTarget({ deal, status: nextStatus });
      return;
    }
    void applyStatus(deal, nextStatus);
  };

  const openCreate = () => {
    setPickedContact(null);
    setForm({ amount: '', siteType: 'vitrine_simple', status: 'en_cours' });
    setFormError('');
    setShowCreate(true);
  };

  // Depuis la fiche prospect : « Nouvelle affaire » arrive avec le contact
  // déjà choisi, sans ressaisie ni risque de créer l'affaire sur un homonyme.
  useEffect(() => {
    const prefill = (location.state as { createForContact?: PickedContact } | null)?.createForContact;
    if (!prefill || createPrefillHandled.current) return;
    createPrefillHandled.current = true;
    setPickedContact(prefill);
    setForm({ amount: '', siteType: 'vitrine_simple', status: 'en_cours' });
    setFormError('');
    setShowCreate(true);
  }, [location.state]);

  const openEdit = (deal: Affaire) => {
    setEditForm({
      amount: deal.amount != null ? String(deal.amount) : '',
      siteType: deal.siteType || 'vitrine_simple',
      status: normalizeAffaireStatus(deal.status),
    });
    setEditError('');
    setEditingDeal(deal);
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    try {
      if (!pickedContact) {
        setFormError('Sélectionnez un prospect');
        return;
      }
      await api.deals.create({
        contactId: pickedContact.id,
        amount: Number(form.amount),
        siteType: form.siteType,
        status: form.status,
      });
      setShowCreate(false);
      setPickedContact(null);
      setForm({ amount: '', siteType: 'vitrine_simple', status: 'en_cours' });
      void loadData();
      toast('Affaire créée', 'success');
    } catch (err: any) {
      toast('Erreur lors de la création de l’affaire', 'error');
      setFormError(err?.message || 'Erreur lors de la création');
    }
  };

  const handleEditSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingDeal) return;
    const amount = editForm.amount === '' ? null : Number(editForm.amount);
    if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) {
      setEditError('Le montant doit être un nombre positif');
      return;
    }
    try {
      await api.deals.update(editingDeal.id, {
        amount,
        siteType: editForm.siteType,
        status: editForm.status,
      });
      setEditingDeal(null);
      void loadData();
      toast('Affaire modifiée', 'success');
    } catch (err: any) {
      setEditError(err?.message || 'Erreur lors de la modification');
    }
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.deals.delete(deleteTarget.id);
      await loadData();
      toast('Affaire supprimée', 'success');
    } catch (err) {
      toast('Erreur lors de la suppression de l’affaire', 'error');
      throw err;
    }
  };

  /* ---- Rendu ---- */

  // Un manager n'a pas de périmètre commercial : il est renvoyé vers son
  // espace, comme la garde des routes le fait pour les autres écrans scopés.
  if (manager) {
    return <Navigate to={MANAGER_HOME_PATH} replace />;
  }

  const hasData = deals.length > 0 || stats !== null;
  const viewState = affairesViewState(loading, hasData, loadError);
  const updatedAt = affairesUpdatedLabel(lastLoadedAt);
  const emptyMessage = affairesEmptyMessage(activeFilters, boundedPeriod);

  if (viewState === 'loading') {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Chargement...</p>
      </div>
    );
  }

  if (viewState === 'error') {
    return (
      <div className="space-y-6">
        <DateRangePicker value={range} preset={rangePreset} onChange={onRangeChange} />
        <ErrorState
          title="Impossible de charger les affaires"
          description={`${loadError ?? 'La liste des affaires n’a pas pu être chargée.'}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          }`}
          onRetry={() => void loadData()}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Affaires"
        subtitle="Le portefeuille commercial : montants, statuts et signatures. Le suivi par étape de prospection reste sur la fiche Prospect."
        actions={
          <>
            <Segmented
              value={view}
              onChange={setView}
              ariaLabel="Vue des affaires"
              options={[
                { value: 'liste', label: 'Liste' },
                { value: 'kanban', label: 'Kanban' },
              ]}
            />
            <Button onClick={openCreate}>
              <Plus className="mr-1 h-4 w-4" /> Nouvelle affaire
            </Button>
          </>
        }
      />

      <DateRangePicker
        value={range}
        preset={rangePreset}
        onChange={onRangeChange}
        className="rounded-lg border border-border bg-muted/20 p-3"
      />

      {/* Un rafraîchissement raté conserve les lignes déjà affichées. */}
      {loadError && (
        <ErrorState
          variant="inline"
          title="Impossible d’actualiser les affaires"
          description={`${loadError}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          }`}
          onRetry={() => void loadData()}
        />
      )}

      {/* Déplacement refusé : message explicite + reprise. */}
      {actionError && (
        <ErrorState
          variant="inline"
          title="Changement de statut non enregistré"
          description={actionError}
          retryLabel="Réessayer le changement"
          onRetry={
            moveRetry
              ? () => {
                  const retry = moveRetry;
                  setMoveRetry(null);
                  setActionError(null);
                  void applyStatus(retry.deal, retry.status);
                }
              : undefined
          }
        />
      )}

      <AffairesStatsCards stats={stats} />

      {truncated && (
        <p className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          Seules les {AFFAIRES_MAX_FETCH.toLocaleString('fr-FR')} affaires les plus récentes sont
          chargées, sur {availableTotal.toLocaleString('fr-FR')} au total. Affinez la recherche ou
          la période : les filtres portent sur cette fenêtre.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Rechercher une affaire"
            placeholder="Rechercher un contact, une ville, un numéro…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="pl-9"
          />
        </div>
        <Select
          aria-label="Filtrer par statut"
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value)}
          className="w-40"
        >
          <option value="">Tous les statuts</option>
          {AFFAIRES_STATUS_ORDER.map((status) => (
            <option key={status} value={status}>
              {DEAL_STATUSES[status]?.label ?? status}
            </option>
          ))}
        </Select>
        {admin && (
          <Select
            aria-label="Filtrer par propriétaire"
            value={ownerFilter}
            onChange={(event) => setOwnerFilter(event.target.value)}
            className="w-52"
          >
            <option value="">Tous les propriétaires</option>
            <option value="none">Non attribuées</option>
            {owners.map((owner) => (
              <option key={owner.id} value={String(owner.id)}>
                {owner.name}
              </option>
            ))}
          </Select>
        )}
        {activeFilters > 0 && (
          <Button variant="ghost" onClick={resetFilters}>
            Réinitialiser les filtres
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <p>
          {filteredDeals.length.toLocaleString('fr-FR')} affaire
          {filteredDeals.length > 1 ? 's' : ''} affichée{filteredDeals.length > 1 ? 's' : ''}
          {availableTotal > 0 ? ` sur ${availableTotal.toLocaleString('fr-FR')} au total` : ''}
          {view === 'liste' && paginated.totalPages > 1
            ? ` · page ${paginated.page} / ${paginated.totalPages}`
            : ''}
        </p>
        {truncated && <p>Fenêtre limitée aux {AFFAIRES_MAX_FETCH.toLocaleString('fr-FR')} plus récentes.</p>}
      </div>

      {view === 'kanban' ? (
        <AffairesKanbanView
          deals={filteredDeals}
          owners={owners}
          onMove={requestStatusChange}
          onDragStart={(deal) => setDraggedDeal(deal)}
          onDragEnd={() => {
            setDraggedDeal(null);
            setDragOverStatus(null);
          }}
          onDragOver={(status) => setDragOverStatus(status)}
          onDragLeave={() => setDragOverStatus(null)}
          onDrop={(status) => {
            const dragged = draggedDeal;
            setDragOverStatus(null);
            setDraggedDeal(null);
            if (dragged) requestStatusChange(dragged, status);
          }}
          draggingId={draggedDeal?.id ?? null}
          dragOverStatus={dragOverStatus}
        />
      ) : (
        <>
          <AffairesListView
            deals={paginated.rows}
            owners={owners}
            isAdmin={admin}
            sort={sort}
            direction={direction}
            onSort={changeSort}
            onStatusChange={requestStatusChange}
            onEdit={openEdit}
            onDelete={(deal) => setDeleteTarget(deal)}
            onLines={(deal) => setLinesDeal(deal)}
            emptyMessage={emptyMessage}
          />
          <Pagination
            page={paginated.page}
            totalPages={paginated.totalPages}
            onPageChange={setPage}
          />
        </>
      )}

      {/* Création */}
      <Dialog open={showCreate} onClose={() => setShowCreate(false)}>
        <DialogHeader>
          <DialogTitle>Nouvelle affaire</DialogTitle>
        </DialogHeader>
        {formError && (
          <div className="mt-3 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {formError}
          </div>
        )}
        <form onSubmit={handleCreate} className="mt-4 space-y-4">
          <div>
            <label htmlFor="affaire-contact" className="text-sm font-medium">
              Contact *
            </label>
            <div className="mt-1">
              <ContactPicker id="affaire-contact" value={pickedContact} onChange={setPickedContact} required />
            </div>
          </div>
          <div>
            <label htmlFor="affaire-amount" className="text-sm font-medium">
              Montant (€) *
            </label>
            <Input
              id="affaire-amount"
              type="number"
              min="0"
              step="0.01"
              value={form.amount}
              onChange={(event) => setForm({ ...form, amount: event.target.value })}
              required
              className="mt-1"
              placeholder="0.00"
            />
          </div>
          <div>
            <label htmlFor="affaire-site" className="text-sm font-medium">
              Type de site *
            </label>
            <Select
              id="affaire-site"
              value={form.siteType}
              onChange={(event) => setForm({ ...form, siteType: event.target.value })}
              required
              className="mt-1"
            >
              {Object.entries(AFFAIRES_SITE_TYPES).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="affaire-status" className="text-sm font-medium">
              Statut *
            </label>
            <Select
              id="affaire-status"
              value={form.status}
              onChange={(event) => setForm({ ...form, status: event.target.value })}
              required
              className="mt-1"
            >
              {AFFAIRES_STATUS_ORDER.map((status) => (
                <option key={status} value={status}>
                  {DEAL_STATUSES[status]?.label ?? status}
                </option>
              ))}
            </Select>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowCreate(false)}>
              Annuler
            </Button>
            <Button type="submit">Créer l’affaire</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Édition */}
      <Dialog open={editingDeal !== null} onClose={() => setEditingDeal(null)}>
        <DialogHeader>
          <DialogTitle>
            Modifier l’affaire — {editingDeal ? affaireDealLabel(editingDeal) : ''}
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={handleEditSave} className="mt-4 space-y-4">
          <div>
            <label htmlFor="edit-affaire-amount" className="text-sm font-medium">
              Montant (€)
            </label>
            <Input
              id="edit-affaire-amount"
              type="number"
              min="0"
              step="0.01"
              value={editForm.amount}
              onChange={(event) => setEditForm({ ...editForm, amount: event.target.value })}
              className="mt-1"
              placeholder="0.00"
            />
          </div>
          <div>
            <label htmlFor="edit-affaire-site" className="text-sm font-medium">
              Type de site
            </label>
            <Select
              id="edit-affaire-site"
              value={editForm.siteType}
              onChange={(event) => setEditForm({ ...editForm, siteType: event.target.value })}
              className="mt-1"
            >
              {Object.entries(AFFAIRES_SITE_TYPES).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="edit-affaire-status" className="text-sm font-medium">
              Statut
            </label>
            <Select
              id="edit-affaire-status"
              value={editForm.status}
              onChange={(event) => setEditForm({ ...editForm, status: event.target.value })}
              className="mt-1"
            >
              {AFFAIRES_STATUS_ORDER.map((status) => (
                <option key={status} value={status}>
                  {DEAL_STATUSES[status]?.label ?? status}
                </option>
              ))}
            </Select>
          </div>
          {editError && <p className="text-sm text-destructive">{editError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditingDeal(null)}>
              Annuler
            </Button>
            <Button type="submit">Enregistrer</Button>
          </DialogFooter>
        </form>
      </Dialog>

      <DealLinesDialog
        open={linesDeal !== null}
        dealId={linesDeal?.id ?? null}
        dealLabel={linesDeal ? affaireDealLabel(linesDeal) : ''}
        onClose={() => setLinesDeal(null)}
        onChanged={() => void loadData()}
      />

      <ConfirmDialog
        open={lostTarget !== null}
        title="Marquer cette affaire comme perdue ?"
        description={
          lostTarget
            ? `« ${affaireDealLabel(lostTarget.deal)} » passera en « Perdu ». L'action est enregistrée dans l'historique ; vous pourrez revenir en arrière en changeant le statut.`
            : undefined
        }
        confirmLabel="Marquer perdue"
        destructive
        onConfirm={() => {
          const target = lostTarget;
          setLostTarget(null);
          return target ? applyStatus(target.deal, target.status) : undefined;
        }}
        onClose={() => setLostTarget(null)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Supprimer cette affaire ?"
        description={
          deleteTarget
            ? `« ${affaireDealLabel(deleteTarget)} » (${dealAmountLabel(deleteTarget.amount)}) sera définitivement supprimée.`
            : undefined
        }
        confirmLabel="Supprimer"
        destructive
        onConfirm={doDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
