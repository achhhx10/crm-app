import { randomUUID } from 'node:crypto';
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { ipKeyGenerator } from 'express-rate-limit';
import { db } from '../db/index.js';
import { parseId } from '../utils/paramId.js';
import { contacts, users, calls, contactStageHistory, contactPreferences, contactSavedViews, contactNotes, callReviews, queueItems, campaigns, briefs, contactAssignments, contactAssignmentBatches, auditLog } from '../db/schema.js';
import { eq, desc, asc, gt, sql, and, count, or, isNull, isNotNull, inArray, SQL } from 'drizzle-orm';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { audit } from '../utils/audit.js';
import { emitEvent } from '../utils/events.js';
import { canReadContact, recordContactAssignments, moveDealsToContactOwner, AGENT_ROLES } from '../utils/ownership.js';
import { syncQueueReservationsForContacts } from '../services/ownership.js';
import { cleanupContactQueueInTx } from '../services/queue.js';
import { acquireContactAggregateLocksInTx } from '../services/aggregateLock.js';
import { PORTFOLIO_RULES } from '../services/portfolioRules.js';
import {
  applyCityAlias,
  cityAliasKey,
  loadCityAliasMap,
  normalizeCityText,
} from '../services/city.js';
import {
  OPEN_PIPELINE_STAGES,
  PIPELINE_CARD_LIMIT,
  getContactMetrics,
  portfolioContactCondition,
} from '../services/metrics.js';
import {
  CONTACT_STAGES,
  allowedContactTargets,
  contactStageLabel,
  isContactStage,
  type ContactStage,
} from '../domain/contact.machine.js';
import {
  ContactTransitionError,
  applyContactTransition,
  emitContactStageChanged,
  type ContactTransitionResult,
} from '../services/contacts.js';
import {
  canAgentAccessContact,
  canAccessContact,
  projectContact,
  projectContacts,
} from '../middleware/fieldPolicy.js';

// Tuple readonly pour `z.enum` (qui exige des littéraux), tableau mutable pour
// les usages runtime (`includes`, `filter`, `inArray`) qui attendent `string[]`.
const STAGE_VALUES = CONTACT_STAGES;

const contactSchema = z.object({
  businessName: z.string().min(1, 'Le nom du commerce est requis'),
  contactName: z.string().optional().nullable(),
  phone: z.string().optional().nullable(),
  email: z.string().email().optional().or(z.literal('')).nullable(),
  activity: z.string().optional().nullable(),
  city: z.string().optional().nullable(),
  country: z.enum(['CH', 'FR', 'DE']).optional(),
  googleRating: z.number().min(0).max(5).optional().nullable(),
  googleReviews: z.number().int().optional().nullable(),
  hasSite: z.string().optional(),
  siteUrl: z.string().url().optional().or(z.literal('')).nullable(),
  siteStatus: z.string().optional(),
  source: z.string().optional(),
  // Même vocabulaire que la contrainte CHECK contacts_stage_check (0004) :
  // une étape inconnue est refusée en 400 ici, au lieu d'un 500 SQL.
  stage: z.enum(STAGE_VALUES).optional(),
  objection: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  dnc: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
  dncReason: z.string().optional().nullable(),
  // `null` = retour à la file partagée (désassignation). L'absence du champ
  // (`undefined`) signifie « ne pas toucher au propriétaire » : le PUT ci-dessous
  // teste `hasOwnProperty`, pas la valeur.
  assignedTo: z.number().int().nullable().optional()
}).partial();

/** Corps de `POST /api/contacts/:id/transitions` — contrat de la machine. */
const contactTransitionSchema = z.object({
  to: z.enum(STAGE_VALUES),
  expectedFrom: z.enum(STAGE_VALUES).optional().nullable(),
  reason: z.string().max(500).optional().nullable(),
  idempotencyKey: z.string().max(200).optional().nullable(),
});

/**
 * Traduit un refus de la machine en réponse HTTP stable.
 * `current`/`allowedTo` permettent à l'UI de se resynchroniser sans deviner.
 */
function sendContactTransitionError(res: Response, error: ContactTransitionError): void {
  res.status(error.status).json({ error: error.message, ...error.toJSON() });
}

/** Escape LIKE wildcards so a search for "100%" does not match everything. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, ch => '\\' + ch);
}

/** Digits only, so "022 123 45 67" can match a stored "+41 22 123 45 67". */
function digitsOnly(term: string): string {
  return term.replace(/\D/g, '');
}

const digitsPhone = sql`regexp_replace(coalesce(${contacts.phone}, ''), '[^0-9]', '', 'g')`;

/**
 * Single definition of "search", shared by the list and export routes so the two
 * can never drift apart. Covers the fields a rep actually recalls a lead by:
 * name, contact, city, trade, phone, email, notes, objection and website.
 */
function searchCondition(search: string) {
  const like = `%${escapeLike(search)}%`;
  const cols = [
    contacts.businessName,
    contacts.contactName,
    contacts.city,
    contacts.activity,
    contacts.email,
    contacts.notes,
    contacts.objection,
    contacts.siteUrl,
  ];
  const textMatches = cols.map(col => sql`${col} ILIKE ${like} ESCAPE '\\'`);

  const digits = digitsOnly(search);
  if (digits.length >= 4) {
    // The whole LIKE pattern must be ONE bound parameter. A literal '%}' left
    // after the interpolation emitted "LIKE $n '%' } ESCAPE ...", i.e. a LIKE
    // with two operands: PostgreSQL rejected it with 42601 and the route threw
    // a 500 on every phone search (the most common search in a CRM).
    textMatches.push(sql`${digitsPhone} LIKE ${`%${digits}%`} ESCAPE '\\'`);
    // National significant number: search "22312345" against "+41221234567".
    if (digits.length >= 6) {
      textMatches.push(sql`right(${digitsPhone}, ${digits.length}) = ${digits}`);
    }
  }

  return sql`(${sql.join(textMatches.map(m => sql`(${m})`), sql` OR `)})`;
}

/**
 * Last call per contact for one page of results, scoped to the viewer for
 * non-admins. Returns a map keyed by contact id.
 *
 * Built with the query builder rather than raw SQL: `WHERE id = ANY($1)` binds a
 * JS array as a single parameter that PostgreSQL does not recognise as an array
 * (42809 "op ANY/ALL (array) requires array on right side"), which took the whole
 * contact list down. inArray() is the supported form and is already proven on the
 * bulk and export routes.
 *
 * No row cap: an incorrect count is worse than a slightly larger transfer, and
 * the IN list is index-backed on idx_calls_contact.
 */
async function loadCallInfo(ids: number[], userId: number | null): Promise<Record<number, { lastCallAt: any; lastCallResult: string; callCount: number; nextStepAt: any; nextStep: string | null }>> {
  if (ids.length === 0) return {};

  const conditions = [inArray(calls.contactId, ids)];
  if (userId !== null) conditions.push(eq(calls.userId, userId));

  const rows = await db
    .select({
      contactId: calls.contactId,
      date: calls.date,
      result: calls.result,
      nextStepAt: calls.nextStepAt,
      // Le TEXTE de la prochaine action promises par l'agent (« Relancer
      // mardi »). Sans lui, la colonne « prochaine action » de l'écran
      // Prospects ne peut afficher qu'une date : le rep devrait ouvrir la
      // fiche pour savoir ce qu'il a promis au prospect.
      nextStep: calls.nextStep,
    })
    .from(calls)
    .where(and(...conditions))
    // Oldest contact first, most recent call first: the first row seen for a
    // contact is its latest call, and the rest only increment the counter.
    .orderBy(asc(calls.contactId), desc(calls.date), desc(calls.id));

  const out: Record<number, { lastCallAt: any; lastCallResult: string; callCount: number; nextStepAt: any; nextStep: string | null }> = {};
  for (const row of rows) {
    const key = row.contactId;
    if (key === null) continue;
    const existing = out[key];
    if (existing) {
      existing.callCount += 1;
    } else {
      out[key] = {
        lastCallAt: row.date,
        lastCallResult: row.result,
        callCount: 1,
        nextStepAt: row.nextStepAt ?? null,
        nextStep: row.nextStep ?? null,
      };
    }
  }
  return out;
}

const router = Router();

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin';
}

/**
 * Message lisible pour une violation d'unicité PostgreSQL (SQLSTATE 23505).
 *
 * Depuis la migration 0004, deux prospects ACTIFS ne peuvent plus partager un
 * téléphone (chiffres) ni un e-mail (trim + minuscules). Sans cette traduction,
 * la route répondait « Erreur serveur » (500) : l'admin ne pouvait pas savoir
 * qu'il fallait fusionner le doublon au lieu de réessayer.
 */
function uniqueViolationMessage(error: unknown): string | null {
  const err = error as { code?: string; constraint?: string } | null;
  if (!err || err.code !== '23505') return null;
  const constraint = String(err.constraint ?? '');
  if (constraint.includes('phone')) {
    return 'Un prospect actif porte déjà ce numéro de téléphone (comparaison sur les chiffres). Fusionnez les doublons ou archivez l’ancien.';
  }
  if (constraint.includes('email')) {
    return 'Un prospect actif porte déjà cet e-mail (comparaison insensible à la casse). Fusionnez les doublons ou archivez l’ancien.';
  }
  return 'Un prospect actif entre en conflit avec cette valeur unique (téléphone ou e-mail).';
}

/**
 * Portée de lecture d'un rep sur la table `contacts`.
 *
 * Règle client : un rep ne voit QUE les prospects qui lui sont attribués. La
 * file partagée (`assigned_to IS NULL`) est réservée à l'admin. L'admin, lui,
 * n'a pas de filtre du tout (`1=1`) — c'est le seul cas où il voit les non
 * assignés.
 *
 * Elle est utilisée par la liste, le pipeline et l'export : les trois doivent
 * dire la même chose, sinon le compteur et la liste se contredisent.
 *
 * AVANT : `assigned_to = moi OU assigned_to IS NULL`. Le `OR IS NULL` est
 * exactement ce que la règle client supprime.
 */
function ownershipCondition(req: AuthRequest) {
  return isAdmin(req)
    ? sql`1=1`
    : eq(contacts.assignedTo, req.user!.userId);
}

const CONTACT_UPDATE_FIELDS = [
  'businessName', 'contactName', 'phone', 'email', 'activity', 'city', 'country',
  'googleRating', 'googleReviews', 'hasSite', 'siteUrl', 'siteStatus',
  'source', 'stage', 'objection', 'notes', 'dnc', 'dncReason',
];

function pickAllowedFields(body: any, fields: string[]) {
  const picked: Record<string, any> = {};
  for (const f of fields) {
    if (f in body) picked[f] = body[f];
  }
  return picked;
}

/* ------------------------------------------------------------------ *
 * MASQUAGE — préférence de vue PAR UTILISATEUR (Lot 3)
 * ------------------------------------------------------------------ *
 *
 * « Masquer » un prospect est une PÉFÉRENCE, pas une propriété de la donnée.
 * La ligne vit dans `contact_preferences` (user_id, contact_id, hidden_at) :
 * masquer pour moi ne masque ni pour l'admin ni pour mes pairs.
 *
 * CONSÉQUENCE À TENIR : ces deux conditions ne s'appliquent QU'À LA LISTE
 * (`GET /api/contacts`). Elles ne touchent NI le contrat de métriques, NI le
 * pipeline, NI les KPI, NI l'export : masquer un prospect ne change AUCUN
 * chiffre. C'est verrouillé par un test.
 */

/** Le prospect n'est PAS masqué par cet utilisateur. */
function notHiddenByUser(userId: number) {
  return sql`NOT EXISTS (
    SELECT 1 FROM contact_preferences cp
     WHERE cp.user_id = ${userId}
       AND cp.contact_id = ${contacts.id}
  )`;
}

/** Le prospect EST masqué par cet utilisateur (vue « masqués »). */
function hiddenByUser(userId: number) {
  return sql`EXISTS (
    SELECT 1 FROM contact_preferences cp
     WHERE cp.user_id = ${userId}
       AND cp.contact_id = ${contacts.id}
  )`;
}

/**
 * « À appeler aujourd'hui » — la population de travail du rep.
 *
 * Deux cas, et deux SEULEMENT :
 *   1. une relance est DÛE (date de prochaine action <= fin de la journée
 *      locale) ;
 *   2. le prospect n'a JAMAIS été appelé par moi.
 *
 * Les étapes terminales (`signe`, `perdu`, `rdv_programme`) sont exclues des
 * DEUX cas : un dossier clos n'a plus d'appel à recevoir, et un rendez-vous
 * déjà programmé est la suite de la prospection, pas une relance à refaire.
 * Cette liste est la même que celle de `services/followUps.ts` (source unique
 * de « Aujourd'hui » et de `calls/due`), sinon les trois surfaces divergent.
 * Une affaire close (`deals.status` signé/perdu) exclut aussi le prospect,
 * même si son étape n'a pas encore été mise à jour.
 *
 * La journée est celle de `Europe/Zurich`, pas celle du process : un serveur
 * API déployé en Europe commence sa journée à Zurich, été comme hiver. La
 * borne est convertie en UTC naïf avant comparaison, car `calls.next_step_at`
 * est un `timestamp` sans fuseau : sans cette conversion, la comparaison
 * dépendrait du fuseau de SESSION PostgreSQL/PGlite (même précaution que
 * `services/followUps.ts` et `services/kpis.ts`).
 *
 * Le périmètre des appels est celui de l'appelant : l'admin raisonne sur
 * l'ensemble des appels (comme `loadCallInfo`), l'agent sur les SIENS.
 */
function dueTodayCondition(req: AuthRequest) {
  const uid = req.user!.userId;
  const endOfToday = sql`(((date_trunc('day', now() AT TIME ZONE 'Europe/Zurich') + interval '1 day') AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')`;
  const callScope = isAdmin(req) ? sql`TRUE` : sql`c.user_id = ${uid}`;

  const dueFollowUp = sql`EXISTS (
    SELECT 1 FROM calls c
     WHERE c.contact_id = ${contacts.id}
       AND ${callScope}
       AND c.next_step_at IS NOT NULL
       AND c.next_step_at <= ${endOfToday}
  )`;
  const neverCalled = sql`NOT EXISTS (
    SELECT 1 FROM calls c
     WHERE c.contact_id = ${contacts.id}
       AND ${callScope}
  )`;
  const actionableStage = sql`COALESCE(${contacts.stage}, 'identifie') NOT IN ('signe', 'perdu', 'rdv_programme')`;
  const openDeal = sql`NOT EXISTS (
    SELECT 1 FROM deals d
     WHERE d.contact_id = ${contacts.id}
       AND d.status IN ('signe', 'perdu')
  )`;
  return sql`(${actionableStage} AND ${openDeal} AND (${dueFollowUp} OR ${neverCalled}))`;
}

/**
 * Champs gelés dans l'audit d'un prospect.
 *
 * Liste fermée et assumée : un `select *` conviendrait, mais la trace est
 * RELUE (fiche du prospect, console admin, export CSV) et doit rester stable
 * d'une action à l'autre — toutes les lignes `entity = 'contact'` partagent
 * donc la même forme, quel que soit le point d'entrée (POST /, PUT /:id,
 * masse, archivage, restauration).
 *
 * On garde tout ce que la fiche affiche et tout ce qui porte une décision
 * commerciale : identité, contact, étape, assignation, opt-out, archivage et
 * fusion. Sont exclues les colonnes purement techniques jamais saisies à la
 * main (place_id, latitude, longitude, detail_url).
 */
const AUDITED_CONTACT_FIELDS = [
  'businessName', 'contactName', 'phone', 'email', 'activity', 'city', 'country',
  'googleRating', 'googleReviews', 'hasSite', 'siteUrl', 'siteStatus',
  'source', 'stage', 'language', 'assignedTo', 'objection', 'notes',
  'dnc', 'dncReason', 'archivedAt', 'archivedBy', 'mergedInto',
] as const;

/**
 * Instantané JSON-safe d'un prospect pour `audit_log.before` / `after`.
 *
 * `undefined` est normalisé en `null` (une colonne vide n'est pas « absente »
 * dans un JSONB : sans cela, avant/après ne serait pas comparable champ à
 * champ) et les Date sont sérialisées en ISO par l'appelant, pour que la même
 * valeur sorte du CSV, de l'API et de la base.
 */
function contactAuditSnapshot(row: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!row) return out;
  for (const f of AUDITED_CONTACT_FIELDS) {
    const v = row[f];
    out[f] = v === undefined ? null : (v instanceof Date ? v.toISOString() : v);
  }
  return out;
}

/**
 * Écrit UNE ligne d'audit par prospect — jamais une ligne groupée.
 *
 * Pourquoi pas un `emitEvent` groupé : le fil temps réel ne conserve qu'un
 * seul `contactId` (`utils/events.ts`, `contactId: contactIds[0]`), donc sur
 * un désassign de N prospects, N-1 n'ont AUCUNE trace. Le journal d'audit,
 * lui, doit répondre « qu'est-il arrivé à CE prospect ? » (exigence client :
 * l'historique complet depuis sa fiche) : un agrégat par lot y perdrait N-1
 * lignes. Même modèle que l'exécuteur de transition — une ligne par entité
 * réellement modifiée — et le grouped `emitEvent` reste inchangé pour le fil.
 *
 * `audit()` est append-only et aval (try/catch interne : une panne d'écriture
 * ne fait jamais échouer l'action métier), donc paralléliser par lots est
 * sans risque pour l'intégrité, et évite 500 allers-retours séquentiels sur
 * une opération de masse.
 */
async function auditEachContact(
  items: Array<{ entityId: number; action: string; before: unknown; after: unknown }>,
  actorUserId: number | null,
): Promise<void> {
  const BATCH = 25;
  for (let i = 0; i < items.length; i += BATCH) {
    await Promise.all(items.slice(i, i + BATCH).map((item) => audit({
      entity: 'contact',
      entityId: item.entityId,
      action: item.action,
      actorUserId,
      before: item.before,
      after: item.after,
    })));
  }
}

