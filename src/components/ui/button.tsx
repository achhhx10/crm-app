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
  default:
    'border border-primary bg-primary text-primary-foreground shadow-sm hover:border-primary-hover hover:bg-primary-hover',
  secondary:
    'border border-border bg-surface-raised text-foreground hover:border-border hover:bg-surface-hover',
  destructive:
    'border border-destructive bg-destructive text-destructive-foreground hover:bg-destructive/90',
  success: 'border border-success bg-success text-success-foreground hover:bg-success/90',
  outline:
    'border border-border bg-transparent text-foreground hover:border-primary/40 hover:bg-primary/5 hover:text-primary-text',
  ghost:
    'border border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground',
};

/**
 * Cibles tactiles : `sm` passe de 36 à 44 px (la consigne « 40 minimum » est
 * un plancher), `icon` de 40 à 44 px, `lg` de 44 à 48 px. La hauteur réelle
 * est la zone cliquable — pas seulement la taille visuelle du libellé.
 *
 * Dès 768 px, la hauteur suit `--control-height` : 44 px en densité
 * confortable, 40 px en densité compacte. Sur mobile, le plancher `min-h-11`
 * reste prioritaire pour préserver la cible tactile.
 */
const sizeStyles: Record<string, string> = {
  default: 'min-h-11 px-4 py-2 md:min-h-control',
  sm: 'min-h-11 rounded-md px-3 py-2 md:min-h-control',
  lg: 'h-12 rounded-md px-8',
  icon: 'h-11 w-11 md:h-control md:w-control',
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
    'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-[background-color,border-color,color,box-shadow] duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none disabled:active:scale-100',
    FOCUS_RING,
    variantStyles[variant],
    sizeStyles[size],
    className
  );

  if (asChild && React.isValidElement(children)) {
    const child = children as React.ReactElement<{
      className?: string;
      onClick?: React.MouseEventHandler<HTMLElement>;
      'aria-disabled'?: React.AriaAttributes['aria-disabled'];
      'aria-busy'?: React.AriaAttributes['aria-busy'];
      'data-loading'?: string;
    }>;
    const blocked = disabled || loading;
    return React.cloneElement(child, {
      className: cn(classes, child.props.className),
      'aria-busy': loading ? true : ariaBusy,
      'aria-disabled': blocked ? true : child.props['aria-disabled'],
      'data-loading': loading ? 'true' : undefined,
      onClick: (event: React.MouseEvent<HTMLElement>) => {
        if (blocked) {
          event.preventDefault();
          return;
        }
        child.props.onClick?.(event);
        props.onClick?.(event as unknown as React.MouseEvent<HTMLButtonElement>);
      },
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
        <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
      )}
      {children}
    </button>
  );
}
