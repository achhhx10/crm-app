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
    'border-primary/20 bg-primary/15 text-[color:color-mix(in_srgb,hsl(var(--primary))_82%,hsl(var(--foreground))_18%)]',
  secondary: 'border-border bg-secondary text-secondary-foreground',
  destructive:
    'border-destructive/20 bg-destructive/15 text-[color:color-mix(in_srgb,hsl(var(--destructive))_82%,hsl(var(--foreground))_18%)]',
  success:
    'border-success/20 bg-success/15 text-[color:color-mix(in_srgb,hsl(var(--success))_82%,hsl(var(--foreground))_18%)]',
  warning:
    'border-warning/25 bg-warning/15 text-[color:color-mix(in_srgb,hsl(var(--warning))_82%,hsl(var(--foreground))_18%)]',
  info:
    'border-info/20 bg-info/15 text-[color:color-mix(in_srgb,hsl(var(--info))_82%,hsl(var(--foreground))_18%)]',
  outline: 'border-border bg-transparent text-muted-foreground',
};

export function Badge({ className = '', variant = 'default', children, ...props }: React.HTMLAttributes<HTMLDivElement> & { variant?: BadgeVariant }) {
  return (
    <div
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-semibold leading-4 transition-colors',
        variants[variant],
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}
