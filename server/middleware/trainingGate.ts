import type { NextFunction, Response } from 'express';
import { sql, type SQLWrapper } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audit } from '../utils/audit.js';
import {
  evaluateTrainingGateV2,
  getTrainingStatus,
  getTrainingStatuses,
  invalidateTrainingGateV2,
  TRAINING_LEVEL,
  type TrainingGateBarrier,
  type TrainingGateV2Result,
  type TrainingMissingItem,
  type TrainingStatus,
} from '../services/training.js';
import { isAdminUser } from './policy.js';
import type { AuthRequest } from './auth.js';

/**
 * ============================================================================
 * GATE DE FORMATION — le poste de phoning est fermé sans certification N1.
 * ============================================================================
 *
 * CE QUE CE GATE EST, ET CE QU'IL N'EST PAS.
 *
 * Il est la BARRIÈRE SERVEUR de l'espace de phoning : sans N1 valide, un agent
 * ne prend pas de fiche et ne démarre pas d'appel. Il n'est PAS un contrôle
 * d'interface : l'interface peut mentir (devtools, script, ancien bundle
 * mis en cache), la règle doit tenir sur le serveur, sinon elle ne tient
 * nulle part.
 *
 * Il ne réimplémente AUCUNE règle de certification. La source de vérité est
 * `services/training.ts` (`getTrainingStatus`, `getTrainingStatuses`,
 * `evaluateTrainingRules`). Ce fichier ne fait que :
 *   1. lire l'état de formation de l'agent ;
 *   2. comparer au rôle (un admin n'est JAMAIS bloqué) ;
 *   3. traduire « pas certifié » en un 403 structuré et lisible ;
 *   4. tracer la tentative refusée dans le journal d'audit.
 *
 * ---------------------------------------------------------------------------
 * LE 403 — UN CONTRAT, PAS UN MESSAGE
 * ---------------------------------------------------------------------------
 *
 * `{ error: 'training_required', level: 'N1', missing: {...}, resumeUrl }` :
 * le cockpit affiche « Formation requise » avec la liste de ce qui manque et un
 * lien vers le parcours. Un 403 générique (« Accès interdit ») serait
 * incompréhensible pour l'agent : il ne sait pas ce qu'il doit faire. Un 500
 * serait un faux signal. Le code `training_required` est donc STABLE : c'est
 * lui que le front teste, pas le libellé.
 *
 * `missing` est décomposé en trois compteurs lisibles — `modules` (clés des
 * modules requis non terminés), `quizzes` (clés des modules dont le quiz n'est
 * pas réussi), `roleplays` (nombre de jeux de rôle publiés encore manquants) —
 * parce que ce sont les trois conditions de la N1. Le détail code par code
 * (`details`) est ADDITIF : il porte les motifs « catalogue indisponible » et
 * « certification révoquée », qui ne se rangent dans aucun des trois
 * compteurs.
 *
 * ---------------------------------------------------------------------------
 * CE QUI EST GARDÉ, ET CE QUI NE L'EST PAS
 * ---------------------------------------------------------------------------
 *
 * GARDÉ (le refus porte sur ces trois routes) :
 *   - `GET  /api/queue/next`          : crée un CLAIM ;
 *   - `POST /api/queue/:id/claim`     : crée un CLAIM ;
 *   - `POST /api/calls/sessions/start`: ouvre une SESSION D'APPEL.
 *
 * NON GARDÉ, ET POURQUOI :
 *   - `POST /api/queue/:id/release` / `skip` / `complete` : ces routes agissent
 *     sur un claim DÉJÀ pris. Un agent bloqué n'en a pas ; les laisser
 *     ouvertes évite de piéger un agent dont la certification a été révoquée
 *     EN PLEINE SESSION (il doit pouvoir clôturer et libérer son travail).
 *   - `POST /api/calls` : c'est le COMPTE RENDU d'un appel réellement passé.
 *     Le mobile l'envoie en différé, hors ligne ; le refuser perdrait des
 *     appels. Un appel qui a eu lieu ne s'efface pas parce qu'une
 *     certification a expiré.
 *
 * ---------------------------------------------------------------------------
 * RIEN N'EST MUTÉ PAR UNE TENTATIVE BLOQUÉE
 * ---------------------------------------------------------------------------
 *
 * Le gate est posé AVANT tout accès à la file : aucun claim n'est créé, aucune
 * fiche n'est réservée, aucun ownership de contact ne change, aucune session
 * d'appel n'est ouverte. Le refus est une lecture, pas une écriture — sauf la
 * ligne d'audit, qui est précisément la trace de la tentative.
 *
 * ---------------------------------------------------------------------------
 * COÛT DU CHEMIN CHAUD — CACHE À EMPREINTE DE CERTIFICATION
 * ---------------------------------------------------------------------------
 *
 * `getTrainingStatus` charge l'état de formation en HUIT requêtes (modules,
 * quiz, leçons, progression, tentatives, jeux de rôle, certifications). Sur le
 * chemin chaud (`GET /api/queue/next`, `POST /api/calls/sessions/start`) cela
 * ferait payer huit allers-retours à chaque prise de fiche.
 *
 * Le gate met donc en cache la DÉCISION, et la valide à chaque appel par une
 * EMPREINTE DE CERTIFICATION : une seule requête lit la dernière certification
 * N1 de l'agent (id, statut, révocation, expiration). Si l'empreinte n'a pas
 * changé, la décision en cache sert ; sinon l'état complet est rechargé.
 *
 * Ce que ce cache garantit, et ce qu'il ne garantit pas :
 *   - une RÉVOCATION est détectée à l'appel suivant (l'empreinte change) ;
 *   - une NOUVELLE certification (parcours validé, dérogation admin) est
 *     détectée elle aussi (nouvelle ligne ⇒ nouvelle empreinte) ;
 *   - un changement de CATALOGUE (module publié/dépublié) peut mettre le cache
 *     en retard — d'où le TTL de sécurité (5 s par défaut), qui borne ce
 *     retard sans le rendre visible par un humain ;
 *   - une EXPIRATION par la DATE est, elle aussi, bornée par le TTL : la
 *     date d'expiration est constante, elle ne change pas l'empreinte. Un
 *     agent dont la N1 expire voit donc son accès fermer au plus tard 5 s
 *     après l'échéance. C'est acceptable : une expiration est un EFFET
 *     PRÉVU et daté, là où une révocation est un VETO immédiat.
 *
 * Ce qu'il ne fait PAS : il n'ouvre aucune fenêtre pendant laquelle un agent
 * révoqué pourrait phoner. La révocation est un VETO, et le veto est lu à
 * chaque requête.
 *
 * L'EMPREINTE EST DÉRIVÉE DE L'ÉTAT, PAS RELUE À PART. Quand le cache est
 * vide, l'empreinte est calculée à partir de l'état qui vient d'être lu
 * (`status.certification`), pas par une requête supplémentaire : elle décrit
 * donc EXACTEMENT la décision qu'elle valide. Une requête séparée, elle,
 * ouvrirait une fenêtre — une révocation survenue entre les deux lectures
 * serait capturée par l'empreinte alors que la décision garderait
 * l'« autorisé », et l'agent révoqué phonerait jusqu'à l'expiration du TTL.
 * Une lecture de plus, et surtout une fenêtre de plus : le cache valait
 * mieux raccourci.
 *
 * LA VARIANTE BATCH : `checkTrainingGateBatch` répond pour un lot d'agents en
 * un seul passage (`getTrainingStatuses` : huit requêtes AU TOTAL, quelle que
 * soit la taille du lot). Vérifier N agents un par un coûterait 8 × N
 * requêtes ; ici le coût ne dépend pas de N. C'est le chemin des écrans qui
 * regardent plusieurs agents d'un coup (console de l'encadrant, supervision) ;
 * le gate d'un poste de phoning, lui, ne regarde qu'un agent et passe par le
 * chemin individuel, mis en cache.
 */

