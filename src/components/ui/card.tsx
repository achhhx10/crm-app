import React from 'react';
import { cn } from '../../lib/utils';

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  interactive?: boolean;
  /**
   * Marque la carte pour l'animation d'entrée GSAP. Les cartes imbriquées
   * sont ignorées par le hook : seules les cartes de premier niveau de la
   * page sont révélées, dans l'ordre de lecture.
   */
  entrance?: boolean;
}

/**
 * Surface de base du design system.
 *
 * Bordure fine + ombre douce + rayon 18 px : la carte se détache sans lourdeur.
 * Le padding suit `--card-padding` (20 px confortable, 16 px compact).
 */
export function Card({
  className = '',
  interactive = false,
  entrance = true,
  children,
  ...props
}: CardProps) {
  return (
    <div
      data-aigency-card={entrance ? '' : undefined}
      className={cn(
        'relative rounded-card border border-border/80 bg-card text-card-foreground shadow-card transition-[background-color,border-color,box-shadow,transform] duration-200',
        interactive && 'hover:-translate-y-0.5 hover:border-border hover:shadow-card-hover',
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export function CardHeader({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('flex flex-col space-y-1.5 rounded-t-card border-b border-border/70 bg-surface-raised/40 px-card py-4', className)} {...props}>
      {children}
    </div>
  );
}

export function CardTitle({ className = '', children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn('font-display text-[15px] font-semibold leading-tight tracking-[-0.02em] md:text-base', className)} {...props}>{children}</h3>;
}

export function CardDescription({ className = '', children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-sm text-muted-foreground', className)} {...props}>{children}</p>;
}

export function CardContent({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('rounded-b-card p-card', className)} {...props}>{children}</div>;
}
