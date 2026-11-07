import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContactCard } from '../../src/components/contacts/ContactCard';
import {
  ContactsFiltersDrawer,
  FiltersField,
  FiltersSection,
} from '../../src/components/contacts/ContactsFiltersDrawer';
import type { Contact } from '../../src/types';

/**
 * P3 — Prospects : hiérarchie action-first, tiroir de filtres, cartes mobiles.
 *
 * Ces tests de rendu figent la STRUCTURE qui répond à l'audit :
 *   • trois filtres visibles (recherche, vue, étape) et le reste en tiroir ;
 *   • la table de 1 190 px ne s'affiche plus sous `md` (cartes à la place) ;
 *   • une carte mobile garde toutes les actions de la ligne ;
 *   • le vocabulaire affiché parle de prospects et d'étapes, jamais de
 *     contact/fiche/stage/DNC.
 */

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 7,
    businessName: 'Boulangerie du Lac',
    contactName: 'Mme Dupont',
    phone: '+41 21 555 10 10',
    email: null,
    activity: 'Boulangerie',
    city: 'Lausanne',
    country: 'CH',
    googleRating: 4.6,
    googleReviews: 12,
    hasSite: 'pas_de_site',
    siteUrl: null,
    siteStatus: 'pas_de_site',
    source: 'import',
    placeId: null,
    latitude: null,
    longitude: null,
    detailUrl: null,
    stage: 'identifie',
    assignedTo: 2,
    objection: null,
    dnc: 0,
    dncReason: null,
    archivedAt: null,
    anonymizedAt: null,
    lastCallAt: '2026-11-05T10:00:00.000Z',
    lastCallResult: 'a_rappeler',
    callCount: 2,
    nextStepAt: '2026-11-08T09:00:00.000Z',
    nextStep: 'Rappeler le matin',
    notes: null,
    language: 'fr',
    languageSource: null,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  };
}

const render = (node: ReactNode) => renderToString(node as ReactElement);

describe('P3 — carte prospect mobile', () => {
  it('affiche nom, ville, étape, téléphone et dernier appel sans table', () => {
    const html = render(
      createElement(ContactCard, {
        contact: contact(),
        selected: false,
        onToggleSelect: () => undefined,
        onOpen: () => undefined,
        actions: createElement('button', { type: 'button' }, 'Actions'),
      }),
    );

    expect(html).toContain('data-testid="contact-card-7"');
    expect(html).toContain('Boulangerie du Lac');
    expect(html).toContain('Lausanne');
    expect(html).toContain('Identifié');
    expect(html).toContain('href="tel:+41215551010"');
    expect(html).toContain('Dernier appel');
    expect(html).toContain('Rappeler le matin');
    expect(html).not.toContain('<table');
  });

  it('garde l’action Appeler comme geste principal et signale l’absence de numéro', () => {
    const withPhone = render(
      createElement(ContactCard, {
        contact: contact(),
        selected: false,
        onToggleSelect: () => undefined,
        onOpen: () => undefined,
      }),
    );
    expect(withPhone.indexOf('Appeler')).toBeGreaterThan(-1);
    expect(withPhone).toContain('aria-label="Appeler Boulangerie du Lac au +41 21 555 10 10"');

    const withoutPhone = render(
      createElement(ContactCard, {
        contact: contact({ phone: null }),
        selected: false,
        onToggleSelect: () => undefined,
        onOpen: () => undefined,
      }),
    );
    expect(withoutPhone).toContain('Aucun numéro');
    expect(withoutPhone).not.toContain('href="tel:');
  });

  it('affiche « Ne pas appeler » en toutes lettres, pas seulement en couleur', () => {
    const html = render(
      createElement(ContactCard, {
        contact: contact({ dnc: 1, dncReason: 'refus_appel' }),
        selected: false,
        onToggleSelect: () => undefined,
        onOpen: () => undefined,
      }),
    );
    expect(html).toContain('Ne pas appeler');
    expect(html).toContain('Refus d’être rappelé');
  });
});

describe('P3 — tiroir des filtres', () => {
  it('annonce le nombre de filtres actifs et le nombre de résultats', () => {
    const html = render(
      createElement(ContactsFiltersDrawer, {
        open: true,
        onClose: () => undefined,
        activeCount: 2,
        onReset: () => undefined,
        resultCount: 12,
        children: createElement(
          FiltersSection,
          { title: 'Appels' },
          createElement(
            FiltersField,
            { label: 'Historique d’appel', htmlFor: 'f-called' },
            createElement('select', { id: 'f-called' }, createElement('option', null, 'Tous')),
          ),
        ),
      }),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('Filtres');
    expect(html).toContain('2 filtres actifs');
    expect(html).toContain('Réinitialiser');
    expect(html).toContain('Voir 12 prospects');
    expect(html).toContain('Historique d’appel');
  });

  it('ne rend rien quand il est fermé', () => {
    const html = render(
      createElement(ContactsFiltersDrawer, {
        open: false,
        onClose: () => undefined,
        activeCount: 0,
        onReset: () => undefined,
        children: null,
      }),
    );
    expect(html).toBe('');
  });
});

describe('P3 — structure de l’écran Prospects', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/pages/ContactsPage.tsx'),
    'utf8',
  );

  it('garde la vue « À appeler » par défaut et les liens dueToday existants', () => {
    expect(source).toContain("urlStr('dueToday', 'today')");
    expect(source).toContain("params.dueToday = 'true'");
    expect(source).toContain("label: 'À appeler'");
    // « À appeler » promet un téléphone ; « Tous » ne filtre pas la joignabilité.
    expect(source).toContain("dueTodayFilter === 'today' ? 'true' : 'all'");
  });

  it('ne laisse que trois filtres visibles et pousse les autres dans le tiroir', () => {
    expect(source).toContain('<ContactsFiltersDrawer');
    expect(source).toContain('aria-label="Rechercher un prospect"');
    expect(source).toContain('aria-label="Filtrer par étape"');
    expect(source).not.toContain('Filtres avancés');
    // Les filtres secondaires ne sont plus des selects de la barre visible.
    expect(source.indexOf('id="f-language"')).toBeGreaterThan(
      source.indexOf('<ContactsFiltersDrawer'),
    );
    expect(source.indexOf('id="f-city"')).toBeGreaterThan(
      source.indexOf('<ContactsFiltersDrawer'),
    );
    expect(source.indexOf('id="f-dnc"')).toBeGreaterThan(
      source.indexOf('<ContactsFiltersDrawer'),
    );
  });

  it('rend des cartes sous md et la table à partir de md', () => {
    expect(source).toContain('<ContactCard');
    expect(source).toContain('className="space-y-2 md:hidden"');
    expect(source).toContain('className="hidden md:block"');
  });

  it('garde une seule entrée d’attribution secondaire', () => {
    expect(source).toContain('<SecondaryActionsMenu');
    expect(source).toContain("label: 'Affecter par ville…'");
    expect(source).toContain("navigate('/admin/attribution')");
  });

  it('affiche un squelette de chargement et une erreur avec Réessayer', () => {
    expect(source).toContain('<ProspectsListSkeleton />');
    expect(source).toContain('<ErrorState');
    expect(source).toContain('onRetry={() => { void loadContacts(); }}');
  });

  it('n’affiche plus le jargon stage/DNC dans les libellés', () => {
    expect(source).not.toContain('Tous les stages');
    expect(source).not.toContain('Changer le stage');
    expect(source).not.toContain('Appelabilité (DNC)');
    expect(source).toContain('Toutes les étapes');
    expect(source).toContain('Changer l’étape…');
  });
});
