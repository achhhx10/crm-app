import { and, eq, sql } from 'drizzle-orm';
import {
  auditLog,
  callSessionTransitions,
  queueItemTransitions,
  type CallSessionTransition,
  type QueueItemTransition,
} from '../db/schema.js';
import type { CallSessionEvent, CallSessionState } from '../domain/call.machine.js';
import type { QueueItemEvent, QueueItemState } from '../domain/queue.machine.js';

/**
 * JOURNALISATION DES TRANSITIONS D'ÉTAT (SM3).
 *
 * Deux tables append-only, une ligne par transition RÉELLE :
 *   • `queue_item_transitions`
 *   • `call_session_transitions`
 *
 * Chaque ligne est accompagnée d'une ligne `audit_log` (même transaction). Le
 * journal est optimisé pour la lecture par agrégat ; `audit_log` reste la vue
 * transversale (acteur, période, avant/après JSON).
 *
 * Les helpers acceptent la transaction de l'exécuteur métier : une transition
 * et sa preuve ne peuvent pas être séparées par un crash.
 */

type Tx = any;

export interface QueueTransitionEntry {
  itemId: number;
  from: QueueItemState;
  to: QueueItemState;
  event: QueueItemEvent;
  actorUserId: number | null;
  claimId?: number | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  /** Champs supplémentaires (outcome, expiresAt…) dans le before/after d'audit. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface CallTransitionEntry {
  sessionId: number;
  from: CallSessionState;
  to: CallSessionState;
  event: CallSessionEvent;
  actorUserId: number | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface JournalWriteResult<T> {
  row: T | null;
  replayed: boolean;
}

/** Une transition de file + sa ligne d'audit, dans la transaction courante. */
export async function appendQueueItemTransition(
  tx: Tx,
  entry: QueueTransitionEntry,
): Promise<JournalWriteResult<QueueItemTransition>> {
  if (entry.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(queueItemTransitions)
      .where(
        and(
          eq(queueItemTransitions.queueItemId, entry.itemId),
          eq(queueItemTransitions.idempotencyKey, entry.idempotencyKey),
        ),
      )
      .limit(1);
    if (existing) {
      return { row: existing, replayed: true };
    }
  }

  const inserted = await tx
    .insert(queueItemTransitions)
    .values({
      queueItemId: entry.itemId,
      fromStatus: entry.from,
      toStatus: entry.to,
      event: entry.event,
      actorUserId: entry.actorUserId,
      claimId: entry.claimId ?? null,
      reason: entry.reason ?? null,
      idempotencyKey: entry.idempotencyKey ?? null,
    })
    .onConflictDoNothing({
      target: [queueItemTransitions.queueItemId, queueItemTransitions.idempotencyKey],
      where: sql`idempotency_key IS NOT NULL`,
    })
    .returning();

  if (inserted.length === 0 && entry.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(queueItemTransitions)
      .where(
        and(
          eq(queueItemTransitions.queueItemId, entry.itemId),
          eq(queueItemTransitions.idempotencyKey, entry.idempotencyKey),
        ),
      )
      .limit(1);
    if (existing) return { row: existing, replayed: true };
  }

  await tx.insert(auditLog).values({
    entity: 'queue_item',
    entityId: entry.itemId,
    action: entry.event,
    actorUserId: entry.actorUserId,
    before: {
      status: entry.from,
      ...(entry.before ?? {}),
    },
    after: {
      status: entry.to,
      event: entry.event,
      claimId: entry.claimId ?? null,
      reason: entry.reason ?? null,
      ...(entry.after ?? {}),
    },
  });

  return { row: inserted[0] ?? null, replayed: false };
}

/** Une transition de session + sa ligne d'audit, dans la transaction courante. */
export async function appendCallSessionTransition(
  tx: Tx,
  entry: CallTransitionEntry,
): Promise<JournalWriteResult<CallSessionTransition>> {
  if (entry.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(callSessionTransitions)
      .where(eq(callSessionTransitions.idempotencyKey, entry.idempotencyKey))
      .limit(1);
    if (existing) return { row: existing, replayed: true };
  }

  const inserted = await tx
    .insert(callSessionTransitions)
    .values({
      callSessionId: entry.sessionId,
      fromState: entry.from,
      toState: entry.to,
      event: entry.event,
      actorUserId: entry.actorUserId,
      reason: entry.reason ?? null,
      idempotencyKey: entry.idempotencyKey ?? null,
    })
    .onConflictDoNothing({
      target: callSessionTransitions.idempotencyKey,
      where: sql`idempotency_key IS NOT NULL`,
    })
    .returning();

  if (inserted.length === 0 && entry.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(callSessionTransitions)
      .where(eq(callSessionTransitions.idempotencyKey, entry.idempotencyKey))
      .limit(1);
    if (existing) return { row: existing, replayed: true };
  }

  await tx.insert(auditLog).values({
    entity: 'call_session',
    entityId: entry.sessionId,
    action: entry.event,
    actorUserId: entry.actorUserId,
    before: {
      state: entry.from,
      ...(entry.before ?? {}),
    },
    after: {
      state: entry.to,
      event: entry.event,
      reason: entry.reason ?? null,
      ...(entry.after ?? {}),
    },
  });

  return { row: inserted[0] ?? null, replayed: false };
}

/** Audit sans transition d'état (création d'un item de relance, par ex.). */
export async function auditQueueItemEvent(
  tx: Tx,
  entry: {
    itemId: number;
    action: string;
    actorUserId: number | null;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.insert(auditLog).values({
    entity: 'queue_item',
    entityId: entry.itemId,
    action: entry.action,
    actorUserId: entry.actorUserId,
    before: entry.before ?? null,
    after: entry.after ?? null,
  });
}
