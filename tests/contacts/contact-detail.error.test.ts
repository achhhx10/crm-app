import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ContactDetailRefreshBanner,
  contactDetailState,
  contactLoadFailure,
  detailUpdatedLabel,
} from '../../src/pages/ContactDetailPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-F — FICHE PROSPECT : 404 MÉTIER vs PANNE RÉSEAU.
 *
 * Avant : `api.contacts.get(id).catch(() => null)` transformait TOUTE erreur
 * en `null`, et l'écran répondait « Prospect introuvable » aussi bien pour un
 * identifiant inexistant que pour un serveur coupé. L'agent concluait que le
 * prospect avait disparu alors que la base était simplement injoignable.
 */
describe('fiche prospect — distinguer 404 et panne', () => {
  it('un 404 reste un message métier', () => {
    const failure = contactLoadFailure(new ApiError(404, 'Contact introuvable'));
    expect(failure).toEqual({ kind: 'not_found' });
  });

  it('une erreur réseau n’est jamais « introuvable »', () => {
    const failure = contactLoadFailure(new TypeError('Failed to fetch'));
    expect(failure.kind).toBe('error');
    if (failure.kind === 'error') {
      expect(failure.message).toContain('Connexion au serveur impossible');
      expect(failure.message).not.toContain('introuvable');
    }
  });

  it('un 5xx et un timeout sont des pannes avec reprise', () => {
    const server = contactLoadFailure(new ApiError(500, 'boom'));
    expect(server.kind).toBe('error');
    if (server.kind === 'error') {
      expect(server.message).toContain('Le serveur a rencontré une erreur');
    }

    const timeout = contactLoadFailure(new ApiTimeoutError(15_000));
    expect(timeout.kind).toBe('error');
    if (timeout.kind === 'error') {
      expect(timeout.message).toContain('n’a pas répondu à temps');
    }
  });

  it('le 404 est autoritaire, mais une panne conserve la fiche déjà affichée', () => {
    expect(contactDetailState(true, false, null)).toBe('loading');
    expect(contactDetailState(false, false, { kind: 'not_found' })).toBe('not_found');
    expect(contactDetailState(false, false, { kind: 'error', message: 'panne' })).toBe('error');
    // Fiche déjà chargée + rafraîchissement raté : on garde le contenu.
    expect(contactDetailState(false, true, { kind: 'error', message: 'panne' })).toBe('content');
    // Un 404 pendant un rafraîchissement reste un 404 (le prospect a disparu).
    expect(contactDetailState(false, true, { kind: 'not_found' })).toBe('not_found');
  });
});

describe('fiche prospect — bandeau daté avec reprise', () => {
  it('rend le message d’échec, l’heure du dernier succès et « Réessayer »', () => {
    const updatedAt = Date.UTC(2026, 9, 24, 12, 30);
    const html = renderToStaticMarkup(
      React.createElement(ContactDetailRefreshBanner, {
        message: 'Connexion au serveur impossible.',
        updatedAt,
        onRetry: () => {},
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible d’actualiser la fiche');
    expect(html).toContain('Connexion au serveur impossible.');
    expect(html).toContain('Dernière mise à jour réussie à');
    expect(html).toContain('Réessayer');
    expect(html).not.toContain('Prospect introuvable');
  });

  it('date le bandeau avec une heure lisible', () => {
    expect(detailUpdatedLabel(null)).toBeNull();
    expect(detailUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
