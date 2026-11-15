import React from 'react';
import { Search } from 'lucide-react';
import { cn } from '../../lib/utils';

/**
 * Bouton d'ouverture de la recherche globale, rendu dans l'en-tête.
 *
 * Il est volontairement discret (même famille visuelle que la cloche) mais
 * TOUJOURS visible : un raccourci clavier seul serait invisible pour les
 * utilisateurs qui ne le connaissent pas. Sur petit écran, le libellé reste
 * affiché ; la touche `⌘K` disparaît en premier.
 */
export function SearchTrigger({
  onClick,
  className = '',
}: {
  onClick?: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Rechercher (raccourci Commande K)"
      aria-keyshortcuts="Meta+K Control+K"
      className={cn(
        'flex h-11 min-h-[44px] items-center gap-2 rounded-lg border border-border bg-background/60 px-2.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:px-3',
        className,
      )}
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="whitespace-nowrap font-medium">Rechercher</span>
      <kbd className="ml-0.5 hidden rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold md:inline">
        ⌘K
      </kbd>
    </button>
  );
}
