import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  calls,
  campaigns,
  candidateTests,
  contactAssignments,
  contactCooldowns,
  contacts,
  queueClaims,
  queueItems,
  users,
  type CandidateTest,
} from '../db/schema.js';
import { createCampaign, enqueueContacts, skipQueueItemInTx } from './queue.js';
import { acquireContactAggregateLocksInTx } from './aggregateLock.js';

/**
 * TESTS CANDIDATS — SERVICE (V2.3, D16/D17).
 *
 * Un test est un lot de prospects réels, réservé à un candidat, sans durée
 * fixe. L'admin décide manuellement. Le refus ne détruit RIEN : le compte est
 * désactivé, les appels/notes/deals restent, les non-travaillés retournent au
 * pool et les travaillés passent en cooldown.
 */

export class CandidateTestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CandidateTestError';
    this.status = status;
    this.code = code;
  }
}

export const CANDIDATE_TEST_STATUSES = ['active', 'accepted', 'rejected'] as const;
export type CandidateTestStatus = (typeof CANDIDATE_TEST_STATUSES)[number];
export const CANDIDATE_TEST_DECISIONS = ['accepted', 'rejected'] as const;
export type CandidateTestDecision = (typeof CANDIDATE_TEST_DECISIONS)[number];

/** 100 prospects par défaut ; borne haute alignée sur l'enqueue existant. */
export const DEFAULT_CANDIDATE_PROSPECTS = 100;
export const MAX_CANDIDATE_PROSPECTS = 5_000;

export interface CandidateTestView {
  id: number;
  candidateUserId: number;
  candidateName: string;
  candidateEmail: string;
  candidateDisabledAt: string | null;
  campaignId: number;
  campaignName: string;
  campaignStatus: string;
  status: CandidateTestStatus;
  targetProspects: number;
  prospectsTotal: number;
  worked: number;
  remaining: number;
  cooldownActive: number;
  createdAt: string;
  createdBy: number | null;
  createdByName: string | null;
  decidedAt: string | null;
  decidedBy: number | null;
  decidedByName: string | null;
  decisionNote: string | null;
}

interface RawCandidateTestView {
  id: number;
  candidateUserId: number;
  candidateName: string;
  candidateEmail: string;
  candidateDisabledAt: string | Date | null;
  campaignId: number;
  campaignName: string;
  campaignStatus: string;
  status: string;
  targetProspects: number;
  prospectsTotal: number;
  worked: number;
  cooldownActive: number;
  createdAt: string | Date;
  createdBy: number | null;
  createdByName: string | null;
  decidedAt: string | Date | null;
  decidedBy: number | null;
  decidedByName: string | null;
  decisionNote: string | null;
}

function iso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function executeRows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  const result = (await db.execute(query)) as unknown as { rows?: T[] };
  return result?.rows ?? [];
}

function toView(row: RawCandidateTestView): CandidateTestView {
  const prospectsTotal = Number(row.prospectsTotal ?? 0);
  const worked = Number(row.worked ?? 0);
  return {
    id: Number(row.id),
    candidateUserId: Number(row.candidateUserId),
    candidateName: row.candidateName,
    candidateEmail: row.candidateEmail,
    candidateDisabledAt: iso(row.candidateDisabledAt),
    campaignId: Number(row.campaignId),
    campaignName: row.campaignName,
    campaignStatus: row.campaignStatus,
    status: row.status as CandidateTestStatus,
    targetProspects: Number(row.targetProspects ?? DEFAULT_CANDIDATE_PROSPECTS),
    prospectsTotal,
    worked,
    remaining: Math.max(0, prospectsTotal - worked),
    cooldownActive: Number(row.cooldownActive ?? 0),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    createdBy: row.createdBy ?? null,
    createdByName: row.createdByName ?? null,
    decidedAt: iso(row.decidedAt),
    decidedBy: row.decidedBy ?? null,
    decidedByName: row.decidedByName ?? null,
    decisionNote: row.decisionNote ?? null,
  };
}