/** Code d'erreur STABLE : c'est lui que le cockpit teste. */
export const TRAINING_GATE_ERROR = 'training_required';

/** Page de reprise : le cockpit y envoie l'agent bloqué. */
export const TRAINING_GATE_RESUME_URL = '/training';

/**
 * Durée de vie du cache de décision, en millisecondes.
 *
 * Ce n'est QUE la borne de sécurité sur les changements de catalogue : la
 * révocation et la délivrance sont détectées par l'empreinte, sans attendre.
 */
const DEFAULT_GATE_CACHE_TTL_MS = 5_000;

function gateCacheTtlMs(): number {
  const raw = process.env.TRAINING_GATE_CACHE_TTL_MS;
  if (!raw) return DEFAULT_GATE_CACHE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_GATE_CACHE_TTL_MS;
  return parsed;
}

/* ========================================================================= *
 * CONTRAT PUBLIC
 * ========================================================================= */

/** Ce qui manque, décomposé selon les trois conditions de la N1. */
export interface TrainingGateMissing {
  /** Clés des modules requis non terminés. */
  modules: string[];
  /** Clés des modules dont le quiz n'est pas réussi. */
  quizzes: string[];
  /** Nombre de jeux de rôle publiés encore manquants. */
  roleplays: number;
  /** GATE V2 (additif) — variantes d'examen manquantes. */
  exams?: string[];
  /** GATE V2 (additif) — clés des barrières en échec. */
  barriers?: string[];
}

