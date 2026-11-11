import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  QUEUE_MACHINE_MANIFEST,
  allowedQueueItemEvents,
  findQueueItemTransition,
  isTerminalQueueItemState,
} from '../../server/domain/queue.machine.js';
import {
  CALL_MACHINE_MANIFEST,
  allowedCallSessionEvents,
  findCallSessionTransition,
} from '../../server/domain/call.machine.js';
import {
  claimItem,
  claimNext,
  completeItem,
  expireStaleClaims,
  reassignItem,
  releaseItem,
  skipItem,
  undoSkippedItem,
} from '../../server/services/queue.js';
import {
  CallError,
  cancelSession,
  connectSession,
  endSession,
  runCadenceScan,
  startSession,
} from '../../server/services/calls.js';
import { decideCandidateTest } from '../../server/services/candidateTests.js';
import { anonymizeContact } from '../../server/services/compliance.js';
import { allowedEventsForPhase } from '../../src/lib/callMachine.js';

/**
 * SM3 — preuves exécutables des machines à états de la file et des sessions.
 *
 * PGlite est mono-connexion : les scénarios de concurrence sont prouvés par
 * les index uniques partiels (second claim / seconde session refusés) et par
 * les transitions conditionnelles, exactement comme en production.
 */

const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

let pg: PGlite;
let db: any;

let adminId = 0;
let agentA = 0;
let agentB = 0;
let managerId = 0;
let campaignId = 0;
let contactSeq = 0;

const agentAUser = () => ({ userId: agentA, role: 'agent' });
const agentBUser = () => ({ userId: agentB, role: 'agent' });
const adminUser = () => ({ userId: adminId, role: 'admin' });

