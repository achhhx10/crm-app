import React, { useEffect, useRef } from 'react';
import { Loader2, MessageSquare, Pencil, Trash2, UserRound } from 'lucide-react';
import type { ChatMessage } from '../../lib/api';
import { ContextMenu, type ContextMenuItem } from '../ui/context-menu';
import { cn } from '../../lib/utils';
import { splitMentions, type MentionCandidate } from './mentions';

/**
 * Fil de discussion d'un canal.
 *
 * Deux règles structurantes :
 *   - le serveur renvoie déjà les messages dans l'ordre chronologique et le nom
 *     de l'auteur ; l'interface ne recompose jamais l'identité ;
 *   - le corps reste du TEXTE : `splitMentions` ne produit que des segments,
 *     aucun HTML n'est interprété. Une mention est un simple surlignage, pas un
 *     lien cliquable qui pourrait mener ailleurs.
 *
 * Le défilement suit le bas du fil tant que l'utilisateur y est ; s'il remonte
 * pour lire, l'arrivée d'un message ne lui vole pas sa position. Le chargement
 * des messages plus anciens restaure la hauteur relative pour éviter le saut
 * classique du « prepend ».
 */

interface MessageListProps {
  messages: ChatMessage[];
  members: MentionCandidate[];
  currentUserId?: number | null;
  channelName: string;
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  onLoadOlder: () => void;
  /** Un admin peut supprimer le message d'un autre (modération). */
  canModerate?: boolean;
  /** Message en cours de modification/suppression : actions désactivées. */
  busyMessageId?: number | null;
  onEdit?: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
  /** Ouvre/crée un fil direct avec l'auteur d'un message. */
  onDirectAuthor?: (member: MentionCandidate) => void;
  /** Insère `@nom` dans le composeur du canal courant. */
  onMentionAuthor?: (member: MentionCandidate) => void;
  /** Uniquement si une vraie route profil existe (admin). */
  onViewProfile?: (member: MentionCandidate) => void;
}

const timeFormatter = new Intl.DateTimeFormat('fr-FR', {
  hour: '2-digit',
  minute: '2-digit',
});

const dayFormatter = new Intl.DateTimeFormat('fr-FR', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

function parseDate(value: string): Date | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dayKey(value: string): string {
  const date = parseDate(value);
  if (!date) return '';
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(value: string): string {
  const date = parseDate(value);
  if (!date) return 'Date inconnue';
  const today = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, today)) return "Aujourd'hui";
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (sameDay(date, yesterday)) return 'Hier';
  return dayFormatter.format(date);
}

function timeLabel(value: string): string {
  const date = parseDate(value);
  return date ? timeFormatter.format(date) : '—';
}

function authorLabel(message: ChatMessage, currentUserId?: number | null): string {
  if (message.authorId !== null && message.authorId === currentUserId) return 'Vous';
  return message.authorName?.trim() || 'Auteur supprimé';
}

export interface AuthorMenuActions {
  direct: () => void;
  mention: () => void;
  profile: () => void;
}

/**
 * Menu du nom d'auteur. Il ne propose que des actions réellement disponibles :
 * pas d'e-mail (le contrat `ChatMember` n'en expose pas) et pas de profil si
 * l'appelant n'a pas la route `/admin/agents/:id`.
 */
