import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * D15/P10 — ESPACE MANAGER SCOPÉ.
 *
 * Ce que ces tests figent :
 *   - un manager ne voit que les agents de son département ET de son pays ;
 *   - il peut réassigner un prospect dans ce périmètre, jamais en dehors ;
 *   - il peut certifier/révoquer un agent du périmètre ;
 *   - il peut créer une revue de coaching sur un appel du périmètre ;
 *   - les routes admin globales restent interdites.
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

const PASSWORD = 'manager-routes-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let managerToken = '';
let managerFrToken = '';

let salesChId = 0;
let supportChId = 0;
let salesFrId = 0;
let agentSalesChId = 0;
let agentSupportChId = 0;
let agentSalesFrId = 0;
let contactSalesChId = 0;
let contactSupportChId = 0;
let callSalesChId = 0;

const auth = (req: request.Test, token = managerToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  departmentId: number | null,
  country: string | null,
): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email,
      password: await hashPassword(PASSWORD),
      role,
      departmentId,
      country,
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
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  state.db = db;

  const [salesCh] = await db.insert(schema.departments).values({ name: 'Ventes CH' }).returning();
  const [supportCh] = await db.insert(schema.departments).values({ name: 'Support CH' }).returning();
  const [salesFr] = await db.insert(schema.departments).values({ name: 'Ventes FR' }).returning();
  salesChId = salesCh.id;
  supportChId = supportCh.id;
  salesFrId = salesFr.id;

  await insertUser('Admin Manager', 'admin-manager@test.ch', 'admin', null, 'CH');
  await insertUser('Manager Sales CH', 'manager-ch@test.ch', 'manager', salesChId, 'CH');
  await insertUser('Manager France', 'manager-fr@test.ch', 'manager', null, 'FR');
  agentSalesChId = await insertUser('Agent Sales CH', 'agent-sales-ch@test.ch', 'agent', salesChId, 'CH');
  agentSupportChId = await insertUser('Agent Support CH', 'agent-support-ch@test.ch', 'agent', supportChId, 'CH');
  agentSalesFrId = await insertUser('Agent Sales FR', 'agent-sales-fr@test.ch', 'agent', salesFrId, 'FR');

  const [contactSales] = await db
    .insert(schema.contacts)
    .values({
      businessName: 'Client Sales CH',
      city: 'Lausanne',
      country: 'CH',
      assignedTo: agentSalesChId,
    })
    .returning();
  const [contactSupport] = await db
    .insert(schema.contacts)
    .values({
      businessName: 'Client Support CH',
      city: 'Genève',
      country: 'CH',
      assignedTo: agentSupportChId,
    })
    .returning();
  contactSalesChId = contactSales.id;
  contactSupportChId = contactSupport.id;

  const [call] = await db
    .insert(schema.calls)
    .values({
      contactId: contactSalesChId,
      userId: agentSalesChId,
      userName: 'Agent Sales CH',
      result: 'interesse',
      notes: 'Appel du périmètre',
      duration: 125,
      date: new Date(),
    })
    .returning();
  callSalesChId = call.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-manager@test.ch');
  managerToken = await login('manager-ch@test.ch');
  managerFrToken = await login('manager-fr@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('D15/P10 — périmètre manager', () => {
  it('ne voit que les agents du département ET du pays', async () => {
    const ch = await auth(request(app).get('/api/manager/overview'));
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.scope).toMatchObject({
      departmentName: 'Ventes CH',
      country: 'CH',
      agentCount: 1,
    });
    expect(ch.body.agents.map((agent: any) => agent.email)).toEqual(['agent-sales-ch@test.ch']);

    const fr = await auth(request(app).get('/api/manager/overview'), managerFrToken);
    expect(fr.status, JSON.stringify(fr.body)).toBe(200);
    expect(fr.body.scope).toMatchObject({ country: 'FR', agentCount: 1 });
    expect(fr.body.agents.map((agent: any) => agent.email)).toEqual(['agent-sales-fr@test.ch']);
  });

  it('voit les sessions de prospection ouvertes de son périmètre seulement', async () => {
    await db.insert(schema.prospectingSessions).values({
      userId: agentSalesChId,
      status: 'active',
      objectiveCalls: 15,
      objectiveRdv: 2,
    });
    await db.insert(schema.prospectingSessions).values({
      userId: agentSalesFrId,
      status: 'paused',
      objectiveCalls: 10,
      objectiveRdv: 1,
    });

    const ch = await auth(request(app).get('/api/manager/overview'));
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.activeSessions).toHaveLength(1);
    expect(ch.body.activeSessions[0]).toMatchObject({
      agentId: agentSalesChId,
      agentName: 'Agent Sales CH',
      status: 'active',
      objectiveCalls: 15,
      calls: 0,
      rdv: 0,
    });

    const fr = await auth(request(app).get('/api/manager/overview'), managerFrToken);
    expect(fr.status, JSON.stringify(fr.body)).toBe(200);
    expect(fr.body.activeSessions).toHaveLength(1);
    expect(fr.body.activeSessions[0]).toMatchObject({
      agentId: agentSalesFrId,
      status: 'paused',
    });
  });

  it('ne donne pas accès aux routes admin globales', async () => {
    for (const path of ['/api/admin/training/overview', '/api/admin/payments', '/api/admin/production/cases']) {
      const res = await auth(request(app).get(path));
      expect(res.status, `${path} doit être 403`).toBe(403);
    }
  });

  it('voit et réassigne uniquement les prospects de son périmètre', async () => {
    const contacts = await auth(request(app).get('/api/manager/contacts'));
    expect(contacts.status).toBe(200);
    expect(contacts.body.contacts.map((contact: any) => contact.id)).toEqual([contactSalesChId]);
    expect(contacts.body.contacts.map((contact: any) => contact.id)).not.toContain(contactSupportChId);

    // Réassigner vers un agent hors périmètre est refusé.
    const out = await auth(
      request(app).post(`/api/manager/contacts/${contactSalesChId}/assign`),
    ).send({ toUserId: agentSupportChId });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('target_out_of_scope');

    // Réassigner vers la file partagée est autorisé.
    const pool = await auth(
      request(app).post(`/api/manager/contacts/${contactSalesChId}/assign`),
    ).send({ toUserId: null });
    expect(pool.status, JSON.stringify(pool.body)).toBe(200);
    expect(pool.body.toUserId).toBeNull();
  });

  it('certifie et révoque un agent du périmètre, jamais un autre', async () => {
    const grant = await auth(
      request(app).post(`/api/manager/agents/${agentSalesChId}/certification`),
    ).send({ action: 'grant', capabilities: ['call'] });
    expect(grant.status, JSON.stringify(grant.body)).toBe(201);
    expect(grant.body.certification).toMatchObject({ capabilities: ['call'], isComplete: false });

    // Une certification `call` seule est PARTIELLE : elle ouvre le phoning
    // sans être complète. L'écran ne doit donc pas la qualifier de « bloquée ».
    const overview = await auth(request(app).get('/api/manager/overview'));
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);
    const certifiedAgent = overview.body.agents.find((agent: any) => agent.id === agentSalesChId);
    expect(certifiedAgent).toMatchObject({
      certified: false,
      fullyCertified: false,
      canCall: true,
      capabilities: ['call'],
    });
    expect(overview.body.counts.partial).toBe(1);

    const out = await auth(
      request(app).post(`/api/manager/agents/${agentSupportChId}/certification`),
    ).send({ action: 'grant', capabilities: ['call'] });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('agent_out_of_scope');

    const revoke = await auth(
      request(app).post(`/api/manager/agents/${agentSalesChId}/certification`),
    ).send({ action: 'revoke', reason: 'Recette manager' });
    expect(revoke.status, JSON.stringify(revoke.body)).toBe(200);
    expect(revoke.body.certification.status).toBe('revoked');
  });

  it('coache uniquement les appels de son périmètre', async () => {
    const calls = await auth(request(app).get('/api/manager/calls'));
    expect(calls.status).toBe(200);
    const scopedCall = calls.body.calls.find((call: any) => call.id === callSalesChId);
    expect(scopedCall).toMatchObject({
      duration: 125,
      notes: 'Appel du périmètre',
      reviewId: null,
      reviewStatus: null,
    });

    const review = await auth(request(app).post('/api/manager/reviews')).send({
      callId: callSalesChId,
      score: 4,
      strengths: 'Bonne écoute',
      improvements: 'Conclure plus tôt',
      tags: ['écoute'],
      publish: true,
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    expect(review.body.review).toMatchObject({ callId: callSalesChId, status: 'published' });
    const reviewId = review.body.review.id;

    // Créer une seconde revue sur le même appel est refusé : l'écran doit
    // passer par l'édition, jamais écraser une revue existante.
    const duplicate = await auth(request(app).post('/api/manager/reviews')).send({
      callId: callSalesChId,
      score: 1,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('review_exists');

    // L'édition partielle conserve les champs non fournis et le même id.
    const updated = await auth(request(app).put(`/api/manager/reviews/${reviewId}`)).send({
      score: 5,
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.review).toMatchObject({
      id: reviewId,
      callId: callSalesChId,
      score: 5,
      strengths: 'Bonne écoute',
      improvements: 'Conclure plus tôt',
      tags: ['écoute'],
      status: 'published',
    });

    const after = await auth(request(app).get('/api/manager/calls'));
    const editedCall = after.body.calls.find((call: any) => call.id === callSalesChId);
    expect(editedCall).toMatchObject({
      reviewId,
      reviewStatus: 'published',
      reviewScore: 5,
      reviewStrengths: 'Bonne écoute',
      reviewImprovements: 'Conclure plus tôt',
      reviewTags: ['écoute'],
    });

    // Un manager FR ne peut pas revoir un appel CH.
    const forbidden = await auth(request(app).post('/api/manager/reviews'), managerFrToken).send({
      callId: callSalesChId,
      score: 3,
    });
    expect(forbidden.status).toBe(404);
    expect(forbidden.body.code).toBe('call_not_found');
  });

  it('refuse le rôle manager aux non-managers et expose son scope dans /auth/me', async () => {
    const agent = await auth(request(app).get('/api/manager/overview'), adminToken);
    expect(agent.status).toBe(403);

    const me = await auth(request(app).get('/api/auth/me'), managerToken);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      role: 'manager',
      departmentId: salesChId,
      country: 'CH',
    });
  });
});

/**
 * V1-D — COMPTES & MANAGER.
 *
 * Ce que ces tests figent :
 *   - créer un manager sans département est REFUSÉ, pas interprété comme
 *     « tout le pays » en silence ;
 *   - la création avec département/pays relit bien les deux champs ;
 *   - une promotion en manager sans département est refusée, et retirer le
 *     département d'un manager existant aussi ;
 *   - toute modification réelle de `users.role` écrit une ligne d'audit avec
 *     avant/après et l'acteur — y compris la révocation d'admin ;
 *   - `/manager/overview` nomme le périmètre réel (`scopeMode`/`scopeWarning`).
 */
describe('V1-D — création manager, scope explicite et audit des rôles', () => {
  it('refuse un manager sans département avec la conséquence nommée', async () => {
    const res = await auth(request(app).post('/api/auth/register'), adminToken).send({
      name: 'Manager sans département',
      email: 'manager-sans-dept@test.ch',
      password: PASSWORD,
      role: 'manager',
      country: 'CH',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/département/i);
    expect(res.body.error).toMatch(/TOUS LES PAYS/);
  });

  it('crée un manager avec département et pays, puis les relit', async () => {
    const email = 'manager-nouveau@test.ch';
    const created = await auth(request(app).post('/api/auth/register'), adminToken).send({
      name: 'Manager nouveau',
      email,
      password: PASSWORD,
      role: 'manager',
      departmentId: salesChId,
      country: 'CH',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body).toMatchObject({
      role: 'manager',
      departmentId: salesChId,
      country: 'CH',
    });

    const list = await auth(request(app).get('/api/auth/users'), adminToken);
    expect(list.status).toBe(200);
    const row = list.body.find((user: any) => user.email === email);
    expect(row).toMatchObject({ role: 'manager', departmentId: salesChId, country: 'CH' });
  });

  it("refuse une promotion en manager sans département, et l'écrit nulle part", async () => {
    const agentId = await insertUser('Agent promotion', 'agent-promotion@test.ch', 'agent', null, 'CH');
    const res = await auth(request(app).put(`/api/auth/users/${agentId}`), adminToken)
      .send({ role: 'manager' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/TOUS LES PAYS/);

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, agentId));
    expect(row.role).toBe('agent');
  });

  it("refuse le retrait du département d'un manager", async () => {
    const [manager] = await db.select().from(schema.users)
      .where(eq(schema.users.email, 'manager-ch@test.ch'));
    const res = await auth(request(app).put(`/api/auth/users/${manager.id}`), adminToken)
      .send({ departmentId: null });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/conserver un département/i);

    const [after] = await db.select().from(schema.users).where(eq(schema.users.id, manager.id));
    expect(after.departmentId).toBe(salesChId);

    // MGR-1 — `country: null` n'est plus une erreur pour un manager : c'est
    // le périmètre « tous les pays », borné par le département qui reste
    // obligatoire. On le vérifie ici puis on restaure CH pour les tests
    // suivants, qui attendent un manager CH.
    const noCountry = await auth(request(app).put(`/api/auth/users/${manager.id}`), adminToken)
      .send({ country: null });
    expect(noCountry.status, JSON.stringify(noCountry.body)).toBe(200);
    const [afterClear] = await db.select().from(schema.users).where(eq(schema.users.id, manager.id));
    expect(afterClear.country).toBeNull();
    expect(afterClear.departmentId).toBe(salesChId);

    const restore = await auth(request(app).put(`/api/auth/users/${manager.id}`), adminToken)
      .send({ country: 'CH' });
    expect(restore.status, JSON.stringify(restore.body)).toBe(200);
  });

  it('audite promotion, changement et révocation de rôle avec avant/après et acteur', async () => {
    const [admin] = await db.select().from(schema.users)
      .where(eq(schema.users.email, 'admin-manager@test.ch'));
    const userId = await insertUser('Audit rôle', 'audit-role@test.ch', 'agent', salesChId, 'CH');

    const promote = await auth(request(app).put(`/api/auth/users/${userId}`), adminToken)
      .send({ role: 'manager', departmentId: salesChId });
    expect(promote.status, JSON.stringify(promote.body)).toBe(200);
    expect(promote.body.role).toBe('manager');

    const makeAdmin = await auth(request(app).put(`/api/auth/users/${userId}`), adminToken)
      .send({ role: 'admin' });
    expect(makeAdmin.status, JSON.stringify(makeAdmin.body)).toBe(200);
    expect(makeAdmin.body.role).toBe('admin');

    // RÉVOCATION d'admin : le cas le plus sensible doit laisser la même trace.
    const demote = await auth(request(app).put(`/api/auth/users/${userId}`), adminToken)
      .send({ role: 'agent' });
    expect(demote.status, JSON.stringify(demote.body)).toBe(200);
    expect(demote.body.role).toBe('agent');

    const entries = await db.select().from(schema.auditLog)
      .where(and(eq(schema.auditLog.entity, 'users'), eq(schema.auditLog.entityId, userId)))
      .orderBy(schema.auditLog.id);
    const roles = entries
      .filter((entry: any) => entry.action === 'role_change')
      .map((entry: any) => ({ before: entry.before, after: entry.after, actor: entry.actorUserId }));

    expect(roles).toEqual([
      { before: { role: 'agent' }, after: { role: 'manager' }, actor: admin.id },
      { before: { role: 'manager' }, after: { role: 'admin' }, actor: admin.id },
      { before: { role: 'admin' }, after: { role: 'agent' }, actor: admin.id },
    ]);
  });

  it('expose le périmètre réel, y compris « tout le pays »', async () => {
    const ch = await auth(request(app).get('/api/manager/overview'));
    expect(ch.status).toBe(200);
    expect(ch.body.scope).toMatchObject({
      scopeMode: 'department',
      departmentName: 'Ventes CH',
      country: 'CH',
      scopeWarning: null,
    });

    // Manager FR historique, sans département : le périmètre est réellement
    // tout le pays. L'API doit le dire au lieu de laisser l'écran le deviner.
    const fr = await auth(request(app).get('/api/manager/overview'), managerFrToken);
    expect(fr.status).toBe(200);
    expect(fr.body.scope).toMatchObject({
      scopeMode: 'country',
      departmentId: null,
      country: 'FR',
    });
    expect(fr.body.scope.scopeWarning).toMatch(/TOUS les départements de FR/);
  });
});

/**
 * MGR-1 — DÉCISION PROPRIÉTAIRE : UN MANAGER COUVRE TOUS LES PAYS.
 *
 * Le département reste la borne OBLIGATOIRE ; `country = NULL` signifie
 * « tous les pays » et ne filtre plus les agents par pays. Un agent, lui,
 * garde son pays (défaut CH) : son comportement ne change pas.
 */
describe('MGR-1 — manager tous les pays, périmètre département', () => {
  let interDepartmentId = 0;
  let agentInterChId = 0;
  let agentInterFrId = 0;
  let contactInterChId = 0;
  let contactInterFrId = 0;
  let contactHorsId = 0;
  let managerAllId = 0;
  let managerAllToken = '';

  beforeAll(async () => {
    const [dept] = await db.insert(schema.departments)
      .values({ name: 'Ventes International' })
      .returning();
    interDepartmentId = dept.id;

    agentInterChId = await insertUser('Agent Inter CH', 'agent-inter-ch@test.ch', 'agent', interDepartmentId, 'CH');
    agentInterFrId = await insertUser('Agent Inter FR', 'agent-inter-fr@test.ch', 'agent', interDepartmentId, 'FR');

    // Même pays CH mais AUTRE département : doit rester hors périmètre.
    const [contactHors] = await db.insert(schema.contacts).values({
      businessName: 'Client Hors Département',
      city: 'Lausanne',
      country: 'CH',
      assignedTo: agentSalesChId,
    }).returning();
    contactHorsId = contactHors.id;

    const [contactCh] = await db.insert(schema.contacts).values({
      businessName: 'Client Inter CH',
      city: 'Genève',
      country: 'CH',
      assignedTo: agentInterChId,
    }).returning();
    const [contactFr] = await db.insert(schema.contacts).values({
      businessName: 'Client Inter FR',
      city: 'Lyon',
      country: 'FR',
      assignedTo: agentInterFrId,
    }).returning();
    contactInterChId = contactCh.id;
    contactInterFrId = contactFr.id;

    // Création SANS pays : c'est le cas « tous les pays ». Le département,
    // lui, est fourni et reste obligatoire.
    const created = await auth(request(app).post('/api/auth/register'), adminToken).send({
      name: 'Manager Tous Pays',
      email: 'manager-all@test.ch',
      password: PASSWORD,
      role: 'manager',
      departmentId: interDepartmentId,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body).toMatchObject({
      role: 'manager',
      departmentId: interDepartmentId,
      country: null,
    });
    managerAllId = created.body.id;
    managerAllToken = await login('manager-all@test.ch');
  });

  it('liste le manager sans pays comme « Tous les pays »', async () => {
    const list = await auth(request(app).get('/api/auth/users'), adminToken);
    expect(list.status).toBe(200);
    const row = list.body.find((user: any) => user.email === 'manager-all@test.ch');
    expect(row).toMatchObject({
      id: managerAllId,
      role: 'manager',
      departmentId: interDepartmentId,
      country: null,
    });
  });

  it('ne filtre QUE par département : agents CH et FR du département, pas les autres', async () => {
    const res = await auth(request(app).get('/api/manager/overview'), managerAllToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.scope).toMatchObject({
      departmentId: interDepartmentId,
      departmentName: 'Ventes International',
      country: null,
      scopeMode: 'department',
      agentCount: 2,
    });
    expect(res.body.scope.scopeWarning).toMatch(/tous les pays/i);
    expect(res.body.agents.map((agent: any) => agent.email).sort()).toEqual([
      'agent-inter-ch@test.ch',
      'agent-inter-fr@test.ch',
    ]);
    expect(res.body.agents.map((agent: any) => agent.email))
      .not.toContain('agent-sales-ch@test.ch');
  });

  it('voit les prospects CH et FR du département, jamais ceux d’un autre département', async () => {
    const contacts = await auth(request(app).get('/api/manager/contacts'), managerAllToken);
    expect(contacts.status, JSON.stringify(contacts.body)).toBe(200);
    const ids = contacts.body.contacts.map((contact: any) => contact.id).sort((a: number, b: number) => a - b);
    expect(ids).toEqual([contactInterChId, contactInterFrId].sort((a, b) => a - b));
    expect(ids).not.toContain(contactHorsId);
  });

  it('réassigne dans le département et refuse un agent hors département', async () => {
    // FR → CH dans le MÊME département : autorisé malgré le changement de pays.
    const inside = await auth(
      request(app).post(`/api/manager/contacts/${contactInterFrId}/assign`),
      managerAllToken,
    ).send({ toUserId: agentInterChId });
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect(inside.body.toUserId).toBe(agentInterChId);

    const outside = await auth(
      request(app).post(`/api/manager/contacts/${contactInterChId}/assign`),
      managerAllToken,
    ).send({ toUserId: agentSupportChId });
    expect(outside.status).toBe(403);
    expect(outside.body.code).toBe('target_out_of_scope');

    const certifyOutside = await auth(
      request(app).post(`/api/manager/agents/${agentSupportChId}/certification`),
      managerAllToken,
    ).send({ action: 'grant', capabilities: ['call'] });
    expect(certifyOutside.status).toBe(403);
    expect(certifyOutside.body.code).toBe('agent_out_of_scope');
  });

  it('agent inchangé : sans pays il retombe sur CH, et country null lui est refusé', async () => {
    const created = await auth(request(app).post('/api/auth/register'), adminToken).send({
      name: 'Agent Sans Pays',
      email: 'agent-sans-pays@test.ch',
      password: PASSWORD,
      role: 'agent',
      departmentId: interDepartmentId,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.country).toBe('CH');

    const cleared = await auth(
      request(app).put(`/api/auth/users/${created.body.id}`),
      adminToken,
    ).send({ country: null });
    expect(cleared.status).toBe(400);
    expect(cleared.body.error).toMatch(/pays est requis/i);

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, created.body.id));
    expect(row.country).toBe('CH');
  });
});

/**
 * R1 — UNE SEULE VÉRITÉ POUR LES MEMBRES D'ÉQUIPE.
 *
 * `team_members` alimente la liste ET le compteur « N membre(s) » ;
 * `users.team_id` est l'équipe principale dénormalisée. Ces tests figent la
 * régression constatée : une affectation depuis la fiche du compte laissait
 * `team_members` vide, d'où « 0 membre(s) » alors qu'un agent était affecté.
 */
describe('R1 — synchronisation membres d’équipe (team_members + users.team_id)', () => {
  async function createTeam(name: string): Promise<number> {
    const res = await auth(request(app).post('/api/auth/teams'), adminToken).send({ name });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as number;
  }

  async function teamsList(): Promise<any[]> {
    const res = await auth(request(app).get('/api/auth/teams'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  async function membershipsOf(userId: number) {
    return db.select().from(schema.teamMembers).where(eq(schema.teamMembers.userId, userId));
  }

  async function userRow(userId: number) {
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
    return row;
  }

  it('ajoute le membre dans les DEUX sources, et le compteur suit (idempotent)', async () => {
    const teamId = await createTeam('R1 — Équipe ajout');
    const userId = await insertUser('Agent R1 ajout', 'agent-r1-ajout@test.ch', 'agent', null, 'CH');

    const added = await auth(
      request(app).post(`/api/auth/teams/${teamId}/members`),
      adminToken,
    ).send({ userId, roleInTeam: 'agent' });
    expect(added.status, JSON.stringify(added.body)).toBe(201);

    // Les deux sources portent l'appartenance.
    expect((await userRow(userId)).teamId).toBe(teamId);
    expect(await membershipsOf(userId)).toEqual([
      expect.objectContaining({ teamId, userId, roleInTeam: 'agent' }),
    ]);

    // Le compteur de l'écran EST la liste `team_members`.
    let team = (await teamsList()).find((item) => item.id === teamId);
    expect(team.members).toHaveLength(1);
    expect(team.members[0]).toMatchObject({
      userId,
      teamId,
      roleInTeam: 'agent',
      name: 'Agent R1 ajout',
      email: 'agent-r1-ajout@test.ch',
    });

    // Rejouer l'ajout ne duplique rien et ne casse pas les deux sources.
    const again = await auth(
      request(app).post(`/api/auth/teams/${teamId}/members`),
      adminToken,
    ).send({ userId, roleInTeam: 'admin' });
    expect(again.status).toBe(201);
    expect(await membershipsOf(userId)).toHaveLength(1);
    expect((await userRow(userId)).teamId).toBe(teamId);

    team = (await teamsList()).find((item) => item.id === teamId);
    expect(team.members).toHaveLength(1);
    expect(team.members[0].roleInTeam).toBe('admin');
  });

  it('retire le membre des DEUX sources, et le compteur suit (idempotent)', async () => {
    const teamId = await createTeam('R1 — Équipe retrait');
    const userId = await insertUser('Agent R1 retrait', 'agent-r1-retrait@test.ch', 'agent', null, 'CH');

    const added = await auth(
      request(app).post(`/api/auth/teams/${teamId}/members`),
      adminToken,
    ).send({ userId });
    expect(added.status).toBe(201);
    expect((await userRow(userId)).teamId).toBe(teamId);

    const removed = await auth(
      request(app).delete(`/api/auth/teams/${teamId}/members/${userId}`),
      adminToken,
    );
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.removed).toBe(true);

    expect((await userRow(userId)).teamId).toBeNull();
    expect(await membershipsOf(userId)).toEqual([]);
    const team = (await teamsList()).find((item) => item.id === teamId);
    expect(team.members).toHaveLength(0);

    // Rejouer le retrait est un no-op réussi : l'état demandé est déjà atteint.
    const again = await auth(
      request(app).delete(`/api/auth/teams/${teamId}/members/${userId}`),
      adminToken,
    );
    expect(again.status).toBe(200);
    expect(again.body.removed).toBe(false);
    expect((await userRow(userId)).teamId).toBeNull();
    expect(await membershipsOf(userId)).toEqual([]);
  });

  it('affecter une équipe depuis la fiche crée la ligne team_members (cause du « 0 membre(s) »)', async () => {
    const firstTeamId = await createTeam('R1 — Fiche A');
    const secondTeamId = await createTeam('R1 — Fiche B');
    const userId = await insertUser('Agent R1 fiche', 'agent-r1-fiche@test.ch', 'agent', null, 'CH');

    // C'est exactement le chemin emprunté par le formulaire de compte.
    const assigned = await auth(
      request(app).put(`/api/auth/users/${userId}`),
      adminToken,
    ).send({ teamId: firstTeamId });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    expect(assigned.body.teamId).toBe(firstTeamId);

    let team = (await teamsList()).find((item) => item.id === firstTeamId);
    expect(team.members).toHaveLength(1);
    expect(team.members[0].userId).toBe(userId);
    expect(await membershipsOf(userId)).toEqual([
      expect.objectContaining({ teamId: firstTeamId, userId }),
    ]);

    // Déplacer l'équipe principale déplace l'unique appartenance : l'ancienne
    // équipe ne doit pas garder un membre fantôme.
    const moved = await auth(
      request(app).put(`/api/auth/users/${userId}`),
      adminToken,
    ).send({ teamId: secondTeamId });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    team = (await teamsList()).find((item) => item.id === firstTeamId);
    expect(team.members).toHaveLength(0);
    team = (await teamsList()).find((item) => item.id === secondTeamId);
    expect(team.members).toHaveLength(1);
    expect(await membershipsOf(userId)).toEqual([
      expect.objectContaining({ teamId: secondTeamId, userId }),
    ]);
    expect((await userRow(userId)).teamId).toBe(secondTeamId);

    // Retirer l'équipe principale depuis la fiche retire aussi l'appartenance.
    const unassigned = await auth(
      request(app).put(`/api/auth/users/${userId}`),
      adminToken,
    ).send({ teamId: null });
    expect(unassigned.status, JSON.stringify(unassigned.body)).toBe(200);
    expect((await userRow(userId)).teamId).toBeNull();
    expect(await membershipsOf(userId)).toEqual([]);
    team = (await teamsList()).find((item) => item.id === secondTeamId);
    expect(team.members).toHaveLength(0);
  });

  it('isole l’administration des équipes : un manager ne peut ni lire ni écrire', async () => {
    const teamId = await createTeam('R1 — Équipe isolée');
    const userId = await insertUser('Agent R1 isolé', 'agent-r1-isole@test.ch', 'agent', null, 'CH');

    const list = await auth(request(app).get('/api/auth/teams'));
    expect(list.status).toBe(403);
    expect(list.body.error).toBe('Accès interdit');

    const create = await auth(request(app).post('/api/auth/teams'))
      .send({ name: 'R1 — Interdit' });
    expect(create.status).toBe(403);

    const add = await auth(request(app).post(`/api/auth/teams/${teamId}/members`))
      .send({ userId });
    expect(add.status).toBe(403);

    const remove = await auth(
      request(app).delete(`/api/auth/teams/${teamId}/members/${userId}`),
    );
    expect(remove.status).toBe(403);

    // Rien n'a bougé côté données.
    expect((await userRow(userId)).teamId).toBeNull();
    expect(await membershipsOf(userId)).toEqual([]);
  });
});

/**
 * MP-3 — FRONTIÈRE ENTRE LE SCOPE ÉQUIPE ET LE PORTEFEUILLE PERSONNEL.
 *
 * `/api/manager/contacts` est une LECTURE du périmètre (agents du département
 * et du pays) ; `/api/contacts?assignedTo=me` est le portefeuille PERSONNEL du
 * manager. Les deux surfaces ne doivent jamais se confondre : voir un prospect
 * de son équipe ne veut pas dire pouvoir le travailler dans « Mes prospects ».
 */
describe('MP-3 — scope équipe en lecture vs portefeuille personnel', () => {
  it('un contact d’équipe est visible dans /manager/contacts mais jamais dans assignedTo=me', async () => {
    const [contact] = await db
      .insert(schema.contacts)
      .values({
        businessName: 'Client équipe MP-3',
        city: 'Lausanne',
        country: 'CH',
        assignedTo: agentSalesChId,
      })
      .returning();

    const team = await auth(request(app).get('/api/manager/contacts'));
    expect(team.status, JSON.stringify(team.body)).toBe(200);
    expect(team.body.contacts.map((row: any) => row.id)).toContain(contact.id);

    // Le même manager n'a aucun portefeuille personnel dans cette fixture :
    // le contact de son agent ne doit pas « remonter » par le filtre me.
    const mine = await auth(request(app).get('/api/contacts?assignedTo=me&limit=100'));
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    const mineIds = mine.body.contacts.map((row: any) => row.id);
    expect(mineIds).not.toContain(contact.id);

    // Un manager d'un autre pays ne voit ni le contact ni l'agent.
    const fr = await auth(request(app).get('/api/manager/contacts'), managerFrToken);
    expect(fr.status, JSON.stringify(fr.body)).toBe(200);
    expect(fr.body.contacts.map((row: any) => row.id)).not.toContain(contact.id);
  });
});
