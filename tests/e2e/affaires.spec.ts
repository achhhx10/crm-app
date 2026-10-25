import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AffairesKanbanView,
  AffairesListView,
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
 * VAGUE 2 — AFFAIRES : UN SEUL OBJET DE VÉRITÉ COMMERCIAL.
 *
 * Le harnais n'ouvre pas de navigateur : les vues pures (Liste, Kanban,
 * statistiques) sont rendues en SSR, et les décisions de route/navigation sont
 * vérifiées sur les fonctions et les déclarations réelles.
 *
 * Ce que ce fichier prouve :
 *   - l'admin ET l'agent voient « Affaires », plus « Pipeline » ;
 *   - `/pipeline` et `/deals` montent une redirection, jamais l'ancien écran ;
 *   - la liste expose les 8 colonnes demandées et des montants à 2 décimales ;
 *   - le kanban a 3 colonnes, des cartes déplaçables, et aucun `<button>`
 *     imbriqué dans un `<a>` (piège d'accessibilité de l'ancien kanban).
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
        onStatusChange: () => {},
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
        onMove: () => {},
        onDragStart: () => {},
        onDragEnd: () => {},
        onDragOver: () => {},
        onDrop: () => {},
      }),
    ),
  );
}

const normalizeSpaces = (value: string) => value.replace(/\u202f|\u00a0/g, ' ');

describe('VAGUE 2 — navigation', () => {
  it('l’admin et l’agent voient « Affaires », plus « Pipeline »', () => {
    for (const role of ['admin', 'agent'] as const) {
      const entries = navigationForRole({ role });
      const affaires = entries.find((entry) => entry.to === AFFAIRES_PATH);
      expect(affaires, role).toBeTruthy();
      expect(affaires?.label, role).toBe('Affaires');
      expect(entries.some((entry) => entry.to === '/pipeline'), role).toBe(false);
      expect(entries.some((entry) => entry.to === '/deals'), role).toBe(false);
    }
    expect(NAV_MATRIX.some((entry) => entry.label === 'Pipeline')).toBe(false);
  });

  it('« Affaires » a un titre d’écran unique, sans doublon « Pipeline »', () => {
    expect(pageTitleForPath('/affaires')).toBe('Affaires');
    expect(pageTitleForPath('/pipeline')).toBeNull();
    expect(pageTitleForPath('/deals')).toBeNull();
  });
});

describe('VAGUE 2 — redirections de signets', () => {
  it('role-aware : admin et agent → /affaires, manager → son espace', () => {
    expect(affairesLandingForRole('admin')).toBe('/affaires');
    expect(affairesLandingForRole('agent')).toBe('/affaires');
    expect(affairesLandingForRole('demarcheur')).toBe('/affaires');
    expect(affairesLandingForRole('manager')).toBe('/manager');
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

describe('VAGUE 2 — vue Liste', () => {
  it('expose contact, montant, type, statut, propriétaire, création, signature', () => {
    const html = normalizeSpaces(renderList());

    expect(html).toContain('Contact');
    expect(html).toContain('Montant');
    expect(html).toContain('Type de site');
    expect(html).toContain('Statut');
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

describe('VAGUE 2 — vue Kanban', () => {
  it('a TROIS colonnes : En cours, Signé, Perdu', () => {
    const html = renderKanban();
    expect(html).toContain('En cours');
    expect(html).toContain('Signé');
    expect(html).toContain('Perdu');
    expect(html).toContain('Colonne En cours');
    expect(html).toContain('Colonne Signé');
    expect(html).toContain('Colonne Perdu');
    // 3 cartes, une par affaire.
    expect((html.match(/data-deal-id=/g) ?? [])).toHaveLength(3);
  });

  it('affiche contact + montant + propriétaire sur chaque carte', () => {
    const html = normalizeSpaces(renderKanban());
    expect(html).toContain('Boulangerie Léman');
    expect(html).toContain('1 234,50 €');
    expect(html).toContain('Alice Martin');
    expect(html).toContain('Studio Martin');
    expect(html).toContain('Benoît Perrin');
    expect(html).toContain('Non attribuée');
  });

  it('est déplaçable et propose un changement de statut explicite', () => {
    const html = renderKanban();
    expect(html).toContain('draggable="true"');
    expect(html).toContain('Signer « Boulangerie Léman »');
    expect(html).toContain('Perdre « Boulangerie Léman »');
    expect(html).toContain('Rouvrir « Studio Martin »');
  });

  it('aucun bouton n’est imbriqué dans un lien', () => {
    const html = renderKanban();
    // `<a …> … <button` sans `</a>` entre les deux = lien cliquable contenant
    // un bouton. C'était le défaut d'accessibilité de l'ancien kanban.
    const nested = /<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<button/.test(html);
    expect(nested).toBe(false);
  });
});

describe('VAGUE 2 — statistiques', () => {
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
    expect(html).toContain('Total affaires');
    expect(html).toContain('Affaires signées');
    expect(html).toContain('Chiffre d’affaires total');
    expect(html).toContain('CA signé sur la période');
    expect(html).toContain('Taux de closing');
    expect(html).toContain('25 000,00 €');
    expect(html).toContain('1 200,50 €');
    expect(html).toContain('33%');
  });
});
