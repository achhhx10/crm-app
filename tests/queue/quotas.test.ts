import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgents } from '../helpers/training.js';

/**
 * QUOTAS — ENREGISTREMENT DIRECT D'UN APPEL (`POST /api/calls`).
 *
 * Le claim de file appliquait déjà `agent_quotas.daily_calls`/`daily_rdv` dans
 * son `WHERE`. L'enregistrement direct, lui, écrivait sans contrôle : un agent
 * pouvait dépasser son plafond en saisissant ses appels à la main.
 *
 * Ces tests exercent l'API Express RÉELLE sur PGlite (aucun port, aucune base
 * externe) et vérifient le contrat HTTP :
 *   - sous le quota → 200 et la ligne est écrite ;
 *   - au quota → 403 `{ code: 'quota_calls' }`, AUCUNE ligne ;
 *   - admin exempté, manager soumis à ses quotas ;
 *   - aucune fuite entre agents ;
 *   - un rejeu `clientRef` n'est ni bloqué ni compté deux fois ;
 *   - `daily_rdv` ne bloque que les `rdv_obtenu` ;
 *   - les appels de la veille (jour civil Zurich) ne comptent pas.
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

const PASSWORD = 'quotas-routes-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let agentUnderQuota = 0;
let agentAtQuota = 0;
let agentOther = 0;
let agentReplay = 0;
let agentRdv = 0;
let agentOldCall = 0;
let managerBlocked = 0;
let managerUnder = 0;

let contactA = 0;
let contactB = 0;

const tokens: Record<string, string> = {};

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      googleRating: 4.5,
      googleReviews: 30,
    })
    .returning();
  return row.id as number;
}

async function insertQuota(
  userId: number,
  quota: { dailyCalls?: number | null; dailyRdv?: number | null; maxConcurrent?: number | null },
): Promise<void> {
  await db.insert(schema.agentQuotas).values({
    userId,
    dailyCalls: quota.dailyCalls ?? null,
    dailyRdv: quota.dailyRdv ?? null,
    maxConcurrent: quota.maxConcurrent ?? null,
  });
}

async function insertCall(userId: number, result = 'pas_decroche', date?: Date): Promise<void> {
  await db.insert(schema.calls).values({
    userId,
    contactId: contactA,
    result,
    ...(date ? { date } : {}),
  });
}

async function countCalls(userId: number): Promise<number> {
  const rows = await db
    .select({ id: schema.calls.id })
    .from(schema.calls)
    .where(eq(schema.calls.userId, userId));
  return rows.length;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

function logCall(token: string, body: Record<string, unknown>) {
  return auth(request(app).post('/api/calls'), token).send(body);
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

  adminId = await insertUser('Admin Quotas', 'admin-quotas@test.ch', 'admin');
  agentUnderQuota = await insertUser('Agent Sous Quota', 'agent-under-quota@test.ch', 'agent');
  agentAtQuota = await insertUser('Agent Au Quota', 'agent-at-quota@test.ch', 'agent');
  agentOther = await insertUser('Agent Autre', 'agent-other-quota@test.ch', 'agent');
  agentReplay = await insertUser('Agent Rejeu', 'agent-replay-quota@test.ch', 'agent');
  agentRdv = await insertUser('Agent RDV', 'agent-rdv-quota@test.ch', 'agent');
  agentOldCall = await insertUser('Agent Veille', 'agent-old-call-quota@test.ch', 'agent');
  managerBlocked = await insertUser('Manager Bloqué', 'manager-blocked-quota@test.ch', 'manager');
  managerUnder = await insertUser('Manager Sous Quota', 'manager-under-quota@test.ch', 'manager');

  // Le gate de formation est une règle métier : on certifie les commerciaux
  // comme en production, on ne désactive jamais le middleware pour un test.
  await certifyLegacyAgents(db, [
    agentUnderQuota,
    agentAtQuota,
    agentOther,
    agentReplay,
    agentRdv,
    agentOldCall,
    managerBlocked,
    managerUnder,
  ]);

  await insertQuota(agentUnderQuota, { dailyCalls: 2 });
  await insertQuota(agentAtQuota, { dailyCalls: 1 });
  await insertQuota(agentOther, { dailyCalls: 1 });
  await insertQuota(agentReplay, { dailyCalls: 1 });
  await insertQuota(agentRdv, { dailyCalls: 10, dailyRdv: 1 });
  await insertQuota(agentOldCall, { dailyCalls: 1 });
  await insertQuota(adminId, { dailyCalls: 0 });
  await insertQuota(managerBlocked, { dailyCalls: 1 });
  await insertQuota(managerUnder, { dailyCalls: 2 });

  contactA = await insertContact('Quota Alpha SARL');
  contactB = await insertContact('Quota Beta SA');

  // Un appel déjà au compteur pour les agents au plafond.
  await insertCall(agentAtQuota);
  await insertCall(managerBlocked);
  // Un RDV déjà au compteur : le prochain `rdv_obtenu` doit être refusé.
  await insertCall(agentRdv, 'rdv_obtenu');
  // Appel de la veille : il ne doit PAS consommer le quota du jour.
  await insertCall(agentOldCall, 'pas_decroche', new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  tokens.admin = await login('admin-quotas@test.ch');
  tokens.agentUnderQuota = await login('agent-under-quota@test.ch');
  tokens.agentAtQuota = await login('agent-at-quota@test.ch');
  tokens.agentOther = await login('agent-other-quota@test.ch');
  tokens.agentReplay = await login('agent-replay-quota@test.ch');
  tokens.agentRdv = await login('agent-rdv-quota@test.ch');
  tokens.agentOldCall = await login('agent-old-call-quota@test.ch');
  tokens.managerBlocked = await login('manager-blocked-quota@test.ch');
  tokens.managerUnder = await login('manager-under-quota@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('quotas — appels enregistrés hors file', () => {
  it('accepte sous le quota, puis refuse au plafond sans écrire de ligne', async () => {
    const first = await logCall(tokens.agentUnderQuota, { contactId: contactA, result: 'pas_decroche' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.userId).toBe(agentUnderQuota);

    const second = await logCall(tokens.agentUnderQuota, { contactId: contactB, result: 'pas_decroche' });
    expect(second.status, JSON.stringify(second.body)).toBe(200);

    const before = await countCalls(agentUnderQuota);
    expect(before).toBe(2);

    const refused = await logCall(tokens.agentUnderQuota, { contactId: contactA, result: 'pas_decroche' });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.code).toBe('quota_calls');
    expect(refused.body.quota).toMatchObject({ dailyCalls: 2, callsToday: 2 });

    expect(await countCalls(agentUnderQuota)).toBe(2);
  });

  it('refuse un appel au plafond avec un code stable', async () => {
    const before = await countCalls(agentAtQuota);
    const refused = await logCall(tokens.agentAtQuota, { contactId: contactB, result: 'pas_decroche' });

    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.code).toBe('quota_calls');
    expect(refused.body.quota).toMatchObject({ dailyCalls: 1, callsToday: 1 });
    expect(await countCalls(agentAtQuota)).toBe(before);
  });

  it('exempte l’admin, même avec un quota quotidien à 0', async () => {
    const res = await logCall(tokens.admin, { contactId: contactA, result: 'pas_decroche' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.userId).toBe(adminId);
  });

  it('soumet le manager à ses quotas, comme un agent', async () => {
    const blocked = await logCall(tokens.managerBlocked, { contactId: contactA, result: 'pas_decroche' });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(403);
    expect(blocked.body.code).toBe('quota_calls');

    const allowed = await logCall(tokens.managerUnder, { contactId: contactB, result: 'pas_decroche' });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
  });

  it('ne fuit pas entre agents : le quota de l’un ne bloque pas l’autre', async () => {
    const blocked = await logCall(tokens.agentAtQuota, { contactId: contactA, result: 'pas_decroche' });
    expect(blocked.status).toBe(403);

    const allowed = await logCall(tokens.agentOther, { contactId: contactB, result: 'pas_decroche' });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
  });

  it('un rejeu clientRef n’est ni bloqué ni compté deux fois', async () => {
    const clientRef = 'quota-replay-0001';
    const first = await logCall(tokens.agentReplay, {
      contactId: contactA,
      result: 'pas_decroche',
      clientRef,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    // Le quota est désormais atteint (1/1) : le rejeu doit néanmoins renvoyer
    // la ligne existante, sans nouveau refus ni seconde écriture.
    const replay = await logCall(tokens.agentReplay, {
      contactId: contactA,
      result: 'pas_decroche',
      clientRef,
    });
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(await countCalls(agentReplay)).toBe(1);
  });

  it('applique dailyRdv aux seuls appels rdv_obtenu', async () => {
    const refused = await logCall(tokens.agentRdv, {
      contactId: contactA,
      result: 'rdv_obtenu',
      nextStepMode: 'none',
      nextStepReason: 'Test de quota',
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.code).toBe('quota_rdv');
    expect(refused.body.quota).toMatchObject({ dailyRdv: 1, rdvToday: 1 });

    // Un appel non-RDV reste autorisé : le plafond `daily_rdv` ne ferme pas
    // tout le poste d'appel.
    const normal = await logCall(tokens.agentRdv, { contactId: contactB, result: 'pas_decroche' });
    expect(normal.status, JSON.stringify(normal.body)).toBe(200);
  });

  it('ignore les appels des jours précédents (jour civil Zurich)', async () => {
    const res = await logCall(tokens.agentOldCall, { contactId: contactB, result: 'pas_decroche' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
