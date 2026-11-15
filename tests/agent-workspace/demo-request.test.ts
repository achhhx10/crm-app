import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { DemoRequest } from '../../src/lib/api';
import { DEFAULT_DEMO_NOTE, demoActionsFor, demoAge, demoStatusLabel } from '../../src/lib/demos';
import { DemoRequestPanel } from '../../src/pages/phoning/DemoRequestPanel';
import { LeadCard, type CockpitLead } from '../../src/pages/phoning/LeadCard';
import { ActionsPanel, type DemoActionItem } from '../../src/components/bits/ActionsPanel';
import { DemoRequestsView } from '../../src/components/supervision/DemoRequestsCard';
import { ToastProvider } from '../../src/components/ui/toast';

/**
 * DEMANDE DE DÉMO — côté agent (panneau + badge) et côté admin (carte de
 * supervision, groupe d'« Aujourd'hui »).
 *
 * Le harnais rend en SSR : les effets ne tournent pas, donc on vérifie les
 * états passés en props (demandée, annulée, nulle) et non des transitions
 * cliquées. La machine d'états, elle, est testée en pur.
 */

const demo = (overrides: Partial<DemoRequest> = {}): DemoRequest => ({
  id: 7,
  contactId: 42,
  contactName: 'Boulangerie Marten',
  requestedBy: 3,
  requestedByName: 'Alice',
  callSessionId: 9,
  note: DEFAULT_DEMO_NOTE,
  status: 'requested',
  createdAt: '2026-11-15T09:00:00.000Z',
  updatedAt: '2026-11-15T09:00:00.000Z',
  ...overrides,
});

const lead: CockpitLead = {
  item: { id: 5, campaignId: 1, contactId: 42, attempts: 1, lastOutcome: null },
  contact: {
    id: 42,
    businessName: 'Boulangerie Marten',
    contactName: null,
    phone: '+41 21 555 44 33',
    email: null,
    city: 'Lausanne',
    activity: 'boulangerie',
    googleRating: 4.6,
    googleReviews: 42,
    hasSite: null,
    siteUrl: null,
    siteStatus: null,
    stage: 'interesse',
    language: 'fr',
    notes: null,
    assignedTo: 2,
    lastCallAt: null,
    nextStepAt: null,
    dnc: null,
  },
  campaign: { id: 1, name: 'Campagne test' },
};

const renderLead = (request: DemoRequest | null) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(
        ToastProvider,
        null,
        React.createElement(LeadCard, {
          lead,
          callPhase: 'idle',
          busy: false,
          online: true,
          onStart: () => {},
          onSkip: () => {},
          onRelease: () => {},
          demoRequest: request,
        }),
      ),
    ),
  );

const renderPanel = (request: DemoRequest | null) =>
  renderToStaticMarkup(
    React.createElement(DemoRequestPanel, {
      request,
      onCreate: async () => true,
      onCancel: async () => true,
    }),
  );

describe('Démo — machine et libellés', () => {
  it('nomme chaque statut', () => {
    expect(demoStatusLabel('requested')).toBe('Demandée');
    expect(demoStatusLabel('preparing')).toBe('En préparation');
    expect(demoStatusLabel('ready')).toBe('Prête');
    expect(demoStatusLabel('done')).toBe('Terminée');
    expect(demoStatusLabel('cancelled')).toBe('Annulée');
  });

  it('ne propose jamais une transition interdite', () => {
    expect(demoActionsFor('requested').map((a) => a.event)).toEqual(['start', 'cancel']);
    expect(demoActionsFor('preparing').map((a) => a.event)).toEqual(['ready', 'cancel']);
    expect(demoActionsFor('ready').map((a) => a.event)).toEqual(['done', 'cancel']);
    expect(demoActionsFor('done')).toEqual([]);
    expect(demoActionsFor('cancelled')).toEqual([]);
  });

  it('calcule un âge lisible', () => {
    const now = new Date('2026-11-15T09:30:00.000Z').getTime();
    expect(demoAge('2026-11-15T09:29:40.000Z', now)).toBe('à l’instant');
    expect(demoAge('2026-11-15T09:18:00.000Z', now)).toBe('il y a 12 min');
    expect(demoAge('2026-11-15T06:30:00.000Z', now)).toBe('il y a 3 h');
    expect(demoAge('2026-11-13T09:30:00.000Z', now)).toBe('il y a 2 j');
  });
});

