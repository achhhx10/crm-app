import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * SESSION DE PROSPECTION — parcours serveur complet.
 *
 * Le navigateur ne calcule aucun compteur : on vérifie ici que la session
 * survit aux appels, que pause/reprise sont idempotentes et que le débrief est
 * dérivé des `call_sessions` terminées.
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

const PASSWORD = 'prospecting-session-password';

let app: any;
let pg: PGlite;
let db: any;
let agentToken = '';
let otherToken = '';
let agentId = 0;
let contactId = 0;
let sessionId = 0;

const auth = (req: request.Test, token = agentToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role: 'agent' })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function insertEndedCall(input: {
  disposition: string;
  connected: boolean;
  nextStep?: string | null;
  nextStepAt?: Date | null;
}): Promise<void> {
  const now = new Date();
  await db.insert(schema.callSessions).values({
    contactId,
    userId: agentId,
    state: 'ended',
    startedAt: new Date(now.getTime() - 90_000),
    connectedAt: input.connected ? new Date(now.getTime() - 60_000) : null,
    endedAt: now,
    durationSeconds: input.connected ? 60 : 0,
    disposition: input.disposition,
    nextStep: input.nextStep ?? null,
    nextStepAt: input.nextStepAt ?? null,
  });
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sql: string, params?: readonly unknown[]) =>
        pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql: string) => pg.exec(sql),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  agentId = await insertUser('Agent Session', 'agent-session@test.ch');
  await insertUser('Agent Autre', 'agent-autre-session@test.ch');
  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Boulangerie Session', phone: '+41210000999', assignedTo: agentId })
    .returning();
  contactId = contact.id as number;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  agentToken = await login('agent-session@test.ch');
  otherToken = await login('agent-autre-session@test.ch');
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