router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { search, stage, assignedTo, activity, minRating, hasSite, city, country, reach, minReviews, hasReviews, excludeCalled, called, language, dnc, archived, sortBy, sortDir, hidden, dueToday } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    let query = db.select().from(contacts);
    let countQuery = db.select({ value: count() }).from(contacts);

    const conditions = [];

    if (!isAdmin(req)) {
      conditions.push(ownershipCondition(req));
    }

    if (search && typeof search === 'string') {
      conditions.push(searchCondition(search));
    }
    if (stage && typeof stage === 'string' && stage !== 'all') {
      conditions.push(eq(contacts.stage, stage));
    }
    // 'me' | 'unassigned' | 'none' | 'all' | a user id.
    //
    // `me` ne veut plus dire « moi + la file partagée » : il veut dire MOI.
    // Le filtre de portée posé trois lignes plus haut fait déjà le travail, donc
    // `me` est ici un simple raffinement de tri, et surtout il ne peut plus
    // élargir la liste au-delà de ce que la portée autorise.
    //
    // `none` est l'alias de `unassigned` : le front emploie « none » pour
    // « retirer le propriétaire » dans les formulaires d'affectation, et un
    // filtre qui reçoit cette valeur ne doit pas l'IGNORER silencieusement.
    // Ignorée, elle rendait au rep son portefeuille entier et à l'admin toute
    // la base — un filtre qui ne filtre pas est pire qu'un filtre refusé.
    if (assignedTo && typeof assignedTo === 'string' && assignedTo !== 'all') {
      if (assignedTo === 'me') {
        conditions.push(eq(contacts.assignedTo, req.user!.userId));
      } else if (assignedTo === 'unassigned' || assignedTo === 'none') {
        conditions.push(isNull(contacts.assignedTo));
      } else {
        const ownerId = Number(assignedTo);
        if (Number.isInteger(ownerId) && ownerId > 0) {
          conditions.push(eq(contacts.assignedTo, ownerId));
        }
      }
    }
    if (activity && typeof activity === 'string' && activity !== 'all') {
      conditions.push(eq(contacts.activity, activity));
    }
    if (minRating && typeof minRating === 'string') {
      conditions.push(sql`${contacts.googleRating} >= ${Number(minRating)}`);
    }
    if (hasSite && typeof hasSite === 'string' && hasSite !== 'all') {
      // Legacy imports store 'non' for "no site": treat it as 'pas_de_site'.
      conditions.push(
        hasSite === 'pas_de_site'
          ? inArray(contacts.hasSite, ['pas_de_site', 'non'])
          : eq(contacts.hasSite, hasSite)
      );
    }
    // Même définition que le contrat de métriques : un téléphone composé
    // uniquement d'espaces n'est pas joignable. Sans le btrim, la liste
    // pouvait compter une fiche que `portfolio` excluait.
    if (country && typeof country === 'string' && ['CH', 'FR', 'DE'].includes(country)) {
      conditions.push(eq(contacts.country, country));
    }
    if (reach === 'true') {
      conditions.push(sql`btrim(COALESCE(${contacts.phone}, '')) <> ''`);
    }
    if (reach === 'false') {
      conditions.push(sql`btrim(COALESCE(${contacts.phone}, '')) = ''`);
    }
    if (city === '__empty__') {
      conditions.push(sql`(${contacts.city} IS NULL OR ${contacts.city} = '')`);
    } else if (city && typeof city === 'string' && city !== 'all') {
      // Un filtre copié depuis une ancienne URL peut encore porter un alias :
      // on résout vers la forme stockée. Aucune règle de couverture ici.
      const canonicalCity = applyCityAlias(city, await loadCityAliasMap());
      conditions.push(eq(contacts.city, canonicalCity ?? city));
    }
    if (minReviews && typeof minReviews === 'string') {
      conditions.push(sql`${contacts.googleReviews} >= ${Number(minReviews)}`);
    }
    if (hasReviews === 'true') {
      conditions.push(sql`${contacts.googleReviews} IS NOT NULL`);
    }
    // Language filter: 'de'/'fr'/'it'/'en', or '__empty__' for undetermined.
    if (language === '__empty__') {
      conditions.push(isNull(contacts.language));
    } else if (language && typeof language === 'string' && language !== 'all') {
      conditions.push(eq(contacts.language, language));
    }
    // Archived prospects are hidden by default. contacts is the parent of calls,
    // deals and referrals with ON DELETE CASCADE, so deletion is not offered.
    if (archived === 'only') {
      conditions.push(sql`${contacts.archivedAt} IS NOT NULL`);
    } else if (archived !== 'include') {
      conditions.push(sql`${contacts.archivedAt} IS NULL`);
    }

    // Opt-out. Default ('exclude') keeps flagged businesses out of every list;
    // 'only' shows just those, so they stay reachable for auditing.
    if (dnc === 'only') {
      conditions.push(sql`${contacts.dnc} = 1`);
    } else if (dnc !== 'include') {
      conditions.push(sql`coalesce(${contacts.dnc}, 0) = 0`);
    }

    // MASQUAGE — préférence de vue PAR UTILISATEUR (Lot 3).
    //
    // C'est ICI, et ICI SEULE, que le masquage agit. Le contrat de métriques,
    // le pipeline, les KPI et l'export ne le connaissent pas : masquer un
    // prospect ne change donc AUCUN chiffre, il change seulement ce que
    // l'appelant VOIT dans sa liste.
    //
    //   hidden=exclude (défaut) → les prospects masqués par l'appelant sortent
    //   hidden=include           → la liste les montre (vue « masqués » incluse)
    //   hidden=only              → uniquement ceux-ci (vue « masqués »)
    if (hidden === 'only') {
      conditions.push(hiddenByUser(req.user!.userId));
    } else if (hidden !== 'include') {
      conditions.push(notHiddenByUser(req.user!.userId));
    }

    // « À appeler aujourd'hui » — la population de travail du rep.
    if (dueToday === 'true') {
      conditions.push(dueTodayCondition(req));
    }

    // Calling history filter. The phoning queue wants leads never called before
    // (excludeCalled), but a rep also needs the reverse: the companies they
    // already worked, which is what they were unable to find before.
    if (excludeCalled === 'true') {
      const sub = isAdmin(req)
        ? sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id}`
        : sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id} AND calls.user_id = ${req.user!.userId}`;
      conditions.push(sql`NOT EXISTS (${sub})`);
    } else if (called === 'only') {
      const sub = isAdmin(req)
        ? sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id}`
        : sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id} AND calls.user_id = ${req.user!.userId}`;
      conditions.push(sql`EXISTS (${sub})`);
    } else if (called === 'never') {
      const sub = isAdmin(req)
        ? sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id}`
        : sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id} AND calls.user_id = ${req.user!.userId}`;
      conditions.push(sql`NOT EXISTS (${sub})`);
    }

    if (conditions.length > 0) {
      const whereClause = and(...conditions);
      query = query.where(whereClause) as typeof query;
      countQuery = countQuery.where(whereClause) as typeof countQuery;
    }

    const sortField = typeof sortBy === 'string' ? sortBy : 'opportunity';
    const sortDirection = sortDir === 'asc' ? asc : desc;

    const sortColumnMap: Record<string, any> = {
      businessName: contacts.businessName,
      contactName: contacts.contactName,
      phone: contacts.phone,
      city: contacts.city,
      activity: contacts.activity,
      stage: contacts.stage,
      hasSite: contacts.hasSite,
      googleRating: contacts.googleRating,
      googleReviews: contacts.googleReviews,
      created_at: contacts.createdAt,
      // Sort key for the "Dernier appel" column. Without it the header would
      // silently fall back to created_at and the arrow would lie.
      lastCall: sql`(SELECT MAX(c.date) FROM calls c WHERE c.contact_id = ${contacts.id})`,
    };

    // 'non' is the legacy value for "no site" (see hasSite handling above): count it
    // like 'pas_de_site' so legacy rows are not under-ranked, mirroring lib/utils.ts.
    const opportunityExpr = sql`CASE WHEN ${contacts.hasSite} IN ('pas_de_site','non') THEN 2 ELSE 0 END
      + CASE WHEN ${contacts.phone} IS NOT NULL AND ${contacts.phone} != '' THEN 2 ELSE 0 END
      + CASE WHEN ${contacts.googleRating} >= 4.5 THEN 1 ELSE 0 END
      + CASE WHEN ${contacts.googleReviews} >= 20 THEN 1 ELSE 0 END`;

    let orderedQuery: typeof query;
    if (sortField === 'opportunity') {
      // contacts.id as final tiebreaker keeps the order stable across fetches,
      // otherwise "lead 3 of 340" can drift between requests.
      orderedQuery = query.orderBy(desc(opportunityExpr), desc(contacts.createdAt), desc(contacts.id)) as typeof query;
    } else {
      const sortCol = sortColumnMap[sortField] || contacts.createdAt;
      orderedQuery = query.orderBy(sortDirection(sortCol)) as typeof query;
    }

    const allContacts = await orderedQuery.limit(limit).offset(offset);
    const total = (await countQuery)[0]?.value ?? 0;

    // Calling history for the rows on this page only, fetched separately so the
    // contact projection above can never lose a column.
    //
    // Enrichment must never be able to fail the primary read. An unguarded query
    // here is what turned a cosmetic column into a full outage of the prospect
    // list, so a failure degrades to "no history shown" instead of a 500.
    let callInfo: Record<number, { lastCallAt: any; lastCallResult: string; callCount: number; nextStepAt: any; nextStep: string | null }> = {};
    try {
      callInfo = await loadCallInfo(
        allContacts.map((c: any) => c.id),
        isAdmin(req) ? null : req.user!.userId,
      );
    } catch (err) {
      console.error('Call history enrichment failed, serving list without it:', err);
    }
    const withCalls = allContacts.map((c: any) => ({
      ...c,
      lastCallAt: callInfo[c.id]?.lastCallAt ?? null,
      lastCallResult: callInfo[c.id]?.lastCallResult ?? null,
      callCount: callInfo[c.id]?.callCount ?? 0,
      // La prochaine action : la date ET le texte de ce que l'agent a promis.
      // C'est la colonne « prochaine action » de l'écran Prospects — sans le
      // texte, le rep devrait ouvrir la fiche pour savoir quoi faire.
      nextStepAt: callInfo[c.id]?.nextStepAt ?? null,
      nextStep: callInfo[c.id]?.nextStep ?? null,
    }));

    // P1.5 — l'agent ne reçoit que les champs utiles à l'appel. `nextStepAt`
    // vient de SON dernier appel (loadCallInfo est déjà filtré sur son
    // userId), jamais de celui d'un pair. L'admin garde son payload complet.
    const payload = isAdmin(req)
      ? withCalls
      : projectContacts(withCalls, req.user);

    res.json({ contacts: payload, total, page, limit });
  } catch (error) {
    console.error('Get contacts error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/activities', authMiddleware, async (_req, res) => {
  try {
    // Même défaut que /cities : la table entière partait en clair pour produire
    // une liste de quelques centaines d'activités, puis était dédupliquée en
    // JavaScript avec Array#indexOf, soit une complexité carrée qui bloquait
    // l'event loop pendant des dizaines de secondes. La déduplication se fait
    // donc en SQL (DISTINCT) : le filtre mémoire ne porte plus que sur un
    // résultat déjà distinct, donc linéaire.
    const rows = await db
      .selectDistinct({ activity: contacts.activity })
      .from(contacts)
      .where(sql`${contacts.activity} IS NOT NULL AND ${contacts.activity} != ''`);
    const activities = rows
      .map((r: any) => r.activity)
      .filter((v: string, i: number, a: string[]) => a.indexOf(v) === i)
      .sort();
    res.json(activities);
  } catch (error) {
    console.error('Get activities error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/cities', authMiddleware, async (_req, res) => {
  try {
    // Deduplication happens in SQL. The table holds tens of thousands of rows
    // for barely 1 500 distinct cities: shipping them all over the wire and
    // then filtering with Array#indexOf was quadratic and blocked the event
    // loop for tens of seconds, which blew the 20 s gate timeout half the time.
    // DISTINCT returns each city once, so the in-memory pass is now linear.
    const rows = await db
      .selectDistinct({ city: contacts.city })
      .from(contacts)
      .where(sql`${contacts.city} IS NOT NULL AND ${contacts.city} != ''`);
    const cities = rows
      .map((r: any) => r.city)
      .filter((v: string, i: number, a: string[]) => a.indexOf(v) === i)
      .sort();
    res.json(cities);
  } catch (error) {
    console.error('Get cities error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/* ------------------------------------------------------------------ *
 * ESPACE PROSPECT — préférences de vue, vues enregistrées, dossier
 * ------------------------------------------------------------------ *
 *
 * Ces routes sont enregistrées AVANT `/:id` : sinon `preferences` et
 * `saved-views` seraient parsés comme un identifiant de prospect.
 */

/**
 * Les prospects que l'appelant a MASQUÉS.
 *
 * Le masquage est une préférence de vue, par utilisateur : l'agent A masque
 * un prospect, l'agent B et l'admin le voient toujours. Cette route renvoie
 * donc les SEULES préférences de l'appelant — jamais celles d'un autre.
 */
router.get('/preferences/hidden', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const uid = req.user!.userId;
    // TOUJOURS les préférences de l'appelant, jamais celles d'un pair — y
    // compris pour un admin. Le masquage est personnel : l'admin voit tous les
    // prospects dans sa liste, mais sa vue « masqués » ne doit pas prétendre
    // qu'il a masqué ce qu'un agent a masqué (« Rétablir » ne supprimerait
    // alors aucune ligne).
    const conditions = [eq(contactPreferences.userId, uid)];
    // Un agent ne voit que SES prospects : une préférence portant un prospect
    // réassigné à un pair ne lui est pas renvoyée.
    if (!isAdmin(req)) {
      conditions.push(sql`EXISTS (
        SELECT 1 FROM contacts c
         WHERE c.id = ${contactPreferences.contactId}
           AND c.assigned_to = ${uid}
      )`);
    }
    const rows = await db
      .select({
        contactId: contactPreferences.contactId,
        hiddenAt: contactPreferences.hiddenAt,
      })
      .from(contactPreferences)
      .where(and(...conditions))
      .orderBy(desc(contactPreferences.hiddenAt));

    res.json({
      contactIds: rows.map((r) => r.contactId),
      hidden: rows.map((r) => ({ contactId: r.contactId, hiddenAt: r.hiddenAt })),
      total: rows.length,
    });
  } catch (error) {
    console.error('Hidden contacts error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Masque un prospect POUR L'APPELANT.
 *
 * Ce que la route NE fait PAS, et qui est aussi important :
 *   * elle ne modifie pas `contacts` — le prospect reste actif, joignable,
 *     compté dans le portefeuille et dans le pipeline ;
 *   * elle ne touche à aucun KPI : masquer est une façon de regarder, pas une
 *     façon de Classer un prospect dans le vide ;
 *   * elle ne masque rien pour les autres : ni l'admin, ni les pairs.
 *
 * L'accès est celui de P1.5 (`canAccessContact`) : un rep ne masque que ce
 * qu'il a le droit de voir, et un prospect d'un pair répond 404 — pas 403,
 * qui confirmerait l'existence de la fiche.
 */
router.post('/:id/hide', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const uid = req.user!.userId;
    const allowed = await canAccessContact(req.user, id);
    if (!allowed) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }

    const hiddenAt = new Date();
    // Idempotent : masquer deux fois le même prospect met à jour la ligne
    // (contrainte unique (user_id, contact_id)), il n'en crée pas une seconde.
    await db.insert(contactPreferences)
      .values({ userId: uid, contactId: id, hiddenAt })
      .onConflictDoUpdate({
        target: [contactPreferences.userId, contactPreferences.contactId],
        set: { hiddenAt },
      });

    await audit({
      entity: 'contact_preference',
      entityId: id,
      action: 'hide',
      actorUserId: uid,
      before: { hidden: false },
      after: { hidden: true, hiddenAt },
    });

    res.json({ contactId: id, hidden: true, hiddenAt });
  } catch (error) {
    console.error('Hide contact error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Réaffiche un prospect pour l'appelant.
 *
 * Seule la LIGNE DE PRÉFÉRENCE de l'appelant est supprimée : ni `contacts`, ni
 * l'historique, ni les métriques. La route est volontairement sans contrôle
 * d'ownership sur le prospect — c'est la préférence de l'appelant qu'elle
 * supprime, pas la fiche — et idempotente : réafficher un prospect déjà
 * visible répond 200 sans rien écrire.
 */
router.post('/:id/unhide', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const uid = req.user!.userId;
    const deleted = await db
      .delete(contactPreferences)
      .where(and(
        eq(contactPreferences.userId, uid),
        eq(contactPreferences.contactId, id),
      ))
      .returning({ contactId: contactPreferences.contactId });

    if (deleted.length > 0) {
      await audit({
        entity: 'contact_preference',
        entityId: id,
        action: 'unhide',
        actorUserId: uid,
        before: { hidden: true },
        after: { hidden: false },
      });
    }

    res.json({ contactId: id, hidden: false, changed: deleted.length > 0 });
  } catch (error) {
    console.error('Unhide contact error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/* --- Vues enregistrées (par utilisateur, côté serveur) ------------------ */

const savedViewSchema = z.object({
  name: z.string().trim().min(1, 'Le nom de la vue est requis').max(60),
  // Les filtres sont ceux de `GET /api/contacts` : `stage`, `city`, `reach`,
  // `called`, `dueToday`… Un objet de chaînes, jamais un objet arbitraire.
  filters: z.record(z.string().max(200)).default({}),
  isDefault: z.boolean().optional(),
});

const savedViewUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  filters: z.record(z.string().max(200)).optional(),
  isDefault: z.boolean().optional(),
});

router.get('/saved-views', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select()
      .from(contactSavedViews)
      .where(eq(contactSavedViews.userId, req.user!.userId))
      .orderBy(asc(contactSavedViews.name));
    res.json({ views: rows });
  } catch (error) {
    console.error('Saved views error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/saved-views', authMiddleware, validate(savedViewSchema), async (req: AuthRequest, res: Response) => {
  try {
    const uid = req.user!.userId;
    const { name, filters, isDefault } = req.body;
    const view = await db.transaction(async (tx) => {
      // AU PLUS UNE vue par défaut par utilisateur (index partiel unique).
      // On désactive les autres AVANT d'insérer, sinon l'index refuse.
      if (isDefault === true) {
        await tx
          .update(contactSavedViews)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(and(
            eq(contactSavedViews.userId, uid),
            eq(contactSavedViews.isDefault, true),
          ));
      }
      const [row] = await tx
        .insert(contactSavedViews)
        .values({ userId: uid, name, filters, isDefault: isDefault === true })
        .returning();
      return row;
    });
    res.status(201).json(view);
  } catch (error) {
    const duplicate = uniqueViolationMessage(error);
    if (duplicate) {
      res.status(409).json({ error: 'Une vue porte déjà ce nom.' });
      return;
    }
    console.error('Create saved view error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/saved-views/:id', authMiddleware, validate(savedViewUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Vue introuvable' });
      return;
    }
    const uid = req.user!.userId;
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (req.body.name !== undefined) patch.name = req.body.name;
    if (req.body.filters !== undefined) patch.filters = req.body.filters;
    if (req.body.isDefault !== undefined) patch.isDefault = req.body.isDefault;

    const view = await db.transaction(async (tx) => {
      // La vue doit être celle de l'appelant : une vue d'un autre rep n'existe
      // pas pour lui (404, pas 403 — on ne confirme pas son existence).
      const [existing] = await tx
        .select({ id: contactSavedViews.id })
        .from(contactSavedViews)
        .where(and(
          eq(contactSavedViews.id, id),
          eq(contactSavedViews.userId, uid),
        ))
        .limit(1);
      if (!existing) return null;

      if (req.body.isDefault === true) {
        await tx
          .update(contactSavedViews)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(and(
            eq(contactSavedViews.userId, uid),
            eq(contactSavedViews.isDefault, true),
            sql`${contactSavedViews.id} <> ${id}`,
          ));
      }
      const [row] = await tx
        .update(contactSavedViews)
        .set(patch)
        .where(eq(contactSavedViews.id, id))
        .returning();
      return row;
    });

    if (!view) {
      res.status(404).json({ error: 'Vue introuvable' });
      return;
    }
    res.json(view);
  } catch (error) {
    const duplicate = uniqueViolationMessage(error);
    if (duplicate) {
      res.status(409).json({ error: 'Une vue porte déjà ce nom.' });
      return;
    }
    console.error('Update saved view error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/saved-views/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Vue introuvable' });
      return;
    }
    const deleted = await db
      .delete(contactSavedViews)
      .where(and(
        eq(contactSavedViews.id, id),
        eq(contactSavedViews.userId, req.user!.userId),
      ))
      .returning({ id: contactSavedViews.id });
    if (deleted.length === 0) {
      res.status(404).json({ error: 'Vue introuvable' });
      return;
    }
    res.json({ success: true, id });
  } catch (error) {
    console.error('Delete saved view error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * DOSSIER DU PROSPECT — la charge utile du panneau latéral (drawer).
 *
 * UN appel, tout le nécessaire : identité, activité, notes, campagne et
 * coaching. Le panneau s'ouvre sur un clic sur le nom, il ne doit pas
 * déclencher cinq requêtes et laisser l'agent devant un écran vide.
 *
 * RÈGLES DE LECTURE (celles de P1.5, pas d'autres) :
 *   * un agent n'accède qu'à un prospect qui lui est assigné ou qu'il a
 *     activement claimé (404 sinon, pour ne pas confirmer l'existence de la
 *     fiche d'un pair) ;
 *   * un agent ne voit que SES appels, SES revues publiées et les notes
 *     partagées du dossier ;
 *   * l'admin voit tout, sans projection.
 */
router.get('/:id/dossier', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const uid = req.user!.userId;
    const admin = isAdmin(req);

    const row = (await db.select().from(contacts).where(eq(contacts.id, id)))[0];
    if (!row) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    if (!admin) {
      const allowed = await canAgentAccessContact(id, uid);
      if (!allowed) {
        res.status(404).json({ error: 'Prospect non trouvé' });
        return;
      }
    }

    // Appels : ceux de l'agent pour un agent, tous pour l'admin.
    const callConditions = [eq(calls.contactId, id)];
    if (!admin) callConditions.push(eq(calls.userId, uid));
    const callRows = await db
      .select({
        id: calls.id,
        date: calls.date,
        result: calls.result,
        duration: calls.duration,
        notes: calls.notes,
        nextStep: calls.nextStep,
        nextStepAt: calls.nextStepAt,
        userName: calls.userName,
      })
      .from(calls)
      .where(and(...callConditions))
      .orderBy(desc(calls.date), desc(calls.id))
      .limit(25);

    const callCountRows = await db
      .select({ value: count() })
      .from(calls)
      .where(and(...callConditions));

    // Notes internes du dossier.
    const noteRows = await db
      .select({
        id: contactNotes.id,
        body: contactNotes.body,
        tags: contactNotes.tags,
        createdAt: contactNotes.createdAt,
        authorName: sql<string | null>`coalesce(${contactNotes.authorName}, ${users.name})`,
      })
      .from(contactNotes)
      .leftJoin(users, eq(contactNotes.authorId, users.id))
      .where(eq(contactNotes.contactId, id))
      .orderBy(desc(contactNotes.createdAt))
      .limit(50);

    // Campagne : la file dont fait partie le prospect.
    const campaignRows = await db
      .select({ id: campaigns.id, name: campaigns.name, status: campaigns.status })
      .from(queueItems)
      .innerJoin(campaigns, eq(queueItems.campaignId, campaigns.id))
      .where(eq(queueItems.contactId, id))
      .orderBy(desc(queueItems.id))
      .limit(1);

    // Briefs récents adressés au lecteur. Un brief est global (pas rattaché à
    // un prospect), mais il porte les consignes de la journée : le panneau
    // « Activité » les rappelle sans obliger le rep à quitter sa fiche.
    // Un agent ne reçoit que les briefs qui le ciblent (pas ceux d'un pair).
    const briefRows = await db
      .select({
        id: briefs.id,
        title: briefs.title,
        body: briefs.body,
        createdAt: briefs.createdAt,
      })
      .from(briefs)
      .where(admin ? sql`TRUE` : sql`${uid} = ANY(${briefs.targetUserIds})`)
      .orderBy(desc(briefs.createdAt))
      .limit(3);

    // Coaching : les revues PUBLIÉES de ce prospect. Un agent ne voit que
    // SES revues (isolation P3.3) ; l'admin voit toutes les publiées.
    const reviewConditions = [
      eq(callReviews.status, 'published'),
      eq(calls.id, callReviews.callId),
      eq(calls.contactId, id),
    ];
    if (!admin) reviewConditions.push(eq(callReviews.agentId, uid));
    const reviewRows = await db
      .select({
        id: callReviews.id,
        callId: callReviews.callId,
        score: callReviews.score,
        strengths: callReviews.strengths,
        improvements: callReviews.improvements,
        tags: callReviews.tags,
        publishedAt: callReviews.publishedAt,
        createdAt: callReviews.createdAt,
      })
      .from(callReviews)
      .innerJoin(calls, eq(calls.id, callReviews.callId))
      .where(and(...reviewConditions))
      .orderBy(desc(callReviews.createdAt))
      .limit(20);

    // Axes d'objection : ce qui a bloqué sur CE prospect. Comme les appels et
    // les revues, un agent ne voit QUE ses propres axes : une objection notée
    // par un pair ne doit pas circuler par le panneau latéral.
    const objectionConditions = [eq(calls.contactId, id), isNotNull(calls.objection)];
    if (!admin) objectionConditions.push(eq(calls.userId, uid));
    const objectionRows = await db
      .select({
        objection: calls.objection,
        occurrences: sql<number>`count(*)::int`,
      })
      .from(calls)
      .where(and(...objectionConditions))
      .groupBy(calls.objection)
      .orderBy(desc(sql`count(*)`));

    // Le prospect est-il masqué par l'appelant ?
    const hiddenRows = await db
      .select({ hiddenAt: contactPreferences.hiddenAt })
      .from(contactPreferences)
      .where(and(
        eq(contactPreferences.userId, uid),
        eq(contactPreferences.contactId, id),
      ))
      .limit(1);

    const lastCall = callRows[0] ?? null;

    res.json({
      contact: projectContact({
        ...row,
        lastCallAt: lastCall?.date ?? null,
        lastCallResult: lastCall?.result ?? null,
        callCount: Number(callCountRows[0]?.value ?? 0),
        nextStepAt: lastCall?.nextStepAt ?? null,
        nextStep: lastCall?.nextStep ?? null,
      }, req.user),
      hidden: hiddenRows.length > 0,
      hiddenAt: hiddenRows[0]?.hiddenAt ?? null,
      campaign: campaignRows[0] ?? null,
      calls: callRows,
      notes: noteRows,
      briefs: briefRows,
      coaching: {
        reviews: reviewRows,
        objections: objectionRows.map((o) => ({
          objection: o.objection,
          occurrences: Number(o.occurrences),
        })),
      },
    });
  } catch (error) {
    console.error('Contact dossier error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Server-side pipeline buckets. The board needs one count + a card sample per
// column; fetching 500 rows client-side to compute both wasted bandwidth and
// made the count lie as soon as the data exceeded the cap. Registered before
// GET /:id, else 'pipeline' is parsed as an id.
//
// E0.2 : les compteurs viennent du contrat unique `services/metrics.ts`.
// Population = portefeuille actionnable (actif, non DNC, téléphone présent),
// donc les totaux Pipeline et Prospects parlent enfin du même ensemble. Le
// plafond de 50 cartes ne s'applique QU'AUX cartes : `total` reste le compte
// SQL complet, et le front n'a plus le droit de le recalculer par soustraction.
router.get('/pipeline', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const includeTerminal = req.query.includeTerminal === '1';
    const metrics = await getContactMetrics(req.user!);
    const stageList: ContactStage[] = includeTerminal
      ? [...CONTACT_STAGES]
      : [...OPEN_PIPELINE_STAGES];
    const portfolio = portfolioContactCondition(req.user!);

    // One light sample query per column (card preview), newest activity first.
    // COALESCE(stage, 'identifie') keeps legacy NULL stages in their column,
    // matching the metrics contract instead of silently dropping them.
    const samples = await Promise.all(stageList.map((s) =>
      db.select().from(contacts)
        .where(and(portfolio, sql`COALESCE(${contacts.stage}, 'identifie') = ${s}`))
        .orderBy(desc(contacts.updatedAt), desc(contacts.id))
        .limit(PIPELINE_CARD_LIMIT),
    ));
    const buckets: Record<string, { total: number; cards: any[] }> = {};
    stageList.forEach((s, i) => {
      buckets[s] = {
        // Pour une étape ouverte, portfolio === pipeline. Pour une étape
        // terminale incluse explicitement, portfolio est le bon compte.
        total: metrics.byStage[s]?.portfolio ?? 0,
        cards: samples[i],
      };
    });
    const total = stageList.reduce((acc, s) => acc + (buckets[s]?.total ?? 0), 0);

    res.json({
      buckets,
      total,
      includeTerminal,
      cardLimit: PIPELINE_CARD_LIMIT,
      metrics,
      exclusions: metrics.exclusions,
    });
  } catch (error) {
    console.error('Pipeline buckets error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Export CSV des prospects — RÉSERVÉ À L'ADMINISTRATEUR.
 *
 * L'export est un outil de pilotage, pas de terrain : il sort de l'application
 * un fichier qui circule ensuite par mail. Un démarcheur n'a donc pas à
 * exporter, même son propre portefeuille. La condition de portefeuille plus bas
 * est conservée comme défense en profondeur : si le garde RBAC venait à sauter,
 * un rep retomberait sur SES prospects, jamais sur la file partagée.
 */
router.get('/export', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { search, stage, activity, minRating, hasSite, city, country, reach, minReviews, hasReviews, dnc, language, ids, archived, assignedTo, dueToday, called, excludeCalled } = req.query;

    let query = db.select().from(contacts);
    const conditions = [];

    if (!isAdmin(req)) {
      conditions.push(ownershipCondition(req));
    }

    // An explicit selection is exclusive: "export these 12 rows" exports those
    // 12 rows. Applying the filters as well would silently drop selected rows
    // that no longer match the current view.
    const selectedIds = typeof ids === 'string' && ids.length > 0
      ? ids.split(',').map(v => Number(v.trim())).filter(v => Number.isInteger(v) && v > 0)
      : [];
    const onlySelection = selectedIds.length > 0;

    if (onlySelection) {
      conditions.push(inArray(contacts.id, selectedIds));
    }

    if (!onlySelection && search && typeof search === 'string') {
      conditions.push(searchCondition(search));
    }
    if (!onlySelection) {
      if (stage && typeof stage === 'string' && stage !== 'all') conditions.push(eq(contacts.stage, stage));
      if (dnc === 'only') {
        conditions.push(sql`${contacts.dnc} = 1`);
      } else if (dnc !== 'include') {
        conditions.push(sql`coalesce(${contacts.dnc}, 0) = 0`);
      }
      // The web export used to drop the language filter entirely, so exporting
      // "German" silently returned every language.
      if (language === '__empty__') {
        conditions.push(isNull(contacts.language));
      } else if (language && typeof language === 'string' && language !== 'all') {
        conditions.push(eq(contacts.language, language));
      }
      if (activity && typeof activity === 'string') conditions.push(eq(contacts.activity, activity));
      if (minRating && typeof minRating === 'string') conditions.push(sql`${contacts.googleRating} >= ${Number(minRating)}`);
      if (hasSite && typeof hasSite === 'string' && hasSite !== 'all') conditions.push(hasSite === 'pas_de_site' ? inArray(contacts.hasSite, ['pas_de_site', 'non']) : eq(contacts.hasSite, hasSite));
      if (reach === 'true') conditions.push(sql`btrim(COALESCE(${contacts.phone}, '')) <> ''`);
      if (reach === 'false') conditions.push(sql`btrim(COALESCE(${contacts.phone}, '')) = ''`);
    }
    if (!onlySelection) {
      if (country && typeof country === 'string' && ['CH', 'FR', 'DE'].includes(country)) {
        conditions.push(eq(contacts.country, country));
      }
      if (city === '__empty__') conditions.push(sql`(${contacts.city} IS NULL OR ${contacts.city} = '')`);
      else if (city && typeof city === 'string' && city !== 'all') {
        const canonicalCity = applyCityAlias(city, await loadCityAliasMap());
        conditions.push(eq(contacts.city, canonicalCity ?? city));
      }
      if (minReviews && typeof minReviews === 'string') conditions.push(sql`${contacts.googleReviews} >= ${Number(minReviews)}`);
      if (hasReviews === 'true') conditions.push(sql`${contacts.googleReviews} IS NOT NULL`);

      // « À appeler aujourd'hui » : même prédicat que la liste (`dueTodayCondition`)
      // pour que le fichier exporté contienne EXACTEMENT la population affichée.
      // Sans lui, l'écran par défaut montrait la journée et l'export sortait
      // tout le portefeuille.
      if (dueToday === 'true') conditions.push(dueTodayCondition(req));

      // Historique d'appel : miroir strict de la liste (`excludeCalled`, `called`).
      // L'UI envoyait déjà ces paramètres mais l'export les ignorait : exporter
      // « jamais appelés » rendait aussi les prospects déjà travaillés.
      if (excludeCalled === 'true' || called === 'never') {
        const sub = isAdmin(req)
          ? sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id}`
          : sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id} AND calls.user_id = ${req.user!.userId}`;
        conditions.push(sql`NOT EXISTS (${sub})`);
      } else if (called === 'only') {
        const sub = isAdmin(req)
          ? sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id}`
          : sql`SELECT 1 FROM calls WHERE calls.contact_id = ${contacts.id} AND calls.user_id = ${req.user!.userId}`;
        conditions.push(sql`EXISTS (${sub})`);
      }
    }

    // Le filtre de portefeuille manquait purement et simplement ici : exporter
    // « non assignés » renvoyait TOUTE la base à l'admin, et le portefeuille
    // entier au rep. Un export qui ignore un filtre affiché est un export faux,
    // et il part en pièce jointe : il circule.
    if (!onlySelection && assignedTo && typeof assignedTo === 'string' && assignedTo !== 'all') {
      if (assignedTo === 'me') {
        conditions.push(eq(contacts.assignedTo, req.user!.userId));
      } else if (assignedTo === 'unassigned' || assignedTo === 'none') {
        conditions.push(isNull(contacts.assignedTo));
      } else {
        const ownerId = Number(assignedTo);
        if (Number.isInteger(ownerId) && ownerId > 0) {
          conditions.push(eq(contacts.assignedTo, ownerId));
        }
      }
    }

    // Mirror the list route: a CSV export is a prospect list, so archived rows
    // stay hidden unless the caller explicitly asks for them. Without this the
    // export leaked every archived prospect the table already hides.
    if (archived === 'only') {
      conditions.push(sql`${contacts.archivedAt} IS NOT NULL`);
    } else if (archived !== 'include') {
      conditions.push(sql`${contacts.archivedAt} IS NULL`);
    }

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    // 10 001 pour DÉTECTER le dépassement, pas pour le subir : un `.limit(10000)`
    // rendait un fichier de 10 000 lignes sur 28 342 sans le dire, et ce fichier
    // part ensuite en pièce jointe. Un export tronqué qui a l'air complet est
    // plus dangereux qu'un export refusé : il fait décider sur des chiffres faux.
    const allContacts = await query.limit(10001);

    if (allContacts.length > 10000) {
      res.status(422).json({
        error: 'Export trop volumineux',
        message: 'Plus de 10 000 prospects correspondent à ces filtres. Affinez-les (ville, étape, portefeuille) : un fichier tronqué serait trompeur.',
        limite: 10000,
      });
      return;
    }

    const sanitize = (v: any) => {
      const s = String(v ?? '');
      // Prevent CSV formula injection
      return /^[=+\-@]/.test(s) ? `'${s}` : s;
    };

    const header = 'Entreprise,Contact,Téléphone,Email,Activité,Ville,Note Google,Avis,Site,Stage\n';
    const rows = allContacts.map((c: any) =>
      [
        `"${sanitize(c.businessName).replace(/"/g, '""')}"`,
        `"${sanitize(c.contactName || '').replace(/"/g, '""')}"`,
        `"${sanitize(c.phone || '').replace(/"/g, '""')}"`,
        `"${sanitize(c.email || '').replace(/"/g, '""')}"`,
        `"${sanitize(c.activity || '').replace(/"/g, '""')}"`,
        `"${sanitize(c.city || '').replace(/"/g, '""')}"`,
        c.googleRating || '',
        c.googleReviews || '',
        `"${sanitize(c.hasSite || '').replace(/"/g, '""')}"`,
        `"${sanitize(c.stage || '').replace(/"/g, '""')}"`,
      ].join(',')
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=prospects_export_${Date.now()}.csv`);
    res.send('\uFEFF' + header + rows);
  } catch (error) {
    console.error('Export contacts error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const contact = (await db.select().from(contacts).where(eq(contacts.id, id)))[0];
    if (!contact) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }

    if (isAdmin(req)) {
      // Admin : payload inchangé.
      res.json(contact);
      return;
    }

    // P1.5 — un agent n'accède qu'à un prospect qui lui est assigné ou qu'il
    // a activement claimé. Réponse 404 (et non 403) pour ne pas confirmer
    // l'existence d'une fiche appartenant à un pair.
    const allowed = await canAgentAccessContact(id, req.user!.userId);
    if (!allowed) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }

    // `lastCallAt` / `nextStepAt` sont ceux de SES appels : l'activité d'un
    // pair n'est pas une donnée de la fiche agent.
    const lastCall = (await db
      .select({ date: calls.date, nextStepAt: calls.nextStepAt })
      .from(calls)
      .where(and(eq(calls.contactId, id), eq(calls.userId, req.user!.userId)))
      .orderBy(desc(calls.date), desc(calls.id))
      .limit(1))[0];

    res.json(projectContact({
      ...contact,
      lastCallAt: lastCall?.date ?? null,
      nextStepAt: lastCall?.nextStepAt ?? null,
    }, req.user));
  } catch (error) {
    console.error('Get contact error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Stage timeline of a prospect, newest first. Same access rule as the record
// itself (`canReadContact`) : un rep ne voit que SES prospects, l'admin voit
// tout, la file partagée est réservée à l'admin.
router.get('/:id/history', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const contact = (await db.select({ assignedTo: contacts.assignedTo })
      .from(contacts).where(eq(contacts.id, id)))[0];
    if (!contact) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    if (!canReadContact(req.user, contact)) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }
    const rows = await db.select({
      id: contactStageHistory.id,
      fromStage: contactStageHistory.fromStage,
      toStage: contactStageHistory.toStage,
      changedBy: contactStageHistory.changedBy,
      // Nom figé prioritaire : l'historique d'étapes doit rester nominatif après
      // la suppression du compte qui a changé l'étape.
      changedByName: sql<string | null>`coalesce(${contactStageHistory.changedByName}, ${users.name})`,
      createdAt: contactStageHistory.createdAt,
    })
      .from(contactStageHistory)
      .leftJoin(users, eq(contactStageHistory.changedBy, users.id))
      .where(eq(contactStageHistory.contactId, id))
      .orderBy(desc(contactStageHistory.createdAt), desc(contactStageHistory.id))
      .limit(50);
    res.json(rows);
  } catch (error) {
    console.error('Stage history error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/', authMiddleware, validate(contactSchema), async (req: AuthRequest, res: Response) => {
  try {
    const {
      businessName, contactName, phone, email, activity, city, country,
      googleRating, googleReviews, hasSite, siteUrl, siteStatus,
      source, stage, objection, notes
    } = req.body;

    if (!businessName) {
      res.status(400).json({ error: 'Le nom du commerce est requis' });
      return;
    }

    // D14 — la ville est écrite sous sa forme canonique. Aucun alias n'est
    // deviné : seule la table `city_aliases` décide de la forme finale.
    const cityAliases = await loadCityAliasMap();

    const [contact] = await db.insert(contacts).values({
      businessName,
      contactName: contactName || null,
      phone: phone || null,
      email: email || null,
      activity: activity || null,
      city: applyCityAlias(city, cityAliases),
      country: country || 'CH',
      googleRating: googleRating ?? null,
      googleReviews: googleReviews ?? null,
      hasSite: hasSite || 'pas_de_site',
      siteUrl: siteUrl || null,
      siteStatus: siteStatus || 'pas_de_site',
      source: source || 'google_maps',
      // ÉTAT INITIAL de création, pas une transition : la machine n'a pas
      // d'état « avant ». Le vocabulaire est verrouillé par `z.enum` (domaine).
      stage: stage || 'identifie',
      // L'admin ne détient jamais de portefeuille : une fiche créée par un
      // admin part à la file partagée, pas dans son portefeuille. Un agent ou
      // un manager qui crée une fiche en reste propriétaire.
      assignedTo: (ATTRIBUTION_TARGET_ROLES as readonly string[]).includes(req.user!.role)
        ? req.user!.userId
        : null,
      objection: objection || null,
      notes: notes || null,
    }).returning();
    // Trace d'audit AVANT l'annonce temps réel : la preuve d'écriture prime
    // sur la notification (si l'une des deux échoue, l'action est faite et
    // l'admin doit pouvoir le constater). `before` est null : avant cet
    // instant, le prospect n'existait pas.
    await audit({
      entity: 'contact',
      entityId: contact.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: contactAuditSnapshot(contact),
    });
    await emitEvent({
      req,
      kind: 'contact.created',
      contactIds: [contact.id],
      summary: `Prospect ajouté : « ${contact.businessName} »`,
      payload: { stage: contact.stage ?? null, source: contact.source ?? null },
    });
    res.json(contact);
  } catch (error) {
    console.error('Create contact error:', error);
    const duplicate = uniqueViolationMessage(error);
    if (duplicate) {
      res.status(409).json({ error: duplicate });
      return;
    }
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/bulk-stage', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { ids, stage } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0 || !stage) {
      res.status(400).json({ error: 'ids (array) and stage required' });
      return;
    }
    if (!isContactStage(stage)) {
      res.status(400).json({ error: 'Stage invalide' });
      return;
    }
    const targetStage = stage as ContactStage;
    const numericIds = [...new Set(ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0))];
    if (numericIds.length === 0) {
      res.status(400).json({ error: 'ids invalides' });
      return;
    }

    let targetIds: number[];
    if (isAdmin(req)) {
      targetIds = numericIds;
    } else {
      const rows = await db.select({ id: contacts.id }).from(contacts)
        .where(and(inArray(contacts.id, numericIds), ownershipCondition(req)));
      targetIds = rows.map((r) => r.id);
    }

    if (targetIds.length === 0) {
      res.json({ success: true, updated: 0 });
      return;
    }

    // UN SEUL EXÉCUTEUR : chaque prospect du lot passe par la machine. Les
    // fiches terminales, fusionnées ou anonymisées sont refusées et rapportées
    // au client au lieu d'être déplacées en silence. Le verrou est pris sur
    // toutes les lignes dans un ordre stable (id) pour éviter un deadlock.
    const outcome = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(contacts)
        .where(inArray(contacts.id, targetIds))
        .orderBy(asc(contacts.id))
        .for('update');

      const changed: ContactTransitionResult[] = [];
      const skipped: Array<{
        contactId: number;
        businessName: string;
        status: number;
        code: string;
        error: string;
        current: string | null;
        allowedTo: ContactStage[];
      }> = [];

      for (const row of rows) {
        try {
          const result = await applyContactTransition({
            contactId: row.id,
            to: targetStage,
            actorId: req.user!.userId,
            system: false,
            tx,
            emitEvent: false,
          });
          if (result.changed) changed.push(result);
        } catch (error) {
          if (error instanceof ContactTransitionError) {
            skipped.push({
              contactId: row.id,
              businessName: row.businessName,
              status: error.status,
              ...error.toJSON(),
              error: error.message,
            });
          } else {
            throw error;
          }
        }
      }
      return { changed, skipped };
    });

    if (outcome.changed.length === 0 && outcome.skipped.length > 0) {
      const first = outcome.skipped[0];
      res.status(first.status).json({
        error: first.error,
        code: first.code,
        current: first.current,
        allowedTo: first.allowedTo,
        updated: 0,
        skipped: outcome.skipped,
      });
      return;
    }

    // Le fil « En direct » reste lisible : un événement par prospect jusqu'à 10,
    // au-delà un seul résumé (éviter 1000 lignes pour un glissement de masse).
    if (outcome.changed.length > 0 && outcome.changed.length <= 10) {
      for (const result of outcome.changed) {
        await emitContactStageChanged(result, req.user?.role ?? null);
      }
    } else if (outcome.changed.length > 0) {
      await emitEvent({
        req,
        kind: 'contact.stage_changed',
        contactIds: outcome.changed.map((result) => result.contact.id),
        summary: `Étape « ${contactStageLabel(targetStage)} » appliquée à ${outcome.changed.length} prospects`,
        payload: { to: targetStage, count: outcome.changed.length, skipped: outcome.skipped.length },
      });
    }
    res.json({
      success: true,
      updated: outcome.changed.length,
      ...(outcome.skipped.length > 0 ? { skipped: outcome.skipped } : {}),
    });
  } catch (error) {
    console.error('Bulk stage error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------------------------------------------------------------------------
// AFFECTATION PAR VILLES — aperçu obligatoire, puis application confirmée
// ---------------------------------------------------------------------------

/** Nombre maximal de villes dans une seule requête (borne la taille du IN). */
const MAX_VILLES = 200;

/**
 * PLAFOND DUR d'une affectation par villes : 5 000 lignes.
 *
 * Pourquoi 5 000, et pas 1 000 ou 30 000 :
 *
 * - La base fait 39 260 prospects actifs : 29 815 en file partagée et 9 441 sur
 *   le SuperAdmin (mesuré). Un plafond à 5 000 rend mathématiquement impossible
 *   de vider la file partagée ou de dépouiller un rep en un seul appel : c'est
 *   la seule garantie qui tient même si l'admin se trompe de saisie sur
 *   `expectedCount`. Le plafond est donc choisi SOUS la taille des deux
 *   portefeuilles réels, pas au-dessus.
 * - Au-dessus : la plus grosse ville réelle (Neuchâtel) pèse 1 854 prospects,
 *   donc un territoire « ville + 2 voisines » passe sans jamais toucher au
 *   plafond. Au-delà de 5 000, l'opération n'a plus le profil d'un
 *   découpage géographique.
 * - Le refus n'a PAS de porte de sortie. Passer au-dessus impose de découper par
 *   ville : chaque découpe repasse alors par l'aperçu et par `expectedCount`,
 *   donc reste journalisée et opposable. Un drapeau « je confirme quand même »
 *   aurait exactement le même effet que pas de garde-fou du tout.
 */
const PLAFOND_AFFECTATION_VILLE = 5_000;

/** Taille d'un lot de lecture + écriture (curseur `id > dernierId`). */
const LOT_AFFECTATION = 500;

/**
 * Clé de comptage « IP + utilisateur », alignée sur `cleUtilisateur` du module
 * partagé `middleware/rateLimit.ts`.
 *
 * Le helper de ce module n'est pas exporté et ce fichier ne peut pas le
 * modifier : on en reproduit les deux règles (IP via `ipKeyGenerator` — jamais
 * l'IP brute, voir ERR_ERL_KEY_GEN_IPV6 — puis identifiant utilisateur). Sans
 * la partie utilisateur, tout un bureau partageant une IP se verrouillerait
 * mutuellement sur une opération de masse.
 */
const cleAffectation = (req: Request): string =>
  `${ipKeyGenerator(req.ip ?? '')}#${(req as AuthRequest).user?.userId ?? ''}`;

/**
 * Quota de l'APERÇU (POST /contacts/bulk-assign/preview) : 60 / 15 min.
 *
 * L'aperçu ne modifie rien mais fait deux `GROUP BY` sur `contacts` (index
 * `idx_contacts_city`) : il est appelé à chaque changement de sélection dans
 * l'écran de l'admin, pas une fois par session. 60 laisse de la marge au
 * réglage fin tout en bornant le balayage.
 *
 * Le compteur et la fenêtre restent la propriété du module partagé — seul
 * `createLimiter` est appelé ici, aucun compteur n'est écrit dans ce fichier.
 */
const apercuAffectationLimiter = createLimiter({
  limit: 60,
  message: 'Trop d\'aperçus d\'affectation demandés, veuillez réessayer dans 15 minutes',
  keyGenerator: cleAffectation,
});

/**
 * Quota de l'AFFECTATION (PUT /contacts/bulk-assign) : 30 / 15 min.
 *
 * 30 est calibré sur l'usage réel de la case à cocher existante (quelques
 * affectations par session d'admin, jamais des centaines) tout en rendant une
 * boucle — script forget, double-clic, session rejouée — incapable de répéter
 * une opération de masse. Plus large que `retentionPurgeLimiter` (5) parce que
 * l'affectation est réversible par construction (un prospect rendu à la file
 * partagée ou à son propriétaire) alors qu'une purge est destructive.
 */
const affectationLimiter = createLimiter({
  limit: 30,
  message: 'Trop d\'affectations de masse demandées, veuillez réessayer dans 15 minutes',
  keyGenerator: cleAffectation,
});

/**
 * Filtre « site internet » de l'affectation.
 *
 * `site_status` est la source de vérité : ses deux valeurs couvrent exactement
 * les 39 262 prospects actifs (32 530 `site_fonctionnel`, 6 732
 * `pas_de_site`). `has_site`, lui, porte encore 2 287 `'non'` hérités d'un
 * ancien vocabulaire — s'en servir ferait disparaître ces lignes du filtre.
 */
type FiltreSite = 'tous' | 'avec' | 'sans';

/** Un propriétaire du périmètre, pour nommer ce que l'aperçu s'apprête à ignorer. */
interface Proprietaire {
  userId: number;
  nom: string | null;
  role: string | null;
  nombre: number;
}

/** Cible d'une affectation par villes, normalisée par `resoudreCibleAffectation`. */
interface CibleAffectation {
  /** Valeurs EXACTES telles que servies par `GET /contacts/cities`. */
  villes: string[];
  /** `null` = retour à la file partagée. */
  ownerId: number | null;
  /** `true` = autorise à reprendre le portefeuille d'un collègue. */
  reassign: boolean;
  /** Restreint le périmètre aux prospects ayant (ou n'ayant pas) un site. */
  site: FiltreSite;
  /**
   * Nombre MAXIMUM de prospects à attribuer dans cette opération, ou `null`
   * pour « tout le périmètre ».
   *
   * L'administrateur veut distribuer un volume choisi (« 50 pour celui-ci »)
   * et non systématiquement des villes entières, dont certaines en comptent
   * 1 500. Sans plafond par opération, distribuer 40 prospects veut dire
   * ouvrir 40 fenêtres et vérifier 40 fois ; avec lui, c'est un nombre.
   *
   * Ce n'est PAS un plafond de sécurité — celui-là existe déjà
   * (`PLAFOND_AFFECTATION_VILLE`) et refuse au-delà. C'est un quota de
   * distribution, et il change la taille de l'ensemble d'écriture.
   *
   * L'ORDRE EST LA GARANTIE : les prospects sont pris ville par ville dans
   * l'ordre demandé, et par `id` croissant à l'intérieur d'une ville. Deux
   * conséquences que l'administrateur peut vérifier : la même demande donne
   * toujours les mêmes lignes, et « 50 de plus » prend les 50 suivants au lieu
   * de repiocher au hasard. C'est ce qui rend le quota utilisable pour
   * distribuer sans doublon ni trou.
   */
  limite: number | null;
}

/**
 * LA RÈGLE DE NON-VOL — le cœur de la fonctionnalité.
 *
 * Un prospect sans propriétaire est dans la file partagée : le prendre est
 * normal. Un prospect déjà assigné est le portefeuille d'un collègue : le
 * reprendre par défaut serait du vol.
 *
 * Sans `reassign`, le périmètre se limite donc à :
 *   • `assigned_to IS NULL`      → la file partagée, seizure normale ;
 *   • `assigned_to = <cible>`    → déjà au rep visé, donc idempotent.
 *
 * `assignedTo: null` (retour à la file partagée) applique EXACTEMENT la même
 * règle : la cible est « personne », donc le périmètre par défaut ne retient que
 * les prospects déjà sans propriétaire. Un désassign par ville est donc sans
 * effet tant que `reassign` n'est pas mis — c'est symétrique, et c'est
 * volontaire : retirer à un collègue les prospects de sa ville sans le dire est
 * exactement le même vol que les prendre.
 */
function filtrePropriete(cible: CibleAffectation): SQL | undefined {
  if (cible.reassign) return undefined;
  if (cible.ownerId === null) return isNull(contacts.assignedTo);
  return or(isNull(contacts.assignedTo), eq(contacts.assignedTo, cible.ownerId));
}

/**
 * Le filtre « site » est un prédicat de PÉRIMÈTRE, pas un filtre d'affichage :
 * il est appliqué dans le comptage ET dans l'UPDATE, exactement comme la règle
 * de non-vol. C'est ce qui garantit que l'aperçu et l'écriture parlent du même
 * ensemble — un filtre appliqué d'un seul côté produirait un compte faux que
 * `expectedCount` validerait sans broncher.
 *
 * `coalesce` pour « sans site » : une colonne nulle ne doit pas disparaître du
 * filtre. Un prospect sans valeur connue n'a pas de site fonctionnel.
 */
function filtreSite(cible: CibleAffectation): SQL | undefined {
  if (cible.site === 'avec') return eq(contacts.siteStatus, 'site_fonctionnel');
  if (cible.site === 'sans') return sql`coalesce(${contacts.siteStatus}, 'pas_de_site') <> 'site_fonctionnel'`;
  return undefined;
}

/** Une ligne de l'aperçu : le détail par ville, dans l'ordre demandé. */
interface CompteVille {
  ville: string;
  /** Lignes RÉELLEMENT écrites pour cette ville (périmètre après non-vol). */
  nombre: number;
  /**
   * Périmètre AVANT application du quota : ce que la ville offre. `nombre` est
   * le sous-ensemble qui sera pris. Les deux sont renvoyés parce qu'un quota
   * qui tronque doit le dire : « 50 sur 1 458 disponibles à Strasbourg » se
   * comprend, « 50 » tout court laisse croire que la ville en contient 50.
   */
  disponibles: number;
  sansProprietaire: number;
  dejaAuRepVise: number;
  appartenantAUnAutre: number;
  archivesExclus: number;
}

const somme = (lignes: CompteVille[], cle: keyof Omit<CompteVille, 'ville'>): number =>
  lignes.reduce((acc, l) => acc + (l[cle] as number), 0);

/**
 * Compte l'opération EN SQL — jamais de lignes ramenées en mémoire.
 *
 * Trois requêtes groupées sur `contacts`, toutes servies par
 * `idx_contacts_city`, sur ~39 000 lignes / 1 449 villes :
 *   1. actives, `GROUP BY city` avec quatre `count(*) FILTER` ;
 *   2. archives, `GROUP BY city` — ce que le verrou `archived_at IS NULL`
 *      laisse dehors, compté tous propriétaires confondus ;
 *   3. les villes demandées qui existent vraiment (garde-fou 400).
 *
 * DÉFINITION DE `nombre` (et donc de `total`) — le point qui change tout :
 * `nombre` est la taille de l'ENSEMBLE D'ÉCRITURE, c'est-à-dire les lignes
 * visées par les prédicats (villes + verrou archives + règle de non-vol). Ce
 * n'est PAS le nombre de lignes dont la valeur change : les prospects déjà au
 * rep visé y figurent, parce qu'ils font partie de ce que l'on écrit, et
 * qu'omettre les archives serait faux. C'est ce qui rend le `PUT`
 * idempotent : rejouer la même requête recalcule exactement le même `total`,
 * donc passe le garde-fou `expectedCount` et ne modifie plus rien.
 * `dejaAuRepVise` isole de son côté les lignes déjà conformes (elles ne
 * produiront aucune ligne d'audit), et `changed` est renvoyé à l'application.
 */
async function compterAffectation(cible: CibleAffectation, avecProprietaires = false): Promise<{
  parVille: CompteVille[];
  total: number;
  villesInconnues: string[];
  parProprietaire: Proprietaire[];
}> {
  const filtre = filtrePropriete(cible);
  const site = filtreSite(cible);
  const conditionsActives = [inArray(contacts.city, cible.villes), isNull(contacts.archivedAt)];
  if (site) conditionsActives.push(site);

  const actives = await db.select({
    ville: contacts.city,
    nombre: sql<number>`(count(*) FILTER (WHERE ${filtre ?? sql`true`}))::int`,
    sansProprietaire: sql<number>`(count(*) FILTER (WHERE ${contacts.assignedTo} IS NULL))::int`,
    dejaAuRepVise: sql<number>`(count(*) FILTER (WHERE ${contacts.assignedTo} = ${cible.ownerId}))::int`,
    // `IS DISTINCT FROM` se comporte exactement comme il faut quand la cible
    // est la file partagée : « différent de personne » = « possède un
    // propriétaire ».
    appartenantAUnAutre: sql<number>`(count(*) FILTER (WHERE ${contacts.assignedTo} IS NOT NULL AND ${contacts.assignedTo} IS DISTINCT FROM ${cible.ownerId}))::int`,
  })
    .from(contacts)
    .where(and(...conditionsActives))
    .groupBy(contacts.city);

  const conditionsArchives = [inArray(contacts.city, cible.villes), sql`${contacts.archivedAt} IS NOT NULL`];
  if (site) conditionsArchives.push(site);

  const archives = await db.select({
    ville: contacts.city,
    nombre: sql<number>`count(*)::int`,
  })
    .from(contacts)
    .where(and(...conditionsArchives))
    .groupBy(contacts.city);

  const connues = await db
    .selectDistinct({ ville: contacts.city })
    .from(contacts)
    .where(inArray(contacts.city, cible.villes));

  const setConnues = new Set(connues.map((r) => r.ville));

  // Ordre demandé par l'admin, villes inconnues comprises : un nom mal orthographié
  // apparaît à 0 dans `parVille` ET dans `villesInconnues`, jamais en silence.
  const parVilleBrute = cible.villes.map<CompteVille>((ville) => {
    const a = actives.find((r) => r.ville === ville);
    const arch = archives.find((r) => r.ville === ville);
    const disponibles = Number(a?.nombre ?? 0);
    return {
      ville,
      nombre: disponibles,
      disponibles,
      sansProprietaire: Number(a?.sansProprietaire ?? 0),
      dejaAuRepVise: Number(a?.dejaAuRepVise ?? 0),
      appartenantAUnAutre: Number(a?.appartenantAUnAutre ?? 0),
      archivesExclus: Number(arch?.nombre ?? 0),
    };
  });

  // Le quota se consomme VILLE PAR VILLE, dans l'ordre demandé, et s'arrête
  // quand il est épuisé : les villes suivantes restent à 0. C'est cet ordre qui
  // rend l'opération reproductible, et c'est aussi ce qui la rend lisible —
  // l'aperçu montre exactement où le quota a été pris, au lieu d'un total dont
  // personne ne peut dire d'où il vient.
  //
  // L'ordre d'écriture du `PUT` est le MÊME (voir la boucle d'écriture) : sans
  // cette symétrie, l'aperçu annoncerait un ensemble et l'écriture en
  // toucherait un autre, ce que `expectedCount` ne détecterait pas puisqu'il ne
  // compare qu'un nombre.
  let restant = cible.limite ?? Infinity;
  const parVille = parVilleBrute.map<CompteVille>((l) => {
    if (!Number.isFinite(restant)) return l;
    const pris = Math.max(0, Math.min(l.disponibles, restant));
    restant -= pris;
    return { ...l, nombre: pris };
  });

  // Qui détient les lignes que la règle de non-vol protège ? L'aperçu ne dit
  // pas seulement « 1 610 chez un autre commercial » : il doit pouvoir nommer
  // le propriétaire. Sans cela, l'administrateur lit un compte sans savoir
  // qu'il s'agit de son propre portefeuille — cas réel : les 1 610 prospects
  // de Neuchâtel appartenaient au SuperAdmin, pas à un démarcheur.
  let parProprietaire: Proprietaire[] = [];
  if (avecProprietaires) {
    const conditionsProprietaires = [
      inArray(contacts.city, cible.villes),
      isNull(contacts.archivedAt),
      isNotNull(contacts.assignedTo),
      sql`${contacts.assignedTo} IS DISTINCT FROM ${cible.ownerId}`,
    ];
    if (site) conditionsProprietaires.push(site);

    const lignes = await db.select({
      userId: contacts.assignedTo,
      nom: users.name,
      role: users.role,
      nombre: sql<number>`count(*)::int`,
    })
      .from(contacts)
      .leftJoin(users, eq(users.id, contacts.assignedTo))
      .where(and(...conditionsProprietaires))
      .groupBy(contacts.assignedTo, users.name, users.role)
      .orderBy(desc(sql`count(*)`));

    parProprietaire = lignes.map((l) => ({
      userId: Number(l.userId),
      nom: l.nom ?? null,
      role: l.role ?? null,
      nombre: Number(l.nombre),
    }));
  }

  return {
    parVille,
    total: parVille.reduce((acc, l) => acc + l.nombre, 0),
    villesInconnues: cible.villes.filter((v) => !setConnues.has(v)),
    parProprietaire,
  };
}

/** Ce que l'admin doit lire AVANT de cliquer, en français. */
function avertissementAffectation(
  cible: CibleAffectation,
  parVille: CompteVille[],
  total: number,
  cibleDesactivee: boolean,
  proprietaires: Proprietaire[] = [],
): string | null {
  const messages: string[] = [];
  const autres = somme(parVille, 'appartenantAUnAutre');
  if (autres > 0 && !cible.reassign) {
    // Nommer le propriétaire n'est pas cosmétique : « un autre commercial »
    // était faux quand le portefeuille appartenait au SuperAdmin lui-même.
    const noms = proprietaires.map((p) => p.nom ?? 'un compte supprimé');
    const qui = noms.length === 0
      ? 'd’autres comptes'
      : noms.length <= 3
        ? noms.join(', ')
        : `${noms.slice(0, 3).join(', ')} et ${noms.length - 3} autre${noms.length - 3 > 1 ? 's' : ''}`;
    messages.push(
      `${autres} prospect(s) appartiennent déjà à ${qui} : ils ne seront pas déplacés sans cocher « Reprendre les prospects déjà attribués ».`,
    );
  }
  if (cible.ownerId === null && !cible.reassign && total > 0) {
    messages.push(
      'Ces prospects n’ont déjà pas de propriétaire : cette opération ne changerait rien. Cochez « Reprendre les prospects déjà attribués » pour retirer aussi ceux qui en ont un.',
    );
  }
  if (total > PLAFOND_AFFECTATION_VILLE) {
    messages.push(`Opération refusée : ${total} lignes dépassent le plafond dur de ${PLAFOND_AFFECTATION_VILLE}. Découpez par ville.`);
  }
  if (cibleDesactivee) {
    messages.push('Le commercial visé est désactivé : les prospects lui seront assignés mais il ne travaillera pas dessus.');
  }
  return messages.length > 0 ? messages.join(' ') : null;
}

type ResolutionCible =
  | { ok: true; cible: CibleAffectation; ownerName: string | null; cibleDesactivee: boolean; villesInconnues: string[] }
  | { ok: false; status: number; corps: Record<string, unknown> };

/**
 * Valide et normalise le corps d'une affectation par villes.
 *
 * Share entre l'aperçu et l'application : les deux doivent répondre sur EXACTEMENT
 * la même cible, sinon l'aperçu peut promettre un compte que l'application
 * refuse (ou pire, l'inverse).
 */
async function resoudreCibleAffectation(body: any): Promise<ResolutionCible> {
  const brutes = body?.cities;
  if (!Array.isArray(brutes) || brutes.length === 0) {
    return { ok: false, status: 400, corps: { error: 'cities (tableau de villes) est requis' } };
  }
  if (brutes.length > MAX_VILLES) {
    return {
      ok: false,
      status: 400,
      corps: { error: `Trop de villes demandées (${brutes.length}) : maximum ${MAX_VILLES} par opération.` },
    };
  }

  // Normalisation : espaces compactés, alias résolus, doublons éliminés.
  // Les valeurs conservées sont les formes CANONIQUES, car la comparaison SQL
  // est exacte : c'est ce qui laisse `idx_contacts_city` servir le IN.
  const cityAliases = await loadCityAliasMap();
  const villes: string[] = [];
  const vues = new Set<string>();
  for (const v of brutes) {
    if (typeof v !== 'string') {
      return { ok: false, status: 400, corps: { error: 'Chaque ville doit être une chaîne de caractères' } };
    }
    const propre = normalizeCityText(v);
    if (!propre) continue;
    if (propre.length > 120) {
      return { ok: false, status: 400, corps: { error: `Nom de ville trop long (${propre.length} caractères, maximum 120)` } };
    }
    const canonique = applyCityAlias(propre, cityAliases) ?? propre;
    const cle = cityAliasKey(canonique) ?? canonique.toLowerCase();
    if (vues.has(cle)) continue;
    vues.add(cle);
    villes.push(canonique);
  }
  if (villes.length === 0) {
    return { ok: false, status: 400, corps: { error: 'Aucune ville exploitable dans cities' } };
  }

  // Propriétaire : null = file partagée, sinon l'utilisateur doit exister.
  let ownerId: number | null = null;
  let ownerName: string | null = null;
  let cibleDesactivee = false;
  const brut = body?.assignedTo;
  if (brut !== null && brut !== undefined && brut !== '') {
    ownerId = Number(brut);
    if (!Number.isInteger(ownerId) || ownerId <= 0) {
      return { ok: false, status: 400, corps: { error: 'assignedTo invalide' } };
    }
    const owner = (await db
      .select({ id: users.id, name: users.name, role: users.role, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, ownerId)))[0];
    if (!owner) {
      return { ok: false, status: 400, corps: { error: 'Utilisateur inconnu' } };
    }
    if (owner.disabledAt || !(ATTRIBUTION_TARGET_ROLES as readonly string[]).includes(owner.role)) {
      return {
        ok: false,
        status: 400,
        corps: { error: 'assignedTo doit désigner un agent ou un manager actif' },
      };
    }
    ownerName = owner.name;
    // La cible est active : le drapeau d'aperçu ne sert plus qu'aux cibles
    // historiques acceptées avant ce contrôle.
    cibleDesactivee = false;
  }

  // Silence interdit : si AUCUNE ville demandée n'existe, on refuse, on ne
  // renvoie pas un « 0 prospects » qui ressemble à un succès.
  //
  // ORTHOGRAPHE — une variante d'accent ou de casse crée une entrée fantôme
  // dans le sélecteur ET un périmètre séparé pour la même ville. On ne devine
  // jamais : la correspondance n'est appliquée que si le nom exact n'existe
  // pas et qu'UNE SEULE ville stockée correspond à l'identique aux accents et
  // à la casse près. « Brugg » (Argovie) et « Brügg » (Berne) restent donc
  // distinctes : leurs deux graphies exactes existent, aucune n'est réécrite.
  const normVille = (s: string) => s
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();

  let connues = await db
    .selectDistinct({ ville: contacts.city })
    .from(contacts)
    .where(inArray(contacts.city, villes));
  let villesInconnues = villes.filter((v) => !connues.some((r) => r.ville === v));

  if (villesInconnues.length > 0) {
    const toutes = await db
      .selectDistinct({ ville: contacts.city })
      .from(contacts)
      .where(isNotNull(contacts.city));

    // `null` = plusieurs villes partagent cette forme normalisée : ambigu,
    // donc on ne réécrit pas.
    const parForme = new Map<string, string | null>();
    for (const r of toutes) {
      if (!r.ville) continue;
      const forme = normVille(r.ville);
      const deja = parForme.get(forme);
      if (deja === undefined) parForme.set(forme, r.ville);
      else if (deja !== r.ville) parForme.set(forme, null);
    }

    let reecrite = false;
    for (let i = 0; i < villes.length; i++) {
      if (connues.some((c) => c.ville === villes[i])) continue;
      const canonique = parForme.get(normVille(villes[i]));
      if (canonique && canonique !== villes[i]) {
        villes[i] = canonique;
        reecrite = true;
      }
    }

    if (reecrite) {
      connues = await db
        .selectDistinct({ ville: contacts.city })
        .from(contacts)
        .where(inArray(contacts.city, villes));
      villesInconnues = villes.filter((v) => !connues.some((r) => r.ville === v));
    }
  }

  if (connues.length === 0) {
    return {
      ok: false,
      status: 400,
      corps: {
        error: `Aucune des ${villes.length} ville(s) demandée(s) n'existe dans les prospects`,
        villesInconnues,
      },
    };
  }

  // Quota de distribution (« attribue-lui 50 prospects »). Absent = tout le
  // périmètre, comportement historique conservé à l'identique.
  //
  // Refusé plutôt que corrigé quand il est absurde : un quota négatif, nul ou
  // non entier est une erreur d'appel, pas une intention à deviner. Et il est
  // borné par le plafond dur, sinon il servirait à le contourner — ce qui
  // serait la pire des deux erreurs, puisque le plafond est un refus assumé.
  let limite: number | null = null;
  const limiteBrute = body?.limit;
  if (limiteBrute !== null && limiteBrute !== undefined && limiteBrute !== '') {
    const n = Number(limiteBrute);
    if (!Number.isInteger(n) || n <= 0) {
      return { ok: false, status: 400, corps: { error: 'limit doit être un entier strictement positif' } };
    }
    if (n > PLAFOND_AFFECTATION_VILLE) {
      return {
        ok: false,
        status: 400,
        corps: {
          error: `limit (${n}) dépasse le plafond dur de ${PLAFOND_AFFECTATION_VILLE} par opération.`,
        },
      };
    }
    limite = n;
  }

  // Filtre « site » : vocabulaire fermé, jamais deviné. Une valeur inconnue
  // est une erreur d'appel, pas une intention — la corriger en silence ferait
  // écrire sur un périmètre plus large que celui annoncé.
  let site: FiltreSite = 'tous';
  const siteBrut = body?.site;
  if (siteBrut !== undefined && siteBrut !== null && siteBrut !== '') {
    if (siteBrut !== 'tous' && siteBrut !== 'avec' && siteBrut !== 'sans') {
      return { ok: false, status: 400, corps: { error: 'site doit valoir "tous", "avec" ou "sans"' } };
    }
    site = siteBrut;
  }

  return {
    ok: true,
    cible: { villes, ownerId, reassign: body?.reassign === true, limite, site },
    ownerName,
    cibleDesactivee,
    villesInconnues,
  };
}

/**
 * POST /contacts/bulk-assign/preview — l'aperçu OBLIGATOIRE.
 *
 * Rien n'est écrit ici. La réponse est la carte exacte de ce que l'application
 * ferait, et son `total` est la valeur que l'administrateur devra renvoyer
 * dans `expectedCount` pour lever le garde-fou anti-dérapage.
 */
router.post('/bulk-assign/preview', authMiddleware, requireRole('admin'), apercuAffectationLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const resolution = await resoudreCibleAffectation(req.body);
    if (!resolution.ok) {
      res.status(resolution.status).json(resolution.corps);
      return;
    }
    const { cible, ownerName, cibleDesactivee, villesInconnues } = resolution;
    const { parVille, total, parProprietaire } = await compterAffectation(cible, true);

    res.json({
      total,
      parVille,
      // Total du périmètre AVANT quota. L'écart avec `total` est l'information
      // qui manque le plus à un quota : sans elle, « 50 » ne dit pas si la
      // demande a été satisfaite ou si la ville n'en offrait que 50.
      disponiblesTotal: somme(parVille, 'disponibles'),
      limite: cible.limite,
      sansProprietaire: somme(parVille, 'sansProprietaire'),
      dejaAuRepVise: somme(parVille, 'dejaAuRepVise'),
      appartenantAUnAutre: somme(parVille, 'appartenantAUnAutre'),
      archivesExclus: somme(parVille, 'archivesExclus'),
      villesInconnues,
      assignedTo: cible.ownerId,
      assignedToNom: ownerName,
      reassign: cible.reassign,
      site: cible.site,
      // Qui détient les lignes protégées par la règle de non-vol. Sans ces
      // noms, l'admin lit « 1 610 chez un autre commercial » alors que le
      // portefeuille est le sien (cas réel : Neuchâtel / SuperAdmin).
      parProprietaire,
      plafond: PLAFOND_AFFECTATION_VILLE,
      depassePlafond: total > PLAFOND_AFFECTATION_VILLE,
      avertissement: avertissementAffectation(cible, parVille, total, cibleDesactivee, parProprietaire),
    });
  } catch (error) {
    console.error('Bulk assign preview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * PUT /contacts/bulk-assign — deux modes, une seule route.
 *
 *  • `ids` présent  → sélection à la case (comportement historique, inchangé :
 *    l'admin a coché ces lignes une à une, il les a vues, il n'y a rien à
 *    découvrir. Ce mode n'est PAS soumis au garde-fou `expectedCount` : le
 *    casser casserait l'écran existant, et il n'en a pas besoin — les ids
 *    travels dans la requête, donc il ne peut pas y avoir « plus que prévu ».
 *
 *  • `cities` présent → affectation par villes. Passe par l'aperçu, puis exige
 *    `confirm: true` ET `expectedCount` exact (voir le garde-fou ci-dessous).
 */
router.put('/bulk-assign', authMiddleware, requireRole('admin'), affectationLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const corps = req.body ?? {};
    const { ids, assignedTo } = corps;
    if (ids !== undefined && ids !== null) {
      if (!Array.isArray(ids) || ids.length === 0) {
        res.status(400).json({ error: 'ids (array) requis' });
        return;
      }
      const numericIds = [...new Set(ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0))];
      if (numericIds.length === 0) {
        res.status(400).json({ error: 'ids invalides' });
        return;
      }

      // null unassigns; otherwise the user must exist.
      let ownerId: number | null = null;
      let ownerName: string | null = null;
      if (assignedTo !== null && assignedTo !== undefined && assignedTo !== '') {
        ownerId = Number(assignedTo);
        if (!Number.isInteger(ownerId) || ownerId <= 0) {
          res.status(400).json({ error: 'assignedTo invalide' });
          return;
        }
        const owner = (await db.select({ id: users.id, name: users.name, role: users.role, disabledAt: users.disabledAt }).from(users).where(eq(users.id, ownerId)))[0];
        if (!owner) {
          res.status(400).json({ error: 'Utilisateur inconnu' });
          return;
        }
        if (owner.disabledAt || !(ATTRIBUTION_TARGET_ROLES as readonly string[]).includes(owner.role)) {
          res.status(400).json({ error: 'assignedTo doit désigner un agent ou un manager actif' });
          return;
        }
        ownerName = owner.name;
      }

      // Toute attribution crée un LOT DATÉ, y compris par cases cochées : sans
      // cela, ce chemin produisait des fiches sans échéance qui échappaient à
      // la couverture R3 — le même trou que le mode « filtres ».
      const retrait = ownerId === null;
      const noteLot = typeof corps.note === 'string' && corps.note.trim() !== ''
        ? corps.note.trim().slice(0, 300)
        : (retrait ? 'retrait_par_selection' : null);
      const dueInDaysLot = Number(corps.dueInDays ?? PORTFOLIO_RULES.batchDays);
      if (!retrait && (!Number.isFinite(dueInDaysLot) || dueInDaysLot < 1 || dueInDaysLot > 180)) {
        res.status(400).json({ error: 'Échéance invalide : indiquez un nombre de jours entre 1 et 180.' });
        return;
      }
      const batchId = randomUUID();
      const dueAtLot = retrait ? null : new Date(Date.now() + dueInDaysLot * 86_400_000);

      // ATOMICITÉ (E0.1b) — lecture verrouillée, écriture de l'ownership,
      // historique, propagation aux deals et alignement des réservations de
      // file dans UNE transaction.
      //
      // AVANT : le contact était écrit puis le sync s'exécutait après le
      // COMMIT. Un échec du sync renvoyait 500 sur des contacts déjà
      // réassignés. Le mode `ids` rejouait bien le sync (il porte sur toutes
      // les lignes touchées), mais l'écriture restait partielle en cas d'échec
      // de l'historique ou des deals. Ici, tout ou rien.
      const { moved } = await db.transaction(async (tx) => {
        // Verrou d'agrégat de TOUT le lot, trié, avant les lignes de contact.
        await acquireContactAggregateLocksInTx(tx, numericIds);
        // AVANT l'écriture : l'assignation réelle de chaque prospect visé. Sans
        // cette lecture, `before` ne contiendrait que la nouvelle valeur et la
        // trace ne prouverait pas QUI avait le prospect — or c'est précisément
        // ce qu'un désassign contesté doit démontrer. `FOR UPDATE` sérialise
        // deux affectations concurrentes du même lot.
        const previousOwners = await tx.select().from(contacts)
          .where(inArray(contacts.id, numericIds))
          .for('update');

        // Le lot est écrit AVANT les contacts : `contacts.portfolio_batch_id`
        // porte une FK vers lui. `changed` est renseigné juste après, quand le
        // nombre de mouvements réels est connu.
        await tx.insert(contactAssignmentBatches).values({
          id: batchId,
          createdBy: req.user!.userId,
          targetUserId: ownerId,
          filters: { mode: 'ids', ids: numericIds.slice(0, 500) },
          matched: numericIds.length,
          changed: 0,
          kind: retrait ? 'withdrawal' : 'batch',
          dueAt: dueAtLot,
          note: noteLot,
        });

        const touchedRows = await tx.update(contacts).set({
          assignedTo: ownerId,
          // Le prospect pointe vers SON lot (null pour un retrait).
          portfolioBatchId: ownerId ? batchId : null,
          assignedAt: ownerId ? new Date() : null,
          updatedAt: new Date(),
        })
          .where(inArray(contacts.id, numericIds))
          .returning({ id: contacts.id });
        const touchedIds = new Set(touchedRows.map((r) => r.id));
        // Le contact est la source de vérité : les réservations de file encore
        // ouvertes suivent IMMÉDIATEMENT le nouveau propriétaire (ou redeviennent
        // partagées si ownerId = null). Sans cet alignement, l'agent affecté ne
        // pouvait pas réclamer l'item, et l'ancien voyait une fiche fantôme.
        await syncQueueReservationsForContacts(tx, touchedRows.map((r) => r.id), ownerId);
        // Une ligne par prospect dont l'assignation a RÉELLEMENT changé : un
        // désassign de N prospects doit produire N lignes d'audit ET N lignes
        // d'historique d'ownership.
        const movedRows = previousOwners.filter((r) => touchedIds.has(r.id) && r.assignedTo !== ownerId);

        // Nombre réel de mouvements : le lot a été créé avant les contacts
        // (contrainte de clé étrangère), on le complète maintenant.
        await tx
          .update(contactAssignmentBatches)
          .set({ changed: movedRows.length })
          .where(eq(contactAssignmentBatches.id, batchId));

        // F0.3 — historique + propagation aux deals. `moveDealsToContactOwner`
        // est un no-op sur `ownerId = null` (retour à la file partagée) : on ne
        // veut pas effacer l'attribution du chiffre d'affaires. Les appels ne
        // sont jamais réécrits (cf. commentaire du PUT /:id).
        await recordContactAssignments(
          tx,
          movedRows.map((r) => ({
            contactId: r.id,
            fromUserId: r.assignedTo ?? null,
            toUserId: ownerId,
            reason: 'bulk_assign' as const,
          })),
          req.user!.userId,
        );
        await moveDealsToContactOwner(tx, movedRows.map((r) => r.id), ownerId);

        return { moved: movedRows };
      });

      await auditEachContact(moved.map((r) => ({
        entityId: r.id,
        action: ownerId === null ? 'unassign' : 'assign',
        before: contactAuditSnapshot(r),
        after: contactAuditSnapshot({ ...r, assignedTo: ownerId }),
      })), req.user!.userId);
      // Les reps concernés doivent voir la file se remplir/vider : la visibilité
      // de l'événement est calculée sur les assignés APRÈS la réassignation.
      await emitEvent({
        req,
        kind: 'contact.assigned',
        contactIds: numericIds,
        summary: ownerId
          ? `${numericIds.length} prospect(s) assigné(s) à ${ownerName ?? 'un collègue'}`
          : `Fin d'assignation sur ${numericIds.length} prospect(s)`,
        payload: { assignedTo: ownerId, count: numericIds.length },
      });
      res.json({
        success: true,
        mode: 'ids',
        updated: numericIds.length,
        changed: moved.length,
        assignedTo: ownerId,
        batchId,
        kind: retrait ? 'withdrawal' : 'batch',
        dueAt: dueAtLot ? dueAtLot.toISOString() : null,
      });
      return;
    }

    // ---- Mode villes ------------------------------------------------------

    // 1. Confirmation explicite, sur le modèle de la purge de rétention
    //    (`confirm: z.literal(true)`) : sans elle, rien n'est compté ni écrit.
    if (corps.confirm !== true) {
      res.status(400).json({
        error: 'Confirmation requise : renvoyer "confirm": true pour appliquer une affectation par villes (affichez d\'abord l\'aperçu).',
      });
      return;
    }
    // 2. Confirmation OPTIMISTE. `expectedCount` est le `total` que l'aperçu a
    //    affiché. Si la base a bougé entre l'aperçu et le clic, le compte ne
    //    correspond plus et l'opération est refusée AVANT toute écriture.
    if (!Number.isInteger(corps.expectedCount) || Number(corps.expectedCount) < 0) {
      res.status(400).json({
        error: 'expectedCount est requis et doit être le nombre de lignes annoncé par l\'aperçu (entier >= 0).',
      });
      return;
    }
    const expectedCount = Number(corps.expectedCount);

    const resolution = await resoudreCibleAffectation(corps);
    if (!resolution.ok) {
      res.status(resolution.status).json(resolution.corps);
      return;
    }
    const { cible, ownerName, cibleDesactivee, villesInconnues } = resolution;

    // 3. MÊMES prédicats que l'aperçu, rejoués ici : c'est ce qui rend
    //    `expectedCount` une vraie comparaison et non un simple décalage de
    //    quelques secondes entre deux requêtes différentes.
    const { parVille, total, parProprietaire } = await compterAffectation(cible, true);

    // 4. Plafond dur : refusé, pas surchargeable. Voir la justification de
    //    PLAFOND_AFFECTATION_VILLE — on découpe par ville, chaque découpe
    //    repassant par l'aperçu et par le garde-fou de dérive.
    //
    //    422, et NON 409 : les deux refus sont distincts et le client les
    //    distingue. 409 = « la base a bougé depuis ton aperçu », et l'écran
    //    répond à ce code en relançant l'aperçu (le garde-fou nº 5, plus
    //    bas, sert exactement à ça). Un plafond, lui, est déterministe :
    //    relancer l'aperçu renverrait le même compte et le même refus, donc
    //    le 409 faisait boucler l'interface sur un échec définitif tout en
    //    affichant « la base a changé entre-temps », message faux. Le 422
    //    dit la bonne chose : la requête est recevable, l'opération ne l'est
    //    pas, et il faut découper.
    if (total > PLAFOND_AFFECTATION_VILLE) {
      res.status(422).json({
        error: `Opération refusée : ${total} lignes à modifier dépassent le plafond dur de ${PLAFOND_AFFECTATION_VILLE}. Découpez l'opération par ville.`,
        total,
        plafond: PLAFOND_AFFECTATION_VILLE,
      });
      return;
    }

    // 5. LE GARDE-FOU ANTI-DÉRAPAGE. Sans lui, un admin qui a lu « 50 prospects »
    //    peut en déplacer 30 000 : entre l'aperçu et le clic, la file partagée
    //    s'est agrandie, ou une ville a été vidée dans l'autre sens.
    if (total !== expectedCount) {
      res.status(409).json({
        error: `Opération annulée : l'aperçu annonçait ${expectedCount} prospect(s) à modifier, mais la base en contient maintenant ${total}. `
          + `Les données ont changé entre l'aperçu et la validation — un import, un désassign ou un archivage est intervenu. `
          + `Relancez l'aperçu et confirmez sur les nouveaux chiffres.`,
        attendu: expectedCount,
        total,
      });
      return;
    }

    const ownerId = cible.ownerId;
    const filtre = filtrePropriete(cible);
    const filtreSiteCible = filtreSite(cible);
    const base = [inArray(contacts.city, cible.villes), isNull(contacts.archivedAt)];
    if (filtre) base.push(filtre);
    // Le filtre site est un prédicat de PÉRIMÈTRE : il doit être dans
    // l'écriture, pas seulement dans l'aperçu. Sinon `expectedCount` compare
    // un compte filtré à un ensemble non filtré, et le nombre valide une
    // écriture plus large que ce que l'admin a lu.
    if (filtreSiteCible) base.push(filtreSiteCible);
    const perimetre = and(...base) as SQL;

    // 6. ÉCRITURE PAR LOTS, curseur `id > dernierId` (comme le modèle de lots
    //    de 25 de auditEachContact). Les LECTURES restent bornées à
    //    LOT_AFFECTATION lignes : on ne ramène JAMAIS 30 000 prospects en
    //    mémoire. Seules les lignes réellement déplacées sont conservées pour
    //    l'audit post-COMMIT, dans la limite du plafond (5 000).
    //
    //    `perimetre` est RÉAPPLIQUÉ dans l'UPDATE : si un prospect change de
    //    propriétaire entre la lecture et l'écriture (il vient d'être réassigné
    //    à quelqu'un d'autre), il est retiré du lot et non écrit. Conséquence
    //    décisive pour la sécurité : l'application ne peut jamais écrire
    //    PLUS de lignes que l'aperçu n'en a annoncées — seulement moins.
    //
    //    QUOTA : la boucle parcourt les villes DANS L'ORDRE DEMANDÉ puis `id`
    //    croissant, exactement comme `compterAffectation`. Cet ordre n'est pas
    //    cosmétique — c'est lui qui garantit que l'ensemble annoncé à l'aperçu
    //    et l'ensemble écrit sont le MÊME. Un `ORDER BY` divergent ici
    //    produirait le pire des cas : un compte juste et des lignes fausses,
    //    que `expectedCount` validerait sans broncher puisqu'il ne compare
    //    qu'un nombre.
    const maintenant = new Date();
    let ecrit = 0;
    let change = 0;
    const echantillon: number[] = [];
    let restant = cible.limite ?? Infinity;

    // ATOMICITÉ (E0.1b) — TOUTE la boucle d'écriture (contact, réservations de
    // file, historique, deals) partage une seule transaction. Avant, chaque lot
    // écrivait le contact puis synchronisait la file hors transaction : un échec
    // du sync laissait une partie des prospects réassignés sans réservation
    // alignée, et la requête répondait 500. Ici, un échec annule l'opération
    // entière : un rejeu repart d'un état cohérent, jamais d'une divergence
    // partielle. Le plafond de 5 000 lignes rend la transaction bornée.
    const deplacements: any[] = [];
    await db.transaction(async (tx) => {
      for (const ville of cible.villes) {
        if (restant <= 0) break;
        let curseur = 0;

        for (;;) {
          const tailleLot = Number.isFinite(restant)
            ? Math.min(LOT_AFFECTATION, restant)
            : LOT_AFFECTATION;
          if (tailleLot <= 0) break;

          const lot = await tx.select().from(contacts)
            .where(and(perimetre, eq(contacts.city, ville), gt(contacts.id, curseur)))
            .orderBy(asc(contacts.id))
            .limit(tailleLot);
          if (lot.length === 0) break;
          curseur = lot[lot.length - 1].id;

          // Verrou d'agrégat AVANT l'UPDATE (les lignes sont acquises par
          // l'UPDATE, pas par le SELECT). Lot trié par id, donc ordre stable
          // entre deux affectations de villes concurrentes.
          await acquireContactAggregateLocksInTx(tx, lot.map((r: any) => r.id));

          const touches = await tx.update(contacts)
            .set({
              assignedTo: ownerId,
              portfolioBatchId: null,
              assignedAt: ownerId ? maintenant : null,
              updatedAt: maintenant,
            })
            .where(and(inArray(contacts.id, lot.map((r: any) => r.id)), perimetre))
            .returning({ id: contacts.id });
          const touchesIds = new Set(touches.map((r: any) => r.id));
          // Même règle qu'en mode ids : les réservations de file ouvertes
          // s'alignent sur l'ownership du contact, lot par lot.
          await syncQueueReservationsForContacts(tx, touches.map((r: any) => r.id), ownerId);
          ecrit += touches.length;
          // Le quota se consomme sur les lignes RÉELLEMENT écrites, pas sur
          // celles lues. Une ligne volée entre la lecture et l'écriture ne
          // consomme donc pas de quota : elle est simplement reprise au tour
          // suivant, dans la même ville, au lieu d'être perdue pour le rep.
          if (Number.isFinite(restant)) restant -= touches.length;

          // Une ligne d'audit par prospect RÉELLEMENT déplacé — jamais une ligne
          // groupée, jamais une ligne pour un prospect déjà conforme. Une ligne
          // d'audit qui décrit un mouvement qui n'a pas eu lieu est pire que pas de
          // ligne du tout (cf. le modèle de PUT /bulk-archive).
          const moves = lot.filter((r: any) => touchesIds.has(r.id) && r.assignedTo !== ownerId);
          change += moves.length;

          // F0.3 — même règle que l'affectation par ids : historique par prospect
          // + deals qui suivent le nouveau propriétaire. Aucun appel n'est
          // réécrit : l'auteur de l'appel reste le vrai appelant.
          await recordContactAssignments(
            tx,
            moves.map((r: any) => ({
              contactId: r.id,
              fromUserId: r.assignedTo ?? null,
              toUserId: ownerId,
              reason: 'bulk_assign' as const,
            })),
            req.user!.userId,
          );
          await moveDealsToContactOwner(tx, moves.map((r: any) => r.id), ownerId);

          for (const r of moves) {
            // Audit APRÈS le COMMIT (voir plus bas) : `audit()` est append-only
            // et non bloquant, il ne doit pas être annulé par un rollback.
            deplacements.push(r);
            if (echantillon.length < 200) echantillon.push(r.id);
          }
          if (lot.length < tailleLot) break;
        }
      }
    });

    // Une ligne d'audit par prospect réellement déplacé, écrite après le COMMIT.
    await auditEachContact(deplacements.map((r: any) => ({
      entityId: r.id,
      action: ownerId === null ? 'unassign' : 'assign',
      before: contactAuditSnapshot(r),
      after: contactAuditSnapshot({ ...r, assignedTo: ownerId }),
    })), req.user!.userId);

    const avertissements: string[] = [];
    // On ne réaffich ici que l'avertissement « info » : le message de refus de
    // plafond n'a pas lieu d'être, on est passé au-delà du contrôle (test sur
    // la valeur, pas sur le texte — un libellé traduit ne doit jamais pouvoir
    // faire basculer une garde).
    if (total <= PLAFOND_AFFECTATION_VILLE && !cibleDesactivee) {
      const avertissementPrevu = avertissementAffectation(cible, parVille, total, cibleDesactivee, parProprietaire);
      if (avertissementPrevu) avertissements.push(avertissementPrevu);
    }
    if (ecrit !== total) {
      avertissements.push(`${total - ecrit} prospect(s) ont été modifiés par une autre opération pendant l'écriture et n'ont pas été touchés.`);
    }

    const libelle = ownerId === null ? 'la file partagée' : (ownerName ?? 'un collègue');
    await emitEvent({
      req,
      kind: 'contact.assigned',
      // Échantillon borné : `emitEvent` résout la visibilité des reps avec un
      // `id = ANY(...)` ; y verser 5 000 identifiants n'apporterait rien.
      contactIds: echantillon,
      summary: ownerId === null
        ? `Fin d'assignation sur ${ecrit} prospect(s) de ${cible.villes.length} ville(s) — ${libelle}`
        : `${ecrit} prospect(s) de ${cible.villes.length} ville(s) assigné(s) à ${libelle}`,
      payload: {
        assignedTo: ownerId,
        reassign: cible.reassign,
        count: ecrit,
        changed: change,
        villes: cible.villes,
      },
    });

    res.json({
      success: true,
      mode: 'villes',
      total,
      updated: ecrit,
      changed: change,
      assignedTo: ownerId,
      assignedToNom: ownerName,
      reassign: cible.reassign,
      villes: cible.villes,
      villesInconnues,
      parVille,
      avertissement: avertissements.length > 0 ? avertissements.join(' ') : null,
    });
  } catch (error) {
    console.error('Bulk assign error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------------------------------------------------------------------------
// A1 — AFFECTATION PAR FILTRES : aperçu, application, lot annulable
// ---------------------------------------------------------------------------
//
// Contrat : `POST /contacts/bulk-assign/filter/preview` (lecture seule) puis
// `PUT /contacts/bulk-assign/filter` (écriture confirmée). L'aperçu et
// l'application partagent EXACTEMENT les mêmes prédicats : sans cela,
// `expectedCount` validerait un compte qui ne décrit pas l'ensemble écrit.
//
// LA PROTECTION PAR DÉFAUT — décision de produit la plus importante ici :
//
//   1. archivé ou fusionné  → jamais assigné (le prospect n'est plus actif) ;
//   2. déjà travaillé       → jamais réassigné sans `reassignWorked: true` ;
//   3. propriétaire autre    → jamais volé, SAUF si l'appelant a explicitement
//                              filtré ce propriétaire (`filters.assignedTo`
//                              numérique). Un filtre « portefeuille de A » est
//                              une intention explicite de le déplacer ; un
//                              filtre « toute la ville » ne l'est pas.
//
// Le « travaillé » est une trace de travail DÉJÀ POSÉE sur la fiche, pas un
// état de la file : appels (calls), affaires (deals), rendez-vous (meetings),
// sessions d'appel (call_sessions) et claim de file ACTIF (queue_claims non
// libéré et non expiré). Un import ou une distribution ne crée aucune de ces
// traces : les 33 771 prospects non assignés restent donc attribuables en
// masse. En revanche, une fiche qu'un agent a commencé à appeler est protégée.
//
// Un claim ACTIF n'est JAMAIS déplacé : `syncQueueReservationsForContacts` ne
// touche que les items `pending` sans claim actif. Le contact peut changer de
// propriétaire (c'est le sens d'une réassignation explicite), mais la ligne de
// file réclamée reste au nom de l'agent qui a commencé le travail.

/** Plafond dur, identique à l'affectation par villes : 5 000 lignes par lot. */
const PLAFOND_AFFECTATION_FILTRE = PLAFOND_AFFECTATION_VILLE;

/** Vocabulaire fermé des filtres acceptés (aucun filtre ignoré en silence). */
const FILTRES_AFFECTATION_CONNUS = new Set([
  'assignedTo', 'city', 'activity', 'siteStatus', 'hasPhone', 'q',
  // Alias du vocabulaire existant : `GET /contacts` utilise `search` et
  // `reach`; l'affectation par villes utilise `site` (`avec`/`sans`).
  'search', 'reach', 'site',
]);

interface FiltresAttributionResolus {
  conditions: SQL[];
  /**
   * Propriétaire filtré explicitement :
   *   • `undefined` = aucun filtre de propriétaire ;
   *   • `null`      = file partagée (`assigned_to IS NULL`) ;
   *   • nombre      = portefeuille de cet utilisateur.
   *
   * Ce n'est PAS la cible de l'affectation : c'est l'état ACTUEL demandé.
   */
  explicitOwner: number | null | undefined;
  /** Forme JSON-safe figée dans `contact_assignment_batches.filters`. */
  snapshot: Record<string, unknown>;
}

type ResolutionFiltresAttribution =
  | ({ ok: true } & FiltresAttributionResolus)
  | { ok: false; status: number; error: string };

/**
 * Valide et normalise `filters`.
 *
 * Réutilise le vocabulaire et les helpers du reste du module :
 * `searchCondition` (même recherche que la liste), `normalizeCityText` /
 * `applyCityAlias` (mêmes villes que le sélecteur), et les valeurs
 * `unassigned` / `none` / `all` / `me` déjà servies par `GET /contacts`.
 * Aucun vocabulaire parallèle n'est inventé pour les filtres existants.
 */
async function resoudreFiltresAttribution(
  brut: unknown,
  req: AuthRequest,
): Promise<ResolutionFiltresAttribution> {
  if (brut !== undefined && brut !== null && (typeof brut !== 'object' || Array.isArray(brut))) {
    return { ok: false, status: 400, error: 'filters doit être un objet' };
  }
  const source = (brut ?? {}) as Record<string, unknown>;
  for (const cle of Object.keys(source)) {
    if (!FILTRES_AFFECTATION_CONNUS.has(cle)) {
      return { ok: false, status: 400, error: `Filtre inconnu : ${cle}` };
    }
  }

  const conditions: SQL[] = [];
  const snapshot: Record<string, unknown> = {};
  let explicitOwner: number | null | undefined;

  // --- Propriétaire ACTUEL ------------------------------------------------
  if ('assignedTo' in source) {
    const valeur = source.assignedTo;
    if (valeur === null || valeur === '') {
      explicitOwner = null;
      conditions.push(isNull(contacts.assignedTo));
      snapshot.assignedTo = null;
    } else if (typeof valeur === 'string' && (valeur === 'unassigned' || valeur === 'none')) {
      explicitOwner = null;
      conditions.push(isNull(contacts.assignedTo));
      snapshot.assignedTo = null;
    } else if (valeur === 'all' || valeur === '*') {
      // Explicitement « tous » : aucun prédicat de propriétaire. La protection
      // « autre propriétaire » reste active (voir predicaAutreProprietaire) :
      // « tous » décrit un filtre d'affichage, pas une autorisation de vol.
      snapshot.assignedTo = 'all';
    } else {
      const ownerId = valeur === 'me' ? req.user!.userId : Number(valeur);
      if (!Number.isInteger(ownerId) || ownerId <= 0) {
        return { ok: false, status: 400, error: 'filters.assignedTo invalide' };
      }
      explicitOwner = ownerId;
      conditions.push(eq(contacts.assignedTo, ownerId));
      snapshot.assignedTo = ownerId;
    }
  }

  // --- Ville(s) -----------------------------------------------------------
  if (source.city !== undefined && source.city !== null) {
    const valeurs = Array.isArray(source.city) ? source.city : [source.city];
    if (valeurs.length > MAX_VILLES) {
      return {
        ok: false,
        status: 400,
        error: `Trop de villes demandées (${valeurs.length}) : maximum ${MAX_VILLES}.`,
      };
    }
    const aliases = await loadCityAliasMap();
    const villes: string[] = [];
    const vues = new Set<string>();
    let villeVide = false;

    for (const valeur of valeurs) {
      if (typeof valeur !== 'string') {
        return { ok: false, status: 400, error: 'Chaque ville doit être une chaîne de caractères' };
      }
      const texte = valeur.trim();
      if (texte === '') continue;
      if (texte === '__empty__') {
        villeVide = true;
        continue;
      }
      if (texte.length > 120) {
        return { ok: false, status: 400, error: `Nom de ville trop long (${texte.length} caractères, maximum 120)` };
      }
      const propre = normalizeCityText(texte);
      if (!propre) continue;
      const canonique = applyCityAlias(propre, aliases) ?? propre;
      const cle = cityAliasKey(canonique) ?? canonique.toLowerCase();
      if (vues.has(cle)) continue;
      vues.add(cle);
      villes.push(canonique);
    }

    if (villeVide || villes.length > 0) {
      const morceaux: SQL[] = [];
      if (villeVide) morceaux.push(sql`(${contacts.city} IS NULL OR ${contacts.city} = '')`);
      if (villes.length === 1) morceaux.push(eq(contacts.city, villes[0]));
      else if (villes.length > 1) morceaux.push(inArray(contacts.city, villes));
      conditions.push(or(...morceaux) as SQL);
      snapshot.city = villeVide ? [...villes, '__empty__'] : villes;
    }
  }

  // --- Activité -----------------------------------------------------------
  if (source.activity !== undefined && source.activity !== null) {
    if (typeof source.activity !== 'string') {
      return { ok: false, status: 400, error: 'filters.activity doit être une chaîne' };
    }
    const activite = source.activity.trim();
    if (activite !== '' && activite !== 'all') {
      if (activite.length > 200) {
        return { ok: false, status: 400, error: 'filters.activity est trop long (maximum 200)' };
      }
      if (activite === '__empty__') {
        conditions.push(sql`(${contacts.activity} IS NULL OR ${contacts.activity} = '')`);
      } else {
        conditions.push(eq(contacts.activity, activite));
      }
      snapshot.activity = activite;
    }
  }

  // --- Statut du site -----------------------------------------------------
  // `siteStatus` est le vocabulaire de la COLONNE (`site_fonctionnel` /
  // `pas_de_site` / `__empty__`) ; `site` est l'alias fermé de l'affectation
  // par villes (`tous` / `avec` / `sans`). Les deux lisent `site_status`,
  // jamais `has_site` qui porte encore des `'non'` hérités.
  if (source.siteStatus !== undefined && source.siteStatus !== null && source.siteStatus !== '') {
    if (typeof source.siteStatus !== 'string') {
      return { ok: false, status: 400, error: 'filters.siteStatus doit être une chaîne' };
    }
    const site = source.siteStatus.trim();
    if (site !== '' && site !== 'all') {
      if (site.length > 50) {
        return { ok: false, status: 400, error: 'filters.siteStatus est trop long (maximum 50)' };
      }
      if (site === '__empty__') {
        conditions.push(isNull(contacts.siteStatus));
      } else {
        conditions.push(eq(contacts.siteStatus, site));
      }
      snapshot.siteStatus = site;
    }
  } else if (source.site !== undefined && source.site !== null && source.site !== '') {
    if (typeof source.site !== 'string') {
      return { ok: false, status: 400, error: 'filters.site doit être une chaîne' };
    }
    const site = source.site.trim();
    if (site !== '' && site !== 'all' && site !== 'tous') {
      if (site === 'avec') {
        conditions.push(eq(contacts.siteStatus, 'site_fonctionnel'));
      } else if (site === 'sans') {
        conditions.push(sql`coalesce(${contacts.siteStatus}, 'pas_de_site') <> 'site_fonctionnel'`);
      } else {
        return { ok: false, status: 400, error: 'filters.site doit valoir "tous", "avec" ou "sans"' };
      }
      snapshot.site = site;
    }
  }

  // --- Téléphone présent --------------------------------------------------
  const phoneBrut = source.hasPhone ?? source.reach;
  if (phoneBrut !== undefined && phoneBrut !== null && phoneBrut !== '') {
    let hasPhone: boolean;
    if (phoneBrut === true || phoneBrut === 'true' || phoneBrut === 1 || phoneBrut === '1') {
      hasPhone = true;
    } else if (phoneBrut === false || phoneBrut === 'false' || phoneBrut === 0 || phoneBrut === '0') {
      hasPhone = false;
    } else {
      return { ok: false, status: 400, error: 'filters.hasPhone doit être un booléen' };
    }
    conditions.push(
      hasPhone
        ? sql`btrim(COALESCE(${contacts.phone}, '')) <> ''`
        : sql`btrim(COALESCE(${contacts.phone}, '')) = ''`,
    );
    snapshot.hasPhone = hasPhone;
  }

  // --- Recherche texte ----------------------------------------------------
  // `q` est le nom du nouveau contrat ; `search` est l'alias historique. La
  // condition est la MÊME que la liste (`searchCondition`) : nom, contact,
  // ville, activité, e-mail, notes, objection, site, téléphone.
  const rechercheBrute = source.q ?? source.search;
  if (rechercheBrute !== undefined && rechercheBrute !== null && rechercheBrute !== '') {
    if (typeof rechercheBrute !== 'string') {
      return { ok: false, status: 400, error: 'filters.q doit être une chaîne' };
    }
    const recherche = rechercheBrute.trim();
    if (recherche !== '') {
      if (recherche.length > 200) {
        return { ok: false, status: 400, error: 'filters.q est trop long (maximum 200)' };
      }
      conditions.push(searchCondition(recherche));
      snapshot.q = recherche;
    }
  }

  return { ok: true, conditions, explicitOwner, snapshot };
}

type ResolutionCibleAttribution =
  | { ok: true; id: number | null; name: string | null }
  | { ok: false; status: number; error: string };

/**
 * Cibles valides d'une affectation : agent (alias historique compris) ET
 * manager. Un manager peut désormais tenir un portefeuille personnel et
 * prospecter ses propres contacts ; il doit donc être proposé par les aperçus
 * et accepté par l'application.
 *
 * Un admin n'est PAS une cible : la page d'attribution sert à confier un
 * portefeuille à un commercial. La décision précédente est conservée.
 */
const ATTRIBUTION_TARGET_ROLES = [...AGENT_ROLES, 'manager'] as const;

/**
 * Résout la CIBLE de l'affectation : `null` = désassignation, sinon un agent
 * ou manager ACTIF. Un admin n'est pas une cible : la page d'attribution sert
 * à confier un portefeuille à un commercial, pas à alimenter un compte
 * d'administration.
 */
async function resoudreCibleAttribution(brut: unknown): Promise<ResolutionCibleAttribution> {
  if (brut === undefined || brut === null || brut === '') {
    return { ok: true, id: null, name: null };
  }
  const ownerId = Number(brut);
  if (!Number.isInteger(ownerId) || ownerId <= 0) {
    return { ok: false, status: 400, error: 'assignedTo invalide' };
  }
  const [owner] = await db
    .select({ id: users.id, name: users.name, role: users.role, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, ownerId));
  if (!owner) {
    return { ok: false, status: 400, error: 'Utilisateur inconnu' };
  }
  if (!(ATTRIBUTION_TARGET_ROLES as readonly string[]).includes(owner.role) || owner.disabledAt) {
    return {
      ok: false,
      status: 400,
      error: 'assignedTo doit désigner un agent ou un manager actif (compte non désactivé).',
    };
  }
  return { ok: true, id: owner.id, name: owner.name };
}

/**
 * « Trace de travail déjà posée sur la fiche ».
 *
 * Choix assumés :
 *   • `calls` : tout appel, quel qu'en soit l'auteur. Un compte rendu est un
 *     fait historique ; le réassigner effacerait le travail déjà fait.
 *   • `deals` : toute affaire, même perdue. Une affaire close reste une trace
 *     commerciale et son attribution ne doit pas être déplacée en silence.
 *   • `meetings` : tout rendez-vous, quel que soit son statut.
 *   • `call_sessions` : toute session, même non aboutie. Ouvrir le poste
 *     d'appel sur une fiche est déjà un début de travail.
 *   • claim de file ACTIF : `released_at IS NULL AND expires_at > NOW()`.
 *     Un claim expiré n'est plus un travail en cours ; il n'est donc pas
 *     compté ici (mais l'item n'est de toute façon déplacé que s'il est
 *     `pending` sans claim actif).
 *
 * Un import en masse ne crée AUCUNE de ces lignes : la file initiale reste
 * attribuable. C'est exactement la distinction demandée entre « donnée
 * importée » et « contact déjà travaillé ».
 */
function predicaTravaille(): SQL {
  return sql`(
    EXISTS (SELECT 1 FROM calls c WHERE c.contact_id = ${contacts.id})
    OR EXISTS (SELECT 1 FROM deals d WHERE d.contact_id = ${contacts.id})
    OR EXISTS (SELECT 1 FROM meetings m WHERE m.contact_id = ${contacts.id})
    OR EXISTS (SELECT 1 FROM call_sessions cs WHERE cs.contact_id = ${contacts.id})
    OR EXISTS (
      SELECT 1
        FROM queue_claims qc
        JOIN queue_items qi ON qi.id = qc.queue_item_id
       WHERE qi.contact_id = ${contacts.id}
         AND qc.released_at IS NULL
         AND qc.expires_at > NOW()
    )
  )`;
}

/** Archivé OU fusionné : les deux sont des fiches non actives. */
function predicaArchive(): SQL {
  return sql`(${contacts.archivedAt} IS NOT NULL OR ${contacts.mergedInto} IS NOT NULL)`;
}

/**
 * Propriétaire « autre » que la cible.
 *
 * Aucune protection quand l'appelant a filtré un propriétaire explicite :
 * demander « le portefeuille de A » puis le confier à B est une intention
 * lisible. En revanche, sans filtre de propriétaire, reprendre les fiches
 * déjà attribuées serait un vol silencieux — on les compte et on les protège.
 */
function predicaAutreProprietaire(
  explicitOwner: number | null | undefined,
  targetId: number | null,
): SQL | null {
  if (explicitOwner !== undefined) return null;
  if (targetId === null) return sql`${contacts.assignedTo} IS NOT NULL`;
  return sql`${contacts.assignedTo} IS NOT NULL AND ${contacts.assignedTo} IS DISTINCT FROM ${targetId}`;
}

/** Périmètre ÉCRIT : filtres + protection. Même prédicat que le comptage. */
function perimetreAffectationFiltre(
  conditions: SQL[],
  explicitOwner: number | null | undefined,
  targetId: number | null,
  reassignWorked: boolean,
): SQL {
  const morceaux: SQL[] = [...conditions, sql`NOT (${predicaArchive()})`];
  if (!reassignWorked) morceaux.push(sql`NOT (${predicaTravaille()})`);
  const autre = predicaAutreProprietaire(explicitOwner, targetId);
  if (autre) morceaux.push(sql`NOT (${autre})`);
  return and(...morceaux) as SQL;
}

interface CompteAffectationFiltre {
  matched: number;
  assignable: number;
  archived: number;
  worked: number;
  otherOwner: number;
}

/**
 * Compte l'aperçu EN UNE SEULE REQUÊTE et en SQL.
 *
 * `matched` inclut archivés/fusionnés et protégés : c'est le nombre de fiches
 * que les filtres désignent, celui que l'admin doit lire. Les trois catégories
 * de protection sont une PARTITION exacte :
 *
 *   matched = assignable + archived + worked + otherOwner
 *
 * priorité : archivé/fusionné, puis « autre propriétaire », puis « travaillé ».
 * `protected.worked` ne compte que les fiches RÉELLEMENT protégées : avec
 * `reassignWorked: true`, elles sont assignables et le compteur retombe à 0 —
 * sinon elles seraient comptées deux fois et l'écran afficherait une somme
 * fausse. `matched` et `assignable` disent déjà combien de fiches travaillées
 * sont concernées (leur écart).
 */
async function compterAffectationFiltre(
  database: any,
  conditions: SQL[],
  explicitOwner: number | null | undefined,
  targetId: number | null,
  reassignWorked: boolean,
): Promise<CompteAffectationFiltre> {
  const archive = predicaArchive();
  const travaille = predicaTravaille();
  const travailleProtege = reassignWorked ? sql`FALSE` : travaille;
  const autre = predicaAutreProprietaire(explicitOwner, targetId);
  const autreSql = autre ?? sql`FALSE`;
  const nonAutre = autre ? sql`NOT (${autreSql})` : sql`TRUE`;
  const nonTravaille = reassignWorked ? sql`TRUE` : sql`NOT (${travaille})`;
  const filtreWhere = conditions.length > 0 ? and(...conditions) : sql`TRUE`;

  const [ligne] = await database
    .select({
      matched: sql<number>`count(*)::int`,
      archived: sql<number>`(count(*) FILTER (WHERE ${archive}))::int`,
      worked: sql<number>`(count(*) FILTER (WHERE NOT (${archive}) AND ${nonAutre} AND (${travailleProtege})))::int`,
      otherOwner: sql<number>`(count(*) FILTER (WHERE NOT (${archive}) AND (${autreSql})))::int`,
      assignable: sql<number>`(count(*) FILTER (WHERE NOT (${archive}) AND ${nonAutre} AND ${nonTravaille}))::int`,
    })
    .from(contacts)
    .where(filtreWhere);

  return {
    matched: Number(ligne?.matched ?? 0),
    assignable: Number(ligne?.assignable ?? 0),
    archived: Number(ligne?.archived ?? 0),
    worked: Number(ligne?.worked ?? 0),
    otherOwner: Number(ligne?.otherOwner ?? 0),
  };
}

/** Refus métier d'une application : le statut et le corps sont portés ensemble. */
class RefusAffectationFiltre extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RefusAffectationFiltre';
  }
}

/**
 * POST /contacts/bulk-assign/filter/preview — LECTURE SEULE.
 *
 * Aucune écriture, aucun verrou : la réponse décrit exactement ce que le
 * `PUT` ferait, et `assignable` est la valeur à renvoyer dans `expectedCount`.
 * `overCap` laisse l'interface bloquer AVANT l'appel : le 422 de l'application
 * est un refus définitif, pas une invite à réessayer.
 */
router.post('/bulk-assign/filter/preview', authMiddleware, requireRole('admin'), apercuAffectationLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const cible = await resoudreCibleAttribution(req.body?.assignedTo);
    if (!cible.ok) {
      res.status(cible.status).json({ error: cible.error });
      return;
    }
    const filtres = await resoudreFiltresAttribution(req.body?.filters, req);
    if (!filtres.ok) {
      res.status(filtres.status).json({ error: filtres.error });
      return;
    }

    const reassignWorked = req.body?.reassignWorked === true;
    const compte = await compterAffectationFiltre(
      db,
      filtres.conditions,
      filtres.explicitOwner,
      cible.id,
      reassignWorked,
    );

    res.json({
      matched: compte.matched,
      assignable: compte.assignable,
      protected: {
        worked: compte.worked,
        archived: compte.archived,
        otherOwner: compte.otherOwner,
      },
      target: cible.id === null ? null : { id: cible.id, name: cible.name },
      cap: PLAFOND_AFFECTATION_FILTRE,
      overCap: compte.assignable > PLAFOND_AFFECTATION_FILTRE,
      // Additif : le périmètre normalisé est utile à l'écran et à l'audit.
      filters: filtres.snapshot,
      reassignWorked,
    });
  } catch (error) {
    console.error('Bulk assign filter preview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * PUT /contacts/bulk-assign/filter — application CONFIRMÉE.
 *
 * Trois garde-fous, dans cet ordre :
 *   1. `confirm: true` et `expectedCount` entier (400 sinon) ;
 *   2. plafond de 5 000 lignes assignables (422, refus définitif) ;
 *   3. `expectedCount` recalculé DANS la transaction (409 si la base a bougé).
 *
 * La transaction sélectionne et verrouille les lignes (`FOR UPDATE`), puis
 * écrit contact + historique + deals + réservations de file. Un échec annule
 * tout : aucun lot à moitié appliqué, aucun `batch_id` orphelin.
 */
router.put('/bulk-assign/filter', authMiddleware, requireRole('admin'), affectationLimiter, async (req: AuthRequest, res: Response) => {
  try {
    if (req.body?.confirm !== true) {
      res.status(400).json({
        error: 'Confirmation requise : renvoyer "confirm": true après avoir affiché l\'aperçu.',
      });
      return;
    }
    if (!Number.isInteger(req.body?.expectedCount) || req.body.expectedCount < 0) {
      res.status(400).json({
        error: 'expectedCount est requis et doit être le nombre "assignable" annoncé par l\'aperçu (entier >= 0).',
      });
      return;
    }
    const expectedCount = Number(req.body.expectedCount);

    const cible = await resoudreCibleAttribution(req.body?.assignedTo);
    if (!cible.ok) {
      res.status(cible.status).json({ error: cible.error });
      return;
    }
    const filtres = await resoudreFiltresAttribution(req.body?.filters, req);
    if (!filtres.ok) {
      res.status(filtres.status).json({ error: filtres.error });
      return;
    }

    const reassignWorked = req.body?.reassignWorked === true;
    // Un retrait (`assignedTo: null`) n'est pas une attribution : il n'a pas
    // d'échéance, il a un MOTIF. Le rendre obligatoire est la seule façon
    // d'expliquer plus tard pourquoi un commercial a perdu des fiches — le
    // journal `contact_assignments` ne porte qu'un code court.
    const retrait = cible.id === null;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    if (retrait && note === '') {
      res.status(400).json({
        error: 'Motif requis : indiquez pourquoi ces prospects sont retirés à leur commercial.',
      });
      return;
    }

    // Toute attribution crée un LOT DATÉ (règle R3 : échéance 30 jours,
    // couverture 80 %). Avant, ce chemin insérait un lot sans `due_at`, donc
    // invisible pour la couverture et exempté de retour automatique : deux
    // façons d'attribuer produisaient deux portefeuilles différents.
    const dueInDaysDemande = req.body?.dueInDays;
    const dueInDays = Number(dueInDaysDemande ?? PORTFOLIO_RULES.batchDays);
    if (!retrait && (!Number.isFinite(dueInDays) || dueInDays < 1 || dueInDays > 180)) {
      res.status(400).json({ error: 'Échéance invalide : indiquez un nombre de jours entre 1 et 180.' });
      return;
    }

    const raison = typeof req.body?.reason === 'string' && req.body.reason.trim() !== ''
      ? req.body.reason.trim().slice(0, 200)
      : retrait ? 'manual_withdrawal' : 'bulk_assign';
    const batchId = randomUUID();
    const maintenant = new Date();
    const dueAt = retrait ? null : new Date(maintenant.getTime() + dueInDays * 86_400_000);

    const resultat = await db.transaction(async (tx) => {
      const compte = await compterAffectationFiltre(
        tx,
        filtres.conditions,
        filtres.explicitOwner,
        cible.id,
        reassignWorked,
      );

      if (compte.assignable > PLAFOND_AFFECTATION_FILTRE) {
        throw new RefusAffectationFiltre(
          422,
          `Opération refusée : ${compte.assignable} prospect(s) assignables dépassent le plafond de ${PLAFOND_AFFECTATION_FILTRE}. Découpez l'opération par filtre.`,
          { assignable: compte.assignable, cap: PLAFOND_AFFECTATION_FILTRE },
        );
      }
      if (compte.assignable !== expectedCount) {
        throw new RefusAffectationFiltre(
          409,
          `Opération annulée : l'aperçu annonçait ${expectedCount} prospect(s) assignables, la base en contient maintenant ${compte.assignable}. `
            + `Relancez l'aperçu et confirmez sur les nouveaux chiffres.`,
          { attendu: expectedCount, assignable: compte.assignable },
        );
      }

      const perimetre = perimetreAffectationFiltre(
        filtres.conditions,
        filtres.explicitOwner,
        cible.id,
        reassignWorked,
      );

      // PRÉ-SÉLECTION SANS VERROU pour connaître les prospects AVANT de
      // verrouiller leurs lignes. On prend ensuite 42 (trié) pour tout le lot,
      // puis seulement le `FOR UPDATE`. Sans cela, la route tenait les lignes
      // de contact puis attendait les items dans le sync, face à un claim qui
      // tient l'item et attend le contact.
      const preSelection = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(perimetre)
        .orderBy(asc(contacts.id))
        .limit(PLAFOND_AFFECTATION_FILTRE + 1);
      if (preSelection.length <= PLAFOND_AFFECTATION_FILTRE) {
        await acquireContactAggregateLocksInTx(tx, preSelection.map((row: any) => row.id));
      }

      // `FOR UPDATE` fige l'ensemble entre la lecture et l'écriture : deux
      // applications concurrentes ne peuvent pas se voler leurs lignes.
      // Le `+ 1` permet de détecter une croissance au-delà du plafond sans
      // ramener 33 000 lignes en mémoire.
      const lignes = await tx
        .select()
        .from(contacts)
        .where(perimetre)
        .orderBy(asc(contacts.id))
        .limit(PLAFOND_AFFECTATION_FILTRE + 1)
        .for('update');

      if (lignes.length > PLAFOND_AFFECTATION_FILTRE) {
        throw new RefusAffectationFiltre(
          422,
          `Opération refusée : plus de ${PLAFOND_AFFECTATION_FILTRE} prospects assignables. Découpez l'opération par filtre.`,
          { assignable: lignes.length, cap: PLAFOND_AFFECTATION_FILTRE },
        );
      }
      if (lignes.length !== expectedCount) {
        throw new RefusAffectationFiltre(
          409,
          `Opération annulée : l'aperçu annonçait ${expectedCount} prospect(s) assignables, la base en contient maintenant ${lignes.length}. `
            + `Relancez l'aperçu et confirmez sur les nouveaux chiffres.`,
          { attendu: expectedCount, assignable: lignes.length },
        );
      }

      const mouvements = lignes.filter((ligne: any) => ligne.assignedTo !== cible.id);

      // Le lot est écrit AVANT l'historique : `contact_assignments.batch_id`
      // porte une FK vers lui. Le compteur `changed` est connu ici (les lignes
      // sont verrouillées), donc aucun UPDATE de compteur n'est nécessaire.
      await tx.insert(contactAssignmentBatches).values({
        id: batchId,
        createdBy: req.user!.userId,
        targetUserId: cible.id,
        filters: filtres.snapshot,
        matched: compte.matched,
        changed: mouvements.length,
        kind: retrait ? 'withdrawal' : 'batch',
        dueAt,
        note: note || null,
      });

      const ids = lignes.map((ligne: any) => ligne.id);
      // Lot vide (`expectedCount = 0`) : le lot est tout de même journalisé —
      // l'admin a confirmé une opération, elle doit rester traçable — mais on
      // n'émet aucun `IN ()` inutile.
      if (ids.length === 0) {
        return { batchId, matched: compte.matched, updated: 0, changed: 0, mouvementsReels: [] };
      }

      const updated = await tx
        .update(contacts)
        .set({
          assignedTo: cible.id,
          // Le prospect pointe vers SON lot : c'est ce lien qui permet à la
          // couverture (R3) et à la clôture du lot de retrouver les fiches.
          portfolioBatchId: cible.id ? batchId : null,
          assignedAt: cible.id ? maintenant : null,
          updatedAt: maintenant,
        })
        .where(and(inArray(contacts.id, ids), perimetre))
        .returning({ id: contacts.id });
      const updatedIds = updated.map((ligne: any) => ligne.id);
      const updatedSet = new Set(updatedIds);

      // Aligne les réservations `pending` sans claim actif. Les claims en
      // cours ne sont JAMAIS déplacés (voir services/ownership.ts).
      await syncQueueReservationsForContacts(tx, updatedIds, cible.id);

      const mouvementsReels = mouvements.filter((ligne: any) => updatedSet.has(ligne.id));
      if (mouvementsReels.length > 0) {
        // Insertion directe plutôt que `recordContactAssignments` : le helper
        // partagé ne connaît pas `batch_id`, et cette colonne est la clé de
        // l'annulation exacte du lot (cellule A2).
        await tx.insert(contactAssignments).values(
          mouvementsReels.map((ligne: any) => ({
            contactId: ligne.id,
            fromUserId: ligne.assignedTo ?? null,
            toUserId: cible.id,
            assignedBy: req.user!.userId,
            reason: raison,
            batchId,
          })),
        );
        // Les deals suivent le nouveau propriétaire. `target = null` est un
        // no-op assumé : on n'efface pas l'attribution du chiffre d'affaires.
        await moveDealsToContactOwner(tx, mouvementsReels.map((ligne: any) => ligne.id), cible.id);
      }

      return {
        batchId,
        matched: compte.matched,
        updated: updatedIds.length,
        changed: mouvementsReels.length,
        mouvementsReels,
      };
    });

    // Audit APRÈS le COMMIT, une ligne par prospect réellement déplacé —
    // même modèle que les deux modes de `/bulk-assign`.
    await auditEachContact(resultat.mouvementsReels.map((ligne: any) => ({
      entityId: ligne.id,
      action: cible.id === null ? 'unassign' : 'assign',
      before: contactAuditSnapshot(ligne),
      after: contactAuditSnapshot({ ...ligne, assignedTo: cible.id }),
    })), req.user!.userId);

    await emitEvent({
      req,
      kind: 'contact.assigned',
      // Échantillon borné : `emitEvent` résout la visibilité des reps avec un
      // `id = ANY(...)`; inutile d'y verser 5 000 identifiants.
      contactIds: resultat.mouvementsReels.slice(0, 200).map((ligne: any) => ligne.id),
      summary: cible.id === null
        ? `${resultat.changed} prospect(s) retiré(s) à leur commercial (lot ${batchId.slice(0, 8)}) — motif : ${note}`
        : `${resultat.changed} prospect(s) assigné(s) à ${cible.name ?? 'un agent'} (lot ${batchId.slice(0, 8)}, échéance ${dueAt ? dueAt.toISOString().slice(0, 10) : '—'})`,
      payload: {
        assignedTo: cible.id,
        batchId,
        matched: resultat.matched,
        count: resultat.changed,
        filters: filtres.snapshot,
      },
    });

    res.json({
      batchId: resultat.batchId,
      matched: resultat.matched,
      updated: resultat.updated,
      changed: resultat.changed,
      kind: retrait ? 'withdrawal' : 'batch',
      dueAt: dueAt ? dueAt.toISOString() : null,
      dueInDays: retrait ? null : dueInDays,
      note: note || null,
    });
  } catch (error) {
    if (error instanceof RefusAffectationFiltre) {
      res.status(error.status).json({ error: error.message, ...error.details });
      return;
    }
    console.error('Bulk assign filter error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * A2 — ANNULATION D'UN LOT D'AFFECTATION PAR FILTRES.
 *
 * Un lot n'est annulable que dans les 5 minutes qui suivent son application :
 * au-delà, les commerciaux ont eu le temps de travailler les fiches et une
 * restauration en masse effacerait ce travail. La fenêtre est volontairement
 * courte ; l'historique (`contact_assignments`) reste la trace permanente.
 *
 * L'annulation est EXACTE, pas un rejeu des filtres : `contact_assignments`
 * porte le `batch_id` et le propriétaire d'avant pour chaque fiche déplacée.
 * Rejouer `filters` désignerait aujourd'hui un autre ensemble (des fiches ont
 * pu être créées, archivées ou réassignées entre-temps).
 *
 * Elle est aussi TOUT OU RIEN : si une seule fiche du lot n'appartient plus à
 * la cible du lot, aucune fiche n'est restaurée. Un état à moitié annulé serait
 * impossible à expliquer et laisserait l'admin croire que le lot est revenu.
 */
const FENETRE_ANNULATION_LOT_MS = 5 * 60 * 1000;

/** Forme UUID : un identifiant malformé ne peut désigner aucun lot. */
const UUID_LOT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Refus métier d'une annulation : statut + corps portés ensemble. */
class RefusAnnulationLot extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RefusAnnulationLot';
  }
}

/**
 * POST /contacts/bulk-assign/:batchId/undo — annulation d'un lot, 5 min max.
 *
 * Réponses :
 *   • 404 lot inconnu (ou identifiant qui n'a pas la forme d'un UUID) ;
 *   • 410 lot plus vieux que 5 minutes ;
 *   • 409 lot déjà annulé ;
 *   • 409 une fiche du lot a changé de propriétaire depuis (`conflicts`) ;
 *   • 200 `{ batchId, restored, skipped }`.
 *
 * La transaction verrouille le lot puis les fiches : deux annulations
 * concurrentes ne peuvent pas restaurer deux fois le même lot, et la
 * vérification de conflit porte sur l'état réellement écrit.
 */
router.post('/bulk-assign/:batchId/undo', authMiddleware, requireRole('admin'), affectationLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const batchId = String(req.params.batchId ?? '');
    if (!UUID_LOT.test(batchId)) {
      res.status(404).json({ error: 'Lot d\'affectation inconnu' });
      return;
    }

    const maintenant = new Date();

    const resultat = await db.transaction(async (tx) => {
      // Le verrou du lot sérialise les annulations : la seconde lira
      // `undone_at` renseigné par la première.
      const [lot] = await tx
        .select()
        .from(contactAssignmentBatches)
        .where(eq(contactAssignmentBatches.id, batchId))
        .for('update');

      if (!lot) {
        throw new RefusAnnulationLot(404, 'Lot d\'affectation inconnu');
      }

      const age = maintenant.getTime() - new Date(lot.createdAt).getTime();
      if (age > FENETRE_ANNULATION_LOT_MS) {
        throw new RefusAnnulationLot(
          410,
          'Annulation impossible : un lot ne peut être annulé que dans les 5 minutes suivant son application.',
          { batchId },
        );
      }
      if (lot.undoneAt) {
        throw new RefusAnnulationLot(
          409,
          'Ce lot a déjà été annulé.',
          { batchId, undoneAt: lot.undoneAt },
        );
      }

      const mouvements = await tx
        .select({
          id: contactAssignments.id,
          contactId: contactAssignments.contactId,
          fromUserId: contactAssignments.fromUserId,
          toUserId: contactAssignments.toUserId,
        })
        .from(contactAssignments)
        .where(eq(contactAssignments.batchId, batchId))
        .orderBy(asc(contactAssignments.id));

      // Un lot applique UN mouvement par fiche. On déduplique quand même :
      // une restauration unique par prospect est une garantie, pas une
      // hypothèse sur les données.
      const parContact = new Map<number, (typeof mouvements)[number]>();
      let skipped = 0;
      for (const mouvement of mouvements) {
        if (parContact.has(mouvement.contactId)) {
          skipped += 1;
          continue;
        }
        parContact.set(mouvement.contactId, mouvement);
      }

      const ids = [...parContact.keys()];
      if (ids.length === 0) {
        // Lot confirmé mais sans mouvement (expectedCount = 0) : il reste
        // annulable et doit être marqué, sinon un second appel le croirait
        // encore actif.
        await tx
          .update(contactAssignmentBatches)
          .set({ undoneAt: maintenant, undoneBy: req.user!.userId })
          .where(eq(contactAssignmentBatches.id, batchId));
        return { batchId, restored: 0, skipped: 0, restaures: [] as Array<{ ligne: any; mouvement: (typeof mouvements)[number] }> };
      }

      // Verrou d'agrégat de tout le lot, trié, avant les lignes de contact.
      await acquireContactAggregateLocksInTx(tx, ids);

      const lignes = await tx
        .select()
        .from(contacts)
        .where(inArray(contacts.id, ids))
        .for('update');
      const parId = new Map<number, any>(lignes.map((ligne: any) => [ligne.id, ligne]));

      // Une fiche absente a été supprimée depuis (cascade sur
      // contact_assignments) : il n'y a rien à restaurer, ce n'est pas un
      // conflit. Une fiche encore là mais tenue par un autre propriétaire que
      // la cible du lot est un conflit : on refuse le lot ENTIER.
      const conflits = ids.filter((id) => {
        const ligne = parId.get(id);
        if (!ligne) return false;
        return ligne.assignedTo !== parContact.get(id)!.toUserId;
      });
      skipped += ids.filter((id) => parId.get(id) === undefined).length;

      if (conflits.length > 0) {
        throw new RefusAnnulationLot(
          409,
          `Annulation refusée : ${conflits.length} prospect(s) du lot ont changé de propriétaire depuis l'application. `
            + `Aucune fiche n'a été restaurée.`,
          { batchId, conflicts: conflits.length },
        );
      }

      const restaures = ids
        .filter((id) => parId.get(id) !== undefined)
        .map((id) => ({
          ligne: parId.get(id),
          mouvement: parContact.get(id)!,
        }));

      // Regroupe par propriétaire précédent : une écriture contact + file +
      // deals par groupe, au lieu de N allers-retours. L'ordre d'insertion de
      // la Map est stable, donc `null` (file partagée) est traité comme les
      // autres.
      const parProprietaire = new Map<number | null, number[]>();
      for (const { ligne, mouvement } of restaures) {
        const owner = mouvement.fromUserId ?? null;
        const groupe = parProprietaire.get(owner);
        if (groupe) groupe.push(ligne.id);
        else parProprietaire.set(owner, [ligne.id]);
      }

      const mouvementsHistorique: Array<{
        contactId: number;
        fromUserId: number | null;
        toUserId: number | null;
        assignedBy: number;
        reason: string;
        batchId: null;
      }> = [];

      for (const [owner, groupeIds] of parProprietaire) {
        await tx
          .update(contacts)
          .set({
            assignedTo: owner,
            portfolioBatchId: null,
            assignedAt: owner ? maintenant : null,
            updatedAt: maintenant,
          })
          .where(inArray(contacts.id, groupeIds));
        // Mêmes règles qu'à l'application : seules les réservations `pending`
        // sans claim actif suivent le contact. Un claim en cours reste au nom
        // de l'agent qui a commencé le travail.
        await syncQueueReservationsForContacts(tx, groupeIds, owner);
        // `owner = null` est le no-op documenté : on n'efface pas
        // l'attribution du chiffre d'affaires.
        await moveDealsToContactOwner(tx, groupeIds, owner);

        for (const id of groupeIds) {
          const mouvement = parContact.get(id)!;
          // Une fiche dont `from === to` n'a pas bougé : ne pas inventer de
          // mouvement d'historique.
          if ((mouvement.fromUserId ?? null) === (mouvement.toUserId ?? null)) continue;
          mouvementsHistorique.push({
            contactId: id,
            fromUserId: mouvement.toUserId,
            toUserId: mouvement.fromUserId,
            assignedBy: req.user!.userId,
            reason: 'batch_undo',
            batchId: null,
          });
        }
      }

      if (mouvementsHistorique.length > 0) {
        // `batch_id = NULL` : la ligne d'annulation n'appartient PAS au lot
        // annulé (sinon une seconde annulation le rejouerait) ; c'est le
        // marqueur `undone_at` qui ferme le lot.
        await tx.insert(contactAssignments).values(mouvementsHistorique);
      }

      await tx
        .update(contactAssignmentBatches)
        .set({ undoneAt: maintenant, undoneBy: req.user!.userId })
        .where(eq(contactAssignmentBatches.id, batchId));

      return { batchId, restored: restaures.length, skipped, restaures };
    });

    // Audit APRÈS le COMMIT, une ligne par fiche restaurée — même modèle que
    // l'application. `audit()` est aval : son échec ne défait pas l'annulation.
    await auditEachContact(
      resultat.restaures.map(({ ligne, mouvement }) => ({
        entityId: ligne.id,
        action: 'batch_undo',
        before: contactAuditSnapshot(ligne),
        after: contactAuditSnapshot({ ...ligne, assignedTo: mouvement.fromUserId ?? null }),
      })),
      req.user!.userId,
    );

    await emitEvent({
      req,
      kind: 'contact.assigned',
      contactIds: resultat.restaures.slice(0, 200).map(({ ligne }) => ligne.id),
      summary: `Annulation du lot ${batchId.slice(0, 8)} : ${resultat.restored} prospect(s) rendu(s) à leur propriétaire précédent`,
      payload: {
        batchId,
        restored: resultat.restored,
        skipped: resultat.skipped,
      },
    });

    res.json({
      batchId: resultat.batchId,
      restored: resultat.restored,
      skipped: resultat.skipped,
    });
  } catch (error) {
    if (error instanceof RefusAnnulationLot) {
      res.status(error.status).json({ error: error.message, ...error.details });
      return;
    }
    console.error('Bulk assign undo error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * REMISE À ZÉRO des portefeuilles des démarcheurs.
 *
 * Le pendant de l'affectation, demandé pour redistribuer proprement : vider
 * tous les portefeuilles tenus par des démarcheurs, pour que l'administrateur
 * puisse ensuite confier à chacun un nombre choisi de prospects, au lieu
 * d'hériter d'une répartition qu'il n'a pas faite.
 *
 * CE QUE CETTE OPÉRATION NE FAIT PAS, et c'est le point le plus important :
 *  • elle ne supprime AUCUNE ligne de `contacts` — elle remet `assigned_to` à
 *    NULL. Le prospect, ses appels, ses notes, ses rendez-vous et ses devis
 *    restent intacts ;
 *  • elle n'archive rien : un prospect désattribué retourne dans la file
 *    partagée, où l'admin le voit et peut le réattribuer ;
 *  • elle ne touche PAS les portefeuilles tenus par un compte au rôle `admin`.
 *    Le SuperAdmin détient à lui seul une part importante du portefeuille
 *    assigné ; le vider au passage viderait un portefeuille de travail que
 *    personne n'a demandé à vider. Le périmètre est donc « rôle agent », et
 *    l'aperçu écrit ce qui reste dehors.
 *
 *    F0.3 — « agent » accepte AUSSI l'alias historique `demarcheur` via
 *    `AGENT_ROLES`. Un filtre `role = 'demarcheur'` seul se viderait
 *    silencieusement après la migration des rôles (leçon F0.2) : l'admin
 *    verrait « 0 prospect » alors que les portefeuilles sont pleins.
 *
 * Elle est RÉVERSIBLE, et la réversibilité ne repose sur rien de nouveau :
 * chaque ligne désattribuée produit une ligne d'`audit_log` portant `before`
 * (l'ancien propriétaire) — le journal est append-only et n'est jamais purgé.
 * Rejouer `before` suffit à rendre à chacun ses prospects.
 */
async function compterPortefeuillesDemarcheurs(): Promise<{
  parRep: { userId: number; nom: string; desactive: boolean; nombre: number }[];
  total: number;
  idsDemarcheurs: number[];
}> {
  const idsDemarcheurs = (
    await db.select({ id: users.id }).from(users).where(inArray(users.role, [...AGENT_ROLES]))
  ).map((r) => r.id);

  const lignes = await db
    .select({
      userId: users.id,
      nom: users.name,
      disabledAt: users.disabledAt,
      nombre: sql<number>`count(${contacts.id})::int`,
    })
    .from(users)
    .innerJoin(contacts, and(eq(contacts.assignedTo, users.id), isNull(contacts.archivedAt)))
    .where(inArray(users.role, [...AGENT_ROLES]))
    .groupBy(users.id, users.name, users.disabledAt);

  const parRep = lignes
    .map((l) => ({
      userId: l.userId,
      nom: l.nom,
      desactive: Boolean(l.disabledAt),
      nombre: Number(l.nombre),
    }))
    .sort((a, b) => b.nombre - a.nombre);

  return { parRep, total: parRep.reduce((acc, l) => acc + l.nombre, 0), idsDemarcheurs };
}

router.post('/portfolio-reset/preview', authMiddleware, requireRole('admin'), apercuAffectationLimiter, async (_req: AuthRequest, res: Response) => {
  try {
    const { parRep, total } = await compterPortefeuillesDemarcheurs();
    // Ce qui N'EST PAS visé : les portefeuilles des comptes admin. Le dire
    // évite que l'administrateur croie avoir tout vidé alors que son propre
    // portefeuille — souvent le plus gros — n'a pas bougé.
    const portefeuillesAdmin = await db
      .select({
        userId: users.id,
        nom: users.name,
        nombre: sql<number>`count(${contacts.id})::int`,
      })
      .from(users)
      .innerJoin(contacts, and(eq(contacts.assignedTo, users.id), isNull(contacts.archivedAt)))
      .where(eq(users.role, 'admin'))
      .groupBy(users.id, users.name);

    res.json({
      total,
      parRep,
      nbDemarcheurs: parRep.length,
      horsPerimetre: {
        total: portefeuillesAdmin.reduce((acc, l) => acc + Number(l.nombre), 0),
        parRep: portefeuillesAdmin.map((l) => ({ userId: l.userId, nom: l.nom, nombre: Number(l.nombre) })),
        raison: 'Comptes au rôle admin : la remise à zéro ne vide que les portefeuilles des démarcheurs.',
      },
      definition: 'Prospects actifs (non archivés) dont le propriétaire est un compte au rôle « démarcheur ». La remise à zéro remet leur propriétaire à NULL : ils retournent dans la file partagée. Aucune note, aucun appel, aucun rendez-vous n’est supprimé.',
    });
  } catch (error) {
    console.error('Portfolio reset preview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/portfolio-reset', authMiddleware, requireRole('admin'), affectationLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const corps = req.body ?? {};
    if (corps.confirm !== true) {
      res.status(400).json({
        error: 'Confirmation requise : renvoyer "confirm": true (affichez d\'abord l\'aperçu).',
      });
      return;
    }
    if (!Number.isInteger(corps.expectedCount) || Number(corps.expectedCount) < 0) {
      res.status(400).json({
        error: 'expectedCount est requis et doit être le nombre de lignes annoncé par l\'aperçu (entier >= 0).',
      });
      return;
    }
    const expectedCount = Number(corps.expectedCount);

    const { idsDemarcheurs, total } = await compterPortefeuillesDemarcheurs();
    // Même garde-fou que l'affectation par villes : la base a-t-elle bougé
    // depuis l'aperçu ? Ici l'enjeu est plus grand, la périmètre est tout le
    // portefeuille des démarcheurs.
    if (total !== expectedCount) {
      res.status(409).json({
        error: `Opération annulée : l'aperçu annonçait ${expectedCount} prospect(s), la base en contient maintenant ${total}. Relancez l'aperçu et confirmez sur les nouveaux chiffres.`,
        attendu: expectedCount,
        total,
      });
      return;
    }

    if (idsDemarcheurs.length === 0 || total === 0) {
      res.json({ success: true, total: 0, updated: 0, changed: 0 });
      return;
    }

    const maintenant = new Date();
    let curseur = 0;
    let ecrit = 0;
    const echantillon: number[] = [];

    // Périmètre réappliqué à l'écriture, comme partout ailleurs : un prospect
    // qui change de main entre la lecture et l'écriture est retiré du lot. On
    // ne peut donc jamais écrire PLUS que l'aperçu, seulement moins.
    const perimetre = and(
      inArray(contacts.assignedTo, idsDemarcheurs),
      isNull(contacts.archivedAt),
    ) as SQL;

    for (;;) {
      const lot = await db.select().from(contacts)
        .where(and(perimetre, gt(contacts.id, curseur)))
        .orderBy(asc(contacts.id))
        .limit(LOT_AFFECTATION);
      if (lot.length === 0) break;
      curseur = lot[lot.length - 1].id;

      const touches = await db.update(contacts)
        .set({ assignedTo: null, updatedAt: maintenant })
        .where(and(inArray(contacts.id, lot.map((r: any) => r.id)), perimetre))
        .returning({ id: contacts.id });
      const touchesIds = new Set(touches.map((r: any) => r.id));
      ecrit += touches.length;

      const moves = lot.filter((r: any) => touchesIds.has(r.id));
      // F0.3 — la remise à zéro est un mouvement d'ownership : chaque prospect
      // rendu à la file partagée laisse une ligne d'historique (to = NULL).
      await recordContactAssignments(
        db,
        moves.map((r: any) => ({
          contactId: r.id,
          fromUserId: r.assignedTo ?? null,
          toUserId: null,
          reason: 'portfolio_reset' as const,
        })),
        req.user!.userId,
      );
      await auditEachContact(moves.map((r: any) => ({
        entityId: r.id,
        action: 'unassign',
        before: contactAuditSnapshot(r),
        after: contactAuditSnapshot({ ...r, assignedTo: null }),
      })), req.user!.userId);

      for (const r of moves) {
        if (echantillon.length < 200) echantillon.push(r.id);
      }
      if (lot.length < LOT_AFFECTATION) break;
    }

    await emitEvent({
      req,
      kind: 'contact.assigned',
      contactIds: echantillon,
      summary: `Remise à zéro des portefeuilles : ${ecrit} prospect(s) rendus à la file partagée`,
      payload: { assignedTo: null, count: ecrit, reset: true },
    });

    res.json({
      success: true,
      mode: 'portfolio-reset',
      total,
      updated: ecrit,
      changed: ecrit,
      avertissement: ecrit !== total
        ? `${total - ecrit} prospect(s) ont été modifiés par une autre opération pendant l'écriture et n'ont pas été touchés.`
        : null,
    });
  } catch (error) {
    console.error('Portfolio reset error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Bulk archive. The bulk delete removed rows outright, which cascaded into
 * calls, deals and referrals: one mis-click destroyed a prospect's whole history.
 *
 * Registered above PUT /:id: Express matches routes in registration order, so a
 * "/bulk-archive" request would otherwise be captured by the "/:id" pattern,
 * fail parseId() and answer 404.
 */
router.put('/bulk-archive', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ error: 'ids (array) requis' });
      return;
    }
    const numericIds = [...new Set(ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0))];
    if (numericIds.length === 0) {
      res.status(400).json({ error: 'ids invalides' });
      return;
    }
    // Tout le lot est archivé ET nettoyé dans UNE transaction. Le verrou
    // d'agrégat précède les verrous de ligne (`aggregateLock.ts`) ; le même
    // prédicat `archived_at IS NULL` sert à sélectionner et à mettre à jour,
    // donc l'audit ne journalise que des lignes réellement archivées.
    const outcome = await db.transaction(async (tx) => {
      await acquireContactAggregateLocksInTx(tx, numericIds);

      const archivable = await tx
        .select()
        .from(contacts)
        .where(and(inArray(contacts.id, numericIds), isNull(contacts.archivedAt)))
        .for('update');
      if (archivable.length === 0) {
        return { archived: [] as Array<{ id: number }>, cleanup: { contactIds: [], skippedItems: 0, releasedClaims: 0 } };
      }

      const now = new Date();
      const archived = await tx.update(contacts)
        .set({ archivedAt: now, archivedBy: req.user!.userId, updatedAt: now })
        .where(and(
          inArray(contacts.id, archivable.map((row) => row.id)),
          isNull(contacts.archivedAt),
        ))
        .returning({ id: contacts.id });

      // Un prospect archivé ne doit plus être claimable : claims libérés et
      // items actionnables sortis par l'exécuteur système, dans cette même
      // transaction. Les items done/skipped restent l'historique.
      const cleanup = await cleanupContactQueueInTx(tx, {
        contactIds: archived.map((row) => row.id),
        actorUserId: req.user!.userId,
        reason: 'archived',
        outcome: 'archived',
      });

      const archivedIds = new Set(archived.map((row) => row.id));
      for (const existing of archivable) {
        if (!archivedIds.has(existing.id)) continue;
        await tx.insert(auditLog).values({
          entity: 'contact',
          entityId: existing.id,
          action: 'archive',
          actorUserId: req.user!.userId,
          before: contactAuditSnapshot(existing),
          after: {
            ...contactAuditSnapshot({ ...existing, archivedAt: now, archivedBy: req.user!.userId }),
            queueCleanup: cleanup,
          },
        });
      }

      return { archived, cleanup };
    });

    res.json({
      success: true,
      archived: outcome.archived.length,
      queueCleanup: outcome.cleanup,
    });
  } catch (error) {
    console.error('Bulk archive error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * POST /api/contacts/:id/transitions — l'API dédiée de la machine prospect.
 *
 * Contrat :
 *   body  { to, expectedFrom?, reason?, idempotencyKey? }
 *   200   { contact, transition, replayed, changed, current, allowedTo }
 *   403   { code: 'system_only', current, allowedTo }
 *   409   { code: 'stale_state'|'invalid_transition'|'contact_merged'|
 *                 'contact_anonymized'|'idempotency_conflict',
 *           current, allowedTo }
 *
 * `system` n'est jamais lu du corps : seules les routes internes (machine de
 * vente) peuvent poser `signe`/`perdu`.
 */
router.post(
  '/:id/transitions',
  authMiddleware,
  validate(contactTransitionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        res.status(404).json({ error: 'Prospect non trouvé' });
        return;
      }
      const existing = (await db.select().from(contacts).where(eq(contacts.id, id)))[0];
      if (!existing) {
        res.status(404).json({ error: 'Prospect non trouvé' });
        return;
      }
      if (!isAdmin(req) && existing.assignedTo !== null && existing.assignedTo !== req.user!.userId) {
        res.status(403).json({ error: 'Accès interdit' });
        return;
      }

      const body = req.body as z.infer<typeof contactTransitionSchema>;
      const result = await applyContactTransition({
        contactId: id,
        to: body.to as ContactStage,
        expectedFrom: body.expectedFrom as ContactStage | null | undefined,
        actorId: req.user!.userId,
        reason: body.reason ?? null,
        idempotencyKey: body.idempotencyKey ?? null,
        system: false,
      });

      res.json({
        contact: isAdmin(req)
          ? result.contact
          : projectContact(result.contact as unknown as Record<string, unknown>, req.user),
        transition: result.transition,
        replayed: result.replayed,
        changed: result.changed,
        previousStage: result.previousStage,
        current: result.currentStage,
        allowedTo: result.allowedTo,
      });
    } catch (error) {
      if (error instanceof ContactTransitionError) {
        sendContactTransitionError(res, error);
        return;
      }
      console.error('Contact transition error:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  },
);

router.put('/:id', authMiddleware, validate(contactSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const existing = (await db.select().from(contacts).where(eq(contacts.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }

    if (!isAdmin(req) && existing.assignedTo !== null && existing.assignedTo !== req.user!.userId) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }

    // POLITIQUE DE CHAMPS — un agent ne peut pas réaffecter un prospect.
    // Jusqu'ici la route IGNORAIT silencieusement `assignedTo` : le client
    // croyait avoir écrit, la fiche n'avait pas bougé. Un refus explicite est
    // la seule réponse honnête — et c'est le serveur qui tranche, pas
    // l'interface qui masquerait le champ.
    if (!isAdmin(req) && Object.prototype.hasOwnProperty.call(req.body, 'assignedTo')) {
      res.status(403).json({
        error: 'Champ non autorisé : seul un administrateur peut réaffecter un prospect.',
      });
      return;
    }

    const allowed = isAdmin(req)
      ? pickAllowedFields(req.body, [...CONTACT_UPDATE_FIELDS, 'assignedTo'])
      : pickAllowedFields(req.body, CONTACT_UPDATE_FIELDS);

    // L'étape ne s'écrit JAMAIS directement ici : elle passe par l'exécuteur
    // unique (machine + verrou + historique + audit). On la retire du patch
    // générique pour ne pas créer une seconde source de vérité.
    const hasStage = Object.prototype.hasOwnProperty.call(allowed, 'stage');
    const requestedStage = hasStage ? allowed.stage : undefined;
    delete allowed.stage;
    if (hasStage && !isContactStage(requestedStage)) {
      res.status(400).json({ error: 'Stage invalide' });
      return;
    }
    const stageTarget = hasStage ? (requestedStage as ContactStage) : null;

    // Cible non nulle : l'utilisateur doit exister (même contrat que le mode
    // `ids` de PUT /bulk-assign). Sans ce contrôle, la violation de clé
    // étrangère remontait en 500 générique. `null` reste valide : c'est la
    // désassignation vers la file partagée, traitée par la transaction plus bas.
    if (Object.prototype.hasOwnProperty.call(allowed, 'assignedTo') && allowed.assignedTo !== null) {
      const ownerId = allowed.assignedTo as number;
      const [owner] = await db
        .select({ id: users.id, role: users.role, disabledAt: users.disabledAt })
        .from(users)
        .where(eq(users.id, ownerId));
      if (!owner) {
        res.status(400).json({ error: 'Utilisateur inconnu' });
        return;
      }
      // Même contrat que l'affectation de masse : la cible est un commercial
      // actif (agent ou manager). Sans ce contrôle, on pouvait confier une
      // fiche à un compte désactivé — portefeuille mort — ou à un admin, que
      // la règle exclut explicitement.
      if (owner.disabledAt || !(ATTRIBUTION_TARGET_ROLES as readonly string[]).includes(owner.role)) {
        res.status(400).json({ error: 'Le propriétaire doit être un agent ou un manager actif.' });
        return;
      }
    }

    // D14 — même normalisation qu'à la création. On ne touche pas à la ville
    // si le champ n'est pas dans le patch.
    if (Object.prototype.hasOwnProperty.call(allowed, 'city')) {
      allowed.city = applyCityAlias(allowed.city, await loadCityAliasMap());
    }

    // ATOMICITÉ (E0.1b) — l'écriture du contact, l'historique d'ownership, la
    // propagation aux deals et l'alignement des réservations de file partagent
    // UNE transaction.
    //
    // AVANT : le contact était écrit puis `syncQueueReservationsForContacts`
    // s'exécutait APRÈS le COMMIT. Si le sync échouait, la route renvoyait 500
    // alors que le prospect était déjà réassigné ; un rejeu avec le même
    // `assignedTo` ne voyait plus de changement de propriétaire et ne
    // relançait donc jamais le sync — divergence permanente entre
    // `contacts.assigned_to` et `queue_items.assigned_to`.
    //
    // Désormais : soit tout est écrit, soit rien. Le `FOR UPDATE` sérialise
    // deux affectations concurrentes : la seconde lit le propriétaire réellement
    // écrit par la première et journalise un mouvement juste (A→B puis B→C,
    // jamais A→C sur une lecture périmée).
    const outcome = await db.transaction(async (tx) => {
      // VERROU D'AGRÉGAT AVANT LA LIGNE. Le claim verrouille l'item puis le
      // contact ; sans cette clé consultative commune, une mise à jour de
      // contact tenait la ligne puis attendait l'item pendant qu'un claim
      // faisait l'inverse. 42 est pris ici avant `FOR UPDATE`, et de nouveau
      // (réentrant) par `syncQueueReservationsForContacts`.
      await acquireContactAggregateLocksInTx(tx, id);

      const [before] = await tx
        .select()
        .from(contacts)
        .where(eq(contacts.id, id))
        .for('update');
      // Prospect supprimé entre la vérification et la transaction.
      if (!before) return null;

      let after = before;
      let stageTransition: ContactTransitionResult | null = null;

      // Champs hors étape : une seule écriture groupée. Un PUT qui ne change
      // que l'étape n'écrit pas `updatedAt` deux fois.
      if (Object.keys(allowed).length > 0) {
        [after] = await tx.update(contacts).set({
          ...allowed,
          updatedAt: new Date(),
        }).where(eq(contacts.id, id)).returning();
      }

      // Étape : même exécuteur que `POST /:id/transitions`, dans la MÊME
      // transaction. Un refus (terminal, fusion, anonymisation, concurrence)
      // annule aussi les autres champs : on ne laisse pas une fiche à moitié
      // enregistrée. `emitEvent: false` car le COMMIT n'a pas encore eu lieu.
      if (stageTarget !== null) {
        stageTransition = await applyContactTransition({
          contactId: id,
          to: stageTarget,
          actorId: req.user!.userId,
          system: false,
          reason: 'contact_update',
          tx,
          emitEvent: false,
        });
        after = stageTransition.contact;
      }

      // F0.3 — LE CONTACT EST LA SOURCE DE VÉRITÉ DE L'OWNERSHIP.
      //
      // Deux effets, dans cet ordre : (1) une ligne d'historique nominative et
      // horodatée, écrite seulement si le propriétaire a réellement changé ;
      // (2) les deals liés suivent le nouveau propriétaire. On ne touche JAMAIS
      // à calls.user_id : l'auteur d'un appel reste le commercial qui l'a passé,
      // même si le prospect a changé de main depuis (historique, litige, paie).
      //
      // `assignedTo` n'est autorisé qu'à l'admin par `pickAllowedFields` plus
      // haut ; un agent ne peut donc pas déclencher cette branche.
      const ownershipRequested = Object.prototype.hasOwnProperty.call(allowed, 'assignedTo');
      const ownershipChanged = (before.assignedTo ?? null) !== (after.assignedTo ?? null);

      if (ownershipRequested) {
        if (ownershipChanged) {
          await recordContactAssignments(tx, [{
            contactId: id,
            fromUserId: before.assignedTo ?? null,
            toUserId: after.assignedTo ?? null,
            reason: 'single_update',
          }], req.user?.userId ?? null);
          await moveDealsToContactOwner(tx, [id], after.assignedTo ?? null);
        }
        // REJOUABLE même sans changement d'ownership : si une requête
        // précédente a échoué après l'écriture du contact (état historique
        // possible avant cette transaction), renvoyer le même `assignedTo`
        // répare les réservations pending/sans claim au lieu de les laisser
        // divergentes. Le sync est idempotent (`IS DISTINCT FROM`).
        await syncQueueReservationsForContacts(tx, [id], after.assignedTo ?? null);
      }

      return { before, after, stageTransition };
    });

    if (!outcome) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const { before: existingBefore, after: contact, stageTransition } = outcome;

    // Trace d'audit : `existingBefore` a été lu DANS la transaction, avant
    // l'écriture, c'est donc le véritable avant. Un PUT sans aucun champ
    // autorisé ne modifie rien (au mieux un updatedAt) et ne produit donc pas
    // de ligne.
    if (Object.keys(allowed).length > 0) {
      await audit({
        entity: 'contact',
        entityId: id,
        action: 'update',
        actorUserId: req.user?.userId ?? null,
        before: contactAuditSnapshot(existingBefore),
        after: contactAuditSnapshot(contact),
      });
    }

    // Un PUT modifie potentiellement plusieurs choses : priorité d'affichage
    // stage (déjà émis par l'exécuteur, après commit) > opt-out > « mise à jour
    // générique » — un seul événement par action.
    const stageChanged = stageTransition?.changed === true;
    const dncValue = (allowed as { dnc?: number | boolean | null }).dnc;
    const newlyBlocked = (dncValue === 1 || dncValue === true) && !existingBefore.dnc;

    if (stageChanged) {
      await emitContactStageChanged(stageTransition!, req.user?.role ?? null);
    } else if (newlyBlocked) {
      await emitEvent({
        req,
        kind: 'contact.blocked',
        contactIds: [id],
        summary: `Opt-out enregistré — « ${contact.businessName} »`,
        payload: { reason: (allowed as { dncReason?: string | null }).dncReason ?? null },
      });
    } else if (Object.keys(allowed).length > 0) {
      await emitEvent({
        req,
        kind: 'contact.updated',
        contactIds: [id],
        summary: `Fiche mise à jour — « ${contact.businessName} »`,
        payload: { fields: Object.keys(allowed) },
      });
    }
    // Un agent vient d'écrire via le cockpit : la réponse suit la même politique
    // de champs que la lecture. Renvoyer la ligne brute exposerait les données
    // financières que la projection agent retire.
    res.json(isAdmin(req) ? contact : projectContact(contact as unknown as Record<string, unknown>, req.user));
  } catch (error) {
    console.error('Update contact error:', error);
    if (error instanceof ContactTransitionError) {
      sendContactTransitionError(res, error);
      return;
    }
    const duplicate = uniqueViolationMessage(error);
    if (duplicate) {
      res.status(409).json({ error: duplicate });
      return;
    }
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Archive, never delete.
 *
 * contacts is the parent of calls, deals and referrals with ON DELETE CASCADE,
 * so deleting a prospect destroyed its whole history irreversibly. Archiving
 * hides the lead everywhere while keeping every call, quote and referral, and
 * can be undone.
 */
router.post('/:id/archive', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id)!;
    const outcome = await db.transaction(async (tx) => {
      await acquireContactAggregateLocksInTx(tx, id);

      const [existing] = await tx
        .select()
        .from(contacts)
        .where(eq(contacts.id, id))
        .limit(1)
        .for('update');
      if (!existing) return { kind: 'missing' as const };
      if (existing.archivedAt) return { kind: 'already' as const };

      const now = new Date();
      const [row] = await tx.update(contacts)
        .set({ archivedAt: now, archivedBy: req.user!.userId, updatedAt: now })
        .where(and(eq(contacts.id, id), isNull(contacts.archivedAt)))
        .returning({ id: contacts.id });

      const cleanup = await cleanupContactQueueInTx(tx, {
        contactIds: [id],
        actorUserId: req.user!.userId,
        reason: 'archived',
        outcome: 'archived',
      });

      // L'audit est dans la transaction : une archive sans preuve n'existe pas.
      await tx.insert(auditLog).values({
        entity: 'contact',
        entityId: id,
        action: 'archive',
        actorUserId: req.user!.userId,
        before: contactAuditSnapshot(existing),
        after: {
          ...contactAuditSnapshot({ ...existing, archivedAt: now, archivedBy: req.user!.userId }),
          queueCleanup: cleanup,
        },
      });

      return { kind: 'archived' as const, row, existing, cleanup };
    });

    if (outcome.kind === 'missing') {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    if (outcome.kind === 'already') {
      res.status(409).json({ error: 'Prospect déjà archivé' });
      return;
    }

    await emitEvent({
      req,
      kind: 'contact.updated',
      contactIds: [id],
      summary: `Archivé — « ${outcome.existing.businessName} »`,
      payload: { archived: true, queueCleanup: outcome.cleanup },
    });
    res.json({ success: true, archived: outcome.row, queueCleanup: outcome.cleanup });
  } catch (error) {
    console.error('Archive contact error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Désarchive un prospect — UNIQUEMENT s'il est encore un prospect à part entière.
 *
 * Un contact fusionné (`merged_into`) est un doublon : le rendre visible
 * ressusciterait la fiche que la déduplication a écartée. Un contact anonymisé
 * (`anonymized_at`) a subi un effacement RGPD irréversible : le désarchiver
 * réafficherait une fiche vidée de ses coordonnées comme si elle était encore
 * exploitable. Les deux cas répondent 409 avec un code stable ; la restauration
 * ne doit jamais défaire une fusion ni un effacement.
 *
 * Désarchiver un contact déjà actif est un no-op idempotent (200, aucune
 * écriture, aucun audit) : l'appelant n'a pas à connaître l'état d'archive.
 */
router.post('/:id/restore', authMiddleware, requireRole('admin'), async (_req: AuthRequest, res: Response) => {
  try {
    const id = Number(_req.params.id);
    const existing = (await db.select().from(contacts).where(eq(contacts.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    if (existing.mergedInto !== null && existing.mergedInto !== undefined) {
      res.status(409).json({
        error: 'Ce prospect a été fusionné dans un autre : il ne peut pas être restauré. Restaurez le prospect survivant si nécessaire.',
        code: 'contact_merged',
      });
      return;
    }
    if (existing.anonymizedAt !== null && existing.anonymizedAt !== undefined) {
      res.status(409).json({
        error: 'Ce prospect a été anonymisé (effacement RGPD) : sa restauration est impossible.',
        code: 'contact_anonymized',
      });
      return;
    }
    if (!existing.archivedAt) {
      // Idempotent : rien à restaurer, rien à écrire, aucun événement.
      res.json({ success: true });
      return;
    }
    await db.update(contacts)
      .set({ archivedAt: null, archivedBy: null, updatedAt: new Date() })
      .where(eq(contacts.id, id));
    await audit({
      entity: 'contact',
      entityId: id,
      action: 'restore',
      actorUserId: _req.user!.userId,
      before: contactAuditSnapshot(existing),
      after: contactAuditSnapshot({ ...existing, archivedAt: null, archivedBy: null }),
    });
    await emitEvent({
      req: _req,
      kind: 'contact.updated',
      contactIds: [id],
      summary: `Restauré — « ${existing.businessName} »`,
      payload: { archived: false },
    });
    res.json({ success: true });
  } catch (error) {
    console.error('Restore contact error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
