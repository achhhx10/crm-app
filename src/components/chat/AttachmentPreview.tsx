import React, { useEffect, useState } from 'react';
import { Download, FileWarning, Loader2, RotateCw } from 'lucide-react';
import { chatAttachmentBlob, type ChatAttachment } from '../../lib/api';
import { cn } from '../../lib/utils';

/**
 * APERÇU D'UNE PIÈCE JOINTE REÇUE.
 *
 * Les octets ne sont PAS dans le DTO du message : ce composant fait un fetch
 * authentifié (`chatAttachmentBlob`), puis crée un object URL local. Un
 * `<img src="/api/chat/attachments/…">` échouerait car il ne porte pas le jeton
 * (et l'API peut être sur une autre origine en production).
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

export type AttachmentPreviewKind = 'image' | 'audio' | 'file';

/** Branche d'aperçu choisie à partir du MIME servi par l'API (pur, SSR-safe). */
export function attachmentPreviewKind(
  mime: string | null | undefined,
): AttachmentPreviewKind {
  const normalized = (mime ?? '').toLowerCase();
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  return 'file';
}

export interface AttachmentPreviewProps {
  attachment: ChatAttachment;
  /** Message de l'utilisateur courant : bordure/alignement différents. */
  own?: boolean;
}

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; url: string; size: number }
  | { status: 'error' };

export function AttachmentPreview({ attachment, own = false }: AttachmentPreviewProps) {
  const [state, setState] = useState<PreviewState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;

    setState({ status: 'loading' });
    void chatAttachmentBlob(attachment.id)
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
  }, [attachment.id, attempt]);

  const kind = attachmentPreviewKind(attachment.mime);
  const isImage = kind === 'image';
  const isAudio = kind === 'audio';
  const label = attachment.filename || (isAudio ? 'Note vocale' : 'Image');

  return (
    <figure
      className={cn(
        'max-w-full overflow-hidden rounded-xl border shadow-sm',
        own ? 'border-primary-foreground/25 bg-primary-foreground/10' : 'border-border bg-background',
      )}
      data-attachment-id={attachment.id}
    >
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
        ) : isAudio ? (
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
        ) : (
          <a
            href={state.url}
            download={attachment.filename}
            className="flex min-h-[72px] w-56 items-center gap-2 px-3 py-3 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
          </a>
        ))}

      <figcaption className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] text-muted-foreground">
        <span className="min-w-0 truncate" title={label}>
          {label}
        </span>
        <span className="shrink-0 tabular-nums">
          {formatAttachmentSize(state.status === 'ready' ? state.size : attachment.size)}
        </span>
      </figcaption>
    </figure>
  );
}

export default AttachmentPreview;
