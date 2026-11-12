import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ConfirmDialog } from '../../src/components/ui/confirm-dialog';
import { Dialog, DialogHeader, DialogTitle } from '../../src/components/ui/dialog';
import { ErrorState } from '../../src/components/ui/error-state';
import {
  TOAST_MAX_VISIBLE,
  ToastItem,
  ToastProvider,
  ToastViewport,
  toastDuration,
  type ToastData,
} from '../../src/components/ui/toast';

/**
 * SOCLE DESIGN — contrastes, zoom mobile, toasts, dialogue nommé, ErrorState.
 *
 * Le harnais du projet n'ouvre pas de navigateur (voir les specs E2E) : on
 * mesure les variables CSS et on rend les composants purs avec
 * `renderToStaticMarkup`. Les effets ne s'exécutent pas en SSR, c'est pourquoi
 * `ToastViewport` et `ToastItem` sont exportés séparément du provider.
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const css = readFileSync(`${projectRoot}src/index.css`, 'utf8');
const html = readFileSync(`${projectRoot}index.html`, 'utf8');

function readCssBlock(selector: RegExp): Record<string, string> {
  const match = selector.exec(css);
  if (!match) throw new Error(`Bloc CSS introuvable: ${selector}`);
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

type Hsl = [number, number, number];

function parseHsl(value: string): Hsl {
  const match = /^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/.exec(value.trim());
  if (!match) throw new Error(`Valeur HSL inattendue: ${value}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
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

function contrastRgb(
  foreground: [number, number, number],
  background: [number, number, number]
): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function contrast(foreground: Hsl, background: Hsl): number {
  return contrastRgb(hslToRgb(foreground), hslToRgb(background));
}

/** `bg-<token>/10` is the colour composited at 10 % over the white card. */
function mixWithWhite(color: Hsl, alpha: number): [number, number, number] {
  return hslToRgb(color).map((channel) => channel * alpha + 1 * (1 - alpha)) as [
    number,
    number,
    number,
  ];
}

function mixWith(color: Hsl, background: Hsl, alpha: number): [number, number, number] {
  const foreground = hslToRgb(color);
  const base = hslToRgb(background);
  return foreground.map(
    (channel, index) => channel * alpha + base[index] * (1 - alpha),
  ) as [number, number, number];
}

