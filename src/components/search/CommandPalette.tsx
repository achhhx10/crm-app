import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Briefcase,
  Building2,
  Compass,
  Loader2,
  Package,
  Search,
  type LucideIcon,
} from 'lucide-react';
import { api, userFacingErrorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { roleOf, type CanonicalRole } from '../../lib/permissions';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { Dialog, DialogTitle } from '../ui/dialog';
import {
  MIN_SEARCH_LENGTH,
  RESULTS_PER_CATEGORY,
  SEARCH_DEBOUNCE_MS,
  buildContactItems,
  buildDealItems,
  buildOfferItems,
  buildPageItems,
  buildScriptItems,
  createDebouncedTask,
  groupItems,
  isPaletteShortcut,
  nextActiveIndex,
  normalizeSearch,
  optionId,
  searchPlanForRole,
  shouldOpenPaletteOnSlash,
  shouldSearch,
  type PaletteContact,
  type PaletteDeal,
  type PaletteGroup,
  type PaletteItem,
  type PaletteOffer,
  type PaletteScript,
  type SearchCategory,
} from './search-model';

const LISTBOX_ID = 'command-palette-listbox';

const CATEGORY_ICONS: Record<SearchCategory, LucideIcon> = {
  page: Compass,
  contact: Building2,
  deal: Briefcase,
  offer: Package,
  script: BookOpen,
};

type DataStatus = 'idle' | 'loading' | 'ready' | 'error';

interface DataState {
  /** Requête à laquelle correspondent ces résultats (comparaison normalisée). */
  query: string;
  status: DataStatus;
  items: PaletteItem[];
  errors: string[];
}

const IDLE_DATA: DataState = { query: '', status: 'idle', items: [], errors: [] };

interface CatalogCache {
  deals?: Promise<PaletteDeal[]>;
  offers?: Promise<PaletteOffer[]>;
  scripts?: Promise<PaletteScript[]>;
}

export interface PaletteBodyProps {
  query: string;
  groups: PaletteGroup[];
  status: DataStatus;
  errors: string[];
  activeIndex: number;
  onSelect: (item: PaletteItem) => void;
  onHover: (index: number) => void;
  onRetry: () => void;
  listboxId?: string;
}

function Key({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">
      {children}
    </kbd>
  );
}

/**
 * Corps de la palette, séparé du chargement et de l'authentification.
 * Il est purement présentationnel : les tests peuvent le rendre en SSR pour
 * vérifier le pattern combobox, l'état vide et l'état d'erreur.
 */
export function PaletteBody({
  query,
  groups,
  status,
  errors,
  activeIndex,
  onSelect,
  onHover,
  onRetry,
  listboxId = LISTBOX_ID,
}: PaletteBodyProps) {
  const flat = groups.flatMap((group) => group.items);
  const hasDataResults = groups.some((group) => group.category !== 'page');
  const tooShort = normalizeSearch(query).length < MIN_SEARCH_LENGTH;
  const loading = status === 'loading';
  const failed = status === 'error' && errors.length > 0;
  const empty =
    !tooShort &&
    status === 'ready' &&
    !hasDataResults;

  return (
    <div>
      {failed && (
        <div
          role="alert"
          className="mb-3 flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
            <div>
              <p className="text-sm font-medium">
                {hasDataResults
                  ? 'Certains résultats n’ont pas pu être chargés.'
                  : 'La recherche n’a pas pu aboutir.'}
              </p>
              <p className="text-xs text-muted-foreground">{errors[0]}</p>
            </div>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onRetry} className="shrink-0">
            Réessayer
          </Button>
        </div>
      )}

      <div
        id={listboxId}
        role="listbox"
        aria-label="Résultats de la recherche"
        className="max-h-[48vh] overflow-y-auto"
      >
        {groups.map((group) => {
          const headingId = `${listboxId}-${group.category}`;
          return (
            <div key={group.category} role="group" aria-labelledby={headingId}>
              <div
                id={headingId}
                className="px-2 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {group.label}
              </div>
              {group.items.map((item) => {
                const index = flat.findIndex((candidate) => candidate.id === item.id);
                const active = index === activeIndex;
                const Icon = CATEGORY_ICONS[item.category];

                return (
                  <div
                    key={item.id}
                    id={optionId(item)}
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => onHover(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onSelect(item)}
                    className={cn(
                      'group flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm outline-none transition-colors',
                      active
                        ? 'bg-accent text-accent-foreground'
                        : 'text-foreground hover:bg-muted',
                    )}
                  >
                    <Icon
                      className={cn(
                        'h-4 w-4 shrink-0',
                        active ? 'text-accent-foreground' : 'text-muted-foreground',
                      )}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.title}</span>
                      {item.detail && (
                        <span
                          className={cn(
                            'block truncate text-xs',
                            active ? 'text-accent-foreground/80' : 'text-muted-foreground',
                          )}
                        >
                          {item.detail}
                        </span>
                      )}
                    </span>
                    <ArrowRight
                      className={cn(
                        'h-4 w-4 shrink-0 transition-opacity',
                        active ? 'opacity-100' : 'opacity-0 group-hover:opacity-60',
                      )}
                      aria-hidden="true"
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      <div aria-live="polite">
        {loading && (
          <p role="status" className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Recherche…
          </p>
        )}
        {empty && (
          <p role="status" className="px-2 py-4 text-sm text-muted-foreground">
            {groups.length > 0
              ? `Aucun prospect, vente, offre ou argumentaire ne correspond à « ${query.trim()} ».`
              : `Aucun résultat pour « ${query.trim()} ».`}
          </p>
        )}
        {tooShort && (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            Tapez au moins {MIN_SEARCH_LENGTH} caractères pour filtrer les pages et chercher dans
            les prospects, les affaires, les offres et les argumentaires.
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <Key>↑</Key>
          <Key>↓</Key> naviguer
        </span>
        <span className="flex items-center gap-1">
          <Key>↵</Key> ouvrir
        </span>
        <span className="flex items-center gap-1">
          <Key>Échap</Key> fermer
        </span>
        <span className="ml-auto hidden sm:inline">Recherche globale</span>
      </div>
    </div>
  );
}

export interface CommandPaletteDialogProps {
  open: boolean;
  onClose: () => void;
  role: CanonicalRole | null;
}

/**
 * Palette contrôlée : le propriétaire de l'état (Layout) décide de l'ouverture,
 * la palette ne charge des données qu'à partir de la première requête valide.
 *
 * Annulation : les méthodes d'`api.ts` n'exposent pas encore d'`AbortSignal`.
 * On utilise donc un numéro de requête (les résultats d'une requête périmée
 * sont ignorés) et on annule le debounce en cours ; aucune réponse ancienne ne
 * peut écraser un résultat plus récent.
 */
export function CommandPaletteDialog({ open, onClose, role }: CommandPaletteDialogProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [data, setData] = useState<DataState>(IDLE_DATA);
  const [activeIndex, setActiveIndex] = useState(0);
  const [retryToken, setRetryToken] = useState(0);

  const schedulerRef = useRef(createDebouncedTask<string>(SEARCH_DEBOUNCE_MS));
  const catalogsRef = useRef<CatalogCache>({});
  const requestRef = useRef(0);

  // Fermeture : tout est remis à zéro. La prochaine ouverture ne réutilise ni
  // requête, ni résultat, ni cache de catalogue.
  useEffect(() => {
    if (open) return;
    schedulerRef.current.cancel();
    requestRef.current += 1;
    setQuery('');
    setDebouncedQuery('');
    setData(IDLE_DATA);
    setActiveIndex(0);
    catalogsRef.current = {};
  }, [open]);

  // Debounce 250 ms : seule la dernière frappe déclenche la requête.
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!shouldSearch(trimmed)) {
      schedulerRef.current.cancel();
      setDebouncedQuery('');
      return;
    }
    schedulerRef.current.schedule(trimmed, setDebouncedQuery);
    return () => schedulerRef.current.cancel();
  }, [open, query]);

  // Chargement paresseux : rien avant l'ouverture, rien sous 2 caractères.
  useEffect(() => {
    if (!open) return;
    const q = debouncedQuery.trim();
    if (!shouldSearch(q)) {
      // Invalide aussi une réponse encore en vol : la requête courte ne doit
      // pas être remplacée par un résultat plus ancien.
      requestRef.current += 1;
      setData(IDLE_DATA);
      return;
    }

    const requestId = ++requestRef.current;
    const cache = catalogsRef.current;

    // `api.deals.list` n'expose pas encore de recherche serveur : on filtre
    // côté client les 100 affaires les plus récentes (plafond de la route).
    // Une recherche exhaustive demanderait un paramètre `search` côté API.
    const getDeals = (): Promise<PaletteDeal[]> => {
      const existing = cache.deals;
      if (existing) return existing;
      const pending = api.deals
        .list({ limit: '100' })
        .then((result) => result.deals as PaletteDeal[]);
      cache.deals = pending;
      pending.catch(() => {
        if (cache.deals === pending) delete cache.deals;
      });
      return pending;
    };

    // Offres et argumentaires n'ont pas de recherche serveur : un seul
    // chargement par ouverture, puis filtrage client sur des listes bornées.
    const getOffers = (): Promise<PaletteOffer[]> => {
      const existing = cache.offers;
      if (existing) return existing;
      const pending = api.offers
        .list(role === 'admin')
        .then((result) => result.offers as PaletteOffer[]);
      cache.offers = pending;
      pending.catch(() => {
        if (cache.offers === pending) delete cache.offers;
      });
      return pending;
    };

    const getScripts = (): Promise<PaletteScript[]> => {
      const existing = cache.scripts;
      if (existing) return existing;
      const pending = api.scripts
        .list({ includeInactive: true })
        .then((result) => result.scripts as PaletteScript[]);
      cache.scripts = pending;
      pending.catch(() => {
        if (cache.scripts === pending) delete cache.scripts;
      });
      return pending;
    };

    const tasks: Array<Promise<PaletteItem[]>> = [];
    for (const source of searchPlanForRole(role)) {
      switch (source) {
        case 'contacts':
          tasks.push(
            api.contacts
              .list({ search: q, limit: String(RESULTS_PER_CATEGORY) })
              .then((result) => buildContactItems(result.contacts as PaletteContact[])),
          );
          break;
        case 'manager-contacts':
          tasks.push(
            api.manager
              .contacts({ search: q, limit: RESULTS_PER_CATEGORY })
              .then((result) => buildContactItems(result.contacts as PaletteContact[])),
          );
          break;
        case 'deals':
          tasks.push(getDeals().then(buildDealItems));
          break;
        case 'offers':
          tasks.push(getOffers().then((offers) => buildOfferItems(offers, role)));
          break;
        case 'scripts':
          tasks.push(getScripts().then(buildScriptItems));
          break;
      }
    }

    setData({ query: q, status: 'loading', items: [], errors: [] });

    void Promise.allSettled(tasks).then((results) => {
      // Résultat périmé : une frappe plus récente a pris la main.
      if (requestRef.current !== requestId) return;

      const items: PaletteItem[] = [];
      const errors: string[] = [];
      for (const result of results) {
        if (result.status === 'fulfilled') {
          items.push(...result.value);
        } else {
          errors.push(
            userFacingErrorMessage(
              result.reason,
              'Impossible de charger certains résultats. Réessayez.',
            ),
          );
        }
      }

      setData({
        query: q,
        status: errors.length > 0 ? 'error' : 'ready',
        items,
        errors: Array.from(new Set(errors)),
      });
    });

    return () => {
      // Invalide la réponse en vol (annulation logique sans AbortSignal d'API).
      if (requestRef.current === requestId) requestRef.current += 1;
    };
  }, [open, debouncedQuery, role, retryToken]);

  const pageItems = useMemo(() => buildPageItems(role), [role]);
  const normalizedQuery = normalizeSearch(query);
  /**
   * Actions globales proposées en plus des pages, UNIQUEMENT dès que la
   * recherche est effective : sans cela, elles compteraient comme une page de
   * plus et changeraient la fenêtre de cinq résultats du rôle.
   */
  const actionItems = useMemo<PaletteItem[]>(
    () => (normalizedQuery.length >= MIN_SEARCH_LENGTH
      ? [{
        id: 'action:report-problem',
        category: 'page' as const,
        title: 'Signaler un problème',
        detail: 'Bug, performance, incompréhension',
        to: '#report-problem',
        keywords: 'signaler problème bug anomalie performance incompréhension aide support',
      }]
      : []),
    [normalizedQuery],
  );
  const freshData = data.query === normalizedQuery;
  const dataItems = freshData ? data.items : [];
  const allItems = useMemo(
    () => [...pageItems, ...actionItems, ...dataItems],
    [pageItems, actionItems, dataItems],
  );
  const groups = useMemo(() => groupItems(allItems, query), [allItems, query]);
  const flatItems = useMemo(() => groups.flatMap((group) => group.items), [groups]);

  const tooShort = normalizedQuery.length < MIN_SEARCH_LENGTH;
  const status: DataStatus = tooShort
    ? 'idle'
    : !freshData || data.status === 'loading'
      ? 'loading'
      : data.status;
  const errors = freshData ? data.errors : [];

  useEffect(() => {
    setActiveIndex(0);
  }, [normalizedQuery]);

  useEffect(() => {
    setActiveIndex((current) =>
      flatItems.length === 0 ? 0 : Math.min(current, flatItems.length - 1),
    );
  }, [flatItems.length]);

  const activeItem =
    flatItems.length > 0 ? flatItems[Math.min(activeIndex, flatItems.length - 1)] : undefined;

  const select = useCallback(
    (item: PaletteItem) => {
      onClose();
      // Action globale : elle n'a pas de destination, elle ouvre le dialogue
      // de signalement monté dans l'en-tête. On ne navigue jamais vers `#`.
      if (item.id === 'action:report-problem') {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('crm:report-problem'));
        }
        return;
      }
      navigate(item.to);
    },
    [navigate, onClose],
  );

  const retry = useCallback(() => {
    // Les catalogues sont rechargés eux aussi : une erreur réseau peut avoir
    // laissé une promesse rejetée en cache.
    catalogsRef.current = {};
    setRetryToken((token) => token + 1);
  }, []);

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // Une composition IME (accents, langues asiatiques) ne doit pas valider
    // un résultat au milieu d'un mot.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((current) => nextActiveIndex(current, 1, flatItems.length));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) => nextActiveIndex(current, -1, flatItems.length));
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(Math.max(0, flatItems.length - 1));
      return;
    }
    if (event.key === 'Enter' && activeItem) {
      event.preventDefault();
      select(activeItem);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} className="max-w-2xl">
      <DialogTitle className="sr-only">Recherche globale</DialogTitle>

      <div className="sticky top-0 z-10 -mx-6 -mt-6 mb-4 flex items-center gap-3 border-b border-border bg-card px-6 py-4">
        <Search className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-haspopup="listbox"
          aria-controls={LISTBOX_ID}
          aria-autocomplete="list"
          aria-label="Rechercher dans le CRM"
          aria-activedescendant={activeItem ? optionId(activeItem) : undefined}
          placeholder="Rechercher une page, un prospect, une vente…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          autoComplete="off"
          spellCheck={false}
          maxLength={120}
          className="h-10 min-w-0 flex-1 border-0 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground focus:ring-0"
        />
        <span className="hidden shrink-0 sm:block">
          <Key>Échap</Key>
        </span>
      </div>

      <PaletteBody
        query={query}
        groups={groups}
        status={status}
        errors={errors}
        activeIndex={activeIndex}
        onSelect={select}
        onHover={setActiveIndex}
        onRetry={retry}
      />
    </Dialog>
  );
}

/** Palette branchée sur la session : le rôle vient d'`AuthProvider`. */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { user } = useAuth();
  return <CommandPaletteDialog open={open} onClose={onClose} role={roleOf(user)} />;
}

/**
 * Raccourcis globaux, montés une seule fois dans Layout.
 * ⌘K / Ctrl+K partout ; `/` seulement hors champ de saisie.
 */
export function useCommandPaletteShortcut(onOpen: () => void) {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (!isPaletteShortcut(event) && !shouldOpenPaletteOnSlash(event)) return;
      // Pas d'empilement de modales : une autre boîte de dialogue ouverte
      // garde le focus et ses propres raccourcis.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      onOpen();
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onOpen]);
}
