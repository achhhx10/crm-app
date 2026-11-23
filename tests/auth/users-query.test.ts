import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildUsersQuery } from '../../src/lib/api';
import { PAGE_TABS, readTab } from '../../src/lib/tabParams';
import {
  EMPTY_USERS_FILTERS,
  USERS_TABS,
  UsersFilters,
  UsersPagination,
  UsersTabs,
  buildUserRowMenuItems,
  hasUsersFilters,
  usersEmptyMessage,
  usersViewState,
} from '../../src/pages/UsersPage';

/**
 * VAGUE 3 — comptes : recherche, filtres, pagination, onglets.
 *
 * Le harnais n'a pas de navigateur : on fige la règle PURE de construction
 * d'URL (`buildUsersQuery`), le contrat d'onglet (`readTab`) et les composants
 * présentationnels rendus en SSR. Le comportement serveur est couvert par
 * `tests/e2e/auth-users-query.spec.ts`.
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const render = (element: React.ReactElement) => renderToStaticMarkup(element);
const plain = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

describe('VAGUE 3 — contrat de requête de la roster', () => {
  it('émet toujours page et limit (sans quoi le serveur répondrait le tableau historique)', () => {
    expect(buildUsersQuery()).toBe('page=1&limit=25');
    expect(buildUsersQuery({})).toBe('page=1&limit=25');
  });

  it('transmet recherche, filtres, page, taille et tri', () => {
    const query = buildUsersQuery({
      q: '  alice  ',
      role: 'manager',
      status: 'disabled',
      departmentId: 4,
      country: 'FR',
      page: 2,
      limit: 50,
      sort: 'lastAccess',
      dir: 'desc',
    });
    expect(query).toBe(
      'page=2&limit=50&q=alice&role=manager&status=disabled&departmentId=4&country=FR&sort=lastAccess&dir=desc',
    );
  });

  it('omet les filtres vides et n’envoie pas de faux critère', () => {
    const query = buildUsersQuery({
      q: '   ',
      role: '',
      status: undefined,
      departmentId: '',
      country: '  ',
      page: 0,
      limit: 0,
    });
    expect(query).toBe('page=1&limit=25');
    expect(query).not.toContain('q=');
    expect(query).not.toContain('role=');
    expect(query).not.toContain('status=');
    expect(query).not.toContain('departmentId=');
    expect(query).not.toContain('country=');
  });

  it('borne les valeurs numériques absurdes', () => {
    expect(buildUsersQuery({ page: -3, limit: Number.NaN })).toBe('page=1&limit=25');
  });
});

describe('VAGUE 3 — onglets comptes / équipes / tests de recrutement', () => {
  it('le catalogue déclare les onglets, Comptes par défaut', () => {
    expect(PAGE_TABS.users).toEqual(['comptes', 'equipes', 'candidats']);
    expect(USERS_TABS).toBe(PAGE_TABS.users);
    expect(readTab('users', new URLSearchParams())).toBe('comptes');
    expect(readTab('users', new URLSearchParams('tab=equipes'))).toBe('equipes');
    expect(readTab('users', new URLSearchParams('tab=candidats'))).toBe('candidats');
  });

  it('une valeur inconnue retombe sur Comptes sans écran vide', () => {
    expect(readTab('users', new URLSearchParams('tab=autre-ecran'))).toBe('comptes');
    expect(readTab('users', new URLSearchParams('tab='))).toBe('comptes');
  });

  it('rend les trois onglets et marque l’onglet courant', () => {
    const html = plain(render(React.createElement(UsersTabs, { tab: 'comptes', onChange: () => {} })));
    expect(html).toContain('role="tablist"');
    expect(html).toContain('Comptes');
    expect(html).toContain('Équipes');
    expect(html).toContain('Tests de recrutement');
    expect(html).not.toContain('Tests candidats');
    expect(html).toMatch(/aria-selected="true"[^>]*>.*Comptes/s);
  });

  it('la page lit l’onglet dans l’URL et rend chaque domaine sous condition', () => {
    const source = readFileSync(join(projectRoot, 'src/pages/UsersPage.tsx'), 'utf8');
    expect(source).toContain("readTab('users'");
    expect(source).toContain("withTab('users'");
    expect(source).toContain('api.auth.users({');
    expect(source).toMatch(/api\.auth\.users\(\{[\s\S]{0,500}sort,/);
    // Le message de vide est gardé derrière l'état de chargement/recherche.
    expect(source).toContain('refreshing || loading || searchPending');
    expect(source).toContain("tab === 'equipes' ?");
    expect(source).toContain('>Départements</h2>');
    expect(source).toContain("tab === 'candidats' ?");
    expect(source).toContain('<CandidateTestsPanel');
    expect(source).toContain('<RecruitmentPanel');
    // Un seul rendu du panneau : il n'est plus empilé sous la table.
    expect(source.match(/<CandidateTestsPanel/g)?.length).toBe(1);
    // Ancien deep link conservé : il ouvre l'onglet des tests de recrutement.
    expect(source).toContain("searchParams.get('tab') === 'recrutement' ? 'candidats'");
  });
});

describe('VAGUE 3 — recherche : états et filtres', () => {
  it('le chargement prime sur le vide : jamais « aucun compte » pendant une requête', () => {
    expect(usersViewState(true, 0, null)).toBe('loading');
    expect(usersViewState(false, 0, null)).toBe('empty');
    expect(usersViewState(false, 0, 'panne')).toBe('error');
    // Une liste déjà lue reste affichée malgré un rafraîchissement en échec.
    expect(usersViewState(false, 3, 'panne')).toBe('table');
  });

  it('distingue le vide initial du vide après filtres', () => {
    expect(usersEmptyMessage(false)).toBe('Aucun utilisateur');
    expect(usersEmptyMessage(true)).toContain('Aucun compte ne correspond');
  });

  it('détecte les filtres actifs, y compris une recherche espacée', () => {
    expect(hasUsersFilters(EMPTY_USERS_FILTERS)).toBe(false);
    expect(hasUsersFilters({ ...EMPTY_USERS_FILTERS, q: '  ' })).toBe(false);
    expect(hasUsersFilters({ ...EMPTY_USERS_FILTERS, q: 'ali' })).toBe(true);
    expect(hasUsersFilters({ ...EMPTY_USERS_FILTERS, role: 'agent' })).toBe(true);
    expect(hasUsersFilters({ ...EMPTY_USERS_FILTERS, status: 'disabled' })).toBe(true);
    expect(hasUsersFilters({ ...EMPTY_USERS_FILTERS, departmentId: '2' })).toBe(true);
    expect(hasUsersFilters({ ...EMPTY_USERS_FILTERS, country: 'CH' })).toBe(true);
  });

  it('rend la recherche, les quatre filtres et l’état de chargement', () => {
    const html = plain(render(React.createElement(UsersFilters, {
      values: EMPTY_USERS_FILTERS,
      departments: [{ id: 4, name: 'Vente' }],
      onChange: () => {},
      onReset: () => {},
      busy: true,
    })));
    expect(html).toContain('Rechercher un compte');
    expect(html).toContain('Filtrer par rôle');
    expect(html).toContain('Filtrer par statut');
    expect(html).toContain('Filtrer par département');
    expect(html).toContain('Filtrer par pays');
    expect(html).toContain('Vente');
    expect(html).toContain('Recherche…');
    // Le bouton de remise à zéro est inactif quand aucun filtre n'est posé.
    expect(html).toMatch(/disabled[^>]*>Réinitialiser/);
  });
});

describe('VAGUE 3 — pagination', () => {
  it('affiche la tranche réelle, la page et le total', () => {
    const html = plain(render(React.createElement(UsersPagination, {
      page: 2,
      totalPages: 3,
      total: 60,
      limit: 25,
      onPageChange: () => {},
      onLimitChange: () => {},
    })));
    expect(html).toContain('26–50 sur 60 compte(s)');
    expect(html).toContain('Page 2 sur 3');
    expect(html).toContain('25 par page');
    expect(html).toContain('50 par page');
    expect(html).toContain('100 par page');
  });

  it('désactive « précédente » en première page et « suivante » en dernière page', () => {
    const first = render(React.createElement(UsersPagination, {
      page: 1, totalPages: 2, total: 30, limit: 25,
      onPageChange: () => {}, onLimitChange: () => {},
    }));
    const last = render(React.createElement(UsersPagination, {
      page: 2, totalPages: 2, total: 30, limit: 25,
      onPageChange: () => {}, onLimitChange: () => {},
    }));
    expect(first).toMatch(/aria-label="Page précédente"[^>]*disabled/);
    expect(last).toMatch(/aria-label="Page suivante"[^>]*disabled/);
  });
});

describe('A5 — actions de ligne des comptes', () => {
  const noop = () => {};
  const actions = {
    view: noop,
    resetPassword: noop,
    toggleActive: noop,
    revokeSessions: noop,
    resetMfa: noop,
    purge: noop,
  };

  it('garde une action primaire et range les actions sensibles derrière le menu', () => {
    const ids = buildUserRowMenuItems({
      user: { name: 'Alice', role: 'agent', disabledAt: null },
      isSelf: false,
      canPurge: true,
      canView: true,
      actions,
    })
      .filter((item) => item.type !== 'separator')
      .map((item) => ('id' in item ? item.id : ''));

    expect(ids).toEqual([
      'view',
      'reset-password',
      'sensitive-heading',
      'toggle-active',
      'reset-mfa',
      'revoke-sessions',
      'anonymize',
      'purge',
    ]);
  });

  it('n’expose aucune action sensible sur son propre compte', () => {
    const ids = buildUserRowMenuItems({
      user: { name: 'Admin', role: 'admin', disabledAt: null },
      isSelf: true,
      canPurge: false,
      canView: false,
      actions,
    }).map((item) => ('id' in item ? item.id : ''));

    expect(ids).toEqual(['self-account']);
  });

  it('la source câble « Modifier » en primaire et les confirmations existantes', () => {
    const source = readFileSync(join(projectRoot, 'src/pages/UsersPage.tsx'), 'utf8');
    expect(source).toContain('buildUserRowMenuItems({');
    expect(source).toContain('Plus d\'actions pour ${u.name}');
    expect(source).toContain('Actions sensibles');
    expect(source).toContain('Réinitialiser la double authentification…');
    expect(source).toContain('setMfaResetTarget(u)');
    expect(source).toContain('setDisableTarget(u)');
    expect(source).toContain('setRevokeTarget(u)');
  });
});

describe('VAGUE 3 — compatibilité des appels existants', () => {
  it('les pages hors périmètre continuent d’appeler la roster sans paramètre', () => {
    const callers = [
      'src/components/contacts/ContactEditDialog.tsx',
      'src/pages/AdminLivePage.tsx',
      'src/pages/ContactDetailPage.tsx',
      'src/pages/admin/CampaignsPage.tsx',
      'src/pages/admin/CompliancePage.tsx',
      'src/pages/ContactsPage.tsx',
      'src/pages/CoachingPage.tsx',
    ];
    for (const file of callers) {
      const source = readFileSync(join(projectRoot, file), 'utf8');
      expect(source, file).toContain('api.auth.users()');
    }
  });
});
