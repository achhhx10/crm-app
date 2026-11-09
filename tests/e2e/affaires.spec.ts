import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AffairesKanbanView,
  AffairesListView,
  AffairesMobileView,
  AffairesStatsCards,
  type Affaire,
} from '../../src/pages/AffairesPage';
import { AffairesRedirect } from '../../src/pages/DealsPage';
import { agentRoutes } from '../../src/routes/agent';
import {
  AFFAIRES_PATH,
  NAV_MATRIX,
  affairesLandingForRole,
  navigationForRole,
  pageTitleForPath,
} from '../../src/lib/permissions';

/**
 * P4 — VENTES : l'étape réelle, pas trois macro-statuts.
 *
 * Le harnais n'ouvre pas de navigateur : les vues pures (Liste, Kanban,
 * mobile, statistiques) sont rendues en SSR, et les décisions de
 * route/navigation sont vérifiées sur les fonctions et les déclarations
 * réelles.
 *
 * Ce que ce fichier prouve :
 *   - l'admin ET l'agent voient « Ventes », plus « Affaires » ni « Pipeline » ;
 *   - `/pipeline` et `/deals` montent une redirection, jamais l'ancien écran ;
 *   - le kanban expose les SEPT étapes réelles et non trois macro-statuts ;
 *   - chaque carte porte entreprise, montant, étape, prochaine action,
 *     propriétaire et une action principale ;
 *   - aucune carte du kanban n'imbrique un `<button>` dans un `<a>` ;
 *   - le mobile empile les cartes par étape au lieu d'un kanban horizontal.
 */

const owners = [
  { id: 7, name: 'Alice Martin' },
  { id: 9, name: 'Benoît Perrin' },
];

const deals: Affaire[] = [
  {
    id: 1,
    contactId: 10,
    amount: 1234.5,
    siteType: 'vitrine_complete',
    status: 'en_cours',
    contactStage: 'contacte',
    assignedTo: 7,
    createdAt: '2026-10-02T08:00:00.000Z',
    signedAt: null,
    contactName: 'Boulangerie Léman',
    contactCity: 'Genève',
  },
  {
    id: 2,
    contactId: 11,
    amount: 300,
    siteType: 'ecommerce',
    status: 'signe',
    contactStage: 'proposition_envoyee',
    assignedTo: 9,
    createdAt: '2026-10-05T08:00:00.000Z',
    signedAt: '2026-10-12T08:00:00.000Z',
    contactName: 'Studio Martin',
    contactCity: 'Lausanne',
  },
  {
    id: 3,
    contactId: 12,
    amount: null,
    siteType: 'sur_mesure',
    status: 'perdu',
    contactStage: 'rdv_programme',
    assignedTo: null,
    createdAt: '2026-10-09T08:00:00.000Z',
    signedAt: null,
    contactName: 'Garage Perrin',
    contactCity: 'Nyon',
  },
];

function renderList(): string {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(AffairesListView, {
        deals,
        owners,
        isAdmin: true,
        sort: 'createdAt',
        direction: 'desc',
        onSort: () => {},
        onMove: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onLines: () => {},
      }),
    ),
  );
}

function renderKanban(): string {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(AffairesKanbanView, {
        deals,
        owners,
        followUpsByContact: {
          10: {
            id: 1,
            callId: 1,
            contactId: 10,
            lastCallAt: '2026-10-06T08:00:00.000Z',
            callDate: '2026-10-06T08:00:00.000Z',
            nextStep: 'Rappeler pour le devis',
            nextStepAt: '2026-10-08T08:00:00.000Z',
            businessName: 'Boulangerie Léman',
            city: 'Genève',
            phone: null,
            stage: 'contacte',
            overdue: true,
            dueToday: false,
          },
        },
        onMove: () => {},
        onEdit: () => {},
        onDragStart: () => {},
        onDragEnd: () => {},
        onDragOver: () => {},
        onDrop: () => {},
      }),
    ),
  );
}

function renderMobile(): string {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(AffairesMobileView, {
        deals,
        owners,
        onMove: () => {},
        onEdit: () => {},
      }),
    ),
  );
}

