import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AtSign, Check, Loader2, Paperclip, Send, X } from 'lucide-react';
import {
  CHAT_ATTACHMENT_MAX,
  CHAT_ATTACHMENT_MAX_BYTES,
  CHAT_ATTACHMENT_MIME_TYPES,
  type ChatAttachment,
} from '../../lib/api';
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
 *
 * PIÈCES JOINTES : le composeur ne connaît pas le canal. `ChatComposerContext`
 * lui fournit la fonction d'upload du canal ouvert ; le panneau de fil, qui
 * réutilise ce composant, hérite donc des mêmes pièces jointes sans second
 * protocole. Sans provider (rendu isolé, tests), le trombone est absent.
 */

const MAX_LENGTH = 2000;
const MENTION_LIST_ID = 'chat-mention-options';

/** Bornes exposées aux tests et au rendu : miroir exact du contrat serveur. */
export const MAX_ATTACHMENTS = CHAT_ATTACHMENT_MAX;
export const MAX_ATTACHMENT_BYTES = CHAT_ATTACHMENT_MAX_BYTES;
export const ACCEPTED_IMAGE_TYPES = CHAT_ATTACHMENT_MIME_TYPES;

/**
 * Le brouillon serveur ne remplace le textarea que tant que l'utilisateur n'a
 * pas frappé. Fonction pure : le rendu statique et les tests peuvent vérifier
 * la règle sans DOM.
 */
export function shouldApplyInitialBody(dirty: boolean): boolean {
  return !dirty;
}

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp)$/i;

/**
 * Validation LOCALE (rapide, avant réseau) : taille et type déclaré/extension.
 * Elle ne remplace pas le sniffing serveur par signature binaire — un fichier
 * GIF renommé `.png` passera ici puis sera refusé en 415.
 */
export function validateChatAttachment(file: {
  name: string;
  type: string;
  size: number;
}): string | null {
  if (file.size <= 0) return 'Fichier vide.';
  if (file.size > MAX_ATTACHMENT_BYTES) return 'Image trop volumineuse : 2 Mio maximum.';
  const declared = (file.type || '').toLowerCase();
  const allowed =
    (ACCEPTED_IMAGE_TYPES as readonly string[]).includes(declared) ||
    (declared === '' && IMAGE_EXTENSIONS.test(file.name));
  if (!allowed) return 'Format non supporté : JPEG, PNG ou WebP uniquement.';
  return null;
}

export interface ChatComposerContextValue {
  uploadAttachment: (
    file: File,
    onProgress?: (percent: number) => void,
  ) => Promise<ChatAttachment | null>;
}

/** Fourni par `ChatPage` pour le canal actif — partagé avec le panneau de fil. */
export const ChatComposerContext = React.createContext<ChatComposerContextValue | null>(null);

interface PendingAttachment {
  key: string;
  file: File;
  previewUrl: string;
  progress: number;
  status: 'uploading' | 'ready' | 'error';
  attachment?: ChatAttachment;
  error?: string;
}

