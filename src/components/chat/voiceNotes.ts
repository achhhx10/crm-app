/**
 * Notes vocales — helpers PURS partagés par le composeur et ses tests.
 *
 * Aucun de ces helpers ne touche `MediaRecorder`, `navigator` ou `window` au
 * chargement du module : le composeur peut être importé en SSR (rendu statique
 * des tests) sans provoquer de `ReferenceError`. La demande de permission
 * micro intervient uniquement au clic sur le bouton d'enregistrement.
 */

/** Durée maximale d'une note vocale, imposée côté client ET documentée à l'UI. */
export const VOICE_NOTE_MAX_SECONDS = 60;

/**
 * Conteneurs réellement produits par MediaRecorder, du plus au moins préféré.
 * Les variantes `codecs=opus` sont demandées en premier car elles donnent le
 * meilleur rapport qualité/poids ; `audio/mp4` couvre Safari, `audio/ogg`
 * Firefox. Le serveur ne retient que le MIME de base après sniffing.
 */
export const VOICE_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
] as const;

export type VoiceMimeCandidate = (typeof VOICE_MIME_CANDIDATES)[number];

/** Sous-ensemble de `MediaRecorder` utile au choix du format (testable sans DOM). */
export interface AudioRecorderSupport {
  isTypeSupported?: (mimeType: string) => boolean;
}

/**
 * MIME « nu » : minuscules, paramètres `;codecs=…` retirés.
 *
 * Le DTO d'attachement et la validation serveur ne connaissent que
 * `audio/webm`, `audio/mp4` et `audio/ogg` ; conserver `codecs=opus` dans le
 * nom de fichier ou le type du Blob ferait diverger l'UI du contrat API.
 */
export function normalizeAudioMime(mime: string | null | undefined): string {
  if (typeof mime !== 'string') return '';
  return (mime.split(';')[0] ?? '').trim().toLowerCase();
}

/**
 * Premier format supporté par le constructeur `MediaRecorder` fourni.
 *
 * Reçoit le constructeur (et non une instance) pour rester testable en Node :
 * `pickAudioMimeType(MediaRecorder)`. Retourne `null` si le constructeur est
 * absent, ne possède pas `isTypeSupported`, ou n'accepte aucun candidat.
 */
export function pickAudioMimeType(
  recorder: AudioRecorderSupport | null | undefined,
): VoiceMimeCandidate | null {
  if (!recorder || typeof recorder.isTypeSupported !== 'function') return null;
  for (const candidate of VOICE_MIME_CANDIDATES) {
    try {
      if (recorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // Un navigateur peut lever sur certains types : on essaie le suivant.
    }
  }
  return null;
}

const AUDIO_FILE_EXTENSION: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
};

/**
 * Nom de fichier présentable et sûr : `note-vocale-AAAAMMJJ-HHMMSS.ext`.
 *
 * Le serveur re-sniffe les octets et peut renommer ; ce nom sert surtout à
 * l'affichage et au bouton de téléchargement. L'extension suit le conteneur
 * (M4A pour `audio/mp4`, comme le repli serveur).
 */
export function voiceNoteFilename(
  mime: string | null | undefined,
  at: Date = new Date(),
): string {
  const extension = AUDIO_FILE_EXTENSION[normalizeAudioMime(mime)] ?? 'webm';
  const date = at instanceof Date && Number.isFinite(at.getTime()) ? at : new Date(0);
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
  return `note-vocale-${stamp}.${extension}`;
}

/** `65` → `1:05`, `0` → `0:00`. Valeurs négatives/NaN ramenées à zéro. */
export function formatVoiceDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

const RECORDER_ERROR_MESSAGES: Record<string, string> = {
  NotAllowedError:
    'Accès au micro refusé. Autorisez le microphone dans les réglages du navigateur.',
  SecurityError:
    'Le navigateur bloque l’accès au micro sur cette page. Vérifiez qu’elle est servie en HTTPS.',
  NotFoundError: 'Aucun microphone détecté sur cet appareil.',
  NotReadableError: 'Le microphone est déjà utilisé par une autre application.',
  AbortError: 'L’enregistrement a été interrompu. Réessayez.',
};

/**
 * Message français pour une erreur `getUserMedia`/MediaRecorder.
 *
 * Les noms de `DOMException` sont la seule information stable entre
 * navigateurs : on ne tente pas d'afficher leur `message` (localisé et souvent
 * technique). Tout cas inconnu reçoit un repli actionnable.
 */
export function voiceRecorderErrorMessage(error: unknown): string {
  const name =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'name' in error
        ? String((error as { name?: unknown }).name ?? '')
        : '';
  return (
    RECORDER_ERROR_MESSAGES[name] ??
    'Impossible d’enregistrer la note vocale. Vérifiez votre microphone et réessayez.'
  );
}

/**
 * Le navigateur peut-il enregistrer de l'audio ? Sûr en SSR.
 *
 * On vérifie la présence des APIs, pas la permission : celle-ci ne peut être
 * demandée qu'après un geste utilisateur, au clic sur le bouton micro.
 */
export function canRecordAudio(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  try {
    return (
      typeof MediaRecorder !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function'
    );
  } catch {
    return false;
  }
}

/**
 * Faut-il arrêter automatiquement l'enregistrement ?
 *
 * Utilisé à la fois par le timer d'affichage et par le timeout « dur » de
 * 60 secondes. Une valeur non finie ne doit jamais déclencher l'arrêt.
 */
export function shouldAutoStop(
  elapsedSeconds: number,
  maxSeconds: number = VOICE_NOTE_MAX_SECONDS,
): boolean {
  if (!Number.isFinite(elapsedSeconds)) return false;
  return elapsedSeconds >= maxSeconds;
}
