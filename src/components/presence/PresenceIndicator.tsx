import React from 'react';
import { Coffee, Wifi, WifiOff, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';

export type PresenceStatus = 'online' | 'pause' | 'off';

export interface PresenceMeta {
  label: string;
  /** Pastille : vert / ambre / gris. */
  dotClass: string;
  Icon: LucideIcon;
  iconClass: string;
}

/**
 * Couleurs et icônes de présence — UNE seule table pour « Aujourd'hui » et le
 * poste d'appel.
 *
 * L'indicateur d'appel (pastille pulsée « en ligne » du poste) reste séparé :
 * être joignable et être en train de téléphoner sont deux faits différents.
 */
export const PRESENCE_META: Record<PresenceStatus, PresenceMeta> = {
  online: {
    label: 'En ligne',
    dotClass: 'bg-success',
    Icon: Wifi,
    iconClass: 'text-success',
  },
  pause: {
    label: 'En pause',
    dotClass: 'bg-warning',
    Icon: Coffee,
    iconClass: 'text-warning',
  },
  off: {
    label: 'Hors ligne',
    dotClass: 'bg-muted-foreground/50',
    Icon: WifiOff,
    iconClass: 'text-destructive',
  },
};

export function presenceLabel(status: PresenceStatus): string {
  return PRESENCE_META[status]?.label ?? 'Hors ligne';
}

export interface PresenceIndicatorProps {
  status: PresenceStatus;
  /** Affiche le libellé à côté de l'icône (par défaut : icône + texte lecteur d'écran). */
  showLabel?: boolean;
  className?: string;
  /** Permet de masquer le libellé uniquement dans le rail desktop replié. */
  labelClassName?: string;
}

/**
 * Pastille + icône de présence, à poser juste avant le sélecteur de statut.
 *
 * Purement présentationnel : il ne lit ni n'écrit la présence, il rend l'état
 * déjà connu. `data-presence` permet aux tests et aux captures de vérifier la
 * couleur sans dépendre d'une classe Tailwind calculée.
 */
export function PresenceIndicator({
  status,
  showLabel = false,
  className,
  labelClassName,
}: PresenceIndicatorProps) {
  const meta = PRESENCE_META[status] ?? PRESENCE_META.off;
  const Icon = meta.Icon;

  return (
    <span
      data-presence={status}
      data-testid="presence-indicator"
      className={cn('inline-flex items-center gap-1.5', className)}
      title={`Présence : ${meta.label}`}
    >
      <span className={cn('inline-block h-2 w-2 shrink-0 rounded-full', meta.dotClass)} aria-hidden="true" />
      <Icon className={cn('h-4 w-4 shrink-0', meta.iconClass)} aria-hidden="true" />
      {showLabel ? (
        <span className={cn('text-xs font-medium text-muted-foreground', labelClassName)}>{meta.label}</span>
      ) : (
        <span className="sr-only">Présence : {meta.label}</span>
      )}
    </span>
  );
}
