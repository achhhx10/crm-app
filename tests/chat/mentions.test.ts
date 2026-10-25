import { describe, expect, it } from 'vitest';
import {
  applyMention,
  chatBadgeLabel,
  extractMentionIds,
  filterMentionCandidates,
  findMentionQuery,
  findMentionRanges,
  splitMentions,
  type MentionCandidate,
} from '../../src/components/chat/mentions';

/**
 * P2.1 — logique pure des mentions.
 *
 * Ces tests ne montent aucun composant : la règle qui décide « ceci est une
 * mention » doit être vérifiable sans DOM, car c'est elle qui détermine à la
 * fois la surbrillance affichée et les identifiants envoyés au serveur.
 */

const jean: MentionCandidate = { id: 1, name: 'Jean' };
const jeanDupont: MentionCandidate = { id: 2, name: 'Jean Dupont' };
const elodie: MentionCandidate = { id: 3, name: 'Élodie Martin' };
const bob: MentionCandidate = { id: 4, name: 'Bob' };

describe('findMentionQuery — détection sous le curseur', () => {
  it('détecte une requête simple et son point de départ', () => {
    const text = 'Bonjour @ali';
    expect(findMentionQuery(text, text.length)).toEqual({ start: 8, query: 'ali' });
  });

  it('accepte un @ juste après une parenthèse ou un crochet', () => {
    expect(findMentionQuery('(@ali', 5)).toEqual({ start: 1, query: 'ali' });
    expect(findMentionQuery('[@ali', 5)).toEqual({ start: 1, query: 'ali' });
  });

  it('ignore les adresses e-mail', () => {
    const text = 'contact@foo.ch';
    expect(findMentionQuery(text, text.length)).toBeNull();
  });

  it('ignore un @ qui n’est pas avant le curseur', () => {
    expect(findMentionQuery('Bonjour @ali', 3)).toBeNull();
  });

  it('ferme le picker après un espace (nom déjà choisi)', () => {
    expect(findMentionQuery('@Jean Dupont ', 13)).toBeNull();
  });

  it('refuse la ponctuation incompatible avec un nom', () => {
    expect(findMentionQuery('@ali!', 5)).toBeNull();
  });

  it('refuse un curseur invalide', () => {
    expect(findMentionQuery('@ali', Number.NaN)).toBeNull();
    expect(findMentionQuery('@ali', -1)).toBeNull();
  });
});

describe('filterMentionCandidates — tri et filtrage du picker', () => {
  it('ignore la casse et les accents', () => {
    const result = filterMentionCandidates([elodie, bob], 'elodie');
    expect(result.map((candidate) => candidate.id)).toEqual([3]);
  });

  it('classe les préfixes avant les occurrences internes', () => {
    const result = filterMentionCandidates(
      [jeanDupont, { id: 5, name: 'Dupont Marie' }],
      'dupont',
    );
    expect(result.map((candidate) => candidate.id)).toEqual([5, 2]);
  });

  it('trie alphabétiquement à rang égal et respecte la limite', () => {
    const result = filterMentionCandidates([jeanDupont, jean, bob], '', 2);
    expect(result).toHaveLength(2);
    expect(result.map((candidate) => candidate.id)).toEqual([4, 1]);
  });

  it('déduplique un identifiant présent deux fois', () => {
    const result = filterMentionCandidates([jean, { ...jean, name: 'Jean bis' }], 'jean');
    expect(result).toHaveLength(1);
  });

  it('retourne un tableau vide quand personne ne correspond', () => {
    expect(filterMentionCandidates([jean, bob], 'zzz')).toEqual([]);
  });
});

describe('findMentionRanges — occurrences réelles dans le texte', () => {
  it('préfère le nom le plus long', () => {
    const ranges = findMentionRanges('@Jean Dupont et @Jean', [jean, jeanDupont]);
    expect(ranges).toEqual([
      { start: 0, end: 12, id: 2 },
      { start: 16, end: 21, id: 1 },
    ]);
  });

  it('exige une frontière de mot après le nom', () => {
    expect(findMentionRanges('@Jeanne', [jean])).toEqual([]);
  });

  it('ignore les e-mails et les @@', () => {
    expect(findMentionRanges('contact@jean', [jean])).toEqual([]);
    expect(findMentionRanges('@@Jean', [jean])).toEqual([]);
  });

  it('compare sans accents ni casse', () => {
    expect(findMentionRanges('salut @elodie martin', [elodie])).toEqual([
      { start: 6, end: 20, id: 3 },
    ]);
  });
});

describe('extractMentionIds — contrat envoyé au serveur', () => {
  it('retourne des ids uniques dans l’ordre d’apparition', () => {
    expect(extractMentionIds('@Jean Dupont puis @Jean puis @Bob', [jean, jeanDupont, bob])).toEqual([
      2, 1, 4,
    ]);
  });

  it('ne retourne rien sans mention valide', () => {
    expect(extractMentionIds('bonjour tout le monde', [jean])).toEqual([]);
  });
});

describe('splitMentions — affichage sans HTML', () => {
  it('découpe le texte autour des mentions', () => {
    const segments = splitMentions('Salut @Jean Dupont !', [jean, jeanDupont]);
    expect(segments).toEqual([
      { text: 'Salut ', mentionId: null },
      { text: '@Jean Dupont', mentionId: 2 },
      { text: ' !', mentionId: null },
    ]);
  });

  it('retourne le texte intact quand aucune mention ne correspond', () => {
    expect(splitMentions('rien à signaler', [jean])).toEqual([
      { text: 'rien à signaler', mentionId: null },
    ]);
  });

  it('retourne un tableau vide pour un corps vide', () => {
    expect(splitMentions('', [jean])).toEqual([]);
  });
});

describe('applyMention — insertion dans le composeur', () => {
  it('remplace la requête et ajoute un espace en fin de texte', () => {
    const result = applyMention('Salut @ali', 10, { start: 6, query: 'ali' }, {
      id: 9,
      name: 'Alice',
    });
    expect(result).toEqual({ text: 'Salut @Alice ', caret: 13 });
  });

  it('n’ajoute pas de doublon d’espace devant la suite du texte', () => {
    const result = applyMention('Salut @ali merci', 10, { start: 6, query: 'ali' }, {
      id: 9,
      name: 'Alice',
    });
    expect(result).toEqual({ text: 'Salut @Alice merci', caret: 12 });
  });

  it('normalise les espaces du nom inséré', () => {
    const result = applyMention('@jea', 4, { start: 0, query: 'jea' }, {
      id: 2,
      name: '  Jean   Dupont  ',
    });
    expect(result.text).toBe('@Jean Dupont ');
  });
});

describe('chatBadgeLabel — compteur de navigation', () => {
  it('borne à 99+ et neutralise les valeurs invalides', () => {
    expect(chatBadgeLabel(0)).toBe('0');
    expect(chatBadgeLabel(5)).toBe('5');
    expect(chatBadgeLabel(100)).toBe('99+');
    expect(chatBadgeLabel(Number.NaN)).toBe('0');
    expect(chatBadgeLabel(-3)).toBe('0');
  });
});