describe('Lot 2 — session de prospection', () => {
  it('renvoie null avant la première session', async () => {
    const res = await auth(request(app).get('/api/me/prospecting-sessions/current'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ session: null, stats: null, coaching: [], lastObjectives: null });
  });

  it('démarre une session avec objectif, de façon idempotente', async () => {
    const started = await auth(request(app).post('/api/me/prospecting-sessions/start')).send({
      objectiveCalls: 5,
      objectiveRdv: 1,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.session).toMatchObject({
      userId: agentId,
      status: 'active',
      objectiveCalls: 5,
      objectiveRdv: 1,
      pausedSeconds: 0,
      endedAt: null,
    });
    expect(started.body.stats).toMatchObject({ calls: 0, connected: 0, rdv: 0 });
    sessionId = started.body.session.id;

    const replay = await auth(request(app).post('/api/me/prospecting-sessions/start')).send({
      objectiveCalls: 99,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.session.id).toBe(sessionId);
    // Une session ouverte n'est jamais écrasée par un second démarrage.
    expect(replay.body.session.objectiveCalls).toBe(5);
  });

  it('ajuste les objectifs d’une session ouverte', async () => {
    const res = await auth(
      request(app).patch(`/api/me/prospecting-sessions/${sessionId}/objectives`),
    ).send({ objectiveCalls: 8, objectiveRdv: 3 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.session).toMatchObject({ objectiveCalls: 8, objectiveRdv: 3 });
    expect(res.body.stats.calls).toBe(0);
  });

  it('mémorise les fiches écartées pour survivre au F5', async () => {
    const skipped = await auth(
      request(app).post(`/api/me/prospecting-sessions/${sessionId}/skip`),
    ).send({ contactId, reason: 'missing_phone' });
    expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
    expect(skipped.body.session.skippedContacts).toEqual([
      expect.objectContaining({ contactId, reason: 'missing_phone' }),
    ]);

    const replay = await auth(
      request(app).post(`/api/me/prospecting-sessions/${sessionId}/skip`),
    ).send({ contactId, reason: 'missing_phone' });
    expect(replay.status).toBe(200);
    expect(replay.body.session.skippedContacts).toHaveLength(1);
  });

  it('met la session en pause puis la reprend, sans doublon', async () => {
    const paused = await auth(
      request(app).post(`/api/me/prospecting-sessions/${sessionId}/pause`),
    );
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(paused.body.session.status).toBe('paused');
    expect(paused.body.session.pausedAt).toBeTruthy();

    const pauseReplay = await auth(
      request(app).post(`/api/me/prospecting-sessions/${sessionId}/pause`),
    );
    expect(pauseReplay.body.replayed).toBe(true);

    const resumed = await auth(
      request(app).post(`/api/me/prospecting-sessions/${sessionId}/resume`),
    );
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.session.status).toBe('active');
    expect(resumed.body.session.pausedAt).toBeNull();
    expect(resumed.body.session.pausedSeconds).toBeGreaterThanOrEqual(0);
  });

  it('calcule les compteurs depuis les sessions d’appel terminées', async () => {
    await insertEndedCall({
      disposition: 'pas_decroche',
      connected: false,
    });
    await insertEndedCall({
      disposition: 'interesse',
      connected: true,
      nextStep: 'Envoyer le devis',
    });
    await insertEndedCall({
      disposition: 'rdv_obtenu',
      connected: true,
      nextStep: 'RDV jeudi',
      nextStepAt: new Date(Date.now() + 86_400_000),
    });

    const current = await auth(request(app).get('/api/me/prospecting-sessions/current'));
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body.session.id).toBe(sessionId);
    expect(current.body.stats).toMatchObject({
      calls: 3,
      connected: 2,
      rdv: 1,
      followUps: 2,
    });
    expect(current.body.stats.connectedRate).toBeCloseTo(2 / 3, 5);
    expect(current.body.stats.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(current.body.coaching)).toBe(true);
    expect(current.body.coaching.length).toBeGreaterThanOrEqual(2);
  });

  it('termine la session et renvoie un débrief stable', async () => {
    const ended = await auth(request(app).post(`/api/me/prospecting-sessions/${sessionId}/end`));
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.session.status).toBe('ended');
    expect(ended.body.session.endedAt).toBeTruthy();
    expect(ended.body.stats).toMatchObject({ calls: 3, connected: 2, rdv: 1, followUps: 2 });
    expect(ended.body.coaching.length).toBeGreaterThanOrEqual(2);
    expect(ended.body.coaching.length).toBeLessThanOrEqual(3);

    const current = await auth(request(app).get('/api/me/prospecting-sessions/current'));
    expect(current.body).toMatchObject({
      session: null,
      stats: null,
      coaching: [],
      lastObjectives: { objectiveCalls: 8, objectiveRdv: 3 },
    });

    const replay = await auth(request(app).post(`/api/me/prospecting-sessions/${sessionId}/end`));
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.stats).toMatchObject({ calls: 3, rdv: 1 });

    const debrief = await auth(
      request(app).get(`/api/me/prospecting-sessions/${sessionId}/debrief`),
    );
    expect(debrief.status, JSON.stringify(debrief.body)).toBe(200);
    expect(debrief.body.session.id).toBe(sessionId);
    expect(debrief.body.coaching).toEqual(ended.body.coaching);
  });

  it('expose l’historique des débriefs', async () => {
    const history = await auth(request(app).get('/api/me/prospecting-sessions/history?limit=5'));
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect(history.body.sessions).toHaveLength(1);
    expect(history.body.sessions[0].session.id).toBe(sessionId);
    expect(history.body.sessions[0].stats).toMatchObject({ calls: 3, rdv: 1 });
    expect(history.body.sessions[0].coaching.length).toBeGreaterThanOrEqual(2);
  });

  it('ouvre une nouvelle session après la précédente', async () => {
    const next = await auth(request(app).post('/api/me/prospecting-sessions/start')).send({});
    expect(next.status, JSON.stringify(next.body)).toBe(201);
    expect(next.body.session.id).not.toBe(sessionId);
    expect(next.body.session.objectiveCalls).toBe(15);
    expect(next.body.session.objectiveRdv).toBe(2);
    sessionId = next.body.session.id;
  });

  it('clôture une session abandonnée depuis plus de 12 h', async () => {
    await db
      .update(schema.prospectingSessions)
      .set({ startedAt: new Date(Date.now() - 13 * 3_600_000) })
      .where(eq(schema.prospectingSessions.id, sessionId));

    const current = await auth(request(app).get('/api/me/prospecting-sessions/current'));
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body.session).toBeNull();

    const [row] = await db
      .select()
      .from(schema.prospectingSessions)
      .where(eq(schema.prospectingSessions.id, sessionId));
    expect(row.status).toBe('ended');
    expect(row.endedAt).toBeTruthy();
  });

  it('isole les sessions entre agents', async () => {
    const foreign = await auth(
      request(app).post(`/api/me/prospecting-sessions/${sessionId}/pause`),
      otherToken,
    );
    expect(foreign.status).toBe(404);

    const foreignDebrief = await auth(
      request(app).get(`/api/me/prospecting-sessions/${sessionId}/debrief`),
      otherToken,
    );
    expect(foreignDebrief.status).toBe(404);

    const otherCurrent = await auth(
      request(app).get('/api/me/prospecting-sessions/current'),
      otherToken,
    );
    expect(otherCurrent.body).toMatchObject({ session: null, stats: null, coaching: [] });
  });
});
