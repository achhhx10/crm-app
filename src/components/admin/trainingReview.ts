import type {
  TrainingV2AdminMarketApproval,
  TrainingV2AdminProgram,
  TrainingV2AdminPublication,
  TrainingV2ReviewItem,
} from '../../lib/api';

/**
 * ============================================================================
 * FORMATION V2 — VOCABULAIRE ET RÈGLES DE LA CONSOLE DE REVUE
 * ============================================================================
 *
 * Ce module ne contient que des fonctions pures : libellés français, calculs
 * de ce qui manque avant publication et lecture prudente des notes de revue.
 *
 * Il ne connaît AUCUN corrigé. Les seules données de correction existantes
 * (`training_scoring_keys`) ne sont jamais transmises à la console ; rien ici
 * ne les reconstitue.
 */

export const TRAINING_LOCALES = ['fr-CH', 'fr-FR', 'de-DE'] as const;
export const TRAINING_MARKETS = ['CH', 'FR', 'DE'] as const;

export type TrainingLocale = (typeof TRAINING_LOCALES)[number];
export type TrainingMarket = (typeof TRAINING_MARKETS)[number];

export const PROGRAM_STATUSES = ['draft', 'review', 'published', 'archived'] as const;
export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export const MARKET_STATUSES = ['needs_review', 'approved', 'rejected'] as const;

export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export type MarketStatus = (typeof MARKET_STATUSES)[number];

/* ========================================================================== *
 * LIBELLÉS
 * ========================================================================== */

const LOCALE_LABELS: Record<string, string> = {
  'fr-CH': 'Français (Suisse)',
  'fr-FR': 'Français (France)',
  'de-DE': 'Allemand (Allemagne)',
};

const MARKET_LABELS: Record<string, string> = {
  CH: 'Suisse',
  FR: 'France',
  DE: 'Allemagne',
};

const PROGRAM_STATUS_LABELS: Record<string, string> = {
  draft: 'Brouillon',
  review: 'En revue',
  published: 'Publié',
  archived: 'Archivé',
};

const REVIEW_STATUS_LABELS: Record<string, string> = {
  pending: 'En attente',
  approved: 'Approuvée',
  rejected: 'Rejetée',
};

const MARKET_STATUS_LABELS: Record<string, string> = {
  needs_review: 'En attente de revue',
  approved: 'Approuvé',
  rejected: 'Rejeté',
};

const REVIEW_ITEM_LABELS: Record<string, string> = {
  quiz: 'QCM',
  open: 'Question ouverte',
  decision: 'Cas décisionnel',
  simulation: 'Simulation',
  final: 'Examen final',
};

/**
 * Préfixe de référence des entrées qui portent sur un MODULE.
 *
 * Le CHECK de `training_review_queue.item_type` n'autorise pas « module » et
 * l'import écrit ces entrées en `item_type = 'quiz'`. Le type « module » est
 * donc DÉRIVÉ de la référence, jamais stocké ni envoyé à l'API.
 */
export const MODULE_REVIEW_REF_PREFIX = 'module:';

/** Valeur de filtre dédiée aux modules (dérivée, hors contrat serveur). */
export const MODULE_REVIEW_KIND = 'module';

const MODULE_REVIEW_LABEL = 'Module';

const ASSESSMENT_LABELS: Record<string, string> = {
  quiz: 'QCM',
  open: 'Réponse ouverte',
  decision: 'Cas décisionnel',
  simulation: 'Simulation',
  final: 'Examen final',
};

export function localeLabel(locale: string | null | undefined): string {
  if (!locale) return 'Locale inconnue';
  return LOCALE_LABELS[locale] ?? locale;
}

export function marketLabel(market: string | null | undefined): string {
  if (!market) return 'Marché inconnu';
  return MARKET_LABELS[market] ?? market;
}

export function programStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Statut inconnu';
  return PROGRAM_STATUS_LABELS[status] ?? status;
}

