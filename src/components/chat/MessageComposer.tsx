import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  Check,
  File as FileIcon,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Loader2,
  Mic,
  Paperclip,
  RotateCw,
  Send,
  Square,
  X,
} from 'lucide-react';
import {
  CHAT_ATTACHMENT_MAX,
  CHAT_AUDIO_MIME_TYPES,
  CHAT_FILE_EXTRA_MIME_TYPES,
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_MIME_TYPES,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MIME_TYPES,
  chatAttachmentErrorMessage,
  type ChatAttachment,
} from '../../lib/api';
import { cn } from '../../lib/utils';
import { attachmentFileIconKind, formatAttachmentSize } from './AttachmentPreview';
import {
  applyMention,
  extractMentionIds,
  filterMentionCandidates,
  findMentionQuery,
  type MentionCandidate,
} from './mentions';
import {
  VOICE_NOTE_MAX_SECONDS,
  canRecordAudio,
  formatVoiceDuration,
  normalizeAudioMime,
  pickAudioMimeType,
  shouldAutoStop,
  voiceNoteFilename,
  voiceRecorderErrorMessage,
} from './voiceNotes';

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
/** Ancien nom du plafond image/audio (2 Mio), conservé pour les appelants. */
export const MAX_ATTACHMENT_BYTES = CHAT_IMAGE_MAX_BYTES;
export const MAX_IMAGE_BYTES = CHAT_IMAGE_MAX_BYTES;
export const MAX_FILE_BYTES = CHAT_FILE_MAX_BYTES;
export const ACCEPTED_IMAGE_TYPES = CHAT_IMAGE_MIME_TYPES;
/**
 * MIME documentaires acceptés par le sélecteur. DOCX/XLSX sont des archives
 * ZIP : le serveur les stocke sous `application/zip` après sniffing, mais le
 * navigateur a besoin de leur MIME/extension pour les proposer.
 */
export const ACCEPTED_FILE_TYPES = [
  ...CHAT_FILE_MIME_TYPES,
  ...CHAT_FILE_EXTRA_MIME_TYPES,
] as const;
export const ACCEPTED_ATTACHMENT_TYPES = [
  ...CHAT_IMAGE_MIME_TYPES,
  ...CHAT_AUDIO_MIME_TYPES,
  ...ACCEPTED_FILE_TYPES,
] as const;
/** Extensions doublées dans l'`accept` : certains OS ignorent les MIME longs. */
export const ACCEPTED_ATTACHMENT_EXTENSIONS = [
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.webm',
  '.mp4',
  '.ogg',
  '.pdf',
  '.zip',
  '.docx',
  '.xlsx',
] as const;

/**
 * Le brouillon serveur ne remplace le textarea que tant que l'utilisateur n'a
 * pas frappé. Fonction pure : le rendu statique et les tests peuvent vérifier
 * la règle sans DOM.
 */
export function shouldApplyInitialBody(dirty: boolean): boolean {
  return !dirty;
}

export type ChatComposerAttachmentKind = 'image' | 'audio' | 'file';

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp)$/i;
const AUDIO_EXTENSIONS = /\.(webm|mp4|m4a|ogg|opus)$/i;
const FILE_EXTENSIONS = /\.(pdf|zip|docx|xlsx)$/i;

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Type métier du fichier choisi, avant tout réseau.
 *
 * Le MIME déclaré suffit dans l'immense majorité des cas ; quand le navigateur
 * ne sait pas (chaîne vide ou `application/octet-stream`, fréquent pour les
 * archives), l'extension tranche. Le serveur re-sniffe ensuite les octets.
 */
export function detectChatAttachmentKind(file: {
  name: string;
  type: string;
}): ChatComposerAttachmentKind | null {
  const declared = (file.type || '').toLowerCase();
  if ((CHAT_IMAGE_MIME_TYPES as readonly string[]).includes(declared)) return 'image';
  if (
    (CHAT_AUDIO_MIME_TYPES as readonly string[]).includes(declared) ||
    declared === 'audio/x-m4a'
  ) {
    return 'audio';
  }
  if (
    declared === 'application/pdf' ||
    declared === 'application/zip' ||
    declared === 'application/x-zip-compressed' ||
    declared === DOCX_MIME ||
    declared === XLSX_MIME
  ) {
    return 'file';
  }
  if (declared === '' || declared === 'application/octet-stream') {
    if (IMAGE_EXTENSIONS.test(file.name)) return 'image';
    if (AUDIO_EXTENSIONS.test(file.name)) return 'audio';
    if (FILE_EXTENSIONS.test(file.name)) return 'file';
  }
  return null;
}

