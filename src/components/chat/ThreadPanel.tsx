import React from 'react';
import { Flag, Forward, Loader2, MessageSquare, X } from 'lucide-react';
import type { ChatMessage, ChatReactionCode } from '../../lib/api';
import { useChatDraft } from '../../hooks/useChatDraft';
import { cn } from '../../lib/utils';
import { MessageComposer } from './MessageComposer';
import { MessageList, canForwardMessage, forwardedFromLabel, lastReplyLabel, replyCountLabel, threadUnreadLabel } from './MessageList';
import { TypingIndicator } from './TypingIndicator';
import { splitMentions, type MentionCandidate } from './mentions';

/**
 * Panneau de fil (Lot 2).
 *
 * Un fil est un canal dans le canal : il montre le message racine, puis les
 * réponses dans l'ordre chronologique. Le panneau RÉUTILISE `MessageList` et
 * `MessageComposer` — pas de second rendu de message ni de second protocole
 * d'envoi. `MessageList` ne reçoit pas `onOpenThread` : une réponse ne peut
 * donc jamais proposer « Répondre dans un fil » (un seul niveau).
 *
 * Desktop : panneau latéral à droite du fil principal.
 * Mobile : vue pleine largeur pilotée par `ChatPage`.
 * Aucune pièce jointe ici : le Lot 2 ne touche pas au stockage.
 */

const timeFormatter = new Intl.DateTimeFormat('fr-FR', {
  hour: '2-digit',
  minute: '2-digit',
});

function timeLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : timeFormatter.format(date);
}

export interface ThreadPanelProps {
  root: ChatMessage;
  /** Canal de la racine : le brouillon de fil est scopé par ce canal. */
  channelId: number;
  replies: ChatMessage[];
  hasMore: boolean;
  loading: boolean;
  loadingOlder: boolean;
  sending: boolean;
  members: MentionCandidate[];
  currentUserId?: number | null;
  channelName: string;
  channelArchived?: boolean;
  canModerate?: boolean;
  busyMessageId?: number | null;
  onLoadOlder: () => void;
  onSend: (body: string, mentions: number[]) => Promise<unknown>;
  onClose: () => void;
  onEdit?: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
  onToggleReaction?: (messageId: number, reaction: ChatReactionCode) => void;
  /** Signale la racine ou une réponse (jamais un message dont on est l'auteur). */
  onReport?: (message: ChatMessage) => void;
  /** Transfère la racine ou une réponse (Lot 4c) ; jamais un tombstone. */
  onForward?: (message: ChatMessage) => void;
  /** Frappe des autres participants DU FIL (jamais celle du canal). */
  typingLabel?: string | null;
  /** Accusé de lecture de la dernière réponse de l'appelant. */
  readReceiptLabel?: string | null;
  /** Marque le fil ouvert comme lu (Lot 4a), sans toucher au canal. */
  onMarkThreadRead?: () => void;
  /** Signale la frappe dans ce fil (throttlé par `useChat`). */
  onTyping?: () => void;
}