describe('Démo — panneau du poste d’appel', () => {
  it('sans demande, propose « Préparer une démo » et annonce la notification', () => {
    const html = renderPanel(null);
    expect(html).toContain('data-demo-status="none"');
    expect(html).toContain('Préparer une démo');
    expect(html).toContain('L’admin est notifié en temps réel.');
  });

  it('demandée : succès, note visible, annulation possible', () => {
    const html = renderPanel(demo());
    expect(html).toContain('data-demo-status="requested"');
    expect(html).toContain('Démo demandée ✓');
    expect(html).toContain(DEFAULT_DEMO_NOTE);
    expect(html).toContain('Annuler la demande');
    expect(html).toContain('L’admin est notifié en temps réel.');
    expect(html).not.toContain('Préparer une démo');
  });

  it('annulée : pas d’annulation, une nouvelle demande reste possible', () => {
    const html = renderPanel(demo({ status: 'cancelled' }));
    expect(html).toContain('data-demo-status="cancelled"');
    expect(html).toContain('Demande annulée');
    expect(html).toContain('Préparer une démo');
    expect(html).not.toContain('Annuler la demande');
  });

  it('prête : le statut suit le serveur, jamais une supposition locale', () => {
    const html = renderPanel(demo({ status: 'ready' }));
    expect(html).toContain('Démo prête ✓');
    expect(html).not.toContain('Annuler la demande');
  });
});

describe('Démo — badge sur la fiche prospect', () => {
  it('affiche « Démo demandée » avec la note en infobulle', () => {
    const html = renderLead(demo());
    expect(html).toContain('data-testid="lead-demo-badge"');
    expect(html).toContain('Démo demandée');
    expect(html).toContain(DEFAULT_DEMO_NOTE);
  });

  it('rien quand aucune demande, rien quand elle est annulée', () => {
    expect(renderLead(null)).not.toContain('Démo demandée');
    expect(renderLead(demo({ status: 'cancelled' }))).not.toContain('Démo demandée');
  });
});

const demoItem = (overrides: Partial<DemoActionItem> = {}): DemoActionItem => ({
  id: 7,
  contactId: 42,
  contactName: 'Boulangerie Marten',
  note: DEFAULT_DEMO_NOTE,
  status: 'requested',
  requestedByName: 'Alice',
  createdAt: new Date().toISOString(),
  link: '/contacts/42',
  ...overrides,
});

describe('Démo — quatrième groupe d’« À faire aujourd’hui »', () => {
  it('affiche le groupe même quand aucune relance/devis/prospect chaud n’existe', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(ActionsPanel, {
          items: [],
          demos: [demoItem()],
        }),
      ),
    );

    expect(html).toContain('data-testid="actions-demo-group"');
    expect(html).toContain('Démos à préparer');
    expect(html).toContain('Boulangerie Marten');
    expect(html).toContain('Alice');
    expect(html).toContain(DEFAULT_DEMO_NOTE);
    expect(html).toContain('href="/contacts/42"');
    // Les trois groupes historiques restent présents.
    expect(html).toContain('Relances dues');
    expect(html).toContain('Devis sans réponse');
    expect(html).toContain('Prêts à appeler');
  });

  it('ne disparaît pas non plus quand tout est vide… sauf s’il n’y a rien du tout', () => {
    const empty = renderToStaticMarkup(
      React.createElement(ActionsPanel, { items: [], demos: [] }),
    );
    expect(empty).toBe('');
  });
});

describe('Démo — carte de supervision admin', () => {
  const renderCard = (requests: DemoRequest[]) =>
    renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(DemoRequestsView, {
          requests,
          loading: false,
          error: null,
          busyId: null,
          onTransition: () => {},
          onRetry: () => {},
        }),
      ),
    );

  it('montre contact, agent, âge, note et les actions du statut', () => {
    const html = renderCard([demo()]);
    expect(html).toContain('Démos à préparer');
    expect(html).toContain('Boulangerie Marten');
    expect(html).toContain('Demandée par Alice');
    expect(html).toContain(DEFAULT_DEMO_NOTE);
    expect(html).toContain('Prendre en charge');
    expect(html).toContain('Annuler');
    expect(html).not.toContain('Terminée');
  });

  it('prête : seules « Terminée » et « Annuler » restent', () => {
    const html = renderCard([demo({ status: 'ready' })]);
    expect(html).toContain('Terminée');
    expect(html).not.toContain('Prendre en charge');
  });

  it('état vide explicite', () => {
    expect(renderCard([])).toContain('Aucune démo demandée pour le moment.');
  });
});
