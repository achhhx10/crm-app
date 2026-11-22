import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  DollarSign,
  ListChecks,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  isTimeoutError,
  readDealTransitionError,
  type DealEvent,
  type DealState,
  type FollowUpSummaryItem,
  type TeamUser,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { canAccessAdmin } from '../lib/permissions';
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
import { Badge } from '../components/ui/badge';
import { Skeleton } from '../components/ui/skeleton';
import { FOCUS_RING } from '../components/ui/focus';
import { useToast } from '../components/ui/toast';
import { formatDate } from '../lib/utils';
import {
  OPEN_VENTE_STAGES,
  VENTE_STAGE_ORDER,
  isTerminalVenteStage,
  isVenteStage,
  venteStageColor,
  venteStageLabel,
  type VenteStage,
} from '../lib/vocabulary';

/* ------------------------------------------------------------------ *
 * Modèle
 * ------------------------------------------------------------------ */

/**
 * Une VENTE est un `deal` : c'est le même objet et la même table. L'écran
 * `/affaires` est la seule porte d'entrée de ce module ; `/deals` et
 * `/pipeline` ne sont plus que des redirections pour les signets.
 *
 * `contactStage` est l'ÉTAPE commerciale réelle du prospect lié
 * (`contacts.stage`). `status` ne décrit que l'état de la vente
 * (`en_cours`, `signe`, `perdu`) : les deux ne doivent jamais être confondus.
 */