const VIEW_SELECT = sql`
  SELECT
    ct.id,
    ct.candidate_user_id AS "candidateUserId",
    u.name AS "candidateName",
    u.email AS "candidateEmail",
    u.disabled_at AS "candidateDisabledAt",
    ct.campaign_id AS "campaignId",
    cp.name AS "campaignName",
    cp.status AS "campaignStatus",
    ct.status,
    ct.target_prospects AS "targetProspects",
    (SELECT COUNT(*)::int FROM queue_items qi WHERE qi.campaign_id = ct.campaign_id) AS "prospectsTotal",
    (
      SELECT COUNT(DISTINCT qi.contact_id)::int
        FROM queue_items qi
        JOIN calls cl ON cl.contact_id = qi.contact_id
                      AND cl.user_id = ct.candidate_user_id
                      AND cl.date >= ct.created_at
       WHERE qi.campaign_id = ct.campaign_id
    ) AS "worked",
    (
      SELECT COUNT(*)::int
        FROM contact_cooldowns cc
       WHERE cc.candidate_test_id = ct.id AND cc.released_at IS NULL
    ) AS "cooldownActive",
    ct.created_at AS "createdAt",
    ct.created_by AS "createdBy",
    creator.name AS "createdByName",
    ct.decided_at AS "decidedAt",
    ct.decided_by AS "decidedBy",
    decider.name AS "decidedByName",
    ct.decision_note AS "decisionNote"
  FROM candidate_tests ct
  JOIN users u ON u.id = ct.candidate_user_id
  JOIN campaigns cp ON cp.id = ct.campaign_id
  LEFT JOIN users creator ON creator.id = ct.created_by
  LEFT JOIN users decider ON decider.id = ct.decided_by
`;

export async function listCandidateTests(): Promise<CandidateTestView[]> {
  const rows = await executeRows<RawCandidateTestView>(sql`
    ${VIEW_SELECT}
    ORDER BY
      CASE ct.status WHEN 'active' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END,
      ct.created_at DESC,
      ct.id DESC
  `);
  return rows.map(toView);
}

export async function getCandidateTestView(id: number): Promise<CandidateTestView | null> {
  const rows = await executeRows<RawCandidateTestView>(sql`
    ${VIEW_SELECT}
    WHERE ct.id = ${id}
    LIMIT 1
  `);
  return rows[0] ? toView(rows[0]) : null;
}

async function loadCandidate(candidateUserId: number): Promise<typeof users.$inferSelect> {
  const [candidate] = await db.select().from(users).where(eq(users.id, candidateUserId)).limit(1);
  if (!candidate) {
    throw new CandidateTestError(404, 'candidate_not_found', 'Candidat introuvable');
  }
  if (!['agent', 'demarcheur'].includes(candidate.role)) {
    throw new CandidateTestError(400, 'candidate_not_agent', 'Le test candidat est réservé à un compte agent');
  }
  if (candidate.disabledAt) {
    throw new CandidateTestError(409, 'candidate_disabled', 'Ce compte est désactivé');
  }
  return candidate;
}

export interface CreateCandidateTestInput {
  candidateUserId: number;
  targetProspects?: number;
  createdBy: number;
}

export interface CreateCandidateTestResult {
  test: CandidateTestView;
  requested: number;
}

/**
 * Sélectionne les prospects du test.
 *
 * Règles déterministes, sans filtre arbitraire :
 *   - actifs, non archivés, non fusionnés, non DNC ;
 *   - libres (`assigned_to IS NULL`) et hors cooldown actif ;
 *   - absents de toute campagne ACTIVE (sinon un autre agent pourrait les
 *     réclamer pendant le test) ;
 *   - ordre `id` croissant, plafonné à la cible.
 */
