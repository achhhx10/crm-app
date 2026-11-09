import { createElement, type ReactElement } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  CONTACTS_TABS,
  ManagerTeamProspectsView,
} from '../../src/pages/ContactsPage';
import { attributionTargets, type ManagerContactView } from '../../src/lib/api';
import {
  AFFAIRES_PATH,
  navigationForRole,
  navigationSectionsForRole,
} from '../../src/lib/permissions';
import { PAGE_TABS, readTab } from '../../src/lib/tabParams';
import { routes as agentWorkspaceRoutes } from '../../src/routes/features/agent-workspace';
import { routes as trainingRoutes } from '../../src/routes/features/training';

/**
 * MP-2 — UI de prospection du manager.
 *
 * Le harnais n'a pas de navigateur : on teste les décisions pures (matrice,
 * onglets, cibles) et le rendu SSR de la vue ÉQUIPE, qui doit rester
 * strictement en lecture seule. Les écrans agent/admin sont couverts par leurs
 * suites existantes.
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(projectRoot, relative), 'utf8');

function render(element: ReactElement): string {
  return renderToStaticMarkup(createElement(MemoryRouter, null, element));
}

const teamContacts: ManagerContactView[] = [
  {
    id: 77,
    businessName: 'Boulangerie du Lac',
    phone: '+41 21 000 00 00',
    city: 'Lausanne',
    country: 'CH',
    stage: 'contacte',
    assignedTo: 42,
    agentName: 'Alice Agent',
  },
  {
    id: 78,
    businessName: 'Garage du Nord',
    phone: null,
    city: 'Yverdon',
    country: 'CH',
    stage: 'rdv',
    assignedTo: 43,
    agentName: 'Bob Agent',
  },
];

describe('MP-2 — navigation manager', () => {
  it('ajoute un groupe Prospection sans perdre Mon périmètre ni Messagerie', () => {
    expect(navigationSectionsForRole({ role: 'manager' })).toEqual([
      {
        section: 'Prospection',
        entries: expect.arrayContaining([
          expect.objectContaining({ label: 'Aujourd’hui', to: '/today' }),
          expect.objectContaining({ label: 'Appeler', to: '/phoning' }),
          expect.objectContaining({ label: 'Prospects', to: '/contacts' }),
          expect.objectContaining({ label: 'Ventes', to: AFFAIRES_PATH }),
        ]),
      },
      {
        section: 'Mon périmètre',
        entries: [expect.objectContaining({ label: 'Mon équipe', to: '/manager' })],
      },
      {
        section: 'Équipe',
        entries: [expect.objectContaining({ label: 'Messagerie', to: '/chat' })],
      },
    ]);
    expect(
      navigationSectionsForRole({ role: 'manager' })[0].entries.map((entry) => entry.label),
    ).toEqual(['Aujourd’hui', 'Appeler', 'Prospects', 'Ventes']);
  });

  it('ouvre /phoning au manager, mais pas /training', () => {
    const phoning = agentWorkspaceRoutes.find((route) => route.path === '/phoning');
    expect(phoning?.agentOnly).toBe(true);
    expect(phoning?.agentAllowManager).toBe(true);
    expect(phoning?.agentAllowAdmin).toBe(true);

    const training = trainingRoutes.find((route) => route.path === '/training');
    expect(training?.agentOnly).toBe(true);
    expect(training?.agentAllowManager).toBeFalsy();
    expect(training?.agentAllowAdmin).toBeFalsy();
  });

  it('les cibles d’attribution incluent les managers actifs, jamais les admins', () => {
    const roster = [
      { id: 1, name: 'Agent actif', role: 'agent' as const, disabledAt: null },
      { id: 2, name: 'Manager actif', role: 'manager' as const, disabledAt: null },
      { id: 3, name: 'Admin', role: 'admin' as const, disabledAt: null },
      { id: 4, name: 'Manager parti', role: 'manager' as const, disabledAt: '2026-01-01' },
    ];
    expect(attributionTargets(roster).map((target) => target.id)).toEqual([1, 2]);
  });
});

describe('MP-2 — onglets Prospects du manager', () => {
  it('déclare « Mes prospects » (défaut) puis « Équipe » en deep link', () => {
    expect(CONTACTS_TABS).toEqual(['prospects', 'equipe']);
    expect(PAGE_TABS.contacts).toBe(CONTACTS_TABS);
    expect(readTab('contacts', new URLSearchParams())).toBe('prospects');
    expect(readTab('contacts', new URLSearchParams('tab=equipe'))).toBe('equipe');
    expect(readTab('contacts', new URLSearchParams('tab=inconnu'))).toBe('prospects');

    const source = read('src/pages/ContactsPage.tsx');
    expect(source).toContain("readTab('contacts'");
    expect(source).toContain("withTab('contacts'");
  });

  it('la vue Équipe est une lecture seule : aucune action d’écriture', () => {
    const html = render(createElement(ManagerTeamProspectsView, { contacts: teamContacts }));

    expect(html).toContain('data-testid="manager-team-prospects"');
    expect(html).toContain('data-readonly="true"');
    expect(html).toContain('Vue équipe — lecture seule');
    expect(html).toContain('Boulangerie du Lac');
    expect(html).toContain('Alice Agent');
    expect(html).toContain('Garage du Nord');

    // Aucun contrôle de mutation : ni sélecteur de réaffectation, ni bouton
    // d’attribution, ni lien vers l’écran d’attribution admin.
    expect(html).not.toContain('<select');
    expect(html).not.toContain('Réassigner');
    expect(html).not.toContain('Attribuer');
    expect(html).not.toContain('/admin/attribution');
  });

  it('la recherche filtre le scope équipe sans requête supplémentaire', () => {
    const html = render(
      createElement(ManagerTeamProspectsView, {
        contacts: teamContacts,
        search: 'yverdon',
      }),
    );
    expect(html).toContain('Garage du Nord');
    expect(html).not.toContain('Boulangerie du Lac');
    expect(html).toContain('1 prospect');
  });

  it('l’écran agent/admin ne reçoit pas les onglets manager', () => {
    const source = read('src/pages/ContactsPage.tsx');
    expect(source).toContain('isManagerRole &&');
    expect(source).toContain('isManagerRole && tab === \'equipe\'');
  });
});
