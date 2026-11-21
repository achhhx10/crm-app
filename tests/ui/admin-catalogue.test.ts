import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { Offer } from '../../src/lib/api';
import {
  CATALOGUE_CURRENCY,
  CatalogueErrorBanner,
  CatalogueOffersTable,
  OfferDeactivateDialog,
  OfferPrice,
  deactivateOfferDescription,
  formatOfferPrice,
  isUnexpectedCurrency,
  normalizeOfferCurrency,
  offerToggleAction,
  sortOffersByUpdatedAt,
} from '../../src/pages/AdminCataloguePage';

/**
 * V1-H — CATALOGUE : confirmation de désactivation, prix à deux décimales,
 * devise réelle et colonne « Modifiée le ».
 *
 * Le harnais du projet n'ouvre pas de navigateur : on rend les composants
 * présentationnels avec `renderToStaticMarkup` (même approche que les tests
 * Académie / Comptes / Design). Les effets ne s'exécutent donc pas, mais tout
 * ce qui décide de l'affichage et de l'action est testé ici.
 */

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

/** Les apostrophes sortent en `&#x27;` : on décode pour asserter le texte lu. */
const plain = (html: string) =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

function makeOffer(overrides: Partial<Offer> = {}): Offer {
  return {
    id: 1,
    name: 'Audit SEO',
    description: 'Analyse technique et plan d’action',
    unitPrice: 500,
    currency: 'EUR',
    active: true,
    createdBy: null,
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-10-20T10:00:00.000Z',
    ...overrides,
  };
}