/** Icône de chip pour un document : pdf, zip, docx, xlsx ou générique. */
export const chatFileIconKind = attachmentFileIconKind;

/**
 * Validation LOCALE (rapide, avant réseau) : taille et type déclaré/extension.
 * Elle applique la bonne borne selon le type — 2 Mio image/audio, 10 Mio
 * document — mais ne remplace pas le sniffing serveur par signature binaire :
 * un GIF renommé `.png` passera ici puis sera refusé en 415.
 */
export function validateChatAttachment(file: {
  name: string;
  type: string;
  size: number;
}): string | null {
  if (file.size <= 0) return 'Fichier vide.';
  const kind = detectChatAttachmentKind(file);
  if (!kind) {
    return 'Format non supporté : images (JPEG, PNG, WebP), audio (WebM, MP4, OGG), PDF, ZIP, DOCX ou XLSX.';
  }
  if (kind === 'file') {
    if (file.size > MAX_FILE_BYTES) return 'Fichier trop volumineux : 10 Mio maximum.';
    return null;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return kind === 'audio'
      ? 'Note vocale trop volumineuse : 2 Mio maximum.'
      : 'Image trop volumineuse : 2 Mio maximum.';
  }
  return null;
}

export interface ChatComposerContextValue {
  uploadAttachment: (
    file: File,
    onProgress?: (percent: number) => void,
  ) => Promise<ChatAttachment | null>;
}

/** Icône du chip document, choisie par extension (aucun accès DOM). */
function ChatFileChipIcon({ filename, className }: { filename: string; className?: string }) {
  const iconKind = chatFileIconKind(filename);
  const Icon =
    iconKind === 'zip'
      ? FileArchive
      : iconKind === 'xlsx'
        ? FileSpreadsheet
        : iconKind === 'pdf'
          ? FileText
          : iconKind === 'docx'
            ? FileText
            : FileIcon;
  return <Icon className={className} aria-hidden="true" />;
}

/** Fourni par `ChatPage` pour le canal actif — partagé avec le panneau de fil. */
export const ChatComposerContext = React.createContext<ChatComposerContextValue | null>(null);