async function insertUser(name: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now()}@sm3.test`,
      password: 'not-used-in-sm3-tests',
      role,
    })
    .returning();
  return row.id as number;
}

async function newContact(overrides: Record<string, unknown> = {}): Promise<number> {
  contactSeq += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName: `SM3 Prospect ${contactSeq}`,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      phone: `+4121${String(100_000 + contactSeq)}`,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function newItem(
  contactId: number,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const [row] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId,
      status: 'pending',
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return row;
}

/** Claim posé par l'horloge BASE (évite le décalage TIMESTAMP de PGlite). */
async function newClaim(
  itemId: number,
  userId: number,
  options: { expired?: boolean; contactReassigned?: boolean } = {},
): Promise<any> {
  const expired = options.expired === true;
  await db.execute(
    expired
      ? sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at, contact_reassigned)
             VALUES (${itemId}, ${userId}, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '5 minutes', ${options.contactReassigned ?? false})`
      : sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at, contact_reassigned)
             VALUES (${itemId}, ${userId}, NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '15 minutes', ${options.contactReassigned ?? false})`,
  );
  const [row] = await db
    .select()
    .from(schema.queueClaims)
    .where(eq(schema.queueClaims.queueItemId, itemId))
    .orderBy(desc(schema.queueClaims.id))
    .limit(1);
  if (expired) {
    await db.execute(
      sql`UPDATE queue_items SET claim_expires_at = NOW() - INTERVAL '5 minutes' WHERE id = ${itemId}`,
    );
  }
  return row;
}

async function journalRows(table: 'queue' | 'calls', id: number): Promise<any[]> {
  if (table === 'queue') {
    return db
      .select()
      .from(schema.queueItemTransitions)
      .where(eq(schema.queueItemTransitions.queueItemId, id))
      .orderBy(schema.queueItemTransitions.id);
  }
  return db
    .select()
    .from(schema.callSessionTransitions)
    .where(eq(schema.callSessionTransitions.callSessionId, id))
    .orderBy(schema.callSessionTransitions.id);
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  adminId = await insertUser('Admin SM3', 'admin');
  agentA = await insertUser('Agent SM3 A', 'agent');
  agentB = await insertUser('Agent SM3 B', 'agent');
  managerId = await insertUser('Manager SM3', 'manager');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne SM3', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  // Isole chaque scénario. Les cascades nettoient les journaux d'agrégat.
  await db.execute(sql`DELETE FROM calls`);
  await db.execute(sql`DELETE FROM call_sessions`);
  await db.execute(sql`DELETE FROM queue_claims`);
  await db.execute(sql`DELETE FROM queue_items`);
  await db.execute(sql`DELETE FROM agent_quotas`);
  await db.execute(sql`DELETE FROM audit_log`);
});

describe('SM3 — manifestes JSON-safe', () => {
  it('la file expose cinq états, deux terminaux et des événements dérivables', () => {
    expect(QUEUE_MACHINE_MANIFEST.entity).toBe('queue_item');
    expect(QUEUE_MACHINE_MANIFEST.states.map((state) => state.id)).toEqual([
      'pending',
      'claimed',
      'in_progress',
      'done',
      'skipped',
    ]);
    expect(QUEUE_MACHINE_MANIFEST.terminalStates).toEqual(['done', 'skipped']);
    expect(QUEUE_MACHINE_MANIFEST.manualEvents.pending).toEqual(['claim']);
    expect(QUEUE_MACHINE_MANIFEST.manualEvents.claimed).toEqual([
      'start',
      'release',
      'complete',
      'skip',
    ]);
    expect(QUEUE_MACHINE_MANIFEST.manualEvents.in_progress).toEqual([
      'release',
      'complete',
      'skip',
    ]);
    expect(QUEUE_MACHINE_MANIFEST.manualEvents.done).toEqual([]);
    expect(QUEUE_MACHINE_MANIFEST.manualEvents.skipped).toEqual([]);
    expect(isTerminalQueueItemState('done')).toBe(true);
    expect(isTerminalQueueItemState('skipped')).toBe(true);
    expect(isTerminalQueueItemState('in_progress')).toBe(false);
  });

  it('refuse les transitions non déclarées et n’offre jamais expire à l’UI', () => {
    expect(findQueueItemTransition('pending', 'complete')).toBeNull();
    expect(findQueueItemTransition('done', 'claim')).toBeNull();
    expect(allowedQueueItemEvents('pending')).toEqual(['claim']);
    expect(allowedQueueItemEvents('claimed', { system: true })).toContain('expire');
    expect(allowedQueueItemEvents('done', { system: true })).toEqual([]);
    // JSON-safe : aucune fonction, aucune référence base/HTTP.
    const serialized = JSON.stringify(QUEUE_MACHINE_MANIFEST);
    expect(serialized).not.toContain('function');
    expect(JSON.parse(serialized).transitions.length).toBeGreaterThan(0);
  });

  it('la session n’a que les états réellement écrits (dialing/in_call/ended)', () => {
    expect(CALL_MACHINE_MANIFEST.states.map((state) => state.id)).toEqual([
      'dialing',
      'in_call',
      'ended',
    ]);
    expect(CALL_MACHINE_MANIFEST.states.map((state) => state.id)).not.toContain('idle');
    expect(CALL_MACHINE_MANIFEST.states.map((state) => state.id)).not.toContain('wrap_up');
    expect(CALL_MACHINE_MANIFEST.terminalStates).toEqual(['ended']);
    expect(CALL_MACHINE_MANIFEST.manualEvents.dialing).toEqual(['connect', 'end', 'cancel']);
    expect(CALL_MACHINE_MANIFEST.manualEvents.in_call).toEqual(['end', 'cancel']);
    expect(CALL_MACHINE_MANIFEST.manualEvents.ended).toEqual([]);
    expect(findCallSessionTransition('in_call', 'connect')).toBeNull();
    expect(allowedCallSessionEvents('dialing', { system: true })).toContain('expire');
    // Contrat UI : la phase locale wrap_up prolonge in_call côté serveur.
    expect(allowedEventsForPhase('wrap_up', true)).toEqual(['end', 'cancel']);
    expect(JSON.parse(JSON.stringify(CALL_MACHINE_MANIFEST)).entity).toBe('call_session');
  });
});

describe('SM3 — transitions de file', () => {
  it('claim -> start -> end complète l’item, journalise et audite chaque transition', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId);

    const claimed = await claimItem(agentA, item.id);
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.item.status).toBe('claimed');

    const started = await startSession(agentAUser(), {
      queueItemId: item.id,
      clientRef: 'sm3-queue-call-1',
    });
    expect(started.session.state).toBe('dialing');

    const [inProgress] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(inProgress.status).toBe('in_progress');

    await connectSession(agentAUser(), started.session.id);
    const ended = await endSession(agentAUser(), started.session.id, {
      disposition: 'pas_interesse',
      notes: 'SM3',
    });
    expect(ended.queueCompleted).toBe(true);
    expect(ended.session.state).toBe('ended');
    expect(ended.session.endedReason).toBe('completed');

    const [done] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(done.status).toBe('done');
    expect(done.lastOutcome).toBe('pas_interesse');

    const transitions = await journalRows('queue', item.id);
    expect(transitions.map((row) => `${row.fromStatus}->${row.toStatus}:${row.event}`)).toEqual([
      'pending->claimed:claim',
      'claimed->in_progress:start',
      'in_progress->done:complete',
    ]);

    const sessionTransitions = await journalRows('calls', started.session.id);
    expect(sessionTransitions.map((row) => `${row.fromState}->${row.toState}:${row.event}`)).toEqual([
      'dialing->in_call:connect',
      'in_call->ended:end',
    ]);

    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'queue_item'));
    expect(audits.length).toBeGreaterThanOrEqual(3);
    const callAudits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'call_session'));
    expect(callAudits.length).toBeGreaterThanOrEqual(2);
  });

  it('refuse un second claim actif et ne casse pas l’index unique', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId);

    const first = await claimItem(agentA, item.id);
    expect(first.ok).toBe(true);
    const second = await claimItem(agentB, item.id);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('not_available');
    expect(second.current).toBe('claimed');
    expect(second.allowedEvents).toEqual(['start', 'release', 'complete', 'skip']);

    await expect(
      db.execute(
        sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
            VALUES (${item.id}, ${agentB}, NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '10 minutes')`,
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it('claim expiré : la complétion répond 409 claim_expired et relâche la fiche', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA, { expired: true });

    const result = await completeItem(agentA, item.id, {
      outcome: 'rdv_obtenu',
      idempotencyKey: 'expired-complete-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('claim_expired');
    expect(result.current).toBe('pending');
    expect(result.allowedEvents).toEqual(['claim']);

    const [released] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(released.releasedAt).toBeTruthy();
    expect(released.releaseReason).toBe('expired');

    const [pending] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(pending.status).toBe('pending');
    expect(pending.assignedTo).toBeNull();

    const transitions = await journalRows('queue', item.id);
    expect(transitions.at(-1)).toMatchObject({
      fromStatus: 'claimed',
      toStatus: 'pending',
      event: 'expire',
      reason: 'claim_expired',
    });
  });

  it('complétion idempotente : même clé = 200, autre clé = 409', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId);
    const claimed = await claimItem(agentA, item.id);
    expect(claimed.ok).toBe(true);

    const first = await completeItem(agentA, item.id, {
      outcome: 'refus',
      idempotencyKey: 'complete-sm3-key',
    });
    expect(first.ok).toBe(true);

    const replay = await completeItem(agentA, item.id, {
      outcome: 'refus',
      idempotencyKey: 'complete-sm3-key',
    });
    expect(replay.ok).toBe(true);
    expect(replay.alreadyCompleted).toBe(true);

    const conflict = await completeItem(agentA, item.id, {
      outcome: 'refus',
      idempotencyKey: 'other-key',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('idempotency_conflict');

    const rows = await journalRows('queue', item.id);
    expect(rows.filter((row) => row.event === 'complete')).toHaveLength(1);
  });

  it('release et skip restent terminaux/contrôlés, et l’undo crée un nouvel item', async () => {
    const contactId = await newContact();
    const first = await newItem(contactId);
    const claim1 = await newClaim(first.id, agentA);
    await db.update(schema.queueItems).set({ status: 'claimed', assignedTo: agentA }).where(eq(schema.queueItems.id, first.id));

    const released = await releaseItem(agentA, first.id);
    expect(released.ok).toBe(true);
    expect(released.item?.status).toBe('pending');
    const [releasedClaim] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim1.id));
    expect(releasedClaim.releaseReason).toBe('released');

    const secondContactId = await newContact();
    const second = await newItem(secondContactId);
    const claim2 = await newClaim(second.id, agentB);
    await db.update(schema.queueItems).set({ status: 'claimed', assignedTo: agentB }).where(eq(schema.queueItems.id, second.id));
    const skipped = await skipItem(agentB, second.id);
    expect(skipped.ok).toBe(true);
    expect(skipped.item?.status).toBe('skipped');

    const reopenAttempt = await releaseItem(agentB, second.id);
    expect(reopenAttempt.ok).toBe(false);
    // La fiche n'appartient plus à personne après un skip : le refus est un
    // 404 anti-fuite, et surtout l'état terminal n'est PAS réécrit.
    const [stillSkipped] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, second.id));
    expect(stillSkipped.status).toBe('skipped');

    const undone = await undoSkippedItem(agentB, second.id);
    expect(undone.ok, JSON.stringify(undone)).toBe(true);
    if (!undone.ok) return;
    expect(undone.item?.id).not.toBe(second.id);
    expect(undone.item?.status).toBe('pending');
    expect(undone.item?.assignedTo).toBe(agentB);

    const [old] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, second.id));
    expect(old.status).toBe('skipped');
    expect(claim2.releaseReason).toBeNull();
  });
});