const light = readCssBlock(/:root\s*\{/);
const dark = readCssBlock(/\n\s*\.dark\s*\{/);
const semanticTokens = ['primary', 'warning', 'info', 'success', 'destructive'] as const;

describe('Thème clair — contrastes WCAG AA (>= 4,5:1)', () => {
  it('les cinq paires sémantiques corrigées passent en texte normal', () => {
    for (const token of semanticTokens) {
      // Le couple réellement rendu: `bg-<token>` + `text-<token>-foreground`.
      const ratio = contrast(
        parseHsl(light[`--${token}-foreground`]),
        parseHsl(light[`--${token}`])
      );
      expect(ratio, `${token}-foreground sur ${token}`).toBeGreaterThanOrEqual(4.5);

      // Ces couleurs servent aussi de texte (`text-primary`, `text-warning`…)
      // sur le fond de page: elles doivent donc passer dans l'autre sens aussi.
      const asText = contrast(parseHsl(light[`--${token}`]), parseHsl(light['--background']));
      expect(asText, `${token} en texte sur --background`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('garde une marge sur les fonds teintés à 10 % (text-primary sur bg-primary/10)', () => {
    for (const token of semanticTokens) {
      const foreground = parseHsl(light[`--${token}`]);
      const tinted = mixWithWhite(parseHsl(light[`--${token}`]), 0.1);
      expect(
        contrastRgb(hslToRgb(foreground), tinted),
        `${token} sur ${token}/10`
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('l’anneau de focus atteint 3:1 (WCAG 1.4.11)', () => {
    expect(contrast(parseHsl(light['--ring']), parseHsl(light['--background']))).toBeGreaterThanOrEqual(3);
  });

  it('garde le libellé de navigation active lisible sur sa teinte', () => {
    for (const [name, theme] of [
      ['clair', light],
      ['sombre', dark],
    ] as const) {
      const tinted = mixWith(
        parseHsl(theme['--nav-active']),
        parseHsl(theme['--sidebar']),
        0.1,
      );
      expect(
        contrastRgb(hslToRgb(parseHsl(theme['--nav-active-foreground'])), tinted),
        `navigation active ${name}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('assainit aussi la paire accent des fonds de survol', () => {
    expect(
      contrast(parseHsl(light['--accent-foreground']), parseHsl(light['--accent']))
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('ne dégrade pas le thème sombre, qui reste au-dessus de 5,4:1', () => {
    // Valeurs volontairement figées: si quelqu'un « harmonise » le clair et le
    // sombre, ce test casse avant que la régression n'arrive en production.
    // Warm Graphite : contrat sombre de la refonte premium.
    expect(dark['--primary']).toBe('15.1 85.6% 59%');
    expect(dark['--warning']).toBe('38 83.4% 69.2%');
    expect(dark['--info']).toBe('214.9 100% 76.1%');
    expect(dark['--success']).toBe('145.9 51.2% 66.3%');
    expect(dark['--destructive']).toBe('359 100% 75.7%');

    for (const token of semanticTokens) {
      const ratio = contrast(
        parseHsl(dark[`--${token}-foreground`]),
        parseHsl(dark[`--${token}`])
      );
      expect(ratio, `dark ${token}`).toBeGreaterThanOrEqual(5.4);
    }
  });
});

describe('Zoom mobile', () => {
  it('laisse la page zoomable', () => {
    expect(html).toContain('name="viewport"');
    expect(html).not.toContain('user-scalable=no');
    expect(html).not.toContain('maximum-scale=1');
  });

  it('force les champs à 16px pour empêcher le zoom iOS', () => {
    expect(css).toMatch(/@media \(max-width: 767px\) \{[\s\S]*?font-size: 16px !important/);
    const mobileBlock = /@media \(max-width: 767px\) \{([\s\S]*?)\n  \}/.exec(css)?.[1] ?? '';
    expect(mobileBlock).toContain('input');
    expect(mobileBlock).toContain('select');
    expect(mobileBlock).toContain('textarea');
  });
});

describe('Toasts accessibles', () => {
  const renderViewport = (toasts: ToastData[], pausedIds?: Record<number, boolean>) =>
    renderToStaticMarkup(React.createElement(ToastViewport, { toasts, pausedIds }));

  it('expose une région polie (role=status) et une région assertive (role=alert)', () => {
    const markup = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement('span', null, 'app'))
    );
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('aria-live="assertive"');
  });

  it('annonce un succès dans la région polie', () => {
    const markup = renderViewport([
      { id: 1, message: 'Prospect enregistré', type: 'success', duration: 5000 },
    ]);
    const politeStart = markup.indexOf('role="status"');
    const assertiveStart = markup.indexOf('role="alert"');
    expect(politeStart).toBeGreaterThanOrEqual(0);
    expect(assertiveStart).toBeGreaterThan(politeStart);
    expect(markup.slice(politeStart, assertiveStart)).toContain('Prospect enregistré');
  });

  it('annonce une erreur de façon assertive et nomme le bouton de fermeture', () => {
    const markup = renderViewport([
      { id: 2, message: 'Échec de l’enregistrement', type: 'error', duration: 8000 },
    ]);
    const assertiveStart = markup.indexOf('role="alert"');
    expect(markup.slice(assertiveStart)).toContain('data-toast-type="error"');
    expect(markup.slice(assertiveStart)).toContain('Échec de l’enregistrement');
    expect(markup).toContain('aria-label="Fermer la notification"');
  });

  it('laisse 6 à 8 s aux erreurs et gèle la barre en pause', () => {
    expect(toastDuration('error')).toBeGreaterThanOrEqual(6000);
    expect(toastDuration('error')).toBeLessThanOrEqual(8000);
    expect(toastDuration('success')).toBeLessThan(toastDuration('error'));

    const markup = renderToStaticMarkup(
      React.createElement(ToastItem, {
        toast: { id: 3, message: 'Erreur', type: 'error', duration: 8000 },
        paused: true,
      })
    );
    expect(markup).toContain('animation-play-state:paused');
    expect(markup).toContain('animation-duration:8000ms');
  });

  it('plafonne la pile à trois notifications', () => {
    expect(TOAST_MAX_VISIBLE).toBe(3);
  });
});

describe('Dialogue nommé', () => {
  const renderDialog = (props: Record<string, unknown>, children: React.ReactNode) =>
    renderToStaticMarkup(
      React.createElement(Dialog, { open: true, onClose: () => {}, ...props }, children)
    );

  it('relie aria-labelledby à l’id généré par DialogTitle', () => {
    const markup = renderDialog(
      {},
      React.createElement(
        DialogHeader,
        null,
        React.createElement(DialogTitle, null, 'Renommer le canal'),
        React.createElement('p', null, 'Nouveau nom')
      )
    );

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('>Renommer le canal</h2>');

    const labelledBy = /aria-labelledby="([^"]+)"/.exec(markup)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(markup).toContain(`id="${labelledBy}"`);
  });

  it('donne la priorité à un aria-label explicite', () => {
    const markup = renderDialog(
      { 'aria-label': 'Paramètres du compte' },
      React.createElement(DialogTitle, null, 'Titre visible')
    );
    expect(markup).toContain('aria-label="Paramètres du compte"');
    expect(markup).not.toContain('aria-labelledby=');
  });

  it('nomme aussi ConfirmDialog sans modifier son API', () => {
    const markup = renderToStaticMarkup(
      React.createElement(ConfirmDialog, {
        open: true,
        title: 'Supprimer le prospect ?',
        onConfirm: () => {},
        onClose: () => {},
      })
    );
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(markup)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(markup).toContain(`id="${labelledBy}"`);
  });
});

describe('ErrorState partagé', () => {
  it('rend la variante page avec role=alert, titre, description et Réessayer', () => {
    const markup = renderToStaticMarkup(
      React.createElement(ErrorState, {
        title: 'Impossible de charger les prospects',
        description: 'Vérifiez votre connexion puis réessayez.',
        onRetry: () => {},
      })
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('<h2');
    expect(markup).toContain('Impossible de charger les prospects');
    expect(markup).toContain('Vérifiez votre connexion puis réessayez.');
    expect(markup).toContain('Réessayer');
  });

  it('rend la variante inline sans action quand onRetry est absent', () => {
    const markup = renderToStaticMarkup(
      React.createElement(ErrorState, {
        variant: 'inline',
        title: 'Synchronisation impossible',
      })
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Synchronisation impossible');
    expect(markup).not.toContain('Réessayer');
    expect(markup).not.toContain('<h2');
  });

  it('accepte un libellé de reprise personnalisé', () => {
    const markup = renderToStaticMarkup(
      React.createElement(ErrorState, {
        variant: 'inline',
        title: 'Échec',
        onRetry: () => {},
        retryLabel: 'Recharger',
      })
    );
    expect(markup).toContain('Recharger');
  });
});