/** Corps du 403 renvoyé à un agent non certifié. */
export interface TrainingGatePayload {
  /** `training_required` — stable, testé par le front. */
  error: typeof TRAINING_GATE_ERROR;
  /** Niveau visé : `N1`. */
  level: string;
  missing: TrainingGateMissing;
  /** Page de reprise du parcours. */
  resumeUrl: string;
  /** Phrase unique, lisible : le bandeau du poste d'appel. */
  blockReason: string;
  /** Détail code par code (additif) : motive « révoquée », « catalogue absent ». */
  details: TrainingMissingItem[];
  /**
   * GATE V2 (additif) — l'état des 10 barrières du pack, dans l'ordre.
   * Les écrans legacy l'ignorent ; le cockpit V2 l'affiche.
   */
  barriers?: TrainingGateBarrier[];
  /** Programme V2 évalué (`null` si le gate legacy a pris le relais). */
  programKey?: string | null;
  /** Locale éditoriale de l'agent (`fr-CH`, `fr-FR`, `de-DE`). */
  locale?: string;
}

/** Décision du gate pour un agent. */
export interface TrainingGateDecision {
  userId: number;
  /** `true` = le droit d'appeler est ouvert (capacité `call`), ou admin. */
  certified: boolean;
  /** `true` si la décision vient du rôle admin (aucun état de formation lu). */
  admin: boolean;
  /** `true` si le rôle manager est dispensé du gate de phoning (additif). */
  manager?: boolean;
  /** Corps du 403 — `null` si l'agent est certifié. */
  payload: TrainingGatePayload | null;
  /** État de formation — `null` pour un admin (jamais consulté). */
  status: TrainingStatus | null;
  /** `v2` = pack publié ; `legacy` = repli sur la certification N1. */
  mode?: 'legacy' | 'v2';
  /** Décision V2 complète (additif, utile à la console et aux tests). */
  v2?: TrainingGateV2Result | null;
}

/* ========================================================================= *
 * CONSTRUCTION DU PAYLOAD
 * ========================================================================= */

/**
 * Traduit l'état de formation en corps de 403.
 *
 * La règle de RANGEMENT est celle des trois conditions de la N1 : un module
 * non terminé va dans `modules`, un quiz non réussi dans `quizzes`, les jeux de
 * rôle dans `roleplays`. Les motifs qui ne sont pas des compteurs (révocation,
 * expiration, catalogue indisponible) restent dans `details` et dans
 * `blockReason` — l'agent les lit, mais aucun compteur ne peut les porter sans
 * mentir.
 */
