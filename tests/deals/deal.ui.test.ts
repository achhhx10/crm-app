import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, api, readDealTransitionError } from '../../src/lib/api';
import {
  AffairesListView,
  DealTransitionDialog,
  VenteCard,
  affaireStatusActions,
  affaireTransitionErrorMessage,
  dealStateLabel,
  dealStatusActions,
  type Affaire,
} from '../../src/pages/AffairesPage';

/**
 * SM1b — L'UI VENTES EST PILOTÉE PAR LES ACTIONS AUTORISÉES.
 *
 * Le harnais n'ouvre pas de navigateur : `renderToStaticMarkup` rend le
 * PREMIER état des composants présentationnels. On teste donc ce qui décide
 * de l'action (état → boutons), la confirmation, et les messages 403/409.
 *
 * Ce que ces tests interdisent :
 *   - une action de statut sur une vente terminale ;
 *   - un bouton « Rouvrir » ;
 *   - un sélecteur d'étape contenant « Signée » / « Perdue » ;
 *   - un bouton Signer actif quand `can_close` manque ;
 *   - un message d'erreur muet qui laisserait l'utilisateur dans un dead end.
 */

const render = (element: React.ReactElement) =>
  renderToStaticMarkup(React.createElement(MemoryRouter, null, element));

/** Les espaces fines insécables d'Intl ne doivent pas rendre les tests fragiles. */
const plain = (html: string) => html.replace(/\u202f|\u00a0/g, ' ');

function deal(overrides: Partial<Affaire> = {}): Affaire {
  return {
    id: 1,
    contactId: 10,
    amount: 1200.5,
    siteType: 'vitrine_simple',
    status: 'en_cours',
    contactStage: 'proposition_envoyee',
    assignedTo: 7,
    createdAt: '2026-10-01T09:00:00.000Z',
    signedAt: null,
    contactName: 'Boulangerie Léman',
    contactCity: 'Genève',
    ...overrides,
  };
}

function renderCard(value: Affaire, canClose = true): string {
  return render(
    React.createElement(VenteCard, {
      deal: value,
      owners: [],
      onMove: () => undefined,
      canClose,
    }),
  );
}

function buttonOpeningTag(html: string, ariaLabel: string): string {
  return html.match(new RegExp(`<button[^>]*aria-label="${ariaLabel}"[^>]*>`))?.[0] ?? '';
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ventes — actions dérivées de l’état', () => {
  it('n’expose signer/perdre que pour une vente en cours', () => {
    expect(dealStatusActions('en_cours')).toEqual(['sign', 'lose']);
    expect(dealStatusActions('signe')).toEqual([]);
    expect(dealStatusActions('perdu')).toEqual([]);
    // Un statut inconnu est lu comme « en cours » par l'écran (repli existant) :
    // la machine serveur reste seule juge de la validité.
    expect(dealStatusActions(null)).toEqual(['sign', 'lose']);
  });

  it('désactive Signer — sans le masquer — quand le droit de conclure manque', () => {
    expect(affaireStatusActions('signe', true)).toMatchObject({
      open: false,
      canSign: false,
      canLose: false,
      signBlockedReason: null,
    });
    expect(affaireStatusActions('en_cours', false)).toMatchObject({
      open: true,
      canSign: false,
      canLose: true,
    });
    expect(affaireStatusActions('en_cours', false).signBlockedReason).toContain('can_close');
    expect(affaireStatusActions('en_cours', true).canSign).toBe(true);
  });

  it('rend les deux actions sur une carte en cours', () => {
    const html = renderCard(deal());
    expect(html).toContain('data-deal-status="en_cours"');
    expect(html).toContain('Signer');
    expect(html).toContain('Marquer perdue');
    expect(html).not.toContain('Rouvrir');
    // Le bouton Signer est actif quand le droit est accordé. Attention : les
    // classes Tailwind contiennent « disabled:* », d'où le test sur l'attribut.
    expect(buttonOpeningTag(html, 'Signer « Boulangerie Léman »')).not.toContain('disabled=""');
  });

  it('ne propose AUCUNE action de statut sur une vente signée', () => {
    const html = renderCard(deal({ status: 'signe', signedAt: '2026-10-08T10:00:00.000Z' }));
    expect(html).toContain('data-deal-status="signe"');
    expect(html).not.toContain('aria-label="Signer «');
    expect(html).not.toContain('aria-label="Marquer perdue «');
    expect(html).not.toContain('Rouvrir');
    expect(html).not.toContain('Avancer ·');
    expect(html).toContain('aucune action de statut');
  });

  it('ne propose AUCUNE action de statut sur une vente perdue', () => {
    const html = renderCard(deal({ status: 'perdu' }));
    expect(html).toContain('data-deal-status="perdu"');
    expect(html).not.toContain('aria-label="Signer «');
    expect(html).not.toContain('aria-label="Marquer perdue «');
    expect(html).not.toContain('Rouvrir');
    expect(html).toContain('aucune action de statut');
  });

  it('marque le bouton Signer comme désactivé sans can_close', () => {
    const html = renderCard(deal(), false);
    expect(buttonOpeningTag(html, 'Signer « Boulangerie Léman »')).toContain('disabled=""');
    expect(html).toContain('droit de conclure');
  });
});

