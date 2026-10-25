/**
 * Modèle PUR de la recherche globale (⌘K / Ctrl+K).
 *
 * Ce fichier ne rend rien et ne touche ni au DOM ni au réseau : il décide
 * seulement de ce qui est cherchable, de la façon dont un résultat est
 * présenté et de la navigation clavier. `CommandPalette.tsx` l'alimente avec
 * les projections existantes de l'API ; les tests peuvent donc vérifier les
 * permissions, le filtrage et le debounce sans navigateur.
 */
import { SCRIPT_KIND_LABELS } from '../../lib/api';
import { navigationForRole, type CanonicalRole } from '../../lib/permissions';
import { DEAL_STATUSES } from '../ui/status-badges';

/** Délai entre la dernière frappe et la requête réseau. */
export const SEARCH_DEBOUNCE_MS = 250;

/** Nombre maximum de résultats affichés par catégorie. */
export const RESULTS_PER_CATEGORY = 5;

/** En dessous de deux caractères, aucune requête de données n'est lancée. */
export const MIN_SEARCH_LENGTH = 2;

export type SearchCategory = 'page' | 'contact' | 'deal' | 'offer' | 'script';

export const SEARCH_CATEGORY_LABELS: Record<SearchCategory, string> = {
  page: 'Pages',
  contact: 'Prospects',
  deal: 'Affaires',
  offer: 'Offres',
  script: 'Argumentaires',
};

/** Ordre d'affichage : d'abord la navigation, puis les objets métier. */
export const SEARCH_CATEGORY_ORDER: readonly SearchCategory[] = [
  'page',
  'contact',
  'deal',
  'offer',
  'script',
] as const;

export interface PaletteItem {
  /** Identifiant stable et unique, préfixé par la catégorie. */
  id: string;
  category: SearchCategory;
  title: string;
  /** Ligne secondaire : ville, montant, section, langue… */
  detail?: string;
  /** Destination interne (jamais une URL fournie par le serveur). */
  to: string;
  /** Texte additionnel indexé côté client (nom de contact, corps d'argumentaire…). */
  keywords: string;
}

export interface PaletteGroup {
  category: SearchCategory;
  label: string;
  items: PaletteItem[];
}

export interface PaletteContact {
  id: number;
  businessName?: string | null;
  contactName?: string | null;
  city?: string | null;
  phone?: string | null;
}

export interface PaletteDeal {
  id: number;
  contactId?: number | null;
  contactName?: string | null;
  contactCity?: string | null;
  amount?: number | null;
  status?: string | null;
}

export interface PaletteOffer {
  id: number;
  name: string;
  description?: string | null;
  unitPrice: number;
  currency?: string | null;
  active?: boolean;
}

export interface PaletteScript {
  id: number;
  title: string;
  body?: string | null;
  kind?: string | null;
  language?: string | null;
  active?: boolean;
  stage?: string | null;
  objection?: string | null;
}

/**
 * Sources réellement interrogeables pour un rôle.
 *
 * - manager : `/manager/contacts` est déjà scopé département/pays ; les
 *   affaires et le catalogue ne font pas partie de son périmètre commercial.
 * - agent : prospects, affaires et offres (le serveur ne renvoie que SON
 *   portefeuille et SES affaires).
 * - admin : tout, plus les argumentaires (écran admin).
 */
export type PaletteSearchSource =
  | 'contacts'
  | 'manager-contacts'
  | 'deals'
  | 'offers'
  | 'scripts';

export function searchPlanForRole(role: CanonicalRole | null): PaletteSearchSource[] {
  if (role === 'manager') return ['manager-contacts'];
  if (role === 'agent') return ['contacts', 'deals', 'offers'];
  if (role === 'admin') return ['contacts', 'deals', 'offers', 'scripts'];
  return [];
}

/**
 * Une requête de données ne part qu'à partir de deux caractères utiles.
 * (Un espace seul, ou un accent seul, ne doit pas déclencher de réseau.)
 */
