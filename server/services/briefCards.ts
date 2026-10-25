/**
 * CARTE DE BRIEF — projection structurée (E1.1).
 *
 * Un brief est écrit par l'admin comme un texte libre : un titre et un corps.
 * L'écran « Aujourd'hui » de l'agent, lui, a besoin de RUBRIQUES : objectif,
 * quoi faire, quand, qui, action attendue, accusé de lecture. Ce module fait
 * la traduction.
 *
 * Il est PUR : aucun import de base de données, aucun accès réseau. C'est
 * volontaire — la règle doit être testable seule, et le serveur ne doit pas
 * transformer un module de projection en dépendance de la base.
 *
 * CONVENTION DE RÉDACTION (optionnelle mais recommandée) :
 *
 *   Le corps peut porter des lignes « Libellé : valeur » :
 *
 *     Objectif : …          Quand : …          Action attendue : …
 *     Quoi faire : …        Qui : …
 *
 *   - les libellés sont reconnus sans tenir compte de la casse ni des accents ;
 *   - les séparateurs acceptés sont « : », « — », « – » et « - » ;
 *   - une valeur peut tenir sur plusieurs lignes : les lignes qui suivent
 *     sont ajoutées à la rubrique courante jusqu'au libellé suivant.
 *
 * ABSENCE DE LIBELLÉ : on ne devine pas. Le titre devient l'objectif, le corps
 * devient la consigne, et les rubriques non renseignées restent vides. Une
 * carte qui affiche « Non précisé » vaut mieux qu'une carte qui invente une
 * consigne que l'admin n'a jamais écrite.
 */

/** Rubriques reconnues dans le corps d'un brief. */
export type BriefSectionKey = 'objective' | 'action' | 'timing' | 'audience' | 'expected';

/** Priorités d'un brief — même vocabulaire que la contrainte SQL. */
export const BRIEF_PRIORITIES = ['normal', 'important', 'urgent'] as const;
export type BriefPriority = (typeof BRIEF_PRIORITIES)[number];

/**
 * Valeurs d'une rubrique, normalisées (chaîne trimée ou NULL).
 *
 * C'est la forme stockée dans `briefs.sections` ET la forme « effective »
 * renvoyée par les listes : pour un brief historique, le serveur la fabrique
 * à partir de `parseBriefSections(body)` ; pour un brief structuré, il lit la
 * colonne JSONB. Les deux chemins produisent donc exactement le même objet.
 */
export interface BriefSectionValues {
  objective: string | null;
  action: string | null;
  timing: string | null;
  audience: string | null;
  expected: string | null;
  /** Texte libre résiduel — affiché UNIQUEMENT comme note complémentaire. */
  note: string | null;
}

/** Entrée de publication : toutes les rubriques sont optionnelles. */
export type BriefSectionsInput = Partial<Omit<BriefSectionValues, 'note'>> & {
  note?: string | null;
};

/**
 * Rubriques effectives : les replis d'affichage sont déjà appliqués.
 * `objective`, `audience` et `expected` ne sont donc jamais NULL.
 */
export interface BriefEffectiveSections extends Omit<BriefSectionValues, 'objective' | 'audience' | 'expected'> {
  objective: string;
  audience: string;
  expected: string;
}

export interface BriefSections {
  /** Objectif — libellé explicite, sinon le titre du brief. */
  objective: string | null;
  /** Consigne — quoi faire. */
  action: string | null;
  /** Échéance — quand. */
  timing: string | null;
  /** Destinataire — qui est concerné. */
  audience: string | null;
  /** Action attendue de l'agent. */
  expected: string | null;
  /** Corps restant après retrait des lignes étiquetées. */
  remainder: string | null;
}

const EMPTY_SECTIONS: BriefSections = {
  objective: null,
  action: null,
  timing: null,
  audience: null,
  expected: null,
  remainder: null,
};

/**
 * Libellé normalisé → rubrique.
 *
 * La normalisation retire les accents et met en minuscules : « Action
 * attendue », « ACTION ATTENDUE » et « action  attendue » désignent la même
 * rubrique. Les espaces multiples sont réduits à un seul.
 */
const SECTION_LABELS: Record<string, BriefSectionKey> = {
  objectif: 'objective',
  'quoi faire': 'action',
  quand: 'timing',
  qui: 'audience',
  'action attendue': 'expected',
};

/** Séparateurs acceptés entre un libellé et sa valeur. */
const SEPARATORS = [':', '—', '–', '-'];

function normalizeLabel(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.。]+$/g, '')
    .trim();
}

/**
 * Cherche un libellé de rubrique en début de ligne.
 *
 * Le séparateur doit être le PREMIER de la ligne : sans cela, une phrase
 * ordinaire qui contient « : » deviendrait une rubrique vide.
 */
function matchSection(line: string): { key: BriefSectionKey; value: string } | null {
  for (const separator of SEPARATORS) {
    const index = line.indexOf(separator);
    if (index <= 0) continue;
    const key = SECTION_LABELS[normalizeLabel(line.slice(0, index))];
    if (!key) continue;
    return { key, value: line.slice(index + separator.length).trim() };
  }
  return null;
}

