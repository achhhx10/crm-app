import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * D20 / P07 — production et après-vente.
 *
 * Ce que ces tests figent :
 *   - un dossier naît uniquement d'une affaire SIGNÉE ;
 *   - le workflow est strictement linéaire : à faire → en cours → livré →
 *     maintenance, sans saut ni retour ;
 *   - chaque transition est une validation admin et laisse une trace ;
 *   - supprimer l'affaire ne détruit pas l'historique (snapshots + SET NULL).
 *
 * Base WASM jetable : aucune connexion à la production, aucun `.env` lu.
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

const PASSWORD = 'production-routes-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let adminId = 0;
let contactId = 0;
let signedDealId = 0;
let draftDealId = 0;
let productionCaseId = 0;

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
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
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  state.db = db;

  adminId = await insertUser('Admin Production', 'admin-production@test.ch', 'admin');
  await insertUser('Agent Production', 'agent-production@test.ch', 'agent');

  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Client Production', city: 'Genève' })
    .returning();
  contactId = contact.id;

  const [signed] = await db
    .insert(schema.deals)
    .values({
      contactId,
      amount: 2500,
      siteType: 'vitrine',
      status: 'signe',
      signedAt: new Date(),
      assignedTo: adminId,
    })
    .returning();
  signedDealId = signed.id;

  const [draft] = await db
    .insert(schema.deals)
    .values({
      contactId,
      amount: 900,
      siteType: 'vitrine',
      status: 'en_cours',
    })
    .returning();
  draftDealId = draft.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-production@test.ch');
  agentToken = await login('agent-production@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('D20/P07 — dossiers de production', () => {
  it('crée un dossier depuis une affaire signée et refuse les autres', async () => {
    const notSigned = await auth(request(app).post('/api/admin/production/cases')).send({
      dealId: draftDealId,
    });
    expect(notSigned.status).toBe(409);
    expect(notSigned.body.code).toBe('deal_not_signed');

    const created = await auth(request(app).post('/api/admin/production/cases')).send({
      dealId: signedDealId,
      note: 'Client prioritaire',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.case).toMatchObject({
      dealId: signedDealId,
      dealLabel: 'Client Production',
      dealAmount: 2500,
      status: 'a_faire',
      notes: 'Client prioritaire',
      assignedToName: 'Admin Production',
    });
    // Aucune colonne d'échéance n'existe : l'API n'invente pas de date.
    expect(created.body.case).not.toHaveProperty('dueAt');
    expect(created.body.case.transitions).toHaveLength(1);
    productionCaseId = created.body.case.id;

    const duplicate = await auth(request(app).post('/api/admin/production/cases')).send({
      dealId: signedDealId,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('production_case_exists');
  });

  it('liste les dossiers et les affaires signées éligibles, admin uniquement', async () => {
    const list = await auth(request(app).get('/api/admin/production/cases'));
    expect(list.status).toBe(200);
    expect(list.body.cases.map((row: any) => row.id)).toContain(productionCaseId);

    const eligible = await auth(request(app).get('/api/admin/production/eligible-deals'));
    expect(eligible.status).toBe(200);
    expect(eligible.body.deals.map((row: any) => row.id)).not.toContain(signedDealId);
    expect(eligible.body.deals.map((row: any) => row.id)).not.toContain(draftDealId);

    const agent = await auth(request(app).get('/api/admin/production/cases'), agentToken);
    expect(agent.status).toBe(403);
  });

  it('impose le workflow linéaire et trace chaque validation', async () => {
    const skip = await auth(
      request(app).post(`/api/admin/production/cases/${productionCaseId}/transition`),
    ).send({ toStatus: 'livre' });
    expect(skip.status).toBe(409);
    expect(skip.body.code).toBe('invalid_transition');

    const steps = [
      ['en_cours', 'Production démarrée'],
      ['livre', 'Contrôle final OK'],
      ['maintenance', 'Mise en maintenance'],
    ] as const;
    for (const [toStatus, note] of steps) {
      const res = await auth(
        request(app).post(`/api/admin/production/cases/${productionCaseId}/transition`),
      ).send({ toStatus, note });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.case.status).toBe(toStatus);
    }

    const terminal = await auth(
      request(app).post(`/api/admin/production/cases/${productionCaseId}/transition`),
    ).send({ toStatus: 'en_cours' });
    expect(terminal.status).toBe(409);
    expect(terminal.body.code).toBe('production_terminal');

    const detail = await auth(
      request(app).get(`/api/admin/production/cases/${productionCaseId}`),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.case.transitions).toHaveLength(4);
    expect(detail.body.case.transitions.map((t: any) => t.toStatus)).toEqual([
      'a_faire',
      'en_cours',
      'livre',
      'maintenance',
    ]);
    expect(detail.body.case.transitions[1].note).toBe('Production démarrée');
    expect(detail.body.case.assignedToName).toBe('Admin Production');
    expect(detail.body.case).not.toHaveProperty('dueAt');

    const audits = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'production_case'));
    expect(audits.map((row: any) => row.action)).toEqual(
      expect.arrayContaining(['create', 'transition']),
    );
  });

  it('conserve le dossier et ses snapshots après suppression de l’affaire', async () => {
    const removed = await auth(request(app).delete(`/api/deals/${signedDealId}`));
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);

    const detail = await auth(
      request(app).get(`/api/admin/production/cases/${productionCaseId}`),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.case.dealId).toBeNull();
    expect(detail.body.case.dealLabel).toBe('Client Production');
    expect(detail.body.case.dealAmount).toBe(2500);
    expect(detail.body.case.transitions).toHaveLength(4);
  });
});