describe('ventes — liste sans sélecteur terminal libre', () => {
  function renderList(value: Affaire): string {
    return render(
      React.createElement(AffairesListView, {
        deals: [value],
        owners: [],
        isAdmin: false,
        sort: 'amount',
        direction: 'desc',
        onSort: () => undefined,
        onMove: () => undefined,
        onEdit: () => undefined,
        onDelete: () => undefined,
        onLines: () => undefined,
        canClose: true,
      }),
    );
  }

  it('ne propose que les étapes ouvertes dans le sélecteur d’une vente en cours', () => {
    const html = renderList(deal());
    expect(html).toContain('<select');
    expect(html).toContain('value="identifie"');
    expect(html).toContain('value="proposition_envoyee"');
    expect(html).not.toContain('value="signe"');
    expect(html).not.toContain('value="perdu"');
    // Les décisions terminales existent, mais comme boutons confirmés.
    expect(html).toContain('aria-label="Signer « Boulangerie Léman »"');
    expect(html).toContain('aria-label="Marquer perdue « Boulangerie Léman »"');
  });

  it('remplace le sélecteur par un libellé figé sur une vente terminale', () => {
    const html = renderList(deal({ status: 'signe' }));
    expect(html).not.toContain('<select');
    expect(html).not.toContain('Rouvrir');
    // Libellé d'ÉTAPE terminale (vocabulaire historique) : « Vente signée ».
    expect(html).toContain('Vente signée');
    expect(buttonOpeningTag(html, 'Signer « Boulangerie Léman »')).toBe('');
  });
});

describe('ventes — confirmation de signer/perdre', () => {
  function renderDialog(
    props: Partial<React.ComponentProps<typeof DealTransitionDialog>> = {},
  ): string {
    return render(
      React.createElement(DealTransitionDialog, {
        open: true,
        deal: deal(),
        event: 'sign',
        canClose: true,
        onConfirm: () => undefined,
        onClose: () => undefined,
        ...props,
      }),
    );
  }

  it('résume l’entreprise, le montant, l’état courant et la cible', () => {
    const html = renderDialog();
    expect(html).toContain('Signer cette vente ?');
    expect(html).toContain('Boulangerie Léman');
    expect(plain(html)).toContain('1 200,50 €');
    expect(html).toContain('« En cours »');
    expect(html).toContain('« Signée »');
    expect(html).toContain('définitive');
    expect(html).toContain('Motif (optionnel)');
    expect(html).toContain('Signer la vente');
  });

  it('désactive la confirmation quand can_close manque et explique pourquoi', () => {
    const html = renderDialog({ canClose: false });
    expect(html).toContain('droit de conclure');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?Signer la vente<\/button>/s);
  });

  it('adapte la confirmation à la perte (destructive, irréversible)', () => {
    const html = renderDialog({ event: 'lose' });
    expect(html).toContain('Marquer cette vente comme perdue ?');
    expect(html).toContain('« Perdue »');
    expect(html).toContain('ne peut plus être rouverte');
    expect(html).toContain('Marquer perdue');
    // Perdre n'exige pas le droit de conclure.
    expect(html).not.toContain('droit de conclure');
  });
});

describe('ventes — messages 403 / 409 explicites', () => {
  it('nomme le droit manquant, l’état courant et les actions autorisées (403)', () => {
    const error = new ApiError(403, 'Droit de conclure non accordé', {
      code: 'close_deal_required',
      current: 'en_cours',
      allowedEvents: ['sign', 'lose'],
    });
    const message = affaireTransitionErrorMessage('Boulangerie Léman', error);
    expect(message).toContain('droit de conclure');
    expect(message).toContain('can_close');
    expect(message).toContain('« En cours »');
    expect(message).toContain('Signer ou marquer perdue');
    expect(message).toContain('Aucune modification');
  });

  it('annonce « Cette vente a changé d’état » avec l’état réel et les actions (409)', () => {
    const error = new ApiError(409, 'État périmé', {
      code: 'stale_state',
      current: 'signe',
      allowedEvents: [],
    });
    const message = affaireTransitionErrorMessage('Boulangerie Léman', error);
    expect(message).toContain('Cette vente a changé d’état');
    expect(message).toContain('« Signée »');
    expect(message).toContain('aucune (vente terminée)');
    expect(message).toContain('actualisée');
  });

  it('traite aussi une transition invalide comme un conflit d’état (409)', () => {
    const error = new ApiError(409, 'Transition invalide', {
      code: 'invalid_transition',
      current: 'perdu',
      allowedEvents: [],
    });
    const message = affaireTransitionErrorMessage('Garage Perrin', error);
    expect(message).toContain('Cette vente a changé d’état');
    expect(message).toContain('« Perdue »');
  });

  it('n’invente pas un code machine sur une erreur qui n’en porte pas', () => {
    expect(readDealTransitionError(new ApiError(409, 'Autre conflit'))).toBeNull();
    expect(readDealTransitionError(new TypeError('Failed to fetch'))).toBeNull();
    expect(dealStateLabel('signe')).toBe('Signée');
  });
});

describe('api.deals.transition — contrat réseau', () => {
  it('poste event + expectedFrom + motif + clé d’idempotence', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({
            deal: { id: 42, contactId: 10, amount: 1200.5, siteType: 'vitrine_simple', status: 'signe', assignedTo: 7 },
            transition: {
              id: 1,
              dealId: 42,
              fromStatus: 'en_cours',
              toStatus: 'signe',
              event: 'sign',
              actorId: 3,
              reason: 'Devis signé',
              idempotencyKey: 'key-1',
              createdAt: '2026-11-11T12:00:00.000Z',
            },
            replayed: false,
            current: 'signe',
            allowedEvents: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const result = await api.deals.transition(42, {
      event: 'sign',
      expectedFrom: 'en_cours',
      reason: 'Devis signé',
      idempotencyKey: 'key-1',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/deals/42/transitions');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      event: 'sign',
      expectedFrom: 'en_cours',
      reason: 'Devis signé',
      idempotencyKey: 'key-1',
    });
    expect(result.current).toBe('signe');
    expect(result.allowedEvents).toEqual([]);
  });
});
