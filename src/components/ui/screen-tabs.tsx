import React from 'react';
import { cn } from '../../lib/utils';
import { Button } from './button';
import { FOCUS_RING } from './focus';

/**
 * MOTIF ONGLETS PARTAGÉ.
 *
 * Un écran ne réimplémente plus le trio `tablist` / `tab` / `tabpanel` :
 *   - `aria-controls` pointe toujours vers le panneau, même inactif ;
 *   - `aria-selected` et le roving tabindex ne divergent jamais ;
 *   - ←/→ bouclent, Home/End vont aux extrémités, et le focus suit ;
 *   - chaque panneau nomme son onglet avec `aria-labelledby`.
 *
 * Les panneaux inactifs restent présents (vides) pour que `aria-controls`
 * résolve toujours. Leur contenu n'est monté QUE lorsqu'ils sont actifs : un
 * écran à cinq onglets ne déclenche pas cinq chargements API d'un coup.
 */

export interface ScreenTabItem<T extends string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ComponentType<{ className?: string }>;
}

/** Index suivant pour une touche de navigation d'onglets (pure, testable). */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  const index = current >= 0 && current < count ? current : 0;
  switch (key) {
    case 'ArrowRight':
      return (index + 1) % count;
    case 'ArrowLeft':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Roving tabindex : seul l'onglet sélectionné entre dans l'ordre de tabulation. */
export function rovingTabIndex(selected: boolean): 0 | -1 {
  return selected ? 0 : -1;
}

export function ScreenTabs<T extends string>({
  idPrefix,
  ariaLabel,
  tabs,
  value,
  onChange,
  variant = 'pills',
  className,
}: {
  idPrefix: string;
  ariaLabel: string;
  tabs: ScreenTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  variant?: 'pills' | 'underline';
  className?: string;
}) {
  const handleKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const targetIndex = nextTabIndex(event.key, index, tabs.length);
    if (targetIndex === null) return;
    event.preventDefault();
    const target = tabs[targetIndex];
    onChange(target.id);
    // L'élément reste monté (seul son tabIndex change) : le focus peut suivre
    // immédiatement, sans attendre le prochain rendu React.
    if (typeof document !== 'undefined') {
      document.getElementById(`${idPrefix}-tab-${target.id}`)?.focus();
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      className={cn(
        variant === 'pills' ? 'inline-flex flex-wrap gap-1 rounded-md border border-border bg-muted p-1' : 'flex overflow-x-auto border-b border-border px-2',
        className,
      )}
    >
      {tabs.map((entry, index) => {
        const selected = entry.id === value;
        const shared = {
          id: `${idPrefix}-tab-${entry.id}`,
          role: 'tab' as const,
          'aria-selected': selected,
          'aria-controls': `${idPrefix}-panel-${entry.id}`,
          tabIndex: rovingTabIndex(selected),
          onClick: () => onChange(entry.id),
          onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) =>
            handleKeyDown(event, index),
        };

        if (variant === 'underline') {
          return (
            <button
              key={entry.id}
              type="button"
              {...shared}
              className={cn(
                'inline-flex min-h-11 items-center whitespace-nowrap border-b-2 px-3 text-sm font-medium transition-colors',
                FOCUS_RING,
                selected
                  ? 'border-primary text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {entry.icon ? <entry.icon className="mr-1.5 h-4 w-4" aria-hidden="true" /> : null}
              {entry.label}
            </button>
          );
        }

        const Icon = entry.icon;
        return (
          <Button
            key={entry.id}
            type="button"
            {...shared}
            variant="ghost"
            size="sm"
            className={selected ? 'border border-border bg-card text-foreground shadow-card' : ''}
          >
            {Icon ? <Icon className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> : null}
            {entry.label}
          </Button>
        );
      })}
    </div>
  );
}

export function TabPanel({
  idPrefix,
  tab,
  active,
  children,
  className,
}: {
  idPrefix: string;
  tab: string;
  active: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      role="tabpanel"
      id={`${idPrefix}-panel-${tab}`}
      aria-labelledby={`${idPrefix}-tab-${tab}`}
      hidden={!active}
      tabIndex={0}
      className={cn('outline-none', FOCUS_RING, className)}
    >
      {active ? children : null}
    </div>
  );
}
