import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { AdminTodayView } from '../../src/pages/AdminTodayPage';
import { DEFAULT_DEMO_NOTE } from '../../src/lib/demos';

/**
 * MA JOURNÉE — ADMIN : la démo est un travail à part entière.
 *
 * Le panneau « À faire » ne doit pas disparaître quand seules les démos
 * restent : c'est une promesse faite à un prospect, avec une note qui dit
 * quoi préparer. Ces tests figent ce comportement en SSR.
 */

const render = (demos: Array<{
  id: number;
  contactId: number;
  contactName: string | null;
  note: string;
  status: string;
  requestedByName: string | null;
  createdAt: string;
  link: string;
}> | null) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(AdminTodayView, {
        data: {
          actions: {
            total: 0,
            counts: { followup: 0, stale_quote: 0, cold_hot: 0 },
            thresholds: { staleQuoteAfterDays: 7, coldHotAfterDays: 14 },
            items: [],
          },
          training: null,
          unassigned: { contacts: [], total: 0 },
          demos,
        },
        errors: {},
        loading: false,
        lastUpdated: '2026-11-15T08:00:00.000Z',
        onRetry: () => {},
        onRefresh: () => {},
        today: 'samedi 15 novembre',
      }),
    ),
  );

describe('Ma journée admin — démos à préparer', () => {
  it('garde le panneau visible quand seules les démos restent, avec la note', () => {
    const html = render([
      {
        id: 7,
        contactId: 42,
        contactName: 'Boulangerie Marten',
        note: DEFAULT_DEMO_NOTE,
        status: 'requested',
        requestedByName: 'Alice',
        createdAt: new Date().toISOString(),
        link: '/contacts/42',
      },
    ]);

    expect(html).toContain('data-testid="actions-demo-group"');
    expect(html).toContain('Démos à préparer');
    expect(html).toContain('Boulangerie Marten');
    expect(html).toContain(DEFAULT_DEMO_NOTE);
    expect(html).toContain('/contacts/42');
    expect(html).not.toContain('Aucune action due');
  });

  it('sans démo ni action, l’état vide historique reste affiché', () => {
    const html = render([]);
    expect(html).toContain('Aucune action due');
    expect(html).not.toContain('Démos à préparer');
  });

  it('un échec des démos est dit, pas transformé en « aucune démo »', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AdminTodayView, {
          data: {
            actions: {
              total: 0,
              counts: { followup: 0, stale_quote: 0, cold_hot: 0 },
              thresholds: { staleQuoteAfterDays: 7, coldHotAfterDays: 14 },
              items: [],
            },
            training: null,
            unassigned: { contacts: [], total: 0 },
            demos: null,
          },
          errors: { demos: 'Démos indisponibles' },
          loading: false,
          lastUpdated: null,
          onRetry: () => {},
          onRefresh: () => {},
        }),
      ),
    );

    // La lecture des démos n'a jamais réussi : on ne prétend pas qu'il n'y en a pas.
    expect(html).toContain('Démos indisponibles');
    expect(html).not.toContain('Démos à préparer');
  });
});
