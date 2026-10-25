import { describe, expect, it } from 'vitest';
import {
  MAX_CONTEXTUAL_OBJECTIONS,
  renderScriptBody,
  selectScripts,
  type SelectableScript,
} from '../../src/pages/phoning/scriptSelection';

/**
 * Règles de sélection du panneau de script (poste d'appel).
 *
 * Aucune dépendance React, réseau ou base : ces tests figent les décisions
 * qui, sinon, seraient enfouies dans le JSX et vérifiées seulement à l'œil.
 */

const script = (overrides: Partial<SelectableScript>): SelectableScript => ({
  id: overrides.id ?? 1,
  language: 'fr',
  kind: 'appel',
  title: 'Script',
  body: 'Corps',
  position: 1,
  stage: null,
  objection: null,
  active: true,
  ...overrides,
});

describe('selectScripts — ouverture et stade', () => {
  it('choisit l’ouverture par position parmi les stades compatibles', () => {
    const selection = selectScripts(
      [
        script({ id: 1, title: 'Générique', stage: null, position: 6 }),
        script({ id: 2, title: 'Contacté', stage: 'contacte', position: 5 }),
        script({ id: 3, title: 'Signé', stage: 'signe', position: 0 }),
      ],
      { stage: 'contacte' },
      {},
      'fr',
    );

    // « Signé » est plus prioritaire en position mais vise un AUTRE stade : il
    // est écarté. Entre le générique et celui du stade courant, l'ordre
    // éditorial (position) tranche — règle du cahier des charges.
    expect(selection.opener?.title).toBe('Contacté');
  });

  it('ne propose jamais un script tagué sur un autre stade', () => {
    const selection = selectScripts(
      [
        script({ id: 1, title: 'Générique', stage: null, position: 6 }),
        script({ id: 2, title: 'Signé', stage: 'signe', position: 0 }),
      ],
      { stage: 'contacte' },
    );
    expect(selection.opener?.title).toBe('Générique');
  });

  it('retombe sur l’ouverture générique quand aucun script ne cible le stade', () => {
    const selection = selectScripts(
      [
        script({ id: 1, title: 'Générique', stage: null, position: 3 }),
        script({ id: 2, title: 'Identifié', stage: 'identifie', position: 1 }),
      ],
      { stage: 'rdv_programme' },
    );
    expect(selection.opener?.title).toBe('Générique');
  });

  it('départage deux scripts du même stade par position puis id', () => {
    const selection = selectScripts(
      [
        script({ id: 9, title: 'Deuxième', stage: 'contacte', position: 4 }),
        script({ id: 4, title: 'Premier', stage: 'contacte', position: 4 }),
        script({ id: 1, title: 'Avant', stage: 'contacte', position: 0 }),
      ],
      { stage: 'contacte' },
    );
    expect(selection.opener?.title).toBe('Avant');

    const tied = selectScripts(
      [
        script({ id: 9, title: 'Id 9', stage: 'contacte', position: 4 }),
        script({ id: 4, title: 'Id 4', stage: 'contacte', position: 4 }),
      ],
      { stage: 'contacte' },
    );
    expect(tied.opener?.title).toBe('Id 4');
  });

  it('ignore les scripts inactifs', () => {
    const selection = selectScripts(
      [
        script({ id: 1, title: 'Inactif', position: 0, active: false }),
        script({ id: 2, title: 'Actif', position: 9, active: true }),
      ],
      {},
    );
    expect(selection.opener?.title).toBe('Actif');
  });

  it('ne renvoie rien quand la base est vide (le panneau garde son fallback)', () => {
    const selection = selectScripts([], { stage: 'contacte' });
    expect(selection.opener).toBeNull();
    expect(selection.objections).toEqual([]);
    expect(selection.relance).toBeNull();
    expect(selection.rdv).toBeNull();
  });
});

describe('selectScripts — langue', () => {
  it('sert la langue du prospect en priorité', () => {
    const selection = selectScripts(
      [
        script({ id: 1, language: 'fr', title: 'FR' }),
        script({ id: 2, language: 'de', title: 'DE' }),
      ],
      { language: 'de', stage: null },
      {},
      'de',
    );
    expect(selection.language).toBe('de');
    expect(selection.languageFallback).toBe(false);
    expect(selection.opener?.title).toBe('DE');
  });

  it('retombe sur le français quand la langue demandée n’a aucun script', () => {
    const selection = selectScripts(
      [script({ id: 1, language: 'fr', title: 'FR' })],
      { language: 'it', stage: null },
    );
    expect(selection.language).toBe('fr');
    expect(selection.languageFallback).toBe(true);
    expect(selection.opener?.title).toBe('FR');
  });

  it('utilise la langue du contact si aucune langue n’est passée', () => {
    const selection = selectScripts(
      [
        script({ id: 1, language: 'fr', title: 'FR' }),
        script({ id: 2, language: 'it', title: 'IT' }),
      ],
      { language: 'it' },
    );
    expect(selection.opener?.title).toBe('IT');
  });

  it('normalise la casse et les espaces de la langue', () => {
    const selection = selectScripts([script({ id: 1, language: 'FR', title: 'FR' })], {}, {}, ' fr ');
    expect(selection.opener?.title).toBe('FR');
  });
});

