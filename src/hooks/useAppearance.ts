import { useEffect, useState } from 'react';
import {
  APPEARANCE_EVENT,
  DENSITY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyStoredAppearance,
  readAppearance,
  type AppearanceSnapshot,
} from '../lib/appearance';

/**
 * Préférences d'apparence réactives.
 *
 * Le premier rendu utilise TOUJOURS les valeurs par défaut (`system` / `auto`)
 * pour rester identique en SSR et au moment de l'hydratation. L'effet lit
 * ensuite localStorage et applique le thème/densité, puis reste à l'écoute :
 *   • `crm:appearance` pour les changements du même onglet (Header, Réglages) ;
 *   • `storage` pour les changements d'un autre onglet ;
 *   • `prefers-color-scheme` pour résoudre `system` quand l'OS change.
 */
export function useAppearancePreferences(): AppearanceSnapshot {
  const [snapshot, setSnapshot] = useState<AppearanceSnapshot>({
    theme: 'system',
    density: 'auto',
    resolvedTheme: 'dark',
  });

  useEffect(() => {
    // theme-init.js l'a déjà fait avant le paint ; on réapplique au montage
    // pour couvrir le cas où React démarre sans le script d'init.
    applyStoredAppearance();
    setSnapshot(readAppearance());

    const syncFromStorage = () => {
      applyStoredAppearance();
      setSnapshot(readAppearance());
    };

    const onAppearance = () => setSnapshot(readAppearance());
    const onStorage = (event: StorageEvent) => {
      if (
        event.key !== null &&
        event.key !== THEME_STORAGE_KEY &&
        event.key !== DENSITY_STORAGE_KEY
      ) {
        return;
      }
      syncFromStorage();
    };

    window.addEventListener(APPEARANCE_EVENT, onAppearance);
    window.addEventListener('storage', onStorage);

    const query =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const onSystemChange = () => syncFromStorage();
    query?.addEventListener?.('change', onSystemChange);

    return () => {
      window.removeEventListener(APPEARANCE_EVENT, onAppearance);
      window.removeEventListener('storage', onStorage);
      query?.removeEventListener?.('change', onSystemChange);
    };
  }, []);

  return snapshot;
}
