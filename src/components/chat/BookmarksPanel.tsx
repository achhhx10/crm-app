import React from 'react';
import { Bookmark, BookmarkX, Loader2, MessageSquare, X } from 'lucide-react';
import type { ChatBookmark } from '../../lib/api';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from '../ui/focus';

/**
 * Panneau des signets personnels (Lot 4a).
 *
 * Ouvert depuis l'en-tête de la conversation. Ce n'est PAS une modale : le fil
 * reste visible et interactif derrière, et aucune portée `ChatDialogScope`
 * supplémentaire n'est créée. Le panneau ne charge rien lui-même — `useChat`
 * possède la liste, le chargement et la pagination ; le serveur filtre déjà
 * les canaux accessibles.
 *
 * Un signet de message supprimé reste listé (`deleted: true`, `body: null`) :
 * c'est un repère personnel, pas un aperçu de contenu. Un clic sélectionne le
 * canal puis ouvre le fil de `rootMessageId` (racine ou parent d'une réponse).
 */

const PREVIEW_MAX = 150;

const dateTimeFormatter = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'short',
  timeStyle: 'short',
});

function formatBookmarkDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateTimeFormatter.format(date);
}

/** Aperçu d'un signet : jamais de corps pour un tombstone. */
export function bookmarkPreview(body: string | null, deleted: boolean, maxLength = PREVIEW_MAX): string {
  if (deleted) return 'Message supprimé';
  const singleLine = (body ?? '').replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return 'Message sans texte';
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
}

/** « Alice » ou « Auteur supprimé » — jamais une chaîne vide. */
export function bookmarkAuthorLabel(name: string | null | undefined): string {
  return name?.trim() || 'Auteur supprimé';
}

/** Libellé compact du canal : `# nom` ou `Direct · nom`. */
export function bookmarkChannelLabel(
  channel: Pick<ChatBookmark['channel'], 'kind' | 'name'>,
): string {
  return channel.kind === 'direct' ? `Direct · ${channel.name}` : `# ${channel.name}`;
}

/** « Aucun signet », « 1 signet », « N signets ». */
export function bookmarkCountLabel(count: number): string {
  const value = Math.max(0, Math.trunc(Number(count) || 0));
  if (value === 0) return 'Aucun signet';
  return value === 1 ? '1 signet' : `${value} signets`;
}

export interface BookmarksPanelProps {
  open: boolean;
  items: ChatBookmark[];
  loading?: boolean;
  hasMore?: boolean;
  error?: string | null;
  onClose: () => void;
  onLoadMore: () => void;
  /** Sélectionne le canal et ouvre le fil de la racine. */
  onSelect: (item: ChatBookmark) => void;
  /** Retire le signet sans quitter le panneau. */
  onRemove: (item: ChatBookmark) => void;
}

export function BookmarksPanel({
  open,
  items,
  loading = false,
  hasMore = false,
  error = null,
  onClose,
  onLoadMore,
  onSelect,
  onRemove,
}: BookmarksPanelProps) {
  if (!open) return null;

  return (
    <aside
      aria-label="Messages enregistrés"
      data-bookmark-count={items.length}
      className="absolute inset-y-0 right-0 z-30 flex w-full max-w-sm flex-col border-l bg-card shadow-xl"
    >
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <Bookmark className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold tracking-tight">Messages enregistrés</h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {bookmarkCountLabel(items.length)} · visibles de vous seul
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Fermer les messages enregistrés"
          title="Fermer"
          className={cn(
            'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
            FOCUS_RING,
          )}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {error && (
          <p role="alert" className="mb-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
            {error}
          </p>
        )}

        {loading && items.length === 0 ? (
          <p className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Chargement des signets…
          </p>
        ) : items.length === 0 ? (
          <div className="px-2 py-6 text-center">
            <Bookmark className="mx-auto h-8 w-8 text-muted-foreground/60" aria-hidden="true" />
            <p className="mt-2 text-sm font-medium">Aucun message enregistré</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Utilisez l’action « Ajouter aux signets » sur un message pour le retrouver ici.
            </p>
          </div>
        ) : (
          <ul className="space-y-1">
            {items.map((item) => {
              const author = bookmarkAuthorLabel(item.authorName);
              const channelLabel = bookmarkChannelLabel(item.channel);
              const preview = bookmarkPreview(item.body, item.deleted);
              return (
                <li
                  key={item.messageId}
                  data-bookmark-message-id={item.messageId}
                  data-bookmark-deleted={item.deleted || undefined}
                  className="flex items-start gap-1 rounded-lg border border-border/70 bg-background/60 px-2 py-2"
                >
                  <button
                    type="button"
                    onClick={() => onSelect(item)}
                    aria-label={`Ouvrir le signet de ${author} dans ${channelLabel}`}
                    className={cn(
                      'flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-accent/60',
                      FOCUS_RING,
                    )}
                  >
                    <MessageSquare
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-[11px] font-semibold text-foreground">{author}</span>
                        <span className="truncate text-[11px] text-muted-foreground">
                          {channelLabel}
                        </span>
                        <time
                          dateTime={item.bookmarkedAt}
                          className="text-[10px] text-muted-foreground"
                        >
                          {formatBookmarkDate(item.bookmarkedAt)}
                        </time>
                      </span>
                      <span
                        className={cn(
                          'mt-0.5 block truncate text-xs',
                          item.deleted ? 'italic text-muted-foreground' : 'text-foreground',
                        )}
                      >
                        {preview}
                      </span>
                      {item.parentMessageId !== null && !item.deleted && (
                        <span className="mt-0.5 block text-[10px] text-muted-foreground">
                          Réponse dans un fil
                        </span>
                      )}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemove(item)}
                    aria-label={`Retirer le signet de ${author}`}
                    title="Retirer des signets"
                    className={cn(
                      'mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive',
                      FOCUS_RING,
                    )}
                  >
                    <BookmarkX className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {hasMore && (
          <div className="px-2 py-2">
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loading}
              className={cn(
                'min-h-11 w-full rounded-md border border-input bg-background px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50',
                FOCUS_RING,
              )}
            >
              {loading ? 'Chargement…' : 'Charger plus de signets'}
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
