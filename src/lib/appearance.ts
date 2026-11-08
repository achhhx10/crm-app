/**
 * APPARENCE — thème et densité, source unique pour l'interface React.
 *
 * `public/theme-init.js` applique les préférences AVANT le premier paint (pas
 * de flash) et garde la même API pour les scripts non-React. Ce module répète
 * volontairement les quelques règles d'application côté React : les contrôles
 * doivent pouvoir fonctionner même si le script d'init a été bloqué (CSP,
 * navigation privée), et les tests unitaires n'ont pas de DOM.
 *
 * Contrat localStorage (partagé avec theme-init.js) :
 *   crm_theme   : "system" | "light" | "dark"        (défaut : "system")
 *   crm_density : "auto" | "compact" | "comfortable" (défaut : "auto")
 *
 * Aucune de ces fonctions ne touche au DOM ou à `window` en SSR : elles sont
 * sûres à importer et à appeler depuis un rendu serveur.
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type DensityPreference = 'auto' | 'compact' | 'comfortable';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'crm_theme';
export const DENSITY_STORAGE_KEY = 'crm_density';
/** Événement émis dans l'onglet courant après un changement. */
export const APPEARANCE_EVENT = 'crm:appearance';

/** Couleurs de la barre système, alignées sur index.html et le manifest. */
export const THEME_COLORS: Record<ResolvedTheme, string> = {
  dark: '#0C0C0E',
  light: '#F4F5FA',
};

export const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: 'system', label: 'Système' },
  { value: 'light', label: 'Clair' },
  { value: 'dark', label: 'Sombre' },
];

export const DENSITY_OPTIONS: ReadonlyArray<{ value: DensityPreference; label: string }> = [
  { value: 'auto', label: 'Automatique' },
  { value: 'compact', label: 'Compacte' },
  { value: 'comfortable', label: 'Confortable' },
];

export interface AppearanceSnapshot {
  theme: ThemePreference;
  density: DensityPreference;
  /** Thème réellement rendu : `system` est résolu via `prefers-color-scheme`. */
  resolvedTheme: ResolvedTheme;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Repli mémoire quand localStorage est indisponible (navigation privée,
 * quota, iframe sans origine). Il ne survit pas au rechargement, mais évite
 * qu'un choix utilisateur soit immédiatement oublié dans l'onglet courant.
 */
const memoryPreferences: { theme: ThemePreference; density: DensityPreference } = {
  theme: 'system',
  density: 'auto',
};

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isDensityPreference(value: unknown): value is DensityPreference {
  return value === 'auto' || value === 'compact' || value === 'comfortable';
}

export function normalizeThemePreference(value: unknown): ThemePreference {
  return isThemePreference(value) ? value : 'system';
}

export function normalizeDensityPreference(value: unknown): DensityPreference {
  return isDensityPreference(value) ? value : 'auto';
}

/**
 * Résout un choix de thème en thème affichable.
 *
 * Fonction PURE : l'appelant fournit la préférence système, ce qui rend la
 * règle testable sans `matchMedia`. `system` ne devient jamais « system »
 * dans le DOM : il devient toujours `dark` ou `light`.
 */
export function resolveThemePreference(
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (preference === 'light' || preference === 'dark') return preference;
  return systemPrefersDark ? 'dark' : 'light';
}

/** Le navigateur préfère-t-il le sombre ? Sans matchMedia, on garde le repli sombre de index.html. */
export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return true;
  }
}

function defaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readThemePreference(
  storage: StorageLike | null = defaultStorage(),
): ThemePreference {
  if (!storage) return memoryPreferences.theme;
  try {
    const stored = storage.getItem(THEME_STORAGE_KEY);
    // Clé absente d'un stockage pourtant disponible = préférence par défaut,
    // pas le repli mémoire d'une session précédente.
    return stored === null ? 'system' : normalizeThemePreference(stored);
  } catch {
    return memoryPreferences.theme;
  }
}

export function readDensityPreference(
  storage: StorageLike | null = defaultStorage(),
): DensityPreference {
  if (!storage) return memoryPreferences.density;
  try {
    const stored = storage.getItem(DENSITY_STORAGE_KEY);
    return stored === null ? 'auto' : normalizeDensityPreference(stored);
  } catch {
    return memoryPreferences.density;
  }
}