export function ThreadPanel({
  root,
  channelId,
  replies,
  hasMore,
  loading,
  loadingOlder,
  sending,
  members,
  currentUserId,
  channelName,
  channelArchived = false,
  canModerate = false,
  busyMessageId = null,
  onLoadOlder,
  onSend,
  onClose,
  onEdit,
  onDelete,
  onToggleReaction,
  onReport,
  onForward,
  typingLabel = null,
  readReceiptLabel = null,
  onMarkThreadRead,
  onTyping,
}: ThreadPanelProps) {
  const deleted = root.deletedAt !== null;
  const own = root.authorId !== null && root.authorId === currentUserId;
  const authorName = own ? 'Vous' : root.authorName?.trim() || 'Auteur supprimé';
  const segments = deleted ? [] : splitMentions(root.body, members);
  const forwardedLabel = deleted ? null : forwardedFromLabel(root);
  const canForward = !deleted && Boolean(onForward) && canForwardMessage(root);
  const lastReply = lastReplyLabel(root.lastReplyAt);
  const replyCount = Math.max(0, Math.trunc(Number(root.replyCount) || 0));
  const threadUnread = Math.max(0, Math.trunc(Number(root.threadUnread) || 0));
  const composerDisabled = deleted || channelArchived;
  // Brouillon propre au fil : même utilisateur + même racine. Le composeur est
  // keyé par `root.id`, donc changer de fil repart d'un état vierge.
  const draft = useChatDraft({
    userId: currentUserId,
    channelId,
    parentMessageId: root.id,
  });

  return (
    <aside
      aria-label="Fil de discussion"
      className="flex min-h-0 w-full flex-col border-l bg-card"
    >
      <div className="flex items-start gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold tracking-tight">Fil de discussion</h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {replyCountLabel(replyCount)}
            {lastReply ? ` · ${lastReply}` : ''}
            {threadUnread > 0 ? ` · ${threadUnreadLabel(threadUnread)}` : ''}
          </p>
        </div>
        {threadUnread > 0 && onMarkThreadRead && (
          <button
            type="button"
            onClick={onMarkThreadRead}
            aria-label="Marquer le fil comme lu"
            title="Marquer le fil comme lu"
            className="min-h-[36px] shrink-0 rounded-md border border-input bg-background px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Marquer comme lu
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Fermer le fil"
          title="Fermer le fil"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <article
        aria-label="Message d’origine"
        className="border-b bg-muted/30 px-4 py-3"
      >
        <div className="flex flex-wrap items-baseline gap-x-2 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground/80">{authorName}</span>
          <time dateTime={root.createdAt}>{timeLabel(root.createdAt)}</time>
          {root.editedAt && !deleted && <span className="italic">· modifié</span>}
        </div>
        {forwardedLabel && (
          <span
            data-forwarded-from={root.forwardedFromMessageId}
            className="mt-1 flex w-fit items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
          >
            <Forward className="h-3 w-3" aria-hidden="true" />
            {forwardedLabel}
          </span>
        )}
        <div className="mt-1 text-sm">
          {deleted ? (
            <p className="italic text-muted-foreground">Message supprimé</p>
          ) : (
            <p className="whitespace-pre-wrap break-words">
              {segments.map((segment, index) =>
                segment.mentionId === null ? (
                  <React.Fragment key={index}>{segment.text}</React.Fragment>
                ) : (
                  <span
                    key={index}
                    className="rounded bg-primary/15 px-0.5 font-semibold text-primary"
                  >
                    {segment.text}
                  </span>
                ),
              )}
            </p>
          )}
        </div>
        {!deleted && (canForward || (!own && onReport)) && (
          <div className="mt-2 flex justify-end gap-1">
            {canForward && (
              <button
                type="button"
                onClick={() => onForward?.(root)}
                aria-label="Transférer le message"
                title="Transférer (les pièces jointes ne sont pas copiées)"
                className="inline-flex min-h-[32px] items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Forward className="h-3 w-3" aria-hidden="true" />
                Transférer
              </button>
            )}
            {!own && onReport && (
              <button
                type="button"
                onClick={() => onReport(root)}
                aria-label="Signaler le message"
                title="Signaler à la modération"
                className="inline-flex min-h-[32px] items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Flag className="h-3 w-3" aria-hidden="true" />
                Signaler
              </button>
            )}
          </div>
        )}
      </article>

      <div className="flex items-center justify-between border-b px-4 py-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Réponses
        </h3>
        <span className="text-[11px] tabular-nums text-muted-foreground">{replies.length}</span>
      </div>

      {loading && replies.length === 0 ? (
        <div className="flex flex-1 flex-col gap-3 p-4" aria-busy="true" aria-label="Chargement du fil">
          {[0, 1, 2].map((index) => (
            <div
              key={index}
              className={cn(
                'h-10 animate-pulse rounded-2xl bg-muted',
                index % 2 === 0 ? 'w-4/5' : 'ml-auto w-3/5',
              )}
            />
          ))}
        </div>
      ) : replies.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <MessageSquare className="h-7 w-7 text-muted-foreground/60" aria-hidden="true" />
          <p className="text-sm font-medium">Aucune réponse pour l’instant</p>
          <p className="max-w-xs text-xs text-muted-foreground">
            {composerDisabled
              ? 'Ce message a été supprimé : le fil reste consultable.'
              : 'Répondez ci-dessous pour démarrer la conversation dans ce fil.'}
          </p>
        </div>
      ) : (
        <MessageList
          messages={replies}
          members={members}
          currentUserId={currentUserId}
          channelName={channelName}
          loading={loading}
          loadingOlder={loadingOlder}
          hasMore={hasMore}
          onLoadOlder={onLoadOlder}
          canModerate={canModerate}
          busyMessageId={busyMessageId}
          onEdit={onEdit}
          onDelete={onDelete}
          onToggleReaction={onToggleReaction}
          onReport={onReport}
          onForward={onForward}
          readReceiptLabel={readReceiptLabel}
        />
      )}

      <TypingIndicator label={typingLabel} />

      <MessageComposer
        key={root.id}
        members={members}
        channelName={channelName}
        composerId="chat-thread-composer"
        label="Votre réponse dans le fil"
        placeholder={composerDisabled ? 'Ce message a été supprimé' : 'Répondre dans le fil…'}
        sending={sending}
        disabled={composerDisabled}
        onSend={onSend}
        initialBody={draft.initialBody}
        onDraftChange={draft.onChange}
        onDraftSave={() => void draft.saveNow()}
        onDraftClear={draft.clear}
        onTyping={onTyping}
      />
    </aside>
  );
}
