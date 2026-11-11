import { PGlite } from '@electric-sql/pglite';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import * as queue from '../../server/services/queue.js';
import {
  endSession,
  runCadenceScan,
  startSession,
  type CadenceConfig,
} from '../../server/services/calls.js';

/**
 * P2 — notifications INSTANTANÉES de la supervision.
 *
 * Deux promesses sont vérifiées ici, sur PGlite :
 *   1. une fiche réaffectée à un autre agent produit EXACTEMENT une
 *      notification `queue.assigned` (`dedupeKey = queue-assigned:<item>:<user>`),
 *      et un rejeu (double clic admin, requête rejouée) n'en ajoute aucune ;
 *   2. la cadence notifie la relance due (`call.callback_due`, warn) et le SLA
 *      dépassé (`call.sla_breached`, critical) une seule fois, avec le lien
 *      `/phoning` et une clé de déduplication stable par appel.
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
let agentA = 0;
let agentB = 0;
let campaignId = 0;

const agent = () => ({ userId: agentA, role: 'agent' });

async function insertUser(name: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@supervision-notify.test`,
      password: 'not-used-in-notification-tests',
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
      assignedTo: agentA,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function insertQueueItem(contactId: number, overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId,
      status: 'claimed',
      assignedTo: agentA,
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function claimItem(queueItemId: number, userId = agentA): Promise<void> {
  const [row] = await db.insert(schema.queueClaims).values({
    queueItemId,
    userId,
    claimedAt: new Date(),
    expiresAt: new Date(Date.now() + 15 * 60_000),
    contactReassigned: false,
  }).returning();
  // Bornes posées par l'horloge BASE : PGlite relit un TIMESTAMP sans fuseau
  // dans le fuseau du process, ce qui ferait paraître le claim expiré.
  await db.execute(
    sql`UPDATE queue_claims
           SET claimed_at = NOW() - INTERVAL '5 seconds',
               expires_at = NOW() + INTERVAL '15 minutes'
         WHERE id = ${row.id}`,
  );
}

async function notificationsFor(kind: string): Promise<any[]> {
  return db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.kind, kind));
}

const openWindow: Partial<CadenceConfig> = {
  windowStartHour: 0,
  windowEndHour: 0, // start === end ⇒ 24 h/24
  minSpacingMinutes: 0,
  maxAttemptsPerContact: 5,
  slaGraceMinutes: 15,
};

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

  adminId = await insertUser('Admin Supervision Notify', 'admin');
  agentA = await insertUser('Agent Notify A', 'agent');
  agentB = await insertUser('Agent Notify B', 'agent');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Notifications', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('P2 — affectation instantanée', () => {
  it('notifie le nouvel assigné une seule fois, même si l’affectation est rejouée', async () => {
    const contactId = await insertContact('Réaffectée SA');
    const itemId = await insertQueueItem(contactId, { status: 'pending', assignedTo: null });

    await queue.reassignItem(itemId, agentA, adminId);

    const first = await notificationsFor('queue.assigned');
    const toA = first.filter((row) => row.userId === agentA);
    expect(toA).toHaveLength(1);
    expect(toA[0]).toMatchObject({
      kind: 'queue.assigned',
      title: 'Nouveau prospect assigné',
      link: '/phoning',
      dedupeKey: `queue-assigned:${itemId}:${agentA}`,
      userId: agentA,
    });
    expect(toA[0].body).toContain('Réaffectée SA');
    expect(toA[0].body).toContain('Campagne Notifications');

    // Rejeu de la même affectation (double clic admin) : aucune nouvelle ligne.
    await queue.reassignItem(itemId, agentA, adminId);
    const replay = (await notificationsFor('queue.assigned')).filter((row) => row.userId === agentA);
    expect(replay).toHaveLength(1);

    // Aller-retour A → B → A : B est notifié, A garde UNE notification.
    await queue.reassignItem(itemId, agentB, adminId);
    const forB = (await notificationsFor('queue.assigned')).filter((row) => row.userId === agentB);
    expect(forB).toHaveLength(1);
    expect(forB[0].dedupeKey).toBe(`queue-assigned:${itemId}:${agentB}`);

    await queue.reassignItem(itemId, agentA, adminId);
    const afterRoundTrip = (await notificationsFor('queue.assigned')).filter((row) => row.userId === agentA);
    expect(afterRoundTrip).toHaveLength(1);
  });
});

describe('P2 — notifications de cadence', () => {
  it('notifie la relance due avec le lien et la clé par appel, sans doublon au tick suivant', async () => {
    const now = new Date(2026, 9, 20, 10, 0, 0);
    const dueAt = new Date(now.getTime() - 60_000);
    const contactId = await insertContact('Relance Due SA');
    const itemId = await insertQueueItem(contactId);
    await claimItem(itemId);

    const started = await startSession(agent(), { queueItemId: itemId, now: new Date(now.getTime() - 10 * 60_000) });
    const ended = await endSession(agent(), started.session.id, {
      disposition: 'pas_decroche',
      nextStep: 'Rappeler le gérant',
      nextStepAt: dueAt,
      now,
    });

    // La date relue (TIMESTAMP sans fuseau) est la référence de la clé.
    const [sessionRow] = await db
      .select()
      .from(schema.callSessions)
      .where(eq(schema.callSessions.id, started.session.id));
    const retryIso = new Date(sessionRow.nextStepAt).toISOString();

    const first = await runCadenceScan({ now, config: openWindow });
    expect(first.requeued).toBeGreaterThanOrEqual(1);

    const callback = await notificationsFor('call.callback_due');
    const forAgent = callback.filter((row) => row.userId === agentA);
    expect(forAgent).toHaveLength(1);
    expect(forAgent[0]).toMatchObject({
      kind: 'call.callback_due',
      title: 'Relance à faire',
      link: '/phoning',
      severity: 'warn',
      dedupeKey: `callback:${ended.call.id}:${retryIso}`,
      userId: agentA,
    });
    expect(forAgent[0].body).toContain('Relance Due SA');

    // Deuxième tick : plus rien à reprogrammer, aucune notification en plus.
    const second = await runCadenceScan({ now, config: openWindow });
    expect(second.requeued).toBe(0);
    expect((await notificationsFor('call.callback_due')).filter((row) => row.userId === agentA)).toHaveLength(1);
  });

  it('notifie le SLA dépassé une seule fois, en critique', async () => {
    const now = new Date(2026, 9, 20, 10, 0, 0);
    const promisedAt = new Date(now.getTime() - 2 * 3_600_000);
    const contactId = await insertContact('SLA Dépassé SA');

    // Pas de fiche de file : le compte rendu existe, mais la cadence ne peut
    // pas le remettre en file. Seul le balayage SLA doit réagir.
    const started = await startSession(agent(), {
      contactId,
      now: new Date(now.getTime() - 3 * 3_600_000),
    });
    const ended = await endSession(agent(), started.session.id, {
      disposition: 'a_rappeler',
      nextStep: 'Rappeler — promesse client',
      nextStepAt: promisedAt,
      now: new Date(now.getTime() - 2 * 3_600_000 - 60_000),
    });

    const scan = await runCadenceScan({ now, config: openWindow });
    expect(scan.slaBreaches).toBe(1);

    const sla = (await notificationsFor('call.sla_breached')).filter((row) => row.userId === agentA);
    expect(sla).toHaveLength(1);
    expect(sla[0]).toMatchObject({
      kind: 'call.sla_breached',
      title: 'SLA de relance dépassé',
      link: '/phoning',
      severity: 'critical',
      dedupeKey: `sla:${ended.call.id}`,
      userId: agentA,
    });

    const replay = await runCadenceScan({ now, config: openWindow });
    expect(replay.slaBreaches).toBe(0);
    expect((await notificationsFor('call.sla_breached')).filter((row) => row.userId === agentA)).toHaveLength(1);
  });

  it('ne notifie que le propriétaire de l’appel', async () => {
    const rows = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.kind, 'call.callback_due'), eq(schema.notifications.userId, agentB)));
    expect(rows).toHaveLength(0);
  });
});
