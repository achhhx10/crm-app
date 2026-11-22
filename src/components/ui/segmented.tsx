import React from 'react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from './focus';

interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  title?: string;
  /** Ancre de visite guidée optionnelle (data-tour). */
  tour?: string;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'sm',
  className = '',
  ariaLabel,
}: {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn('inline-flex items-center rounded-md border border-border bg-muted/60 p-0.5', className)}
    >
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          title={opt.title}
          aria-pressed={value === opt.value}
          data-tour={opt.tour}
          onClick={() => onChange(opt.value)}
          className={cn(
            // 36 px visuels (sm) mais 44 px de zone cliquable grâce au
            // pseudo-élément transparent : la densité desktop est conservée.
            'relative flex items-center gap-1 rounded-md font-medium transition-colors before:absolute before:inset-x-0 before:content-[\'\']',
            FOCUS_RING,
            size === 'sm'
              ? 'min-h-9 px-2.5 py-2 text-xs before:-inset-y-1'
              : 'min-h-10 px-3 py-2 text-sm before:-inset-y-0.5',
            value === opt.value
              ? 'bg-card text-foreground shadow-card'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}