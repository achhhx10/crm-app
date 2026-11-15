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
 * DEMANDES DE DÉMONSTRATION — SERVICE + ROUTES SUR PGlite.
 *
 * Ce que ces tests figent :
 *   - la création est idempotente par prospect (une seule demande active) ;
 *   - un agent sans accès au prospect reçoit 404 (jamais 403 : pas d'énumération) ;
 *   - l'admin peut tout, le demandeur ne peut qu'annuler une demande non commencée ;
 *   - les transitions terminales ne se rouvrent pas ;
 *   - l'index unique partiel refuse un doublon même hors service ;
 *   - les effets de bord réels sont écrits : audit, notification admin, SSE persisté.
 *
 * L'Express réel est monté sur une base WASM jetable : aucune base externe.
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

import demosRoutes from '../../server/routes/demos.js';
import loopRoutes from '../../server/routes/loop.js';

const MIGRATION_TIMEOUT = 120_000;

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let disabledAdminId = 0;
let agentAId = 0;
let agentBId = 0;
let adminToken = '';
let agentAToken = '';
let agentBToken = '';

let contactA = 0;
let contactB = 0;
let archivedContact = 0;

const auth = (req: request.Test, token = agentAToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function countRows(table: string, where = 'TRUE'): Promise<number> {
  const result = await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`));
  return Number(result.rows?.[0]?.n ?? 0);
}

async function insertContact(overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Prospect démo', ...overrides })
    .returning({ id: schema.contacts.id });
  return row.id;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  dbState.db = db;

  const insertUser = async (name: string, email: string, role: string, disabled = false) => {
    const [row] = await db
      .insert(schema.users)
      .values({
        name,
        email,
        password: 'not-used',
        role,
        disabledAt: disabled ? new Date() : null,
      })
      .returning({ id: schema.users.id });
    return row.id;
  };

  adminId = await insertUser('Admin Démos', 'admin-demos@test.ch', 'admin');
  disabledAdminId = await insertUser('Admin Coupé', 'admin-off-demos@test.ch', 'admin', true);
  agentAId = await insertUser('Agent A', 'agent-a-demos@test.ch', 'agent');
  agentBId = await insertUser('Agent B', 'agent-b-demos@test.ch', 'agent');

  adminToken = generateToken({ userId: adminId, email: 'admin-demos@test.ch', role: 'admin' });
  agentAToken = generateToken({ userId: agentAId, email: 'agent-a-demos@test.ch', role: 'agent' });
  agentBToken = generateToken({ userId: agentBId, email: 'agent-b-demos@test.ch', role: 'agent' });

  contactA = await insertContact({ businessName: 'Boulangerie A', assignedTo: agentAId });
  contactB = await insertContact({ businessName: 'Boulangerie B', assignedTo: agentBId });
  archivedContact = await insertContact({
    businessName: 'Boulangerie archivée',
    assignedTo: agentAId,
    archivedAt: new Date(),
  });

  app = express();
  app.use(express.json());
  app.use('/api/demos', demosRoutes);
  app.use('/api', loopRoutes);
}, MIGRATION_TIMEOUT);

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await db.execute(sql`DELETE FROM demo_requests`);
  await db.execute(sql`DELETE FROM audit_log`);
  await db.execute(sql`DELETE FROM activity_events`);
  await db.execute(sql`DELETE FROM notifications`);
  await db.execute(sql`DELETE FROM admin_requests`);
});

describe('création d’une demande de démo', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée la demande, rend la note et notifie les admins actifs', async () => {
    const res = await auth(request(app).post('/api/demos')).send({
      contactId: contactA,
      note: '  Démo de la plateforme, focus facturation  ',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect(res.body.request).toMatchObject({
      contactId: contactA,
      contactName: 'Boulangerie A',
      requestedBy: agentAId,
      requestedByName: 'Agent A',
      note: 'Démo de la plateforme, focus facturation',
      status: 'requested',
      handledBy: null,
    });
    expect(res.body.request.id).toBeGreaterThan(0);

    // Audit de création.
    expect(
      await countRows('audit_log', `entity = 'demo_request' AND action = 'request'`),
    ).toBe(1);

    // Notification : admins ACTIFS uniquement.
    const notifications = await db
      .select()
      .from(schema.notifications)
      .where(sql`kind = 'demo.requested'`);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].userId).toBe(adminId);
    expect(notifications[0].severity).toBe('warn');
    expect(notifications[0].title).toBe('Démo à préparer — Boulangerie A');
    expect(notifications[0].body).toBe('Démo de la plateforme, focus facturation');
    expect(notifications[0].link).toBe(`/admin/live?demo=${res.body.request.id}`);
    expect(
      await countRows('notifications', `user_id = ${disabledAdminId}`),
    ).toBe(0);

    // Événement SSE persisté (source de vérité du fil temps réel).
    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(sql`kind = 'demo.requested'`);
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      demoId: res.body.request.id,
      contactId: contactA,
      status: 'requested',
    });

    // La fiche prospect expose la demande courante.
    const byContact = await auth(request(app).get(`/api/demos/contact/${contactA}`));
    expect(byContact.status).toBe(200);
    expect(byContact.body.request.id).toBe(res.body.request.id);

    // File admin.
    const list = await auth(request(app).get('/api/demos?status=active'), adminToken);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.requests).toHaveLength(1);
    expect(list.body.requests[0]).toMatchObject({
      contactName: 'Boulangerie A',
      requestedByName: 'Agent A',
      handledByName: null,
    });

    // Un agent n'a pas accès à la file globale.
    const forbidden = await auth(request(app).get('/api/demos'));
    expect(forbidden.status).toBe(403);
  });

  it('rejoue la demande active au lieu de créer un doublon', async () => {
    const first = await auth(request(app).post('/api/demos')).send({
      contactId: contactA,
      note: 'Première',
    });
    expect(first.status).toBe(201);

    const replay = await auth(request(app).post('/api/demos')).send({
      contactId: contactA,
      note: 'Deuxième',
    });
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.request.id).toBe(first.body.request.id);
    expect(replay.body.request.note).toBe('Première');

    expect(await countRows('demo_requests')).toBe(1);
    expect(await countRows('audit_log', `action = 'request'`)).toBe(1);
    expect(await countRows('notifications', `kind = 'demo.requested'`)).toBe(1);
    expect(await countRows('activity_events', `kind = 'demo.requested'`)).toBe(1);
  });

  it('refuse une fiche inaccessible (404) et une fiche archivée (409)', async () => {
    const denied = await auth(request(app).post('/api/demos')).send({ contactId: contactB });
    expect(denied.status).toBe(404);
    expect(await countRows('demo_requests')).toBe(0);

    const archived = await auth(request(app).post('/api/demos')).send({
      contactId: archivedContact,
    });
    expect(archived.status).toBe(409);
    expect(archived.body.code).toBe('contact_archived');

    // L'admin n'est pas limité au portefeuille du rep.
    const adminOnB = await auth(
      request(app).post('/api/demos').send({ contactId: contactB }),
      adminToken,
    );
    expect(adminOnB.status, JSON.stringify(adminOnB.body)).toBe(201);
  });
});

describe('transitions de démo', { timeout: MIGRATION_TIMEOUT }, () => {
  async function createDemo(token = agentAToken): Promise<number> {
    const res = await auth(request(app).post('/api/demos').send({ contactId: contactA }), token);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.request.id as number;
  }

  it('le demandeur annule une demande encore à l’état requested', async () => {
    const id = await createDemo();

    const res = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'cancel' }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.request.status).toBe('cancelled');
    expect(res.body.request.cancelledAt).not.toBeNull();
    expect(res.body.request.handledBy).toBe(agentAId);

    // Terminal : plus rien n'est possible.
    const again = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'start' }),
      adminToken,
    );
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('demo_invalid_transition');
    expect(again.body.current).toBe('cancelled');
    expect(again.body.allowedEvents).toEqual([]);

    // Une annulation laisse le champ libre à une nouvelle demande.
    const next = await createDemo();
    expect(next).not.toBe(id);
  });

  it('seul l’admin fait avancer la démo ; l’agent est refusé hors annulation initiale', async () => {
    const id = await createDemo();

    const agentStart = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'start' }),
    );
    expect(agentStart.status).toBe(403);
    expect(agentStart.body.code).toBe('demo_forbidden');

    const started = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'start' }),
      adminToken,
    );
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.request.status).toBe('preparing');
    expect(started.body.request.startedAt).not.toBeNull();

    // Une fois la préparation commencée, le demandeur ne peut plus annuler.
    const agentCancel = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'cancel' }),
    );
    expect(agentCancel.status).toBe(403);
    expect(agentCancel.body.code).toBe('demo_forbidden');

    const ready = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'ready' }),
      adminToken,
    );
    expect(ready.status).toBe(200);
    expect(ready.body.request.status).toBe('ready');
    expect(ready.body.request.readyAt).not.toBeNull();

    // Le demandeur est notifié quand la démo devient prête.
    const requesterNotifs = await db
      .select()
      .from(schema.notifications)
      .where(sql`kind = 'demo.ready'`);
    expect(requesterNotifs).toHaveLength(1);
    expect(requesterNotifs[0].userId).toBe(agentAId);

    const done = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'done', expectedFrom: 'ready' }),
      adminToken,
    );
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.request.status).toBe('done');
    expect(done.body.request.doneAt).not.toBeNull();

    // `done` est terminal.
    const reopen = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({ event: 'cancel' }),
      adminToken,
    );
    expect(reopen.status).toBe(409);
    expect(reopen.body.allowedEvents).toEqual([]);

    // Événements SSE : une ligne par transition réelle.
    expect(await countRows('activity_events', `kind = 'demo.updated'`)).toBe(3);
    // Audit : une ligne par transition réelle.
    expect(await countRows('audit_log', `action = 'transition'`)).toBe(3);
  });

  it('refuse un expectedFrom périmé et une demande inconnue', async () => {
    const id = await createDemo();
    const stale = await auth(
      request(app).post(`/api/demos/${id}/transitions`).send({
        event: 'start',
        expectedFrom: 'preparing',
      }),
      adminToken,
    );
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('demo_invalid_transition');

    const missing = await auth(
      request(app).post('/api/demos/999999/transitions').send({ event: 'start' }),
      adminToken,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('demo_not_found');
  });
});

describe('intégrité en base', { timeout: MIGRATION_TIMEOUT }, () => {
  it('refuse un second enregistrement actif pour le même prospect', async () => {
    await db.insert(schema.demoRequests).values({ contactId: contactA, status: 'requested' });
    await expect(
      db.insert(schema.demoRequests).values({ contactId: contactA, status: 'preparing' }),
    ).rejects.toThrow(/demo_requests_active_contact_uq|duplicate key/i);

    // Les états terminaux ne sont pas contraints par l'index partiel.
    await db.insert(schema.demoRequests).values({ contactId: contactB, status: 'cancelled' });
    await expect(
      db.insert(schema.demoRequests).values({ contactId: contactB, status: 'requested' }),
    ).resolves.toBeDefined();
  });
});

describe('signalement de bug avec contexte', { timeout: MIGRATION_TIMEOUT }, () => {
  it('stocke le contexte, l’audite et notifie avec un titre dédié', async () => {
    const res = await auth(request(app).post('/api/requests')).send({
      contactId: contactA,
      reasonCode: 'bug_report',
      message: 'Écran blanc après le clic sur Enregistrer',
      context: {
        page: `/contacts/${contactA}`,
        role: 'agent',
        appVersion: '1.4.2',
        userAgent: 'Mozilla/5.0 (test)',
        contactId: contactA,
        callSessionId: null,
      },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.reasonCode).toBe('bug_report');
    expect(res.body.context).toMatchObject({
      page: `/contacts/${contactA}`,
      role: 'agent',
      appVersion: '1.4.2',
      userAgent: 'Mozilla/5.0 (test)',
      contactId: contactA,
    });

    const [stored] = await db
      .select()
      .from(schema.adminRequests)
      .where(sql`id = ${res.body.id}`);
    expect(stored.context).toMatchObject({ appVersion: '1.4.2', role: 'agent' });

    // Audit de création (entité admin_request, action create).
    expect(
      await countRows('audit_log', `entity = 'admin_request' AND action = 'create'`),
    ).toBe(1);

    const [notification] = await db
      .select()
      .from(schema.notifications)
      .where(sql`kind = 'request.opened'`);
    expect(notification.title).toBe('Problème signalé — Bug / anomalie');

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(sql`kind = 'request.opened'`);
    expect(event.payload).toMatchObject({
      requestId: res.body.id,
      reasonCode: 'bug_report',
    });

    // La console admin relit le contexte dans la liste des demandes.
    const list = await auth(request(app).get('/api/requests?status=all'), adminToken);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const row = list.body.requests.find((entry: any) => entry.id === res.body.id);
    expect(row.context).toMatchObject({
      page: `/contacts/${contactA}`,
      appVersion: '1.4.2',
      role: 'agent',
    });
  });

  it('exige un message suffisamment précis pour un bug', async () => {
    const res = await auth(request(app).post('/api/requests')).send({
      reasonCode: 'bug_report',
      message: 'bug',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('message_required');
    expect(await countRows('admin_requests')).toBe(0);
  });

  it('refuse un contexte surdimensionné ou une clé inconnue', async () => {
    const tooLong = await auth(request(app).post('/api/requests')).send({
      reasonCode: 'bug_report',
      message: 'Un vrai message de bug',
      context: { userAgent: 'x'.repeat(301) },
    });
    expect(tooLong.status).toBe(400);

    const unknownKey = await auth(request(app).post('/api/requests')).send({
      reasonCode: 'bug_report',
      message: 'Un vrai message de bug',
      context: { token: 'secret' },
    });
    expect(unknownKey.status).toBe(400);
    expect(await countRows('admin_requests')).toBe(0);
  });
});
