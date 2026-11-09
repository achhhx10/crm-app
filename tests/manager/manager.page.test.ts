import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  ManagerAgentTable,
  ManagerContactTable,
  ManagerReviewCallSummary,
  ManagerScopeBanner,
  certificationBadgeState,
  formatCallDuration,
  reviewDraftFromCall,
  reviewSaveMode,
  scopeLabel,
  type ManagerAgentRow,
} from '../../src/pages/ManagerPage';
import {
  CERTIFICATION_CAPABILITIES,
  type ManagerContactView,
} from '../../src/lib/api';

/**
 * Écrans manager (VAGUE 3) — rendus statiques.
 *
 * Le harnais n'a pas de navigateur et les `useEffect` ne s'exécutent pas en
 * SSR : on teste donc les briques pures et les composants qui portent les
 * exigences (liens, capacités, badge, bandeau, résumé de revue).
 */

function render(element: ReactElement): string {
  return renderToStaticMarkup(createElement(MemoryRouter, null, element));
}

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

describe('ManagerPage — liens et capacités', () => {
  it('n’expose pas de lien admin mort et affiche les quatre droits', () => {
    const html = render(createElement(ManagerAgentTable, {
      agents: [
        agent({ id: 42, canCall: true, capabilities: ['call'] }),
        agent({
          id: 43,
          name: 'Bob Complet',
          certified: true,
          fullyCertified: true,
          canCall: true,
          capabilities: [...CERTIFICATION_CAPABILITIES],
        }),
        agent({ id: 44, name: 'Chloé Sans droit' }),
      ],
      onCertify: () => {},
      onRevoke: () => {},
    }));

    // La vue agent est réservée à l'admin : un manager ne doit pas recevoir un
    // lien qui le renverrait vers un écran inaccessible.
    expect(html).not.toContain('href="/admin/agents/');
    expect(html).toContain('Alice Manager');
    expect(html).toContain('Bob Complet');
    expect(html).toContain('Chloé Sans droit');

    // Les quatre droits sont rendus pour chaque agent, pas seulement canCall.
    for (const capability of CERTIFICATION_CAPABILITIES) {
      expect(html).toContain(`data-capability="${capability}"`);
    }
    expect(html).toMatch(/data-capability="call"[^>]*data-held="true"/);
    expect(html).toMatch(/data-capability="book_meeting"[^>]*data-held="false"/);
    expect(html).toMatch(/data-capability="close_deal"[^>]*data-held="false"/);
    expect(html).toMatch(/data-capability="view_amounts"[^>]*data-held="false"/);
  });

  it('distingue complète, partielle (call seul) et bloquée', () => {
    expect(certificationBadgeState(agent({
      canCall: true,
      capabilities: ['call'],
    }))).toBe('partial');

    const html = render(createElement(ManagerAgentTable, {
      agents: [
        agent({ id: 42, canCall: true, capabilities: ['call'] }),
        agent({
          id: 43,
          name: 'Bob Complet',
          certified: true,
          fullyCertified: true,
          canCall: true,
          capabilities: [...CERTIFICATION_CAPABILITIES],
        }),
        agent({ id: 44, name: 'Chloé Sans droit' }),
      ],
      onCertify: () => {},
      onRevoke: () => {},
    }));

    expect(html).toContain('data-certification-state="partial"');
    expect(html).toContain('data-certification-state="complete"');
    expect(html).toContain('data-certification-state="blocked"');
    // L'agent certifié `call` seul n'est plus affiché « Bloquée ».
    expect((html.match(/Partielle/g) ?? []).length).toBe(1);
    expect((html.match(/Bloquée/g) ?? []).length).toBe(1);
  });

  it('n’expose pas de lien fiche mort pour le manager', () => {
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

    const html = render(createElement(ManagerContactTable, {
      contacts: [contact],
      agents: [agent()],
      onReassign: () => {},
    }));

    // La fiche prospect est scopée agent : le manager garde le nom et la
    // réassignation, sans lien qui produirait un 404.
    expect(html).not.toContain('href="/contacts/');
    expect(html).toContain('Boulangerie du Lac');
  });
});

describe('ManagerPage — périmètre visible', () => {
  it('affiche un bandeau explicite quand le périmètre est tout le pays', () => {
    const html = render(createElement(ManagerScopeBanner, {
      scope: {
        scopeMode: 'country',
        scopeWarning: 'Aucun département : le périmètre couvre TOUS les départements de FR.',
        country: 'FR',
      },
    }));

    expect(html).toContain('manager-scope-warning');
    expect(html).toContain('Périmètre : pays entier');
    expect(html).toContain('TOUS les départements de FR');
  });

  it('aucun bandeau quand le périmètre est un département, et le libellé est réel', () => {
    expect(render(createElement(ManagerScopeBanner, {
      scope: { scopeMode: 'department', scopeWarning: null, country: 'CH' },
    }))).toBe('');

    expect(scopeLabel({
      scopeMode: 'department',
      departmentName: 'Ventes CH',
      country: 'CH',
    })).toBe('Ventes CH · CH');
    expect(scopeLabel({
      scopeMode: 'country',
      departmentName: null,
      country: 'FR',
    })).toContain('Pays entier');
  });

  it('nomme le périmètre « tous les pays » borné par le département', () => {
    expect(scopeLabel({
      scopeMode: 'department',
      departmentName: 'Ventes International',
      country: null,
    })).toBe('Tous les pays — Ventes International');

    const html = render(createElement(ManagerScopeBanner, {
      scope: {
        scopeMode: 'department',
        scopeWarning: 'Tous les pays : le périmètre couvre chaque pays, limité au département « Ventes International ».',
        country: null,
      },
    }));
    expect(html).toContain('manager-scope-warning');
    expect(html).toContain('Périmètre : tous les pays');
    expect(html).toContain('limité au département');
  });
});

describe('ManagerPage — revue de coaching', () => {
  it('pré-remplit la revue existante et choisit l’édition', () => {
    const existing = {
      reviewId: 9,
      reviewStatus: 'published',
      reviewScore: 4,
      reviewStrengths: 'Bonne écoute',
      reviewImprovements: 'Conclure plus tôt',
      reviewTags: ['écoute', 'closing'],
    };

    expect(reviewDraftFromCall(existing)).toEqual({
      score: '4',
      strengths: 'Bonne écoute',
      improvements: 'Conclure plus tôt',
      tags: 'écoute, closing',
      publish: true,
    });
    expect(reviewSaveMode(existing)).toBe('update');
    expect(reviewSaveMode({ reviewId: null })).toBe('create');
  });

  it('affiche la durée et les notes de l’appel dans la revue', () => {
    const html = render(createElement(ManagerReviewCallSummary, {
      call: {
        agentName: 'Alice Manager',
        contactName: 'Boulangerie du Lac',
        date: '2026-10-25T10:00:00.000Z',
        duration: 125,
        notes: 'Rappeler lundi matin',
      },
    }));

    expect(html).toContain('manager-review-duration');
    expect(html).toContain('2 min 05 s');
    expect(html).toContain('manager-review-notes');
    expect(html).toContain('Rappeler lundi matin');
    expect(formatCallDuration(null)).toBe('—');
    expect(formatCallDuration(45)).toBe('45 s');
  });
});