interface PendingAttachment {
  key: string;
  file: File;
  /** Object URL local, uniquement pour les aperçus image/audio. */
  previewUrl?: string;
  progress: number;
  status: 'uploading' | 'ready' | 'error';
  attachment?: ChatAttachment;
  error?: string;
  /** Une note vocale, une image et un document n'ont pas le même rendu. */
  kind: ChatComposerAttachmentKind;
  /** Durée annoncée au moment de l'arrêt (secondes), uniquement pour l'audio. */
  durationSeconds?: number;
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
  const [recording, setRecording] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const attachmentKeyRef = useRef(0);
  // L'enregistrement audio vit hors du state React pour les ressources
  // impératives (flux, MediaRecorder, timers). Le state ne sert qu'à l'UI.
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recorderMimeRef = useRef<string>('audio/webm');
  const recordingStartedAtRef = useRef(0);
  const recordingDurationRef = useRef(0);
  const elapsedTimerRef = useRef<number | null>(null);
  const autoStopTimerRef = useRef<number | null>(null);
  const cancelRecordingRef = useRef(false);
  const stoppingRecorderRef = useRef(false);
  const startingRecorderRef = useRef(false);
  const mountedRef = useRef(true);
  const stopRecordingRef = useRef<(cancel?: boolean) => void>(() => {});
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
  const busy = sending || submitting || uploading || recording;
  // `canRecordAudio` est un helper SSR-safe : en rendu statique (tests Node) il
  // répond false et le micro n'apparaît pas, sans jamais toucher à getUserMedia.
  const recorderSupported = canRecordAudio();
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
  // révocation, chaque aperçu fuit un blob entier en mémoire. Le démontage
  // coupe aussi le micro : quitter le canal pendant un enregistrement ne doit
  // jamais laisser une piste active en arrière-plan.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRecordingRef.current = true;
      clearRecordingTimers();
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Recorder déjà arrêté : rien à libérer de plus.
        }
      }
      mediaRecorderRef.current = null;
      stopMediaStream();
      for (const entry of attachmentsRef.current) {
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
      }
    };
  }, []);

  // Le timeout de 60 s et l'intervalle d'affichage sont créés dans le handler
  // de clic ; ils appellent toujours la version courante de `stopRecording`.
  useEffect(() => {
    stopRecordingRef.current = stopRecording;
  });

  // Un onglet passé en arrière-plan peut voir ses timers throttlés : on arrête
  // explicitement à la perte de visibilité, ce qui borne aussi la durée réelle.
  useEffect(() => {
    if (!recording) return;
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') stopRecordingRef.current(false);
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [recording]);

  // Perte du droit d'écrire (canal désélectionné, envoi en cours) : on
  // n'enregistre pas dans le vide.
  useEffect(() => {
    if (disabled && recording) stopRecordingRef.current(false);
  }, [disabled, recording]);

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
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    updateAttachments((current) => current.filter((entry) => entry.key !== key));
    setAttachmentError(null);
  };

  const uploadErrorMessage = (entry: PendingAttachment) =>
    entry.kind === 'audio'
      ? 'Envoi de la note vocale impossible.'
      : entry.kind === 'file'
        ? 'Envoi du fichier impossible.'
        : 'Envoi de l’image impossible.';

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
              : { ...item, status: 'error', error: uploadErrorMessage(entry) }
            : item,
        ),
      );
    } catch (error) {
      updateAttachments((current) =>
        current.map((item) =>
          item.key === entry.key
            ? { ...item, status: 'error', error: chatAttachmentErrorMessage(error, uploadErrorMessage(entry)) }
            : item,
        ),
      );
    }
  };

  /**
   * Relance un envoi en échec SANS recréer la pièce jointe : l'utilisateur
   * garde le même fichier, le même aperçu et le même compteur de 3.
   */
  const retryUpload = (entry: PendingAttachment) => {
    if (entry.status !== 'error') return;
    const retry: PendingAttachment = {
      ...entry,
      status: 'uploading',
      progress: 0,
      error: undefined,
    };
    updateAttachments((current) => current.map((item) => (item.key === entry.key ? retry : item)));
    void startUpload(retry);
  };

  /** Timers d'enregistrement : arrêt idempotent, comme les pistes du flux. */
  function clearRecordingTimers() {
    if (elapsedTimerRef.current !== null) {
      window.clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    if (autoStopTimerRef.current !== null) {
      window.clearTimeout(autoStopTimerRef.current);
      autoStopTimerRef.current = null;
    }
  }

  function stopMediaStream() {
    const stream = mediaStreamRef.current;
    mediaStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
  }

  /**
   * Fin d'enregistrement : libère micro/timers, puis crée la pièce jointe
   * audio et lance son upload. `cancel` jette les chunks sans rien ajouter.
   */
  function finalizeRecording() {
    const recorder = mediaRecorderRef.current;
    const cancelled = cancelRecordingRef.current;
    const mime = normalizeAudioMime(recorder?.mimeType || recorderMimeRef.current) || 'audio/webm';
    const chunks = audioChunksRef.current;
    audioChunksRef.current = [];

    clearRecordingTimers();
    stopMediaStream();
    mediaRecorderRef.current = null;
    stoppingRecorderRef.current = false;
    cancelRecordingRef.current = false;
    if (mountedRef.current) setRecording(false);

    if (cancelled || !mountedRef.current) return;

    const blob = new Blob(chunks, { type: mime });
    const measured = Math.round((Date.now() - recordingStartedAtRef.current) / 1000);
    const duration = Math.max(
      1,
      Math.min(VOICE_NOTE_MAX_SECONDS, recordingDurationRef.current || measured),
    );
    recordingDurationRef.current = 0;

    if (blob.size <= 0) {
      setRecordingError('L’enregistrement est vide. Réessayez.');
      return;
    }
    if (blob.size > MAX_ATTACHMENT_BYTES) {
      setRecordingError('Note vocale trop volumineuse : 2 Mio maximum.');
      return;
    }
    if (attachmentsRef.current.length >= MAX_ATTACHMENTS) {
      setRecordingError('Trois pièces jointes maximum par message.');
      return;
    }

    const file = new File([blob], voiceNoteFilename(mime), { type: mime });
    const entry: PendingAttachment = {
      key: `attachment-${++attachmentKeyRef.current}`,
      file,
      previewUrl: URL.createObjectURL(file),
      progress: 0,
      status: 'uploading',
      kind: 'audio',
      durationSeconds: duration,
    };
    updateAttachments((list) => [...list, entry]);
    void startUpload(entry);
  }

  /** Arrêt demandé par l'utilisateur, le timer de 60 s ou la perte de focus. */
  function stopRecording(cancel = false) {
    if (cancel) cancelRecordingRef.current = true;
    if (stoppingRecorderRef.current) return;
    const recorder = mediaRecorderRef.current;
    if (!recorder) {
      clearRecordingTimers();
      stopMediaStream();
      if (mountedRef.current) setRecording(false);
      return;
    }
    stoppingRecorderRef.current = true;
    try {
      if (recorder.state === 'inactive') finalizeRecording();
      else recorder.stop();
    } catch {
      finalizeRecording();
    }
  }

  /**
   * Démarre un enregistrement. `getUserMedia` n'est appelé QUE depuis ce
   * handler de clic : aucune permission n'est demandée au montage ni au rendu.
   */
  async function startRecording() {
    if (disabled || busy || recording || startingRecorderRef.current) return;
    setRecordingError(null);
    if (!composerContext) {
      setRecordingError('Enregistrement indisponible pour ce canal.');
      return;
    }
    if (attachmentsRef.current.length >= MAX_ATTACHMENTS) {
      setRecordingError('Trois pièces jointes maximum par message.');
      return;
    }
    if (!canRecordAudio()) {
      setRecordingError('L’enregistrement audio n’est pas disponible dans ce navigateur.');
      return;
    }
    const mimeType = pickAudioMimeType(
      typeof MediaRecorder === 'undefined' ? null : MediaRecorder,
    );
    if (!mimeType) {
      setRecordingError('Aucun format audio compatible n’est pris en charge par ce navigateur.');
      return;
    }

    startingRecorderRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      mediaStreamRef.current = stream;
      const recorder = new MediaRecorder(stream, { mimeType });
      recorderMimeRef.current = mimeType;
      audioChunksRef.current = [];
      cancelRecordingRef.current = false;
      stoppingRecorderRef.current = false;
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) audioChunksRef.current.push(event.data);
      };
      recorder.onstop = () => finalizeRecording();
      recorder.onerror = (event) => {
        const error = (event as ErrorEvent).error ?? event;
        if (mountedRef.current) setRecordingError(voiceRecorderErrorMessage(error));
        // Un enregistrement en erreur est jeté : on ne téléverse pas un
        // conteneur potentiellement tronqué.
        stopRecordingRef.current(true);
      };
      mediaRecorderRef.current = recorder;
      recorder.start(250);
      recordingStartedAtRef.current = Date.now();
      recordingDurationRef.current = 0;
      setElapsedSeconds(0);
      setRecording(true);

      elapsedTimerRef.current = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordingStartedAtRef.current) / 1000);
        const capped = Math.min(VOICE_NOTE_MAX_SECONDS, elapsed);
        recordingDurationRef.current = capped;
        if (!mountedRef.current) return;
        setElapsedSeconds(capped);
        if (shouldAutoStop(elapsed)) stopRecordingRef.current(false);
      }, 250);
      // Filet de sécurité indépendant de l'intervalle (onglets throttlés) :
      // la note ne dépasse jamais 60 s de contenu.
      autoStopTimerRef.current = window.setTimeout(
        () => stopRecordingRef.current(false),
        VOICE_NOTE_MAX_SECONDS * 1000,
      );
    } catch (error) {
      stopMediaStream();
      mediaRecorderRef.current = null;
      if (mountedRef.current) setRecordingError(voiceRecorderErrorMessage(error));
    } finally {
      startingRecorderRef.current = false;
    }
  }

  /** Annule sans uploader (bouton Annuler de la barre d'enregistrement). */
  function cancelRecording() {
    setRecordingError(null);
    stopRecording(true);
  }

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
      const kind = detectChatAttachmentKind(file);
      if (!kind) {
        setAttachmentError(`${file.name} : format non supporté.`);
        continue;
      }
      const key = `attachment-${++attachmentKeyRef.current}`;
      entries.push({
        key,
        file,
        // Un document n'a pas d'aperçu : inutile de charger 10 Mio en mémoire
        // pour un object URL qui ne serait jamais affiché.
        previewUrl: kind === 'file' ? undefined : URL.createObjectURL(file),
        progress: 0,
        status: 'uploading',
        kind,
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
      if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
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
              className={cn(
                'relative overflow-hidden rounded-xl border bg-background',
                entry.kind === 'file' ? 'w-64 max-w-full' : entry.kind === 'audio' ? 'w-56' : 'w-24',
              )}
            >
              {entry.kind === 'file' ? (
                <div className="flex w-full items-start gap-2 py-2 pl-2 pr-8">
                  <span
                    className={cn(
                      'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                      entry.status === 'error'
                        ? 'bg-destructive/10 text-destructive'
                        : 'bg-primary/10 text-primary',
                    )}
                  >
                    <ChatFileChipIcon filename={entry.file.name} className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1 text-[10px] leading-tight">
                    <p className="truncate font-medium" title={entry.file.name}>
                      {entry.file.name}
                    </p>
                    <p className="tabular-nums text-muted-foreground">
                      {formatAttachmentSize(entry.file.size)}
                    </p>
                    {entry.status === 'uploading' ? (
                      <p className="flex items-center gap-1 text-muted-foreground" aria-live="polite">
                        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        {entry.progress}%
                      </p>
                    ) : entry.status === 'ready' ? (
                      <p className="flex items-center gap-1 text-primary">
                        <Check className="h-3 w-3" aria-hidden="true" />
                        Prêt
                      </p>
                    ) : (
                      <div className="flex items-center gap-1">
                        <p className="text-destructive" title={entry.error}>
                          Échec
                        </p>
                        <button
                          type="button"
                          onClick={() => retryUpload(entry)}
                          aria-label={`Réessayer l’envoi de ${entry.file.name}`}
                          title="Réessayer"
                          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <RotateCw className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ) : entry.kind === 'audio' ? (
                <audio
                  src={entry.previewUrl}
                  controls
                  preload="metadata"
                  aria-label={`Aperçu de ${entry.file.name}`}
                  className="h-20 w-full px-1 py-2"
                />
              ) : (
                <img
                  src={entry.previewUrl}
                  alt={`Aperçu de ${entry.file.name}`}
                  className="h-20 w-full object-cover"
                />
              )}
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
              {entry.kind !== 'file' && (
                <div className="px-1.5 py-1 text-[10px] leading-tight">
                  <p className="truncate" title={entry.file.name}>
                    {entry.file.name}
                  </p>
                  {entry.kind === 'audio' && entry.durationSeconds ? (
                    <p className="tabular-nums text-muted-foreground">
                      {formatVoiceDuration(entry.durationSeconds)}
                    </p>
                  ) : null}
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
                    <div className="flex items-center gap-1">
                      <p className="text-destructive" title={entry.error}>
                        Échec
                      </p>
                      <button
                        type="button"
                        onClick={() => retryUpload(entry)}
                        aria-label={`Réessayer l’envoi de ${entry.file.name}`}
                        title="Réessayer"
                        className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <RotateCw className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              )}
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
            'Envoi de la pièce jointe impossible.'}
        </p>
      )}

      {recording && (
        <div
          role="status"
          aria-live="polite"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs"
        >
          <span className="h-2 w-2 animate-pulse rounded-full bg-destructive" aria-hidden="true" />
          <span className="font-medium text-destructive">Enregistrement…</span>
          <span className="tabular-nums text-muted-foreground">
            {formatVoiceDuration(elapsedSeconds)} / {formatVoiceDuration(VOICE_NOTE_MAX_SECONDS)}
          </span>
          <button
            type="button"
            onClick={cancelRecording}
            aria-label="Annuler l’enregistrement"
            title="Annuler et supprimer la note vocale"
            className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-background hover:text-destructive"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            Annuler
          </button>
        </div>
      )}

      {recordingError && (
        <p role="alert" className="mb-2 px-1 text-[11px] text-destructive">
          {recordingError}
        </p>
      )}

      <div className="flex items-end gap-2">
        {composerContext && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept={[
                ...ACCEPTED_ATTACHMENT_TYPES,
                ...ACCEPTED_ATTACHMENT_EXTENSIONS,
              ].join(',')}
              multiple
              className="hidden"
              aria-label="Choisir des fichiers à joindre"
              onChange={(event) => addFiles(event.target.files)}
            />
            <button
              type="button"
              onClick={openAttachmentPicker}
              disabled={disabled || busy}
              aria-label="Joindre un fichier"
              title="Joindre un fichier (images, audio, PDF, ZIP, DOCX, XLSX — 2 Mio image/audio, 10 Mio document)"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </button>
            {recorderSupported && (
              <button
                type="button"
                onClick={() => (recording ? stopRecording(false) : void startRecording())}
                disabled={disabled || (!recording && busy)}
                aria-label={
                  recording
                    ? 'Arrêter et joindre la note vocale'
                    : 'Enregistrer une note vocale'
                }
                aria-pressed={recording}
                title={
                  recording
                    ? `Arrêter et joindre (${formatVoiceDuration(VOICE_NOTE_MAX_SECONDS)} max)`
                    : `Enregistrer une note vocale (${formatVoiceDuration(VOICE_NOTE_MAX_SECONDS)} max)`
                }
                className={cn(
                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50',
                  recording
                    ? 'bg-destructive/10 text-destructive hover:bg-destructive/20'
                    : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                )}
              >
                {recording ? (
                  <Square className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Mic className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            )}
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
          {sending || submitting || uploading ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-4 w-4" aria-hidden="true" />
          )}
          <span className="hidden sm:inline">
            {sending || submitting || uploading ? 'Envoi…' : 'Envoyer'}
          </span>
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