export function buildTrainingGatePayload(status: TrainingStatus): TrainingGatePayload {
  const modules: string[] = [];
  const quizzes: string[] = [];
  let roleplays = 0;

  for (const item of status.missing) {
    if (item.code === 'module_not_completed') {
      if (item.moduleKey) modules.push(item.moduleKey);
      continue;
    }
    if (item.code === 'quiz_not_passed') {
      if (item.moduleKey) quizzes.push(item.moduleKey);
      continue;
    }
    if (item.code === 'roleplays_missing') {
      roleplays = Math.max(roleplays, item.count ?? 0);
      continue;
    }
    // `certification_revoked`, `certification_expired`,
    // `catalogue_unavailable` : pas de compteur — ils vivent dans `details`.
  }

  return {
    error: TRAINING_GATE_ERROR,
    level: status.level,
    missing: { modules, quizzes, roleplays },
    resumeUrl: TRAINING_GATE_RESUME_URL,
    blockReason: status.blockReason ?? 'Parcours de formation incomplet',
    details: status.missing,
  };
}

/** Le payload est-il bien celui du gate ? (lecture défensive côté front.) */
export function isTrainingGatePayload(value: unknown): value is TrainingGatePayload {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<TrainingGatePayload>;
  return candidate.error === TRAINING_GATE_ERROR && typeof candidate.resumeUrl === 'string';
}

/**
 * REPLI LEGACY — le pack V2 n'est pas encore publié pour cette locale.
 *
 * On ne bloque PAS des agents que la règle historique autorise : le gate
 * legacy reste la règle tant qu'aucun programme V2 n'est publié. On expose
 * néanmoins les 10 clés de barrières pour que le cockpit ait un contrat
 * stable (`legacy` = non exigé à ce stade).
 */
