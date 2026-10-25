import React from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from './focus';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'success';
  size?: 'default' | 'sm' | 'lg' | 'icon';
  asChild?: boolean;
  /**
   * Async work in progress: renders a spinner before the children, sets
   * `aria-busy="true"` and disables the button. The label is kept as-is so the
   * action never becomes anonymous while it runs.
   */
  loading?: boolean;
}

const variantStyles: Record<string, string> = {
  default: 'bg-primary text-primary-foreground hover:bg-primary/90',
  secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
  destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
  success: 'bg-success text-success-foreground hover:bg-success/90',
  outline: 'border border-input bg-background hover:bg-accent hover:text-accent-foreground',
  ghost: 'hover:bg-accent/60 hover:text-accent-foreground',
};

/**
 * Cibles tactiles : `sm` passe de 36 à 44 px (la consigne « 40 minimum » est
 * un plancher), `icon` de 40 à 44 px, `lg` de 44 à 48 px. La hauteur réelle
 * est la zone cliquable — pas seulement la taille visuelle du libellé.
 */
const sizeStyles: Record<string, string> = {
  default: 'min-h-11 px-4 py-2',
  sm: 'min-h-11 rounded-md px-3 py-2',
  lg: 'h-12 rounded-md px-8',
  icon: 'h-11 w-11',
};

export function Button({
  variant = 'default',
  size = 'default',
  className = '',
  asChild = false,
  loading = false,
  disabled,
  'aria-busy': ariaBusy,
  children,
  ...props
}: ButtonProps) {
  const classes = cn(
    'inline-flex items-center justify-center rounded-md text-sm font-medium transition-colors duration-200 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50',
    FOCUS_RING,
    variantStyles[variant],
    sizeStyles[size],
    className
  );

  if (asChild && React.isValidElement(children)) {
    const child = children as React.ReactElement<{ className?: string; onClick?: React.MouseEventHandler }>;
    return React.cloneElement(child, {
      className: `${classes} ${child.props.className || ''}`,
    });
  }

  return (
    <button
      className={classes}
      {...props}
      data-loading={loading ? 'true' : undefined}
      disabled={disabled || loading}
      aria-busy={loading ? true : ariaBusy}
    >
      {loading && (
        <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 shrink-0 animate-spin" />
      )}
      {children}
    </button>
  );
}
