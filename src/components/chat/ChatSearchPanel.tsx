import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, Loader2, MessageSquare, Search, X } from 'lucide-react';
import {
  api,
  userFacingErrorMessage,
  type ChatPerson,
  type ChatSearchPage,
  type ChatSearchResult,
} from '../../lib/api';
import { Dialog, DialogTitle } from '../ui/dialog';
import { FOCUS_RING } from '../ui/focus';
import { cn } from '../../lib/utils';
import {
  MIN_SEARCH_LENGTH,
  SEARCH_DEBOUNCE_MS,
  createDebouncedTask,
  shouldSearch,
} from '../search/search-model';

/**
 * Recherche dans la messagerie.
 *
 * Le composant ne décide jamais du périmètre : `api.chat.search` ne renvoie
 * que les canaux accessibles. Il ne fait que debouncer la frappe, rendre les
 * états loading / vide / erreur et proposer l'ouverture du canal ou du fil.
 *
 * Aucun HTML serveur n'est injecté : le surlignage est construit en segments
 * React, donc un corps contenant `<script>` reste du texte.
 */
export type ChatSearchStatus = 'idle' | 'loading' | 'ready' | 'error';

const SEARCH_LIMIT = 20;
const SNIPPET_MAX = 160;

const dateTimeFormatter = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'short',
  timeStyle: 'short',
});

function formatSearchDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateTimeFormatter.format(date);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function queryTokens(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
}

export interface ChatSearchSnippetSegment {
  text: string;
  match: boolean;
}

/**
 * Réduit un corps multiligne à un extrait d'une ligne, centré sur la première
 * occurrence d'un mot de la requête. Les ellipses indiquent la troncature.
 */
export function buildChatSearchSnippet(
  body: string,
  query: string,
  maxLength = SNIPPET_MAX,
): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLength) return flat;

  const haystack = flat.toLowerCase();
  let firstIndex = -1;
  for (const token of queryTokens(query)) {
    const index = haystack.indexOf(token.toLowerCase());
    if (index >= 0 && (firstIndex < 0 || index < firstIndex)) firstIndex = index;
  }

  const context = Math.max(0, Math.floor(maxLength / 3));
  const preferred = firstIndex >= 0 ? firstIndex - context : 0;
  const start = Math.max(0, Math.min(preferred, flat.length - maxLength));
  const excerpt = flat.slice(start, start + maxLength);
  return `${start > 0 ? '…' : ''}${excerpt}${start + maxLength < flat.length ? '…' : ''}`;
}