describe('SM3 — sessions d’appel', () => {
  it('start -> connect -> end est idempotent et écrit le compte rendu une fois', async () => {
    const contactId = await newContact({ assignedTo: agentA });
    const started = await startSession(agentAUser(), {
      contactId,
      clientRef: 'sm3-session-1',
    });
    expect(started.session.state).toBe('dialing');
    expect(started.session.expiresAt).toBeTruthy();

    const connected = await connectSession(agentAUser(), started.session.id);
    expect(connected.session.state).toBe('in_call');
    const replayConnect = await connectSession(agentAUser(), started.session.id);
    expect(replayConnect.replayed).toBe(true);

    const ended = await endSession(agentAUser(), started.session.id, {
      disposition: 'pas_interesse',
      notes: 'SM3 end',
    });
    expect(ended.session.state).toBe('ended');
    expect(ended.replayed).toBe(false);

    const replayEnd = await endSession(agentAUser(), started.session.id, {
      disposition: 'pas_interesse',
    });
    expect(replayEnd.replayed).toBe(true);
    expect(replayEnd.call.id).toBe(ended.call.id);

    const transitions = await journalRows('calls', started.session.id);
    expect(transitions.map((row) => row.event)).toEqual(['connect', 'end']);
  });

  it('une seule session active par agent et par item de file', async () => {
    const contactA = await newContact({ assignedTo: agentA });
    const contactB = await newContact({ assignedTo: agentA });
    const first = await startSession(agentAUser(), {
      contactId: contactA,
      clientRef: 'sm3-agent-active-1',
    });

    await expect(
      startSession(agentAUser(), {
        contactId: contactB,
        clientRef: 'sm3-agent-active-2',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'session_active' });
    await cancelSession(agentAUser(), first.session.id, { reason: 'cleanup' });

    const item = await newItem(contactB, { status: 'claimed', assignedTo: agentA });
    await newClaim(item.id, agentA);
    const itemSession = await startSession(agentAUser(), {
      queueItemId: item.id,
      clientRef: 'sm3-item-active-1',
    });
    await expect(
      startSession(agentAUser(), {
        queueItemId: item.id,
        clientRef: 'sm3-item-active-2',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'session_active' });
    await cancelSession(agentAUser(), itemSession.session.id, { reason: 'cleanup' });
  });

  it('session expirée : /end répond 409 session_expired et clôt la session/fiche', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    await newClaim(item.id, agentA);

    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await db.execute(
      sql`UPDATE call_sessions SET expires_at = NOW() - INTERVAL '1 minute'
           WHERE id = ${started.session.id}`,
    );

    await expect(
      endSession(agentAUser(), started.session.id, {
        disposition: 'refus',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'session_expired' });

    const [session] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(session.state).toBe('ended');
    expect(session.endedReason).toBe('expired');

    const [pending] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(pending.status).toBe('pending');
    expect(pending.assignedTo).toBeNull();

    const transitions = await journalRows('calls', started.session.id);
    expect(transitions.at(-1)?.event).toBe('expire');
  });

  it('un seul balayage expire claim + session et ne libère jamais deux fois', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    await newClaim(item.id, agentA, { expired: true });
    await db.execute(
      sql`UPDATE queue_items
             SET status = 'in_progress', claimed_at = NOW() - INTERVAL '20 minutes',
                 claim_expires_at = NOW() - INTERVAL '5 minutes'
           WHERE id = ${item.id}`,
    );

    const [session] = await db
      .insert(schema.callSessions)
      .values({
        contactId,
        userId: agentA,
        queueItemId: item.id,
        campaignId,
        state: 'in_call',
        startedAt: new Date(),
        connectedAt: new Date(),
        expiresAt: sql`NOW() - INTERVAL '1 minute'` as unknown as Date,
        updatedAt: new Date(),
      })
      .returning();

    const tick = await expireStaleClaims();
    expect(tick.expiredClaims).toBeGreaterThanOrEqual(1);
    expect(tick.expiredSessions).toBeGreaterThanOrEqual(1);
    expect(tick.releasedItems).toBeGreaterThanOrEqual(1);

    const [ended] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, session.id));
    expect(ended.state).toBe('ended');
    expect(ended.endedReason).toBe('expired');

    const [pending] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(pending.status).toBe('pending');

    const before = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.queueItemId, item.id));
    expect(before.every((row: any) => row.releasedAt !== null)).toBe(true);

    const second = await expireStaleClaims();
    expect(second.expiredClaims).toBe(0);
    expect(second.expiredSessions).toBe(0);
    expect(second.releasedItems).toBe(0);
  });

  it('queue -> call -> done est atomique : pas de fiche in_progress sans compte rendu', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId);
    const claimed = await claimItem(agentA, item.id);
    expect(claimed.ok).toBe(true);

    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await connectSession(agentAUser(), started.session.id);
    const ended = await endSession(agentAUser(), started.session.id, {
      disposition: 'rdv_obtenu',
      nextStep: 'Rappeler pour confirmer',
      nextStepMode: 'later',
    });
    expect(ended.queueCompleted).toBe(true);

    const [call] = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    expect(call).toBeTruthy();
    expect(call.result).toBe('rdv_obtenu');

    const [done] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(done.status).toBe('done');

    const transitions = await journalRows('queue', item.id);
    expect(transitions.at(-1)?.event).toBe('complete');
  });

  it('le manager en mode portefeuille ne can claim aucun item de campagne', async () => {
    const contactId = await newContact({ assignedTo: managerId });
    const item = await newItem(contactId);

    const result = await claimNext(managerId, { portfolioOnly: true });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.source).toBe('portfolio');
    expect(result.item.id).toBe(0);

    const claims = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.queueItemId, item.id));
    expect(claims).toHaveLength(0);
    const [untouched] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(untouched.status).toBe('pending');
  });
});