export function reviewStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Statut inconnu';
  return REVIEW_STATUS_LABELS[status] ?? status;
}

export function marketStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Non approuvé';
  return MARKET_STATUS_LABELS[status] ?? status;
}

export function reviewItemTypeLabel(itemType: string | null | undefined): string {
  if (!itemType) return 'Élément de revue';
  return REVIEW_ITEM_LABELS[itemType] ?? itemType;
}

/** Libellé d'un type dérivé (valeur de filtre « module » ou item_type serveur). */
export function reviewKindLabel(kind: string | null | undefined): string {
  if (kind === MODULE_REVIEW_KIND) return MODULE_REVIEW_LABEL;
  return reviewItemTypeLabel(kind);
}

export function assessmentTypeLabel(type: string | null | undefined): string {
  if (!type) return 'Évaluation';
  return ASSESSMENT_LABELS[type] ?? type;
}

export function programStatusVariant(
  status: string,
): 'success' | 'secondary' | 'warning' | 'destructive' | 'outline' {
  switch (status) {
    case 'published':
      return 'success';
    case 'review':
      return 'warning';
    case 'draft':
      return 'secondary';
    case 'archived':
      return 'outline';
    default:
      return 'outline';
  }
}

export function reviewStatusVariant(
  status: string,
): 'success' | 'secondary' | 'warning' | 'destructive' | 'outline' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'pending':
      return 'warning';
    case 'rejected':
      return 'destructive';
    default:
      return 'outline';
  }
}

export function marketStatusVariant(
  status: string | null | undefined,
): 'success' | 'secondary' | 'warning' | 'destructive' | 'outline' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'needs_review':
      return 'warning';
    case 'rejected':
      return 'destructive';
    default:
      return 'outline';
  }
}

/* ========================================================================== *
 * FORMATAGE — null reste « indisponible », jamais zéro
 * ========================================================================== */