/** Enregistre un thème valide. Les valeurs inconnues retombent sur `system`. */
export function saveThemePreference(
  storage: StorageLike | null,
  preference: unknown,
): ThemePreference {
  const value = normalizeThemePreference(preference);
  memoryPreferences.theme = value;
  if (storage) {
    try {
      storage.setItem(THEME_STORAGE_KEY, value);
    } catch {
      /* stockage indisponible : le repli mémoire prend le relais */
    }
  }
  return value;
}

/** Enregistre une densité valide. Les valeurs inconnues retombent sur `auto`. */
export function saveDensityPreference(
  storage: StorageLike | null,
  preference: unknown,
): DensityPreference {
  const value = normalizeDensityPreference(preference);
  memoryPreferences.density = value;
  if (storage) {
    try {
      storage.setItem(DENSITY_STORAGE_KEY, value);
    } catch {
      /* stockage indisponible : le repli mémoire prend le relais */
    }
  }
  return value;
}

/** Lit les deux préférences et résout le thème système. Ne modifie pas le DOM. */
export function readAppearance(
  storage: StorageLike | null = defaultStorage(),
): AppearanceSnapshot {
  const theme = readThemePreference(storage);
  const density = readDensityPreference(storage);
  return {
    theme,
    density,
    resolvedTheme: resolveThemePreference(theme, systemPrefersDark()),
  };
}

/**
 * Applique le thème résolu au document : classe `.dark`/`.light` (Tailwind),
 * `color-scheme` (contrôles natifs) et `meta[name=theme-color]` (barre iOS).
 * Le paramètre `doc` est injectable pour les tests sans DOM.
 */
export function applyThemeToDocument(
  resolved: ResolvedTheme,
  doc: Document | null = typeof document === 'undefined' ? null : document,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.classList.toggle('light', resolved === 'light');
  root.style.colorScheme = resolved;
  const meta = doc.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[resolved]);
}

/** Pose `data-density` sur <html> ; les variables DS-1 font le reste. */
export function applyDensityToDocument(
  density: DensityPreference,
  doc: Document | null = typeof document === 'undefined' ? null : document,
): void {
  if (!doc) return;
  doc.documentElement.setAttribute('data-density', density);
}

export function applySnapshotToDocument(
  snapshot: AppearanceSnapshot,
  doc: Document | null = typeof document === 'undefined' ? null : document,
): void {
  applyThemeToDocument(snapshot.resolvedTheme, doc);
  applyDensityToDocument(snapshot.density, doc);
}

/** Réapplique ce qui est stocké (utile au montage React ou après un `storage`). */
export function applyStoredAppearance(
  storage: StorageLike | null = defaultStorage(),
  doc: Document | null = typeof document === 'undefined' ? null : document,
): AppearanceSnapshot {
  const snapshot = readAppearance(storage);
  applySnapshotToDocument(snapshot, doc);
  return snapshot;
}

/** Prévient les autres composants du même onglet. */
export function emitAppearanceChange(snapshot: AppearanceSnapshot): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent<AppearanceSnapshot>(APPEARANCE_EVENT, { detail: snapshot }));
  } catch {
    /* environments sans CustomEvent : le DOM est déjà à jour */
  }
}

/**
 * Change le thème : persiste, applique immédiatement, puis émet
 * `crm:appearance`. La densité en cours est conservée.
 */
export function setThemePreference(
  preference: ThemePreference,
  storage: StorageLike | null = defaultStorage(),
): AppearanceSnapshot {
  saveThemePreference(storage, preference);
  const snapshot = readAppearance(storage);
  applyThemeToDocument(snapshot.resolvedTheme);
  emitAppearanceChange(snapshot);
  return snapshot;
}

/** Change la densité : persiste, applique immédiatement, puis émet l'événement. */
export function setDensityPreference(
  preference: DensityPreference,
  storage: StorageLike | null = defaultStorage(),
): AppearanceSnapshot {
  saveDensityPreference(storage, preference);
  const snapshot = readAppearance(storage);
  applyDensityToDocument(snapshot.density);
  emitAppearanceChange(snapshot);
  return snapshot;
}
