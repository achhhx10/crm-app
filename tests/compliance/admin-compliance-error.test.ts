import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { ComplianceView } from '../../src/pages/admin/CompliancePage';

/**
 * V1-E — CONFORMITÉ : UNE PANNE N'INVENTE NI POLITIQUE NI JOURNAL.
 *
 * Avant, un échec de `retentionPreview` affichait les valeurs de secours
 * 90 / 365 jours — indiscernables d'une vraie politique — et un journal non
 * lu se présentait comme « Aucune entrée pour l'instant ». Ces tests figent
 * la distinction panne / absence sur le rendu pur de la page.
 */
describe('Conformité — panne API', () => {
  const baseProps = {
    loading: false,
    actionError: null,
    lastUpdated: null,
    exporting: null,
    busy: false,
    onRetry: () => {},
    onExport: () => {},
    onPurge: () => {},
  };

  it('n’affiche ni 90/365 j ni « Aucune entrée » quand rien n’a pu être lu', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(ComplianceView, {
          ...baseProps,
          preview: null,
          auditRows: null,
          error: 'Service de conformité indisponible',
        }),
      ),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible de charger la conformité');
    expect(html).toContain('Service de conformité indisponible');
    expect(html).toContain('Réessayer');
    // Les valeurs de secours et le faux « journal vide » sont interdits.
    expect(html).not.toContain('90 j');
    expect(html).not.toContain('365 j');
    expect(html).not.toContain('Aucune entrée');
  });

  it('un rafraîchissement raté conserve la politique et le journal déjà lus', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(ComplianceView, {
          ...baseProps,
          preview: { events: 2, audit: 3, eventsDays: 120, auditDays: 730 },
          auditRows: [
            {
              id: 7,
              action: 'retention.purge',
              entity: 'audit',
              entityId: null,
              actorName: 'Admin',
              createdAt: '2026-10-20T10:00:00.000Z',
            } as any,
          ],
          error: 'Délai dépassé',
          lastUpdated: '2026-10-24T12:30:00.000Z',
        }),
      ),
    );

    expect(html).toContain('Mise à jour impossible — données conservées');
    expect(html).toContain('Délai dépassé');
    // Les valeurs réellement lues restent visibles — pas de retour à 90/365.
    expect(html).toContain('Événements 120 j');
    expect(html).toContain('audit 730 j');
    expect(html).toContain('retention.purge');
    expect(html).toContain('Dernière mise à jour');
  });
});