export function buildAuthorMenuItems(args: {
  name: string;
  canDirect: boolean;
  canMention: boolean;
  canViewProfile: boolean;
  actions: AuthorMenuActions;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  if (args.canDirect) {
    items.push({
      id: 'direct',
      label: `Envoyer un message direct à ${args.name}`,
      icon: <MessageSquare className="h-4 w-4" />,
      onSelect: args.actions.direct,
    });
  }
  if (args.canMention) {
    items.push({
      id: 'mention',
      label: 'Mentionner dans ce canal',
      icon: <span aria-hidden="true">@</span>,
      onSelect: args.actions.mention,
    });
  }
  if (args.canViewProfile) {
    items.push({
      id: 'profile',
      label: 'Voir le profil',
      icon: <UserRound className="h-4 w-4" />,
      onSelect: args.actions.profile,
    });
  }
  return items;
}

export function MessageList({
  messages,
  members,
  currentUserId,
  channelName,
  loading,
  loadingOlder,
  hasMore,
  onLoadOlder,
  canModerate = false,
  busyMessageId = null,
  onEdit,
  onDelete,
  onDirectAuthor,
  onMentionAuthor,
  onViewProfile,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const previousCountRef = useRef(0);
  const prependRef = useRef<{ height: number; top: number } | null>(null);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 80;
  };

  const handleLoadOlder = () => {
    const el = scrollRef.current;
    if (el && !loadingOlder) {
      prependRef.current = { height: el.scrollHeight, top: el.scrollTop };
    }
    onLoadOlder();
  };

  /**
   * Repli tactile sans kebab permanent sur chaque nom : un appui sur le nom
   * synthétise le `contextmenu` que la primitive écoute déjà, avec les
   * coordonnées du nom. Le clic droit et Maj+F10 restent natifs.
   */
  const openAuthorMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left,
        clientY: rect.bottom,
      }),
    );
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || loadingOlder) return;

    // Une page plus ancienne vient d'être insérée en tête : on remet le
    // viewport à la même distance du bas qu'avant l'insertion.
    if (prependRef.current) {
      const { height, top } = prependRef.current;
      prependRef.current = null;
      el.scrollTop = el.scrollHeight - height + top;
      return;
    }

    if (messages.length > 0 && (stickToBottomRef.current || previousCountRef.current === 0)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, loadingOlder]);

  useEffect(() => {
    previousCountRef.current = messages.length;
  }, [messages.length]);

  if (loading && messages.length === 0) {
    return (
      <div
        className="flex flex-1 flex-col gap-3 overflow-hidden p-4"
        aria-busy="true"
        aria-label="Chargement des messages"
      >
        {[0, 1, 2, 3].map((index) => (
          <div
            key={index}
            className={cn(
              'h-12 animate-pulse rounded-2xl bg-muted',
              index % 2 === 0 ? 'w-3/5' : 'ml-auto w-2/5',
            )}
          />
        ))}
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      role="log"
      aria-live="polite"
      aria-relevant="additions text"
      aria-label={`Messages du canal #${channelName}`}
      className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5"
    >
      {hasMore && (
        <div className="mb-4 flex justify-center">
          <button
            type="button"
            onClick={handleLoadOlder}
            disabled={loadingOlder}
            className="inline-flex min-h-[36px] items-center gap-2 rounded-full border border-input bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-60"
          >
            {loadingOlder ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : null}
            {loadingOlder ? 'Chargement…' : 'Messages plus anciens'}
          </button>
        </div>
      )}

      {messages.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
          <MessageSquare className="h-8 w-8 text-muted-foreground/60" aria-hidden="true" />
          <p className="font-medium">Aucun message dans #{channelName}</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            Écrivez le premier message. Tapez @ pour mentionner un membre du canal.
          </p>
        </div>
      ) : (
        <ul className="space-y-1">
          {messages.map((message, index) => {
            const previous = index > 0 ? messages[index - 1] : null;
            const newDay = !previous || dayKey(previous.createdAt) !== dayKey(message.createdAt);
            const own = message.authorId !== null && message.authorId === currentUserId;
            const deleted = message.deletedAt !== null;
            const segments = deleted ? [] : splitMentions(message.body, members);
            const canEdit = own && !deleted && Boolean(onEdit);
            const canDelete = (own || canModerate) && !deleted && Boolean(onDelete);
            const busy = busyMessageId === message.id;
            const authorMember =
              message.authorId !== null
                ? members.find((member) => member.id === message.authorId) ?? {
                    id: message.authorId,
                    name: message.authorName?.trim() || 'Auteur',
                    role: null,
                  }
                : null;
            const canDirect = !own && !deleted && authorMember !== null && Boolean(onDirectAuthor);
            const canMention = !own && !deleted && authorMember !== null && Boolean(onMentionAuthor);
            const canViewProfile =
              !own && !deleted && authorMember !== null && Boolean(onViewProfile);
            const authorMenuItems =
              authorMember && (canDirect || canMention || canViewProfile)
                ? buildAuthorMenuItems({
                    name: authorMember.name,
                    canDirect,
                    canMention,
                    canViewProfile,
                    actions: {
                      direct: () => onDirectAuthor?.(authorMember),
                      mention: () => onMentionAuthor?.(authorMember),
                      profile: () => onViewProfile?.(authorMember),
                    },
                  })
                : [];

            return (
              <React.Fragment key={message.id}>
                {newDay && (
                  <li
                    role="separator"
                    aria-label={dayLabel(message.createdAt)}
                    className="flex items-center gap-3 py-3"
                  >
                    <span className="h-px flex-1 bg-border" aria-hidden="true" />
                    <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {dayLabel(message.createdAt)}
                    </span>
                    <span className="h-px flex-1 bg-border" aria-hidden="true" />
                  </li>
                )}

                <li
                  className={cn('flex flex-col gap-0.5', own ? 'items-end' : 'items-start')}
                  data-message-id={message.id}
                >
                  <div
                    className={cn(
                      'flex max-w-[85%] flex-wrap items-baseline gap-x-2 px-1 text-[11px] text-muted-foreground sm:max-w-[75%]',
                      own && 'justify-end',
                    )}
                  >
                    <span className="font-medium text-foreground/80">
                      {authorMenuItems.length > 0 ? (
                        <ContextMenu
                          label={`Actions pour ${authorMember?.name ?? 'cet auteur'}`}
                          items={authorMenuItems}
                          kebab={false}
                        >
                          <button
                            type="button"
                            onClick={openAuthorMenu}
                            title="Actions sur l’auteur"
                            className="rounded font-medium text-foreground/80 underline-offset-2 hover:underline"
                          >
                            {authorLabel(message, currentUserId)}
                          </button>
                        </ContextMenu>
                      ) : (
                        authorLabel(message, currentUserId)
                      )}
                    </span>
                    <time dateTime={message.createdAt}>{timeLabel(message.createdAt)}</time>
                    {message.editedAt && !deleted && (
                      <span className="italic" title={`Modifié le ${timeLabel(message.editedAt)}`}>
                        · modifié
                      </span>
                    )}
                  </div>
                  <div
                    className={cn(
                      'max-w-[85%] rounded-2xl px-3.5 py-2 text-sm shadow-sm sm:max-w-[75%]',
                      deleted
                        ? 'border border-dashed border-border bg-transparent italic text-muted-foreground'
                        : own
                          ? 'rounded-br-md bg-primary text-primary-foreground'
                          : 'rounded-bl-md bg-muted text-foreground',
                    )}
                  >
                    {deleted ? (
                      <p>Message supprimé</p>
                    ) : (
                      <p className="whitespace-pre-wrap break-words">
                        {segments.map((segment, segmentIndex) =>
                          segment.mentionId === null ? (
                            <React.Fragment key={segmentIndex}>{segment.text}</React.Fragment>
                          ) : (
                            <span
                              key={segmentIndex}
                              className={cn(
                                'rounded px-0.5 font-semibold',
                                own
                                  ? 'bg-primary-foreground/20 text-primary-foreground'
                                  : 'bg-primary/15 text-primary',
                              )}
                            >
                              {segment.text}
                            </span>
                          ),
                        )}
                      </p>
                    )}
                  </div>
                  {(canEdit || canDelete) && (
                    <div
                      className={cn(
                        'flex items-center gap-1 px-1 text-muted-foreground',
                        own && 'justify-end',
                      )}
                    >
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => onEdit?.(message)}
                          disabled={busy}
                          aria-label="Modifier le message"
                          title="Modifier"
                          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                        >
                          <Pencil className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => onDelete?.(message)}
                          disabled={busy}
                          aria-label="Supprimer le message"
                          title="Supprimer"
                          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      )}
    </div>
  );
}
