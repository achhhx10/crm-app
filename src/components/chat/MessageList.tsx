import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Bell, Bookmark, BookmarkCheck, Flag, Forward, Loader2, MessageSquare, Pencil, Pin, PinOff, SmilePlus, Trash2, UserRound } from 'lucide-react';
import type { ChatMessage, ChatReaction, ChatReactionCode } from '../../lib/api';
import { ContextMenu, type ContextMenuItem } from '../ui/context-menu';
import { cn } from '../../lib/utils';
import { AttachmentPreview } from './AttachmentPreview';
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
  /** Toggle d'une réaction ; absent = chips en lecture seule. */
  onToggleReaction?: (messageId: number, reaction: ChatReactionCode) => void;
  /** Ajoute/retire le signet personnel du message (Lot 4a). */
  onToggleBookmark?: (message: ChatMessage) => void;
  /** Épingle/désépingle une RACINE du canal (Lot 4a). */
  onTogglePin?: (message: ChatMessage) => void;
  /** Ids épinglés du canal, pour l'état `aria-pressed` de l'action. */
  pinnedMessageIds?: ReadonlySet<number>;
  /** Message mis en évidence après un saut depuis le bandeau d'épingles. */
  highlightMessageId?: number | null;
  /** Ouvre le fil d'un message racine. Absent = pas d'action de fil. */
  onOpenThread?: (message: ChatMessage) => void;
  /** Ouvre/crée un fil direct avec l'auteur d'un message. */
  onDirectAuthor?: (member: MentionCandidate) => void;
  /** Insère `@nom` dans le composeur du canal courant. */
  onMentionAuthor?: (member: MentionCandidate) => void;
  /**
   * Signale un message à la modération (Lot 4b). Absent = pas d'action.
   * L'action n'est JAMAIS proposée sur son propre message ni sur un
   * tombstone : le serveur refuserait dans les deux cas.
   */
  onReport?: (message: ChatMessage) => void;
  /**
   * Transfère le message vers d'autres canaux (Lot 4c). Absent = pas d'action.
   * L'action n'est jamais proposée sur un tombstone ni sur un message sans
   * texte : les pièces jointes ne sont pas copiées par un transfert.
   */
  onForward?: (message: ChatMessage) => void;
  /** Uniquement si une vraie route profil existe (admin). */
  onViewProfile?: (member: MentionCandidate) => void;
  /**
   * Accusé de lecture de l'appelant (« Lu », « Lu par 2/3 »). Affiché
   * UNIQUEMENT sous la DERNIÈRE bulle de l'appelant : répéter « Lu » sous
   * chaque message noierait le fil et suggérerait un statut par message alors
   * que le curseur serveur est celui du canal.
   */
  readReceiptLabel?: string | null;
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

/** « 1 réponse », « 3 réponses », « Aucune réponse » — jamais « 0 réponses ». */
export function replyCountLabel(count: number): string {
  const value = Math.max(0, Math.trunc(Number(count) || 0));
  if (value === 0) return 'Aucune réponse';
  return value === 1 ? '1 réponse' : `${value} réponses`;
}

/**
 * Libellé accessible du badge de fil non lu. Distinct de `replyCountLabel` :
 * le compteur de réponses décrit tout le fil, ce badge ne décrit que les
 * réponses postérieures au curseur de lecture de l'appelant.
 */
export function threadUnreadLabel(count: number): string {
  const value = Math.max(0, Math.trunc(Number(count) || 0));
  if (value === 0) return 'Aucune réponse non lue';
  return value === 1 ? '1 réponse non lue' : `${value} réponses non lues`;
}

/** Résumé court de la dernière réponse, affiché sous la racine du fil. */
export function lastReplyLabel(value: string | null): string | null {
  if (!value) return null;
  const date = parseDate(value);
  if (!date) return null;
  return `Dernière réponse ${dayLabel(value)} à ${timeFormatter.format(date)}`;
}

/**
 * Les six réactions autorisées, dans l'ordre d'affichage. L'emoji est une
 * représentation purement visuelle ; le contrat réseau ne transporte que le
 * code stable (`thumbs_up`, `heart`, …).
 */
export const MESSAGE_REACTIONS: ReadonlyArray<{
  code: ChatReactionCode;
  emoji: string;
  label: string;
}> = [
  { code: 'thumbs_up', emoji: '👍', label: 'J’aime' },
  { code: 'heart', emoji: '❤️', label: 'J’adore' },
  { code: 'laugh', emoji: '😂', label: 'Drôle' },
  { code: 'tada', emoji: '🎉', label: 'Bravo' },
  { code: 'eyes', emoji: '👀', label: 'Je regarde' },
  { code: 'check', emoji: '✅', label: 'Validé' },
];