/** Découpe un extrait en segments texte / surbrillance, sans regex côté DOM. */
export function highlightChatSearchSnippet(
  snippet: string,
  query: string,
): ChatSearchSnippetSegment[] {
  const tokens = queryTokens(query).map(escapeRegExp);
  if (tokens.length === 0 || snippet === '') return [{ text: snippet, match: false }];

  const pattern = new RegExp(tokens.join('|'), 'gi');
  const segments: ChatSearchSnippetSegment[] = [];
  let cursor = 0;
  for (let match = pattern.exec(snippet); match !== null; match = pattern.exec(snippet)) {
    if (match.index > cursor) {
      segments.push({ text: snippet.slice(cursor, match.index), match: false });
    }
    segments.push({ text: match[0], match: true });
    cursor = match.index + match[0].length;
    // Sécurité : un motif vide ferait boucler `exec` sans avancer.
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  if (cursor < snippet.length) segments.push({ text: snippet.slice(cursor), match: false });
  return segments.length > 0 ? segments : [{ text: snippet, match: false }];
}

/** Libellé de canal compact ; le nom direct contient déjà les participants. */
export function chatSearchChannelLabel(
  result: Pick<ChatSearchResult, 'channelKind' | 'channelName'>,
): string {
  return result.channelKind === 'direct' ? `Direct · ${result.channelName}` : `# ${result.channelName}`;
}

export function chatSearchAuthorLabel(result: Pick<ChatSearchResult, 'authorName'>): string {
  return result.authorName?.trim() || 'Compte supprimé';
}

export interface ChatSearchResultsProps {
  status: ChatSearchStatus;
  results: ChatSearchResult[];
  hasMore: boolean;
  loadingMore: boolean;
  error: string | null;
  query: string;
  onSelect: (result: ChatSearchResult) => void;
  onRetry: () => void;
  onLoadMore: () => void;
}

/**
 * Partie purement présentationnelle, exportée pour le rendu SSR des tests
 * (le projet n'embarque pas jsdom).
 */
export function ChatSearchResults({
  status,
  results,
  hasMore,
  loadingMore,
  error,
  query,
  onSelect,
  onRetry,
  onLoadMore,
}: ChatSearchResultsProps) {
  if (status === 'idle') {
    return (
      <p role="status" className="mt-3 text-sm text-muted-foreground">
        Saisissez au moins {MIN_SEARCH_LENGTH} caractères pour rechercher dans vos messages.
      </p>
    );
  }

  if (status === 'loading') {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        className="mt-3 flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Recherche en cours…
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div
        role="alert"
        className="mt-3 flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          <p className="text-xs">{error || 'La recherche a échoué.'}</p>
        </div>
        <button
          type="button"
          onClick={onRetry}
          className={cn(
            'min-h-11 shrink-0 rounded-md border border-input px-3 text-xs font-medium hover:bg-accent hover:text-accent-foreground',
            FOCUS_RING,
          )}
        >
          Réessayer
        </button>
      </div>
    );
  }

  if (results.length === 0) {
    return (
      <p role="status" className="mt-3 text-sm text-muted-foreground">
        Aucun message ne correspond à « {query.trim()} ».
      </p>
    );
  }

  return (
    <div className="mt-3">
      <p className="px-1 pb-2 text-[11px] text-muted-foreground" aria-live="polite">
        {results.length} résultat{results.length > 1 ? 's' : ''}
        {hasMore ? ' · résultats plus anciens disponibles' : ''}
      </p>
      <ul className="max-h-[52vh] space-y-1 overflow-y-auto" aria-label="Résultats de la recherche">
        {results.map((result) => {
          const channelLabel = chatSearchChannelLabel(result);
          const author = chatSearchAuthorLabel(result);
          const snippet = buildChatSearchSnippet(result.body, query);
          const segments = highlightChatSearchSnippet(snippet, query);
          return (
            <li key={result.id}>
              <button
                type="button"
                onClick={() => onSelect(result)}
                aria-label={`${channelLabel} — ${author}${result.isReply ? ' — réponse de fil' : ''}`}
                className={cn(
                  'w-full rounded-lg border border-transparent px-2 py-2 text-left transition-colors hover:border-border hover:bg-muted/60',
                  FOCUS_RING,
                )}
              >
                <span className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                  <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate font-medium text-foreground">{channelLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{author}</span>
                  <time className="ml-auto shrink-0" dateTime={result.createdAt}>
                    {formatSearchDate(result.createdAt)}
                  </time>
                  {result.isReply && (
                    <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                      Réponse
                    </span>
                  )}
                </span>
                <span className="mt-1 block break-words text-sm leading-snug">
                  {segments.map((segment, index) =>
                    segment.match ? (
                      <mark
                        key={index}
                        className="rounded-sm bg-primary/15 px-0.5 text-foreground"
                      >
                        {segment.text}
                      </mark>
                    ) : (
                      <React.Fragment key={index}>{segment.text}</React.Fragment>
                    ),
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {hasMore && (
        <button
          type="button"
          onClick={onLoadMore}
          disabled={loadingMore}
          className={cn(
            'mt-2 flex min-h-11 w-full items-center justify-center gap-2 rounded-md border border-input px-3 text-xs font-medium hover:bg-accent hover:text-accent-foreground disabled:opacity-50',
            FOCUS_RING,
          )}
        >
          {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
          Charger les résultats plus anciens
        </button>
      )}
    </div>
  );
}

export interface ChatSearchChannelOption {
  id: number;
  name: string;
  kind: ChatSearchResult['channelKind'];
  isArchived?: boolean;
}

/** Filtres avancés transmis au serveur et rejoués à chaque page. */
export interface ChatSearchFilters {
  channelId?: number;
  authorId?: number;
  /** AAAA-MM-JJ, borne basse incluse. */
  from?: string;
  /** AAAA-MM-JJ, borne haute incluse (jour entier côté serveur). */
  to?: string;
}

export interface ChatSearchPanelProps {
  open: boolean;
  onClose: () => void;
  onSelect: (result: ChatSearchResult) => void;
  /** Canaux accessibles proposés dans le select (liste déjà filtrée). */
  channels?: ChatSearchChannelOption[];
  /** Identité courante pour proposer « moi » dans le filtre auteur. */
  currentUser?: { id: number; name: string } | null;
}

function channelOptionLabel(channel: ChatSearchChannelOption): string {
  return channel.kind === 'direct' ? `Direct · ${channel.name}` : `# ${channel.name}`;
}

function positiveFilter(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function ChatSearchPanel({
  open,
  onClose,
  onSelect,
  channels = [],
  currentUser = null,
}: ChatSearchPanelProps) {
  const [query, setQuery] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [status, setStatus] = useState<ChatSearchStatus>('idle');
  const [results, setResults] = useState<ChatSearchResult[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [channelFilter, setChannelFilter] = useState('');
  const [authorFilter, setAuthorFilter] = useState('');
  const [fromFilter, setFromFilter] = useState('');
  const [toFilter, setToFilter] = useState('');
  const [authors, setAuthors] = useState<ChatPerson[]>([]);
  const requestRef = useRef(0);
  const lastFilterKeyRef = useRef('|||');
  const inputId = useId();
  const helpId = useId();
  const channelId = useId();
  const authorId = useId();
  const fromId = useId();
  const toId = useId();

  // Liste des auteurs : endpoint déjà utilisé par les modales de composition.
  // Une erreur silencieuse laisse simplement le select sur « Tous les auteurs ».
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void api.chat
      .people()
      .then((result) => {
        if (!cancelled) setAuthors(result.people || []);
      })
      .catch(() => {
        if (!cancelled) setAuthors([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const currentFilters = useCallback(
    (): ChatSearchFilters => ({
      channelId: positiveFilter(channelFilter),
      authorId: positiveFilter(authorFilter),
      from: fromFilter || undefined,
      to: toFilter || undefined,
    }),
    [channelFilter, authorFilter, fromFilter, toFilter],
  );

  const execute = useCallback(async (value: string, filters: ChatSearchFilters) => {
    const requestId = ++requestRef.current;
    setSearchTerm(value);
    setStatus('loading');
    setError(null);
    try {
      const page: ChatSearchPage = await api.chat.search({
        q: value,
        limit: SEARCH_LIMIT,
        ...filters,
      });
      if (requestRef.current !== requestId) return;
      setResults(page.results);
      setHasMore(page.hasMore);
      setStatus('ready');
    } catch (err) {
      if (requestRef.current !== requestId) return;
      setResults([]);
      setHasMore(false);
      setError(userFacingErrorMessage(err, 'Recherche impossible'));
      setStatus('error');
    }
  }, []);

  const filterKey = `${channelFilter}|${authorFilter}|${fromFilter}|${toFilter}`;

  useEffect(() => {
    if (!open) return;
    const filters = currentFilters();
    const value = query.trim();

    // Toute modification de filtre invalide la pagination en cours : on repart
    // de zéro plutôt que d'afficher des résultats issus de l'ancien filtre.
    if (lastFilterKeyRef.current !== filterKey) {
      lastFilterKeyRef.current = filterKey;
      requestRef.current += 1;
      setResults([]);
      setHasMore(false);
      setLoadingMore(false);
      setError(null);
    }

    if (!shouldSearch(value)) {
      requestRef.current += 1;
      setStatus('idle');
      setResults([]);
      setHasMore(false);
      setError(null);
      return;
    }

    if (filters.from && filters.to && filters.from > filters.to) {
      requestRef.current += 1;
      setSearchTerm(value);
      setResults([]);
      setHasMore(false);
      setError('La date de début doit précéder ou égaler la date de fin.');
      setStatus('error');
      return;
    }

    // Une nouvelle frappe invalide immédiatement la requête précédente : une
    // réponse lente ne doit pas afficher des résultats pour l'ancien terme.
    requestRef.current += 1;
    setStatus('loading');
    const task = createDebouncedTask<string>(SEARCH_DEBOUNCE_MS);
    task.schedule(value, (term) => {
      void execute(term, filters);
    });
    return () => task.cancel();
  }, [query, open, execute, filterKey, currentFilters]);

  useEffect(() => {
    if (open) return;
    requestRef.current += 1;
    setQuery('');
    setSearchTerm('');
    setStatus('idle');
    setResults([]);
    setHasMore(false);
    setLoadingMore(false);
    setError(null);
    setChannelFilter('');
    setAuthorFilter('');
    setFromFilter('');
    setToFilter('');
    lastFilterKeyRef.current = '|||';
  }, [open]);

  const handleLoadMore = async () => {
    if (!searchTerm || loadingMore) return;
    const oldest = results[results.length - 1]?.id;
    if (!oldest) return;
    const requestId = ++requestRef.current;
    setLoadingMore(true);
    try {
      const page = await api.chat.search({
        q: searchTerm,
        before: oldest,
        limit: SEARCH_LIMIT,
        // Les filtres doivent être rejoués : `before` seul élargirait la page
        // aux messages que les filtres courants excluent.
        ...currentFilters(),
      });
      if (requestRef.current !== requestId) return;
      setResults((previous) => {
        const seen = new Set(previous.map((result) => result.id));
        return [...previous, ...page.results.filter((result) => !seen.has(result.id))];
      });
      setHasMore(page.hasMore);
      setError(null);
      setStatus('ready');
    } catch (err) {
      if (requestRef.current !== requestId) return;
      setError(userFacingErrorMessage(err, 'Chargement des résultats plus anciens impossible'));
      setStatus('error');
    } finally {
      if (requestRef.current === requestId) setLoadingMore(false);
    }
  };

  const retry = () => {
    const value = (searchTerm || query).trim();
    if (shouldSearch(value)) void execute(value, currentFilters());
  };

  const resetFilters = () => {
    setChannelFilter('');
    setAuthorFilter('');
    setFromFilter('');
    setToFilter('');
  };

  const hasFilters = Boolean(channelFilter || authorFilter || fromFilter || toFilter);
  const authorOptions = [
    ...(currentUser ? [{ id: currentUser.id, name: currentUser.name, role: '' }] : []),
    ...authors.filter((author) => author.id !== currentUser?.id),
  ].sort((left, right) => left.name.localeCompare(right.name, 'fr'));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      className="max-w-lg"
      aria-label="Rechercher dans les messages"
    >
      <div className="-mx-6 -mt-6 mb-4 flex items-start justify-between gap-3 border-b bg-card px-4 py-3">
        <div className="min-w-0">
          <DialogTitle className="text-sm font-semibold">Rechercher dans les messages</DialogTitle>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Tous les canaux auxquels vous avez accès. Échap ferme le panneau.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Fermer la recherche"
          className={cn(
            'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
            FOCUS_RING,
          )}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="-mx-6 -mb-6 px-4 pb-4">
        <label htmlFor={inputId} className="sr-only">
          Rechercher dans les messages
        </label>
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <input
            id={inputId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && results.length > 0) {
                event.preventDefault();
                onSelect(results[0]);
              }
            }}
            aria-describedby={helpId}
            placeholder="Rechercher un message…"
            className={cn(
              'min-h-11 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm placeholder:text-muted-foreground',
              FOCUS_RING,
            )}
          />
        </div>
        <p id={helpId} className="mt-1.5 text-[11px] text-muted-foreground">
          {MIN_SEARCH_LENGTH} caractères minimum. Entrée ouvre le premier résultat.
        </p>

        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>Canal</span>
            <select
              id={channelId}
              value={channelFilter}
              onChange={(event) => setChannelFilter(event.target.value)}
              aria-label="Filtrer par canal"
              className={cn(
                'min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground',
                FOCUS_RING,
              )}
            >
              <option value="">Tous les canaux</option>
              {channels.map((channel) => (
                <option key={channel.id} value={channel.id}>
                  {channelOptionLabel(channel)}
                  {channel.isArchived ? ' (archivé)' : ''}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>Auteur</span>
            <select
              id={authorId}
              value={authorFilter}
              onChange={(event) => setAuthorFilter(event.target.value)}
              aria-label="Filtrer par auteur"
              className={cn(
                'min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground',
                FOCUS_RING,
              )}
            >
              <option value="">Tous les auteurs</option>
              {authorOptions.map((author) => (
                <option key={author.id} value={author.id}>
                  {author.name}
                  {currentUser?.id === author.id ? ' (moi)' : ''}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>Du</span>
            <input
              id={fromId}
              type="date"
              value={fromFilter}
              max={toFilter || undefined}
              onChange={(event) => setFromFilter(event.target.value)}
              aria-label="Date de début"
              className={cn(
                'min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground',
                FOCUS_RING,
              )}
            />
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>Au</span>
            <input
              id={toId}
              type="date"
              value={toFilter}
              min={fromFilter || undefined}
              onChange={(event) => setToFilter(event.target.value)}
              aria-label="Date de fin"
              className={cn(
                'min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground',
                FOCUS_RING,
              )}
            />
          </label>
        </div>

        {hasFilters && (
          <button
            type="button"
            onClick={resetFilters}
            className={cn(
              'mt-2 min-h-11 rounded-md border border-input px-3 text-xs font-medium hover:bg-accent hover:text-accent-foreground',
              FOCUS_RING,
            )}
          >
            Réinitialiser les filtres
          </button>
        )}

        <ChatSearchResults
          status={status}
          results={results}
          hasMore={hasMore}
          loadingMore={loadingMore}
          error={error}
          query={searchTerm || query}
          onSelect={onSelect}
          onRetry={retry}
          onLoadMore={() => void handleLoadMore()}
        />
      </div>
    </Dialog>
  );
}
