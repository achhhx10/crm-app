import React from 'react';
import { cn } from '../../lib/utils';

/**
 * Champ texte simple.
 *
 * Hauteur pilotée par `--control-height` (44 px confortable / 40 px compact),
 * rayon 6 px, bordure `--border` et anneau de focus sur `--ring` (la primaire).
 * Le placeholder utilise `--muted-foreground`, calibré AA sur le fond de page.
 */
export function Input({ className = '', ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        'flex h-control w-full rounded-md border border-input bg-surface-raised px-3 py-2 text-sm text-foreground ring-offset-background transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground hover:border-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive',
        className
      )}
      {...props}
    />
  );
}
