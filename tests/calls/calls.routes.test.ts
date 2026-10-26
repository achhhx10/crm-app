import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';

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
let contactPortfolio = 0;
let campaignId = 0;
let portfolioSessionId = 0;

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

  // Gate de formation (V2 lot 2) : sans N1, aucune session d'appel ne
  // démarre. L'agent de cette suite est un commercial en activité : il
  // reçoit la certification legacy (source 'legacy', comme la migration
  // 0013). Le gate n'est PAS affaibli pour un test.
  await certifyLegacyAgent(db, agentId);

  contactId = await insertContact('Routage Appel');
  contactCancel = await insertContact('Routage Annulation');
  // Fiche de PORTEFEUILLE : assignée à l'agent, AUCUN item de campagne.
  // C'est le cas que le poste d'appel doit savoir traiter de bout en bout.
  contactPortfolio = await insertContact('Menuiserie Portefeuille', { phone: '+41210000007' });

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
      // V2 E2.4 — la décision de prochaine action est OBLIGATOIRE : un appel
      // ne se termine jamais sans suite.
      nextStepMode: 'none',
      nextStepReason: 'Prospect déjà en relation avec un autre fournisseur.',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.session.state).toBe('ended');
    expect(end.body.session.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(end.body.call.result).toBe('pas_interesse');

    const replayEnd = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'pas_interesse',
      notes: 'Pas intéressé',
      nextStepMode: 'none',
      nextStepReason: 'Prospect déjà en relation avec un autre fournisseur.',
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
      nextStepMode: 'date',
      nextStepAt: '2030-01-15',
    });
    expect(missingNextStep.status).toBe(400);
    expect(missingNextStep.body.code).toBe('next_step_required');

    const missingDate = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'a_rappeler',
      nextStepMode: 'date',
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
      nextStepMode: 'date',
      nextStepAt: '2030-01-15',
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
      // Le POST historique reste accepté, mais il doit désormais porter une
      // décision de suite comme la fin de session.
      nextStepMode: 'none',
      nextStepReason: 'Compte rendu historique sans relance',
    });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);
    expect(legacy.body.result).toBe('decroche');
  });
});

/* ------------------------------------------------------------------ *
 * V2 E2.4 — la fiche de PORTEFEUILLE, de bout en bout
 * ------------------------------------------------------------------ */