async function selectCandidateProspects(limit: number): Promise<number[]> {
  const rows = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        isNull(contacts.assignedTo),
        isNull(contacts.archivedAt),
        isNull(contacts.mergedInto),
        sql`COALESCE(${contacts.dnc}, 0) = 0`,
        sql`NOT EXISTS (
          SELECT 1 FROM contact_cooldowns cc
           WHERE cc.contact_id = ${contacts.id}
             AND cc.released_at IS NULL
        )`,
        sql`NOT EXISTS (
          SELECT 1
            FROM queue_items qi
            JOIN campaigns cp ON cp.id = qi.campaign_id
           WHERE qi.contact_id = ${contacts.id}
             AND cp.status = 'active'
        )`,
      ),
    )
    .orderBy(asc(contacts.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

export async function createCandidateTest(input: CreateCandidateTestInput): Promise<CreateCandidateTestResult> {
  const requested = Math.min(
    Math.max(Number(input.targetProspects ?? DEFAULT_CANDIDATE_PROSPECTS) || DEFAULT_CANDIDATE_PROSPECTS, 1),
    MAX_CANDIDATE_PROSPECTS,
  );
  const candidate = await loadCandidate(input.candidateUserId);

  const [active] = await db
    .select({ id: candidateTests.id })
    .from(candidateTests)
    .where(and(eq(candidateTests.candidateUserId, candidate.id), eq(candidateTests.status, 'active')))
    .limit(1);
  if (active) {
    throw new CandidateTestError(409, 'candidate_test_exists', 'Un test est déjà actif pour ce candidat');
  }

  const contactIds = await selectCandidateProspects(requested);
  if (contactIds.length === 0) {
    throw new CandidateTestError(
      409,
      'no_prospects',
      'Aucun prospect éligible dans la file partagée pour démarrer un test',
    );
  }

  let campaignId: number | null = null;
  let testId: number | null = null;
  try {
    const { campaign } = await createCampaign({
      name: `Test candidat — ${candidate.name}`,
      description: `Lot de test de ${candidate.name}. Décision manuelle de l'admin, sans durée fixe.`,
      status: 'active',
      startAt: new Date(),
      // Aucune date de fin : c'est exactement la règle « aucune durée fixe ».
      endAt: null,
      priority: 0,
      teamId: null,
      createdBy: input.createdBy,
      strategy: 'manual',
    });
    campaignId = campaign.id;

    const enqueued = await enqueueContacts(campaign.id, {
      contactIds,
      limit: contactIds.length,
    });
    if (enqueued.added === 0) {
      throw new CandidateTestError(409, 'no_prospects', 'Aucun prospect éligible n’a pu être ajouté au test');
    }

    // Toute la campagne est réservée au candidat. La stratégie `manual`
    // interdit à un autre agent de réclamer ces fiches.
    const now = new Date();
    await db
      .update(queueItems)
      .set({ assignedTo: candidate.id, updatedAt: now })
      .where(and(eq(queueItems.campaignId, campaign.id), eq(queueItems.status, 'pending')));

    const [created] = await db
      .insert(candidateTests)
      .values({
        candidateUserId: candidate.id,
        campaignId: campaign.id,
        status: 'active',
        targetProspects: requested,
        prospectsTotal: enqueued.added,
        createdBy: input.createdBy,
      })
      .returning();
    testId = created.id;

    const view = await getCandidateTestView(created.id);
    if (!view) throw new Error('candidate test view missing');
    return { test: view, requested };
  } catch (error) {
    // Nettoyage d'un démarrage partiel. Les contacts ne sont pas modifiés :
    // seuls la campagne, ses items et le test éventuel sont retirés.
    if (testId !== null) {
      await db.delete(candidateTests).where(eq(candidateTests.id, testId)).catch(() => {});
    }
    if (campaignId !== null) {
      await db.delete(campaigns).where(eq(campaigns.id, campaignId)).catch(() => {});
    }
    throw error;
  }
}

export interface CandidateTestDecisionResult {
  test: CandidateTestView;
  candidateDisabled: boolean;
  unworkedReturned: number;
  workedCooled: number;
}

async function decideAccepted(
  test: CandidateTest,
  actorId: number,
  note: string | null,
): Promise<CandidateTestDecisionResult> {
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(candidateTests)
      .where(eq(candidateTests.id, test.id))
      .for('update');
    if (!locked) {
      throw new CandidateTestError(404, 'candidate_test_not_found', 'Test candidat introuvable');
    }
    if (locked.status !== 'active') {
      throw new CandidateTestError(409, 'candidate_test_already_decided', 'Ce test a déjà été décidé');
    }

    const [candidate] = await tx
      .select()
      .from(users)
      .where(eq(users.id, locked.candidateUserId))
      .for('update');
    if (!candidate) {
      throw new CandidateTestError(404, 'candidate_not_found', 'Candidat introuvable');
    }
    if (candidate.disabledAt) {
      throw new CandidateTestError(
        409,
        'candidate_disabled',
        'Le candidat est désactivé : réactivez son compte avant de l’accepter',
      );
    }

    await tx
      .update(candidateTests)
      .set({ status: 'accepted', decidedAt: new Date(), decidedBy: actorId, decisionNote: note })
      .where(eq(candidateTests.id, locked.id));
  });

  const view = await getCandidateTestView(test.id);
  if (!view) throw new CandidateTestError(404, 'candidate_test_not_found', 'Test introuvable');
  return {
    test: view,
    candidateDisabled: false,
    unworkedReturned: 0,
    workedCooled: 0,
  };
}