function buildLegacyBarriers(status: TrainingStatus): TrainingGateBarrier[] {
  const modules = status.missing.filter((item) => item.code === 'module_not_completed');
  const quizzes = status.missing.filter((item) => item.code === 'quiz_not_passed');
  const roleplays = status.missing.find((item) => item.code === 'roleplays_missing');
  const certified = status.canCall;
  return [
    {
      key: 'program_published',
      ok: true,
      reason: 'legacy_program',
      label: 'Programme historique N1 (aucun pack V2 publié pour cette locale)',
    },
    { key: 'critical_competencies', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    {
      key: 'modules_completed',
      ok: modules.length === 0,
      reason: modules.length === 0 ? null : 'module_not_completed',
      label: modules.length === 0 ? 'Modules requis terminés' : 'Modules requis non terminés',
      missing: modules.map((item) => item.moduleKey).filter((key): key is string => Boolean(key)),
    },
    {
      key: 'quizzes_passed',
      ok: quizzes.length === 0,
      reason: quizzes.length === 0 ? null : 'quiz_not_passed',
      label: quizzes.length === 0 ? 'Quiz de module réussis' : 'Quiz de module non réussis',
      missing: quizzes.map((item) => item.moduleKey).filter((key): key is string => Boolean(key)),
    },
    { key: 'final_exams', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    {
      key: 'simulations',
      ok: !roleplays,
      reason: roleplays ? 'roleplays_missing' : null,
      label: roleplays ? roleplays.label : 'Jeux de rôle validés',
      missing: roleplays?.count ? [String(roleplays.count)] : undefined,
    },
    { key: 'agent_approval', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    { key: 'language_qualified', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    { key: 'market_approved', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    {
      key: 'certification_valid',
      ok: certified,
      reason: certified ? null : 'certification_missing',
      label: certified ? 'Certification N1 valide' : 'Certification N1 absente, révoquée ou expirée',
    },
  ];
}

/** Traduit une décision V2 en corps de 403 — contrat legacy + additifs. */
export function buildTrainingGateV2Payload(result: TrainingGateV2Result): TrainingGatePayload {
  return {
    error: TRAINING_GATE_ERROR,
    level: TRAINING_LEVEL,
    missing: {
      modules: result.missing.modules,
      quizzes: result.missing.quizzes,
      roleplays: result.missing.roleplays,
      exams: result.missing.exams,
      barriers: result.missing.barriers,
    },
    resumeUrl: result.resumeUrl,
    blockReason: result.blockReason ?? 'Parcours de formation incomplet',
    details: result.missing.details,
    barriers: result.barriers,
    programKey: result.programKey,
    locale: result.locale,
  };
}

/** Enrichit un payload legacy avec les barrières synthétiques. */
function withLegacyBarriers(
  payload: TrainingGatePayload,
  status: TrainingStatus,
  locale = 'fr',
): TrainingGatePayload {
  return {
    ...payload,
    barriers: buildLegacyBarriers(status),
    programKey: 'crm-n1',
    locale,
  };
}

/* ========================================================================= *
 * EMPREINTE DE CERTIFICATION (invalidateur du cache)
 * ========================================================================= */

interface CertFingerprint {
  id: number;
  status: string;
  revokedAt: string | null;
  expiresAt: string | null;
}

async function readCertificationFingerprint(userId: number): Promise<string> {
  const rows = (await db.execute(sql`
    SELECT id, status, revoked_at, expires_at
      FROM training_certifications
     WHERE user_id = ${userId}
       AND level = ${TRAINING_LEVEL}
     ORDER BY issued_at DESC, id DESC
     LIMIT 1
  `)) as { rows?: unknown } | null;

  const list = Array.isArray(rows?.rows) ? (rows!.rows as Array<Record<string, unknown>>) : [];
  const row = list[0];
  if (!row) return 'none';

  const id = Number(row.id ?? 0);
  const status = String(row.status ?? '');
  const revokedAt = row.revoked_at instanceof Date ? row.revoked_at.toISOString() : String(row.revoked_at ?? '');
  const expiresAt = row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at ?? '');
  return `${id}:${status}:${revokedAt}:${expiresAt}`;
}

/**
 * EMPREINTE DÉRIVÉE DE L'ÉTAT — la même information, prise dans la MÊME
 * lecture que la décision.
 *
 * ELLE EST VOLONTAIREMENT DÉRIVÉE, ET NON RELUE SÉPARÉMENT. Une empreinte lue
 * dans une DEUXIÈME requête ouvrirait une fenêtre : si une révocation
 * survenait ENTRE la lecture de l'état et la lecture de l'empreinte, le cache
 * enregistrerait une décision « autorisé » sous l'empreinte de la
 * certification RÉVOQUÉE — et l'agent révoqué continuerait de phoner jusqu'à
 * l'expiration du TTL. La révocation est un VETO : elle ne peut pas attendre.
 *
 * Dérivée de `status.certification` (la dernière N1, exposée par le service),
 * l'empreinte décrit EXACTEMENT la décision qu'elle valide : les deux ne
 * peuvent pas se contredire, et la lecture coûte une requête de MOINS.
 */
function certificationFingerprint(status: TrainingStatus): string {
  const cert = status.certification;
  if (!cert) return 'none';
  return `${cert.id}:${cert.status}:${cert.revokedAt ?? ''}:${cert.expiresAt ?? ''}`;
}

/* ========================================================================= *
 * CACHE DE DÉCISION
 * ========================================================================= */

interface GateCacheEntry {
  /** État de formation au moment de la décision. */
  status: TrainingStatus;
  /** Empreinte de la certification : c'est elle qui invalide le cache. */
  fingerprint: string;
  /** Fin de vie du cache (filet de sécurité sur les changements de catalogue). */
  expiresAt: number;
}

const gateCache = new Map<number, GateCacheEntry>();

/**
 * Plafond du cache de décision.
 *
 * Le cache est une `Map` de module : sans plafond, un serveur qui voit passer
 * beaucoup d'agents la garderait Alive indéfiniment. On borne donc le nombre
 * d'entrées, et le dépassement purge d'abord les entrées EXPIRÉES (elles ne
 * servent plus à rien) avant de purger les plus anciennes — une entrée
 * expirée de toute façon n'ouvre aucune fenêtre, puisque la décision est
 * rechargée et ré-empreintée.
 */
const MAX_GATE_CACHE_ENTRIES = 1_000;

function pruneGateCache(): void {
  if (gateCache.size <= MAX_GATE_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [userId, entry] of gateCache) {
    if (entry.expiresAt <= now) gateCache.delete(userId);
  }
  // Toujours borné : si tout est encore frais, on retire les plus anciennes.
  while (gateCache.size > MAX_GATE_CACHE_ENTRIES) {
    const oldest = gateCache.keys().next();
    if (oldest.done) break;
    gateCache.delete(oldest.value);
  }
}

/**
 * Vide le cache d'un agent (ou de tous si `userId` est absent).
 *
 * Exposé pour que les écritures de certification puissent invalider le cache
 * explicitement. L'empreinte rend cette invalidation facultative pour la
 * révocation et la délivrance — elle est une sécurité supplémentaire, pas la
 * seule barrière.
 */
export function invalidateTrainingGate(userId?: number): void {
  invalidateTrainingGateV2(userId);
  if (userId === undefined) {
    gateCache.clear();
    return;
  }
  gateCache.delete(userId);
}

/**
 * État de formation d'un agent, avec cache à empreinte.
 *
 * Le cache ne sert que si l'EMPREINTE de certification est inchangée : une
 * révocation ou une nouvelle certification le invalide à l'appel suivant. En
 * cas d'échec de la lecture d'empreinte, on relit l'état complet — un gate qui
 * ne sait pas doit savoir.
 */
export async function resolveTrainingStatus(userId: number): Promise<TrainingStatus> {
  const now = Date.now();
  const cached = gateCache.get(userId);
  if (cached && cached.expiresAt > now) {
    try {
      const fingerprint = await readCertificationFingerprint(userId);
      if (fingerprint === cached.fingerprint) return cached.status;
    } catch (error) {
      console.error('[training-gate] empreinte de certification illisible, état rechargé :', error);
    }
  }

  const status = await getTrainingStatus(userId);

  // L'empreinte est DÉRIVÉE de l'état qu'elle valide : elle ne peut donc pas
  // décrire une certification plus récente que celle qui a fondé la décision.
  // C'est ce qui ferme la fenêtre entre les deux lectures (voir
  // `certificationFingerprint`).
  gateCache.set(userId, {
    status,
    fingerprint: certificationFingerprint(status),
    expiresAt: Date.now() + gateCacheTtlMs(),
  });
  pruneGateCache();

  return status;
}

/* ========================================================================= *
 * DÉCISION
 * ========================================================================= */

/**
 * Un agent a-t-il le droit de phoner ?
 *
 * L'admin n'est JAMAIS bloqué : l'encadrant doit pouvoir superviser, et la
 * N1 est une exigence de TERRAIN, pas une qualité d'encadrant. L'admin passe
 * donc sans qu'aucune requête de formation ne parte — son état de formation
 * n'est même pas lu.
 */
/**
 * Un agent a-t-il le droit de phoner ?
 *
 * ADMIN et MANAGER ne sont JAMAIS bloqués : la N1 est une exigence de TERRAIN,
 * pas une qualité d'encadrant. Le manager n'est pas concerné par le phoning
 * (il encadre), l'admin supervise. Aucune requête de formation ne part pour
 * eux.
 *
 * DEUX MODES, UNE SEULE DÉCISION :
 *   - `v2`  : un programme du pack est publié pour la locale de l'agent ⇒ les
 *             10 barrières cumulatives sont la règle ;
 *   - `legacy` : aucun programme V2 publié ⇒ la certification N1 historique
 *             reste la règle (aucune régression pour les agents en activité).
 */
export async function checkTrainingGate(
  userId: number,
  role?: string | null,
  context: { contactId?: number | null } = {},
): Promise<TrainingGateDecision> {
  if (isAdminUser({ userId, role })) {
    return { userId, certified: true, admin: true, payload: null, status: null, mode: 'v2' };
  }
  if (role === 'manager') {
    return {
      userId,
      certified: true,
      admin: false,
      manager: true,
      payload: null,
      status: null,
      mode: 'v2',
    };
  }

  const v2 = await evaluateTrainingGateV2(userId, { contactId: context.contactId ?? null });
  const programMissing = v2.barriers[0]?.key === 'program_published' && !v2.barriers[0].ok;
  // Le gate a évalué le programme legacy `crm-n1` (locale sans programme V2) :
  // on conserve le contrat de décision historique (mode `legacy`, `status`
  // rempli) au lieu de le présenter comme une décision V2.
  const legacyFallback = v2.barriers.some((barrier) => barrier.reason === 'legacy_program');

  if (programMissing || legacyFallback) {
    // Aucun pack publié : repli sur la certification historique. La barrière
    // prospect, elle, n'est pas inventée en mode legacy (la file la filtre
    // déjà et la route de claim la revalide).
    const status = await resolveTrainingStatus(userId);
    const payload = status.canCall
      ? null
      : withLegacyBarriers(buildTrainingGatePayload(status), status, v2.locale);
    return {
      userId,
      certified: status.canCall,
      admin: false,
      payload,
      status,
      mode: 'legacy',
      v2: null,
    };
  }

  return {
    userId,
    certified: v2.allowed,
    admin: false,
    payload: v2.allowed ? null : buildTrainingGateV2Payload(v2),
    status: null,
    mode: 'v2',
    v2,
  };
}

/**
 * VARIANTE BATCH — plusieurs agents, un seul passage en base.
 *
 * `getTrainingStatuses` charge les faits de tout le lot en huit requêtes au
 * total (quelle que soit la taille du lot) : c'est le chemin des écrans qui
 * regardent plusieurs agents d'un coup. Le cache n'y est pas utilisé : un
 * écran de supervision est peu fréquent et veut l'état frais.
 */
export async function checkTrainingGateBatch(
  subjects: Array<{ userId: number; role?: string | null }>,
): Promise<Map<number, TrainingGateDecision>> {
  const decisions = new Map<number, TrainingGateDecision>();
  const agentIds = [
    ...new Set(
      subjects
        .filter((subject) => !isAdminUser({ userId: subject.userId, role: subject.role }))
        .map((subject) => subject.userId),
    ),
  ];

  for (const subject of subjects) {
    if (isAdminUser({ userId: subject.userId, role: subject.role })) {
      decisions.set(subject.userId, {
        userId: subject.userId,
        certified: true,
        admin: true,
        payload: null,
        status: null,
      });
    }
  }

  const statuses =
    agentIds.length > 0 ? await getTrainingStatuses(agentIds) : new Map<number, TrainingStatus>();
  for (const userId of agentIds) {
    const status = statuses.get(userId) ?? null;
    decisions.set(userId, {
      userId,
      certified: status ? status.canCall : false,
      admin: false,
      payload: status && !status.canCall ? buildTrainingGatePayload(status) : null,
      status,
    });
  }

  return decisions;
}

/* ========================================================================= *
 * AUDIT DE LA TENTATIVE REFUSÉE
 * ========================================================================= */

/** Action journalisée : un refus de phoning pour absence de certification. */
export const TRAINING_GATE_AUDIT_ACTION = 'phoning_blocked';

/**
 * Trace la tentative refusée : QUI, QUAND, CE QUI MANQUAIT.
 *
 * La ligne est écrite dans `audit_log`, que seuls les administrateurs lisent
 * (`GET /api/admin/audit`, protégé par `requireAdmin`) : l'agent n'a pas à
 * savoir qu'il est tracé, et il n'y a aucun moyen de le consulter lui-même.
 *
 * L'écriture d'audit est NON BLOQUANTE (`utils/audit.ts`) : une trace perdue
 * ne doit pas faire échouer le refus, qui reste la règle.
 */
export async function recordBlockedTrainingAttempt(
  req: AuthRequest,
  decision: TrainingGateDecision,
): Promise<void> {
  const payload = decision.payload;
  await audit({
    entity: 'training_gate',
    entityId: null,
    action: TRAINING_GATE_AUDIT_ACTION,
    actorUserId: decision.userId,
    before: null,
    after: {
      userId: decision.userId,
      mode: decision.mode ?? 'legacy',
      level: payload?.level ?? null,
      missing: payload?.missing ?? null,
      details: (payload?.details ?? []).map((item) => item.code),
      // GATE V2 — la liste EXACTE des barrières en échec (exigence d'audit).
      barriers: (payload?.barriers ?? [])
        .filter((barrier) => !barrier.ok)
        .map((barrier) => ({ key: barrier.key, reason: barrier.reason, label: barrier.label })),
      programKey: payload?.programKey ?? null,
      locale: payload?.locale ?? null,
      resumeUrl: payload?.resumeUrl ?? TRAINING_GATE_RESUME_URL,
      method: req.method,
      path: req.originalUrl ?? req.url ?? null,
      at: new Date().toISOString(),
    },
  });
}

/* ========================================================================= *
 * MIDDLEWARE EXPRESS
 * ========================================================================= */

/** Options du middleware (rétrocompatibles : aucune n'est obligatoire). */
export interface TrainingGateOptions {
  /**
   * Nom du paramètre d'URL qui porte un `queue_item` (ex. `id` sur
   * `POST /queue/:id/claim`). Le contact associé est résolu pour évaluer la
   * barrière « prospect éligible » AVANT toute écriture.
   */
  queueItemParam?: string;
}

/**
 * Middleware de gate : laisse passer l'admin et le manager, laisse passer
 * l'agent autorisé, refuse l'agent bloqué avec un 403 structuré.
 *
 * SUR UN ÉCHEC TECHNIQUE, LE GATE FERME (503) : une preuve de formation est
 * opposable, et « je n'ai pas pu vérifier » ne vaut pas « c'est bon ». La
 * nuance est un 503 et non un 403, pour que le cockpit distingue « il te
 * manque une barrière » de « le contrôle est momentanément indisponible ».
 */
export function trainingGateMiddleware(
  options: TrainingGateOptions = {},
): (req: AuthRequest, res: Response, next: NextFunction) => void {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    void runTrainingGate(req, res, next, options);
  };
}

/** Extrait un identifiant numérique positif, ou null. */
function positiveId(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Résout le prospect visé par la requête, SANS écrire :
 *   - `?contactId=` (deep link, `/queue/next`) ;
 *   - `body.contactId` (démarrage d'appel, enregistrement d'appel) ;
 *   - `body.queueItemId` (démarrage d'appel depuis une fiche) ;
 *   - `params[queueItemParam]` (claim d'une fiche de file).
 *
 * Un identifiant introuvable renvoie null : le gate n'invente pas un refus
 * pour une fiche que la route répondra elle-même en 404. Aucune écriture.
 */
async function resolveGateContactId(
  req: AuthRequest,
  options: TrainingGateOptions,
): Promise<number | null> {
  const direct = positiveId(req.query?.contactId) ?? positiveId(req.body?.contactId);
  if (direct !== null) return direct;

  const queueItemId = positiveId(req.body?.queueItemId) ??
    (options.queueItemParam ? positiveId(req.params?.[options.queueItemParam]) : null);
  if (queueItemId === null) return null;

  const [item] = await queryRows<{ contact_id: number }>(sql`
    SELECT contact_id FROM queue_items WHERE id = ${queueItemId} LIMIT 1
  `);
  return item ? positiveId(item.contact_id) : null;
}

async function queryRows<T = Record<string, unknown>>(statement: SQLWrapper): Promise<T[]> {
  const result = (await db.execute(statement)) as { rows?: unknown } | null;
  return Array.isArray(result?.rows) ? (result!.rows as T[]) : [];
}

async function runTrainingGate(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
  options: TrainingGateOptions,
): Promise<void> {
  const user = req.user;
  if (!user) {
    res.status(401).json({ error: 'Token manquant' });
    return;
  }

  // L'admin n'est jamais bloqué, le manager n'est pas concerné par le phoning.
  if (isAdminUser(user) || user.role === 'manager') {
    next();
    return;
  }

  let decision: TrainingGateDecision;
  try {
    const contactId = await resolveGateContactId(req, options);
    decision = await checkTrainingGate(user.userId, user.role, { contactId });
  } catch (error) {
    console.error('[training-gate] contrôle de formation impossible, accès refusé :', error);
    res.status(503).json({
      error: 'training_gate_unavailable',
      message: 'Contrôle de formation momentanément indisponible. Réessayez dans un instant.',
    });
    return;
  }

  if (decision.certified) {
    next();
    return;
  }

  await recordBlockedTrainingAttempt(req, decision);
  res.status(403).json(decision.payload ?? {
    error: TRAINING_GATE_ERROR,
    level: TRAINING_LEVEL,
    missing: { modules: [], quizzes: [], roleplays: 0 },
    resumeUrl: TRAINING_GATE_RESUME_URL,
    blockReason: 'Parcours de formation incomplet',
    details: [],
    barriers: [],
    programKey: null,
    locale: 'fr',
  });
}
