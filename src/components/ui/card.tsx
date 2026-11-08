import React from 'react';
import { cn } from '../../lib/utils';

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  interactive?: boolean;
}

/**
 * Surface de base du design system.
 *
 * La carte n'a plus de bordure : elle se détache par `--shadow-card` et le
 * rayon `lg` (8 px). Le padding suit `--card-padding` (20 px confortable,
 * 16 px compact), comme le reste des conteneurs.
 */
export function Card({ className = '', interactive = false, children, ...props }: CardProps) {
  return (
    <div
      className={cn(
        'relative rounded-lg bg-card text-card-foreground shadow-card transition-shadow duration-150',
        interactive && 'hover:shadow-card-hover',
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
    <div className={cn('flex flex-col space-y-1.5 border-b border-border/70 px-card py-4', className)} {...props}>
      {children}
    </div>
  );
}

export function CardTitle({ className = '', children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn('font-display text-base font-semibold leading-tight tracking-[-0.02em]', className)} {...props}>{children}</h3>;
}

export function CardDescription({ className = '', children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-sm text-muted-foreground', className)} {...props}>{children}</p>;
}

export function CardContent({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('p-card', className)} {...props}>{children}</div>;
}
