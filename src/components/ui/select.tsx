import React from 'react';
import { cn } from '../../lib/utils';

/**
 * Sélection native alignée sur `Input` : même hauteur (`--control-height`),
 * même rayon 6 px, même bordure et même anneau de focus primaire.
 */
export function Select({ className = '', children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        'flex h-control w-full rounded-md border border-input bg-surface-raised px-3 py-2 text-sm text-foreground ring-offset-background transition-colors hover:border-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive',
        className
      )}
      {...props}
    >
      {children}
    </select>
  );
}
