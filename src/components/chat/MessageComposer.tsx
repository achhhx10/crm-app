import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AtSign, Loader2, Send } from 'lucide-react';
import { cn } from '../../lib/utils';
import {
  applyMention,
  extractMentionIds,
  filterMentionCandidates,
  findMentionQuery,
  type MentionCandidate,
} from './mentions';

/**
 * Composeur de message.
 *
 * La mention est déduite du TEXTE au moment de l'envoi : le picker ne transmet
 * pas un id « sélectionné » qui pourrait se désynchroniser si l'utilisateur
 * efface le nom. C'est la même fonction pure (`extractMentionIds`) qui résout
 * le texte affiché et la liste `mentions` envoyée au serveur, lequel revalide
 * chaque id contre les membres réels du canal.
 */

const MAX_LENGTH = 2000;
const MENTION_LIST_ID = 'chat-mention-options';

interface MessageComposerProps {
  members: MentionCandidate[];
  onSend: (body: string, mentions: number[]) => Promise<unknown>;
  sending: boolean;
  disabled?: boolean;
  channelName: string;
  /** Identifiant DOM du textarea : unique quand deux composeurs coexistent. */
  composerId?: string;
  /** Libellé accessible du champ ; par défaut « Votre message dans #canal ». */
  label?: string;
  /** Placeholder ; par défaut celui du canal. */
  placeholder?: string;
}

export function MessageComposer({
  members,
  onSend,
  sending,
  disabled = false,
  channelName,
  composerId = 'chat-composer',
  label,
  placeholder,
}: MessageComposerProps) {
  const [body, setBody] = useState('');
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const mentionQuery = useMemo(() => findMentionQuery(body, caret), [body, caret]);
  const candidates = useMemo(
    () => (mentionQuery ? filterMentionCandidates(members, mentionQuery.query) : []),
    [members, mentionQuery],
  );
  const pickerKey = mentionQuery ? `${mentionQuery.start}:${mentionQuery.query}` : null;
  const pickerOpen =
    Boolean(mentionQuery) && candidates.length > 0 && dismissedKey !== pickerKey;
  const selectedIndex = candidates.length === 0 ? 0 : Math.min(activeIndex, candidates.length - 1);
  const busy = sending || submitting;

  // Remise à zéro de la sélection à chaque nouvelle requête : le premier
  // candidat est celui que la touche Entrée choisira.
  useEffect(() => {
    setActiveIndex(0);
  }, [pickerKey]);

  // Hauteur auto, bornée : le composeur grandit avec le texte sans pousser le
  // fil hors de l'écran au-delà de quelques lignes.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [body]);

  const focusAt = (position: number) => {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(position, position);
    });
  };

  const chooseMention = (candidate: MentionCandidate) => {
    if (!mentionQuery) return;
    const next = applyMention(body, caret, mentionQuery, candidate);
    if (next.text.length > MAX_LENGTH) return;
    setBody(next.text);
    setCaret(next.caret);
    setDismissedKey(null);
    focusAt(next.caret);
  };

  const insertAtSign = () => {
    if (body.length >= MAX_LENGTH) return;
    const position = Math.min(caret, body.length);
    const next = `${body.slice(0, position)}@${body.slice(position)}`;
    setBody(next);
    setCaret(position + 1);
    setDismissedKey(null);
    focusAt(position + 1);
  };

  const submit = async () => {
    const trimmed = body.trim();
    if (!trimmed || busy || disabled) return;
    setSubmitting(true);
    try {
      await onSend(trimmed, extractMentionIds(trimmed, members));
      setBody('');
      setCaret(0);
      setDismissedKey(null);
      focusAt(0);
    } catch {
      // Le message reste dans le composeur : l'erreur est affichée par la page
      // et l'utilisateur peut réessayer sans retaper son texte.
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (pickerOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % candidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((index) => (index - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        chooseMention(candidates[selectedIndex]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedKey(pickerKey);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const handleChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    setBody(event.target.value);
    setCaret(event.target.selectionStart ?? event.target.value.length);
    setDismissedKey(null);
  };

  const handleSelect = (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
    setCaret(event.currentTarget.selectionStart ?? 0);
  };

  return (
    <div className="relative border-t bg-card/60 p-3 sm:p-4">
      {pickerOpen && (
        <div
          id={MENTION_LIST_ID}
          role="listbox"
          aria-label="Membres à mentionner"
          className="absolute bottom-full left-3 right-3 z-20 mb-2 max-h-64 overflow-y-auto rounded-xl border bg-card p-1 shadow-lg sm:left-4 sm:right-4 md:max-w-md"
        >
          {candidates.map((candidate, index) => (
            <button
              key={candidate.id}
              id={`chat-mention-option-${candidate.id}`}
              type="button"
              role="option"
              aria-selected={index === selectedIndex}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chooseMention(candidate)}
              className={cn(
                'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors',
                index === selectedIndex ? 'bg-primary/10 text-foreground' : 'hover:bg-muted',
              )}
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                {candidate.name.charAt(0).toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
              {candidate.role && (
                <span className="shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">
                  {candidate.role === 'admin' ? 'Admin' : 'Agent'}
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      <div className="flex items-end gap-2">
        <button
          type="button"
          onClick={insertAtSign}
          disabled={disabled || busy}
          aria-label="Insérer une mention"
          title="Mentionner un membre"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
        >
          <AtSign className="h-4 w-4" />
        </button>

        <div className="min-w-0 flex-1">
          <label htmlFor={composerId} className="sr-only">
            {label ?? `Votre message dans #${channelName}`}
          </label>
          <textarea
            ref={textareaRef}
            id={composerId}
            value={body}
            rows={1}
            maxLength={MAX_LENGTH}
            disabled={disabled}
            onChange={handleChange}
            onSelect={handleSelect}
            onClick={handleSelect}
            onKeyDown={handleKeyDown}
            placeholder={
              placeholder ??
              (disabled
                ? 'Sélectionnez un canal pour écrire'
                : 'Écrire un message… (@ pour mentionner)')
            }
            aria-expanded={pickerOpen}
            aria-controls={pickerOpen ? MENTION_LIST_ID : undefined}
            aria-autocomplete="list"
            aria-activedescendant={
              pickerOpen ? `chat-mention-option-${candidates[selectedIndex]?.id}` : undefined
            }
            className="max-h-40 min-h-[44px] w-full resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-sm leading-relaxed outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
          />
        </div>

        <button
          type="button"
          onClick={() => void submit()}
          disabled={disabled || busy || body.trim().length === 0}
          aria-label="Envoyer le message"
          className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 sm:px-4"
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-4 w-4" aria-hidden="true" />
          )}
          <span className="hidden sm:inline">{busy ? 'Envoi…' : 'Envoyer'}</span>
        </button>
      </div>

      <div className="mt-1.5 flex items-center justify-between gap-3 px-1 text-[11px] text-muted-foreground">
        <span className="hidden sm:inline">Entrée pour envoyer · Maj+Entrée pour une ligne</span>
        <span className="sm:hidden">Maj+Entrée : nouvelle ligne</span>
        <span
          className={cn('tabular-nums', body.length > MAX_LENGTH - 100 && 'font-medium text-destructive')}
          aria-live="polite"
        >
          {body.length}/{MAX_LENGTH}
        </span>
      </div>
    </div>
  );
}