export interface ReactionChip {
  code: ChatReactionCode;
  emoji: string;
  label: string;
  count: number;
  reactedByMe: boolean;
}

/**
 * Transforme l'agrégat serveur en chips affichables.
 *
 * Ordre FIXE (celui de `MESSAGE_REACTIONS`), pas celui du serveur : deux
 * messages qui portent les mêmes réactions restent visuellement alignés. Les
 * codes inconnus ou les compteurs nuls sont ignorés — l'UI ne peut pas créer
 * de chip fantôme si le serveur ajoute un code plus tard.
 */
export function buildReactionChips(
  reactions: ChatReaction[] | null | undefined,
): ReactionChip[] {
  const byCode = new Map((reactions ?? []).map((entry) => [entry.reaction, entry]));
  return MESSAGE_REACTIONS.flatMap((definition) => {
    const aggregate = byCode.get(definition.code);
    if (!aggregate || aggregate.count <= 0) return [];
    return [
      {
        code: definition.code,
        emoji: definition.emoji,
        label: definition.label,
        count: aggregate.count,
        reactedByMe: aggregate.reactedByMe === true,
      },
    ];
  });
}

function authorLabel(message: ChatMessage, currentUserId?: number | null): string {
  if (message.authorId !== null && message.authorId === currentUserId) return 'Vous';
  return message.authorName?.trim() || 'Auteur supprimé';
}

/**
 * Un message est transférable s'il existe encore et porte du TEXTE.
 *
 * Un message « pièce jointe seule » a un corps vide : le serveur refuse un
 * transfert sans texte (`forward_empty_body`) et recopier l'image serait un
 * autre contrat. L'action est donc masquée, pas seulement désactivée.
 */
export function canForwardMessage(
  message: Pick<ChatMessage, 'body' | 'deletedAt'>,
): boolean {
  return message.deletedAt === null && message.body.trim().length > 0;
}

/**
 * Libellé de provenance d'un transfert — jamais un lien vers le message
 * d'origine (un direct ne doit pas révéler son canal source).
 */
