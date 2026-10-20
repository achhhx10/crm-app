import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  COMPLIANCE_REDIRECT_PATH,
  ComplianceCard,
  anonymizeSuccessPlan,
  canAnonymize,
  isAnonymizationConfirmed,
  isAnonymizeFormValid,
} from '../../src/pages/ContactDetailPage';

/**
 * Conformité — contrats purs et rendu SSR de la carte.
 *
 * Le harnais du projet n'ouvre pas de navigateur : on fige ici les décisions
 * qui commandent l'écran (confirmation textuelle, validité du formulaire,
 * visibilité admin/agent, état « déjà anonymisé ») et le HTML réellement rendu.
 */
describe('Conformité — confirmation et validation', () => {
  it('exige exactement ANONYMISER, aux espaces de bord près', () => {
    expect(isAnonymizationConfirmed('ANONYMISER')).toBe(true);
    expect(isAnonymizationConfirmed('  ANONYMISER  ')).toBe(true);
    // Une casse différente n'est pas une confirmation délibérée.
    expect(isAnonymizationConfirmed('anonymiser')).toBe(false);
    expect(isAnonymizationConfirmed('Anonymiser')).toBe(false);
    expect(isAnonymizationConfirmed('ANONYMISE')).toBe(false);
    expect(isAnonymizationConfirmed('')).toBe(false);
  });

  it('active le bouton seulement quand motif (5–300) ET confirmation sont valides', () => {
    expect(isAnonymizeFormValid('Demande RGPD', 'ANONYMISER')).toBe(true);
    expect(isAnonymizeFormValid('  Demande RGPD  ', ' ANONYMISER ')).toBe(true);
    expect(isAnonymizeFormValid('trop', 'ANONYMISER')).toBe(false);
    expect(isAnonymizeFormValid('     ', 'ANONYMISER')).toBe(false);
    expect(isAnonymizeFormValid('x'.repeat(301), 'ANONYMISER')).toBe(false);
    expect(isAnonymizeFormValid('Demande RGPD', 'anonymiser')).toBe(false);
  });

  it('ne propose plus l’action sur un prospect déjà anonymisé ou absent', () => {
    expect(canAnonymize(null)).toBe(false);
    expect(canAnonymize({ anonymizedAt: null })).toBe(true);
    expect(canAnonymize({ anonymizedAt: '2026-10-20T10:00:00.000Z' })).toBe(false);
  });

  it('renvoie vers la liste des prospects avec un message explicite', () => {
    expect(COMPLIANCE_REDIRECT_PATH).toBe('/contacts');
    expect(anonymizeSuccessPlan(42)).toEqual({
      message: 'Prospect #42 anonymisé. Les appels et deals sont conservés ; coordonnées et notes sont effacés.',
      redirectTo: '/contacts',
    });
  });
});

describe('Conformité — carte selon le rôle', () => {
  const active = { id: 7, businessName: 'Boulangerie Active', anonymizedAt: null };
  const anonymized = {
    id: 7,
    businessName: 'Prospect anonymisé #7',
    anonymizedAt: '2026-10-20T10:00:00.000Z',
  };

  it('affiche les deux actions à un admin, avec des libellés accessibles', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceCard, { isAdmin: true, contact: active }),
    );
    expect(html).toContain('Conformité');
    expect(html).toContain('Exporter en JSON');
    expect(html).toContain('Anonymiser ce prospect');
    expect(html).toContain('aria-label="Exporter le prospect en JSON"');
    expect(html).toContain('aria-label="Anonymiser ce prospect"');
  });

  it('ne rend AUCUNE carte ni action pour un agent', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceCard, { isAdmin: false, contact: active }),
    );
    expect(html).toBe('');
  });

  it('affiche un badge et masque les actions une fois le prospect anonymisé', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceCard, { isAdmin: true, contact: anonymized }),
    );
    expect(html).toContain('Anonymisé');
    expect(html).not.toContain('Exporter en JSON');
    expect(html).not.toContain('Anonymiser ce prospect');
  });

  it('rend les messages d’erreur et de succès avec un rôle ARIA', () => {
    const error = renderToStaticMarkup(
      React.createElement(ComplianceCard, {
        isAdmin: true,
        contact: active,
        exportError: 'Accès refusé.',
      }),
    );
    expect(error).toContain('role="alert"');
    expect(error).toContain('Accès refusé.');

    const success = renderToStaticMarkup(
      React.createElement(ComplianceCard, {
        isAdmin: true,
        contact: active,
        successMessage: 'Export JSON téléchargé : prospect-7-rgpd.json',
      }),
    );
    expect(success).toContain('role="status"');
    expect(success).toContain('prospect-7-rgpd.json');
  });

  it('désactive le bouton d’export pendant le téléchargement', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceCard, {
        isAdmin: true,
        contact: active,
        exportLoading: true,
      }),
    );
    expect(html).toContain('Export en cours');
    expect(html).toContain('disabled');
  });
});