interface MessageComposerProps {
  members: MentionCandidate[];
  onSend: (body: string, mentions: number[], attachmentIds?: number[]) => Promise<unknown>;
  sending: boolean;
  disabled?: boolean;
  channelName: string;
  /** Identifiant DOM du textarea : unique quand deux composeurs coexistent. */
  composerId?: string;
  /** Libellé accessible du champ ; par défaut « Votre message dans #canal ». */
  label?: string;
  /** Placeholder ; par défaut celui du canal. */
  placeholder?: string;
  /** Corps restauré du brouillon serveur (appliqué avant la première frappe). */
  initialBody?: string;
  /** Frappe : le parent débounce l'enregistrement du brouillon. */
  onDraftChange?: (body: string) => void;
  /** Blur : enregistrement immédiat du brouillon courant. */
  onDraftSave?: () => void;
  /** Appelé UNIQUEMENT après un envoi réussi (suppression du brouillon). */
  onDraftClear?: () => void | Promise<void>;
  /**
   * Frappe : appelé à CHAQUE changement du textarea. Le throttle (2,5 s) et le
   * filtrage canal/fil vivent dans `useChat` : le composeur reste bête et ne
   * connaît ni le réseau ni l'identité de l'utilisateur.
   */
  onTyping?: () => void;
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
  initialBody,
  onDraftChange,
  onDraftSave,
  onDraftClear,
  onTyping,
}: MessageComposerProps) {
  const [body, setBody] = useState('');
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const attachmentKeyRef = useRef(0);
  // `false` jusqu'à la première frappe : seul cet état autorise `initialBody`
  // à remplacer le textarea. Une restauration tardive n'écrase jamais du texte
  // déjà saisi.
  const dirtyRef = useRef(false);
  const composerContext = useContext(ChatComposerContext);

  const mentionQuery = useMemo(() => findMentionQuery(body, caret), [body, caret]);
  const candidates = useMemo(
    () => (mentionQuery ? filterMentionCandidates(members, mentionQuery.query) : []),
    [members, mentionQuery],
  );
  const pickerKey = mentionQuery ? `${mentionQuery.start}:${mentionQuery.query}` : null;
  const pickerOpen =
    Boolean(mentionQuery) && candidates.length > 0 && dismissedKey !== pickerKey;
  const selectedIndex = candidates.length === 0 ? 0 : Math.min(activeIndex, candidates.length - 1);
  const uploading = attachments.some((entry) => entry.status === 'uploading');
  const readyAttachments = attachments
    .filter((entry) => entry.status === 'ready' && entry.attachment)
    .map((entry) => entry.attachment as ChatAttachment);
  const busy = sending || submitting || uploading;
  const canSend =
    !disabled &&
    !busy &&
    (body.trim().length > 0 || readyAttachments.length > 0);

  const updateAttachments = (updater: (current: PendingAttachment[]) => PendingAttachment[]) => {
    const next = updater(attachmentsRef.current);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  // Les object URLs vivent jusqu'au retrait ou au démontage : sans cette
  // révocation, chaque aperçu fuit un blob entier en mémoire.
  useEffect(() => {
    return () => {
      for (const entry of attachmentsRef.current) {
        URL.revokeObjectURL(entry.previewUrl);
      }
    };
  }, []);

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

  // Restauration serveur : uniquement tant que l'utilisateur n'a pas frappé.
  // Sans ce garde, un GET lent écraserait le début de saisie (perte de texte).
  useEffect(() => {
    if (!shouldApplyInitialBody(dirtyRef.current)) return;
    const next = initialBody ?? '';
    setBody(next);
    setCaret(next.length);
  }, [initialBody]);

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
    dirtyRef.current = true;
    setBody(next.text);
    setCaret(next.caret);
    setDismissedKey(null);
    onDraftChange?.(next.text);
    focusAt(next.caret);
  };

  const insertAtSign = () => {
    if (body.length >= MAX_LENGTH) return;
    const position = Math.min(caret, body.length);
    const next = `${body.slice(0, position)}@${body.slice(position)}`;
    dirtyRef.current = true;
    setBody(next);
    setCaret(position + 1);
    setDismissedKey(null);
    onDraftChange?.(next);
    focusAt(position + 1);
  };

  const openAttachmentPicker = () => {
    if (disabled || busy || !composerContext) return;
    fileInputRef.current?.click();
  };

  const removeAttachment = (key: string) => {
    const target = attachmentsRef.current.find((entry) => entry.key === key);
    if (target) URL.revokeObjectURL(target.previewUrl);
    updateAttachments((current) => current.filter((entry) => entry.key !== key));
    setAttachmentError(null);
  };

  const startUpload = async (entry: PendingAttachment) => {
    const upload = composerContext?.uploadAttachment;
    if (!upload) {
      updateAttachments((current) =>
        current.map((item) =>
          item.key === entry.key
            ? { ...item, status: 'error', error: 'Upload indisponible pour ce canal.' }
            : item,
        ),
      );
      return;
    }
    try {
      const attachment = await upload(entry.file, (percent) => {
        updateAttachments((current) =>
          current.map((item) =>
            item.key === entry.key ? { ...item, progress: Math.max(0, Math.min(100, percent)) } : item,
          ),
        );
      });
      updateAttachments((current) =>
        current.map((item) =>
          item.key === entry.key
            ? attachment
              ? { ...item, status: 'ready', progress: 100, attachment }
              : { ...item, status: 'error', error: 'Envoi de l’image impossible.' }
            : item,
        ),
      );
    } catch {
      updateAttachments((current) =>
        current.map((item) =>
          item.key === entry.key
            ? { ...item, status: 'error', error: 'Envoi de l’image impossible.' }
            : item,
        ),
      );
    }
  };

  /**
   * Ajoute et valide les fichiers choisis. Le plafond de 3 est compté sur les
   * pièces DÉJÀ présentes (prêtes, en cours ou en erreur) : un fichier refusé
   * ne doit pas laisser croire qu'on peut en ajouter un quatrième.
   */
  const addFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachmentError(null);
    const current = attachmentsRef.current;
    const incoming = Array.from(files);
    if (current.length + incoming.length > MAX_ATTACHMENTS) {
      setAttachmentError(`Trois pièces jointes maximum par message.`);
      return;
    }

    const entries: PendingAttachment[] = [];
    for (const file of incoming) {
      const validation = validateChatAttachment(file);
      if (validation) {
        setAttachmentError(`${file.name} : ${validation}`);
        continue;
      }
      const key = `attachment-${++attachmentKeyRef.current}`;
      entries.push({
        key,
        file,
        previewUrl: URL.createObjectURL(file),
        progress: 0,
        status: 'uploading',
      });
    }
    if (entries.length === 0) return;
    updateAttachments((list) => [...list, ...entries]);
    for (const entry of entries) {
      void startUpload(entry);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const clearAttachments = () => {
    for (const entry of attachmentsRef.current) {
      URL.revokeObjectURL(entry.previewUrl);
    }
    updateAttachments(() => []);
    setAttachmentError(null);
  };

  const submit = async () => {
    const trimmed = body.trim();
    const attachmentIds = readyAttachments.map((attachment) => attachment.id);
    if ((!trimmed && attachmentIds.length === 0) || busy || disabled) return;
    setSubmitting(true);
    try {
      await onSend(
        trimmed,
        extractMentionIds(trimmed, members),
        attachmentIds.length > 0 ? attachmentIds : undefined,
      );
      setBody('');
      setCaret(0);
      setDismissedKey(null);
      dirtyRef.current = false;
      clearAttachments();
      focusAt(0);
      // Après succès uniquement : un envoi refusé doit conserver le brouillon.
      // Le hook annule le timer puis DELETE (file sérialisée, cf. useChatDraft).
      void onDraftClear?.();
    } catch {
      // Le message et les pièces jointes restent dans le composeur : l'erreur
      // est affichée par la page et l'utilisateur peut réessayer sans retaper.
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
    const next = event.target.value;
    dirtyRef.current = true;
    setBody(next);
    setCaret(event.target.selectionStart ?? next.length);
    setDismissedKey(null);
    onDraftChange?.(next);
    onTyping?.();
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

      {attachments.length > 0 && (
        <ul
          aria-label="Pièces jointes du message"
          className="mb-2 flex flex-wrap gap-2"
        >
          {attachments.map((entry) => (
            <li
              key={entry.key}
              className="relative w-24 overflow-hidden rounded-xl border bg-background"
            >
              <img
                src={entry.previewUrl}
                alt={`Aperçu de ${entry.file.name}`}
                className="h-20 w-full object-cover"
              />
              <button
                type="button"
                onClick={() => removeAttachment(entry.key)}
                disabled={submitting}
                aria-label={`Retirer ${entry.file.name}`}
                title="Retirer"
                className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-background/90 text-muted-foreground shadow transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <div className="px-1.5 py-1 text-[10px] leading-tight">
                <p className="truncate" title={entry.file.name}>
                  {entry.file.name}
                </p>
                {entry.status === 'uploading' ? (
                  <p className="flex items-center gap-1 text-muted-foreground" aria-live="polite">
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    {entry.progress}%
                  </p>
                ) : entry.status === 'ready' ? (
                  <p className="flex items-center gap-1 text-primary">
                    <Check className="h-3 w-3" aria-hidden="true" />
                    Prête
                  </p>
                ) : (
                  <p className="text-destructive" title={entry.error}>
                    Échec
                  </p>
                )}
              </div>
              {entry.status === 'uploading' && (
                <div
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={entry.progress}
                  aria-label={`Envoi de ${entry.file.name}`}
                  className="h-1 w-full bg-muted"
                >
                  <div
                    className="h-full bg-primary transition-[width]"
                    style={{ width: `${entry.progress}%` }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {(attachmentError || attachments.some((entry) => entry.status === 'error')) && (
        <p role="alert" className="mb-2 px-1 text-[11px] text-destructive">
          {attachmentError ??
            attachments.find((entry) => entry.status === 'error')?.error ??
            'Envoi de l’image impossible.'}
        </p>
      )}

      <div className="flex items-end gap-2">
        {composerContext && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPTED_IMAGE_TYPES.join(',')}
              multiple
              className="hidden"
              aria-label="Choisir des images à joindre"
              onChange={(event) => addFiles(event.target.files)}
            />
            <button
              type="button"
              onClick={openAttachmentPicker}
              disabled={disabled || busy}
              aria-label="Joindre une image"
              title="Joindre une image (JPEG, PNG, WebP — 2 Mio max)"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </button>
          </>
        )}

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
            onBlur={() => onDraftSave?.()}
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
          disabled={!canSend}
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
