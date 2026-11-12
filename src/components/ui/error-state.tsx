import React from 'react';
import { AlertTriangle, RefreshCw, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from './button';

export interface ErrorStateProps {
  /** Short, action-oriented headline. Defaults to "Une erreur est survenue". */
  title?: string;
  /** One or two sentences: what failed and what the user can do about it. */
  description?: React.ReactNode;
  /** When provided, renders the "Réessayer" button. */
  onRetry?: () => void;
  /** Label of the retry button (default "Réessayer"). */
  retryLabel?: string;
  /** `page` fills a content area; `inline` is a compact banner inside a card. */
  variant?: 'page' | 'inline';
  /** Override the default AlertTriangle icon (any lucide icon). */
  icon?: LucideIcon;
  /** Extra actions rendered next to the retry button. */
  children?: React.ReactNode;
  className?: string;
}

/**
 * Shared failure state for a page or a data block.
 *
 * ```tsx
 * <ErrorState
 *   title="Impossible de charger les prospects"
 *   description="Vérifiez votre connexion puis réessayez."
 *   onRetry={() => void refetch()}
 * />
 * ```
 *
 * Variants:
 * - `page` (default) — centred block that fills the content area, for a failed
 *   list/detail fetch.
 * - `inline` — compact tinted banner for a card, a drawer or a table footer.
 *
 * Always `role="alert"` so assistive tech announces the failure instead of
 * leaving the user on a blank screen. The retry button is optional; pass
 * `onRetry` and it renders "Réessayer" (customisable with `retryLabel`).
 *
 * Import directly: `import { ErrorState } from '../ui/error-state';`
 * (the project has no `ui/index.ts` barrel on purpose).
 */
export function ErrorState({
  title = 'Une erreur est survenue',
  description,
  onRetry,
  retryLabel = 'Réessayer',
  variant = 'page',
  icon: Icon = AlertTriangle,
  children,
  className = '',
}: ErrorStateProps) {
  const isPage = variant === 'page';
  const hasActions = Boolean(onRetry) || Boolean(children);

  const retryButton = onRetry ? (
    <Button type="button" variant="outline" size="sm" className="min-h-[44px]" onClick={onRetry}>
      <RefreshCw aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
      {retryLabel}
    </Button>
  ) : null;

  if (isPage) {
    return (
      <div
        role="alert"
        data-slot="error-state"
        className={cn(
          'flex min-h-[320px] flex-col items-center justify-center gap-4 rounded-card border border-border/70 bg-card px-card py-12 text-center shadow-card',
          className
        )}
      >
        <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-destructive/15 text-destructive">
          <Icon aria-hidden="true" className="h-6 w-6" />
        </span>
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {description && <p className="mx-auto max-w-md text-sm text-muted-foreground">{description}</p>}
        </div>
        {hasActions && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {retryButton}
            {children}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-slot="error-state"
      className={cn(
        'flex flex-col gap-3 rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-left sm:flex-row sm:items-center sm:justify-between',
        className
      )}
    >
      <div className="flex items-start gap-3">
        <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="space-y-0.5">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
      </div>
      {hasActions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:ml-4">
          {retryButton}
          {children}
        </div>
      )}
    </div>
  );
}
