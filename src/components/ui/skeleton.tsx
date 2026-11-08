import React from 'react';
import { cn } from '../../lib/utils';

type SkeletonVariant = 'default' | 'card' | 'row' | 'text';

interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: SkeletonVariant;
}

/**
 * Placeholder de chargement. Les rayons et la hauteur de ligne suivent les
 * mêmes tokens que les composants qu'ils remplacent : `lg` 8 px pour une
 * carte, `md` 6 px pour un contrôle, `--row-height` pour une ligne de table.
 */
export function Skeleton({ variant = 'default', className, ...props }: SkeletonProps) {
  const variantClasses: Record<SkeletonVariant, string> = {
    default: 'animate-pulse rounded-md bg-muted',
    card: 'animate-pulse rounded-lg bg-muted/60',
    row: 'animate-pulse h-row rounded-md bg-muted/70',
    text: 'animate-pulse h-4 rounded-sm bg-muted',
  };

  return (
    <div
      className={cn(variantClasses[variant], className)}
      {...props}
    />
  );
}
