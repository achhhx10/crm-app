/**
 * SOCLE VISUEL — application du thème et de la densité avant le premier paint.
 *
 * Clés (localStorage) :
 *   crm_theme   : "system" | "light" | "dark"        (défaut : "system")
 *   crm_density : "auto" | "compact" | "comfortable" (défaut : "auto")
 *
 * Le script est volontairement en ES5 : il est chargé en tout premier dans le
 * <body> et doit s'exécuter sans transpilation. Toute erreur de stockage est
 * absorbée pour que l'application reste utilisable en navigation privée.
 */
(function () {
  var root = document.documentElement;
  var THEME_KEY = 'crm_theme';
  var DENSITY_KEY = 'crm_density';
  var THEME_VALUES = ['system', 'light', 'dark'];
  var DENSITY_VALUES = ['auto', 'compact', 'comfortable'];
  var THEME_COLORS = { dark: '#1A1D1B', light: '#F6F4EF' };

  function readPreference(key, allowed, fallback) {
    try {
      var value = window.localStorage.getItem(key);
      return allowed.indexOf(value) === -1 ? fallback : value;
    } catch (error) {
      return fallback;
    }
  }

  function writePreference(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (error) {
      /* stockage indisponible : l'application fonctionne quand même */
    }
  }

  function systemTheme() {
    if (typeof window.matchMedia !== 'function') return 'dark';
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }

  function resolveTheme(preference) {
    if (preference === 'light' || preference === 'dark') return preference;
    return systemTheme();
  }

  function updateThemeColor(theme) {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[theme]);
  }

  function applyTheme(preference) {
    var theme = resolveTheme(preference);
    var isDark = theme === 'dark';
    root.classList.toggle('dark', isDark);
    root.classList.toggle('light', !isDark);
    root.style.colorScheme = theme;
    updateThemeColor(theme);
    return theme;
  }

  function applyDensity(preference) {
    root.setAttribute('data-density', preference);
    return preference;
  }

  function applyAll() {
    var themePreference = readPreference(THEME_KEY, THEME_VALUES, 'system');
    var densityPreference = readPreference(DENSITY_KEY, DENSITY_VALUES, 'auto');
    applyTheme(themePreference);
    applyDensity(densityPreference);
  }

  // --- Premier paint : aucune attente, aucun flash. -----------------------
  applyAll();

  // --- Suivi du thème système (préférence "system" uniquement). -----------
  if (typeof window.matchMedia === 'function') {
    var colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    var onSystemThemeChange = function () {
      applyTheme(readPreference(THEME_KEY, THEME_VALUES, 'system'));
    };
    if (typeof colorSchemeQuery.addEventListener === 'function') {
      colorSchemeQuery.addEventListener('change', onSystemThemeChange);
    } else if (typeof colorSchemeQuery.addListener === 'function') {
      colorSchemeQuery.addListener(onSystemThemeChange);
    }
  }

  // --- Synchronisation inter-onglets. ------------------------------------
  window.addEventListener('storage', function (event) {
    if (event.key === THEME_KEY || event.key === null) {
      applyTheme(readPreference(THEME_KEY, THEME_VALUES, 'system'));
    }
    if (event.key === DENSITY_KEY || event.key === null) {
      applyDensity(readPreference(DENSITY_KEY, DENSITY_VALUES, 'auto'));
    }
  });

  // --- API minimale pour les contrôles d'apparence (DS-2 / DS-3). --------
  window.crmTheme = {
    resolveTheme: resolveTheme,
    getThemePreference: function () {
      return readPreference(THEME_KEY, THEME_VALUES, 'system');
    },
    getDensityPreference: function () {
      return readPreference(DENSITY_KEY, DENSITY_VALUES, 'auto');
    },
    setTheme: function (preference) {
      var value = THEME_VALUES.indexOf(preference) === -1 ? 'system' : preference;
      writePreference(THEME_KEY, value);
      applyTheme(value);
      return value;
    },
    setDensity: function (preference) {
      var value = DENSITY_VALUES.indexOf(preference) === -1 ? 'auto' : preference;
      writePreference(DENSITY_KEY, value);
      applyDensity(value);
      return value;
    },
    refresh: applyAll,
  };
})();
