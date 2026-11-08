import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Monitor, Moon, Sun } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useAppearancePreferences } from '../../hooks/useAppearance';
import {
  DENSITY_OPTIONS,
  THEME_OPTIONS,
  setDensityPreference,
  setThemePreference,
  type ThemePreference,
} from '../../lib/appearance';
import { FOCUS_RING } from './focus';
import { Segmented } from './segmented';

const THEME_ICONS: Record<ThemePreference, React.ComponentType<{ className?: string }>> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
};

/**
 * Bouton d'apparence de l'en-tête.
 *
 * Historiquement un simple bascule clair/sombre enterré dans le pied de la
 * sidebar, il devient un menu accessible qui expose les DEUX réglages
 * (thème + densité) sans quitter l'écran courant. La page Réglages monte la
 * même logique dans `settings/appearance-section.tsx`.
 */
export function AppearanceMenu() {
  const { theme, density } = useAppearancePreferences();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;

    const closeOnOutside = (event: Event) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };

    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  const Icon = THEME_ICONS[theme];
  const themeOptions = THEME_OPTIONS.map((option) => {
    const OptionIcon = THEME_ICONS[option.value];
    return {
      ...option,
      label: (
        <span className="flex items-center gap-1.5">
          <OptionIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {option.label}
        </span>
      ),
    };
  });

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label="Réglages d’apparence"
        aria-expanded={open}
        aria-controls={open ? 'appearance-menu' : undefined}
        title="Apparence"
        className={cn(
          // 44 px exactement : la cible tactile ne rétrécit pas en densité
          // compacte, contrairement aux boutons de contenu.
          'flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
          FOCUS_RING,
        )}
      >
        <Icon className="h-5 w-5" aria-hidden="true" />
      </button>

      {open && (
        <div
          id="appearance-menu"
          data-testid="appearance-menu"
          role="group"
          aria-labelledby="appearance-menu-title"
          className="absolute right-0 top-full z-50 mt-2 w-[min(20rem,calc(100vw-2rem))] rounded-lg border border-border bg-card p-4 shadow-card"
        >
          <div className="flex items-baseline justify-between gap-2">
            <p id="appearance-menu-title" className="text-sm font-semibold">
              Apparence
            </p>
            <span className="text-[11px] text-muted-foreground">Cet appareil</span>
          </div>

          <div className="mt-3 space-y-3">
            <div>
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">Thème</p>
              <Segmented
                ariaLabel="Thème"
                value={theme}
                options={themeOptions}
                onChange={(value) => setThemePreference(value)}
              />
            </div>

            <div>
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">Densité</p>
              <Segmented
                ariaLabel="Densité"
                value={density}
                options={DENSITY_OPTIONS.map((option) => ({ ...option }))}
                onChange={(value) => setDensityPreference(value)}
              />
            </div>
          </div>

          <Link
            to="/settings"
            onClick={() => setOpen(false)}
            className={cn(
              'mt-4 flex min-h-11 items-center justify-between rounded-md border border-border px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent',
              FOCUS_RING,
            )}
          >
            Tous les réglages
            <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          </Link>
        </div>
      )}
    </div>
  );
}
