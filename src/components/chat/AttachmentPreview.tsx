import React, { useEffect, useState } from 'react';
import {
  Download,
  File,
  FileArchive,
  FileSpreadsheet,
  FileText,
  FileWarning,
  Loader2,
  RotateCw,
} from 'lucide-react';
import {
  chatAttachmentBlob,
  chatAttachmentErrorMessage,
  chatAttachmentKindForMime,
  downloadChatAttachment,
  type ChatAttachment,
  type ChatAttachmentKind,
} from '../../lib/api';
import { cn } from '../../lib/utils';

/**
 * APERÇU D'UNE PIÈCE JOINTE REÇUE.
 *
 * Les octets ne sont PAS dans le DTO du message : ce composant fait un fetch
 * authentifié (`chatAttachmentBlob`), puis crée un object URL local. Un
 * `<img src="/api/chat/attachments/…">` échouerait car il ne porte pas le jeton
 * (et l'API peut être sur une autre origine en production).
 *
 * Les images et notes vocales (≤ 2 Mio) sont chargées au montage pour
 * l'aperçu. Un document (PDF/ZIP ≤ 10 Mio) n'est JAMAIS aspiré au montage :
 * le chip ne déclenche le fetch qu'au clic, puis un téléchargement. Charger
 * 10 Mio à l'ouverture d'une conversation serait un gaspillage réseau et
 * mémoire.
 *
 * L'object URL est révoqué au démontage et à chaque rechargement — sans cela,
 * chaque image ouverte fuit son blob en mémoire.
 */

/** 1536 o → « 1,5 Ko ». Purement présentationnel. */
export function formatAttachmentSize(bytes: number): string {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} o`;
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0).replace('.', ',')} Ko`;
  }
  return `${(value / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`;
}

export type AttachmentPreviewKind = ChatAttachmentKind;

/** Branche d'aperçu choisie à partir du MIME servi par l'API (pur, SSR-safe). */
export function attachmentPreviewKind(
  mime: string | null | undefined,
): AttachmentPreviewKind {
  return chatAttachmentKindForMime(mime);
}

/**
 * Type d'aperçu effectif : `kind` du serveur (Lot 4d) prioritaire, repli MIME.
 * Les réponses antérieures et les fixtures n'ont pas `kind`.
 */
export function attachmentPreviewKindFor(
  attachment: Pick<ChatAttachment, 'mime'> & Partial<Pick<ChatAttachment, 'kind'>>,
): AttachmentPreviewKind {
  const declared = attachment.kind;
  if (declared === 'image' || declared === 'audio' || declared === 'file') {
    return declared;
  }
  return attachmentPreviewKind(attachment.mime);
}

/** Icône de chip document, choisie par extension (pur, sans DOM). */
export function attachmentFileIconKind(
  filename: string,
): 'pdf' | 'zip' | 'docx' | 'xlsx' | 'file' {
  const lower = (filename || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.xlsx')) return 'xlsx';
  if (lower.endsWith('.zip')) return 'zip';
  return 'file';
}

function AttachmentFileIcon({
  filename,
  className,
}: {
  filename: string;
  className?: string;
}) {
  const iconKind = attachmentFileIconKind(filename);
  const Icon =
    iconKind === 'zip'
      ? FileArchive
      : iconKind === 'xlsx'
        ? FileSpreadsheet
        : iconKind === 'pdf' || iconKind === 'docx'
          ? FileText
          : File;
  return <Icon className={className} aria-hidden="true" />;
}

export interface AttachmentPreviewProps {
  attachment: ChatAttachment;
  /** Message de l'utilisateur courant : bordure/alignement différents. */
  own?: boolean;
}

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; url: string; size: number }
  | { status: 'error' };