export interface Affaire {
  id: number;
  contactId: number | null;
  amount: number | null;
  siteType: string | null;
  status: string | null;
  contactStage?: string | null;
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

/**
 * Prochaine action commerciale suggérée par l'étape. Une relance réellement
 * programmée (`calls.next_step`) prend le pas quand elle existe : ce repli
 * évite une carte muette sur les ventes sans relance planifiée.
 */
export const VENTE_NEXT_ACTION: Record<VenteStage, string> = {
  identifie: 'Qualifier le prospect',
  contacte: 'Obtenir un rendez-vous',
  interesse: 'Programmer le rendez-vous',
  rdv_programme: 'Préparer le rendez-vous',
  proposition_envoyee: 'Relancer la proposition',
  signe: 'Lancer la production',
  perdu: 'Archiver et passer à la suivante',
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
    return serverMessage || `Le chargement des ventes a échoué (HTTP ${error.status}).`;
  }
  if (isTimeoutError(error)) {
    return 'Le serveur n’a pas répondu à temps. Vérifiez votre connexion puis réessayez.';
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.';
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Le chargement des ventes a échoué.';
}

/**
 * Message explicite d'un changement d'étape refusé (drop ou bouton).
 * Il nomme la vente, l'étape visée et la cause, puis dit que l'état précédent
 * a été restauré — un simple « erreur » laisserait croire que le changement
 * est passé.
 */
export function affairesMoveErrorMessage(
  dealLabel: string,
  targetStage: string,
  error: unknown,
): string {
  const target = venteStageLabel(targetStage);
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
  return `« ${dealLabel} » n’a pas pu passer à « ${target} » : ${cause}. L’étape précédente a été restaurée.`;
}

export type AffairesViewState = 'loading' | 'error' | 'empty' | 'content';

/** L'ERREUR prime sur le VIDE : une panne ne s'écrit jamais « Aucune vente ». */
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
 * Montant d'une vente en euros, TOUJOURS avec deux décimales.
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
 * Étapes de la vente
 * ------------------------------------------------------------------ */

export function normalizeAffaireStatus(status: string | null | undefined): AffaireStatus {
  return status === 'signe' || status === 'perdu' ? status : 'en_cours';
}

/**
 * ÉTAPE réelle d'une vente.
 *
 * Le statut terminal de la vente est prioritaire : signée/perdue ne doit pas
 * être masquée par l'étape encore ouverte du prospect. Pour une vente en cours,
 * l'étape du prospect (`contactStage`) est la vérité ; une étape inconnue ou
 * terminale retombe sur « Identifié », qui est aussi la valeur par défaut de
 * l'API.
 */
export function affaireStage(deal: Affaire): VenteStage {
  const status = normalizeAffaireStatus(deal.status);
  if (status !== 'en_cours') return status;
  if (isVenteStage(deal.contactStage) && !isTerminalVenteStage(deal.contactStage)) {
    return deal.contactStage;
  }
  return 'identifie';
}

/* ------------------------------------------------------------------ *
 * Actions de STATUT — dérivées de l'état, jamais d'un sélecteur libre
 * ------------------------------------------------------------------ */

/**
 * Événements autorisés par l'état de la vente.
 *
 * C'est le miroir UI de `allowedDealEvents` (serveur/domaine) : seul
 * `en_cours` peut évoluer. `signe` et `perdu` sont terminaux, donc la liste
 * est vide — pas de réouverture, pas de retour en arrière.
 */
export function dealStatusActions(status: string | null | undefined): DealEvent[] {
  return normalizeAffaireStatus(status) === 'en_cours' ? ['sign', 'lose'] : [];
}

/** Libellé court d'un événement, pour les boutons et les messages d'erreur. */
export function dealEventLabel(event: DealEvent): string {
  return event === 'sign' ? 'Signer' : 'Marquer perdue';
}

/** Libellé d'un état de vente (distinct du libellé d'étape). */
export function dealStateLabel(state: DealState | string | null | undefined): string {
  return state === 'signe' ? 'Signée' : state === 'perdu' ? 'Perdue' : 'En cours';
}

/** « Signer ou marquer perdue » / « aucune (vente terminée) ». */
export function dealAllowedEventsLabel(events: readonly DealEvent[]): string {
  if (events.length === 0) return 'aucune (vente terminée)';
  return events.map((event) => dealEventLabel(event)).join(' ou ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

export interface AffaireStatusActions {
  /** La vente est encore ouverte : des actions de statut existent. */
  open: boolean;
  canSign: boolean;
  canLose: boolean;
  /** `null` quand Signer est disponible ; sinon la raison lisible. */
  signBlockedReason: string | null;
}

/**
 * Actions RÉELLEMENT proposables pour une vente.
 *
 * `canClose` vient du droit de conclure (`can_close` + capacité `close_deal`).
 * Quand il vaut `false`, Signer est DÉSACTIVÉ (pas masqué) : l'utilisateur
 * voit l'action et comprend pourquoi elle est bloquée. Perdre n'exige pas ce
 * droit (le serveur ne le demande que pour `sign`).
 */
export function affaireStatusActions(
  status: string | null | undefined,
  canClose: boolean,
): AffaireStatusActions {
  const open = normalizeAffaireStatus(status) === 'en_cours';
  return {
    open,
    canSign: open && canClose,
    canLose: open,
    signBlockedReason:
      open && !canClose
        ? 'Le droit de conclure (can_close et capacité close_deal) ne vous est pas accordé.'
        : null,
  };
}

/**
 * Message d'un refus de transition (403/409).
 *
 * Le serveur fournit `current` et `allowedEvents` : on les emploie pour dire
 * l'état réel et les actions possibles, au lieu d'un « erreur » muet. Un 409
 * est un changement d'état concurrent, pas une panne : le message le dit et
 * annonce la resynchronisation.
 */
export function affaireTransitionErrorMessage(dealLabel: string, error: unknown): string {
  const failure = readDealTransitionError(error);
  if (failure) {
    if (failure.code === 'close_deal_required') {
      return `« ${dealLabel} » n’a pas pu être signée : le droit de conclure (can_close) ne vous est pas accordé. État actuel : « ${dealStateLabel(
        failure.current,
      )} ». Actions autorisées par l’état : ${dealAllowedEventsLabel(failure.allowedEvents)}. Aucune modification n’a été enregistrée.`;
    }
    if (failure.code === 'not_found') {
      return `« ${dealLabel} » n’existe plus ou ne vous appartient plus. La liste a été actualisée.`;
    }
    if (error instanceof ApiError && error.status === 409) {
      return `Cette vente a changé d’état. « ${dealLabel} » est désormais « ${dealStateLabel(
        failure.current,
      )} ». Actions possibles : ${dealAllowedEventsLabel(
        failure.allowedEvents,
      )}. La liste a été actualisée : relisez la vente avant de réessayer.`;
    }
  }
  if (error instanceof TypeError) {
    return `« ${dealLabel} » n’a pas pu changer d’état : connexion au serveur impossible. Aucune modification n’a été enregistrée.`;
  }
  if (isTimeoutError(error)) {
    return `« ${dealLabel} » n’a pas pu changer d’état : le serveur n’a pas répondu à temps. Vérifiez le résultat avant de réessayer.`;
  }
  if (error instanceof ApiError && error.status === 429) {
    return `« ${dealLabel} » n’a pas pu changer d’état : trop de requêtes. Patientez quelques secondes puis réessayez.`;
  }
  if (error instanceof ApiError && error.status === 403) {
    return `« ${dealLabel} » n’a pas pu changer d’état : vos droits ne permettent pas cette action. Aucune modification n’a été enregistrée.`;
  }
  if (error instanceof ApiError && error.status >= 500) {
    return `« ${dealLabel} » n’a pas pu changer d’état : le serveur a rencontré une erreur. Réessayez plus tard.`;
  }
  return `« ${dealLabel} » n’a pas pu changer d’état : le serveur a refusé l’action. Aucune modification n’a été enregistrée.`;
}

/**
 * Clé d'idempotence d'une confirmation. Elle rend un double envoi inoffensif
 * (même clé = rejeu, pas deux transitions). `crypto.randomUUID` n'existe pas
 * dans tous les contextes de test : le repli reste unique par appel.
 */
export function newDealTransitionKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `deal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Étape suivante dans le parcours, ou `null` après « Vente perdue ». */
export function nextVenteStage(stage: VenteStage): VenteStage | null {
  const index = VENTE_STAGE_ORDER.indexOf(stage);
  if (index < 0 || index >= VENTE_STAGE_ORDER.length - 1) return null;
  return VENTE_STAGE_ORDER[index + 1];
}

/** Teinte de colonne Kanban : repère d'étape, jamais un fond plein. */
const STAGE_COLUMN_SURFACE: Record<VenteStage, { edge: string; header: string }> = {
  identifie: { edge: 'border-t-stage-1', header: 'bg-stage-1/25' },
  contacte: { edge: 'border-t-stage-2', header: 'bg-stage-2/25' },
  interesse: { edge: 'border-t-stage-3', header: 'bg-stage-3/25' },
  rdv_programme: { edge: 'border-t-stage-4', header: 'bg-stage-4/25' },
  proposition_envoyee: { edge: 'border-t-stage-5', header: 'bg-stage-5/25' },
  signe: { edge: 'border-t-stage-6', header: 'bg-stage-6/25' },
  perdu: { edge: 'border-t-stage-7', header: 'bg-stage-7/25' },
};

/**
 * Étape de réouverture — CONSERVÉE pour les contrats historiques uniquement.
 *
 * @deprecated L'UI ne propose PLUS de réouverture : `signe` et `perdu` sont
 * terminaux côté serveur (409 sur toute transition inverse). Aucun écran ne
 * doit appeler ce helper pour construire une action.
 */
export function reopenVenteStage(deal: Affaire): VenteStage {
  if (isVenteStage(deal.contactStage) && !isTerminalVenteStage(deal.contactStage)) {
    return deal.contactStage;
  }
  return 'identifie';
}

export function groupAffairesByStage(deals: Affaire[]): Record<VenteStage, Affaire[]> {
  const grouped = Object.fromEntries(
    VENTE_STAGE_ORDER.map((stage) => [stage, [] as Affaire[]]),
  ) as Record<VenteStage, Affaire[]>;
  for (const deal of deals) grouped[affaireStage(deal)].push(deal);
  return grouped;
}

export interface AffaireStageTotal {
  count: number;
  amount: number;
}

export function ventesStageTotals(deals: Affaire[]): Record<VenteStage, AffaireStageTotal> {
  const totals = Object.fromEntries(
    VENTE_STAGE_ORDER.map((stage) => [stage, { count: 0, amount: 0 }]),
  ) as Record<VenteStage, AffaireStageTotal>;
  for (const deal of deals) {
    const bucket = totals[affaireStage(deal)];
    bucket.count += 1;
    if (typeof deal.amount === 'number' && Number.isFinite(deal.amount)) bucket.amount += deal.amount;
  }
  return totals;
}

/* ------------------------------------------------------------------ *
 * Filtres, tri, pagination — purs et testables
 * ------------------------------------------------------------------ */

export interface AffaireFilterState {
  search: string;
  /** '' = toutes, sinon une étape (`identifie` … `perdu`). */
  stage: string;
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

function matchesSearch(deal: Affaire, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = normalizeSearchText(
    [deal.contactName ?? '', deal.contactCity ?? '', `#${deal.id}`, String(deal.id)].join(' '),
  );
  return terms.every((term) => haystack.includes(term));
}

/**
 * Applique recherche, étape, propriétaire et période de CRÉATION.
 *
 * La période est comparée en jour local (pas en UTC) : une vente créée le
 * 1er à 00 h 30 à Genève ne doit pas basculer au 31 du mois précédent.
 */
export function filterAffaires(deals: Affaire[], filters: AffaireFilterState): Affaire[] {
  const terms = normalizeSearchText(filters.search).split(/\s+/).filter(Boolean);
  return deals.filter((deal) => {
    if (!matchesSearch(deal, terms)) return false;
    if (filters.stage && affaireStage(deal) !== filters.stage) return false;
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

/** @deprecated Conservé pour les contrats historiques ; l'écran groupe par ÉTAPE. */
export function groupAffairesByStatus(deals: Affaire[]): Record<AffaireStatus, Affaire[]> {
  const grouped: Record<AffaireStatus, Affaire[]> = { en_cours: [], signe: [], perdu: [] };
  for (const deal of deals) grouped[normalizeAffaireStatus(deal.status)].push(deal);
  return grouped;
}

export interface AffaireStatusTotal {
  count: number;
  amount: number;
}

/** @deprecated Conservé pour les contrats historiques ; voir `ventesStageTotals`. */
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
 * Filtres « actionnables » : recherche, étape, propriétaire.
 *
 * La PÉRIODE n'en fait pas partie : elle est toujours active (preset « Ce
 * mois » par défaut) et « Réinitialiser les filtres » ne la change pas.
 */
export function countActiveAffaireFilters(filters: AffaireFilterState): number {
  let count = 0;
  if (filters.search.trim()) count += 1;
  if (filters.stage) count += 1;
  if (filters.owner) count += 1;
  return count;
}

/**
 * Message d'un tableau vide. Trois causes, trois phrases : des filtres
 * actionnables, une période bornée, ou réellement aucune vente. Dire
 * « aucun résultat » dans les trois cas ferait passer une période trop étroite
 * pour un portefeuille vide.
 */
export function affairesEmptyMessage(activeFilterCount: number, boundedPeriod: boolean): string {
  if (activeFilterCount > 0) return 'Aucune vente ne correspond aux filtres.';
  if (boundedPeriod) {
    return 'Aucune vente sur cette période. Choisissez « Tout » pour voir tout le portefeuille.';
  }
  return 'Aucune vente pour le moment. Créez la première avec « Nouvelle vente ».';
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
  return deal.contactName || `Vente #${deal.id}`;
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
 * étape ne verrait que la page courante — c'est-à-dire un mensonge. Le plafond
 * est affiché à l'écran dès qu'il est atteint.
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
 * Statistiques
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
    { title: 'Total ventes', value: String(stats?.total ?? 0), icon: DollarSign },
    { title: 'Ventes signées', value: String(stats?.signed ?? 0), icon: TrendingUp },
    { title: 'Chiffre d’affaires total', value: formatDealAmount(stats?.totalRevenue ?? 0), icon: DollarSign },
    { title: 'CA signé sur la période', value: formatDealAmount(stats?.periodRevenue ?? 0), icon: DollarSign },
    { title: 'Taux de signature', value: `${stats?.closingRate ?? 0}%`, icon: TrendingUp },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-5">
      {cards.map(({ title, value, icon: Icon }) => (
        <Card key={title}>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">{title}</CardTitle>
            <Icon aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-kpi font-semibold tabular-nums">{value}</div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Vue Liste (desktop)
 * ------------------------------------------------------------------ */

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
        className={`-my-2 inline-flex min-h-9 items-center gap-1 text-left font-medium text-muted-foreground transition-colors hover:text-foreground ${FOCUS_RING}`}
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
  onMove: (deal: Affaire, stage: VenteStage) => void;
  onEdit: (deal: Affaire) => void;
  onDelete: (deal: Affaire) => void;
  onLines: (deal: Affaire) => void;
  /** Droit de conclure ; `false` désactive l'action « Signer » de chaque ligne. */
  canClose?: boolean;
  emptyMessage?: string;
}

export function AffairesListView({
  deals,
  owners,
  isAdmin,
  sort,
  direction,
  onSort,
  onMove,
  onEdit,
  onDelete,
  onLines,
  canClose = true,
  emptyMessage = 'Aucune vente trouvée.',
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
        <Table caption="Ventes, avec montant, type de site, étape, statut, propriétaire et dates de création et de signature.">
          <TableHeader>
            <TableRow>
              <TableHead>Contact</TableHead>
              <SortableHead label="Montant" column="amount" sort={sort} direction={direction} onSort={onSort} />
              <TableHead>Type de site</TableHead>
              <TableHead>Étape</TableHead>
              <TableHead>Propriétaire</TableHead>
              <SortableHead label="Création" column="createdAt" sort={sort} direction={direction} onSort={onSort} />
              <SortableHead label="Signature" column="signedAt" sort={sort} direction={direction} onSort={onSort} />
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deals.map((deal) => {
              const label = affaireDealLabel(deal);
              const status = normalizeAffaireStatus(deal.status);
              const actions = affaireStatusActions(status, canClose);
              return (
                <TableRow key={deal.id} data-tour="deal-card">
                  <TableCell className="font-medium">
                    {deal.contactId ? (
                      <Link to={`/contacts/${deal.contactId}`} className={`hover:underline ${FOCUS_RING} rounded-sm`}>
                        {label}
                      </Link>
                    ) : (
                      label
                    )}
                    {deal.contactCity && (
                      <span className="block text-xs text-muted-foreground">{deal.contactCity}</span>
                    )}
                  </TableCell>
                  <TableCell className="tabular-nums">{dealAmountLabel(deal.amount)}</TableCell>
                  <TableCell>{affaireSiteTypeLabel(deal.siteType)}</TableCell>
                  <TableCell data-deal-status={status}>
                    {actions.open ? (
                      // Le sélecteur ne contient QUE les étapes ouvertes :
                      // signer/perdre passent par une confirmation, jamais par
                      // un choix d'étape terminale.
                      <Select
                        aria-label={`Étape de « ${label} »`}
                        value={affaireStage(deal)}
                        onChange={(event) => onMove(deal, event.target.value as VenteStage)}
                        className="w-48 text-xs"
                      >
                        {OPEN_VENTE_STAGES.map((stage) => (
                          <option key={stage} value={stage}>
                            {venteStageLabel(stage)}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <span className="text-xs font-medium">{venteStageLabel(affaireStage(deal))}</span>
                    )}
                    <span className="mt-1 block">
                      <DealStatusBadge status={deal.status} />
                    </span>
                  </TableCell>
                  <TableCell className="text-sm">{affaireOwnerLabel(deal.assignedTo, owners)}</TableCell>
                  <TableCell>{formatDate(deal.createdAt)}</TableCell>
                  <TableCell>{deal.signedAt ? formatDate(deal.signedAt) : '—'}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      {actions.open && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={actions.signBlockedReason ?? 'Signer la vente'}
                            aria-label={`Signer « ${label} »`}
                            onClick={() => onMove(deal, 'signe')}
                            disabled={!actions.canSign}
                          >
                            <Check aria-hidden="true" className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Marquer la vente comme perdue"
                            aria-label={`Marquer perdue « ${label} »`}
                            onClick={() => onMove(deal, 'perdu')}
                          >
                            <X aria-hidden="true" className="h-3.5 w-3.5 text-destructive" />
                          </Button>
                        </>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        title="Lignes du devis"
                        aria-label={`Lignes du devis de « ${label} »`}
                        onClick={() => onLines(deal)}
                      >
                        <ListChecks aria-hidden="true" className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title="Modifier"
                        aria-label={`Modifier « ${label} »`}
                        data-tour="deal-open"
                        onClick={() => {
                          window.dispatchEvent(
                            new CustomEvent('onboarding:event', { detail: { key: 'deal-open' } }),
                          );
                          onEdit(deal);
                        }}
                      >
                        <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
                      </Button>
                      {isAdmin && (
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Supprimer"
                          aria-label={`Supprimer « ${label} »`}
                          onClick={() => onDelete(deal)}
                        >
                          <Trash2 aria-hidden="true" className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * Carte de vente
 * ------------------------------------------------------------------ */

export interface VenteCardProps {
  deal: Affaire;
  owners: ReadonlyArray<Pick<TeamUser, 'id' | 'name'>>;
  followUp?: FollowUpSummaryItem | null;
  onMove: (deal: Affaire, stage: VenteStage) => void;
  onEdit?: (deal: Affaire) => void;
  /**
   * Droit de conclure. `false` DÉSACTIVE « Signer » (le bouton reste visible
   * avec sa raison) ; `true`/absent laisse le serveur trancher au dernier
   * moment — l'UI n'est jamais l'autorité.
   */
  canClose?: boolean;
  draggable?: boolean;
  dragging?: boolean;
  onDragStart?: (event: React.DragEvent<HTMLElement>) => void;
  onDragEnd?: () => void;
}

function stageBadge(stage: VenteStage) {
  return (
    <Badge
      variant="outline"
      title={`Étape de la vente : ${venteStageLabel(stage)}`}
      className={`border-transparent ${venteStageColor(stage)}`}
    >
      {venteStageLabel(stage)}
    </Badge>
  );
}

export function VenteCard({
  deal,
  owners,
  followUp,
  onMove,
  onEdit,
  canClose = true,
  draggable = false,
  dragging = false,
  onDragStart,
  onDragEnd,
}: VenteCardProps) {
  const label = affaireDealLabel(deal);
  const stage = affaireStage(deal);
  const status = normalizeAffaireStatus(deal.status);
  const actions = affaireStatusActions(status, canClose);
  // Une vente terminée n'a AUCUNE action de statut : pas de « Rouvrir », pas
  // de retour en arrière. L'étape terminale est un fait, pas un bouton.
  const primaryTarget = actions.open ? nextVenteStage(stage) : null;
  const nextAction = followUp?.nextStep
    ? `Relance : ${followUp.nextStep}`
    : `Prochaine action : ${VENTE_NEXT_ACTION[stage]}`;

  return (
    <article
      data-deal-id={deal.id}
      data-deal-status={status}
      data-stage={stage}
      draggable={draggable}
      aria-label={`Vente ${label} — ${dealAmountLabel(deal.amount)}, étape ${venteStageLabel(stage)}, statut ${dealStateLabel(status)}`}
      onDragStart={
        draggable
          ? (event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', String(deal.id));
              onDragStart?.(event);
            }
          : undefined
      }
      onDragEnd={draggable ? onDragEnd : undefined}
      className={`rounded-lg border border-border/70 bg-card p-card text-card-foreground shadow-card transition-[box-shadow,border-color,opacity] duration-200 hover:shadow-card-hover ${
        draggable ? 'cursor-grab active:cursor-grabbing' : ''
      } ${dragging ? 'opacity-50' : ''}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {deal.contactId ? (
            <Link
              to={`/contacts/${deal.contactId}`}
              className={`block truncate rounded-sm text-sm font-medium hover:underline ${FOCUS_RING}`}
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
        <p className="shrink-0 text-sm font-semibold tabular-nums">{dealAmountLabel(deal.amount)}</p>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1">
        {stageBadge(stage)}
        {normalizeAffaireStatus(deal.status) === 'en_cours' && (
          <DealStatusBadge status={deal.status} />
        )}
      </div>

      <p className="mt-2 text-xs text-muted-foreground">
        {affaireOwnerLabel(deal.assignedTo, owners)}
        {' · '}
        {affaireSiteTypeLabel(deal.siteType)}
      </p>

      <p className="mt-1 text-xs">
        <span className="text-muted-foreground">{nextAction}</span>
        {followUp?.nextStepAt ? (
          <>
            {' · '}
            <span className={followUp.overdue ? 'font-semibold text-destructive' : ''}>
              {followUp.overdue ? 'en retard depuis le ' : 'pour le '}
              {formatDate(followUp.nextStepAt)}
            </span>
          </>
        ) : null}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-1">
        {primaryTarget && (
          <Button
            size="sm"
            className="min-h-11"
            aria-label={`Faire avancer « ${label} » vers ${venteStageLabel(primaryTarget)}`}
            onClick={() => onMove(deal, primaryTarget)}
          >
            <ChevronRight aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
            Avancer · {venteStageLabel(primaryTarget)}
          </Button>
        )}
        {actions.open && (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            aria-label={`Signer « ${label} »`}
            onClick={() => onMove(deal, 'signe')}
            disabled={!actions.canSign}
            title={actions.signBlockedReason ?? undefined}
          >
            <Check aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
            Signer
          </Button>
        )}
        {actions.open && (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            aria-label={`Marquer perdue « ${label} »`}
            onClick={() => onMove(deal, 'perdu')}
          >
            <X aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
            Marquer perdue
          </Button>
        )}
        {!actions.open && (
          <p className="text-xs text-muted-foreground">
            Vente {dealStateLabel(status).toLowerCase()} · aucune action de statut.
          </p>
        )}
        {onEdit && (
          <Button
            variant="ghost"
            size="icon"
            title="Modifier"
            aria-label={`Modifier « ${label} »`}
            data-tour="deal-open"
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent('onboarding:event', { detail: { key: 'deal-open' } }),
              );
              onEdit(deal);
            }}
          >
            <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    </article>
  );
}

/* ------------------------------------------------------------------ *
 * Confirmation d'une transition terminale (signer / perdre)
 * ------------------------------------------------------------------ */

export interface DealTransitionDialogProps {
  open: boolean;
  deal: Affaire | null;
  event: DealEvent;
  /** Droit de conclure ; `false` désactive le bouton de signature. */
  canClose: boolean;
  onConfirm: (reason: string | null) => Promise<unknown> | unknown;
  onClose: () => void;
}

/**
 * Confirmation des deux SEULES décisions de statut irréversibles.
 *
 * Elle rappelle l'entreprise et le montant (on ne signe pas un identifiant),
 * laisse un motif facultatif, et n'offre aucune annulation : `signe` et
 * `perdu` sont terminaux côté serveur. Quand le droit de conclure manque, le
 * bouton est DÉSACTIVÉ avec la raison — l'utilisateur n'est pas renvoyé vers
 * une erreur après coup.
 */
export function DealTransitionDialog({
  open,
  deal,
  event,
  canClose,
  onConfirm,
  onClose,
}: DealTransitionDialogProps) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const signing = event === 'sign';
  const blocked = signing && !canClose;
  const label = deal ? affaireDealLabel(deal) : '';
  const current = deal ? dealStateLabel(normalizeAffaireStatus(deal.status)) : '—';

  // Une nouvelle ouverture repart d'un motif vide : rien ne fuit d'une vente
  // à l'autre (le dialogue n'est pas démonté entre deux confirmations).
  useEffect(() => {
    if (open) setReason('');
  }, [open, deal?.id, event]);

  if (!open || !deal) return null;

  const confirm = async () => {
    if (blocked) return;
    setBusy(true);
    try {
      await onConfirm(reason.trim() ? reason.trim() : null);
    } catch {
      /* le parent a déjà affiché le bandeau et le toast */
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      aria-label={signing ? 'Signer la vente' : 'Marquer la vente comme perdue'}
    >
      <DialogHeader>
        <DialogTitle>
          {signing ? 'Signer cette vente ?' : 'Marquer cette vente comme perdue ?'}
        </DialogTitle>
      </DialogHeader>

      <div className="mt-3 space-y-3 text-sm">
        <div className="rounded-md border border-border bg-muted/40 px-3 py-2">
          <p className="font-medium">{label}</p>
          <p className="text-muted-foreground">{dealAmountLabel(deal.amount)}</p>
        </div>

        <p>
          État actuel : <span className="font-medium">« {current} »</span>
          {' → '}
          <span className="font-medium">« {signing ? 'Signée' : 'Perdue'} »</span>
        </p>

        <p className="text-muted-foreground">
          Cette décision est définitive : une vente terminée ne peut plus être rouverte ni
          annulée.
        </p>

        {blocked && (
          <p role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-destructive">
            Le droit de conclure (can_close et capacité close_deal) ne vous est pas accordé.
            Demandez-le à un administrateur ou marquez la vente comme perdue.
          </p>
        )}

        <div>
          <label htmlFor="deal-transition-reason" className="text-sm font-medium">
            Motif (optionnel)
          </label>
          <textarea
            id="deal-transition-reason"
            className="mt-1 min-h-[80px] w-full rounded-md border border-input bg-background p-2 text-sm"
            placeholder={
              signing
                ? 'Référence du devis, conditions particulières…'
                : 'Raison de la perte (prix, délai, concurrent…)'
            }
            value={reason}
            maxLength={2_000}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Le motif est enregistré dans l’historique de la vente.
          </p>
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
          Annuler
        </Button>
        <Button
          type="button"
          variant={signing ? 'default' : 'destructive'}
          onClick={() => void confirm()}
          disabled={busy || blocked}
          title={blocked ? 'Droit de conclure non accordé' : undefined}
        >
          {busy ? 'Enregistrement…' : signing ? 'Signer la vente' : 'Marquer perdue'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ *
 * Kanban desktop — les SEPT étapes réelles, pas trois macro-statuts
 * ------------------------------------------------------------------ */

export interface AffairesKanbanViewProps {
  deals: Affaire[];
  owners: ReadonlyArray<Pick<TeamUser, 'id' | 'name'>>;
  followUpsByContact?: Readonly<Record<number, FollowUpSummaryItem>>;
  onMove: (deal: Affaire, stage: VenteStage) => void;
  onEdit?: (deal: Affaire) => void;
  /** Droit de conclure transmis aux cartes (désactive « Signer »). */
  canClose?: boolean;
  onDragStart?: (deal: Affaire) => void;
  onDragEnd?: () => void;
  onDragOver?: (stage: VenteStage) => void;
  onDragLeave?: () => void;
  onDrop?: (stage: VenteStage) => void;
  draggingId?: number | null;
  dragOverStage?: string | null;
}

/**
 * Tableau des VENTES par ÉTAPE réelle.
 *
 * Accessibilité : la carte est un `article`, le nom du contact un `Link`, et
 * les boutons d'action sont ses FRÈRES. Aucun `<button>` n'est imbriqué dans
 * un lien cliquable. Le glisser-déposer est un confort : chaque transition est
 * aussi un bouton de 44 px.
 */
export function AffairesKanbanView({
  deals,
  owners,
  followUpsByContact = {},
  onMove,
  onEdit,
  canClose = true,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  draggingId = null,
  dragOverStage = null,
}: AffairesKanbanViewProps) {
  const grouped = groupAffairesByStage(deals);
  const totals = ventesStageTotals(deals);

  return (
    <div className="flex gap-4 overflow-x-auto pb-4">
      {VENTE_STAGE_ORDER.map((stage) => {
        const columnDeals = grouped[stage];
        const columnTotal = totals[stage];
        const isDragOver = dragOverStage === stage;
        const label = venteStageLabel(stage);

        return (
          <section
            key={stage}
            aria-label={`Étape ${label}`}
            className={`min-w-[260px] flex-1 rounded-card border border-t-2 bg-card shadow-card transition-colors ${STAGE_COLUMN_SURFACE[stage].edge} ${
              isDragOver ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'border-x border-b border-border'
            }`}
            onDragOver={
              onDragOver
                ? (event) => {
                    event.preventDefault();
                    onDragOver(stage);
                  }
                : undefined
            }
            onDragLeave={onDragLeave}
            onDrop={
              onDrop
                ? (event) => {
                    event.preventDefault();
                    onDrop(stage);
                  }
                : undefined
            }
          >
            <header className={`flex items-start justify-between gap-2 border-b px-4 py-3 ${STAGE_COLUMN_SURFACE[stage].header}`}>
              <div className="min-w-0">
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                  <span
                    aria-hidden="true"
                    className={`h-2.5 w-2.5 shrink-0 rounded-full ${venteStageColor(stage)}`}
                  />
                  {label}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {columnTotal.count} vente{columnTotal.count > 1 ? 's' : ''} ·{' '}
                  {formatDealAmount(columnTotal.amount)}
                </p>
              </div>
              <Badge variant="secondary" aria-label={`${columnTotal.count} vente(s)`}>
                {columnTotal.count}
              </Badge>
            </header>

            <div className="max-h-[560px] space-y-2 overflow-y-auto p-3">
              {columnDeals.map((deal) => (
                <VenteCard
                  key={deal.id}
                  deal={deal}
                  owners={owners}
                  followUp={deal.contactId ? followUpsByContact[deal.contactId] : null}
                  onMove={onMove}
                  onEdit={onEdit}
                  canClose={canClose}
                  // Une carte terminale n'est pas déplaçable : le serveur
                  // refuserait toute réouverture (409), l'UI ne doit pas
                  // laisser croire le contraire.
                  draggable={normalizeAffaireStatus(deal.status) === 'en_cours'}
                  dragging={draggingId === deal.id}
                  onDragStart={() => onDragStart?.(deal)}
                  onDragEnd={onDragEnd}
                />
              ))}

              {columnDeals.length === 0 && (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  Aucune vente à cette étape.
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
 * Mobile — cartes empilées par étape, jamais de kanban horizontal
 * ------------------------------------------------------------------ */

export interface AffairesMobileViewProps {
  deals: Affaire[];
  owners: ReadonlyArray<Pick<TeamUser, 'id' | 'name'>>;
  followUpsByContact?: Readonly<Record<number, FollowUpSummaryItem>>;
  onMove: (deal: Affaire, stage: VenteStage) => void;
  onEdit?: (deal: Affaire) => void;
  /** Droit de conclure transmis aux cartes (désactive « Signer »). */
  canClose?: boolean;
}

export function AffairesMobileView({
  deals,
  owners,
  followUpsByContact = {},
  onMove,
  onEdit,
  canClose = true,
}: AffairesMobileViewProps) {
  const grouped = groupAffairesByStage(deals);
  const totals = ventesStageTotals(deals);

  return (
    <div className="space-y-6 md:hidden">
      {VENTE_STAGE_ORDER.map((stage) => {
        const rows = grouped[stage];
        if (rows.length === 0) return null;
        return (
          <section key={stage} aria-label={`Étape ${venteStageLabel(stage)}`} className="space-y-2">
            <header className="flex items-center justify-between gap-2 border-b pb-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold">
                <span
                  aria-hidden="true"
                  className={`h-2.5 w-2.5 rounded-full ${venteStageColor(stage)}`}
                />
                {venteStageLabel(stage)}
              </h2>
              <p className="text-xs text-muted-foreground">
                {totals[stage].count} vente{totals[stage].count > 1 ? 's' : ''} ·{' '}
                {formatDealAmount(totals[stage].amount)}
              </p>
            </header>
            <div className="space-y-2">
              {rows.map((deal) => (
                <VenteCard
                  key={deal.id}
                  deal={deal}
                  owners={owners}
                  followUp={deal.contactId ? followUpsByContact[deal.contactId] : null}
                  onMove={onMove}
                  onEdit={onEdit}
                  canClose={canClose}
                />
              ))}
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
 * Squelette de chargement
 * ------------------------------------------------------------------ */

function VentesSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Chargement des ventes">
      <div className="space-y-2 px-1">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-5">
        {Array.from({ length: 5 }, (_, index) => (
          <Skeleton key={index} variant="card" className="h-24" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Skeleton className="h-11" />
        <Skeleton className="h-11" />
        <Skeleton className="h-11" />
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="space-y-2 rounded-lg border border-border bg-card p-card">
            <Skeleton className="h-4 w-24" />
            <Skeleton variant="row" />
            <Skeleton variant="row" />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Détection mobile (pour ne pas rendre 1 000 cartes cachées en desktop)
 * ------------------------------------------------------------------ */

function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 767px)');
    const update = () => setIsMobile(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return isMobile;
}

/* ------------------------------------------------------------------ *
 * Page
 * ------------------------------------------------------------------ */

/**
 * Annulation d'un simple DÉPLACEMENT D'ÉTAPE (contacts.stage).
 *
 * Les transitions de statut (signer/perdre) n'y figurent volontairement pas :
 * elles sont terminales, confirmées et irréversibles — aucun undo n'est offert.
 */
interface MoveSnapshot {
  dealId: number;
  contactId: number | null;
  label: string;
  fromStage: VenteStage;
  toStage: VenteStage;
  previousContactStage: string | null;
  expiresAt: number;
}

export function AffairesPage() {
  const { user } = useAuth();
  const admin = canAccessAdmin(user);
  const { toast } = useToast();
  const location = useLocation();
  const createPrefillHandled = useRef(false);
  const isMobile = useIsMobile();

  const [deals, setDeals] = useState<Affaire[]>([]);
  const [stats, setStats] = useState<AffaireStats | null>(null);
  const [adminOwners, setAdminOwners] = useState<Array<Pick<TeamUser, 'id' | 'name'>>>([]);
  const [followUps, setFollowUps] = useState<Record<number, FollowUpSummaryItem>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [moveRetry, setMoveRetry] = useState<{ deal: Affaire; stage: VenteStage } | null>(null);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const [availableTotal, setAvailableTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);

  const [search, setSearch] = useState('');
  const [stageFilter, setStageFilter] = useState('');
  const [ownerFilter, setOwnerFilter] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<AffaireSortKey>('createdAt');
  const [direction, setDirection] = useState<SortDirection>('desc');
  const [draggedDeal, setDraggedDeal] = useState<Affaire | null>(null);
  const [dragOverStage, setDragOverStage] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [editingDeal, setEditingDeal] = useState<Affaire | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Affaire | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<{ deal: Affaire; event: DealEvent } | null>(null);
  const [linesDeal, setLinesDeal] = useState<Affaire | null>(null);
  const [pickedContact, setPickedContact] = useState<PickedContact | null>(null);
  const [form, setForm] = useState({ amount: '', siteType: 'vitrine_simple' });
  /**
   * Droit de conclure, lu SANS bloquer l'écran.
   * - `null` : pas encore su / lecture impossible → on laisse cliquer et le
   *   serveur reste l'autorité (403 explicite si refus) ;
   * - `false` : Signer est désactivé avec sa raison.
   * L'admin est superutilisateur côté serveur : inutile de l'interroger.
   */
  const [trainingCanClose, setTrainingCanClose] = useState<boolean | null>(null);
  /** Un 403 close_deal_required rend le blocage certain, même si la lecture a échoué. */
  const [closeBlocked, setCloseBlocked] = useState(false);
  const [formError, setFormError] = useState('');
  const [editForm, setEditForm] = useState({ amount: '', siteType: 'vitrine_simple' });
  const [editError, setEditError] = useState('');

  /** Annulation de 5 s d'un simple changement d'étape (jamais d'un statut). */
  const [undo, setUndo] = useState<MoveSnapshot | null>(null);
  const [undoSeconds, setUndoSeconds] = useState(5);
  const [undoBusy, setUndoBusy] = useState(false);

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

  // Annulation : compte à rebours visible, nettoyé au démontage.
  useEffect(() => {
    if (!undo) return;
    setUndoSeconds(Math.max(1, Math.ceil((undo.expiresAt - Date.now()) / 1000)));
    const timer = window.setInterval(() => {
      const left = Math.ceil((undo.expiresAt - Date.now()) / 1000);
      if (left <= 0) {
        setUndo(null);
        setUndoSeconds(0);
      } else {
        setUndoSeconds(left);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [undo]);

  const loadData = useCallback(async () => {
    // Premier chargement ou reprise après erreur : squelette. Un
    // rafraîchissement avec des lignes déjà affichées ne les fait pas clignoter.
    if (deals.length === 0 && !stats) setLoading(true);
    try {
      const [loaded, contract, due] = await Promise.all([
        fetchAllAffaires((params) => api.deals.list(params)),
        api.deals.stats(statsParams),
        // Confort : la relance réellement programmée remplace l'action
        // suggérée par l'étape. Un échec de cet appel ne doit jamais masquer
        // les ventes : il est simplement ignoré.
        api.calls.due().catch(() => null),
      ]);
      setDeals(loaded.deals);
      setAvailableTotal(loaded.total);
      setTruncated(loaded.truncated);
      setStats(contract);
      if (due) {
        setFollowUps(
          Object.fromEntries(due.items.map((item) => [item.contactId, item])) as Record<
            number,
            FollowUpSummaryItem
          >,
        );
      }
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
    void loadData();
  }, [loadData]);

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

  /**
   * DROIT DE CONCLURE — lecture non bloquante.
   *
   * `/auth/me` n'expose pas `can_close` ; `training.me()` porte
   * `status.canCloseDeal` (flag + capacité + examens finaux). Un échec n'est
   * PAS un refus : on laisse `null` (le serveur tranchera au moment du clic),
   * pour ne jamais désactiver Signer à tort.
   */
  useEffect(() => {
    if (admin) {
      setTrainingCanClose(true);
      return;
    }
    if (api.isRateLimited()) return;
    let cancelled = false;
    api.training
      .me()
      .then((res) => {
        if (!cancelled) setTrainingCanClose(res.status.canCloseDeal === true);
      })
      .catch(() => {
        if (!cancelled) setTrainingCanClose(null);
      });
    return () => {
      cancelled = true;
    };
  }, [admin]);

  /** Seul un refus CERTAIN désactive Signer ; l'inconnu laisse le serveur juger. */
  const canCloseDeal = !closeBlocked && (admin || trainingCanClose !== false);

  // Un changement de filtre ou de tri repart de la première page : sinon on
  // peut rester sur une page 4 devenue vide et croire que tout a disparu.
  useEffect(() => {
    setPage(1);
  }, [
    search,
    stageFilter,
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
      stage: stageFilter,
      owner: ownerFilter,
      from: effectiveRange.from,
      to: effectiveRange.to,
    };
    return sortAffaires(filterAffaires(deals, filters), sort, direction);
  }, [deals, search, stageFilter, ownerFilter, effectiveRange.from, effectiveRange.to, sort, direction]);

  const paginated = useMemo(
    () => paginateAffaires(filteredDeals, page, AFFAIRES_PAGE_SIZE),
    [filteredDeals, page],
  );

  const activeFilters = countActiveAffaireFilters({
    search,
    stage: stageFilter,
    owner: ownerFilter,
    from: effectiveRange.from,
    to: effectiveRange.to,
  });
  const drawerFilterCount =
    (stageFilter ? 1 : 0) + (ownerFilter ? 1 : 0) + (rangePreset !== 'month' ? 1 : 0);
  const boundedPeriod = Boolean(effectiveRange.from || effectiveRange.to);

  /**
   * Annuaire des propriétaires.
   *
   * Admin : le roster complet (`GET /auth/users`, admin uniquement). Agent :
   * son propre nom seulement — l'API ne lui renvoie que SES ventes, et le
   * roster lui répondrait 403. Sans cette dérivation, chaque ligne d'un agent
   * afficherait « Commercial #12 » au lieu de son nom.
   */
  const owners = useMemo<Array<Pick<TeamUser, 'id' | 'name'>>>(() => {
    if (admin) return adminOwners;
    return user?.id ? [{ id: user.id, name: user.name || `Commercial #${user.id}` }] : [];
  }, [admin, adminOwners, user?.id, user?.name]);

  const resetFilters = () => {
    setSearch('');
    setStageFilter('');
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
   * Déplace une vente vers une étape OUVERTE (`contacts.stage`).
   *
   * Seul ce parcours est optimiste et annulable 5 s : il ne touche pas au
   * statut de la vente. Les étapes terminales passent EXCLUSIVEMENT par
   * `applyTransition` (machine serveur, confirmation, irréversible).
   */
  const applyStageMove = useCallback(
    async (deal: Affaire, targetStage: VenteStage) => {
      if (isTerminalVenteStage(targetStage)) return;
      const fromStage = affaireStage(deal);
      if (fromStage === targetStage) return;

      const label = affaireDealLabel(deal);
      if (!deal.contactId) {
        const message = `« ${label} » n’a pas de prospect lié : l’étape ne peut pas être enregistrée.`;
        setActionError(message);
        toast(message, 'error');
        return;
      }

      const previousContactStage = deal.contactStage ?? null;
      if (previousContactStage === targetStage) return;

      setDeals((prev) =>
        prev.map((candidate) =>
          candidate.id === deal.id ? { ...candidate, contactStage: targetStage } : candidate,
        ),
      );

      try {
        await api.contacts.update(deal.contactId, { stage: targetStage });
        setActionError(null);
        setMoveRetry(null);
        setUndo({
          dealId: deal.id,
          contactId: deal.contactId,
          label,
          fromStage,
          toStage: targetStage,
          previousContactStage,
          expiresAt: Date.now() + 5_000,
        });
        refreshStats();
      } catch (err) {
        setDeals((prev) =>
          prev.map((candidate) =>
            candidate.id === deal.id
              ? { ...candidate, contactStage: previousContactStage }
              : candidate,
          ),
        );
        const message = affairesMoveErrorMessage(label, targetStage, err);
        setActionError(message);
        setMoveRetry({ deal: { ...deal }, stage: targetStage });
        toast(message, 'error');
        // L'écriture a pu aboutir avant l'échec : on resynchronise.
        void loadData();
      }
    },
    [loadData, refreshStats, toast],
  );

  /**
   * TRANSITION DE STATUT — signer ou perdre, via la machine serveur.
   *
   * Aucune écriture optimiste : la confirmation attend la réponse. En cas de
   * 409 (état périmé / transition invalide), la vente locale prend l'état
   * `current` renvoyé puis la liste est rechargée : l'écran ne continue jamais
   * sur une représentation fausse. Un 403 `close_deal_required` désactive
   * durablement « Signer » avec sa raison.
   */
  const applyTransition = useCallback(
    async (deal: Affaire, event: DealEvent, reason: string | null): Promise<boolean> => {
      const label = affaireDealLabel(deal);
      const expectedFrom = normalizeAffaireStatus(deal.status);
      try {
        const result = await api.deals.transition(deal.id, {
          event,
          expectedFrom,
          reason: reason && reason.trim() ? reason.trim() : null,
          idempotencyKey: newDealTransitionKey(),
        });
        const nextStatus = normalizeAffaireStatus(result.deal.status);
        setDeals((prev) =>
          prev.map((candidate) =>
            candidate.id === deal.id
              ? {
                  ...candidate,
                  status: nextStatus,
                  signedAt: result.deal.signedAt ?? candidate.signedAt,
                  contactStage:
                    nextStatus === 'signe' ? 'signe' : nextStatus === 'perdu' ? 'perdu' : candidate.contactStage,
                }
              : candidate,
          ),
        );
        setActionError(null);
        setMoveRetry(null);
        // Une annulation d'étape encore affichée ne doit JAMAIS pouvoir
        // s'appliquer après une conclusion : elle resynchroniserait l'étape du
        // prospect à l'envers du statut terminal.
        setUndo(null);
        toast(
          event === 'sign' ? `Vente signée : « ${label} »` : `Vente perdue : « ${label} »`,
          'success',
        );
        refreshStats();
        return true;
      } catch (err) {
        const failure = readDealTransitionError(err);
        if (failure?.current) {
          setDeals((prev) =>
            prev.map((candidate) =>
              candidate.id === deal.id
                ? { ...candidate, status: normalizeAffaireStatus(failure.current) }
                : candidate,
            ),
          );
        }
        if (failure?.code === 'close_deal_required') setCloseBlocked(true);
        // Tout 409 est un conflit d'état : on relit la vente pour repartir de
        // la vérité serveur, pas de la copie locale périmée.
        if (err instanceof ApiError && err.status === 409) void loadData();
        const message = affaireTransitionErrorMessage(label, err);
        setActionError(message);
        setMoveRetry(null);
        toast(message, 'error');
        return false;
      }
    },
    [loadData, refreshStats, toast],
  );

  /**
   * Aiguillage des actions de la carte / du kanban.
   *
   * Une vente terminale n'a AUCUNE action : une tentative de drop est refusée
   * avec un message, jamais convertie en réouverture silencieuse. Les étapes
   * ouvertes restent immédiates ; signer/perdre ouvrent la confirmation.
   */
  const requestMove = (deal: Affaire, targetStage: VenteStage) => {
    const status = normalizeAffaireStatus(deal.status);
    if (status !== 'en_cours') {
      const message = `« ${affaireDealLabel(deal)} » est « ${dealStateLabel(
        status,
      )} » : une vente terminée ne peut plus changer d’état.`;
      setActionError(message);
      toast(message, 'error');
      return;
    }
    if (isTerminalVenteStage(targetStage)) {
      setConfirmTarget({ deal, event: targetStage === 'signe' ? 'sign' : 'lose' });
      return;
    }
    if (affaireStage(deal) === targetStage) return;
    void applyStageMove(deal, targetStage);
  };

  const runUndo = async () => {
    if (!undo || undoBusy) return;
    const snapshot = undo;
    // Garde-fou : une vente devenue terminale entre-temps ne se réouvre pas
    // par une annulation d'étape.
    const current = deals.find((candidate) => candidate.id === snapshot.dealId);
    if (current && normalizeAffaireStatus(current.status) !== 'en_cours') {
      setUndo(null);
      setActionError(null);
      return;
    }
    setUndoBusy(true);
    try {
      if (snapshot.contactId) {
        await api.contacts.update(snapshot.contactId, {
          stage: isVenteStage(snapshot.previousContactStage)
            ? snapshot.previousContactStage
            : 'identifie',
        });
      }
      setDeals((prev) =>
        prev.map((candidate) =>
          candidate.id === snapshot.dealId
            ? { ...candidate, contactStage: snapshot.previousContactStage }
            : candidate,
        ),
      );
      setUndo(null);
      setActionError(null);
      setMoveRetry(null);
      toast(`Annulation effectuée : « ${snapshot.label} » est revenue à « ${venteStageLabel(snapshot.fromStage)} »`, 'success');
      refreshStats();
    } catch (err) {
      const message = affairesMoveErrorMessage(snapshot.label, snapshot.fromStage, err);
      setActionError(message);
      toast(message, 'error');
      void loadData();
    } finally {
      setUndoBusy(false);
    }
  };

  const openCreate = () => {
    setPickedContact(null);
    setForm({ amount: '', siteType: 'vitrine_simple' });
    setFormError('');
    setShowCreate(true);
  };

  // Depuis la fiche prospect : « Nouvelle vente » arrive avec le contact
  // déjà choisi, sans ressaisie ni risque de créer la vente sur un homonyme.
  useEffect(() => {
    const prefill = (location.state as { createForContact?: PickedContact } | null)?.createForContact;
    if (!prefill || createPrefillHandled.current) return;
    createPrefillHandled.current = true;
    setPickedContact(prefill);
    setForm({ amount: '', siteType: 'vitrine_simple' });
    setFormError('');
    setShowCreate(true);
  }, [location.state]);

  const openEdit = (deal: Affaire) => {
    setEditForm({
      amount: deal.amount != null ? String(deal.amount) : '',
      siteType: deal.siteType || 'vitrine_simple',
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
        // Toute vente NAÎT en cours. Signer/perdre est une décision confirmée
        // sur la carte, pas un choix à la création.
        status: 'en_cours',
      });
      setShowCreate(false);
      setPickedContact(null);
      setForm({ amount: '', siteType: 'vitrine_simple' });
      void loadData();
      toast('Vente créée', 'success');
    } catch (err: any) {
      toast('Erreur lors de la création de la vente', 'error');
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
      });
      setEditingDeal(null);
      void loadData();
      toast('Vente modifiée', 'success');
    } catch (err: any) {
      setEditError(err?.message || 'Erreur lors de la modification');
    }
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.deals.delete(deleteTarget.id);
      await loadData();
      toast('Vente supprimée', 'success');
    } catch (err) {
      toast('Erreur lors de la suppression de la vente', 'error');
      throw err;
    }
  };

  /* ---- Rendu ---- */

  // MP-2 — un manager peut désormais tenir un portefeuille personnel et
  // conclure ses propres affaires : l'API des deals applique déjà la portée
  // « non-admin = ses deals ». Plus de redirection vers /manager ici.

  const hasData = deals.length > 0 || stats !== null;
  const viewState = affairesViewState(loading, hasData, loadError);
  const updatedAt = affairesUpdatedLabel(lastLoadedAt);
  const emptyMessage = affairesEmptyMessage(activeFilters, boundedPeriod);

  if (viewState === 'loading') {
    return <VentesSkeleton />;
  }

  if (viewState === 'error') {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Ventes"
          subtitle="Chaque vente, son étape réelle et la prochaine action."
        />
        <ErrorState
          title="Impossible de charger les ventes"
          description={`${loadError ?? 'La liste des ventes n’a pas pu être chargée.'}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          }`}
          onRetry={() => void loadData()}
        />
      </div>
    );
  }

  const showEmpty = filteredDeals.length === 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Ventes"
        subtitle="Chaque vente, son étape réelle et la prochaine action. Les changements d’étape sont annulables 5 secondes ; signer ou perdre est définitif après confirmation."
        actions={
          <>
            <div className="hidden md:block">
              <Segmented
                value={view}
                onChange={setView}
                ariaLabel="Vue des ventes"
                options={[
                  { value: 'liste', label: 'Liste' },
                  { value: 'kanban', label: 'Kanban' },
                ]}
              />
            </div>
            <Button onClick={openCreate} className="min-h-11">
              <Plus aria-hidden="true" className="mr-1 h-4 w-4" /> Nouvelle vente
            </Button>
          </>
        }
      />

      {/* Un rafraîchissement raté conserve les lignes déjà affichées. */}
      {loadError && (
        <ErrorState
          variant="inline"
          title="Impossible d’actualiser les ventes"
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
          title="Action non enregistrée"
          description={actionError}
          retryLabel="Réessayer le changement d’étape"
          onRetry={
            moveRetry
              ? () => {
                  const retry = moveRetry;
                  setMoveRetry(null);
                  setActionError(null);
                  void applyStageMove(retry.deal, retry.stage);
                }
              : undefined
          }
        />
      )}

      <AffairesStatsCards stats={stats} />

      {truncated && (
        <p className="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          Seules les {AFFAIRES_MAX_FETCH.toLocaleString('fr-FR')} ventes les plus récentes sont
          chargées, sur {availableTotal.toLocaleString('fr-FR')} au total. Affinez la recherche ou
          la période : les filtres portent sur cette fenêtre.
        </p>
      )}

      {/* Filtres desktop : recherche + les TROIS filtres visibles. */}
      <div className="hidden flex-wrap items-center gap-2 md:flex">
        <div className="relative min-w-[220px] flex-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Rechercher une vente"
            placeholder="Rechercher un contact, une ville, un numéro…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="pl-9"
          />
        </div>
        <Select
          aria-label="Filtrer par étape"
          value={stageFilter}
          onChange={(event) => setStageFilter(event.target.value)}
          className="w-52"
        >
          <option value="">Toutes les étapes</option>
          {VENTE_STAGE_ORDER.map((stage) => (
            <option key={stage} value={stage}>
              {venteStageLabel(stage)}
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
        <DateRangePicker
          value={range}
          preset={rangePreset}
          onChange={onRangeChange}
          className="rounded-md border border-border bg-muted/20 p-2"
        />
        {activeFilters > 0 && (
          <Button variant="ghost" onClick={resetFilters} className="min-h-11">
            Réinitialiser
          </Button>
        )}
      </div>

      {/* Filtres mobile : recherche visible, le reste en tiroir. */}
      <div className="flex items-center gap-2 md:hidden">
        <div className="relative min-w-0 flex-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Rechercher une vente"
            placeholder="Rechercher…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="pl-9"
          />
        </div>
        <Button
          variant="outline"
          className="min-h-11 shrink-0"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen(true)}
        >
          <SlidersHorizontal aria-hidden="true" className="mr-1 h-4 w-4" />
          Filtres
          {drawerFilterCount > 0 ? ` (${drawerFilterCount})` : ''}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <p>
          {filteredDeals.length.toLocaleString('fr-FR')} vente
          {filteredDeals.length > 1 ? 's' : ''} affichée{filteredDeals.length > 1 ? 's' : ''}
          {availableTotal > 0 ? ` sur ${availableTotal.toLocaleString('fr-FR')} au total` : ''}
          {view === 'liste' && paginated.totalPages > 1
            ? ` · page ${paginated.page} / ${paginated.totalPages}`
            : ''}
        </p>
        {truncated && <p>Fenêtre limitée aux {AFFAIRES_MAX_FETCH.toLocaleString('fr-FR')} plus récentes.</p>}
      </div>

      {showEmpty ? (
        <EmptyState
          icon={Search}
          title={emptyMessage}
          description={
            deals.length === 0
              ? 'Créez une vente depuis un prospect pour suivre son étape et son montant.'
              : 'Élargissez la période ou retirez un filtre pour retrouver vos ventes.'
          }
          action={
            deals.length === 0 ? (
              <Button onClick={openCreate} className="min-h-11">
                <Plus aria-hidden="true" className="mr-1 h-4 w-4" /> Nouvelle vente
              </Button>
            ) : activeFilters > 0 ? (
              <Button variant="outline" onClick={resetFilters} className="min-h-11">
                Réinitialiser les filtres
              </Button>
            ) : boundedPeriod ? (
              <Button
                variant="outline"
                onClick={() => onRangeChange({ from: '', to: '' }, 'all')}
                className="min-h-11"
              >
                Voir tout le portefeuille
              </Button>
            ) : undefined
          }
        />
      ) : isMobile ? (
        // Mobile : cartes empilées par étape, aucun kanban horizontal.
        <AffairesMobileView
          deals={filteredDeals}
          owners={owners}
          followUpsByContact={followUps}
          onMove={requestMove}
          onEdit={openEdit}
          canClose={canCloseDeal}
        />
      ) : (
        // Desktop : la vue choisie. Le `hidden md:block` évite un flash de
        // tableau pendant la première frame où `matchMedia` n'a pas répondu.
        <div className="hidden md:block" data-tour="deals-board">
          {view === 'kanban' ? (
            <AffairesKanbanView
              deals={filteredDeals}
              owners={owners}
              followUpsByContact={followUps}
              onMove={requestMove}
              onEdit={openEdit}
              canClose={canCloseDeal}
              onDragStart={(deal) => setDraggedDeal(deal)}
              onDragEnd={() => {
                setDraggedDeal(null);
                setDragOverStage(null);
              }}
              onDragOver={(stage) => setDragOverStage(stage)}
              onDragLeave={() => setDragOverStage(null)}
              onDrop={(stage) => {
                const dragged = draggedDeal;
                setDragOverStage(null);
                setDraggedDeal(null);
                if (dragged) requestMove(dragged, stage);
              }}
              draggingId={draggedDeal?.id ?? null}
              dragOverStage={dragOverStage}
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
                onMove={requestMove}
                onEdit={openEdit}
                onDelete={(deal) => setDeleteTarget(deal)}
                onLines={(deal) => setLinesDeal(deal)}
                canClose={canCloseDeal}
                emptyMessage={emptyMessage}
              />
              <Pagination
                page={paginated.page}
                totalPages={paginated.totalPages}
                onPageChange={setPage}
              />
            </>
          )}
        </div>
      )}

      {/* Annulation de 5 s d'un changement d'ÉTAPE uniquement. */}
      {undo && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="fixed inset-x-4 bottom-20 z-40 mx-auto flex max-w-md flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm shadow-card-hover md:bottom-4"
        >
          <p className="min-w-0 flex-1">
            <span className="font-medium">« {undo.label} »</span> → {venteStageLabel(undo.toStage)}.
            <span className="block text-xs text-muted-foreground">
              Annulation possible {undoSeconds} s
            </span>
          </p>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => void runUndo()}
            disabled={undoBusy}
          >
            <RotateCcw aria-hidden="true" className="mr-1 h-4 w-4" />
            {undoBusy ? 'Annulation…' : 'Annuler'}
          </Button>
        </div>
      )}

      {/* Création */}
      <Dialog open={showCreate} onClose={() => setShowCreate(false)}>
        <DialogHeader>
          <DialogTitle>Nouvelle vente</DialogTitle>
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
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            Toute vente démarre « En cours ». L’étape vient du prospect lié ; signer ou
            marquer perdue se fait depuis la carte, avec une confirmation — jamais par un
            sélecteur de statut libre.
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowCreate(false)}>
              Annuler
            </Button>
            <Button type="submit">Créer la vente</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Édition — le statut ne se modifie jamais ici : seules les transitions
          confirmées de la carte peuvent le changer. */}
      <Dialog open={editingDeal !== null} onClose={() => setEditingDeal(null)}>
        <DialogHeader>
          <DialogTitle>
            Modifier la vente — {editingDeal ? affaireDealLabel(editingDeal) : ''}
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

      {/* Confirmation réservée aux deux décisions métier irréversibles.
          Aucun undo : signer/perdre sont terminaux (décision produit). */}
      <DealTransitionDialog
        open={confirmTarget !== null}
        deal={confirmTarget?.deal ?? null}
        event={confirmTarget?.event ?? 'sign'}
        canClose={canCloseDeal}
        onConfirm={async (reason) => {
          const target = confirmTarget;
          if (!target) return;
          await applyTransition(target.deal, target.event, reason);
          setConfirmTarget(null);
        }}
        onClose={() => setConfirmTarget(null)}
      />

      {/* Tiroir de filtres mobile. */}
      <Dialog open={filtersOpen} onClose={() => setFiltersOpen(false)}>
        <DialogHeader>
          <DialogTitle>Filtres</DialogTitle>
        </DialogHeader>
        <div className="mt-4 space-y-4">
          <div>
            <p className="mb-1 text-sm font-medium">Période</p>
            <DateRangePicker value={range} preset={rangePreset} onChange={onRangeChange} />
          </div>
          <div>
            <label htmlFor="mobile-stage-filter" className="text-sm font-medium">
              Étape
            </label>
            <Select
              id="mobile-stage-filter"
              value={stageFilter}
              onChange={(event) => setStageFilter(event.target.value)}
              className="mt-1"
            >
              <option value="">Toutes les étapes</option>
              {VENTE_STAGE_ORDER.map((stage) => (
                <option key={stage} value={stage}>
                  {venteStageLabel(stage)}
                </option>
              ))}
            </Select>
          </div>
          {admin && (
            <div>
              <label htmlFor="mobile-owner-filter" className="text-sm font-medium">
                Propriétaire
              </label>
              <Select
                id="mobile-owner-filter"
                value={ownerFilter}
                onChange={(event) => setOwnerFilter(event.target.value)}
                className="mt-1"
              >
                <option value="">Tous les propriétaires</option>
                <option value="none">Non attribuées</option>
                {owners.map((owner) => (
                  <option key={owner.id} value={String(owner.id)}>
                    {owner.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              resetFilters();
              setFiltersOpen(false);
            }}
          >
            Réinitialiser
          </Button>
          <Button type="button" onClick={() => setFiltersOpen(false)}>
            Afficher les ventes
          </Button>
        </DialogFooter>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Supprimer cette vente ?"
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