/**
 * Refus : transaction unique.
 *
 * L'ordre importe : libérer les claims AVANT de marquer les items, puis
 * désactiver le candidat, puis fermer la campagne. Un contact travaillé est
 * celui qui porte au moins un appel DU CANDIDAT et qui appartient au lot.
 */
async function decideRejected(
  test: CandidateTest,
  actorId: number,
  note: string | null,
): Promise<CandidateTestDecisionResult> {
  return db.transaction(async (tx) => {
    // VERROU D'AGRÉGAT EN PREMIER : le refus touche potentiellement tous les
    // prospects du lot (contacts, claims, items, sessions). On lit leurs ids
    // SANS verrou puis on prend `pg_advisory_xact_lock(42, contact_id)` dans
    // l'ordre croissant, AVANT de verrouiller le test ou le candidat.
    const campaignContacts = await tx
      .selectDistinct({ contactId: queueItems.contactId })
      .from(queueItems)
      .where(eq(queueItems.campaignId, test.campaignId));
    await acquireContactAggregateLocksInTx(
      tx,
      campaignContacts.map((row) => row.contactId),
    );

    const [locked] = await tx
      .select()
      .from(candidateTests)
      .where(eq(candidateTests.id, test.id))
      .for('update');
    if (!locked) {
      throw new CandidateTestError(404, 'candidate_test_not_found', 'Test candidat introuvable');
    }
    if (locked.status !== 'active') {
      throw new CandidateTestError(409, 'candidate_test_already_decided', 'Ce test a déjà été décidé');
    }
    // Toutes les écritures qui suivent portent sur l'état verrouillé.
    test = locked;

    const [candidate] = await tx
      .select()
      .from(users)
      .where(eq(users.id, test.candidateUserId))
      .for('update');
    if (!candidate) {
      throw new CandidateTestError(404, 'candidate_not_found', 'Candidat introuvable');
    }

    const items = await tx
      .select({ id: queueItems.id, contactId: queueItems.contactId, status: queueItems.status })
      .from(queueItems)
      .where(eq(queueItems.campaignId, test.campaignId));
    const itemIds = items.map((item) => item.id);
    const contactIds = [...new Set(items.map((item) => item.contactId))];

    // 1. Libérer tous les claims actifs du lot (le candidat peut être en train
    //    d'appeler au moment de la décision).
    if (itemIds.length > 0) {
      await tx
        .update(queueClaims)
        // `released` est le vocabulaire autorisé par la contrainte historique ;
        // le motif métier précis reste porté par `queue_items.last_outcome`.
        .set({ releasedAt: new Date(), releaseReason: 'released' })
        .where(and(inArray(queueClaims.queueItemId, itemIds), isNull(queueClaims.releasedAt)));
    }

    // 2. Classer les contacts : travaillés = au moins un appel du candidat.
    const workedRows = contactIds.length === 0
      ? []
      : await tx
          .selectDistinct({ contactId: calls.contactId })
          .from(calls)
          .where(and(
            eq(calls.userId, candidate.id),
            inArray(calls.contactId, contactIds),
            gte(calls.date, test.createdAt),
          ));
    const worked = new Set(workedRows.map((row) => row.contactId).filter((id): id is number => id !== null));
    const workedIds = [...worked];
    const unworkedIds = contactIds.filter((id) => !worked.has(id));

    // 3. Non travaillés : ils retournent au pool partagé s'ils étaient encore
    //    attachés au candidat. On conserve la trace du mouvement.
    let unworkedReturned = 0;
    if (unworkedIds.length > 0) {
      const owned = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(inArray(contacts.id, unworkedIds), eq(contacts.assignedTo, candidate.id)));
      if (owned.length > 0) {
        const ownedIds = owned.map((row) => row.id);
        await tx
          .update(contacts)
          .set({ assignedTo: null, updatedAt: new Date() })
          .where(and(inArray(contacts.id, ownedIds), eq(contacts.assignedTo, candidate.id)));
        await tx.insert(contactAssignments).values(
          ownedIds.map((contactId) => ({
            contactId,
            fromUserId: candidate.id,
            toUserId: null,
            assignedBy: actorId,
            reason: 'candidate_rejected_unworked',
          })),
        );
      }
    }
    // Compteur affiché : tous les non-travaillés qui sont effectivement au
    // pool après l'opération. Un contact réassigné manuellement à un tiers
    // entre-temps n'est pas compté comme « rendu ».
    if (unworkedIds.length > 0) {
      const stillOwned = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(inArray(contacts.id, unworkedIds), isNotNull(contacts.assignedTo)));
      unworkedReturned = unworkedIds.length - stillOwned.length;
    }

    // 4. Travaillés : ils restent attachés au candidat (désactivé) pour être
    //    invisibles aux autres agents, et entrent en cooldown. Si un contact a
    //    été réassigné manuellement entre-temps, on ne vole pas le nouveau
    //    propriétaire : le cooldown existe quand même et bloque la file.
    let workedCooled = 0;
    if (workedIds.length > 0) {
      const unowned = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(inArray(contacts.id, workedIds), isNull(contacts.assignedTo)));
      if (unowned.length > 0) {
        const unownedIds = unowned.map((row) => row.id);
        await tx
          .update(contacts)
          .set({ assignedTo: candidate.id, updatedAt: new Date() })
          .where(and(inArray(contacts.id, unownedIds), isNull(contacts.assignedTo)));
        await tx.insert(contactAssignments).values(
          unownedIds.map((contactId) => ({
            contactId,
            fromUserId: null,
            toUserId: candidate.id,
            assignedBy: actorId,
            reason: 'candidate_rejected_cooldown',
          })),
        );
      }

      for (const contactId of workedIds) {
        const inserted = await tx.execute(sql`
          INSERT INTO contact_cooldowns (contact_id, candidate_test_id, user_id, reason, started_at, until)
          SELECT ${contactId}, ${test.id}, ${candidate.id}, 'candidate_rejected', NOW(), NOW() + INTERVAL '30 days'
           WHERE NOT EXISTS (
             SELECT 1 FROM contact_cooldowns
              WHERE contact_id = ${contactId} AND released_at IS NULL
           )
        `);
        // Une ligne insérée (ou un cooldown déjà actif) compte comme travaillé
        // protégé. On relit simplement le nombre final via la vue.
        void inserted;
      }
      workedCooled = workedIds.length;
    }

    // 5. Les items non terminés sont sortis de la file PAR L'EXÉCUTEUR DE LA
    //    MACHINE, pas par un UPDATE de statut brut : la transition réelle
    //    libère le claim actif, ferme une session éventuelle et écrit journal +
    //    audit. Les items `done` sont conservés tels quels (historique d'appel).
    const skipRemainingItems = async (contactIds: number[], outcome: string): Promise<void> => {
      if (contactIds.length === 0) return;
      const rows = await tx
        .select({ id: queueItems.id })
        .from(queueItems)
        .where(
          and(
            eq(queueItems.campaignId, test.campaignId),
            inArray(queueItems.contactId, contactIds),
            inArray(queueItems.status, ['pending', 'claimed', 'in_progress']),
          ),
        );
      for (const row of rows) {
        await skipQueueItemInTx(tx, {
          itemId: row.id,
          userId: actorId,
          system: true,
          // Décision admin explicite : un appel en cours est clos ET son
          // compte rendu factuel est écrit (jamais de rapport perdu).
          force: true,
          reason: outcome,
          outcome,
        });
      }
    };

    if (workedIds.length > 0) {
      await skipRemainingItems(workedIds, 'candidate_rejected_cooldown');
    }
    if (unworkedIds.length > 0) {
      await skipRemainingItems(unworkedIds, 'candidate_rejected_unworked');
    }

    // 6. Désactivation du compte : soft delete, jamais de DELETE. Le compteur
    //    de version invalide les sessions ouvertes.
    const candidateDisabled = !candidate.disabledAt;
    if (candidateDisabled) {
      await tx
        .update(users)
        .set({
          disabledAt: new Date(),
          disabledBy: actorId,
          tokenVersion: sql`${users.tokenVersion} + 1`,
        })
        .where(and(eq(users.id, candidate.id), isNull(users.disabledAt)));
    }

    // 7. Fermeture de la campagne. Aucune date de fin n'était fixée au test ;
    //    on en pose une uniquement au refus pour sortir le lot de la file.
    await tx
      .update(campaigns)
      .set({ status: 'closed', endAt: new Date(), updatedAt: new Date() })
      .where(eq(campaigns.id, test.campaignId));

    await tx
      .update(candidateTests)
      .set({
        status: 'rejected',
        prospectsTotal: contactIds.length,
        decidedAt: new Date(),
        decidedBy: actorId,
        decisionNote: note,
      })
      .where(and(eq(candidateTests.id, test.id), eq(candidateTests.status, 'active')));

    return { candidateDisabled, unworkedReturned, workedCooled };
  }).then(async (result) => {
    const view = await getCandidateTestView(test.id);
    if (!view) throw new CandidateTestError(404, 'candidate_test_not_found', 'Test introuvable');
    return {
      test: view,
      candidateDisabled: result.candidateDisabled,
      unworkedReturned: result.unworkedReturned,
      workedCooled: result.workedCooled,
    };
  });
}

