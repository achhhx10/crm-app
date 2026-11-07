import { createElement, type ReactElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import type { CoachingCall, ManagerContactView, Offer } from '../../src/lib/api';
import type { ManagerAgentRow } from '../../src/pages/ManagerPage';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../src/components/ui/table';
import { CatalogueOffersTable } from '../../src/pages/AdminCataloguePage';
import { ManagerAgentTable, ManagerContactTable } from '../../src/pages/ManagerPage';
import { AffairesListView, type Affaire } from '../../src/pages/AffairesPage';
import { RecentCallsTab } from '../../src/pages/CoachingPage';

/**
 * VAGUE 4 — tables accessibles.
 *
 * On vérifie la primitive (caption, scope, aria-sort, densité, wrapper
 * scrollable) puis un échantillon des tables migrées, et l'absence de table
 * brute dans les fichiers du périmètre.
 */

const render = (element: ReactElement) => renderToStaticMarkup(element);

const count = (html: string, pattern: RegExp) => (html.match(pattern) ?? []).length;

const offer: Offer = {
  id: 1,
  name: 'Audit SEO',
  description: 'Analyse technique',
  unitPrice: 500,
  currency: 'EUR',
  active: true,
  createdBy: null,
  createdAt: '2026-10-01T09:00:00.000Z',
  updatedAt: '2026-10-20T10:00:00.000Z',
};

function agent(overrides: Partial<ManagerAgentRow> = {}): ManagerAgentRow {
  return {
    id: 42,
    name: 'Alice Manager',
    email: 'alice@test.ch',
    departmentId: 1,
    departmentName: 'Ventes CH',
    country: 'CH',
    teamId: null,
    certified: false,
    fullyCertified: false,
    canCall: false,
    capabilities: [],
    missing: [],
    ...overrides,
  };
}

const contact: ManagerContactView = {
  id: 77,
  businessName: 'Boulangerie du Lac',
  phone: '+41 21 000 00 00',
  city: 'Lausanne',
  country: 'CH',
  stage: 'contacte',
  assignedTo: 42,
  agentName: 'Alice Manager',
};

const deal: Affaire = {
  id: 9,
  contactId: 77,
  amount: 1500,
  siteType: 'vitrine',
  status: 'en_cours',
  assignedTo: null,
  createdAt: '2026-10-01T09:00:00.000Z',
  signedAt: null,
  contactName: 'Boulangerie du Lac',
  contactCity: 'Lausanne',
};

const call: CoachingCall = {
  id: 3,
  contactId: 77,
  contactName: 'Boulangerie du Lac',
  agentId: 42,
  agentName: 'Alice Manager',
  result: 'interesse',
  duration: 125,
  notes: null,
  date: '2026-10-20T10:00:00.000Z',
  campaignName: 'Suisse romande',
  review: null,
};

describe('Primitive Table accessible', () => {
  it('rend un wrapper scrollable, un caption sr-only et un scope=col par défaut', () => {
    const html = render(
      createElement(
        Table,
        { caption: 'Liste de démonstration', density: 'compact', className: 'min-w-[640px]' },
        createElement(
          TableHeader,
          null,
          createElement(
            TableRow,
            null,
            createElement(TableHead, { sortDirection: 'ascending' }, 'Nom'),
            createElement(TableHead, null, 'Email'),
          ),
        ),
        createElement(
          TableBody,
          null,
          createElement(
            TableRow,
            null,
            createElement(TableCell, null, 'Alice'),
            createElement(TableCell, null, 'alice@test.ch'),
          ),
        ),
      ),
    );

    expect(html).toContain('data-slot="table-container"');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('min-w-[640px]');
    expect(html).toContain('<caption class="sr-only">Liste de démonstration</caption>');
    expect(count(html, /<th[ >]/g)).toBe(2);
    expect(count(html, /scope="col"/g)).toBe(2);
    expect(html).toContain('aria-sort="ascending"');
    expect(html).toContain('data-density="compact"');
    // Densité compact : pas de padding p-4 générique.
    expect(html).toContain('h-9');
    expect(html).toContain('px-3 py-2');
  });

  it('laisse la densité normale par défaut et accepte aria-sort natif', () => {
    const html = render(
      createElement(
        Table,
        { caption: 'Défaut' },
        createElement(
          TableHeader,
          null,
          createElement(TableRow, null, createElement(TableHead, { 'aria-sort': 'descending' }, 'Colonne')),
        ),
        createElement(
          TableBody,
          null,
          createElement(TableRow, null, createElement(TableCell, null, 'Valeur')),
        ),
      ),
    );

    expect(html).toContain('data-density="normal"');
    expect(html).toContain('aria-sort="descending"');
    expect(html).toContain('p-4');
  });
});

describe('Tables migrées', () => {
  it('catalogue : caption, 5 en-têtes scope=col et tri aria-sort', () => {
    const html = render(
      createElement(CatalogueOffersTable, {
        offers: [offer],
        onEdit: () => undefined,
        onToggleActive: () => undefined,
      }),
    );

    expect(html).toContain('Offres du catalogue, avec prix unitaire HT');
    expect(count(html, /<th[ >]/g)).toBe(5);
    expect(count(html, /scope="col"/g)).toBe(5);
    expect(html).toContain('aria-sort="none"');
    expect(html).toContain('Modifiée le');
  });

  it('agents manager : caption et en-têtes accessibles', () => {
    const html = render(
      createElement(
        MemoryRouter,
        null,
        createElement(ManagerAgentTable, {
          agents: [agent()],
          onCertify: () => undefined,
          onRevoke: () => undefined,
        }),
      ),
    );

    expect(html).toContain('Agents du périmètre, avec pays, droits de certification');
    expect(count(html, /<th[ >]/g)).toBe(4);
    expect(count(html, /scope="col"/g)).toBe(4);
  });

  it('prospects manager : caption et en-têtes accessibles', () => {
    const html = render(
      createElement(
        MemoryRouter,
        null,
        createElement(ManagerContactTable, {
          contacts: [contact],
          agents: [agent()],
          onReassign: () => undefined,
        }),
      ),
    );

    expect(html).toContain('Prospects du périmètre, avec ville, étape');
    expect(count(html, /<th[ >]/g)).toBe(5);
    expect(count(html, /scope="col"/g)).toBe(5);
    expect(html).toContain('Boulangerie du Lac');
  });

  it('ventes : caption, scope et aria-sort sur la colonne triée', () => {
    const html = render(
      createElement(
        MemoryRouter,
        null,
        createElement(AffairesListView, {
          deals: [deal],
          owners: [],
          isAdmin: false,
          sort: 'amount',
          direction: 'asc',
          onSort: () => undefined,
          onMove: () => undefined,
          onEdit: () => undefined,
          onDelete: () => undefined,
          onLines: () => undefined,
        }),
      ),
    );

    expect(html).toContain('Ventes, avec montant, type de site');
    expect(html).toContain('Étape');
    expect(count(html, /<th[ >]/g)).toBe(8);
    expect(count(html, /scope="col"/g)).toBe(8);
    expect(html).toContain('aria-sort="ascending"');
  });

  it('appels de coaching : caption et colonnes accessibles', () => {
    const html = render(
      createElement(RecentCallsTab, {
        calls: [call],
        loading: false,
        onEdit: () => undefined,
      }),
    );

    expect(html).toContain('Appels récents à revoir');
    expect(count(html, /<th[ >]/g)).toBe(7);
    expect(count(html, /scope="col"/g)).toBe(7);
  });
});

describe('Périmètre sans table brute', () => {
  const files = [
    'src/components/ui/table.tsx',
    'src/pages/ContactsPage.tsx',
    'src/pages/UsersPage.tsx',
    'src/pages/AdminCataloguePage.tsx',
    'src/pages/admin/CampaignsPage.tsx',
    'src/pages/AdminTrainingPage.tsx',
    'src/pages/CoachingPage.tsx',
    'src/pages/admin/ScriptsPage.tsx',
    'src/pages/AdminAgentViewPage.tsx',
    'src/components/supervision/TeamLiveTable.tsx',
    'src/pages/ManagerPage.tsx',
    'src/components/deals/DealLinesDialog.tsx',
    'src/pages/AffairesPage.tsx',
  ];

  it('aucun fichier migré ne conserve de <table> brute', () => {
    for (const file of files) {
      if (file.endsWith('ui/table.tsx')) continue; // la primitive elle-même
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      expect(source, `${file} contient encore une table brute`).not.toContain('<table');
    }
  });
});
