import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DepartmentDeleteDialog,
  ManagerScopeNotice,
  UsersLoadFailure,
  departmentDeleteDescription,
  userCountryLabel,
  usersLoadErrorMessage,
  usersViewState,
} from '../../src/pages/UsersPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-D — COMPTES & MANAGER, garde-fous d'interface.
 *
 * Le harnais du projet n'ouvre pas de navigateur : on rend les composants
 * présentationnels avec `renderToStaticMarkup` (même approche que les tests
 * Académie/Pilotage). Ce qui est figé ici :
 *   - un manager sans département déclenche un avertissement BLOQUANT qui
 *     nomme « TOUS les départements » du pays ;
 *   - la suppression d'un département passe par une confirmation qui nomme le
 *     département et ses conséquences, jamais par un clic direct.
 */

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

/** Les apostrophes sortent en `&#x27;` : on décode pour asserter le texte lu. */
const plain = (html: string) =>
  html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

describe('V1-D — avertissement de périmètre manager', () => {
  it('affiche la conséquence réelle quand le manager n’a pas de département', () => {
    const html = render(
      React.createElement(ManagerScopeNotice, { role: 'manager', departmentId: '', country: 'CH' }),
    );
    expect(html).toContain('manager-scope-warning');
    expect(html).toContain('TOUS les départements de CH');
    expect(html).toContain('création bloquée');
  });

  it("n'affiche rien dès qu'un département est choisi", () => {
    const html = render(
      React.createElement(ManagerScopeNotice, { role: 'manager', departmentId: '4', country: 'CH' }),
    );
    expect(html).toBe('');
  });

  it("n'affiche rien pour un agent", () => {
    const html = render(
      React.createElement(ManagerScopeNotice, { role: 'agent', departmentId: '', country: 'CH' }),
    );
    expect(html).toBe('');
  });

  it('parle d’enregistrement bloqué dans la modale d’édition', () => {
    const html = render(
      React.createElement(ManagerScopeNotice, {
        role: 'manager',
        departmentId: '',
        country: 'FR',
        action: 'enregistrement',
      }),
    );
    expect(html).toContain('enregistrement bloquée');
    expect(html).toContain('TOUS les départements de FR');
  });
});

describe('V1-D — confirmation de suppression d’un département', () => {
  it('nomme le département et les conséquences avant le clic', () => {
    const html = plain(render(
      React.createElement(DepartmentDeleteDialog, {
        department: { id: 7, name: 'Ventes CH' },
        onConfirm: () => undefined,
        onClose: () => undefined,
      }),
    ));
    expect(html).toContain('Ventes CH');
    expect(html).toContain('irréversible');
    expect(html).toContain("tant qu'un compte (agent ou manager) y est rattaché");
    expect(html).toContain("journal d'audit");
  });

  it('ne rend rien quand aucun département n’est ciblé', () => {
    const html = render(
      React.createElement(DepartmentDeleteDialog, {
        department: null,
        onConfirm: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(html).toBe('');
  });

  it('la description exportée nomme le département et son périmètre', () => {
    const text = departmentDeleteDescription('Support FR');
    expect(text).toContain('Support FR');
    expect(text).toContain('irréversible');
    expect(text).toContain('périmètre de manager');
  });
});

describe('MGR-1 — pays affiché dans la liste des comptes', () => {
  it('affiche « Tous les pays » pour un manager sans pays, jamais pour un agent', () => {
    expect(userCountryLabel({ role: 'manager', country: null })).toBe('Tous les pays');
    expect(userCountryLabel({ role: 'manager', country: 'CH' })).toBe('Suisse');
    expect(userCountryLabel({ role: 'agent', country: null })).toBe('—');
    expect(userCountryLabel({ role: 'agent', country: 'FR' })).toBe('France');
  });
});

describe('V1 — chargement des comptes : l’erreur n’est pas « 0 compte »', () => {
  it('l’erreur prime sur le vide, la liste déjà lue reste affichée', () => {
    expect(usersViewState(true, 0, null)).toBe('loading');
    expect(usersViewState(false, 0, 'Service indisponible')).toBe('error');
    expect(usersViewState(false, 0, null)).toBe('empty');
    expect(usersViewState(false, 3, 'Service indisponible')).toBe('table');
  });

  it('rend une erreur pleine page avec reprise, sans compteur ni tableau', () => {
    const html = plain(render(
      React.createElement(UsersLoadFailure, {
        message: 'Le serveur a rencontré une erreur.',
        onRetry: () => undefined,
      }),
    ));
    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible de charger les comptes');
    expect(html).toContain('Le serveur a rencontré une erreur.');
    expect(html).toContain('Réessayer');
    expect(html).not.toContain('0 compte');
    expect(html).not.toContain('Ajouter un utilisateur');
  });

  it('traduit les pannes sans divulguer de code brut', () => {
    expect(usersLoadErrorMessage(new ApiTimeoutError(15_000))).toContain('trop de temps');
    expect(usersLoadErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Impossible de joindre le serveur',
    );
    expect(usersLoadErrorMessage(new ApiError(500, 'boom'))).toContain('boom');
    expect(usersLoadErrorMessage('inconnu')).toContain('Impossible de charger les comptes');
  });
});