const normalizeSpaces = (value: string) => value.replace(/\u202f|\u00a0/g, ' ');

describe('P4 — navigation et vocabulaire', () => {
  it('l’admin et l’agent voient « Ventes », plus « Affaires » ni « Pipeline »', () => {
    for (const role of ['admin', 'agent'] as const) {
      const entries = navigationForRole({ role });
      const ventes = entries.find((entry) => entry.to === AFFAIRES_PATH);
      expect(ventes, role).toBeTruthy();
      expect(ventes?.label, role).toBe('Ventes');
      expect(entries.some((entry) => entry.label === 'Affaires'), role).toBe(false);
      expect(entries.some((entry) => entry.to === '/pipeline'), role).toBe(false);
      expect(entries.some((entry) => entry.to === '/deals'), role).toBe(false);
    }
    expect(NAV_MATRIX.some((entry) => entry.label === 'Pipeline')).toBe(false);
    expect(NAV_MATRIX.some((entry) => entry.label === 'Affaires')).toBe(false);
  });

  it('« Ventes » a un titre d’écran unique, sans doublon « Pipeline »', () => {
    expect(pageTitleForPath('/affaires')).toBe('Ventes');
    expect(pageTitleForPath('/pipeline')).toBeNull();
    expect(pageTitleForPath('/deals')).toBeNull();
  });
});

describe('P4 — redirections de signets', () => {
  it('role-aware : admin, agent et manager → /affaires', () => {
    expect(affairesLandingForRole('admin')).toBe('/affaires');
    expect(affairesLandingForRole('agent')).toBe('/affaires');
    expect(affairesLandingForRole('demarcheur')).toBe('/affaires');
    // MP-2 — le manager tient un portefeuille personnel : /affaires lui rend
    // SES deals, l'API étant déjà scopée « non-admin = ses deals ».
    expect(affairesLandingForRole('manager')).toBe('/affaires');
  });

  it('/pipeline et /deals ne montent plus une page, seulement la redirection', () => {
    for (const legacy of ['/pipeline', '/deals']) {
      const route = agentRoutes.find((candidate) => candidate.path === legacy);
      expect(route, legacy).toBeTruthy();
      expect((route!.element as { type?: unknown }).type, legacy).toBe(AffairesRedirect);
    }
    expect(agentRoutes.some((route) => route.path === AFFAIRES_PATH)).toBe(true);
  });
});

describe('P4 — vue Liste', () => {
  it('expose contact, montant, type, étape, propriétaire, création, signature', () => {
    const html = normalizeSpaces(renderList());

    expect(html).toContain('Contact');
    expect(html).toContain('Montant');
    expect(html).toContain('Type de site');
    expect(html).toContain('Étape');
    expect(html).toContain('Propriétaire');
    expect(html).toContain('Création');
    expect(html).toContain('Signature');

    expect(html).toContain('Boulangerie Léman');
    expect(html).toContain('Genève');
    expect(html).toContain('1 234,50 €');
    expect(html).toContain('Vitrine Complète');
    expect(html).toContain('Alice Martin');
    expect(html).toContain('Benoît Perrin');
    // Un montant absent est un tiret, pas « 0 € ».
    expect(html).toContain('Garage Perrin');
    expect(html).toContain('—');
  });

  it('affiche l’étape réelle et le statut de la vente, sans les confondre', () => {
    const html = normalizeSpaces(renderList());

    // Étapes ouvertes du prospect + étapes terminales de la vente.
    expect(html).toContain('Contacté');
    expect(html).toContain('Vente signée');
    expect(html).toContain('Vente perdue');
    expect(html).toContain('En cours');
    expect(html).toContain('Étape de « Boulangerie Léman »');
    // Les sept étapes sont proposées dans le sélecteur.
    expect(html).toContain('Identifié');
    expect(html).toContain('RDV programmé');
    expect(html).toContain('Proposition envoyée');
  });

  it('les en-têtes de tri annoncent leur état aux lecteurs d’écran', () => {
    const html = renderList();
    expect(html).toContain('aria-sort="descending"');
    expect(html).toContain('aria-sort="none"');
  });

  it('expose les actions (lignes, édition, suppression admin)', () => {
    const html = renderList();
    expect(html).toContain('Lignes du devis de « Boulangerie Léman »');
    expect(html).toContain('Modifier « Boulangerie Léman »');
    expect(html).toContain('Supprimer « Boulangerie Léman »');
  });
});