/**
 * Découpe un corps de brief en rubriques.
 *
 * Une ligne étiquetée démarre une rubrique ; les lignes suivantes la
 * complètent. Les lignes non étiquetées alimentent le « reste », qui sert de
 * consigne quand l'admin n'a écrit aucun libellé.
 */
export function parseBriefSections(body: string | null | undefined): BriefSections {
  if (!body || !body.trim()) return { ...EMPTY_SECTIONS };

  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const buckets: Record<BriefSectionKey, string[]> = {
    objective: [],
    action: [],
    timing: [],
    audience: [],
    expected: [],
  };
  const rest: string[] = [];
  let current: BriefSectionKey | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      // Une ligne vide termine la rubrique courante (les valeurs ne sont pas
      // recollées à la suite par accident).
      current = null;
      continue;
    }
    const matched = matchSection(line);
    if (matched) {
      current = matched.key;
      if (matched.value) buckets[current].push(matched.value);
      continue;
    }
    if (current) {
      buckets[current].push(line);
    } else {
      rest.push(line);
    }
  }

  const join = (values: string[]): string | null => {
    const text = values.join('\n').trim();
    return text ? text : null;
  };

  const remainder = join(rest);

  return {
    objective: join(buckets.objective),
    action: join(buckets.action),
    timing: join(buckets.timing),
    audience: join(buckets.audience),
    expected: join(buckets.expected),
    remainder,
  };
}

/** Libellés lisibles, dans l'ordre d'affichage de la carte. */
export const BRIEF_SECTION_LABELS: Array<{ key: BriefSectionKey; label: string }> = [
  { key: 'objective', label: 'Objectif' },
  { key: 'action', label: 'Quoi faire' },
  { key: 'timing', label: 'Quand' },
  { key: 'audience', label: 'Qui' },
  { key: 'expected', label: 'Action attendue' },
];

function trimOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Normalise les rubriques reçues de l'admin.
 *
 * Chaque valeur est trimée, une chaîne vide devient NULL, et `note` suit la
 * même règle. Cette fonction ne décide PAS si le brief est valide : voir
 * `hasBriefSectionContent`.
 */
export function normalizeBriefSections(
  input: BriefSectionsInput | null | undefined,
): BriefSectionValues {
  return {
    objective: trimOrNull(input?.objective),
    action: trimOrNull(input?.action),
    timing: trimOrNull(input?.timing),
    audience: trimOrNull(input?.audience),
    expected: trimOrNull(input?.expected),
    note: trimOrNull(input?.note),
  };
}

/**
 * Au moins une des CINQ rubriques doit être renseignée.
 *
 * La note complémentaire ne suffit pas : un brief réduit à une note serait un
 * brief sans consigne. C'est la règle de validation côté serveur.
 */
export function hasBriefSectionContent(sections: BriefSectionValues): boolean {
  return BRIEF_SECTION_LABELS.some(({ key }) => {
    const value = sections[key];
    return typeof value === 'string' && value.trim().length > 0;
  });
}

/**
 * Fabrique le corps lisible d'un brief structuré.
 *
 * Ce corps est stocké dans `briefs.body` pour les consommateurs historiques
 * (digest, notification, anciens écrans). Les lignes étiquetées sont
 * exactement celles que `parseBriefSections` reconnaît, donc un ancien lecteur
 * retrouve les mêmes rubriques ; la note éventuelle est ajoutée en fin, sans
 * libellé réservé.
 */
export function composeBriefBody(sections: BriefSectionValues): string {
  const lines: string[] = [];
  for (const { key, label } of BRIEF_SECTION_LABELS) {
    const value = sections[key];
    if (value) lines.push(`${label} : ${value}`);
  }
  if (sections.note) {
    if (lines.length > 0) lines.push('');
    lines.push(sections.note);
  }
  return lines.join('\n');
}

/**
 * Rubriques EFFECTIVES d'un brief, quel que soit son âge.
 *
 * - `sections` non NULL → brief structuré : on lit la colonne et on applique
 *   les replis d'affichage (objectif = titre, qui = Vous/L'équipe…) ;
 * - `sections` NULL → brief historique : on parse `body`, la consigne restante
 *   devient « Quoi faire », et un reste APRÈS une rubrique « Quoi faire » est
 *   une note complémentaire — jamais un second corps.
 */
export function resolveBriefSections(input: {
  title: string;
  body: string | null | undefined;
  sections?: BriefSectionsInput | null;
  targetCount?: number;
}): BriefEffectiveSections {
  const audienceFallback = (input.targetCount ?? 0) > 1 ? "L'équipe" : 'Vous';

  if (input.sections) {
    const sections = normalizeBriefSections(input.sections);
    return {
      objective: sections.objective ?? input.title,
      action: sections.action,
      timing: sections.timing,
      audience: sections.audience ?? audienceFallback,
      expected: sections.expected ?? 'Confirmer la lecture du brief',
      note: sections.note,
    };
  }

  const parsed = parseBriefSections(input.body);
  return {
    objective: parsed.objective ?? input.title,
    action: parsed.action ?? parsed.remainder,
    timing: parsed.timing,
    audience: parsed.audience ?? audienceFallback,
    expected: parsed.expected ?? 'Confirmer la lecture du brief',
    note: parsed.action ? parsed.remainder : null,
  };
}

