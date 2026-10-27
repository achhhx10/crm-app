import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';

/**
 * E2E — parcours de recrutement complet, sur base PGlite.
 *
 * L'agent N1 invite par email ; la recrue confirme nom / téléphone / ville ;
 * l'admin approuve ; la recrue définit son mot de passe ; le compte apparaît
 * seulement à la fin. Ce spec couvre le chemin nominal et les refus structurants.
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

const PASSWORD = 'e2e-recruitment-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let untrainedToken = '';

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function tokenFor(email: string, template: string): Promise<string> {
  const [row] = await db
    .select()
    .from(schema.emailOutbox)
    .where(and(
      eq(schema.emailOutbox.toEmail, email),
      eq(schema.emailOutbox.template, template),
    ))
    .orderBy(schema.emailOutbox.id)
    .limit(1);
  expect(row.template).toBe(template);
  const kind = template === 'recruitment_invite' ? 'invitation' : 'set-password';
  const token = new RegExp(`/${kind}/([a-f0-9]{64})`).exec(row.bodyHtml)?.[1];
  expect(token).toBeTruthy();
  return token!;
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

  await insertUser('Admin E2E Recrutement', 'admin-e2e-recrutement@test.ch', 'admin');
  const agentId = await insertUser('Agent E2E N1', 'agent-e2e-n1@test.ch', 'agent');
  await insertUser('Agent E2E Sans N1', 'agent-e2e-sans-n1@test.ch', 'agent');
  await certifyLegacyAgent(db, agentId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-e2e-recrutement@test.ch');
  agentToken = await login('agent-e2e-n1@test.ch');
  untrainedToken = await login('agent-e2e-sans-n1@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('E2E — recrutement', () => {
  it('refuse l’invitation à un agent non N1', async () => {
    const res = await auth(request(app).post('/api/recruitment/invite'), untrainedToken)
      .send({ email: 'refuse@test.ch' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('training_required');
  });

  it('invite, confirme, approuve et active le compte dans l’ordre', async () => {
    const invite = await auth(request(app).post('/api/recruitment/invite'), agentToken)
      .send({ email: 'recrue-e2e@test.ch' });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);

    // Avant confirmation, l'admin ne peut pas approuver : le compte serait
    // créé sans nom, téléphone ni consentement.
    const candidate = (await db
      .select()
      .from(schema.recruitmentCandidates)
      .where(eq(schema.recruitmentCandidates.emailNormalized, 'recrue-e2e@test.ch')))[0];
    const tooEarly = await auth(
      request(app).post(`/api/admin/recruitment/${candidate.id}/approve`),
      adminToken,
    );
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.code).toBe('not_ready');

    const confirmToken = await tokenFor('recrue-e2e@test.ch', 'recruitment_invite');
    const publicInfo = await request(app).get(`/api/public/recruitment/invitation/${confirmToken}`);
    expect(publicInfo.status).toBe(200);

    const confirm = await request(app)
      .post(`/api/public/recruitment/invitation/${confirmToken}/confirm`)
      .send({
        name: 'Recrue E2E',
        phone: '+41793333333',
        city: 'Lausanne',
        consent: true,
      });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);

    const approve = await auth(
      request(app).post(`/api/admin/recruitment/${candidate.id}/approve`),
      adminToken,
    );
    expect(approve.status).toBe(200);
    expect(approve.body.setPasswordLink).toMatch(/\/set-password\/[a-f0-9]{64}$/);

    const passwordToken = await tokenFor('recrue-e2e@test.ch', 'recruitment_set_password');
    const activate = await request(app)
      .post(`/api/public/recruitment/set-password/${passwordToken}`)
      .send({ password: 'mot-de-passe-e2e' });
    expect(activate.status, JSON.stringify(activate.body)).toBe(200);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'recrue-e2e@test.ch', password: 'mot-de-passe-e2e' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.role).toBe('agent');

    const replay = await request(app)
      .post(`/api/public/recruitment/set-password/${passwordToken}`)
      .send({ password: 'un-autre-mot-de-passe' });
    expect(replay.status).toBe(404);
  });

  it('ne révèle pas un email déjà demandé et bloque un téléphone actif', async () => {
    const first = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Demande E2E',
        email: 'demande-e2e@test.ch',
        phone: '+41794444444',
        city: 'Genève',
        consent: true,
      });
    expect(first.status).toBe(201);

    // Un email inconnu du public, déjà en demande : réponse identique.
    const duplicate = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Demande Bis',
        email: 'DEMANDE-E2E@test.ch',
        phone: '+41795555555',
        city: 'Genève',
        consent: true,
      });
    expect(duplicate.status).toBe(201);
    expect(duplicate.body).toEqual({ ok: true });

    const phone = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Autre Demande',
        email: 'autre-demande@test.ch',
        phone: '+41 79 444 44 44',
        city: 'Berne',
        consent: true,
      });
    expect(phone.status).toBe(409);
    expect(phone.body.code).toBe('phone_exists');
  });
});