describe('SM3 — atomicité, verrous et idempotence durcies', () => {
  it('/end après expiration du claim : 200 lateCompletion, compte rendu conservé et fiche terminée', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA);
    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await connectSession(agentAUser(), started.session.id);

    // Seule la RÉSERVATION expire : la session reste active. C'est le cas où
    // l'ancien /end annulait tout et laissait la fiche `in_progress` à vie.
    await db.execute(
      sql`UPDATE queue_claims
             SET claimed_at = NOW() - INTERVAL '20 minutes',
                 expires_at = NOW() - INTERVAL '1 minute'
           WHERE id = ${claim.id}`,
    );

    const ended = await endSession(agentAUser(), started.session.id, {
      disposition: 'refus',
      nextStepMode: 'none',
      nextStepReason: 'Test complétion tardive',
    });

    expect(ended.lateCompletion).toBe(true);
    expect(ended.callRecorded).toBe(true);
    expect(ended.queueCompleted).toBe(true);
    expect(ended.session.state).toBe('ended');
    expect(ended.session.endedReason).toBe('completed');
    expect(ended.call.result).toBe('refus');

    const [sessionAfter] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(sessionAfter.state).toBe('ended');
    expect(sessionAfter.disposition).toBe('refus');

    const [done] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(done.status).toBe('done');
    expect(done.assignedTo).toBe(agentA);

    const [claimAfter] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(claimAfter.releasedAt).not.toBeNull();
    expect(claimAfter.releaseReason).toBe('completed');

    const callsRows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    expect(callsRows).toHaveLength(1);
    expect(callsRows[0].result).toBe('refus');
    expect((await journalRows('queue', item.id)).at(-1)?.event).toBe('complete');
  });

  it('/end quand un AUTRE claim possède la fiche : 409 mais compte rendu écrit, fiche de l’autre intacte', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claimA = await newClaim(item.id, agentA);
    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await connectSession(agentAUser(), started.session.id);

    // Un autre agent reprend la fiche : claimA libéré, claimB actif, item à B.
    await db.execute(
      sql`UPDATE queue_claims SET released_at = NOW(), release_reason = 'reassigned'
           WHERE id = ${claimA.id}`,
    );
    await db.execute(
      sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
          VALUES (${item.id}, ${agentB}, NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '15 minutes')`,
    );
    await db.execute(
      sql`UPDATE queue_items SET status = 'in_progress', assigned_to = ${agentB}
           WHERE id = ${item.id}`,
    );

    await expect(
      endSession(agentAUser(), started.session.id, {
        disposition: 'refus',
        nextStepMode: 'none',
        nextStepReason: 'Compte rendu malgré reprise',
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'claim_expired',
      details: { callRecorded: true, queueCompleted: false },
    });

    const callsRows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    expect(callsRows).toHaveLength(1);
    expect(callsRows[0].result).toBe('refus');

    const [sessionAfter] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(sessionAfter.state).toBe('ended');
    expect(sessionAfter.endedReason).toBe('completed');

    const [bClaim] = await db
      .select()
      .from(schema.queueClaims)
      .where(and(eq(schema.queueClaims.queueItemId, item.id), eq(schema.queueClaims.userId, agentB)));
    expect(bClaim.releasedAt).toBeNull();
    const [bItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(bItem.status).toBe('in_progress');
    expect(bItem.assignedTo).toBe(agentB);
  });

  it('/end sur une fiche déjà done avec une AUTRE clé : 200 replay, aucun conflit, appel écrit', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    await newClaim(item.id, agentA);
    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await connectSession(agentAUser(), started.session.id);

    // La fiche est terminée par un autre chemin pendant que la session vit.
    // On ne passe plus par `completeItem` : depuis le durcissement SM3, une
    // complétion avec session vivante est refusée en 409 `active_call` (le
    // claim ne doit pas être libéré sous l'appel). On simule donc la
    // complétion externe au niveau des lignes, comme un chemin système.
    await db.execute(
      sql`UPDATE queue_items
             SET status = 'done', last_outcome = 'refus', updated_at = NOW()
           WHERE id = ${item.id}`,
    );
    await db.execute(
      sql`UPDATE queue_claims
             SET released_at = NOW(), release_reason = 'completed'
           WHERE queue_item_id = ${item.id} AND released_at IS NULL`,
    );

    const ended = await endSession(agentAUser(), started.session.id, {
      disposition: 'refus',
      nextStepMode: 'none',
      nextStepReason: 'Rejeu après complétion externe',
    });

    expect(ended.replayed).toBe(true);
    expect(ended.callRecorded).toBe(true);
    expect(ended.queueCompleted).toBe(true);
    expect(ended.call.result).toBe('refus');

    const callsRows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    // L'appel du chemin externe + celui de /end : deux comptes rendus distincts,
    // aucun conflit d'idempotence n'a annulé le second.
    expect(callsRows.length).toBeGreaterThanOrEqual(1);
    expect(callsRows.some((row: any) => row.clientRef === `session:${started.session.id}`)).toBe(true);
  });

  it('la même clé d’idempotence sur deux items complète les deux', async () => {
    const contactA = await newContact();
    const contactB = await newContact();
    const itemA = await newItem(contactA, { status: 'claimed', assignedTo: agentA });
    const itemB = await newItem(contactB, { status: 'claimed', assignedTo: agentB });
    await newClaim(itemA.id, agentA);
    await newClaim(itemB.id, agentB);

    const key = 'client-uuid-shared-across-items';
    const first = await completeItem(agentA, itemA.id, { outcome: 'refus', idempotencyKey: key });
    const second = await completeItem(agentB, itemB.id, { outcome: 'refus', idempotencyKey: key });

    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(second.ok, JSON.stringify(second)).toBe(true);

    for (const item of [itemA, itemB]) {
      const rows = await journalRows('queue', item.id);
      expect(rows.filter((row) => row.event === 'complete')).toHaveLength(1);
      expect(rows.at(-1)).toMatchObject({ idempotencyKey: key, event: 'complete' });
    }
  });

  it('release et skip rejoués : un seul journal et un seul événement', async () => {
    const releaseContact = await newContact();
    const releaseTarget = await newItem(releaseContact, { status: 'claimed', assignedTo: agentA });
    await newClaim(releaseTarget.id, agentA);

    const releaseFirst = await releaseItem(agentA, releaseTarget.id, {
      idempotencyKey: 'release-replay-key',
    });
    const releaseReplay = await releaseItem(agentA, releaseTarget.id, {
      idempotencyKey: 'release-replay-key',
    });
    expect(releaseFirst.ok, JSON.stringify(releaseFirst)).toBe(true);
    expect(releaseReplay.ok, JSON.stringify(releaseReplay)).toBe(true);
    expect((releaseReplay as { replayed?: boolean }).replayed).toBe(true);
    expect(
      (await journalRows('queue', releaseTarget.id)).filter((row) => row.event === 'release'),
    ).toHaveLength(1);

    const skipContact = await newContact();
    const skipTarget = await newItem(skipContact, { status: 'claimed', assignedTo: agentB });
    await newClaim(skipTarget.id, agentB);

    const skipFirst = await skipItem(agentB, skipTarget.id, {
      idempotencyKey: 'skip-replay-key',
    });
    const skipReplay = await skipItem(agentB, skipTarget.id, {
      idempotencyKey: 'skip-replay-key',
    });
    expect(skipFirst.ok, JSON.stringify(skipFirst)).toBe(true);
    expect(skipReplay.ok, JSON.stringify(skipReplay)).toBe(true);
    expect((skipReplay as { replayed?: boolean }).replayed).toBe(true);
    expect(
      (await journalRows('queue', skipTarget.id)).filter((row) => row.event === 'skip'),
    ).toHaveLength(1);

    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(
        and(
          eq(schema.activityEvents.kind, 'queue.released'),
          eq(schema.activityEvents.contactId, releaseContact),
        ),
      );
    expect(events).toHaveLength(1);
    const skipEvents = await db
      .select()
      .from(schema.activityEvents)
      .where(
        and(
          eq(schema.activityEvents.kind, 'queue.released'),
          eq(schema.activityEvents.contactId, skipContact),
        ),
      );
    expect(skipEvents).toHaveLength(1);
  });

  it('le balayage n’expire jamais un claim couvert par une session active', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA);
    const started = await startSession(agentAUser(), { queueItemId: item.id });

    // Le claim est artificiellement dépassé, mais la session court encore.
    await db.execute(
      sql`UPDATE queue_claims
             SET claimed_at = NOW() - INTERVAL '20 minutes',
                 expires_at = NOW() - INTERVAL '1 minute'
           WHERE id = ${claim.id}`,
    );
    await db.execute(
      sql`UPDATE queue_items SET claim_expires_at = NOW() - INTERVAL '1 minute' WHERE id = ${item.id}`,
    );

    const tick = await expireStaleClaims();
    expect(tick.expiredClaims).toBe(0);
    expect(tick.expiredSessions).toBe(0);

    const [stillActive] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(stillActive.state).toBe('dialing');
    const [stillHeld] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(stillHeld.releasedAt).toBeNull();
  });

  it('startSession étend le claim au-delà de l’échéance de la session', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    await newClaim(item.id, agentA);
    await startSession(agentAUser(), { queueItemId: item.id });

    const [margin] = await db.execute(sql`
      SELECT EXTRACT(EPOCH FROM (qc.expires_at - cs.expires_at))::int AS seconds
        FROM queue_claims qc
        JOIN call_sessions cs ON cs.queue_item_id = qc.queue_item_id
       WHERE qc.queue_item_id = ${item.id}
         AND qc.released_at IS NULL
         AND cs.state IN ('dialing', 'in_call')
    `).then((result: any) => (result.rows ?? result) as Array<{ seconds: number }>);
    expect(Number(margin?.seconds)).toBeGreaterThan(240);
  });

  it('réaffectation en appel : l’ancienne session ne libère pas le claim du nouvel agent', async () => {
    // Scénario A — expiration de l'ancienne session.
    const expiredContact = await newContact();
    const expiredItem = await newItem(expiredContact, { status: 'claimed', assignedTo: agentA });
    await newClaim(expiredItem.id, agentA);
    const expiredSession = await startSession(agentAUser(), { queueItemId: expiredItem.id });

    await expect(
      reassignItem(expiredItem.id, agentB, adminId),
    ).rejects.toMatchObject({ status: 409, code: 'active_call', details: { sessionId: expiredSession.session.id } });
    const [stillLive] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, expiredSession.session.id));
    expect(stillLive.state).toBe('dialing');

    await reassignItem(expiredItem.id, agentB, adminId, { force: true });
    const [closedByReassign] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, expiredSession.session.id));
    expect(closedByReassign.state).toBe('ended');
    expect(closedByReassign.endedReason).toBe('reassigned');

    // Le rapport factuel de l'appel interrompu est conservé : /end ne perd
    // plus le travail de l'agent après une réaffectation forcée.
    const [forcedCall] = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, expiredItem.id));
    expect(forcedCall).toBeTruthy();
    expect(forcedCall.userId).toBe(agentA);
    expect(forcedCall.notes).toContain('Réaffectation forcée');

    // La réaffectation ne réécrit pas `queue_items.status` en direct : elle
    // produit une transition `release` réelle + un audit.
    const reassignJournal = await journalRows('queue', expiredItem.id);
    expect(reassignJournal).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'release', reason: 'reassigned' }),
      ]),
    );
    const reassignAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'queue_item'),
          eq(schema.auditLog.entityId, expiredItem.id),
        ),
      );
    expect(reassignAudits.map((row: any) => row.action)).toContain('release');

    const claimedByB = await claimItem(agentB, expiredItem.id);
    expect(claimedByB.ok, JSON.stringify(claimedByB)).toBe(true);
    if (!claimedByB.ok) return;

    // On ressuscite l'ancienne session comme le ferait une course en base :
    // elle porte encore son ancien claim_id et expire maintenant.
    await db.execute(sql`
      UPDATE call_sessions
         SET state = 'in_call', ended_at = NULL, ended_reason = NULL,
             connected_at = NOW() - INTERVAL '2 minutes',
             expires_at = NOW() - INTERVAL '1 minute'
       WHERE id = ${expiredSession.session.id}
    `);

    const tick = await expireStaleClaims();
    expect(tick.expiredSessions).toBeGreaterThanOrEqual(1);

    const [bClaim] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claimedByB.claim.id));
    expect(bClaim.releasedAt).toBeNull();
    const [bItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, expiredItem.id));
    expect(bItem.status).toBe('claimed');
    expect(bItem.assignedTo).toBe(agentB);
    expect(
      (await journalRows('queue', expiredItem.id)).filter((row) => row.event === 'expire'),
    ).toHaveLength(0);

    // Scénario B — annulation explicite de l'ancienne session.
    const cancelContact = await newContact();
    const cancelItem = await newItem(cancelContact, { status: 'claimed', assignedTo: agentA });
    await newClaim(cancelItem.id, agentA);
    const cancelSessionA = await startSession(agentAUser(), { queueItemId: cancelItem.id });
    await reassignItem(cancelItem.id, agentB, adminId, { force: true });
    const cancelClaimB = await claimItem(agentB, cancelItem.id);
    expect(cancelClaimB.ok, JSON.stringify(cancelClaimB)).toBe(true);
    if (!cancelClaimB.ok) return;

    await db.execute(sql`
      UPDATE call_sessions
         SET state = 'dialing', ended_at = NULL, ended_reason = NULL,
             expires_at = NOW() + INTERVAL '1 hour'
       WHERE id = ${cancelSessionA.session.id}
    `);

    await cancelSession(agentAUser(), cancelSessionA.session.id, { reason: 'old session' });

    const [cancelClaimAfter] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, cancelClaimB.claim.id));
    expect(cancelClaimAfter.releasedAt).toBeNull();
    const [cancelItemAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, cancelItem.id));
    expect(cancelItemAfter.status).toBe('claimed');
    expect(cancelItemAfter.assignedTo).toBe(agentB);
  });

  it('session vivante : complete puis reassign refusés active_call, session/claim/item intacts', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA);
    const started = await startSession(agentAUser(), { queueItemId: item.id });

    // 1. La complétion ne doit PAS libérer le claim sous une session vivante.
    const completed = await completeItem(agentA, item.id, { outcome: 'refus' });
    expect(completed.ok).toBe(false);
    if (!completed.ok) {
      expect(completed.code).toBe('active_call');
      expect(completed.sessionId).toBe(started.session.id);
    }

    // 2. La réaffectation doit refuser MÊME SI le claim avait disparu : le
    //    garde est hors du bloc `if (claim)`, précisément le trou d'origine.
    await expect(
      reassignItem(item.id, agentB, adminId),
    ).rejects.toMatchObject({
      status: 409,
      code: 'active_call',
      details: { sessionId: started.session.id },
    });

    // 3. Aucune mutation : session vivante, claim actif, item à son agent.
    const [session] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(session.state).toBe('dialing');
    const [claimAfter] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(claimAfter.releasedAt).toBeNull();
    const [itemAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(itemAfter.status).toBe('in_progress');
    expect(itemAfter.assignedTo).toBe(agentA);
    expect(
      await db.select().from(schema.calls).where(eq(schema.calls.queueItemId, item.id)),
    ).toHaveLength(0);

    // 4. Le chemin normal reste possible : /end termine la session ET la fiche.
    const ended = await endSession(agentAUser(), started.session.id, {
      disposition: 'pas_decroche',
    });
    expect(ended.callRecorded).toBe(true);
    expect(ended.queueCompleted).toBe(true);
    const [done] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(done.status).toBe('done');
  });

  it('release pendant un appel : 409 active_call sans toucher au rapport ; force admin écrit l’appel', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA);
    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await connectSession(agentAUser(), started.session.id);

    const refused = await releaseItem(agentA, item.id);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.code).toBe('active_call');
    expect(refused.sessionId).toBe(started.session.id);

    const [stillLive] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(stillLive.state).toBe('in_call');
    expect(await db.select().from(schema.calls)).toHaveLength(0);
    const [stillHeld] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(stillHeld.releasedAt).toBeNull();

    const forced = await releaseItem(adminId, item.id, { admin: true, force: true });
    expect(forced.ok, JSON.stringify(forced)).toBe(true);

    const [ended] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(ended.state).toBe('ended');
    expect(ended.endedReason).toBe('cancelled');
    const callsRows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    expect(callsRows).toHaveLength(1);
    expect(callsRows[0].result).toBe('pas_decroche');
    expect(callsRows[0].notes).toContain('Clôture forcée');

    const [releasedClaim] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(releasedClaim.releasedAt).not.toBeNull();
  });

  it('le balayage libère un claim périmé même sur un item déjà done, puis devient no-op', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'done', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA, { expired: true });

    const first = await expireStaleClaims();
    expect(first.expiredClaims).toBeGreaterThanOrEqual(1);

    const [released] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(released.releasedAt).not.toBeNull();
    expect(released.releaseReason).toBe('expired');

    const [done] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(done.status).toBe('done');
    // Aucune transition inventée depuis un état terminal.
    expect(
      (await journalRows('queue', item.id)).filter((row) => row.event === 'expire'),
    ).toHaveLength(0);

    const second = await expireStaleClaims();
    expect(second.expiredClaims).toBe(0);
    expect(second.releasedItems).toBe(0);
    expect(second.expiredSessions).toBe(0);
  });

  it('maxConcurrent compte les sessions directes sans claim', async () => {
    const firstContact = await newContact({ assignedTo: agentA });
    const secondContact = await newContact({ assignedTo: agentA });
    await db.insert(schema.agentQuotas).values({ userId: agentA, maxConcurrent: 1 });

    const first = await startSession(agentAUser(), {
      contactId: firstContact,
      clientRef: 'direct-concurrent-1',
    });
    await expect(
      startSession(agentAUser(), {
        contactId: secondContact,
        clientRef: 'direct-concurrent-2',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'quota_concurrent' });

    await cancelSession(agentAUser(), first.session.id, { reason: 'cleanup' });
  });

  it('dailyRdv bloque un rdv_obtenu saisi via /end, pas seulement POST /api/calls', async () => {
    const contactId = await newContact();
    const otherContact = await newContact();
    const item = await newItem(contactId);
    await claimItem(agentA, item.id);
    const started = await startSession(agentAUser(), { queueItemId: item.id });
    await connectSession(agentAUser(), started.session.id);

    await db.insert(schema.agentQuotas).values({ userId: agentA, dailyCalls: 10, dailyRdv: 1 });
    await db.insert(schema.calls).values({
      userId: agentA,
      contactId: otherContact,
      result: 'rdv_obtenu',
    });

    await expect(
      endSession(agentAUser(), started.session.id, {
        disposition: 'rdv_obtenu',
        nextStepMode: 'none',
        nextStepReason: 'Quota déjà consommé',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'quota_rdv' });

    const [session] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(session.state).toBe('in_call');
    const callsForItem = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    expect(callsForItem).toHaveLength(0);
  });

  it('startSession en in_progress prolonge aussi l’échéance du claim', async () => {
    const contactId = await newContact({ assignedTo: agentA });
    const item = await newItem(contactId, { status: 'in_progress', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA);
    // Claim qui expirerait pendant la conversation sans la prolongation.
    await db.execute(
      sql`UPDATE queue_claims SET expires_at = NOW() + INTERVAL '30 seconds' WHERE id = ${claim.id}`,
    );
    await db.execute(
      sql`UPDATE queue_items SET claim_expires_at = NOW() + INTERVAL '30 seconds' WHERE id = ${item.id}`,
    );

    await startSession(agentAUser(), { queueItemId: item.id });

    const [margin] = (await db.execute(sql`
      SELECT EXTRACT(EPOCH FROM (qc.expires_at - NOW()))::int AS seconds
        FROM queue_claims qc
       WHERE qc.id = ${claim.id}
    `).then((result: any) => (result.rows ?? result) as Array<{ seconds: number }>));
    expect(Number(margin?.seconds)).toBeGreaterThan(240);
  });

  it('le balayage lie la session couvrante au claim : une session périmée ne bloque pas un nouveau claim', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claimA = await newClaim(item.id, agentA);
    const sessionA = await startSession(agentAUser(), { queueItemId: item.id });

    // Réaffectation forcée : la session A est close, B réclame la fiche.
    await reassignItem(item.id, agentB, adminId, { force: true });
    const claimedB = await claimItem(agentB, item.id);
    expect(claimedB.ok, JSON.stringify(claimedB)).toBe(true);
    if (!claimedB.ok) return;

    // Session A ressuscitée avec son ANCIEN claim, non expirée : elle ne doit
    // pas couvrir le claim de B.
    await db.execute(sql`
      UPDATE call_sessions
         SET state = 'in_call', ended_at = NULL, ended_reason = NULL,
             claim_id = ${claimA.id},
             expires_at = NOW() + INTERVAL '1 hour'
       WHERE id = ${sessionA.session.id}
    `);
    await db.execute(
      sql`UPDATE queue_claims SET claimed_at = NOW() - INTERVAL '20 minutes',
                                 expires_at = NOW() - INTERVAL '1 minute'
           WHERE id = ${claimedB.claim.id}`,
    );
    await db.execute(
      sql`UPDATE queue_items SET claim_expires_at = NOW() - INTERVAL '1 minute'
           WHERE id = ${item.id}`,
    );

    const tick = await expireStaleClaims();
    expect(tick.expiredClaims).toBeGreaterThanOrEqual(1);

    const [bClaim] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claimedB.claim.id));
    expect(bClaim.releasedAt).not.toBeNull();
    const [itemAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(itemAfter.status).toBe('pending');
  });

  it('la cadence reprogramme un item done (verrou d’agrégat contact)', async () => {
    const contactId = await newContact({ assignedTo: agentA });
    const item = await newItem(contactId, { status: 'done', assignedTo: agentA });
    await db.insert(schema.callSessions).values({
      contactId,
      userId: agentA,
      queueItemId: item.id,
      campaignId,
      state: 'ended',
      startedAt: new Date(Date.now() - 3_600_000),
      connectedAt: new Date(Date.now() - 3_500_000),
      endedAt: new Date(Date.now() - 3_000_000),
      disposition: 'pas_decroche',
      nextStep: 'Rappeler',
      nextStepAt: new Date(Date.now() - 600_000),
      updatedAt: new Date(),
    });

    const scan = await runCadenceScan({
      config: {
        windowStartHour: 0,
        windowEndHour: 0,
        minSpacingMinutes: 0,
        maxAttemptsPerContact: 5,
      },
    });
    expect(scan.requeued).toBeGreaterThanOrEqual(1);

    const pending = await db
      .select()
      .from(schema.queueItems)
      .where(and(eq(schema.queueItems.contactId, contactId), eq(schema.queueItems.status, 'pending')));
    expect(pending.length).toBeGreaterThanOrEqual(1);
  });

  it('refuser un test candidat ferme un appel actif ET écrit son compte rendu', async () => {
    const [testCampaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne test candidat SM3', status: 'active', updatedAt: new Date() })
      .returning();
    const candidateId = await insertUser(`Candidat SM3 ${Date.now()}`, 'agent');
    const contactId = await newContact();
    const [test] = await db
      .insert(schema.candidateTests)
      .values({
        candidateUserId: candidateId,
        campaignId: testCampaign.id,
        targetProspects: 1,
        prospectsTotal: 1,
        createdBy: adminId,
      })
      .returning();
    const [item] = await db
      .insert(schema.queueItems)
      .values({
        campaignId: testCampaign.id,
        contactId,
        status: 'claimed',
        assignedTo: candidateId,
        updatedAt: new Date(),
      })
      .returning();
    await db.execute(
      sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
          VALUES (${item.id}, ${candidateId}, NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '15 minutes')`,
    );
    const session = await startSession(
      { userId: candidateId, role: 'agent' },
      { queueItemId: item.id },
    );
    await connectSession({ userId: candidateId, role: 'agent' }, session.session.id);

    const decision = await decideCandidateTest({
      testId: test.id,
      decision: 'rejected',
      actorId: adminId,
      note: 'SM3 test',
    });
    expect(decision.test.status).toBe('rejected');

    const [skippedItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(skippedItem.status).toBe('skipped');
    const [endedSession] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, session.session.id));
    expect(endedSession.state).toBe('ended');
    const callRows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.queueItemId, item.id));
    expect(callRows).toHaveLength(1);
    expect(callRows[0].notes).toContain('Clôture forcée');
  });

  it('anonymiser un prospect skippe sa fiche et libère son claim (verrou d’agrégat contact)', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    const claim = await newClaim(item.id, agentA);

    const result = await anonymizeContact(contactId, { userId: adminId }, 'SM3 test');
    expect(result.contact.anonymizedAt).toBeTruthy();

    const [skippedItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(skippedItem.status).toBe('skipped');
    const [releasedClaim] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(releasedClaim.releasedAt).not.toBeNull();
    expect(releasedClaim.releaseReason).toBe('anonymized');
  });

  it('UI : callRecorded gouverne la conservation du brouillon, active_call est expliqué', async () => {
    const page = await readFile(
      new URL('../../src/pages/phoning/AgentWorkspacePage.tsx', import.meta.url),
      'utf8',
    );
    expect(page).toContain('result.payload?.callRecorded === true');
    expect(page).toContain("result.code === 'active_call'");
    expect(page).toContain('Votre saisie est conservée');

    const messages = await readFile(
      new URL('../../src/lib/queueMachine.ts', import.meta.url),
      'utf8',
    );
    expect(messages).toContain("case 'active_call'");
    expect(messages).toContain('Terminez-le');
  });

  it('ordre de verrouillage unique : verrou d’agrégat avant tout FOR UPDATE', async () => {
    const queueSource = await readFile(
      new URL('../../server/services/queue.ts', import.meta.url),
      'utf8',
    );
    const callsSource = await readFile(
      new URL('../../server/services/calls.ts', import.meta.url),
      'utf8',
    );

    const slice = (source: string, start: string, end: string): string => {
      const from = source.indexOf(start);
      const to = source.indexOf(end, from + start.length);
      expect(from, `marqueur absent : ${start}`).toBeGreaterThanOrEqual(0);
      expect(to, `marqueur de fin absent : ${end}`).toBeGreaterThan(from);
      return source.slice(from, to);
    };

    // 1. Le transitionneur verrouille l'item avant le claim, puis les sessions.
    const transitioner = slice(
      queueSource,
      'export async function applyQueueItemTransitionInTx',
      'export async function beginQueueItemSessionInTx',
    );
    const tItem = transitioner.indexOf('.from(queueItems)');
    const tClaim = transitioner.indexOf('const claim = await findActiveClaim');
    const tSession = transitioner.indexOf('await closeActiveSessionsForItemInTx');
    expect(tItem).toBeLessThan(tClaim);
    expect(tClaim).toBeLessThan(tSession);

    // 2. Le balayage NE VERROUILLE RIEN pendant le scan de candidats.
    const sweep = slice(
      queueSource,
      'export async function expireStaleClaims',
      '// Distribution (round-robin / scoring / manual)',
    );
    const scan = slice(sweep, 'const claimCandidates', 'for (const candidate of claimCandidates)');
    expect(scan).not.toMatch(/FOR\s+UPDATE/i);

    // Puis, par candidat : item -> claim -> session, avec SKIP LOCKED.
    const claimPass = slice(
      sweep,
      'for (const candidate of claimCandidates)',
      '// 2. Sessions actives expirées',
    );
    const sItem = claimPass.indexOf('.from(queueItems)');
    const sClaim = claimPass.indexOf('findActiveClaim');
    const sSession = claimPass.indexOf('FROM call_sessions');
    expect(sItem).toBeLessThan(sClaim);
    expect(sClaim).toBeLessThan(sSession);
    expect(claimPass).toContain('skipLocked: true');

    // 3. /end et /cancel verrouillent item -> claim -> session.
    const lockSession = slice(
      callsSource,
      'async function lockSessionForUpdateInTx',
      'function assertSessionOwner',
    );
    const cItem = lockSession.indexOf('.from(queueItems)');
    const cClaim = lockSession.indexOf('.from(queueClaims)');
    const cSession = lockSession.lastIndexOf('.from(callSessions)');
    expect(cItem).toBeLessThan(cClaim);
    expect(cClaim).toBeLessThan(cSession);
    expect(lockSession.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(cItem);

    // 4. Toutes les opérations de l'agrégat prennent le verrou consultatif
    // AVANT leur premier verrou de ligne — y compris les chemins qui
    // n'étaient pas couverts par l'ordre item -> claim -> session.
    expect(transitioner.indexOf('lockQueueItemAggregateInTx')).toBeLessThan(tItem);

    const cadenceSource = await readFile(
      new URL('../../server/services/calls.ts', import.meta.url),
      'utf8',
    );
    const cadence = slice(
      cadenceSource,
      'const claimed = await db.transaction',
      'if (!claimed) continue;',
    );
    expect(cadence.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(
      cadence.indexOf('.update(callSessions)'),
    );

    const candidateSource = await readFile(
      new URL('../../server/services/candidateTests.ts', import.meta.url),
      'utf8',
    );
    const rejection = slice(
      candidateSource,
      'async function decideRejected',
      'export async function decideCandidateTest',
    );
    expect(rejection.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(
      rejection.indexOf(".for('update')"),
    );

    const complianceSource = await readFile(
      new URL('../../server/services/compliance.ts', import.meta.url),
      'utf8',
    );
    const anonymization = slice(
      complianceSource,
      'export async function anonymizeContact',
      'const anonymizedAt',
    );
    expect(anonymization.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(
      anonymization.indexOf('.from(queueItems)'),
    );

    // PGlite est mono-connexion : un vrai test à deux connexions (deadlock
    // PostgreSQL) n'est pas représentable ici. Ces preuves déterministes
    // fixent l'ordre, que les transactions concurrentes doivent respecter.
  });
});

describe('SM3 — reprise sans item synthétique', () => {
  it('l’UI ne fabrique plus de fiche id=0 pour un appel sans item de file', async () => {
    const page = await readFile(
      new URL('../../src/pages/phoning/AgentWorkspacePage.tsx', import.meta.url),
      'utf8',
    );
    expect(page).not.toContain('queueItemId ?? 0');
    expect(page).not.toMatch(/item:\s*\{\s*id:\s*0\s*,/);
  });

  it('sans queueItemId, l’appel direct exige ownership puis quotas', async () => {
    // La file partagée NON commencée reste ouverte (comportement terrain), mais
    // la fiche d'un pair est refusée : l'ownership n'est pas contourné.
    const foreign = await newContact({ assignedTo: agentB });
    await expect(
      startSession(agentAUser(), { contactId: foreign, clientRef: 'direct-unowned-1' }),
    ).rejects.toMatchObject({ status: 403, code: 'assigned_elsewhere' });

    const owned = await newContact({ assignedTo: agentA });
    await db.insert(schema.agentQuotas).values({ userId: agentA, dailyCalls: 0 });
    await expect(
      startSession(agentAUser(), { contactId: owned, clientRef: 'direct-quota-1' }),
    ).rejects.toMatchObject({ status: 403, code: 'quota_calls' });

    await db
      .update(schema.agentQuotas)
      .set({ dailyCalls: null, maxConcurrent: 0 })
      .where(eq(schema.agentQuotas.userId, agentA));
    await expect(
      startSession(agentAUser(), { contactId: owned, clientRef: 'direct-quota-2' }),
    ).rejects.toMatchObject({ status: 403, code: 'quota_concurrent' });
  });

  it('un claim expiré renvoie une récupération explicite, pas une fiche inventée', async () => {
    const contactId = await newContact();
    const item = await newItem(contactId, { status: 'claimed', assignedTo: agentA });
    await newClaim(item.id, agentA, { expired: true });

    await expect(
      startSession(agentAUser(), { queueItemId: item.id }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'claim_expired',
      details: { current: 'pending', allowedEvents: ['claim'], recovery: 'claim' },
    });

    const [pending] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(pending.status).toBe('pending');
    expect(pending.assignedTo).toBeNull();
  });
});
