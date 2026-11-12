import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * SOCLE VISUEL — tokens, thème (system/light/dark) et densité.
 *
 * Ce fichier lit les sources comme le ferait le navigateur (CSS, config
 * Tailwind, script d'init) et exécute `theme-init.js` dans un DOM minimal.
 * Aucun test de rendu : la fondation visuelle doit rester vérifiable sans
 * navigateur.
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const css = readFileSync(`${projectRoot}src/index.css`, 'utf8');
const tailwind = readFileSync(`${projectRoot}tailwind.config.ts`, 'utf8');
const themeInit = readFileSync(`${projectRoot}public/theme-init.js`, 'utf8');
const html = readFileSync(`${projectRoot}index.html`, 'utf8');
const manifest = JSON.parse(
  readFileSync(`${projectRoot}public/manifest.json`, 'utf8')
) as { background_color: string; theme_color: string };

function readCssBlock(selector: RegExp): Record<string, string> {
  const match = selector.exec(css);
  if (!match) throw new Error(`Bloc CSS introuvable : ${selector}`);
  const open = css.indexOf('{', match.index);
  const close = css.indexOf('}', open);
  const body = css.slice(open + 1, close);
  const vars: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const declaration = /^\s*(--[\w-]+)\s*:\s*([^;]+);/.exec(line);
    if (declaration) vars[declaration[1]] = declaration[2].trim();
  }
  return vars;
}