export async function decideCandidateTest(input: {
  testId: number;
  decision: CandidateTestDecision;
  actorId: number;
  note?: string | null;
}): Promise<CandidateTestDecisionResult> {
  const [test] = await db
    .select()
    .from(candidateTests)
    .where(eq(candidateTests.id, input.testId))
    .limit(1);
  if (!test) {
    throw new CandidateTestError(404, 'candidate_test_not_found', 'Test candidat introuvable');
  }
  if (test.status !== 'active') {
    throw new CandidateTestError(409, 'candidate_test_already_decided', 'Ce test a déjà été décidé');
  }
  const note = input.note?.trim() ? input.note.trim().slice(0, 4_000) : null;
  if (input.decision === 'accepted') return decideAccepted(test, input.actorId, note);
  return decideRejected(test, input.actorId, note);
}

export interface ReleaseCooldownsResult {
  released: number;
  test: CandidateTestView;
}

/**
 * Libération MANUELLE des cooldowns d'un test refusé.
 *
 * Aucune durée n'est inventée (P12) : l'admin décide quand le prospect peut
 * revenir dans la file partagée. Les prospects déjà réassignés à un autre
 * agent ne sont pas désassignés ; seul le cooldown est levé.
 */
export async function releaseCandidateCooldowns(input: {
  testId: number;
  actorId: number;
}): Promise<ReleaseCooldownsResult> {
  let test = await db
    .select()
    .from(candidateTests)
    .where(eq(candidateTests.id, input.testId))
    .then((rows) => rows[0]);
  if (!test) {
    throw new CandidateTestError(404, 'candidate_test_not_found', 'Test candidat introuvable');
  }
  if (test.status !== 'rejected') {
    throw new CandidateTestError(409, 'no_cooldowns', 'Seul un test refusé peut avoir des cooldowns');
  }

  const released = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(candidateTests)
      .where(eq(candidateTests.id, input.testId))
      .for('update');
    if (!locked) {
      throw new CandidateTestError(404, 'candidate_test_not_found', 'Test candidat introuvable');
    }
    if (locked.status !== 'rejected') {
      throw new CandidateTestError(409, 'no_cooldowns', 'Seul un test refusé peut avoir des cooldowns');
    }
    test = locked;

    const rows = await tx
      .select({ id: contactCooldowns.id, contactId: contactCooldowns.contactId })
      .from(contactCooldowns)
      .where(
        and(
          eq(contactCooldowns.candidateTestId, test.id),
          isNull(contactCooldowns.releasedAt),
        ),
      )
      .for('update');
    if (rows.length === 0) return 0;

    const contactIds = rows.map((row) => row.contactId);
    const owned = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(inArray(contacts.id, contactIds), eq(contacts.assignedTo, test.candidateUserId)));
    if (owned.length > 0) {
      const ownedIds = owned.map((row) => row.id);
      await tx
        .update(contacts)
        .set({ assignedTo: null, updatedAt: new Date() })
        .where(and(inArray(contacts.id, ownedIds), eq(contacts.assignedTo, test.candidateUserId)));
      await tx.insert(contactAssignments).values(
        ownedIds.map((contactId) => ({
          contactId,
          fromUserId: test.candidateUserId,
          toUserId: null,
          assignedBy: input.actorId,
          reason: 'candidate_cooldown_released',
        })),
      );
    }

    await tx
      .update(contactCooldowns)
      .set({ releasedAt: new Date(), releasedBy: input.actorId })
      .where(inArray(contactCooldowns.id, rows.map((row) => row.id)));

    return rows.length;
  });

  const view = await getCandidateTestView(test.id);
  if (!view) throw new CandidateTestError(404, 'candidate_test_not_found', 'Test introuvable');
  return { released, test: view };
}