describe('V2 E2.4 — fiche de portefeuille (assignée, hors campagne)', () => {
  it('la sert depuis la file, avec des identifiants synthétiques', async () => {
    const res = await auth(request(app).get(`/api/queue/next?contactId=${contactPortfolio}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    // Aucun item de campagne : les identifiants sont synthétiques.
    expect(res.body.item.id).toBe(0);
    expect(res.body.campaign.id).toBe(0);
    expect(res.body.claim.id).toBe(0);
    expect(res.body.contact.id).toBe(contactPortfolio);
  });

  it('démarre l’appel sur la fiche de portefeuille (sans item de file)', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactPortfolio,
      clientRef: 'http-portfolio-1',
    });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body.session).toMatchObject({
      state: 'dialing',
      contactId: contactPortfolio,
      queueItemId: null,
      campaignId: null,
    });
    portfolioSessionId = start.body.session.id;
  });

  it('enregistre la disposition ET la relance, puis compte dans les KPI du jour', async () => {
    const before = await auth(request(app).get('/api/me/kpis?period=today'));
    expect(before.status).toBe(200);

    const connect = await auth(request(app).post(`/api/calls/sessions/${portfolioSessionId}/connect`));
    expect(connect.status).toBe(200);

    const end = await auth(request(app).post(`/api/calls/sessions/${portfolioSessionId}/end`)).send({
      disposition: 'interesse',
      notes: 'Demande une proposition.',
      nextStepMode: 'date',
      nextStep: 'Envoyer une proposition commerciale',
      nextStepAt: '2030-02-03',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.session.state).toBe('ended');
    expect(end.body.call.result).toBe('interesse');
    // La suite ET la date de relance sont conservées sur l'appel.
    expect(end.body.call.nextStep).toBe('Envoyer une proposition commerciale');
    expect(end.body.call.nextStepAt).toBeTruthy();
    // Aucune fiche de file à compléter : la session n'en a pas.
    expect(end.body.call.queueItemId).toBeNull();
    expect(end.body.call.campaignId).toBeNull();

    // L'appel est bien celui de l'agent.
    const rows = await db
      .select()
      .from(schema.calls)
      .where(eq(schema.calls.clientRef, 'http-portfolio-1'));
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(agentId);
    expect(rows[0].queueItemId).toBeNull();

    // LE KPI DU JOUR : l'appel de portefeuille compte comme les autres.
    const after = await auth(request(app).get('/api/me/kpis?period=today'));
    expect(after.status).toBe(200);
    expect(after.body.calls).toBe(before.body.calls + 1);
    expect(after.body.conversations).toBe(before.body.conversations + 1);
  });
});

/* ------------------------------------------------------------------ *
 * V2 E2.4 — la décision de prochaine action
 * ------------------------------------------------------------------ */

describe('V2 E2.4 — décision de prochaine action', () => {
  it('refuse de terminer un appel sans décision, et garde la session active', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
      clientRef: 'http-mode-1',
    });
    expect(start.status).toBe(201);
    const sessionId = start.body.session.id;

    const noDecision = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'pas_decroche',
    });
    expect(noDecision.status).toBe(400);
    expect(noDecision.body.code).toBe('next_step_mode_required');

    // La session reste raccrochée : l'agent corrige sans perdre l'appel.
    const stillActive = await auth(request(app).get(`/api/calls/sessions/${sessionId}`));
    expect(stillActive.body.session.state).toBe('dialing');

    await auth(request(app).post(`/api/calls/sessions/${sessionId}/cancel`)).send({ reason: 'test' });
  });

  it('exige une justification quand l’agent choisit « pas de relance »', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
      clientRef: 'http-mode-2',
    });
    const sessionId = start.body.session.id;

    const noReason = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'refus',
      nextStepMode: 'none',
    });
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('next_step_reason_required');

    await auth(request(app).post(`/api/calls/sessions/${sessionId}/cancel`)).send({ reason: 'test' });
  });

  it('trace l’absence de relance justifiée sur l’appel, sans date', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
      clientRef: 'http-mode-3',
    });
    const sessionId = start.body.session.id;

    const end = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'refus',
      nextStepMode: 'none',
      nextStepReason: 'Opposition explicite : ne plus rappeler.',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    // La décision est AUDITÉE : elle se lit sur l'appel.
    expect(end.body.call.nextStep).toMatch(/pas de relance/i);
    expect(end.body.call.nextStep).toMatch(/opposition explicite/i);
    // Aucune relance n'est programmée.
    expect(end.body.call.nextStepAt).toBeNull();
  });

  it('refuse « pas de relance » pour « À rappeler » : la promesse exige une date', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
      clientRef: 'http-mode-4',
    });
    const sessionId = start.body.session.id;

    const end = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'a_rappeler',
      nextStepMode: 'none',
      nextStepReason: 'Finalement pas besoin.',
    });
    expect(end.status).toBe(400);
    expect(end.body.code).toBe('next_step_at_required');

    await auth(request(app).post(`/api/calls/sessions/${sessionId}/cancel`)).send({ reason: 'test' });
  });

  it('programme la relance quand l’agent choisit « relancer plus tard »', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
      clientRef: 'http-mode-5',
    });
    const sessionId = start.body.session.id;

    const end = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'pas_decroche',
      nextStepMode: 'later',
      nextStep: 'Rappeler — non décroché',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.call.nextStep).toBe('Rappeler — non décroché');
    // La cadence programme la relance : une date est calculée par le serveur.
    expect(end.body.call.nextStepAt).toBeTruthy();
  });

  it('conserve la date de relance choisie sur l’appel', async () => {
    const start = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactCancel,
      clientRef: 'http-mode-6',
    });
    const sessionId = start.body.session.id;

    const end = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'a_rappeler',
      nextStepMode: 'date',
      nextStep: 'Rappeler le prospect',
      nextStepAt: '2030-03-04',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.call.nextStep).toBe('Rappeler le prospect');
    expect(new Date(end.body.call.nextStepAt).getUTCFullYear()).toBe(2030);
  });
});
