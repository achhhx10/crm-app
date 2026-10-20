/**
 * Mentions `@` du chat — logique PURE, sans React ni DOM.
 *
 * Pourquoi un module séparé : trois écrans consomment la même règle (curseur
 * d'autocomplétion, insertion dans le composeur, résolution des ids envoyés au
 * serveur). Si chacun découpait les noms à sa façon, `@Jean Dupont` pourrait
 * désigner Jean chez l'un et « Jean Dupont » chez l'autre. Une seule
 * implémentation, testée sans navigateur, garantit que le texte affiché et le
 * tableau `mentions` envoyé à l'API décrivent la même chose.
 */

export interface MentionCandidate {
  id: number;
  name: string;
  role?: string | null;
}

export interface MentionQuery {
  /** Index du `@` dans le texte. */
  start: number;
  /** Texte saisi après le `@` (peut contenir des espaces pour les noms). */
  query: string;
}

export interface MentionRange {
  start: number;
  end: number;
  id: number;
}

/** Minuscules sans accents : « Élodie » et « elodie » se comparent. */
function normalize(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Caractères autorisés entre `@` et la fin de la requête. */
const QUERY_CHARS = /^[\p{L}\p{N} .'’_-]*$/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Requête de mention SOUS LE CURSEUR, ou null.
 *
 * On refuse :
 *   - un `@` collé à un mot (`foo@bar.ch`) : c'est une adresse, pas une mention ;
 *   - une requête qui se termine par un espace : le nom est choisi, le picker
 *     doit se fermer (`@Jean Dupont `) ;
 *   - les caractères de ponctuation qui ne peuvent pas figurer dans un nom.
 */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  if (!Number.isInteger(caret) || caret < 0) return null;
  const end = Math.min(caret, text.length);
  const before = text.slice(0, end);
  const start = before.lastIndexOf('@');
  if (start === -1) return null;
  if (start > 0 && !/[\s([{]/.test(before[start - 1])) return null;

  const query = before.slice(start + 1);
  if (query.length > 60) return null;
  if (!QUERY_CHARS.test(query)) return null;
  if (/\s$/.test(query)) return null;
  return { start, query };
}

/**
 * Candidats triés : préfixe d'abord, puis occurrence interne, puis ordre
 * alphabétique. La comparaison ignore accents et casse.
 */
export function filterMentionCandidates(
  candidates: MentionCandidate[],
  query: string,
  limit = 6,
): MentionCandidate[] {
  const needle = normalize(query.trim());
  const seen = new Set<number>();
  const scored: Array<{ candidate: MentionCandidate; rank: number; index: number }> = [];

  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const name = normalize(candidate.name);
    const index = needle.length === 0 ? 0 : name.indexOf(needle);
    if (needle.length > 0 && index === -1) continue;
    scored.push({ candidate, rank: index === 0 ? 0 : 1, index });
  }

  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.index - b.index ||
      a.candidate.name.localeCompare(b.candidate.name, 'fr'),
  );
  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.candidate);
}

/**
 * Occurrences réelles de mentions dans un texte.
 *
 * Les noms les plus longs sont testés en premier : dans « @Jean Dupont »,
 * « Jean Dupont » doit gagner sur un éventuel homonyme « Jean ». Une plage déjà
 * consommée n'est jamais réutilisée, ce qui interdit aussi `@@`.
 */
export function findMentionRanges(
  text: string,
  candidates: MentionCandidate[],
): MentionRange[] {
  const sorted = [...candidates].sort((a, b) => b.name.length - a.name.length);
  const taken = new Array<boolean>(text.length).fill(false);
  const ranges: MentionRange[] = [];

  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '@' || taken[index]) continue;
    if (index > 0 && !/[\s([{]/.test(text[index - 1])) continue;

    for (const candidate of sorted) {
      const name = candidate.name.trim();
      if (!name) continue;
      const end = index + 1 + name.length;
      if (end > text.length) continue;
      if (taken.slice(index + 1, end).some(Boolean)) continue;

      const typed = text.slice(index + 1, end);
      if (normalize(typed) !== normalize(name)) continue;
      const next = text[end];
      if (next && WORD_CHAR.test(next)) continue;

      ranges.push({ start: index, end, id: candidate.id });
      for (let cursor = index; cursor < end; cursor += 1) taken[cursor] = true;
      break;
    }
  }

  return ranges.sort((a, b) => a.start - b.start);
}

/** Ids uniques mentionnés dans le texte, dans l'ordre d'apparition. */
export function extractMentionIds(text: string, candidates: MentionCandidate[]): number[] {
  const ids: number[] = [];
  for (const range of findMentionRanges(text, candidates)) {
    if (!ids.includes(range.id)) ids.push(range.id);
  }
  return ids;
}

/** Segment de texte : une mention (id non nul) ou du texte ordinaire. */
export interface MentionSegment {
  text: string;
  mentionId: number | null;
}

/**
 * Découpe le corps d'un message pour l'affichage : les mentions sont rendues
 * en surbrillance sans interpréter de HTML (le corps reste du texte).
 */
export function splitMentions(text: string, candidates: MentionCandidate[]): MentionSegment[] {
  const ranges = findMentionRanges(text, candidates);
  if (ranges.length === 0) return text ? [{ text, mentionId: null }] : [];

  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      segments.push({ text: text.slice(cursor, range.start), mentionId: null });
    }
    segments.push({ text: text.slice(range.start, range.end), mentionId: range.id });
    cursor = range.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mentionId: null });
  return segments;
}

/**
 * Insère le nom choisi à la place de la requête en cours.
 * Retourne le texte et la nouvelle position du curseur.
 */
export function applyMention(
  text: string,
  caret: number,
  query: MentionQuery,
  candidate: MentionCandidate,
): { text: string; caret: number } {
  const label = candidate.name.replace(/\s+/g, ' ').trim();
  const after = text.slice(Math.max(caret, query.start));
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `@${label}${needsSpace ? ' ' : ''}`;
  return {
    text: text.slice(0, query.start) + inserted + after,
    caret: query.start + inserted.length,
  };
}

/** Compteur de badge : au-delà de 99, l'exactitude n'apporte plus rien. */
export function chatBadgeLabel(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return safe > 99 ? '99+' : String(safe);
}
