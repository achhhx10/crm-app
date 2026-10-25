import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * TOKENS MOBILES — non-régression du bug « triplets RGB dans hsl() ».
 *
 * `mobile/src/index.css` déclarait `--muted-foreground: 100 106 120`. Passé à
 * `hsl(var(--muted-foreground))`, le navigateur lisait `hsl(100 106% 120%)` :
 * la saturation et la luminosité étaient écrêtées, le texte devenait blanc sur
 * un fond blanc (1.00:1). Idem `--primary: 217 119 6`, rendu en
 * `hsl(217 100% 6%)` au lieu de l'ambre #D97706.
 *
 * Ce test lit le CSS comme le ferait le navigateur et mesure les contrastes
 * WCAG 1.4.3 (texte normal : 4.5:1) sur les paires réellement utilisées par
 * les composants mobiles, y compris les fonds teintés (`bg-primary/15`,
 * `bg-destructive/10`, `bg-success/15`).
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const css = readFileSync(`${projectRoot}mobile/src/index.css`, 'utf8');
const tailwindConfig = readFileSync(`${projectRoot}mobile/tailwind.config.ts`, 'utf8');
const uiSource = readFileSync(`${projectRoot}mobile/src/components/ui.tsx`, 'utf8');

const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

function readBlock(selector: ':root' | '.dark'): Record<string, string> {
  const start = cssWithoutComments.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`Bloc CSS introuvable: ${selector}`);
  const open = cssWithoutComments.indexOf('{', start);
  const close = cssWithoutComments.indexOf('}', open);
  const body = cssWithoutComments.slice(open + 1, close);
  const vars: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const declaration = /^\s*(--[\w-]+)\s*:\s*([^;]+);/.exec(line);
    if (declaration) vars[declaration[1]] = declaration[2].trim();
  }
  return vars;
}

const themes = {
  light: readBlock(':root'),
  dark: readBlock('.dark'),
} as const;

type Hsl = [number, number, number];

const HSL_TRIPLET = /^(\d{1,3}(?:\.\d+)?)\s+(\d{1,3}(?:\.\d+)?)%\s+(\d{1,3}(?:\.\d+)?)%$/;

function parseHsl(value: string): Hsl {
  const match = HSL_TRIPLET.exec(value.trim());
  if (!match) throw new Error(`Triplet HSL invalide (attendu « H S% L% »): ${value}`);
  const triplet: Hsl = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (triplet[0] > 360 || triplet[1] > 100 || triplet[2] > 100) {
    throw new Error(`Composante HSL hors bornes: ${value}`);
  }
  return triplet;
}

function hslToRgb([h, s, l]: Hsl): [number, number, number] {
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

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Alpha compositing of `foreground` over `background`, as CSS does for `/15`. */
function tint(foreground: [number, number, number], background: [number, number, number], alpha: number) {
  return foreground.map((channel, i) => channel * alpha + background[i] * (1 - alpha)) as [
    number,
    number,
    number,
  ];
}

function token(theme: keyof typeof themes, name: string): [number, number, number] {
  const value = themes[theme][`--${name}`];
  if (value === undefined) throw new Error(`Token --${name} absent du thème ${theme}`);
  return hslToRgb(parseHsl(value));
}

const COLOR_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'primary',
  'primary-foreground',
  'muted',
  'muted-foreground',
  'border',
  'destructive',
  'destructive-foreground',
  'success',
  'success-foreground',
  'ring',
] as const;

const TEXT_PAIRS: Array<[string, string]> = [
  ['foreground', 'background'],
  ['foreground', 'card'],
  ['muted-foreground', 'background'],
  ['muted-foreground', 'card'],
  ['muted-foreground', 'muted'],
  ['primary-foreground', 'primary'],
  ['primary', 'background'],
  ['primary', 'card'],
  ['primary', 'muted'],
  ['destructive', 'background'],
  ['destructive', 'card'],
  ['destructive-foreground', 'destructive'],
  ['success', 'background'],
  ['success', 'card'],
  ['success-foreground', 'success'],
];

