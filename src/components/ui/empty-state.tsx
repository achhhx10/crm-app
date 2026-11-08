import React from 'react';
import { Inbox, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface EmptyStateProps {
  /** Icon shown above the title (any lucide icon). Defaults to `Inbox`. */
  icon?: LucideIcon;
  /** What is empty, phrased as a fact — never as an error. */
  title: React.ReactNode;
  /** One or two sentences explaining the situation and the next step. */
  description?: React.ReactNode;
  /** Primary action (usually a `<Button>`). */
  action?: React.ReactNode;
  /** Extra content below the action, e.g. a policy reminder. */
  children?: React.ReactNode;
  /** `page` fills a content area; `inline` is compact (table/card footer). */
  variant?: 'page' | 'inline';
  className?: string;
}

/**
 * Shared “nothing to show” state.
 *
 * Replaces the ad-hoc paragraphs (`<p>Aucune offre…</p>`) that were styled
 * differently on every screen and gave no next step. It is deliberately not
 * an `ErrorState`: a genuinely empty list is not a failure, so it renders
 * `role="status"` (polite) instead of `role="alert"`.
 *
 * ```tsx
 * <EmptyState
 *   title="Aucune campagne"
 *   description="Créez-en une pour commencer."
 *   action={<Button onClick={openCreate}>Nouvelle campagne</Button>}
 * />
 * ```
 */
export function EmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  children,
  variant = 'page',
  className = '',
}: EmptyStateProps) {
  const isPage = variant === 'page';

  return (
    <div
      role="status"
      data-slot="empty-state"
      className={cn(
        'flex flex-col items-center justify-center gap-4 text-center',
        isPage
          ? 'rounded-lg border border-border bg-card px-card py-10 shadow-card'
          : 'rounded-md px-4 py-6',
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'flex items-center justify-center rounded-md bg-muted text-muted-foreground',
          isPage ? 'h-10 w-10' : 'h-9 w-9'
        )}
      >
        <Icon className={isPage ? 'h-5 w-5' : 'h-4 w-4'} />
      </span>
      <div className="max-w-xl space-y-1">
        <h2 className={cn('font-semibold text-foreground', isPage ? 'text-base' : 'text-sm')}>
          {title}
        </h2>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {action}
      {children}
    </div>
  );
}
