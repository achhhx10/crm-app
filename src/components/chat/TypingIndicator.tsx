import React from 'react';
import { cn } from '../../lib/utils';

/**
 * Indicateur de frappe (Lot 3).
 *
 * Composant purement présentationnel : le libellé est calculé par `useChat`
 * (une seule source de vérité pour l'expiration de 3 s et le filtrage par
 * canal/fil). `aria-live="polite"` annonce les changements sans interrompre la
 * lecture d'un message ; le conteneur garde une hauteur minimale pour éviter
 * que le composeur ne saute quand l'indicateur apparaît.
 *
 * Aucune donnée de message n'est rendue ici : seulement des prénoms.
 */
export interface TypingIndicatorProps {
  /** Libellé prêt à afficher, ou null pour l'état vide. */
  label: string | null;
  className?: string;
}

export function TypingIndicator({ label, className }: TypingIndicatorProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={cn(
        'flex min-h-[20px] items-center gap-2 px-3 text-[11px] text-muted-foreground sm:px-5',
        className,
      )}
    >
      {label ? (
        <>
          <span className="inline-flex items-center gap-0.5" aria-hidden="true">
            <span className="h-1 w-1 animate-bounce rounded-full bg-current [animation-delay:-0.3s]" />
            <span className="h-1 w-1 animate-bounce rounded-full bg-current [animation-delay:-0.15s]" />
            <span className="h-1 w-1 animate-bounce rounded-full bg-current" />
          </span>
          <span className="truncate">{label}</span>
        </>
      ) : null}
    </div>
  );
}
