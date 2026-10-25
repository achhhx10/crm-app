import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { cn } from '../../lib/utils';
import type { AssignmentStrategy, CampaignStatus, QueueItemStatus } from '../../lib/api';

/**
 * Vocabulaire partagé des écrans de file de travail.
 *
 * Les libellés vivent ici et nulle part ailleurs : un statut qui s'afficherait
 * « en cours » dans un tableau et « réclamé » dans un autre ferait croire à
 * deux états distincts alors que `queue_items.status` n'en connaît qu'un.
 */

export const CAMPAIGN_STATUS_LABELS: Record<CampaignStatus, string> = {
  draft: 'Brouillon',
  active: 'Active',
  paused: 'En pause',
  closed: 'Fermée',
};

export const ITEM_STATUS_LABELS: Record<QueueItemStatus, string> = {
  pending: 'En attente',
  claimed: 'Réclamée',
  in_progress: 'En cours',
  done: 'Terminée',
  skipped: 'Ignorée',
};

export const STRATEGY_LABELS: Record<AssignmentStrategy, string> = {
  round_robin: 'Round robin',
  scoring: 'Meilleur score',
  manual: 'Manuelle',
};

const CAMPAIGN_STATUS_VARIANTS: Record<CampaignStatus, BadgeVariant> = {
  draft: 'secondary',
  active: 'success',
  paused: 'warning',
  closed: 'outline',
};

const ITEM_STATUS_VARIANTS: Record<QueueItemStatus, BadgeVariant> = {
  pending: 'secondary',
  claimed: 'info',
  in_progress: 'warning',
  done: 'success',
  skipped: 'destructive',
};

export function CampaignStatusBadge({ status, className }: { status: CampaignStatus; className?: string }) {
  return (
    <Badge variant={CAMPAIGN_STATUS_VARIANTS[status] ?? 'secondary'} className={className}>
      {CAMPAIGN_STATUS_LABELS[status] ?? status}
    </Badge>
  );
}

export function QueueItemStatusBadge({ status, className }: { status: QueueItemStatus; className?: string }) {
  return (
    <Badge variant={ITEM_STATUS_VARIANTS[status] ?? 'secondary'} className={className}>
      {ITEM_STATUS_LABELS[status] ?? status}
    </Badge>
  );
}

export function StrategyBadge({ strategy, className }: { strategy: AssignmentStrategy; className?: string }) {
  return (
    <Badge variant="outline" className={cn('font-normal', className)}>
      {STRATEGY_LABELS[strategy] ?? strategy}
    </Badge>
  );
}

/** Pourcentage lisible (les taux serveur sont des fractions 0..1). */
export function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return '—';
  return `${Math.round(rate * 100)} %`;
}

export function formatScore(score: number | null | undefined): string {
  if (score === null || score === undefined || Number.isNaN(score)) return '—';
  return score.toFixed(1);
}

interface StatTileProps {
  label: string;
  value: React.ReactNode;
  icon?: LucideIcon;
  hint?: React.ReactNode;
  tone?: 'default' | 'primary' | 'success' | 'warning' | 'destructive';
  className?: string;
}

const TONES: Record<NonNullable<StatTileProps['tone']>, string> = {
  default: 'text-foreground',
  primary: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
};

export function StatTile({ label, value, icon: Icon, hint, tone = 'default', className }: StatTileProps) {
  return (
    <div className={cn('rounded-lg border bg-card/60 px-4 py-3', className)}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
        {Icon && <Icon className={cn('h-4 w-4 shrink-0', TONES[tone])} aria-hidden="true" />}
      </div>
      <p className={cn('mt-1 text-2xl font-semibold tabular-nums', TONES[tone])}>{value}</p>
      {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function ProgressBar({ value, label }: { value: number; label: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(value * 100)));
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
        <span>{label}</span>
        <span className="tabular-nums">{pct} %</span>
      </div>
      <div
        className="h-2 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
