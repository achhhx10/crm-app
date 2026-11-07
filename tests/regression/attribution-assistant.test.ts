import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTION_STEPS,
  AdminAttributionPage,
  buildAttributionSummary,
  formatUndoCountdown,
} from '../../src/pages/AdminAttributionPage';
import { ToastProvider } from '../../src/components/ui/toast';

/**
 * A1 — assistant d'attribution, garde-fous de langage et de structure.
 *
 * Le harnais n'ouvre pas de navigateur : on rend l'étape 1 en HTML statique
 * (les effets ne s'exécutent pas) et on fige les phrases produites par le
 * résumé de l'étape 3. Ce qui est vérifié ici :
 *   • le stepper et les cartes de présélection existent, y compris sur mobile ;
 *   • le vocabulaire reste celui du produit (Prospect, à attribuer, fiches en
 *     cours), sans « preview », « batch », « assign » ni « filters » ;
 *   • le résumé nomme le destinataire et dit clairement ce qui sera ignoré.
 */

const plain = (html: string) =>
  html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const normalizeSpaces = (value: string) => value.replace(/\u202f|\u00a0|'/g, ' ');

describe('A1 — étape 1 de l’assistant', () => {
  const html = plain(renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(AdminAttributionPage),
    ),
  ));

  it('affiche les trois étapes et l’état mobile compact', () => {
    expect(html).toContain('data-testid="admin-attribution-page"');
    expect(html).toContain('Étape 1 sur 3');
    for (const step of ATTRIBUTION_STEPS) {
      expect(html).toContain(step.label);
    }
  });

  it('propose toutes les présélections demandées', () => {
    expect(html).toContain('Tous les prospects non attribués');
    expect(html).toContain('Ceux d’une ville');
    expect(html).toContain('Ceux d’une activité');
    expect(html).toContain('Sans site web');
    expect(html).toContain('Avec téléphone');
    expect(html).toContain('Inclus');
    expect(html).toContain('Affiner');
  });

  it('n’affiche pas le jargon technique anglais', () => {
    expect(html.toLowerCase()).not.toMatch(/\b(preview|batch|assign|filters)\b/);
  });
});

describe('A1 — résumé en langage naturel', () => {
  it('nomme le destinataire et les fiches en cours ignorées', () => {
    const summary = buildAttributionSummary({
      assignable: 1234,
      worked: 12,
      archived: 3,
      otherOwner: 0,
      targetName: 'Camille',
      reassignWorked: false,
    });
    expect(normalizeSpaces(summary.headline)).toBe(
      '1 234 prospects seront attribués à Camille.',
    );
    expect(summary.worked).toBe('12 fiches en cours seront ignorées.');
    expect(summary.archived).toBe('3 fiches archivées resteront hors du lot.');
    expect(summary.otherOwner).toBeNull();
  });

  it('parle du pool partagé quand la cible est « Personne »', () => {
    const summary = buildAttributionSummary({
      assignable: 1,
      worked: 0,
      archived: 0,
      otherOwner: 0,
      targetName: null,
      reassignWorked: false,
    });
    expect(summary.headline).toBe('1 prospect reviendra au pool partagé.');
    expect(summary.worked).toBe('Aucune fiche en cours ne sera ignorée.');
  });

  it('dit clairement quand les fiches en cours sont reprises', () => {
    const summary = buildAttributionSummary({
      assignable: 8,
      worked: 2,
      archived: 0,
      otherOwner: 4,
      targetName: 'Sam',
      reassignWorked: true,
    });
    expect(summary.worked).toBe('2 fiches en cours seront également réattribuées.');
    expect(summary.otherOwner).toBe(
      '4 fiches détenues par un autre commercial resteront protégées.',
    );
  });

  it('accorde les phrases au singulier', () => {
    const summary = buildAttributionSummary({
      assignable: 1,
      worked: 1,
      archived: 1,
      otherOwner: 1,
      targetName: null,
      reassignWorked: false,
    });
    expect(summary.headline).toBe('1 prospect reviendra au pool partagé.');
    expect(summary.worked).toBe('1 fiche en cours sera ignorée.');
    expect(summary.archived).toBe('1 fiche archivée restera hors du lot.');
    expect(summary.otherOwner).toBe(
      '1 fiche détenue par un autre commercial restera protégée.',
    );
  });
});

describe('A1 — fenêtre d’annulation', () => {
  it('affiche un compte à rebours mm:ss', () => {
    expect(formatUndoCountdown(5 * 60 * 1000)).toBe('5:00');
    expect(formatUndoCountdown(61_000)).toBe('1:01');
    expect(formatUndoCountdown(-1)).toBe('0:00');
  });
});