describe('selectScripts — objections', () => {
  const objections = [
    script({ id: 1, kind: 'objection', title: 'Trop cher', objection: 'trop_cher', position: 1 }),
    script({ id: 2, kind: 'objection', title: 'Pas le temps', objection: 'pas_de_temps', position: 2 }),
    script({ id: 3, kind: 'objection', title: 'Déjà équipé', objection: 'deja_equippe', position: 3 }),
    script({ id: 4, kind: 'objection', title: 'Associé', objection: 'faut_en_parler', position: 4 }),
  ];

  it('place l’objection en cours de saisie en tête, puis suit la position', () => {
    const selection = selectScripts(objections, {}, { objection: 'faut_en_parler' });
    expect(selection.objections.map((item) => item.title)).toEqual([
      'Associé',
      'Trop cher',
      'Pas le temps',
    ]);
  });

  it('plafonne à trois objections', () => {
    const selection = selectScripts(objections, {}, {});
    expect(selection.objections).toHaveLength(MAX_CONTEXTUAL_OBJECTIONS);
    expect(selection.objections.map((item) => item.title)).toEqual([
      'Trop cher',
      'Pas le temps',
      'Déjà équipé',
    ]);
  });

  it('ne remonte pas une objection absente quand le compte rendu n’en porte pas', () => {
    const selection = selectScripts(objections, {}, { objection: null });
    expect(selection.objections[0].title).toBe('Trop cher');
  });
});

describe('selectScripts — relance et RDV', () => {
  const pool = [
    script({ id: 1, kind: 'relance', title: 'Relance', position: 8 }),
    script({ id: 2, kind: 'rdv', title: 'RDV', position: 9 }),
  ];

  it('affiche la relance seulement quand une suite existe', () => {
    expect(selectScripts(pool, {}, {}).relance).toBeNull();
    expect(selectScripts(pool, { nextStepAt: '2026-10-25T09:00:00Z' }, {}).relance?.title).toBe('Relance');
    expect(selectScripts(pool, {}, { nextStep: 'Rappeler jeudi' }).relance?.title).toBe('Relance');
  });

  it('affiche le script de RDV pour les dispositions positives', () => {
    expect(selectScripts(pool, {}, { disposition: 'rdv_obtenu' }).rdv?.title).toBe('RDV');
    expect(selectScripts(pool, {}, { disposition: 'interesse' }).rdv?.title).toBe('RDV');
    expect(selectScripts(pool, {}, { disposition: 'pas_interesse' }).rdv).toBeNull();
    expect(selectScripts(pool, {}, {}).rdv).toBeNull();
  });
});

describe('renderScriptBody', () => {
  it('remplace les quatre placeholders avec la fiche et l’utilisateur', () => {
    const rendered = renderScriptBody(
      'Bonjour {entreprise} à {ville}, secteur {activite}. Je suis {votre nom}.',
      {
        contact: { businessName: 'Menuiserie Alpha', city: 'Sion', activity: 'menuiserie' },
        userName: 'Alice',
      },
    );
    expect(rendered).toBe('Bonjour Menuiserie Alpha à Sion, secteur menuiserie. Je suis Alice.');
  });

  it('remplace aussi {agence} des seeds historiques', () => {
    expect(renderScriptBody('Je suis {votre nom} de {agence}.', { userName: 'Bob' })).toBe(
      'Je suis Bob de notre agence.',
    );
  });

  it('utilise un libellé neutre quand la fiche est incomplète', () => {
    expect(renderScriptBody('{entreprise} — {ville} — {activite} — {votre nom}')).toBe(
      'votre entreprise — votre ville — votre activité — votre interlocuteur',
    );
  });

  it('est insensible à la casse des placeholders', () => {
    expect(renderScriptBody('{ENTREPRISE}', { contact: { businessName: 'Alpha' } })).toBe('Alpha');
  });

  it('laisse intact un texte sans placeholder', () => {
    expect(renderScriptBody('Bonjour, je vous écoute.')).toBe('Bonjour, je vous écoute.');
  });
});
