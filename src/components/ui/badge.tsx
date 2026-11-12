import React from 'react';
import { cn } from '../../lib/utils';

export type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'info';

/**
 * Chip tonal : fond à 15 % de la teinte, texte plein. Le texte est très
 * légèrement mélangé à `--foreground` pour rester au-dessus de 5,4:1 dans les
 * deux thèmes, y compris pour `--success` et `--warning` qui sont plus clairs
 * que les autres teintes en mode clair.
 */
const variants: Record<BadgeVariant, string> = {
  default:
    'border-primary/25 bg-primary/10 text-[color:color-mix(in_srgb,hsl(var(--primary))_78%,hsl(var(--foreground))_22%)]',
  secondary: 'border-border bg-surface-raised text-secondary-foreground',
  destructive:
    'border-destructive/25 bg-destructive/10 text-[color:color-mix(in_srgb,hsl(var(--destructive))_80%,hsl(var(--foreground))_20%)]',
  success:
    'border-success/25 bg-success/10 text-[color:color-mix(in_srgb,hsl(var(--success))_80%,hsl(var(--foreground))_20%)]',
  warning:
    'border-warning/30 bg-warning/10 text-[color:color-mix(in_srgb,hsl(var(--warning))_80%,hsl(var(--foreground))_20%)]',
  info:
    'border-info/25 bg-info/10 text-[color:color-mix(in_srgb,hsl(var(--info))_80%,hsl(var(--foreground))_20%)]',
  outline: 'border-border bg-transparent text-muted-foreground',
};

export function Badge({ className = '', variant = 'default', children, ...props }: React.HTMLAttributes<HTMLDivElement> & { variant?: BadgeVariant }) {
  return (
    <div
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-semibold leading-none transition-colors',
        variants[variant],
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}