export function shouldSearch(query: string): boolean {
  return normalizeSearch(query).length >= MIN_SEARCH_LENGTH;
}

/** Normalise accents, casse et espaces pour un filtrage tolérant. */
export function normalizeSearch(value: string): string {
  return value
    .replace(/œ/gi, 'oe')
    .replace(/æ/gi, 'ae')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Tous les mots de la requête doivent apparaître dans les champs.
 * « acme lyon » trouve « Acme » à Lyon, sans dépendre de l'ordre.
 */
export function matchesQuery(
  fields: ReadonlyArray<string | number | null | undefined>,
  query: string,
): boolean {
  const normalized = normalizeSearch(query);
  if (!normalized) return true;
  const haystack = normalizeSearch(fields.filter((field) => field !== null && field !== undefined).join(' '));
  return normalized.split(' ').every((token) => haystack.includes(token));
}

/** Filtre puis plafonne une catégorie à `limit` résultats. */
export function filterItems(
  items: readonly PaletteItem[],
  query: string,
  limit = RESULTS_PER_CATEGORY,
): PaletteItem[] {
  return items
    .filter((item) => matchesQuery([item.title, item.detail, item.keywords, item.to], query))
    .slice(0, limit);
}

/** Regroupe les résultats dans l'ordre des catégories, en omettant les vides. */
export function groupItems(
  items: readonly PaletteItem[],
  query: string,
  limit = RESULTS_PER_CATEGORY,
): PaletteGroup[] {
  return SEARCH_CATEGORY_ORDER.flatMap((category) => {
    const matches = filterItems(
      items.filter((item) => item.category === category),
      query,
      limit,
    );
    return matches.length > 0
      ? [{ category, label: SEARCH_CATEGORY_LABELS[category], items: matches }]
      : [];
  });
}

/** Toutes les pages du rôle courant, depuis l'unique NAV_MATRIX. */
export function buildPageItems(role: CanonicalRole | null): PaletteItem[] {
  return navigationForRole(role ? { role } : null).map((entry) => ({
    id: `page:${entry.key}`,
    category: 'page' as const,
    title: entry.label,
    detail: entry.section,
    to: entry.to,
    keywords: [entry.label, entry.section, entry.title, entry.to].filter(Boolean).join(' '),
  }));
}

function contactTitle(contact: PaletteContact): string {
  return contact.businessName?.trim() || contact.contactName?.trim() || 'Prospect sans nom';
}

/** Prospects : nom, ville et téléphone — les trois repères d'un appel. */
export function buildContactItems(contacts: readonly PaletteContact[]): PaletteItem[] {
  return contacts.map((contact) => {
    const title = contactTitle(contact);
    const detail = [
      contact.contactName && contact.contactName !== title ? contact.contactName : null,
      contact.city,
      contact.phone,
    ]
      .filter(Boolean)
      .join(' · ');

    return {
      id: `contact:${contact.id}`,
      category: 'contact' as const,
      title,
      detail: detail || undefined,
      to: `/contacts/${contact.id}`,
      keywords: [contact.businessName, contact.contactName, contact.city, contact.phone]
        .filter(Boolean)
        .join(' '),
    };
  });
}

/** Montant lisible, même quand il est absent (jamais un faux zéro). */
export function formatPaletteAmount(
  amount: number | null | undefined,
  currency = 'EUR',
): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return 'Montant non renseigné';
  try {
    return new Intl.NumberFormat('fr-FR', {
      style: 'currency',
      currency: currency || 'EUR',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency || 'EUR'}`;
  }
}

/** Affaires : le contact en titre, le montant et l'état en second. */
export function buildDealItems(deals: readonly PaletteDeal[]): PaletteItem[] {
  return deals.map((deal) => {
    const statusLabel = deal.status ? DEAL_STATUSES[deal.status]?.label ?? deal.status : null;
    const title = deal.contactName?.trim() || 'Affaire sans contact';
    const detail = [formatPaletteAmount(deal.amount), statusLabel, deal.contactCity]
      .filter(Boolean)
      .join(' · ');

    return {
      id: `deal:${deal.id}`,
      category: 'deal' as const,
      title,
      detail,
      to: '/affaires',
      keywords: [
        deal.contactName,
        deal.contactCity,
        deal.status,
        statusLabel,
        formatPaletteAmount(deal.amount),
        deal.amount,
      ]
        .filter(Boolean)
        .join(' '),
    };
  });
}

function offerTarget(role: CanonicalRole | null): string {
  if (role === 'admin') return '/admin/catalogue';
  if (role === 'manager') return '/manager';
  return '/affaires';
}

/** Offres du catalogue : nom, prix et disponibilité. */
export function buildOfferItems(
  offers: readonly PaletteOffer[],
  role: CanonicalRole | null,
): PaletteItem[] {
  const to = offerTarget(role);
  return offers.map((offer) => {
    const price = formatPaletteAmount(offer.unitPrice, offer.currency || 'EUR');
    const detail = [price, offer.active === false ? 'Inactive' : null].filter(Boolean).join(' · ');

    return {
      id: `offer:${offer.id}`,
      category: 'offer' as const,
      title: offer.name,
      detail,
      to,
      keywords: [offer.name, offer.description, price].filter(Boolean).join(' '),
    };
  });
}

/** Argumentaires : titre, type, langue et corps indexés. */
export function buildScriptItems(scripts: readonly PaletteScript[]): PaletteItem[] {
  return scripts.map((script) => {
    const kindLabel = script.kind
      ? SCRIPT_KIND_LABELS[script.kind as keyof typeof SCRIPT_KIND_LABELS] ?? script.kind
      : null;
    const detail = [
      kindLabel,
      script.language ? script.language.toUpperCase() : null,
      script.active === false ? 'Inactif' : null,
    ]
      .filter(Boolean)
      .join(' · ');

    return {
      id: `script:${script.id}`,
      category: 'script' as const,
      title: script.title,
      detail: detail || undefined,
      to: '/admin/scripts',
      keywords: [
        script.title,
        script.body,
        kindLabel,
        script.language,
        script.stage,
        script.objection,
      ]
        .filter(Boolean)
        .join(' '),
    };
  });
}

/** Identifiant DOM stable pour `aria-activedescendant` / `aria-selected`. */
export function optionId(item: Pick<PaletteItem, 'id'>): string {
  return `command-palette-option-${item.id.replace(/[^a-zA-Z0-9_-]+/g, '-')}`;
}

/** Navigation circulaire ↑/↓. */
export function nextActiveIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  const next = (current + delta) % total;
  return next < 0 ? next + total : next;
}

export interface PaletteKeyEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: EventTarget | null;
}

/** ⌘K sur macOS, Ctrl+K ailleurs (les deux sont acceptés partout). */
export function isPaletteShortcut(event: PaletteKeyEvent): boolean {
  return event.key.toLowerCase() === 'k' && Boolean(event.metaKey || event.ctrlKey) && !event.altKey;
}

/** Un champ de saisie garde `/` pour lui : il ne doit jamais ouvrir la palette. */
export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as { tagName?: string; isContentEditable?: boolean };
  if (element.isContentEditable) return true;
  return (
    typeof element.tagName === 'string' &&
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName.toUpperCase())
  );
}

/** `/` ouvre la palette uniquement hors champ de saisie et sans modificateur. */
export function shouldOpenPaletteOnSlash(event: PaletteKeyEvent): boolean {
  return (
    event.key === '/' &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !isEditableTarget(event.target)
  );
}

export interface DebouncedTask<T> {
  schedule(value: T, run: (value: T) => void): void;
  cancel(): void;
}

/**
 * Debounce réellement utilisé par la palette (250 ms par défaut).
 * Exposé séparément pour être testé avec de faux minuteurs, sans DOM.
 */
export function createDebouncedTask<T>(delay = SEARCH_DEBOUNCE_MS): DebouncedTask<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    schedule(value, run) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        run(value);
      }, delay);
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
