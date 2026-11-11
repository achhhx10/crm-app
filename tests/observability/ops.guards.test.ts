import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { generateToken } from '../../server/utils/jwt.js';

/**
 * SM5 — gardes de cycle de vie des états ops.
 *
 * Les CHECK de la migration 0054 ferment le vocabulaire ; ces tests prouvent
 * que les ROUTES refusent les transitions invalides avec un code exploitable,
 * qu'un rejeu est idempotent, et que chaque transition réelle écrit une ligne
 * d'audit unique.
 *
 *   meetings        planifie -> honore | annule | manque ; terminal non rouvrable
 *   admin_requests  open -> answered -> closed ; closed non réouvrable
 *   alerts          open -> acked (une fois) ; closed (RGPD) non acquittable
 *
 * L'Express réel est monté sur PGlite : aucune base externe, aucun port.
 */

const dbState = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = dbState.db;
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

import adminRoutes from '../../server/routes/admin.js';
import loopRoutes from '../../server/routes/loop.js';
import meRoutes from '../../server/routes/me.js';

let app: any;
let pg: PGlite;
let db: any;
let adminId = 0;
let agentId = 0;
let adminToken = '';
let agentToken = '';

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function auditCount(entity: string, entityId: number): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS n
      FROM audit_log
     WHERE entity = ${entity} AND entity_id = ${entityId} AND action = 'transition'
  `);
  return Number((result as { rows?: Array<{ n: number | string }> }).rows?.[0]?.n ?? 0);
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
  dbState.db = db;

  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin Ops', email: 'admin-ops@guards.test', password: 'x', role: 'admin' })
    .returning({ id: schema.users.id });
  const [agent] = await db
    .insert(schema.users)
    .values({ name: 'Agent Ops', email: 'agent-ops@guards.test', password: 'x', role: 'agent' })
    .returning({ id: schema.users.id });
  adminId = admin.id;
  agentId = agent.id;

  adminToken = generateToken({ userId: adminId, email: 'admin-ops@guards.test', role: 'admin' });
  agentToken = generateToken({ userId: agentId, email: 'agent-ops@guards.test', role: 'agent' });

  app = express();
  app.use(express.json());
  app.use('/api/me', meRoutes);
  app.use('/api', adminRoutes);
  app.use('/api', loopRoutes);
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await db.execute(sql`DELETE FROM audit_log`);
  await db.execute(sql`DELETE FROM activity_events`);
  await db.execute(sql`DELETE FROM meetings`);
  await db.execute(sql`DELETE FROM admin_requests`);
  await db.execute(sql`DELETE FROM alerts`);
});

describe('rendez-vous', () => {
  async function insertMeeting(status = 'planifie'): Promise<number> {
    const [row] = await db
      .insert(schema.meetings)
      .values({ contactId: null, userId: agentId, at: new Date(), status })
      .returning({ id: schema.meetings.id });
    return row.id;
  }

  it('planifie -> honore, rejeu idempotent, terminal non rouvrable', async () => {
    const id = await insertMeeting();

    const first = await auth(
      request(app).put(`/api/me/meetings/${id}`).send({ status: 'honore' }),
      agentToken,
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.status).toBe('honore');
    expect(await auditCount('meeting', id)).toBe(1);

    const replay = await auth(
      request(app).put(`/api/me/meetings/${id}`).send({ status: 'honore' }),
      agentToken,
    );
    expect(replay.status).toBe(200);
    expect(await auditCount('meeting', id)).toBe(1);

    for (const target of ['planifie', 'annule', 'manque']) {
      const refused = await auth(
        request(app).put(`/api/me/meetings/${id}`).send({ status: target }),
        agentToken,
      );
      expect(refused.status, `transition honore -> ${target}`).toBe(409);
      expect(refused.body.code).toBe('invalid_transition');
      expect(refused.body.current).toBe('honore');
    }
    expect(await auditCount('meeting', id)).toBe(1);
  });

  it('refuse un statut inconnu avant toute écriture', async () => {
    const id = await insertMeeting();
    const res = await auth(
      request(app).put(`/api/me/meetings/${id}`).send({ status: 'termine' }),
      agentToken,
    );
    expect(res.status).toBe(400);
    expect(await auditCount('meeting', id)).toBe(0);
  });
});

describe('demandes admin', () => {
  async function insertRequest(): Promise<number> {
    const [row] = await db
      .insert(schema.adminRequests)
      .values({ requestedBy: agentId, reasonCode: 'autre', message: 'Besoin', status: 'open' })
      .returning({ id: schema.adminRequests.id });
    return row.id;
  }

  it('open -> answered -> closed, sans ré-answer ni réouverture', async () => {
    const id = await insertRequest();

    const answered = await auth(
      request(app).post(`/api/requests/${id}/answer`).send({ answer: 'Voici la réponse' }),
    );
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.status).toBe('answered');
    expect(await auditCount('admin_request', id)).toBe(1);

    const again = await auth(
      request(app).post(`/api/requests/${id}/answer`).send({ answer: 'Une autre' }),
    );
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('already_answered');
    expect(await auditCount('admin_request', id)).toBe(1);

    const closed = await auth(request(app).post(`/api/requests/${id}/close`));
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
    expect(await auditCount('admin_request', id)).toBe(2);

    const afterClose = await auth(
      request(app).post(`/api/requests/${id}/answer`).send({ answer: 'Trop tard' }),
    );
    expect(afterClose.status).toBe(409);
    expect(afterClose.body.code).toBe('request_closed');

    // Re-clore est idempotent : pas de second audit.
    const replay = await auth(request(app).post(`/api/requests/${id}/close`));
    expect(replay.status).toBe(200);
    expect(await auditCount('admin_request', id)).toBe(2);
  });

  it('peut clôturer une demande ouverte sans réponse (annulation admin)', async () => {
    const id = await insertRequest();
    const res = await auth(request(app).post(`/api/requests/${id}/close`));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('closed');
    expect(await auditCount('admin_request', id)).toBe(1);
  });
});

describe('alertes', () => {
  async function insertAlert(status = 'open'): Promise<number> {
    const [row] = await db
      .insert(schema.alerts)
      .values({ ruleCode: 'test_alert', summary: 'Alerte test', status })
      .returning({ id: schema.alerts.id });
    return row.id;
  }

  it('acquitte une seule fois : auteur et instant du premier ack conservés', async () => {
    const id = await insertAlert();

    const first = await auth(request(app).post(`/api/admin/alerts/${id}/ack`));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.status).toBe('acked');
    expect(first.body.ackedBy).toBe(adminId);
    expect(await auditCount('alert', id)).toBe(1);

    const replay = await auth(request(app).post(`/api/admin/alerts/${id}/ack`));
    expect(replay.status).toBe(200);
    expect(replay.body.ackedAt).toBe(first.body.ackedAt);
    expect(replay.body.ackedBy).toBe(adminId);
    expect(await auditCount('alert', id)).toBe(1);
  });

  it('refuse d’acquitter une alerte clôturée (prospect anonymisé)', async () => {
    const id = await insertAlert('closed');
    const res = await auth(request(app).post(`/api/admin/alerts/${id}/ack`));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('alert_closed');
    expect(await auditCount('alert', id)).toBe(0);
  });
});
