import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronRight } from 'lucide-react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from './focus';

export interface PageHeaderBreadcrumb {
  label: string;
  /** When set the crumb is a link; the last crumb is always plain text. */
  href?: string;
}

export interface PageHeaderProps {
  /** Visible page title. Rendered as the screen's single `<h1>`. */
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Constrain the subtitle width (e.g. `max-w-3xl`). */
  subtitleClassName?: string;
  /** Primary/secondary actions, aligned to the right on wide screens. */
  actions?: React.ReactNode;
  /** Optional breadcrumb trail. */
  breadcrumbs?: PageHeaderBreadcrumb[];
  /** Escape hatch when the trail needs custom markup. */
  breadcrumb?: React.ReactNode;
  /** Optional leading icon, e.g. the screen's section icon. */
  icon?: LucideIcon;
  className?: string;
  id?: string;
}

/**
 * Single source of truth for a page title.
 *
 * Screens used to hand-roll `<h1 className="text-2xl …">` with slightly
 * different weights, spacings and subtitle margins. This primitive keeps the
 * markup identical everywhere: one `h1`, one subtitle paragraph, one actions
 * slot, and an optional breadcrumb trail (`aria-label="Fil d’Ariane"`).
 *
 * ```tsx
 * <PageHeader
 *   title="Catalogue"
 *   subtitle="Offres utilisables dans les devis."
 *   actions={<Button>Nouvelle offre</Button>}
 *   breadcrumbs={[{ label: 'Admin', href: '/admin/pilotage' }, { label: 'Catalogue' }]}
 * />
 * ```
 */
export function PageHeader({
  title,
  subtitle,
  subtitleClassName = '',
  actions,
  breadcrumbs,
  breadcrumb,
  icon: Icon,
  className = '',
  id,
}: PageHeaderProps) {
  const trail = breadcrumb ?? (breadcrumbs && breadcrumbs.length > 0 ? (
    <nav aria-label="Fil d’Ariane">
      <ol className="flex flex-wrap items-center gap-1 text-meta font-medium text-muted-foreground">
        {breadcrumbs.map((crumb, index) => {
          const isLast = index === breadcrumbs.length - 1;
          return (
            <li key={`${crumb.label}-${index}`} className="flex items-center gap-1">
              {index > 0 && <ChevronRight aria-hidden="true" className="h-3 w-3" />}
              {isLast || !crumb.href ? (
                <span aria-current={isLast ? 'page' : undefined}>{crumb.label}</span>
              ) : (
                <a
                  href={crumb.href}
                  className={cn(
                    'inline-flex min-h-6 items-center rounded-sm px-0.5 transition-colors hover:text-foreground hover:underline',
                    FOCUS_RING,
                  )}
                >
                  {crumb.label}
                </a>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  ) : null);

  return (
    <div
      data-slot="page-header"
      className={cn('flex flex-wrap items-start justify-between gap-3 px-1', className)}
    >
      <div className="min-w-0 space-y-1">
        {trail}
        <h1 id={id} className="flex items-center gap-2.5 text-balance font-display text-[30px] font-bold leading-tight tracking-[-0.035em] md:text-[32px]">
          {Icon && (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Icon aria-hidden="true" className="h-[18px] w-[18px]" />
            </span>
          )}
          {title}
        </h1>
        {subtitle && (
          <p className={cn('max-w-[72ch] text-sm leading-relaxed text-muted-foreground', subtitleClassName)}>{subtitle}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