describe('V1-H — prix toujours à deux décimales', () => {
  it('complète un montant rond (500 -> 500,00 EUR HT)', () => {
    expect(formatOfferPrice(500)).toBe('500,00 EUR HT');
    expect(formatOfferPrice(500, 'EUR')).toBe('500,00 EUR HT');
    expect(formatOfferPrice(0)).toBe('0,00 EUR HT');
  });

  it('garde les centimes et le séparateur suisse', () => {
    // ICU choisit l'apostrophe ou une espace fine insécable selon la version.
    expect(formatOfferPrice(1234.5)).toMatch(/^1[\u202f\u00a0 ']234,50 EUR HT$/);
    expect(formatOfferPrice(99.9)).toBe('99,90 EUR HT');
  });

  it('ne laisse jamais fuir NaN dans un prix', () => {
    expect(formatOfferPrice(Number.NaN)).toBe('0,00 EUR HT');
    expect(formatOfferPrice(null)).toBe('0,00 EUR HT');
  });

  it('affiche deux décimales dans le tableau', () => {
    const html = plain(
      render(
        React.createElement(CatalogueOffersTable, {
          offers: [makeOffer()],
          onEdit: () => undefined,
          onToggleActive: () => undefined,
        }),
      ),
    );
    expect(html).toContain('500,00 EUR HT');
    expect(html).not.toMatch(/500 EUR HT/);
  });

  it('affiche deux décimales dans l’aperçu de la modale', () => {
    const html = plain(
      render(React.createElement(OfferPrice, { amount: 500, currency: 'EUR' })),
    );
    expect(html).toContain('offer-price');
    expect(html).toContain('500,00 EUR HT');
  });
});

describe('V1-H — devise issue de l’offre', () => {
  it('normalise la devise de référence et détecte les devises inattendues', () => {
    expect(CATALOGUE_CURRENCY).toBe('EUR');
    expect(normalizeOfferCurrency(undefined)).toBe('EUR');
    expect(normalizeOfferCurrency('eur')).toBe('EUR');
    expect(isUnexpectedCurrency('EUR')).toBe(false);
    expect(isUnexpectedCurrency(' chf ')).toBe(true);
  });

  it('affiche la devise réelle de l’offre, pas un libellé codé en dur', () => {
    const html = plain(
      render(React.createElement(OfferPrice, { amount: 500, currency: 'CHF' })),
    );
    expect(html).toContain('500,00 CHF HT');
    expect(html).not.toContain('500,00 EUR HT');
  });

  it('signale une devise inattendue dans le tableau', () => {
    const html = plain(
      render(
        React.createElement(CatalogueOffersTable, {
          offers: [makeOffer({ currency: 'CHF' })],
          onEdit: () => undefined,
          onToggleActive: () => undefined,
        }),
      ),
    );
    expect(html).toContain('offer-currency-warning');
    expect(html).toContain('Devise inattendue : CHF');
  });

  it('n’alerte pas pour une offre en EUR', () => {
    const html = plain(
      render(
        React.createElement(CatalogueOffersTable, {
          offers: [makeOffer()],
          onEdit: () => undefined,
          onToggleActive: () => undefined,
        }),
      ),
    );
    expect(html).not.toContain('offer-currency-warning');
  });
});

describe('V1-H — confirmation avant désactivation', () => {
  it('une offre active passe par la confirmation, une offre inactive se réactive', () => {
    expect(offerToggleAction({ active: true })).toBe('confirm-deactivation');
    expect(offerToggleAction({ active: false })).toBe('reactivate');
  });

  it('la confirmation nomme l’offre et les deux conséquences', () => {
    const html = plain(
      render(
        React.createElement(OfferDeactivateDialog, {
          offer: makeOffer(),
          onConfirm: () => undefined,
          onClose: () => undefined,
        }),
      ),
    );
    expect(html).toContain('Désactiver l’offre');
    expect(html).toContain('Audit SEO');
    expect(html).toContain('sélecteur des devis');
    expect(html).toContain('reste dans l’historique');
    expect(html).toContain('Conserver active');
  });

  it('la description exportée explique la disparition et la conservation', () => {
    const description = deactivateOfferDescription('Formation CRM');
    expect(description).toContain('Formation CRM');
    expect(description).toContain('sélecteur des devis');
    expect(description).toContain('reste dans l’historique');
    expect(description).toContain('Aucune donnée n’est supprimée');
  });

  it('ne rend rien tant qu’aucune offre n’est ciblée', () => {
    const html = render(
      React.createElement(OfferDeactivateDialog, {
        offer: null,
        onConfirm: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(html).toBe('');
  });
});

describe('V1-H — état d’erreur', () => {
  it('conserve le bandeau role=alert et propose de réessayer', () => {
    const html = plain(
      render(
        React.createElement(CatalogueErrorBanner, {
          message: 'Chargement du catalogue impossible',
          onRetry: () => undefined,
        }),
      ),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Chargement du catalogue impossible');
    expect(html).toContain('Réessayer');
  });

  it('désactive la relance pendant le chargement', () => {
    const html = render(
      React.createElement(CatalogueErrorBanner, {
        message: 'Erreur',
        onRetry: () => undefined,
        retrying: true,
      }),
    );
    expect(html).toContain('disabled');
  });
});

describe('V1-H — colonne « Modifiée le »', () => {
  it('existe et est triable', () => {
    const html = plain(
      render(
        React.createElement(CatalogueOffersTable, {
          offers: [makeOffer()],
          onEdit: () => undefined,
          onToggleActive: () => undefined,
        }),
      ),
    );
    expect(html).toContain('Modifiée le');
    expect(html).toContain('Trier par date de modification');
    expect(html).toContain('aria-sort="none"');
  });

  it('affiche une date lisible et la machine-readable', () => {
    const html = plain(
      render(
        React.createElement(CatalogueOffersTable, {
          offers: [makeOffer({ updatedAt: '2026-10-20T10:00:00.000Z' })],
          onEdit: () => undefined,
          onToggleActive: () => undefined,
        }),
      ),
    );
    expect(html).toContain('dateTime="2026-10-20T10:00:00.000Z"');
    expect(html).toMatch(/\d{2}\/\d{2}\/2026/);
  });

  it('trie par dernière modification dans les deux sens', () => {
    const older = makeOffer({ id: 1, name: 'Ancienne', updatedAt: '2026-09-01T10:00:00.000Z' });
    const newer = makeOffer({ id: 2, name: 'Récente', updatedAt: '2026-10-20T10:00:00.000Z' });

    expect(sortOffersByUpdatedAt([older, newer], 'desc').map((offer) => offer.name)).toEqual([
      'Récente',
      'Ancienne',
    ]);
    expect(sortOffersByUpdatedAt([older, newer], 'asc').map((offer) => offer.name)).toEqual([
      'Ancienne',
      'Récente',
    ]);
    // L'ordre d'origine n'est pas muté.
    expect([older, newer].map((offer) => offer.name)).toEqual(['Ancienne', 'Récente']);
  });
});