/** Vrai si `expiresAt` est dans le passé (ou maintenant). */
export function isBriefExpired(
  expiresAt: Date | string | null | undefined,
  now: Date | string = new Date(),
): boolean {
  if (!expiresAt) return false;
  const date = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return false;
  const reference = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(reference.getTime())) return false;
  return date.getTime() <= reference.getTime();
}

/** Priorité sûre : une valeur inconnue retombe sur « normal ». */
export function normalizeBriefPriority(value: string | null | undefined): BriefPriority {
  return value === 'important' || value === 'urgent' ? value : 'normal';
}

export interface BriefCardInput {
  id: number;
  title: string;
  body: string | null;
  /** Rubriques stockées (Briefs 2.0) ; NULL/absent → parse du corps legacy. */
  sections?: BriefSectionsInput | null;
  /** Priorité — normal par défaut. */
  priority?: BriefPriority | string | null;
  /** Expiration — NULL = jamais. */
  expiresAt?: Date | string | null;
  /** Horloge de référence (tests) — défaut : maintenant. */
  now?: Date | string;
  /** Date de publication (timestamp ou ISO). */
  publishedAt: Date | string | null;
  /** Auteur du brief (l'admin qui l'a publié). */
  publishedBy: string | null;
  /** L'agent a-t-il acquitté ce brief ? */
  acked: boolean;
  /** Date de l'acquittement de l'agent, si elle existe. */
  ackedAt: Date | string | null;
  /**
   * Nombre de destinataires du brief.
   *
   * Sert UNIQUEMENT à choisir entre « Vous » et « L'équipe » : un agent ne
   * doit jamais apprendre le nombre de collègues concernés par un brief.
   */
  targetCount: number;
}

export interface BriefCard {
  id: number;
  title: string;
  /** Objectif de la journée. */
  objective: string;
  /** Consigne : quoi faire. */
  action: string | null;
  /** Échéance : quand. */
  timing: string | null;
  /** Destinataire : qui est concerné. */
  audience: string;
  /** Action attendue de l'agent. */
  expected: string;
  /**
   * Note complémentaire résiduelle.
   *
   * Présente seulement si l'admin a écrit un texte libre EN PLUS des rubriques
   * (ou si un brief historique mêle rubriques et paragraphe libre). L'écran
   * l'affiche à part, jamais comme un second corps de brief.
   */
  note: string | null;
  /** Rubriques effectives, dans l'ordre d'affichage. */
  sections: BriefEffectiveSections;
  /** Priorité normalisée. */
  priority: BriefPriority;
  /** Expiration ISO, ou NULL. */
  expiresAt: string | null;
  /** Vrai si l'expiration est atteinte — le brief reste lisible/acquittable. */
  expired: boolean;
  /** Texte d'origine, conservé pour compatibilité — JAMAIS rendu sous les rubriques. */
  body: string | null;
  publishedAt: string | null;
  publishedBy: string | null;
  /** Accusé de lecture de l'agent. */
  acked: boolean;
  ackedAt: string | null;
  /** Lien profond vers le brief. */
  link: string;
}

function toIso(value: Date | string | null): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Construit la carte d'un brief.
 *
 * Règles de repli, toutes explicites :
 *   - objectif  → le libellé « Objectif », sinon le TITRE du brief ;
 *   - consigne  → le libellé « Quoi faire », sinon le corps restant ;
 *   - quand     → le libellé « Quand », sinon `null` (la carte dira « Non précisé ») ;
 *   - qui       → le libellé « Qui », sinon « Vous » (brief individuel) ou
 *                  « L'équipe » (brief collectif) — jamais le nom d'un pair ;
 *   - action attendue → le libellé « Action attendue », sinon la confirmation
 *                  de lecture, qui est la seule action que l'application
 *                  propose sur un brief.
 */
export function buildBriefCard(input: BriefCardInput): BriefCard {
  const sections = resolveBriefSections({
    title: input.title,
    body: input.body,
    sections: input.sections,
    targetCount: input.targetCount,
  });
  const expiresAt = toIso(input.expiresAt ?? null);

  return {
    id: input.id,
    title: input.title,
    objective: sections.objective,
    action: sections.action,
    timing: sections.timing,
    audience: sections.audience,
    expected: sections.expected,
    note: sections.note,
    sections,
    priority: normalizeBriefPriority(input.priority),
    expiresAt,
    expired: isBriefExpired(expiresAt, input.now),
    body: input.body,
    publishedAt: toIso(input.publishedAt),
    publishedBy: input.publishedBy,
    acked: input.acked,
    ackedAt: toIso(input.ackedAt),
    link: `/today?brief=${input.id}`,
  };
}
