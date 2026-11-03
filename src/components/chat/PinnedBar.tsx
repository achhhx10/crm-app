import React, { useId } from 'react';
import { ChevronDown, ChevronUp, Loader2, MessageSquare, Pin, PinOff } from 'lucide-react';
import type { ChatPin } from '../../lib/api';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from '../ui/focus';

/**
 * Bandeau des messages épinglés d'un canal (Lot 4a).
 *
 * Toujours au-dessus du fil, replié par défaut. Il ne charge rien lui-même :
 * `useChat` possède l'état et le serveur reste l'autorité. Le menu du canal
 * (« Messages épinglés ») déplie ce bandeau ; un clic sur une épingle demande
 * à la page un saut vers le message (ou l'ouverture de son fil s'il n'est plus
 * dans la page de messages chargée).
 *
 * Aucun dialogue modal : c'est un panneau inline, pas une modale — le nombre
 * de portées de modale de la messagerie reste inchangé.
 */

const PREVIEW_MAX = 120;

/** Aplatit un corps multiligne et le borne pour l'aperçu du bandeau. */
export function pinPreview(body: string, maxLength = PREVIEW_MAX): string {
  const singleLine = (body ?? '').replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return 'Message sans texte';
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
}

/** « Aucun message épinglé », « 1 message épinglé », « N messages épinglés ». */
export function pinnedCountLabel(count: number): string {
  const value = Math.max(0, Math.trunc(Number(count) || 0));
  if (value === 0) return 'Aucun message épinglé';
  return value === 1 ? '1 message épinglé' : `${value} messages épinglés`;
}

/** Nom d'auteur stable, jamais une chaîne vide. */
export function pinAuthorLabel(name: string | null | undefined): string {
  return name?.trim() || 'Auteur supprimé';
}

export interface PinnedBarProps {
  pins: ChatPin[];
  loading?: boolean;
  expanded: boolean;
  onToggle: () => void;
  /** Saut vers la racine : scroll si présente, sinon ouverture du fil. */
  onJump: (pin: ChatPin) => void;
  /** Absent = lecture seule (canal archivé, ou action indisponible). */
  onUnpin?: (pin: ChatPin) => void;
}

export function PinnedBar({
  pins,
  loading = false,
  expanded,
  onToggle,
  onJump,
  onUnpin,
}: PinnedBarProps) {
  const panelId = useId();

  // Rien à montrer tant qu'aucune épingle n'existe et que le panneau n'a pas
  // été demandé explicitement par le menu du canal.
  if (!loading && pins.length === 0 && !expanded) return null;

  return (
    <section
      aria-label="Messages épinglés"
      data-pin-count={pins.length}
      className="border-b bg-muted/30"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        className={cn(
          'flex min-h-10 w-full items-center gap-2 px-4 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground',
          FOCUS_RING,
        )}
      >
        <Pin className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{pinnedCountLabel(pins.length)}</span>
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        {expanded ? (
          <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
      </button>

      {expanded && (
        <div id={panelId} className="max-h-56 overflow-y-auto px-2 pb-2">
          {loading ? (
            <p className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Chargement des messages épinglés…
            </p>
          ) : pins.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              Aucun message épinglé dans ce canal. Utilisez l’action « Épingler » d’un
              message racine.
            </p>
          ) : (
            <ul className="space-y-1">
              {pins.map((pin) => {
                const author = pinAuthorLabel(pin.authorName);
                return (
                  <li
                    key={pin.messageId}
                    className="flex items-start gap-1 rounded-md bg-card/80 px-2 py-1.5"
                    data-pinned-message-id={pin.messageId}
                  >
                    <button
                      type="button"
                      onClick={() => onJump(pin)}
                      aria-label={`Aller au message épinglé de ${author}`}
                      title="Aller au message"
                      className={cn(
                        'flex min-h-9 min-w-0 flex-1 items-start gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-accent/60',
                        FOCUS_RING,
                      )}
                    >
                      <MessageSquare
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[11px] font-medium text-foreground">
                          {author}
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {pinPreview(pin.body)}
                        </span>
                      </span>
                    </button>
                    {onUnpin && (
                      <button
                        type="button"
                        onClick={() => onUnpin(pin)}
                        aria-label={`Désépingler le message de ${author}`}
                        title="Désépingler"
                        className={cn(
                          'mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive',
                          FOCUS_RING,
                        )}
                      >
                        <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
