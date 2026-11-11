import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  CallError,
  cancelSession,
  connectSession,
  endSession,
  getSession,
  listSessions,
  runCadenceScan,
  startSession,
  type CadenceConfig,
} from '../../server/services/calls.js';
import { runCadenceMaintenance } from '../../server/workers/cadence.js';
import { queueWorkerStatus, startQueueWorker, stopQueueWorker } from '../../server/workers/index.js';

/**
 * P1.2 — sessions d'appel : invariants métier sur PGlite.
 *
 * On prouve ici ce que le code ne peut pas seulement promettre :
 *   - transitions refusées, pas seulement documentées ;
 *   - durée calculée serveur, indépendante de toute valeur cliente ;
 *   - taxonomie fermée (API ET contrainte SQL) ;
 *   - idempotence client_ref du start et du compte rendu `calls` ;
 *   - complétion effective de la file (claim libéré, item done) ;
 *   - cadence : plafond, espacement, fenêtre, reprogrammation idempotente ;
 *   - SLA de rappel signalé une seule fois.
 *
 * Base locale jetable : aucune connexion à la production.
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
let agentId = 0;
let otherAgentId = 0;
let campaignId = 0;

let contactBasic = 0;
let contactQueue = 0;
let contactNextStep = 0;
let contactDnc = 0;
let contactArchived = 0;
let contactCadenceNoAnswer = 0;
let contactCadenceMax = 0;
let contactCadenceSpacing = 0;
let contactCadenceWindow = 0;
let contactSla = 0;

const agent = () => ({ userId: agentId, role: 'agent' });
const admin = () => ({ userId: adminId, role: 'admin' });
const other = () => ({ userId: otherAgentId, role: 'agent' });

async function insertUser(name: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@calls.test`,
      password: 'not-used-in-calls-tests',
      role,
    })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      assignedTo: agentId,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function insertCampaign(name: string): Promise<number> {
  const [row] = await db
    .insert(schema.campaigns)
    .values({ name, status: 'active', updatedAt: new Date() })
    .returning();
  return row.id as number;
}

async function insertQueueItem(
  contactId: number,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId,
      status: 'claimed',
      assignedTo: agentId,
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function claimItem(queueItemId: number, userId = agentId) {
  const [row] = await db
    .insert(schema.queueClaims)
    .values({
      queueItemId,
      userId,
      claimedAt: new Date(),
      expiresAt: new Date(Date.now() + 15 * 60_000),
      contactReassigned: false,
    })
    .returning();
  // PGlite relit un TIMESTAMP sans fuseau dans le fuseau du process : une Date
  // JS « maintenant + 15 min » peut paraître expirée face à `NOW()`. Les bornes
  // réelles sont donc posées par l'horloge de la BASE, comme en production.
  await db.execute(
    sql`UPDATE queue_claims
           SET claimed_at = NOW() - INTERVAL '5 seconds',
               expires_at = NOW() + INTERVAL '15 minutes'
         WHERE id = ${row.id}`,
  );
  return row;
}

async function insertRawSession(values: Record<string, unknown>) {
  const [row] = await db
    .insert(schema.callSessions)
    .values({
      contactId: contactBasic,
      userId: agentId,
      state: 'dialing',
      startedAt: new Date(),
      updatedAt: new Date(),
      ...values,
    })
    .returning();
  return row;
}

beforeAll(async () => {  pg = new PGlite();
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

  adminId = await insertUser('Admin Calls', 'admin');
  agentId = await insertUser('Agent Calls', 'agent');
  otherAgentId = await insertUser('Agent Autre', 'agent');

  campaignId = await insertCampaign('Campagne appels');

  contactBasic = await insertContact('Appel Basique');
  contactQueue = await insertContact('Appel File');
  contactNextStep = await insertContact('Appel Suite');
  contactDnc = await insertContact('Appel DNC', { dnc: 1 });
  contactArchived = await insertContact('Appel Archivé', { archivedAt: new Date() });
  contactCadenceNoAnswer = await insertContact('Relance Non Réponse');
  contactCadenceMax = await insertContact('Relance Plafond');
  contactCadenceSpacing = await insertContact('Relance Espacement');
  contactCadenceWindow = await insertContact('Relance Fenêtre');
  contactSla = await insertContact('Relance SLA');
});

afterAll(async () => {
  await pg?.close();
});

describe('P1.2 sessions — lifecycle', () => {
  it('démarre en dialing, connecte en in_call, termine avec un compte rendu', async () => {
    const t0 = new Date('2026-10-20T09:00:00Z');
    const started = await startSession(agent(), { contactId: contactBasic, now: t0 });
    expect(started.replayed).toBe(false);
    expect(started.session.state).toBe('dialing');
    expect(started.session.startedAt).toBeTruthy();
    expect(started.session.endedAt).toBeNull();

    const connected = await connectSession(agent(), started.session.id, {
      now: new Date(t0.getTime() + 5_000),
    });
    expect(connected.session.state).toBe('in_call');
    expect(connected.session.connectedAt).toBeTruthy();

    // La durée ne vient JAMAIS du client : on termine 65 s après la connexion.
    const endedAt = new Date(new Date(connected.session.connectedAt).getTime() + 65_000);
    const ended = await endSession(agent(), started.session.id, {
      disposition: 'pas_interesse',
      notes: 'Pas de budget cette année',
      now: endedAt,
    });

    expect(ended.replayed).toBe(false);
    expect(ended.session.state).toBe('ended');
    expect(ended.session.durationSeconds).toBe(65);
    expect(ended.session.disposition).toBe('pas_interesse');
    expect(ended.call.duration).toBe(65);
    expect(ended.call.result).toBe('pas_interesse');
    expect(ended.call.contactId).toBe(contactBasic);
    expect(ended.attemptNo).toBe(1);

    const events = await db
      .select({ kind: schema.activityEvents.kind })
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.contactId, contactBasic));
    const kinds = events.map((event: any) => event.kind);
    expect(kinds).toContain('call.started');
    expect(kinds).toContain('call.completed');
  });

  it('refuse les transitions invalides et accepte le rejeu de connect', async () => {
    const started = await startSession(agent(), { contactId: contactBasic });
    await connectSession(agent(), started.session.id);
    const replay = await connectSession(agent(), started.session.id);
    expect(replay.replayed).toBe(true);

    const ended = await endSession(agent(), started.session.id, { disposition: 'refus' });
    expect(ended.session.state).toBe('ended');

    await expect(connectSession(agent(), started.session.id)).rejects.toMatchObject({
      status: 409,
      code: 'invalid_transition',
    });
  });

  it('interdit de piloter la session d’un pair mais laisse l’admin le faire', async () => {
    const started = await startSession(agent(), { contactId: contactBasic });
    await expect(connectSession(other(), started.session.id)).rejects.toMatchObject({
      status: 404,
      code: 'session_not_found',
    });

    // Le refus ne doit pas avoir muté la session : l'ancien UPDATE filtré par
    // le seul état passait la ligne en `in_call` AVANT le contrôle du
    // propriétaire, puis renvoyait 404. Le pair pouvait donc corrompre l'état
    // d'appel d'un collègue.
    const [untouched] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(untouched.state).toBe('dialing');
    expect(untouched.connectedAt).toBeNull();

    const connected = await connectSession(admin(), started.session.id);
    expect(connected.session.state).toBe('in_call');
    await cancelSession(agent(), started.session.id, { reason: 'fin de test' });
  });

  it('annule une session sans écrire de compte rendu, de façon idempotente', async () => {
    const started = await startSession(agent(), { contactId: contactBasic });
    const canceled = await cancelSession(agent(), started.session.id, { reason: 'faux numéro' });
    expect(canceled.session.state).toBe('ended');
    expect(canceled.session.disposition).toBeNull();

    const replay = await cancelSession(agent(), started.session.id);
    expect(replay.replayed).toBe(true);

    const rows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.clientRef, `session:${started.session.id}`));
    expect(rows).toHaveLength(0);
  });
});

describe('P1.2 sessions — taxonomie et suite obligatoire', () => {
  it('rejette une disposition hors taxonomie fermée', async () => {
    const started = await startSession(agent(), { contactId: contactNextStep });
    await expect(
      endSession(agent(), started.session.id, { disposition: 'decroche' as never }),
    ).rejects.toBeInstanceOf(CallError);
    await expect(
      endSession(agent(), started.session.id, { disposition: 'decroche' as never }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_disposition' });

    // La contrainte SQL refuse aussi une insertion directe : l'API n'est pas
    // la seule barrière.
    await expect(
      db.insert(schema.callSessions).values({
        contactId: contactNextStep,
        state: 'dialing',
        disposition: 'disposition_libre',
        startedAt: new Date(),
        updatedAt: new Date(),
      }),
    ).rejects.toThrow();

    // Nettoyage : la session valide du début de test ne doit pas bloquer les
    // tests suivants (index « une session active par prospect »).
    await cancelSession(agent(), started.session.id);
  });

  it('exige une suite pour interesse, rdv_obtenu et a_rappeler', async () => {
    const started = await startSession(agent(), { contactId: contactNextStep });

    await expect(
      endSession(agent(), started.session.id, { disposition: 'interesse' }),
    ).rejects.toMatchObject({ status: 400, code: 'next_step_required' });

    await expect(
      endSession(agent(), started.session.id, { disposition: 'rdv_obtenu', nextStep: '' }),
    ).rejects.toMatchObject({ status: 400, code: 'next_step_required' });

    await expect(
      endSession(agent(), started.session.id, {
        disposition: 'a_rappeler',
        nextStep: 'Rappeler mardi',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'next_step_at_required' });

    const ok = await endSession(agent(), started.session.id, {
      disposition: 'a_rappeler',
      nextStep: 'Rappeler mardi',
      nextStepAt: new Date('2026-10-27T09:00:00Z'),
    });
    expect(ok.session.nextStep).toBe('Rappeler mardi');
    expect(ok.session.nextStepAt).toBeTruthy();
    expect(ok.call.nextStep).toBe('Rappeler mardi');
  });

  it('refuse un prospect DNC ou archivé au démarrage', async () => {
    await expect(startSession(agent(), { contactId: contactDnc })).rejects.toMatchObject({
      status: 409,
      code: 'contact_dnc',
    });
    await expect(startSession(agent(), { contactId: contactArchived })).rejects.toMatchObject({
      status: 409,
      code: 'archived',
    });
  });
});

describe('P1.2 sessions — idempotence client_ref', () => {
  it('le start rejoué rend la même session et un seul compte rendu', async () => {
    const clientRef = 'offline-call-0001';
    const first = await startSession(agent(), { contactId: contactBasic, clientRef });
    const second = await startSession(agent(), { contactId: contactBasic, clientRef });
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.session.id).toBe(first.session.id);

    const sessions = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.clientRef, clientRef));
    expect(sessions).toHaveLength(1);

    await connectSession(agent(), first.session.id);
    const ended = await endSession(agent(), first.session.id, {
      disposition: 'pas_interesse',
    });
    const replay = await endSession(agent(), first.session.id, {
      disposition: 'pas_interesse',
    });

    expect(replay.replayed).toBe(true);
    expect(replay.call.id).toBe(ended.call.id);
    const callRows = await db.select().from(schema.calls).where(eq(schema.calls.clientRef, clientRef));
    expect(callRows).toHaveLength(1);
  });

  it('refuse un client_ref déjà utilisé par un autre commercial', async () => {
    const clientRef = 'foreign-ref-42';
    const owned = await startSession(agent(), { contactId: contactBasic, clientRef });
    await expect(
      startSession(other(), { contactId: contactBasic, clientRef }),
    ).rejects.toMatchObject({ status: 409, code: 'client_ref_conflict' });
    // SM3 : une seule session active par agent. On clôt celle du test pour ne
    // pas bloquer les scénarios suivants (l'ancienne absence de contrainte
    // laissait cette session orpheline sans conséquence).
    await cancelSession(agent(), owned.session.id, { reason: 'fin de test' });
  });
});

describe('P1.2 sessions — complétion de la file', () => {
  it('termine la fiche de file et libère le claim (contrat P1.1)', async () => {
    const itemId = await insertQueueItem(contactQueue);
    const claim = await claimItem(itemId);

    const started = await startSession(agent(), { queueItemId: itemId });
    expect(started.session.queueItemId).toBe(itemId);
    expect(started.session.campaignId).toBe(campaignId);

    const ended = await endSession(agent(), started.session.id, {
      disposition: 'pas_interesse',
      notes: 'Refus poli',
    });
    expect(ended.queueCompleted).toBe(true);

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, itemId));
    expect(item.status).toBe('done');
    expect(item.lastOutcome).toBe('pas_interesse');
    expect(item.assignedTo).toBe(agentId);

    const [released] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claim.id));
    expect(released.releasedAt).toBeTruthy();
    expect(released.releaseReason).toBe('completed');

    // Le compte rendu historique porte le rattachement file/campagne.
    expect(ended.call.queueItemId).toBe(itemId);
    expect(ended.call.campaignId).toBe(campaignId);
    expect(ended.call.direction).toBe('outbound');
  });
});

const openWindow: Partial<CadenceConfig> = {
  windowStartHour: 0,
  windowEndHour: 0, // start === end ⇒ 24 h/24
  minSpacingMinutes: 0,
  maxAttemptsPerContact: 5,
  slaGraceMinutes: 15,
};

describe('P1.2 cadence — reprogrammation et garde-fous', () => {
  it('remet en file une relance due, une seule fois', async () => {
    const itemId = await insertQueueItem(contactCadenceNoAnswer);
    await claimItem(itemId);

    const started = await startSession(agent(), { queueItemId: itemId });
    const dueAt = new Date(Date.now() - 60_000);
    const ended = await endSession(agent(), started.session.id, {
      disposition: 'pas_decroche',
      nextStepAt: dueAt,
    });
    expect(ended.retryAt).toBeTruthy();

    const [before] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, itemId));
    expect(before.status).toBe('done');

    const first = await runCadenceScan({ config: openWindow });
    expect(first.withinWindow).toBe(true);
    expect(first.requeued).toBeGreaterThanOrEqual(1);
    expect(first.items.some((entry) => entry.sessionId === started.session.id)).toBe(true);

    // `done` est TERMINAL : l'ancien item reste `done` comme preuve du premier
    // appel. La relance est un NOUVEL item `pending` pour le même prospect.
    const [after] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, itemId));
    expect(after.status).toBe('done');
    const [retryItem] = await db
      .select()
      .from(schema.queueItems)
      .where(
        and(
          eq(schema.queueItems.campaignId, campaignId),
          eq(schema.queueItems.contactId, contactCadenceNoAnswer),
          eq(schema.queueItems.status, 'pending'),
        ),
      );
    expect(retryItem).toBeTruthy();
    expect(retryItem.assignedTo).toBe(agentId);
    expect(retryItem.lastOutcome).toBe('pas_decroche');

    const [session] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(session.retryScheduledAt).toBeTruthy();

    // Deuxième tick : aucun doublon, la fiche n'est plus `done`.
    const second = await runCadenceScan({ config: openWindow });
    expect(second.requeued).toBe(0);

    const retryEvents = await db
      .select({ id: schema.activityEvents.id })
      .from(schema.activityEvents)
      .where(
        and(
          eq(schema.activityEvents.kind, 'call.retry_scheduled'),
          eq(schema.activityEvents.contactId, contactCadenceNoAnswer),
        ),
      );
    expect(retryEvents).toHaveLength(1);
  });

  it('respecte le plafond de tentatives par prospect', async () => {
    const itemId = await insertQueueItem(contactCadenceMax);
    await claimItem(itemId);
    const started = await startSession(agent(), { queueItemId: itemId });
    await endSession(agent(), started.session.id, {
      disposition: 'pas_decroche',
      nextStepAt: new Date(Date.now() - 60_000),
    });

    const scan = await runCadenceScan({
      config: { ...openWindow, maxAttemptsPerContact: 1 },
    });
    expect(scan.skipped.maxAttempts).toBeGreaterThanOrEqual(1);

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, itemId));
    expect(item.status).toBe('done');

    // Le marqueur empêche de recompter ce prospect à chaque tick.
    const [session] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(session.retryScheduledAt).toBeTruthy();

    const again = await runCadenceScan({
      config: { ...openWindow, maxAttemptsPerContact: 1 },
    });
    expect(again.skipped.maxAttempts).toBe(0);
  });

  it('respecte l’espacement minimal entre deux tentatives', async () => {
    const itemId = await insertQueueItem(contactCadenceSpacing);
    await claimItem(itemId);
    const started = await startSession(agent(), { queueItemId: itemId });
    await endSession(agent(), started.session.id, {
      disposition: 'messagerie',
      nextStepAt: new Date(Date.now() - 60_000),
    });

    const scan = await runCadenceScan({
      // L'espacement est volontairement large : la date `calls.date` est un
      // TIMESTAMP sans fuseau, relu dans le fuseau du process (PGlite), donc
      // l'écart absolu peut varier de quelques heures selon la machine.
      config: { ...openWindow, minSpacingMinutes: 240 },
    });
    expect(scan.skipped.spacing).toBeGreaterThanOrEqual(1);

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, itemId));
    expect(item.status).toBe('done');
  });

  it('ne reprogramme rien hors de la fenêtre d’appel', async () => {
    const itemId = await insertQueueItem(contactCadenceWindow, { status: 'done' });
    const started = await insertRawSession({
      contactId: contactCadenceWindow,
      state: 'ended',
      disposition: 'pas_decroche',
      startedAt: new Date(),
      endedAt: new Date(),
      nextStepAt: new Date(Date.now() - 60_000),
      queueItemId: itemId,
    });

    const scan = await runCadenceScan({
      now: new Date(2026, 9, 20, 3, 0, 0),
      config: { ...openWindow, windowStartHour: 8, windowEndHour: 19 },
    });
    expect(scan.withinWindow).toBe(false);
    expect(scan.requeued).toBe(0);
    expect(scan.skipped.outsideWindow).toBe(1);

    // La session n'a pas été marquée : elle sera reprise dans la fenêtre.
    const [session] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.id));
    expect(session.retryScheduledAt).toBeNull();
  });
});

describe('P1.2 cadence — SLA de rappel', () => {
  it('signale une promesse dépassée une seule fois, même hors fenêtre', async () => {
    const itemId = await insertQueueItem(contactSla);
    await claimItem(itemId);

    // Dimanche 20 octobre 2026, 03:00 locale : hors fenêtre.
    const now = new Date(2026, 9, 20, 3, 0, 0);
    const startedAt = new Date(now.getTime() - 3 * 3_600_000);
    const endedAt = new Date(now.getTime() - 2 * 3_600_000);
    const promisedAt = new Date(now.getTime() - 3_600_000);

    const started = await startSession(agent(), { queueItemId: itemId, now: startedAt });

    const ended = await endSession(agent(), started.session.id, {
      disposition: 'a_rappeler',
      nextStep: 'Rappeler le client',
      nextStepAt: promisedAt,
      now: endedAt,
    });
    expect(ended.session.disposition).toBe('a_rappeler');

    const scan = await runCadenceScan({
      now,
      config: { ...openWindow, windowStartHour: 8, windowEndHour: 19, slaGraceMinutes: 15 },
    });
    expect(scan.slaBreaches).toBe(1);
    expect(scan.sla.map((entry) => entry.sessionId)).toContain(started.session.id);

    const [flagged] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    expect(flagged.slaBreachedAt).toBeTruthy();

    const events = await db
      .select({ id: schema.activityEvents.id })
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'call.sla_breached'));
    expect(events.length).toBeGreaterThanOrEqual(1);

    const second = await runCadenceScan({
      now,
      config: { ...openWindow, windowStartHour: 8, windowEndHour: 19, slaGraceMinutes: 15 },
    });
    expect(second.slaBreaches).toBe(0);
  });
});

describe('P1.2 cadence — worker', () => {
  it('exécute un tick de worker sans lever', async () => {
    const result = await runCadenceMaintenance(undefined, { config: openWindow });
    expect(result).not.toBeNull();
    expect(result?.withinWindow).toBe(true);
  });

  it('enregistre les deux balayages (expiration P1.1 + cadence P1.2)', () => {
    startQueueWorker({ runImmediately: false });
    const status = queueWorkerStatus();
    expect(status.expiry.running).toBe(true);
    expect(status.cadence.running).toBe(true);
    stopQueueWorker();
    expect(queueWorkerStatus().expiry.running).toBe(false);
    expect(queueWorkerStatus().cadence.running).toBe(false);
  });
});

describe('P1.2 sessions — lecture', () => {
  it('borne la liste au commercial, sauf pour un admin', async () => {
    const mine = await listSessions(agent());
    expect(mine.length).toBeGreaterThan(0);

    const adminView = await listSessions(admin());
    expect(adminView.length).toBeGreaterThanOrEqual(mine.length);

    const otherView = await listSessions(other());
    expect(otherView.every((session: any) => session.userId === otherAgentId)).toBe(true);

    const one = await getSession(agent(), mine[0].id);
    expect(one.id).toBe(mine[0].id);
    await expect(getSession(other(), mine[0].id)).rejects.toMatchObject({ status: 404 });

    // Les query strings non numériques ne doivent pas produire un 500 SQL :
    // elles retombent sur les bornes par défaut.
    const safe = await listSessions(agent(), { limit: Number('abc'), offset: Number('abc') });
    expect(Array.isArray(safe)).toBe(true);
  });
});