const dateFmt = new Intl.DateTimeFormat('fr-CH', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

const dateTimeFmt = new Intl.DateTimeFormat('fr-CH', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateFmt.format(date);
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateTimeFmt.format(date);
}

/** Un taux déjà exprimé en pourcentage (0-100) par le serveur. */
export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(value)} %`;
}

/**
 * Un compteur nullable.
 *
 * `null` signifie « la donnée n'a pas pu être lue ». On affiche alors « — ».
 * Afficher 0 ferait croire à un résultat mesuré, ce que la console ne peut pas
 * prouver.
 */
export function displayCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('fr-CH').format(value);
}

/* ========================================================================== *
 * CE QUI MANQUE AVANT PUBLICATION
 * ========================================================================== */

export interface PublicationBlocker {
  code: string;
  label: string;
  count?: number;
}

/**
 * Pré-contrôle de publication calculé à partir de la liste des programmes.
 *
 * Le serveur reste l'autorité : `collectPublicationBlockers` vérifie en plus,
 * module par module, la présence d'une leçon, d'un QCM et de clés de
 * correction. Ces informations ne sont pas exposées à la console ; on ne les
 * invente pas. Les contrôles ci-dessous sont donc ceux qui sont PROUVABLES
 * avec les champs reçus — ils ne remplacent pas le refus serveur.
 */
export function publicationBlockers(
  program: TrainingV2AdminProgram | null | undefined,
): PublicationBlocker[] {
  if (!program) {
    return [{ code: 'program_missing', label: 'Aucun programme sélectionné.' }];
  }

  const blockers: PublicationBlocker[] = [];

  if (program.status === 'published') {
    return [{ code: 'already_published', label: 'Ce programme est déjà publié.' }];
  }
  if (program.status === 'archived') {
    return [
      {
        code: 'archived',
        label: 'Un programme archivé ne se republie pas directement : importez une nouvelle version.',
      },
    ];
  }
  if (program.status !== 'draft' && program.status !== 'review') {
    blockers.push({
      code: 'status_unknown',
      label: `Le statut « ${program.status} » ne permet pas la publication.`,
    });
  }

  const reviewTotal = program.reviewsPending + program.reviewsApproved + program.reviewsRejected;
  if (reviewTotal === 0) {
    blockers.push({
      code: 'review_queue_empty',
      label: 'Aucune entrée de revue : le contenu n’a pas encore été relu.',
    });
  } else {
    if (program.reviewsPending > 0) {
      blockers.push({
        code: 'review_pending',
        label: 'Des entrées de revue sont encore en attente.',
        count: program.reviewsPending,
      });
    }
    if (program.reviewsRejected > 0) {
      blockers.push({
        code: 'review_rejected',
        label: 'Des entrées de revue ont été rejetées.',
        count: program.reviewsRejected,
      });
    }
  }

  if (!program.market) {
    blockers.push({
      code: 'market_unknown',
      label: 'Le programme ne déclare aucun marché.',
    });
  } else if (!program.marketStatus) {
    blockers.push({
      code: 'market_approval_missing',
      label: `Aucune approbation marché ${marketLabel(program.market)} / ${localeLabel(program.locale)}.`,
    });
  } else if (program.marketStatus !== 'approved') {
    blockers.push({
      code: 'market_not_approved',
      label: `L’approbation marché ${marketLabel(program.market)} / ${localeLabel(program.locale)} n’est pas approuvée (${marketStatusLabel(program.marketStatus)}).`,
    });
  }

  if (program.modules === 0) {
    blockers.push({ code: 'content_empty', label: 'Le programme ne contient aucun module.' });
  }
  if (program.modules > 0 && program.lessons === 0) {
    blockers.push({ code: 'content_lessons_missing', label: 'Le programme ne contient aucune leçon.' });
  }
  if (program.modules > 0 && program.quizzes === 0) {
    blockers.push({ code: 'content_quiz_missing', label: 'Le programme ne contient aucun QCM.' });
  }
  if (program.exams === 0) {
    blockers.push({ code: 'content_exam_missing', label: 'Aucun examen final n’est importé.' });
  }
  if (program.openAnswers === 0) {
    blockers.push({ code: 'content_open_missing', label: 'Aucune question ouverte n’est importée.' });
  }
  if (program.decisionCases === 0) {
    blockers.push({ code: 'content_decision_missing', label: 'Aucun cas décisionnel n’est importé.' });
  }
  if (program.simulations === 0) {
    blockers.push({ code: 'content_simulation_missing', label: 'Aucune simulation n’est importée.' });
  }

  return blockers;
}

export function canPublish(program: TrainingV2AdminProgram | null | undefined): boolean {
  return publicationBlockers(program).length === 0;
}

/* ========================================================================== *
 * REVUE — CONTEXTE LISIBLE SANS CORRIGÉ
 * ========================================================================== */

/** Clé de module (`M00`…) d'une entrée `module:<KEY>`, sinon `null`. */
export function moduleKeyFromReviewItem(
  item: Pick<TrainingV2ReviewItem, 'itemRef'> | null | undefined,
): string | null {
  const ref = item?.itemRef?.trim() ?? '';
  if (!ref.toLowerCase().startsWith(MODULE_REVIEW_REF_PREFIX)) return null;
  const key = ref.slice(MODULE_REVIEW_REF_PREFIX.length).trim();
  return key.length > 0 ? key : null;
}

/**
 * Une entrée de revue porte-t-elle sur un module ?
 *
 * Détection par référence uniquement : `item_type` reste celui du contrat
 * serveur (`quiz`) et n'est jamais réécrit par cette console.
 */
export function isModuleReviewItem(
  item: Pick<TrainingV2ReviewItem, 'itemRef'> | null | undefined,
): boolean {
  return moduleKeyFromReviewItem(item) !== null;
}

/**
 * Type AFFICHABLE d'une entrée : « module » quand la référence le prouve,
 * sinon l'`item_type` transmis par le serveur.
 */
export function reviewItemKind(
  item: Pick<TrainingV2ReviewItem, 'itemType' | 'itemRef'> | null | undefined,
): string {
  if (item && isModuleReviewItem(item)) return MODULE_REVIEW_KIND;
  return item?.itemType ?? '';
}

/** Libellé d'une entrée de revue : « Module » pour `module:<KEY>`. */
export function reviewItemKindLabel(
  item: Pick<TrainingV2ReviewItem, 'itemType' | 'itemRef'> | null | undefined,
): string {
  return reviewKindLabel(reviewItemKind(item));
}

/**
 * Filtre de la file de revue (programme + type dérivé).
 *
 * Fonction pure pour que le filtrage « Modules » soit prouvable sans navigateur.
 */
export function filterReviewItems(
  items: TrainingV2ReviewItem[] | null | undefined,
  filter: { programId?: string; kind?: string } = {},
): TrainingV2ReviewItem[] {
  const programId = filter.programId ?? 'all';
  const kind = filter.kind ?? 'all';
  return (items ?? []).filter((item) => {
    if (programId !== 'all' && String(item.programId) !== programId) return false;
    if (kind !== 'all' && reviewItemKind(item) !== kind) return false;
    return true;
  });
}

export interface ReviewContext {
  /** Énoncé ou intitulé importé (jamais une réponse). */
  question: string | null;
  /** Titre du module quand l'entrée porte sur un module. */
  moduleTitle: string | null;
  /** Note de l'import ou décision de l'admin. */
  note: string | null;
}

/**
 * Les notes d'import sont des JSON de traçabilité (portée, question, module).
 * On extrait uniquement des intitulés destinés à la relecture. En cas de JSON
 * inattendu, on retombe sur le texte brut — sans jamais échouer le rendu.
 */
export function reviewContext(item: TrainingV2ReviewItem): ReviewContext {
  const raw = item.decisionNotes?.trim() ?? '';
  if (!raw) return { question: null, moduleTitle: null, note: null };

  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const question =
        typeof parsed.question === 'string'
          ? parsed.question
          : typeof parsed.prompt === 'string'
            ? parsed.prompt
            : null;
      const moduleTitle =
        typeof parsed.module_title === 'string'
          ? parsed.module_title
          : typeof parsed.moduleTitle === 'string'
            ? parsed.moduleTitle
            : null;
      const note =
        typeof parsed.mapping_note === 'string'
          ? parsed.mapping_note
          : typeof parsed.reason === 'string'
            ? parsed.reason
            : null;
      return { question, moduleTitle, note };
    } catch {
      // Une note libre qui commence par « { » n'est pas une erreur.
    }
  }

  return { question: null, moduleTitle: null, note: raw };
}

export function reviewItemTitle(item: TrainingV2ReviewItem): string {
  const context = reviewContext(item);
  return context.moduleTitle ?? context.question ?? item.itemRef;
}

/* ========================================================================== *
 * MARCHÉS — MATRICE 3 × 3
 * ========================================================================== */

export interface MarketCell {
  market: TrainingMarket;
  locale: TrainingLocale;
  /** Statut connu, ou null si aucune décision n'a été transmise. */
  status: string | null;
  /** Programme importé qui porte ce couple marché/locale, s'il existe. */
  programId: number | null;
  programTitle: string | null;
  /** Preuve de la décision serveur (document, instance), si transmise. */
  evidence: string | null;
  approvedAt: string | null;
}

export function marketKey(market: string, locale: string): string {
  return `${market}:${locale}`;
}

/** Statuts connus grâce aux programmes (chaque programme porte son marché). */
export function marketApprovalsFromPrograms(
  programs: TrainingV2AdminProgram[] | null | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const program of programs ?? []) {
    if (!program.market) continue;
    if (!TRAINING_MARKETS.includes(program.market as TrainingMarket)) continue;
    if (!TRAINING_LOCALES.includes(program.locale as TrainingLocale)) continue;
    if (!program.marketStatus) continue;
    // Un programme publié ou brouillon décrit le même couple : le dernier lu
    // ne doit pas écraser une information identique.
    result[marketKey(program.market, program.locale)] = program.marketStatus;
  }
  return result;
}

/** Statuts lus dans la LISTE SERVEUR des approbations (source de vérité). */
export function marketApprovalsFromList(
  approvals: TrainingV2AdminMarketApproval[] | null | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const approval of approvals ?? []) {
    result[marketKey(approval.market, approval.locale)] = approval.status;
  }
  return result;
}

/**
 * Dernière publication connue par programme. La console peut ainsi proposer
 * « Dépublier » avec un `publicationId` RÉEL après rechargement, sans dépendre
 * d'une publication effectuée dans la même session.
 */
export function latestPublicationByProgram(
  publications: TrainingV2AdminPublication[] | null | undefined,
): Record<number, TrainingV2AdminPublication> {
  const result: Record<number, TrainingV2AdminPublication> = {};
  for (const publication of publications ?? []) {
    const current = result[publication.programId];
    if (!current) {
      result[publication.programId] = publication;
      continue;
    }
    const currentTime = current.publishedAt ? Date.parse(current.publishedAt) : 0;
    const nextTime = publication.publishedAt ? Date.parse(publication.publishedAt) : 0;
    if (nextTime >= currentTime) result[publication.programId] = publication;
  }
  return result;
}

export function buildMarketMatrix(
  programs: TrainingV2AdminProgram[] | null | undefined,
  overrides: Record<string, string> = {},
  approvals: TrainingV2AdminMarketApproval[] | null | undefined = [],
): MarketCell[] {
  const known = {
    ...marketApprovalsFromPrograms(programs),
    ...marketApprovalsFromList(approvals),
    ...overrides,
  };
  const programByKey = new Map<string, TrainingV2AdminProgram>();
  for (const program of programs ?? []) {
    if (!program.market) continue;
    const key = marketKey(program.market, program.locale);
    const current = programByKey.get(key);
    // Préférer le programme actif au programme archivé pour le contexte.
    if (!current || (current.status === 'archived' && program.status !== 'archived')) {
      programByKey.set(key, program);
    }
  }

  const approvalByKey = new Map<string, TrainingV2AdminMarketApproval>();
  for (const approval of approvals ?? []) {
    approvalByKey.set(marketKey(approval.market, approval.locale), approval);
  }

  const cells: MarketCell[] = [];
  for (const market of TRAINING_MARKETS) {
    for (const locale of TRAINING_LOCALES) {
      const key = marketKey(market, locale);
      const program = programByKey.get(key);
      const approval = approvalByKey.get(key);
      cells.push({
        market,
        locale,
        status: known[key] ?? null,
        programId: program?.id ?? null,
        programTitle: program?.title ?? null,
        evidence: approval?.evidence ?? null,
        approvedAt: approval?.approvedAt ?? null,
      });
    }
  }
  return cells;
}

/* ========================================================================== *
 * STATS
 * ========================================================================== */

export function countByStatus(
  source: Record<string, number> | null | undefined,
  status: string,
): number | null {
  if (source === null || source === undefined) return null;
  return source[status] ?? 0;
}

export function sumProgramReviews(
  programs: TrainingV2AdminProgram[] | null | undefined,
  status: ReviewStatus,
): number | null {
  if (!programs) return null;
  const field =
    status === 'pending' ? 'reviewsPending' : status === 'approved' ? 'reviewsApproved' : 'reviewsRejected';
  return programs.reduce((total, program) => total + program[field], 0);
}

export function pendingManualAttempts(
  stats: { attempts: Array<{ assessmentType: string; pendingReview: number }> } | null | undefined,
): number | null {
  if (!stats) return null;
  return stats.attempts
    .filter((row) => row.assessmentType === 'open' || row.assessmentType === 'simulation')
    .reduce((total, row) => total + row.pendingReview, 0);
}