/**
 * Libération automatique des cooldowns échus (P12 : 30 jours).
 *
 * Idempotent : ne touche que `until <= NOW()` et `released_at IS NULL`. Si le
 * prospect a été réassigné entre-temps à un autre agent, on ne le retire pas à
 * ce propriétaire : on lève seulement le cooldown.
 */
export async function releaseExpiredCooldowns(now = new Date()): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: contactCooldowns.id,
        contactId: contactCooldowns.contactId,
        userId: contactCooldowns.userId,
      })
      .from(contactCooldowns)
      .where(
        and(
          isNull(contactCooldowns.releasedAt),
          isNotNull(contactCooldowns.until),
          lte(contactCooldowns.until, now),
        ),
      )
      .for('update');
    if (rows.length === 0) return 0;

    const contactIds = [...new Set(rows.map((row) => row.contactId))];
    const owned = await tx
      .select({ id: contacts.id, assignedTo: contacts.assignedTo })
      .from(contacts)
      .where(and(inArray(contacts.id, contactIds), isNotNull(contacts.assignedTo)))
      .for('update');
    const candidateByContact = new Map<number, number | null>();
    for (const row of rows) candidateByContact.set(row.contactId, row.userId);

    const toUnassign = owned.filter(
      (contact) => contact.assignedTo !== null && contact.assignedTo === candidateByContact.get(contact.id),
    );
    if (toUnassign.length > 0) {
      const ids = toUnassign.map((contact) => contact.id);
      await tx
        .update(contacts)
        .set({ assignedTo: null, updatedAt: now })
        .where(inArray(contacts.id, ids));
      await tx.insert(contactAssignments).values(
        toUnassign.map((contact) => ({
          contactId: contact.id,
          fromUserId: contact.assignedTo,
          toUserId: null,
          assignedBy: null,
          reason: 'candidate_cooldown_expired',
        })),
      );
    }

    await tx
      .update(contactCooldowns)
      .set({ releasedAt: now, releasedBy: null })
      .where(inArray(contactCooldowns.id, rows.map((row) => row.id)));

    return rows.length;
  });
}
