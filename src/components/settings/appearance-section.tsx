import React from 'react';
import { Monitor, Moon, Palette, Sun } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Segmented } from '../ui/segmented';
import { useAppearancePreferences } from '../../hooks/useAppearance';
import {
  DENSITY_OPTIONS,
  THEME_OPTIONS,
  setDensityPreference,
  setThemePreference,
  type ThemePreference,
} from '../../lib/appearance';

const THEME_ICONS: Record<ThemePreference, React.ComponentType<{ className?: string }>> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
};

const THEME_HELP =
  '« Système » suit le réglage clair/sombre de votre appareil. Les deux autres choix le remplacent.';

const DENSITY_HELP =
  '« Automatique » choisit la densité compacte sur mobile et confortable sur ordinateur.';

/**
 * Section « Apparence » des Réglages.
 *
 * Elle est autonome : DS-5 n'a qu'à monter `<AppearanceSection />` dans la page
 * Réglages. SSR : les valeurs initiales sont toujours `system` / `auto` ; la
 * lecture de localStorage se fait dans un effet pour ne pas casser
 * l'hydratation. Aucune requête serveur : ces préférences sont locales.
 */
export function AppearanceSection() {
  const { theme, density, resolvedTheme } = useAppearancePreferences();

  const themeOptions = THEME_OPTIONS.map((option) => {
    const Icon = THEME_ICONS[option.value];
    return {
      ...option,
      label: (
        <span className="flex items-center gap-1.5">
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          {option.label}
        </span>
      ),
    };
  });

  return (
    <section
      id="settings-appearance"
      aria-labelledby="settings-appearance-heading"
      className="space-y-4"
    >
      <div>
        <h2 id="settings-appearance-heading" className="text-lg font-semibold">
          Apparence
        </h2>
        <p className="text-sm text-muted-foreground">
          Réglez le thème et la densité de l’interface. Ces préférences sont enregistrées sur cet
          appareil.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-medium">
            <Palette className="h-4 w-4 text-primary" aria-hidden="true" />
            Thème et densité
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="space-y-2">
            <p className="text-sm font-medium">Thème</p>
            <Segmented
              ariaLabel="Thème"
              value={theme}
              options={themeOptions}
              onChange={(value) => setThemePreference(value)}
            />
            <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
              {theme === 'system'
                ? `Le thème suit votre appareil, actuellement ${
                    resolvedTheme === 'dark' ? 'sombre' : 'clair'
                  }.`
                : `Thème ${resolvedTheme === 'dark' ? 'sombre' : 'clair'} appliqué.`}
            </p>
            <p className="text-xs text-muted-foreground">{THEME_HELP}</p>
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">Densité</p>
            <Segmented
              ariaLabel="Densité"
              value={density}
              options={DENSITY_OPTIONS.map((option) => ({ ...option }))}
              onChange={(value) => setDensityPreference(value)}
            />
            <p className="text-xs text-muted-foreground">{DENSITY_HELP}</p>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
