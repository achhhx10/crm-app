import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P1.2 — contrats HTTP des sessions d'appel.
 *
 * On exerce l'application Express RÉELLE avec PGlite (même montage que
 * tests/queue/queue.routes.test.ts) : codes, validation de la taxonomie,
 * suite obligatoire, idempotence de bout en bout et complétion de file.
 * Aucune base externe, aucun port ouvert.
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

const PASSWORD = 'calls-routes-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let agentId = 0;
let adminId = 0;
let contactId = 0;
let contactCancel = 0;
let campaignId = 0;

const auth = (req: request.Test, token = agentToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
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

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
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

  adminId = await insertUser('Admin Calls Routes', 'admin-calls@routes.test', 'admin');
  agentId = await insertUser('Agent Calls Routes', 'agent-calls@routes.test', 'agent');

  contactId = await insertContact('Routage Appel');
  contactCancel = await insertContact('Routage Annulation');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne HTTP appels', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-calls@routes.test');
  agentToken = await login('agent-calls@routes.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('P1.2 API — sessions d’appel', () => {
  it('refuse une requête sans jeton', async () => {
    const res = await request(app).post('/api/calls/sessions/start').send({ contactId });
    expect(res.status).toBe(401);
  });

  it('enchaîne start → connect → end, puis rejoue end sans doublon', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId,
      clientRef: 'http-call-1',
    });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body.session.state).toBe('dialing');
    const sessionId = start.body.session.id;

    // Rejeu du start : même session, 200.
    const replayStart = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId,
      clientRef: 'http-call-1',
    });
    expect(replayStart.status).toBe(200);
    expect(replayStart.body.session.id).toBe(sessionId);
    expect(replayStart.body.replayed).toBe(true);

    const connect = await auth(request(app).post(`/api/calls/sessions/${sessionId}/connect`));
    expect(connect.status).toBe(200);
    expect(connect.body.session.state).toBe('in_call');

    const end = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'pas_interesse',
      notes: 'Pas intéressé',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.session.state).toBe('ended');
    expect(end.body.session.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(end.body.call.result).toBe('pas_interesse');

    const replayEnd = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'pas_interesse',
      notes: 'Pas intéressé',
    });
    expect(replayEnd.status).toBe(200);
    expect(replayEnd.body.replayed).toBe(true);
    expect(replayEnd.body.call.id).toBe(end.body.call.id);

    const rows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.clientRef, 'http-call-1'));
    expect(rows).toHaveLength(1);
  });

  it('refuse une disposition hors taxonomie et une suite manquante', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
    });
    expect(start.status).toBe(201);
    const sessionId = start.body.session.id;

    const badDisposition = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'decroche',
    });
    expect(badDisposition.status).toBe(400);

    const missingNextStep = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'interesse',
    });
    expect(missingNextStep.status).toBe(400);
    expect(missingNextStep.body.code).toBe('next_step_required');

    const missingDate = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'a_rappeler',
      nextStep: 'Rappeler',
    });
    expect(missingDate.status).toBe(400);
    expect(missingDate.body.code).toBe('next_step_at_required');

    const cancel = await auth(request(app).post(`/api/calls/sessions/${sessionId}/cancel`)).send({
      reason: 'test',
    });
    expect(cancel.status).toBe(200);
    expect(cancel.body.session.state).toBe('ended');
  });

  it('termine la fiche de file à la fin de la session', async () => {
    const [item] = await db
      .insert(schema.queueItems)
      .values({
        campaignId,
        contactId,
        status: 'claimed',
        assignedTo: agentId,
        updatedAt: new Date(),
      })
      .returning();

    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      queueItemId: item.id,
    });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body.session.queueItemId).toBe(item.id);

    const end = await auth(request(app).post(`/api/calls/sessions/${start.body.session.id}/end`)).send({
      disposition: 'rdv_obtenu',
      nextStep: 'RDV jeudi 14 h',
      notes: 'Intéressé',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);

    const [after] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, item.id));
    expect(after.status).toBe('done');
    expect(after.lastOutcome).toBe('rdv_obtenu');
  });

  it('liste les sessions du commercial et permet à l’admin de filtrer', async () => {
    const mine = await auth(request(app).get('/api/calls/sessions'));
    expect(mine.status).toBe(200);
    expect(mine.body.sessions.length).toBeGreaterThan(0);
    expect(mine.body.sessions.every((session: any) => session.userId === agentId)).toBe(true);

    const filtered = await auth(
      request(app).get(`/api/calls/sessions?userId=${adminId}`),
      adminToken,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.sessions).toEqual([]);
  });

  it('ferme aussi la taxonomie du POST historique, en gardant decroche', async () => {
    const invalid = await auth(request(app).post('/api/calls')).send({
      contactId,
      result: 'valeur_libre',
    });
    expect(invalid.status).toBe(400);

    // `decroche` reste le vocabulaire mobile historique (migration 0004) : le
    // fermer casserait les comptes rendus déjà en file hors-ligne.
    const legacy = await auth(request(app).post('/api/calls')).send({
      contactId,
      result: 'decroche',
      duration: 30,
    });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);
    expect(legacy.body.result).toBe('decroche');
  });
});
