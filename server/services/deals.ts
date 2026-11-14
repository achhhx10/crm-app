import { and, eq, ne } from 'drizzle-orm';
import { integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { db } from '../db/index.js';
import { auditLog, contacts, deals, users } from '../db/schema.js';
import { evaluateCloseDeal } from './training.js';
import { emitEvent } from '../utils/events.js';
import { applyContactTransition, ContactTransitionError } from './contacts.js';
import {
  allowedDealEvents,
  findDealTransition,
  isDealState,
  type DealEvent,
  type DealState,
  type DealTransitionDefinition,
} from '../domain/deal.machine.js';

/**
 * EXÉCUTEUR DES TRANSITIONS DE VENTE.
 *
 * `server/domain/deal.machine.ts` dit CE QUI est permis ; ce service est le
 * seul endroit qui l'ÉCRIT. La décision et l'écriture sont volontairement
 * séparées : l'UI peut lire le manifeste, mais ne peut jamais changer
 * `deals.status` autrement que par une transition autorisée.
 *
 * GARANTIES
 *   1. TRANSACTION + VERROU. `SELECT … FOR UPDATE` sérialise deux clics
 *      concurrents sur la même affaire. Le second relit l'état APRÈS le
 *      premier et échoue en 409 (`stale_state`) au lieu de produire une
 *      seconde signature.
 *   2. IDEMPOTENCE. Une même `idempotencyKey` renvoie la transition déjà
 *      écrite, sans nouvelle mise à jour, sans second événement SSE. L'index
 *      unique partiel de `deal_transitions` est le filet de sécurité.
 *   3. EFFETS ATOMIQUES. `deals.status`/`signed_at`, l'étape du prospect et
 *      son historique, `deal_transitions` et `audit_log` sont écrits dans la
 *      MÊME transaction.
 *   4. TERMINALITÉ. `signe` et `perdu` n'ont aucune transition sortante :
 *      aucun « reopen » n'est possible, même via un PUT direct.
 *
 * Le service ne connaît pas Express. La route traduit `DealTransitionError`
 * en réponse HTTP `{ code, current, allowedEvents }`.
 */

/* ------------------------------------------------------------------------- *
 * TABLE (déclarée ici pour rester dans le périmètre du service)
 *
 * Elle n'est pas exportée par `server/db/schema/index.ts` : la migration 0052
 * est la source du DDL, et la table est privée à l'exécuteur.
 * ------------------------------------------------------------------------- */

const dealTransitions = pgTable('deal_transitions', {
  id: serial('id').primaryKey(),
  dealId: integer('deal_id').notNull(),
  fromStatus: text('from_status').notNull(),
  toStatus: text('to_status').notNull(),
  event: text('event').notNull(),
  actorId: integer('actor_id'),
  reason: text('reason'),
  idempotencyKey: text('idempotency_key'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

type DealTransitionRow = typeof dealTransitions.$inferSelect;
type DealRow = typeof deals.$inferSelect;

export type DealTransitionErrorCode =
  | 'not_found'
  | 'stale_state'
  | 'invalid_transition'
  | 'close_deal_required'
  | 'idempotency_conflict';

/**
 * Refus métier d'une transition. `status` est le code HTTP attendu par la
 * route et `current`/`allowedEvents` alimentent l'UI pour qu'elle n'ait pas à
 * deviner l'état réel après un conflit.
 */
export class DealTransitionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: DealTransitionErrorCode,
    message: string,
    public readonly current: DealState | null = null,
    public readonly allowedEvents: DealEvent[] = [],
  ) {
    super(message);
    this.name = 'DealTransitionError';
  }

  toJSON(): {
    code: DealTransitionErrorCode;
    current: DealState | null;
    allowedEvents: DealEvent[];
  } {
    return { code: this.code, current: this.current, allowedEvents: this.allowedEvents };
  }
}

export interface ApplyDealTransitionInput {
  dealId: number;
  event: DealEvent;
  actorId: number;
  /**
   * État attendu par le client. Fourni par l'API de transition : c'est le
   * contrôle de concurrence optimiste. Absent pour un appel interne qui vient
   * de relire l'état dans la même transaction.
   */
  expectedFrom?: DealState;
  reason?: string | null;
  idempotencyKey?: string | null;
}

export interface DealTransitionResult {
  deal: DealRow;
  transition: DealTransitionRow;
  /** `true` = clé d'idempotence déjà consommée : rien n'a été réécrit. */
  replayed: boolean;
  /** État du prospect après l'opération (null si l'affaire n'a pas de fiche). */
  contactStage: string | null;
  /** Nom commercial du prospect, pour un résumé lisible côté SSE. */
  contactName: string | null;
  /** État de la vente AVANT l'opération. */
  previousStatus: DealState;
}

function refusal(
  status: number,
  code: DealTransitionErrorCode,
  message: string,
  current: DealState | null,
): DealTransitionError {
  return new DealTransitionError(
    status,
    code,
    message,
    current,
    current === null ? [] : allowedDealEvents(current),
  );
}

function normalizeReason(reason: string | null | undefined): string | null {
  if (reason === undefined || reason === null) return null;
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeIdempotencyKey(key: string | null | undefined): string | null {
  if (key === undefined || key === null) return null;
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Effet « étape du prospect » porté par la transition, ou `null`. */
function contactStageFor(transition: DealTransitionDefinition): 'signe' | 'perdu' | null {
  if (transition.effects.includes('contact_stage_signed')) return 'signe';
  if (transition.effects.includes('contact_stage_lost')) return 'perdu';
  return null;
}

/**
 * Une perte ne doit pas effacer une signature DÉJÀ acquise sur la même fiche.
 *
 * C (invariant commercial) : un prospect peut porter plusieurs affaires. S'il
 * en a une signée et qu'une autre est perdue, la fiche reste « signe » — sinon
 * la perte d'un devis secondaire réécrit l'historique du contrat gagné :
 * `contacts.stage` retombe en `perdu`, le prévisionnel et la fiche mentent, et
 * l'étape finale d'origine ne peut plus être distinguée.
 *
 * Le verrou sur la fiche (`FOR UPDATE`) sérialise ce contrôle avec une
 * signature concurrente de la même fiche : `applyContactTransition` pose le
 * même verrou, donc une signature déjà commitée est TOUJOURS visible ici (READ
 * COMMITTED réévalue après l'attente). Le verrou est conservé par la
 * transaction appelante, pas relâché à la fin de ce SELECT.
 */
async function contactHasOtherSignedDeal(
  tx: any,
  contactId: number,
  dealId: number,
): Promise<boolean> {
  await tx
    .select({ id: contacts.id })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .for('update');

  const [row] = await tx
    .select({ id: deals.id })
    .from(deals)
    .where(
      and(
        eq(deals.contactId, contactId),
        eq(deals.status, 'signe'),
        ne(deals.id, dealId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function loadDeal(dealId: number): Promise<DealRow> {
  const [deal] = await db.select().from(deals).where(eq(deals.id, dealId)).limit(1);
  if (!deal) {
    throw refusal(404, 'not_found', 'Deal non trouvé', null);
  }
  return deal;
}

async function findTransitionByKey(idempotencyKey: string): Promise<DealTransitionRow | null> {
  const [row] = await db
    .select()
    .from(dealTransitions)
    .where(eq(dealTransitions.idempotencyKey, idempotencyKey))
    .limit(1);
  return row ?? null;
}

/**
 * Vérifie qu'une clé d'idempotence déjà consommée désigne bien la MÊME
 * transition. Réutiliser une clé pour une autre affaire/événement est une
 * erreur client, pas un rejeu.
 */
function assertSameIdempotentIntent(
  row: DealTransitionRow,
  input: ApplyDealTransitionInput,
  current: DealState,
): void {
  if (row.dealId !== input.dealId || row.event !== input.event) {
    throw refusal(
      409,
      'idempotency_conflict',
      'Clé d’idempotence déjà utilisée pour une autre transition',
      current,
    );
  }
}

/**
 * Guard de signature : admin = superutilisateur (même règle que
 * `allowDealClose`), agent = `can_close` + capacité `close_deal` (+ examens
 * finaux V2 le cas échéant). `lose` n'exige pas ce droit.
 */
async function assertActorCanApply(
  input: ApplyDealTransitionInput,
  transition: DealTransitionDefinition,
): Promise<{ role: string | null; name: string | null }> {
  const [actor] = await db
    .select({ role: users.role, name: users.name })
    .from(users)
    .where(eq(users.id, input.actorId))
    .limit(1);
  if (!actor) {
    throw refusal(403, 'close_deal_required', 'Utilisateur inconnu', null);
  }
  if (transition.guard === 'can_close' && actor.role !== 'admin') {
    const decision = await evaluateCloseDeal(input.actorId);
    if (!decision.allowed) {
      throw refusal(
        403,
        'close_deal_required',
        'Droit de conclure non accordé : certification « close_deal » et flag can_close requis.',
        transition.from,
      );
    }
  }
  return actor;
}

/**
 * Applique une transition et renvoie l'état résultant.
 *
 * Les refus sont des `DealTransitionError` :
 *   - 404 `not_found`            : affaire inexistante ;
 *   - 409 `stale_state`          : `expectedFrom` ne correspond plus ;
 *   - 409 `invalid_transition`   : événement interdit depuis l'état courant ;
 *   - 409 `idempotency_conflict` : clé déjà liée à une autre transition ;
 *   - 403 `close_deal_required`  : signature sans droit de conclure.
 */
export async function applyDealTransition(
  input: ApplyDealTransitionInput,
): Promise<DealTransitionResult> {
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const reason = normalizeReason(input.reason);

  // 1) Lecture optimiste : permet de répondre proprement aux conflits les plus
  //    fréquents avant d'ouvrir une transaction. Le verdict est REJOUÉ sous
  //    verrou — cette lecture ne remplace jamais le contrôle transactionnel.
  const observed = await loadDeal(input.dealId);
  const observedStatus = observed.status as DealState;

  if (idempotencyKey) {
    const replay = await findTransitionByKey(idempotencyKey);
    if (replay) {
      assertSameIdempotentIntent(replay, input, observedStatus);
      return {
        deal: observed,
        transition: replay,
        replayed: true,
        contactStage: await readContactStage(observed.contactId),
        contactName: await readContactName(observed.contactId),
        previousStatus: replay.fromStatus as DealState,
      };
    }
  }

  if (input.expectedFrom !== undefined && observedStatus !== input.expectedFrom) {
    throw refusal(
      409,
      'stale_state',
      `L’affaire a changé d’état (attendu : ${input.expectedFrom}, actuel : ${observedStatus}).`,
      observedStatus,
    );
  }

  const observedTransition = findDealTransition(observedStatus, input.event);
  if (!observedTransition) {
    throw refusal(
      409,
      'invalid_transition',
      `Transition « ${input.event} » impossible depuis « ${observedStatus} ».`,
      observedStatus,
    );
  }

  const actor = await assertActorCanApply(input, observedTransition);

  // 2) Transaction sérialisée par le verrou de ligne.
  let result: DealTransitionResult;
  try {
    result = await db.transaction(async (tx) => {
      const [deal] = await tx
        .select()
        .from(deals)
        .where(eq(deals.id, input.dealId))
        .for('update');
      if (!deal) {
        throw refusal(404, 'not_found', 'Deal non trouvé', null);
      }

      const current = deal.status as DealState;

      // Rejeu détecté pendant l'attente du verrou (deux appels même clé).
      if (idempotencyKey) {
        const [replay] = await tx
          .select()
          .from(dealTransitions)
          .where(eq(dealTransitions.idempotencyKey, idempotencyKey))
          .limit(1);
        if (replay) {
          assertSameIdempotentIntent(replay, input, current);
          const contactStage = await readContactStageWith(tx, deal.contactId);
          const contactName = await readContactNameWith(tx, deal.contactId);
          return {
            deal,
            transition: replay,
            replayed: true,
            contactStage,
            contactName,
            previousStatus: replay.fromStatus as DealState,
          };
        }
      }

      if (input.expectedFrom !== undefined && current !== input.expectedFrom) {
        throw refusal(
          409,
          'stale_state',
          `L’affaire a changé d’état (attendu : ${input.expectedFrom}, actuel : ${current}).`,
          current,
        );
      }

      const transition = findDealTransition(current, input.event);
      if (!transition) {
        throw refusal(
          409,
          'invalid_transition',
          `Transition « ${input.event} » impossible depuis « ${current} ».`,
          current,
        );
      }

      const now = new Date();
      const signedAt = transition.effects.includes('set_signed_at') ? now : deal.signedAt;

      const [updated] = await tx
        .update(deals)
        .set({
          status: transition.to,
          // `signed_at` est posé à la signature et n'est JAMAIS effacé.
          ...(transition.effects.includes('set_signed_at') ? { signedAt } : {}),
        })
        .where(eq(deals.id, input.dealId))
        .returning();

      // Effet prospect : étape synchronisée + historique append-only.
      // On passe par l'EXÉCUTEUR UNIQUE de `contacts.stage` (SM2), avec
      // `system: true` : la machine contact autorise cette transition terminale
      // et écrit étape + historique + audit dans la MÊME transaction.
      const targetContactStage = contactStageFor(transition);
      let contactStage = await readContactStageWith(tx, deal.contactId);
      let previousContactStage: string | null = contactStage;
      let contactName: string | null = await readContactNameWith(tx, deal.contactId);
      // C — Une perte ne réécrit pas une signature acquise sur la même fiche.
      // Le motif est tracé dans l'audit de la transition, et AUCUNE transition
      // d'étape « contact perdu » n'est écrite : le prospect reste « signe ».
      let contactStageSkipReason: string | null = null;
      if (deal.contactId && targetContactStage) {
        const wouldEraseSignature =
          targetContactStage === 'perdu' &&
          (await contactHasOtherSignedDeal(tx, deal.contactId, input.dealId));
        if (wouldEraseSignature) {
          contactStageSkipReason = 'other_signed_deal';
        } else {
          try {
            const contactTransition = await applyContactTransition({
              contactId: deal.contactId,
              to: targetContactStage,
              actorId: input.actorId,
              reason,
              system: true,
              tx,
              emitEvent: false,
            });
            previousContactStage = contactTransition.previousStage;
            contactStage = contactTransition.currentStage;
            contactName = contactTransition.businessName;
          } catch (error) {
            if (error instanceof ContactTransitionError) {
              throw refusal(409, 'invalid_transition', error.message, current);
            }
            throw error;
          }
        }
      }

      const [row] = await tx
        .insert(dealTransitions)
        .values({
          dealId: input.dealId,
          fromStatus: current,
          toStatus: transition.to,
          event: input.event,
          actorId: input.actorId,
          reason,
          idempotencyKey,
        })
        .returning();

      await tx.insert(auditLog).values({
        entity: transition.audit.entity,
        entityId: input.dealId,
        action: transition.audit.action,
        actorUserId: input.actorId,
        actorName: actor.name,
        before: {
          status: current,
          signedAt: deal.signedAt ?? null,
          contactStage: previousContactStage,
        },
        after: {
          status: transition.to,
          signedAt: signedAt ?? null,
          contactStage,
          event: input.event,
          reason,
          // C — null quand l'étape a réellement été appliquée ; sinon le motif
          // pour lequel la fiche a été préservée (signature d'une autre affaire).
          contactStageSkipReason,
        },
      });

      return {
        deal: updated,
        transition: row,
        replayed: false,
        contactStage,
        contactName,
        previousStatus: current,
      };
    });
  } catch (error: any) {
    // Course d'idempotence : deux appels avec la MÊME clé ont passé la
    // vérification avant le verrou. Le perdant heurte l'index unique ; il
    // relit alors la transition gagnante au lieu d'échouer.
    if (idempotencyKey && (error?.code === '23505' || error?.cause?.code === '23505')) {
      const replay = await findTransitionByKey(idempotencyKey);
      if (replay) {
        assertSameIdempotentIntent(replay, input, observedStatus);
        const current = await loadDeal(input.dealId);
        return {
          deal: current,
          transition: replay,
          replayed: true,
          contactStage: await readContactStage(current.contactId),
          contactName: await readContactName(current.contactId),
          previousStatus: replay.fromStatus as DealState,
        };
      }
    }
    throw error;
  }

  if (!result.replayed) {
    await emitDealTransitionEvent(result, input, actor.role);
  }
  return result;
}

/** Lecture simple de l'étape d'un prospect, hors transaction. */
async function readContactStage(contactId: number | null): Promise<string | null> {
  if (!contactId) return null;
  const [row] = await db
    .select({ stage: contacts.stage })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  return (row?.stage ?? null) as string | null;
}

/** Lecture simple du nom commercial, hors transaction. */
async function readContactName(contactId: number | null): Promise<string | null> {
  if (!contactId) return null;
  const [row] = await db
    .select({ businessName: contacts.businessName })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  return row?.businessName ?? null;
}

/** Variante transactionnelle : lit l'étape dans la même transaction. */
async function readContactStageWith(tx: any, contactId: number | null): Promise<string | null> {
  if (!contactId) return null;
  const [row] = await tx
    .select({ stage: contacts.stage })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  return (row?.stage ?? null) as string | null;
}

/** Variante transactionnelle : lit le nom commercial dans la même transaction. */
async function readContactNameWith(tx: any, contactId: number | null): Promise<string | null> {
  if (!contactId) return null;
  const [row] = await tx
    .select({ businessName: contacts.businessName })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  return row?.businessName ?? null;
}

/**
 * Événement SSE/activité. Émis APRÈS le commit : un abonné ne doit jamais
 * recevoir une transition qui pourrait encore être annulée par un rollback.
 */
async function emitDealTransitionEvent(
  result: DealTransitionResult,
  input: ApplyDealTransitionInput,
  actorRole: string | null,
): Promise<void> {
  const signed = result.transition.toStatus === 'signe';
  const money = result.deal.amount != null ? ` · ${result.deal.amount} EUR` : '';
  const label = result.contactName ?? `Affaire #${result.deal.id}`;
  await emitEvent({
    kind: signed ? 'deal.signed' : 'deal.updated',
    actor: { userId: input.actorId, role: actorRole },
    contactIds: [result.deal.contactId],
    dealId: result.deal.id,
    summary: signed
      ? `Vente signée — « ${label} »${money}`
      : `Vente perdue — « ${label} »${money}`,
    payload: {
      event: result.transition.event,
      status: result.transition.toStatus,
      previousStatus: result.transition.fromStatus,
      reason: result.transition.reason,
    },
  });
}

/**
 * Transition demandée par un `PUT /api/deals/:id` qui tente de changer le
 * statut. Traduit le statut cible en événement de la machine et refuse
 * explicitement un « reopen » depuis un état terminal.
 */
export async function applyDealStatusChange(input: {
  dealId: number;
  status: string;
  actorId: number;
  expectedFrom: string;
}): Promise<DealTransitionResult> {
  if (!isDealState(input.expectedFrom)) {
    throw refusal(409, 'invalid_transition', 'État actuel de la vente inconnu', null);
  }
  const event: DealEvent | null =
    input.status === 'signe' ? 'sign' : input.status === 'perdu' ? 'lose' : null;
  if (!event) {
    throw refusal(
      409,
      'invalid_transition',
      'Le statut cible n’est pas atteignable par une transition',
      input.expectedFrom,
    );
  }
  return applyDealTransition({
    dealId: input.dealId,
    event,
    actorId: input.actorId,
    expectedFrom: input.expectedFrom,
  });
}
