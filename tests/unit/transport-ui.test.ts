import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { REFRESH_SKEW_SECONDS } from '../../src/lib/api';
import {
  SESSION_WARNING_SECONDS,
  sessionMinutesLeft,
  shouldWarnSession,
} from '../../src/components/SessionWarning';
import { RateLimitBannerView } from '../../src/components/layout/Layout';
import { NotFoundView, notFoundDestination } from '../../src/pages/NotFoundPage';

/**
 * V1-A — rendu des messages de transport (bandeau 429, 404).
 *
 * Le harnais du projet n'a pas de navigateur : on rend les composants PURS avec
 * `renderToStaticMarkup`, comme les autres specs UI (`tests/e2e/*.spec.ts`).
 */

function render(node: React.ReactNode): string {
  return renderToStaticMarkup(React.createElement(MemoryRouter, null, node));
}

/* ================================================================== *
 * Bandeau de quota (429)
 * ================================================================== */
describe('bandeau 429', () => {
  it('affiche un compte à rebours lisible en secondes', () => {
    const html = renderToStaticMarkup(React.createElement(RateLimitBannerView, { secondsLeft: 8 }));
    expect(html).toContain('Trop de requêtes');
    expect(html).toContain('réessai dans 8 s');
    expect(html).toContain('role="status"');
  });

  it('disparaît entièrement quand la fenêtre est terminée', () => {
    expect(renderToStaticMarkup(React.createElement(RateLimitBannerView, { secondsLeft: 0 }))).toBe('');
    expect(renderToStaticMarkup(React.createElement(RateLimitBannerView, { secondsLeft: -3 }))).toBe('');
  });
});

/* ================================================================== *
 * 404 réelle
 * ================================================================== */
describe('404 — destination par rôle', () => {
  it('agent → /today, manager → /manager, admin → Pilotage, anonyme → /login', () => {
    expect(notFoundDestination('agent').homePath).toBe('/today');
    expect(notFoundDestination('demarcheur').homePath).toBe('/today');
    expect(notFoundDestination('manager').homePath).toBe('/manager');
    expect(notFoundDestination('admin').homePath).toBe('/admin/pilotage');
    expect(notFoundDestination(null).homePath).toBe('/login');
  });

  it('le libellé du bouton suit la destination', () => {
    expect(notFoundDestination('agent').homeLabel).toContain('journée');
    expect(notFoundDestination('manager').homeLabel).toContain('équipe');
    expect(notFoundDestination('admin').homeLabel).toContain('pilotage');
  });
});

describe('404 — rendu', () => {
  it('affiche l’adresse demandée au lieu de rediriger silencieusement', () => {
    const html = render(
      React.createElement(NotFoundView, {
        requestedPath: '/une/adresse/inconnue?x=1',
        homePath: '/today',
        homeLabel: 'Retour à ma journée',
        roleLabel: 'Agent',
      }),
    );

    expect(html).toContain('Page introuvable');
    expect(html).toContain('/une/adresse/inconnue?x=1');
    expect(html).toContain('href="/today"');
    expect(html).toContain('Retour à ma journée');
    // Aucune redirection automatique déguisée (meta refresh / script).
    expect(html.toLowerCase()).not.toContain('http-equiv');
  });

  it('propose la destination du rôle, pas toujours « / »', () => {
    for (const [role, path] of [
      ['agent', '/today'],
      ['manager', '/manager'],
      ['admin', '/admin/pilotage'],
    ] as const) {
      const destination = notFoundDestination(role);
      const html = render(
        React.createElement(NotFoundView, {
          requestedPath: '/nope',
          homePath: destination.homePath,
          homeLabel: destination.homeLabel,
          roleLabel: role,
        }),
      );
      expect(html).toContain(`href="${path}"`);
    }
  });
});

/* ================================================================== *
 * SessionWarning — le seuil doit être ATTEIGNABLE
 * ================================================================== */
describe('seuil de SessionWarning', () => {
  it('est aligné sur la marge de rafraîchissement (et strictement en dessous)', () => {
    expect(SESSION_WARNING_SECONDS).toBeGreaterThan(0);
    expect(SESSION_WARNING_SECONDS).toBeLessThan(REFRESH_SKEW_SECONDS);
    expect(SESSION_WARNING_SECONDS).toBe(REFRESH_SKEW_SECONDS / 2);
  });

  it('n’alerte que dans la fenêtre utile, jamais après expiration', () => {
    expect(shouldWarnSession(null)).toBe(false);
    expect(shouldWarnSession(REFRESH_SKEW_SECONDS + 1)).toBe(false);
    expect(shouldWarnSession(REFRESH_SKEW_SECONDS)).toBe(false);
    expect(shouldWarnSession(SESSION_WARNING_SECONDS + 1)).toBe(false);
    expect(shouldWarnSession(SESSION_WARNING_SECONDS)).toBe(true);
    expect(shouldWarnSession(120)).toBe(true);
    expect(shouldWarnSession(0)).toBe(false);
    expect(shouldWarnSession(-5)).toBe(false);
  });

  it('n’affiche jamais « 0 minute »', () => {
    expect(sessionMinutesLeft(5)).toBe(1);
    expect(sessionMinutesLeft(60)).toBe(1);
    expect(sessionMinutesLeft(61)).toBe(2);
  });
});