describe('P4 — kanban des étapes réelles', () => {
  it('expose les SEPT étapes, pas trois macro-statuts', () => {
    const html = normalizeSpaces(renderKanban());
    for (const label of [
      'Identifié',
      'Contacté',
      'Intéressé',
      'RDV programmé',
      'Proposition envoyée',
      'Vente signée',
      'Vente perdue',
    ]) {
      expect(html).toContain(`Étape ${label}`);
    }
    expect(html).not.toContain('Colonne En cours');
    // 3 cartes, une par vente.
    expect((html.match(/data-deal-id=/g) ?? [])).toHaveLength(3);
  });

  it('affiche entreprise, montant, étape, prochaine action et propriétaire', () => {
    const html = normalizeSpaces(renderKanban());
    expect(html).toContain('Boulangerie Léman');
    expect(html).toContain('1 234,50 €');
    expect(html).toContain('Alice Martin');
    expect(html).toContain('Studio Martin');
    expect(html).toContain('Benoît Perrin');
    expect(html).toContain('Non attribuée');
    expect(html).toContain('Prochaine action : Lancer la production');
    // Une relance réellement programmée remplace la suggestion d'étape.
    expect(html).toContain('Relance : Rappeler pour le devis');
    expect(html).toContain('en retard depuis le');
  });

  it('propose une action principale par carte et les transitions explicites', () => {
    const html = renderKanban();
    expect(html).toContain('draggable="true"');
    expect(html).toContain('Faire avancer « Boulangerie Léman » vers Intéressé');
    expect(html).toContain('Marquer signée « Boulangerie Léman »');
    expect(html).toContain('Marquer perdue « Boulangerie Léman »');
    expect(html).toContain('Rouvrir « Studio Martin » vers Proposition envoyée');
    expect(html).toContain('Rouvrir « Garage Perrin » vers RDV programmé');
  });

  it('aucun bouton n’est imbriqué dans un lien', () => {
    const html = renderKanban();
    // `<a …> … <button` sans `</a>` entre les deux = lien cliquable contenant
    // un bouton. C'était le défaut d'accessibilité de l'ancien kanban.
    const nested = /<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<button/.test(html);
    expect(nested).toBe(false);
  });
});

describe('P4 — mobile', () => {
  it('empile les cartes par étape sans kanban horizontal', () => {
    const html = normalizeSpaces(renderMobile());
    // Une section par étape non vide, et les cartes vivent dedans.
    expect(html).toContain('Étape Contacté');
    expect(html).toContain('Étape Vente signée');
    expect(html).toContain('Étape Vente perdue');
    expect((html.match(/data-deal-id=/g) ?? [])).toHaveLength(3);
    // Le conteneur est réservé au mobile ; le kanban desktop est ailleurs.
    expect(html).toContain('md:hidden');
    expect(html).not.toContain('overflow-x-auto');
    // L'action principale reste disponible sur chaque carte mobile.
    expect(html).toContain('Faire avancer « Boulangerie Léman » vers Intéressé');
  });
});

describe('P4 — statistiques conservées', () => {
  it('conserve les cinq indicateurs de l’ancien écran Deals', () => {
    const html = normalizeSpaces(
      renderToStaticMarkup(
        React.createElement(AffairesStatsCards, {
          stats: {
            total: 12,
            signed: 4,
            totalRevenue: 25000,
            periodRevenue: 1200.5,
            openPipeline: 8000,
            closingRate: 33,
          },
        }),
      ),
    );
    expect(html).toContain('Total ventes');
    expect(html).toContain('Ventes signées');
    expect(html).toContain('Chiffre d’affaires total');
    expect(html).toContain('CA signé sur la période');
    expect(html).toContain('Taux de signature');
    expect(html).toContain('25 000,00 €');
    expect(html).toContain('1 200,50 €');
    expect(html).toContain('33%');
  });
});