export function forwardedFromLabel(
  message: Pick<ChatMessage, 'forwardedFromMessageId' | 'forwardedFromAuthorName'>,
): string | null {
  if (
    message.forwardedFromMessageId === null ||
    message.forwardedFromMessageId === undefined
  ) {
    return null;
  }
  const name = message.forwardedFromAuthorName?.trim();
  return `Transféré de ${name && name.length > 0 ? name : 'un collègue'}`;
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

/**
 * Petit sélecteur d'emoji, ancré sous la barre d'actions du message.
 *
 * Aucun bouton n'est imbriqué dans un autre : le déclencheur et le panneau
 * sont FRÈRES dans un conteneur `relative`. Chaque emoji est un bouton
 * `aria-pressed` (l'utilisateur a-t-il déjà réagi ?), le panneau est un groupe
 * nommé, Échap referme et rend le focus au déclencheur.
 */
function ReactionPicker({
  messageId,
  reactions,
  align,
  onToggle,
}: {
  messageId: number;
  reactions: ChatReaction[];
  align: 'start' | 'end';
  onToggle: (messageId: number, reaction: ChatReactionCode) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  return (
    <div ref={rootRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label="Réagir au message"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title="Réagir"
        className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-accent-foreground"
      >
        <SmilePlus className="h-3 w-3" aria-hidden="true" />
      </button>

      {open && (
        <div
          id={popoverId}
          role="group"
          aria-label="Choisir une réaction"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            close();
          }}
          className={cn(
            'absolute bottom-full z-30 mb-1 flex items-center gap-0.5 rounded-full border border-border bg-card p-1 text-card-foreground shadow-lg',
            align === 'end' ? 'right-0' : 'left-0',
          )}
        >
          {MESSAGE_REACTIONS.map((definition) => {
            const active = reactions.some(
              (entry) => entry.reaction === definition.code && entry.reactedByMe,
            );
            return (
              <button
                key={definition.code}
                type="button"
                onClick={() => {
                  onToggle(messageId, definition.code);
                  close();
                }}
                aria-label={`${definition.label} (${definition.emoji})`}
                aria-pressed={active}
                title={definition.label}
                className={cn(
                  'inline-flex h-8 w-8 items-center justify-center rounded-full text-base leading-none transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active && 'bg-primary/10 ring-1 ring-primary/30',
                )}
              >
                <span aria-hidden="true">{definition.emoji}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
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
  onToggleReaction,
  onToggleBookmark,
  onTogglePin,
  pinnedMessageIds,
  highlightMessageId = null,
  onOpenThread,
  onDirectAuthor,
  onMentionAuthor,
  onReport,
  onForward,
  onViewProfile,
  readReceiptLabel = null,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const previousCountRef = useRef(0);
  const prependRef = useRef<{ height: number; top: number } | null>(null);

  // Dernière bulle active de l'appelant : seule celle-ci porte l'accusé. Un
  // message supprimé ne reçoit jamais de libellé (le curseur ne le concerne pas).
  const lastOwnMessageId = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (
        message.authorId !== null &&
        message.authorId === currentUserId &&
        message.deletedAt === null
      ) {
        return message.id;
      }
    }
    return null;
  }, [messages, currentUserId]);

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
            // Une réponse de fil ne propose JAMAIS l'action de fil : un seul
            // niveau d'imbrication, décidé par le serveur et reflété ici.
            const isReply = message.parentMessageId !== null;
            const replyCount = Math.max(0, Math.trunc(Number(message.replyCount) || 0));
            const threadUnread = Math.max(0, Math.trunc(Number(message.threadUnread) || 0));
            const lastReply = lastReplyLabel(message.lastReplyAt);
            const canReply = !isReply && !deleted && Boolean(onOpenThread);
            const segments = deleted ? [] : splitMentions(message.body, members);
            const canEdit = own && !deleted && Boolean(onEdit);
            const canDelete = (own || canModerate) && !deleted && Boolean(onDelete);
            const canReact = !deleted && Boolean(onToggleReaction);
            const bookmarked = message.bookmarked === true;
            const canBookmark = Boolean(onToggleBookmark);
            const pinned = pinnedMessageIds?.has(message.id) === true;
            // Une réponse de fil ne peut pas être épinglée : le bandeau du
            // canal ne pointe que vers des racines.
            const canPin = !isReply && !deleted && Boolean(onTogglePin);
            const busy = busyMessageId === message.id;
            const chips = deleted ? [] : buildReactionChips(message.reactions);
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
            // Signalement : ni son propre message, ni un message supprimé.
            const canReport = !own && !deleted && Boolean(onReport);
            // Transfert : tout message encore vivant avec du texte (l'action
            // est masquée pour une pièce jointe seule, cf. le service).
            const canForward = !deleted && Boolean(onForward) && canForwardMessage(message);
            const forwardedLabel = deleted ? null : forwardedFromLabel(message);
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
                  className={cn(
                    'flex flex-col gap-0.5 rounded-md transition-shadow',
                    own ? 'items-end' : 'items-start',
                    highlightMessageId === message.id &&
                      'ring-2 ring-primary/50 ring-offset-2 ring-offset-background',
                  )}
                  data-message-id={message.id}
                  data-highlighted={highlightMessageId === message.id || undefined}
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
                      <>
                        {forwardedLabel && (
                          <span
                            data-forwarded-from={message.forwardedFromMessageId}
                            className={cn(
                              'mb-1 flex w-fit items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                              own
                                ? 'bg-primary-foreground/20 text-primary-foreground'
                                : 'bg-primary/10 text-primary',
                            )}
                          >
                            <Forward className="h-3 w-3" aria-hidden="true" />
                            {forwardedLabel}
                          </span>
                        )}
                        {(message.body.trim().length > 0 ||
                          (message.attachments ?? []).length === 0) && (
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
                        {(message.attachments ?? []).length > 0 && (
                          <div
                            className={cn(
                              'flex flex-wrap gap-2',
                              message.body.trim().length > 0 && 'mt-1.5',
                            )}
                            aria-label="Pièces jointes"
                          >
                            {(message.attachments ?? []).map((attachment) => (
                              <AttachmentPreview
                                key={attachment.id}
                                attachment={attachment}
                                own={own}
                              />
                            ))}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                  {own && !deleted && message.id === lastOwnMessageId && readReceiptLabel && (
                    <span
                      className="px-1 pt-0.5 text-[11px] text-muted-foreground"
                      data-read-receipt={message.id}
                    >
                      {readReceiptLabel}
                    </span>
                  )}
                  {chips.length > 0 && (
                    <div
                      className={cn(
                        'flex flex-wrap items-center gap-1 px-1 pt-0.5',
                        own && 'justify-end',
                      )}
                    >
                      {chips.map((chip) => {
                        const content = (
                          <>
                            <span aria-hidden="true">{chip.emoji}</span>
                            <span className="tabular-nums">{chip.count}</span>
                          </>
                        );
                        const chipClass = cn(
                          'inline-flex min-h-[24px] items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] leading-none transition-colors',
                          chip.reactedByMe
                            ? 'border-primary/40 bg-primary/10 text-primary'
                            : 'border-border bg-background/80 text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                          onToggleReaction && 'cursor-pointer',
                        );
                        return onToggleReaction ? (
                          <button
                            key={chip.code}
                            type="button"
                            onClick={() => onToggleReaction(message.id, chip.code)}
                            aria-label={`${chip.label} : ${chip.count} réaction${chip.count > 1 ? 's' : ''}`}
                            aria-pressed={chip.reactedByMe}
                            title={`${chip.label} — ${chip.count}`}
                            className={chipClass}
                          >
                            {content}
                          </button>
                        ) : (
                          <span
                            key={chip.code}
                            className={chipClass}
                            aria-label={`${chip.label} : ${chip.count} réaction${chip.count > 1 ? 's' : ''}`}
                          >
                            {content}
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {!isReply && replyCount > 0 && (
                    <div className={cn('px-1 pt-0.5', own && 'self-end')}>
                      {onOpenThread ? (
                        <button
                          type="button"
                          onClick={() => onOpenThread(message)}
                          aria-label={`Ouvrir le fil : ${replyCountLabel(replyCount)}${lastReply ? `, ${lastReply.toLowerCase()}` : ''}`}
                          title="Ouvrir le fil de discussion"
                          className="inline-flex min-h-[28px] items-center gap-1.5 rounded-full px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <MessageSquare className="h-3 w-3" aria-hidden="true" />
                          <span>{replyCountLabel(replyCount)}</span>
                          {lastReply && (
                            <span className="font-normal text-muted-foreground">· {lastReply}</span>
                          )}
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          <MessageSquare className="h-3 w-3" aria-hidden="true" />
                          <span>{replyCountLabel(replyCount)}</span>
                          {lastReply && <span>· {lastReply}</span>}
                        </span>
                      )}
                    </div>
                  )}
                  {!isReply && threadUnread > 0 && (
                    <div className={cn('px-1 pt-0.5', own && 'self-end')}>
                      <span
                        data-thread-unread={threadUnread}
                        aria-label={threadUnreadLabel(threadUnread)}
                        title={threadUnreadLabel(threadUnread)}
                        className="inline-flex min-h-[24px] items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-[11px] font-semibold tabular-nums text-primary-foreground"
                      >
                        <Bell className="h-3 w-3" aria-hidden="true" />
                        {threadUnread}
                      </span>
                    </div>
                  )}
                  {(canBookmark ||
                    canPin ||
                    canReact ||
                    canEdit ||
                    canDelete ||
                    canReply ||
                    canForward ||
                    canReport) && (
                    <div
                      className={cn(
                        'flex items-center gap-1 px-1 text-muted-foreground opacity-80 transition-opacity hover:opacity-100 focus-within:opacity-100',
                        own && 'justify-end',
                      )}
                    >
                      {canBookmark && (
                        <button
                          type="button"
                          onClick={() => onToggleBookmark?.(message)}
                          aria-label={bookmarked ? 'Retirer des signets' : 'Ajouter aux signets'}
                          aria-pressed={bookmarked}
                          title={bookmarked ? 'Retirer des signets' : 'Ajouter aux signets'}
                          className={cn(
                            'inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-accent-foreground',
                            bookmarked && 'text-primary',
                          )}
                        >
                          {bookmarked ? (
                            <BookmarkCheck className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Bookmark className="h-3 w-3" aria-hidden="true" />
                          )}
                        </button>
                      )}
                      {canPin && (
                        <button
                          type="button"
                          onClick={() => onTogglePin?.(message)}
                          aria-label={pinned ? 'Désépingler le message' : 'Épingler le message'}
                          aria-pressed={pinned}
                          title={pinned ? 'Désépingler' : 'Épingler'}
                          className={cn(
                            'inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-accent-foreground',
                            pinned && 'text-primary',
                          )}
                        >
                          {pinned ? (
                            <PinOff className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Pin className="h-3 w-3" aria-hidden="true" />
                          )}
                        </button>
                      )}
                      {canReply && (
                        <button
                          type="button"
                          onClick={() => onOpenThread?.(message)}
                          aria-label="Répondre dans un fil"
                          title="Répondre dans un fil"
                          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-accent-foreground"
                        >
                          <MessageSquare className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                      {canReact && (
                        <ReactionPicker
                          messageId={message.id}
                          reactions={message.reactions ?? []}
                          align={own ? 'end' : 'start'}
                          onToggle={onToggleReaction!}
                        />
                      )}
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
                      {canForward && (
                        <button
                          type="button"
                          onClick={() => onForward?.(message)}
                          disabled={busy}
                          aria-label="Transférer le message"
                          title="Transférer (les pièces jointes ne sont pas copiées)"
                          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                        >
                          <Forward className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                      {canReport && (
                        <button
                          type="button"
                          onClick={() => onReport?.(message)}
                          disabled={busy}
                          aria-label="Signaler le message"
                          title="Signaler à la modération"
                          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                        >
                          <Flag className="h-3 w-3" aria-hidden="true" />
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