export function AttachmentPreview({ attachment, own = false }: AttachmentPreviewProps) {
  const kind = attachmentPreviewKindFor(attachment);
  const [state, setState] = useState<PreviewState>(() =>
    kind === 'file' ? { status: 'idle' } : { status: 'loading' },
  );
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    // Un document n'est pas un aperçu : aucun octet avant le clic.
    if (kind === 'file') {
      setState({ status: 'idle' });
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;

    setState({ status: 'loading' });
    void chatAttachmentBlob(attachment.id, kind)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ status: 'ready', url: objectUrl, size: blob.size });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, attempt, kind]);

  const isImage = kind === 'image';
  const isAudio = kind === 'audio';
  const label =
    attachment.filename || (isAudio ? 'Note vocale' : isImage ? 'Image' : 'Fichier');

  const downloadFile = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      await downloadChatAttachment({
        id: attachment.id,
        filename: attachment.filename,
        mime: attachment.mime,
        kind: 'file',
      });
    } catch (error) {
      setDownloadError(chatAttachmentErrorMessage(error, 'Téléchargement impossible.'));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <figure
      className={cn(
        'max-w-full overflow-hidden rounded-xl border shadow-sm',
        own ? 'border-primary-foreground/25 bg-primary-foreground/10' : 'border-border bg-background',
      )}
      data-attachment-id={attachment.id}
      data-attachment-kind={kind}
    >
      {isImage || isAudio ? (
        <>
          {state.status === 'loading' && (
            <div
              className="flex min-h-[96px] w-40 flex-col items-center justify-center gap-1.5 px-3 py-4 text-[11px] text-muted-foreground"
              aria-busy="true"
              aria-label={`Chargement de l’aperçu de ${label}`}
            >
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
              Chargement…
            </div>
          )}

          {state.status === 'error' && (
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
              className="flex min-h-[96px] w-40 flex-col items-center justify-center gap-1.5 px-3 py-4 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Réessayer de charger ${label}`}
            >
              <FileWarning className="h-5 w-5" aria-hidden="true" />
              <span className="flex items-center gap-1">
                <RotateCw className="h-3 w-3" aria-hidden="true" />
                Aperçu indisponible
              </span>
            </button>
          )}

          {state.status === 'ready' &&
            (isImage ? (
              <a
                href={state.url}
                target="_blank"
                rel="noopener noreferrer"
                title={`Ouvrir ${label} dans un nouvel onglet`}
                aria-label={`Ouvrir ${label} dans un nouvel onglet`}
                className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <img
                  src={state.url}
                  alt={label}
                  loading="lazy"
                  className="max-h-64 w-full max-w-xs object-cover"
                />
              </a>
            ) : (
              <div className="flex w-64 max-w-full flex-col gap-1 p-2">
                <audio
                  src={state.url}
                  controls
                  preload="metadata"
                  aria-label={`Écouter ${label}`}
                  className="w-full"
                >
                  Votre navigateur ne peut pas lire cette note vocale.
                </audio>
                <a
                  href={state.url}
                  download={attachment.filename}
                  className="inline-flex items-center gap-1.5 self-start rounded-md px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Télécharger
                </a>
              </div>
            ))}
        </>
      ) : (
        <button
          type="button"
          onClick={() => void downloadFile()}
          disabled={downloading}
          aria-busy={downloading}
          aria-label={`Télécharger ${label}`}
          title={`Télécharger ${label}`}
          className="flex min-h-[72px] w-64 max-w-full items-start gap-2 px-3 py-2.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait"
        >
          <span
            className={cn(
              'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
              downloadError ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary',
            )}
          >
            {downloading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <AttachmentFileIcon filename={attachment.filename} className="h-4 w-4" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium" title={label}>
              {label}
            </span>
            <span className="block text-[10px] tabular-nums text-muted-foreground">
              {formatAttachmentSize(attachment.size)}
            </span>
            <span
              className={cn(
                'mt-0.5 flex items-center gap-1 text-[11px]',
                downloadError ? 'text-destructive' : 'text-muted-foreground',
              )}
              aria-live="polite"
            >
              {downloading ? (
                <>
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  Téléchargement…
                </>
              ) : downloadError ? (
                <>
                  <FileWarning className="h-3 w-3" aria-hidden="true" />
                  {downloadError} Réessayer
                </>
              ) : (
                <>
                  <Download className="h-3 w-3" aria-hidden="true" />
                  Télécharger
                </>
              )}
            </span>
          </span>
        </button>
      )}

      {(isImage || isAudio) && (
        <figcaption className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] text-muted-foreground">
          <span className="min-w-0 truncate" title={label}>
            {label}
          </span>
          <span className="shrink-0 tabular-nums">
            {formatAttachmentSize(state.status === 'ready' ? state.size : attachment.size)}
          </span>
        </figcaption>
      )}
    </figure>
  );
}

export default AttachmentPreview;