const TINTED_PAIRS: Array<{ fg: string; surface: string; alpha: number; label: string }> = [
  { fg: 'primary', surface: 'card', alpha: 0.15, label: 'text-primary sur bg-primary/15 (carte)' },
  { fg: 'primary', surface: 'background', alpha: 0.15, label: 'text-primary sur bg-primary/15 (fond)' },
  { fg: 'destructive', surface: 'card', alpha: 0.1, label: 'text-destructive sur bg-destructive/10' },
  { fg: 'success', surface: 'card', alpha: 0.15, label: 'text-success sur bg-success/15' },
];

describe('tokens mobiles — format HSL', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: chaque couleur est un triplet « H S% L% » valide`, () => {
      for (const name of COLOR_TOKENS) {
        const value = themes[theme][`--${name}`];
        expect(value, `--${name} manquant (${theme})`).toBeDefined();
        expect(value, `--${name} n'est pas un triplet HSL (${theme})`).toMatch(HSL_TRIPLET);
      }
    });

    it(`${theme}: aucun ancien triplet RGB 0-255 ne subsiste`, () => {
      for (const [name, value] of Object.entries(themes[theme])) {
        if (name === '--radius') continue;
        expect(value, `${name} ressemble encore à un triplet RGB`).not.toMatch(
          /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/
        );
      }
    });

    it(`${theme}: --primary est un ambre, pas le bleu hsl(217 100% 6%)`, () => {
      const [hue] = parseHsl(themes[theme]['--primary']);
      expect(hue).toBeGreaterThanOrEqual(20);
      expect(hue).toBeLessThanOrEqual(45);
    });
  }
});

describe('tokens mobiles — contrastes WCAG AA', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: toutes les paires texte/fond atteignent 4.5:1`, () => {
      const failures: string[] = [];
      for (const [fg, bg] of TEXT_PAIRS) {
        const ratio = contrast(token(theme, fg), token(theme, bg));
        if (ratio < 4.5) {
          failures.push(`${fg}/${bg} = ${ratio.toFixed(2)}:1`);
        }
      }
      expect(failures).toEqual([]);
    });

    it(`${theme}: les textes sur fonds teintés atteignent 4.5:1`, () => {
      const failures: string[] = [];
      for (const { fg, surface, alpha, label } of TINTED_PAIRS) {
        const surfaceRgb = tint(token(theme, fg), token(theme, surface), alpha);
        const ratio = contrast(token(theme, fg), surfaceRgb);
        if (ratio < 4.5) {
          failures.push(`${label} = ${ratio.toFixed(2)}:1`);
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it('conserve les ratios documentés du thème clair', () => {
    // Garde-fou : si quelqu'un « harmonise » l'ambre vers le haut, ce test casse.
    expect(contrast(token('light', 'muted-foreground'), token('light', 'background'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('light', 'primary-foreground'), token('light', 'primary'))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('tokens mobiles — chaîne Tailwind', () => {
  it('déclare les trois couches Tailwind, sinon aucune utilité n’est générée', () => {
    expect(css).toMatch(/@tailwind base;/);
    expect(css).toMatch(/@tailwind components;/);
    expect(css).toMatch(/@tailwind utilities;/);
  });
});

describe('tokens mobiles — rayon et densité tactile', () => {
  it('utilise --radius: 0.5rem, comme le desktop', () => {
    expect(css).toMatch(/--radius:\s*0\.5rem;/);
  });

  it('dérive lg/md/sm de --radius au lieu de 0.75rem', () => {
    expect(tailwindConfig).toMatch(/lg:\s*'var\(--radius\)'/);
    expect(tailwindConfig).toMatch(/md:\s*'calc\(var\(--radius\) - 2px\)'/);
    expect(tailwindConfig).not.toMatch(/lg:\s*'0\.75rem'/);
  });

  it('préserve les cibles tactiles de 48 px dans ui.tsx', () => {
    expect(uiSource.match(/min-h-\[48px\]/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(uiSource).not.toMatch(/min-h-\[44px\]/);
  });

  it('garde les primitives EmptyState, Sheet et SkeletonList exportées', () => {
    expect(uiSource).toContain('export function EmptyState');
    expect(uiSource).toContain('export function Sheet');
    expect(uiSource).toContain('export function SkeletonList');
    expect(uiSource).toContain('if (!open) return null;');
    expect(uiSource).toContain('aria-busy="true"');
  });
});
