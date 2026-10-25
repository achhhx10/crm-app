import React from 'react';
import { cn } from '../../lib/utils';

export type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'info';

export function Badge({ className = '', variant = 'default', children, ...props }: React.HTMLAttributes<HTMLDivElement> & { variant?: BadgeVariant }) {
  const variants: Record<string, string> = {
    default: 'border-primary/20 bg-primary/10 text-primary',
    secondary: 'border-border bg-secondary text-secondary-foreground',
    destructive: 'border-destructive/20 bg-destructive/10 text-destructive',
    success: 'border-success/20 bg-success/10 text-success',
    warning: 'border-warning/20 bg-warning/10 text-warning',
    info: 'border-info/20 bg-info/10 text-info',
    outline: 'border-border bg-transparent text-muted-foreground',
  };

  return (
    <div
      className={cn(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-4 transition-colors',
        variants[variant],
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}