const light = readCssBlock(/:root\s*\{/);
const dark = readCssBlock(/\n\s*\.dark\s*\{/);

type Hsl = [number, number, number];
type Rgb = [number, number, number];

function parseHsl(value: string): Hsl {
  const match = /^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/.exec(value.trim());
  if (!match) throw new Error(`Valeur HSL inattendue : ${value}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function hslToRgb([h, s, l]: Hsl): Rgb {
  const hue = (((h % 360) + 360) % 360) / 360;
  const sat = s / 100;
  const light = l / 100;
  if (sat === 0) return [light, light, light];
  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
  const p = 2 * light - q;
  const channel = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [channel(hue + 1 / 3), channel(hue), channel(hue - 1 / 3)];
}

function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/**
 * HSL arrondi à l'entier (valeurs de la charte) vs hex de référence : on
 * tolère ±2/255 par canal, l'écart maximal d'un arrondi de teinte.
 */
function expectCloseToHex(hslValue: string, hex: string): void {
  const actual = hslToRgb(parseHsl(hslValue)).map((channel) => Math.round(channel * 255));
  const expected = hexToRgb(hex);
  actual.forEach((channel, index) => {
    expect(
      Math.abs(channel - expected[index]),
      `${hslValue} ≈ ${hex} (canal ${index})`
    ).toBeLessThanOrEqual(2);
  });
}

function relativeLuminance([r, g, b]: Rgb): number {
  const [red, green, blue] = [r, g, b].map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(foreground: string, background: string): number {
  const a = relativeLuminance(hslToRgb(parseHsl(foreground)));
  const b = relativeLuminance(hslToRgb(parseHsl(background)));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const semanticTokens = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'surface',
  'primary',
  'primary-hover',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'success',
  'success-foreground',
  'info',
  'info-foreground',
  'warning',
  'warning-foreground',
  'border',
  'input',
  'ring',
  'radius',
  'radius-card',
  'shadow-card',
  'shadow-card-hover',
  'sidebar',
  'surface-raised',
  'surface-hover',
  'primary-text',
  'nav-active',
  'nav-active-foreground',
  'nav-rail',
  'brand-blue',
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'chart-6',
];

describe('Tokens — contrats de la charte', () => {
  it('définit le même jeu de tokens dans le clair et le sombre', () => {
    for (const token of semanticTokens) {
      expect(light[`--${token}`], `clair : --${token}`).toBeTruthy();
      expect(dark[`--${token}`], `sombre : --${token}`).toBeTruthy();
    }
  });

  it('pose la primaire claire orange #B8431E et son survol #993415', () => {
    expect(light['--primary']).toBe('14.4 72% 42%');
    expect(light['--primary-hover']).toBe('14.1 75.9% 34.1%');
    expectCloseToHex(light['--primary'], '#B8431E');
    expectCloseToHex(light['--primary-hover'], '#993415');
    expect(light['--primary-foreground']).toBe('0 0% 100%');
  });

  it('pose la primaire sombre orange #F06A3D et un survol plus clair', () => {
    expect(dark['--primary']).toBe('15.1 85.6% 59%');
    expectCloseToHex(dark['--primary'], '#F06A3D');
    expect(dark['--primary-hover']).not.toBe(dark['--primary']);
    expect(parseHsl(dark['--primary-hover'])[2]).toBeGreaterThan(
      parseHsl(dark['--primary'])[2]
    );
    expectCloseToHex(dark['--primary-foreground'], '#181B19');
  });

  it('respecte les neutres clairs Warm Ivory', () => {
    expect(light['--background']).toBe('42.9 28% 95.1%');
    expect(light['--card']).toBe('0 0% 100%');
    expect(light['--border']).toBe('38.8 17.9% 81.4%');
    expect(light['--foreground']).toBe('140 5.5% 10.8%');
    expect(light['--muted']).toBe('38.2 29.7% 92.7%');
    expect(light['--muted-foreground']).toBe('128.6 3.7% 37.5%');

    expectCloseToHex(light['--background'], '#F6F4EF');
    expectCloseToHex(light['--card'], '#FFFFFF');
    expectCloseToHex(light['--border'], '#D8D2C7');
    expectCloseToHex(light['--foreground'], '#1A1D1B');
    expectCloseToHex(light['--muted'], '#F2EEE7');
    expectCloseToHex(light['--muted-foreground'], '#5C635D');
  });

  it('respecte les neutres sombres Warm Graphite', () => {
    expect(dark['--background']).toBe('140 5.5% 10.8%');
    expect(dark['--card']).toBe('132 5.4% 18.2%');
    expect(dark['--border']).toBe('127.5 5.6% 28.2%');
    expect(dark['--foreground']).toBe('100 13% 95.5%');
    expect(dark['--muted']).toBe('130 5.9% 20%');
    expect(dark['--muted-foreground']).toBe('106.7 5.4% 67.3%');

    expectCloseToHex(dark['--background'], '#1A1D1B');
    expectCloseToHex(dark['--card'], '#2C312D');
    expectCloseToHex(dark['--border'], '#444C45');
    expectCloseToHex(dark['--foreground'], '#F3F5F2');
    expectCloseToHex(dark['--muted'], '#303631');
    expectCloseToHex(dark['--muted-foreground'], '#A9B0A7');
  });

  it('conserve les couleurs sémantiques de la charte Aigency', () => {
    expect(light['--success']).toBe('150.3 59.5% 30%');
    expect(light['--warning']).toBe('39.1 100% 27.1%');
    expect(light['--destructive']).toBe('356.4 57.3% 45.9%');
    expect(light['--info']).toBe('211.1 61.2% 44.5%');

    expect(dark['--success']).toBe('145.9 51.2% 66.3%');
    expect(dark['--warning']).toBe('38 83.4% 69.2%');
    expect(dark['--destructive']).toBe('359 100% 75.7%');
    expect(dark['--info']).toBe('214.9 100% 76.1%');
  });

  it('garde le clair lisible (WCAG AA)', () => {
    expect(contrast(light['--primary-foreground'], light['--primary'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light['--foreground'], light['--background'])).toBeGreaterThanOrEqual(7);
    expect(contrast(light['--muted-foreground'], light['--background'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light['--border'], light['--background'])).toBeGreaterThanOrEqual(1.1);
    expect(contrast(light['--ring'], light['--background'])).toBeGreaterThanOrEqual(3);
  });

  it('garde le sombre lisible (WCAG AA)', () => {
    expect(contrast(dark['--primary-foreground'], dark['--primary'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark['--foreground'], dark['--background'])).toBeGreaterThanOrEqual(7);
    expect(contrast(dark['--muted-foreground'], dark['--background'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark['--ring'], dark['--background'])).toBeGreaterThanOrEqual(3);
  });

  it('fixe le rayon des contrôles à 10 px et celui des cartes à 18 px', () => {
    expect(light['--radius']).toBe('0.625rem');
    expect(dark['--radius']).toBe('0.625rem');
    expect(light['--radius-card']).toBe('1.125rem');
    expect(dark['--radius-card']).toBe('1.125rem');
    expect(css).toMatch(/--radius:\s*0\.625rem;/);
    expect(css).toMatch(/--radius-card:\s*1\.125rem;/);
  });

  it('pose des ombres douces distinctes clair / sombre', () => {
    expect(light['--shadow-card']).toContain('0 10px 30px');
    expect(light['--shadow-card']).toContain('rgb(26 29 27 / 0.07)');
    expect(dark['--shadow-card']).toContain('0 10px 30px');
    expect(dark['--shadow-card']).toContain('rgb(0 0 0 / 0.22)');
    expect(light['--shadow-card-hover']).not.toBe(light['--shadow-card']);
    expect(dark['--shadow-card-hover']).not.toBe(dark['--shadow-card']);
  });

  it('expose les tailles de texte 12 / 14 / 28 px', () => {
    expect(light['--text-meta']).toBe('0.75rem');
    expect(light['--text-body']).toBe('0.875rem');
    expect(light['--text-kpi']).toBe('1.75rem');
    expect(css).toMatch(/body\s*\{[\s\S]*?font-size:\s*var\(--text-body\)/);
  });
});

describe('Tokens — chaîne Tailwind', () => {
  it('mappe primaire, primaire-survol et surface', () => {
    expect(tailwind).toMatch(/hover:\s*'hsl\(var\(--primary-hover\)\)'/);
    expect(tailwind).toMatch(/surface:\s*\{[\s\S]*?DEFAULT:\s*'hsl\(var\(--surface\)\)'/);
  });

  it('dérive l’échelle de rayons 4 / 6 / 8 px de --radius', () => {
    expect(tailwind).toMatch(/sm:\s*'calc\(var\(--radius\) - 2px\)'/);
    expect(tailwind).toMatch(/md:\s*'var\(--radius\)'/);
    expect(tailwind).toMatch(/lg:\s*'calc\(var\(--radius\) \+ 2px\)'/);
  });

  it('branche les ombres carte sur les variables de thème', () => {
    expect(tailwind).toMatch(/card:\s*'var\(--shadow-card\)'/);
    expect(tailwind).toMatch(/'card-hover':\s*'var\(--shadow-card-hover\)'/);
    expect(tailwind).toMatch(/'card-dark':\s*'var\(--shadow-card\)'/);
  });

  it('expose meta / body / kpi et les espacements de densité', () => {
    expect(tailwind).toMatch(/meta:\s*\['var\(--text-meta\)'/);
    expect(tailwind).toMatch(/body:\s*\['var\(--text-body\)'/);
    expect(tailwind).toMatch(/kpi:\s*\['var\(--text-kpi\)'/);
    expect(tailwind).toMatch(/row:\s*'var\(--row-height\)'/);
    expect(tailwind).toMatch(/cell:\s*'var\(--cell-py\)'/);
    expect(tailwind).toMatch(/control:\s*'var\(--control-height\)'/);
    expect(tailwind).toMatch(/card:\s*'var\(--card-padding\)'/);
    expect(tailwind).toMatch(/gutter:\s*'var\(--page-gutter\)'/);
  });
});

describe('Densité — auto / compact / confortable', () => {
  const compact = readCssBlock(/html\[data-density='compact'\]\s*\{/);
  const comfortable = readCssBlock(/html\[data-density='comfortable'\]\s*\{/);

  it('déclare les cinq variables consommées par DS-3', () => {
    for (const token of [
      'row-height',
      'cell-py',
      'control-height',
      'card-padding',
      'page-gutter',
    ]) {
      expect(light[`--${token}`], `--${token}`).toBeTruthy();
    }
  });

  it('applique les mesures compactes 36 / 8 / 40 / 16', () => {
    expect(compact['--row-height']).toBe('36px');
    expect(compact['--cell-py']).toBe('8px');
    expect(compact['--control-height']).toBe('40px');
    expect(compact['--card-padding']).toBe('16px');
  });

  it('applique les mesures confortables 46 / 12 / 44 / 20', () => {
    expect(comfortable['--row-height']).toBe('46px');
    expect(comfortable['--cell-py']).toBe('12px');
    expect(comfortable['--control-height']).toBe('44px');
    expect(comfortable['--card-padding']).toBe('20px');
  });

  it('résout auto en compact sous 768 px et en confortable au-dessus', () => {
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{[\s\S]*?html\[data-density='auto'\][\s\S]*?--row-height:\s*36px/
    );
    expect(css).toMatch(
      /@media \(min-width: 768px\) \{[\s\S]*?html\[data-density='auto'\][\s\S]*?--row-height:\s*46px/
    );
  });
});

type ThemeHarness = {
  classes: Set<string>;
  attributes: Record<string, string>;
  style: Record<string, string>;
  meta: { content: string };
  storage: Record<string, string>;
  media: { matches: boolean };
  sandbox: {
    window: {
      crmTheme: {
        setTheme: (value: string) => string;
        setDensity: (value: string) => string;
        getThemePreference: () => string;
        getDensityPreference: () => string;
      };
    };
  };
  fireMediaChange: () => void;
  fireStorage: (key: string | null) => void;
};

function runThemeInit(options: { stored?: Record<string, string>; prefersDark?: boolean } = {}): ThemeHarness {
  const storage: Record<string, string> = { ...(options.stored ?? {}) };
  const classes = new Set<string>();
  const attributes: Record<string, string> = {};
  const style: Record<string, string> = {};
  const meta = {
    content: '',
    setAttribute(name: string, value: string) {
      if (name === 'content') this.content = value;
    },
  };
  const mediaListeners: Array<() => void> = [];
  const storageListeners: Array<(event: { key: string | null }) => void> = [];
  const media = { matches: options.prefersDark ?? true };

  const windowStub: any = {
    localStorage: {
      getItem(key: string) {
        return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null;
      },
      setItem(key: string, value: string) {
        storage[key] = String(value);
      },
    },
    matchMedia() {
      return {
        get matches() {
          return media.matches;
        },
        addEventListener(type: string, listener: () => void) {
          if (type === 'change') mediaListeners.push(listener);
        },
      };
    },
    addEventListener(type: string, listener: (event: { key: string | null }) => void) {
      if (type === 'storage') storageListeners.push(listener);
    },
  };

  const documentStub = {
    documentElement: {
      classList: {
        toggle(name: string, force?: boolean) {
          if (force) classes.add(name);
          else classes.delete(name);
        },
      },
      setAttribute(name: string, value: string) {
        attributes[name] = value;
      },
      style,
    },
    querySelector(selector: string) {
      return selector === 'meta[name="theme-color"]' ? meta : null;
    },
  };

  const sandbox: any = { window: windowStub, document: documentStub, console };
  vm.createContext(sandbox);
  vm.runInContext(themeInit, sandbox);

  return {
    classes,
    attributes,
    style,
    meta,
    storage,
    media,
    sandbox,
    fireMediaChange: () => mediaListeners.forEach((listener) => listener()),
    fireStorage: (key) => storageListeners.forEach((listener) => listener({ key })),
  };
}

describe('theme-init — avant le premier paint', () => {
  it('suit le système par défaut (sombre) et met à jour theme-color', () => {
    const run = runThemeInit({ prefersDark: true });
    expect(run.classes.has('dark')).toBe(true);
    expect(run.classes.has('light')).toBe(false);
    expect(run.style.colorScheme).toBe('dark');
    expect(run.meta.content).toBe('#1A1D1B');
    expect(run.attributes['data-density']).toBe('auto');
  });

  it('suit le système par défaut (clair)', () => {
    const run = runThemeInit({ prefersDark: false });
    expect(run.classes.has('dark')).toBe(false);
    expect(run.classes.has('light')).toBe(true);
    expect(run.style.colorScheme).toBe('light');
    expect(run.meta.content).toBe('#F6F4EF');
  });

  it('réagit au changement de prefers-color-scheme en mode system', () => {
    const run = runThemeInit({ prefersDark: true, stored: { crm_theme: 'system' } });
    run.media.matches = false;
    run.fireMediaChange();
    expect(run.classes.has('dark')).toBe(false);
    expect(run.style.colorScheme).toBe('light');
    expect(run.meta.content).toBe('#F6F4EF');
  });

  it('ignore le système quand un choix manuel est posé', () => {
    const run = runThemeInit({ prefersDark: true, stored: { crm_theme: 'light' } });
    expect(run.classes.has('dark')).toBe(false);
    run.media.matches = true;
    run.fireMediaChange();
    expect(run.classes.has('dark')).toBe(false);
    expect(run.style.colorScheme).toBe('light');
  });

  it('restaure le mode sombre manuel', () => {
    const run = runThemeInit({ prefersDark: false, stored: { crm_theme: 'dark' } });
    expect(run.classes.has('dark')).toBe(true);
    expect(run.style.colorScheme).toBe('dark');
    expect(run.meta.content).toBe('#1A1D1B');
  });

  it('retombe sur system et auto pour des valeurs inconnues', () => {
    const run = runThemeInit({
      prefersDark: true,
      stored: { crm_theme: 'neon', crm_density: 'huge' },
    });
    expect(run.classes.has('dark')).toBe(true);
    expect(run.attributes['data-density']).toBe('auto');
  });

  it('applique la densité stockée', () => {
    const run = runThemeInit({ stored: { crm_density: 'compact' } });
    expect(run.attributes['data-density']).toBe('compact');
  });

  it('se synchronise entre onglets via storage', () => {
    const run = runThemeInit({
      prefersDark: false,
      stored: { crm_theme: 'light', crm_density: 'auto' },
    });

    run.storage.crm_theme = 'dark';
    run.fireStorage('crm_theme');
    expect(run.classes.has('dark')).toBe(true);
    expect(run.meta.content).toBe('#1A1D1B');

    run.storage.crm_density = 'comfortable';
    run.fireStorage('crm_density');
    expect(run.attributes['data-density']).toBe('comfortable');
  });

  it('expose une API de réglage qui persiste', () => {
    const run = runThemeInit({ prefersDark: true });
    const api = run.sandbox.window.crmTheme;

    expect(api.setTheme('light')).toBe('light');
    expect(run.classes.has('dark')).toBe(false);
    expect(run.storage.crm_theme).toBe('light');
    expect(api.getThemePreference()).toBe('light');

    expect(api.setDensity('compact')).toBe('compact');
    expect(run.attributes['data-density']).toBe('compact');
    expect(run.storage.crm_density).toBe('compact');
    expect(api.getDensityPreference()).toBe('compact');

    expect(api.setTheme('unknown')).toBe('system');
    expect(api.getThemePreference()).toBe('system');
  });

  it('déclare ses clés et ses écouteurs dans le script', () => {
    expect(themeInit).toContain("'crm_theme'");
    expect(themeInit).toContain("'crm_density'");
    expect(themeInit).toContain('prefers-color-scheme: dark');
    expect(themeInit).toContain("addEventListener('storage'");
    expect(themeInit).toContain("'#1A1D1B'");
    expect(themeInit).toContain("'#F6F4EF'");
  });
});

describe('index.html et manifest — pas de flash sans JS', () => {
  it('conserve le sombre comme repli et charge theme-init avant React', () => {
    expect(html).toMatch(/<html[^>]*class="dark"/);
    expect(html).toMatch(/<html[^>]*data-density="auto"/);
    expect(html.indexOf('/theme-init.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/theme-init.js')).toBeLessThan(html.indexOf('id="root"'));
  });

  it('déclare theme-color et color-scheme cohérents', () => {
    expect(html).toMatch(/<meta name="theme-color" content="#1A1D1B"/);
    expect(html).toMatch(/<meta name="color-scheme" content="dark light"/);
  });

  it('aligne le manifest sur le fond sombre', () => {
    expect(manifest.background_color).toBe('#1A1D1B');
    expect(manifest.theme_color).toBe('#1A1D1B');
  });
});
