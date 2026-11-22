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
 * RECRUTEMENT — parcours complet, sur une base WASM jetable.
 *
 * Ce que ces tests figent :
 *   - un agent NON N1 ne peut pas inviter (gate de formation serveur) ;
 *   - un agent N1 n'invite QUE par email, 5 fois par jour ;
 *   - un agent ne voit jamais les invitations d'un pair ;
 *   - la recrue complète elle-même nom / téléphone / ville + consentement ;
 *   - email et téléphone sont uniques parmi les demandes actives ;
 *   - aucun compte `users` n'existe avant la définition du mot de passe ;
 *   - les tokens sont hashés, à usage unique et expirent ;
 *   - l'admin approuve, récupère le lien et le compte est créé à la fin.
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

const PASSWORD = 'recruitment-test-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let agentAId = 0;
let agentBId = 0;
let agentQuotaId = 0;
let untrainedId = 0;

let adminToken = '';
let agentAToken = '';
let agentBToken = '';
let agentQuotaToken = '';
let untrainedToken = '';

let publicCandidateId = 0;

const auth = (req: request.Test, token: string) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function login(email: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

function tokenFromHtml(html: string, kind: 'invitation' | 'set-password'): string | null {
  const match = new RegExp(`/${kind}/([a-f0-9]{64})`).exec(html);
  return match?.[1] ?? null;
}

async function latestTokenFor(email: string, template: string): Promise<string> {
  const [row] = await db
    .select()
    .from(schema.emailOutbox)
    .where(and(eq(schema.emailOutbox.toEmail, email), eq(schema.emailOutbox.template, template)))
    .orderBy(schema.emailOutbox.id)
    .limit(1);
  expect(row, `email ${template} pour ${email}`).toBeTruthy();
  const token = tokenFromHtml(row.bodyHtml, template === 'recruitment_invite' ? 'invitation' : 'set-password');
  expect(token, `token dans ${template}`).toBeTruthy();
  return token!;
}

async function candidateByEmail(email: string): Promise<any> {
  const [row] = await db
    .select()
    .from(schema.recruitmentCandidates)
    .where(eq(schema.recruitmentCandidates.emailNormalized, email))
    .limit(1);
  return row;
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

  adminId = await insertUser('Admin Recrutement', 'admin-recrutement@test.ch', 'admin');
  agentAId = await insertUser('Agent A', 'agent-a@test.ch', 'agent');
  agentBId = await insertUser('Agent B', 'agent-b@test.ch', 'agent');
  agentQuotaId = await insertUser('Agent Quota', 'agent-quota@test.ch', 'agent');
  untrainedId = await insertUser('Agent Sans N1', 'agent-sans-n1@test.ch', 'agent');
  await certifyLegacyAgent(db, agentAId);
  await certifyLegacyAgent(db, agentBId);
  await certifyLegacyAgent(db, agentQuotaId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  // Boîte de diffusion supplémentaire : elle doit recevoir les mêmes alertes
  // que l'admin, sans dépendre d'un compte utilisateur.
  process.env.ADMIN_NOTIFY_EMAIL = 'ops@test.ch';
  adminToken = await login('admin-recrutement@test.ch');
  agentAToken = await login('agent-a@test.ch');
  agentBToken = await login('agent-b@test.ch');
  agentQuotaToken = await login('agent-quota@test.ch');
  untrainedToken = await login('agent-sans-n1@test.ch');
});

afterAll(async () => {
  delete process.env.ADMIN_NOTIFY_EMAIL;
  await pg?.close();
});

describe('demande publique', () => {
  it('accepte une demande complète et la place en attente admin', async () => {
    const res = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Camille Public',
        email: 'public@test.ch',
        phone: '+41790000001',
        city: 'Lausanne',
        message: 'Je souhaite rejoindre l’équipe.',
        consent: true,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ ok: true });

    const row = await candidateByEmail('public@test.ch');
    expect(row).toMatchObject({
      name: 'Camille Public',
      phone: '+41790000001',
      city: 'Lausanne',
      source: 'public',
      status: 'pending_admin',
    });
    expect(row.consentAt).toBeTruthy();
    expect(row.confirmedAt).toBeTruthy();
    publicCandidateId = row.id;

    // Accusé de réception : le demandeur doit savoir que sa demande est arrivée,
    // sans attendre la décision de l'admin.
    const acknowledgements = await db
      .select()
      .from(schema.emailOutbox)
      .where(
        and(
          eq(schema.emailOutbox.toEmail, 'public@test.ch'),
          eq(schema.emailOutbox.template, 'recruitment_request_received'),
        ),
      );
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0].subject).toContain('bien été reçue');
    expect(acknowledgements[0].bodyHtml).toContain('Camille Public');
    expect(acknowledgements[0].status).toBe('pending');

    // La boîte configurée remplace les admins : l'adresse du compte admin ne
    // reçoit rien quand ADMIN_NOTIFY_EMAIL est définie.
    const adminAlerts = await db
      .select()
      .from(schema.emailOutbox)
      .where(
        and(
          eq(schema.emailOutbox.toEmail, 'admin-recrutement@test.ch'),
          eq(schema.emailOutbox.template, 'admin_access_request'),
        ),
      );
    expect(adminAlerts).toHaveLength(0);

    const sharedAlerts = await db
      .select()
      .from(schema.emailOutbox)
      .where(
        and(
          eq(schema.emailOutbox.toEmail, 'ops@test.ch'),
          eq(schema.emailOutbox.template, 'admin_access_request'),
        ),
      );
    expect(sharedAlerts).toHaveLength(1);
    expect(sharedAlerts[0].bodyHtml).toContain('Camille Public');
  });

  it('répond de façon générique pour un email déjà présent, sans doublon', async () => {
    const res = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Camille Bis',
        email: 'PUBLIC@test.ch',
        phone: '+41790000002',
        city: 'Genève',
        consent: true,
      });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
    const rows = await db
      .select({ id: schema.recruitmentCandidates.id })
      .from(schema.recruitmentCandidates)
      .where(eq(schema.recruitmentCandidates.emailNormalized, 'public@test.ch'));
    expect(rows).toHaveLength(1);
    const acknowledgements = await db
      .select({ id: schema.emailOutbox.id })
      .from(schema.emailOutbox)
      .where(
        and(
          eq(schema.emailOutbox.toEmail, 'public@test.ch'),
          eq(schema.emailOutbox.template, 'recruitment_request_received'),
        ),
      );
    expect(acknowledgements).toHaveLength(1);
  });

  it('refuse un téléphone déjà associé à une demande active', async () => {
    const res = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Autre Personne',
        email: 'autre@test.ch',
        phone: '+41 79 000 00 01',
        city: 'Berne',
        consent: true,
      });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('phone_exists');
  });

  it('exige le consentement et ignore le honeypot', async () => {
    const noConsent = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Sans Consentement',
        email: 'sans-consentement@test.ch',
        phone: '+41790000003',
        city: 'Sion',
        consent: false,
      });
    expect(noConsent.status).toBe(400);

    const bot = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Robot',
        email: 'robot@test.ch',
        phone: '+41790000004',
        city: 'Sion',
        consent: true,
        website: 'https://spam.example',
      });
    expect(bot.status).toBe(201);
    expect(await candidateByEmail('robot@test.ch')).toBeUndefined();
  });
});

describe('invitation par un agent N1', () => {
  it('exige une session et la certification N1', async () => {
    const anonymous = await request(app).get('/api/recruitment/mine');
    expect(anonymous.status).toBe(401);

    const untrained = await auth(request(app).post('/api/recruitment/invite'), untrainedToken)
      .send({ email: 'recrue-sans-n1@test.ch' });
    expect(untrained.status).toBe(403);
    expect(untrained.body.error).toBe('training_required');

    const admin = await auth(request(app).post('/api/recruitment/invite'), adminToken)
      .send({ email: 'recrue-admin@test.ch' });
    expect(admin.status).toBe(403);
  });

  it('crée une invitation avec le seul email et met l’email en outbox', async () => {
    const res = await auth(request(app).post('/api/recruitment/invite'), agentAToken)
      .send({ email: 'recrue-un@test.ch' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.candidate).toMatchObject({ email: 'recrue-un@test.ch', status: 'invited' });
    expect(res.body.emailQueued).toBe(true);

    const row = await candidateByEmail('recrue-un@test.ch');
    expect(row).toMatchObject({ invitedBy: agentAId, source: 'agent', status: 'invited' });
    expect(row.name).toBeNull();
    expect(row.phone).toBeNull();

    const [email] = await db
      .select()
      .from(schema.emailOutbox)
      .where(eq(schema.emailOutbox.toEmail, 'recrue-un@test.ch'));
    expect(email.template).toBe('recruitment_invite');
    expect(email.status).toBe('pending');
  });

  it('rejoue la même invitation pour le même agent, jamais pour un pair', async () => {
    const replay = await auth(request(app).post('/api/recruitment/invite'), agentAToken)
      .send({ email: 'recrue-un@test.ch' });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const other = await auth(request(app).post('/api/recruitment/invite'), agentBToken)
      .send({ email: 'recrue-un@test.ch' });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('invitation_exists');
    expect(JSON.stringify(other.body)).not.toContain('Agent A');
  });

  it('ne montre à un agent que ses propres invitations', async () => {
    const second = await auth(request(app).post('/api/recruitment/invite'), agentBToken)
      .send({ email: 'recrue-deux@test.ch' });
    expect(second.status).toBe(201);

    const mineA = await auth(request(app).get('/api/recruitment/mine'), agentAToken);
    expect(mineA.status).toBe(200);
    expect(mineA.body.invitations.map((item: any) => item.email)).toEqual(['recrue-un@test.ch']);
    expect(mineA.body.quota).toEqual({ limit: 5, usedToday: 1 });

    const mineB = await auth(request(app).get('/api/recruitment/mine'), agentBToken);
    expect(mineB.body.invitations.map((item: any) => item.email)).toEqual(['recrue-deux@test.ch']);
  });

  it('borne le quota à 5 invitations par jour', async () => {
    for (let i = 1; i <= 5; i += 1) {
      const res = await auth(request(app).post('/api/recruitment/invite'), agentQuotaToken)
        .send({ email: `quota-${i}@test.ch` });
      expect(res.status, `invitation ${i}: ${JSON.stringify(res.body)}`).toBe(201);
    }
    const overflow = await auth(request(app).post('/api/recruitment/invite'), agentQuotaToken)
      .send({ email: 'quota-6@test.ch' });
    expect(overflow.status).toBe(429);
    expect(overflow.body.code).toBe('daily_quota');

    const mine = await auth(request(app).get('/api/recruitment/mine'), agentQuotaToken);
    expect(mine.body.quota).toEqual({ limit: 5, usedToday: 5 });
  });
});

describe('confirmation par la recrue', () => {
  it('hash le token, le rend public et ne le stocke jamais en clair', async () => {
    const raw = await latestTokenFor('recrue-un@test.ch', 'recruitment_invite');
    const [row] = await db
      .select()
      .from(schema.recruitmentTokens)
      .where(eq(schema.recruitmentTokens.tokenHash,
        // Le hash SHA-256 du token brut, calculé indépendamment du service.
        (await import('node:crypto')).createHash('sha256').update(raw).digest('hex'),
      ));
    expect(row).toBeTruthy();
    expect(row.tokenHash).toHaveLength(64);
    expect(row.tokenHash).not.toBe(raw);
    expect(row.purpose).toBe('confirm_email');
    expect(row.usedAt).toBeNull();

    const publicInfo = await request(app).get(`/api/public/recruitment/invitation/${raw}`);
    expect(publicInfo.status).toBe(200);
    expect(publicInfo.body.emailMasked).toContain('@test.ch');
    expect(publicInfo.body.emailMasked).not.toBe('recrue-un@test.ch');

    const invalid = await request(app).get('/api/public/recruitment/invitation/not-a-token');
    expect(invalid.status).toBe(404);
  });

  it('exige le consentement puis enregistre nom, téléphone et ville', async () => {
    const raw = await latestTokenFor('recrue-un@test.ch', 'recruitment_invite');
    const noConsent = await request(app)
      .post(`/api/public/recruitment/invitation/${raw}/confirm`)
      .send({ name: 'Recrue Un', phone: '+41791111111', city: 'Lausanne', consent: false });
    expect(noConsent.status).toBe(400);

    const res = await request(app)
      .post(`/api/public/recruitment/invitation/${raw}/confirm`)
      .send({ name: 'Recrue Un', phone: '+41 79 111 11 11', city: 'Lausanne', consent: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: 'pending_admin' });

    const row = await candidateByEmail('recrue-un@test.ch');
    expect(row).toMatchObject({
      name: 'Recrue Un',
      phone: '+41 79 111 11 11',
      phoneNormalized: '+41791111111',
      city: 'Lausanne',
      status: 'pending_admin',
    });
    expect(row.consentAt).toBeTruthy();

    const replay = await request(app)
      .post(`/api/public/recruitment/invitation/${raw}/confirm`)
      .send({ name: 'Recrue Un', phone: '+41791111111', city: 'Lausanne', consent: true });
    expect(replay.status).toBe(404);
  });

  it('bloque un téléphone déjà utilisé et une invitation expirée', async () => {
    const raw = await latestTokenFor('recrue-deux@test.ch', 'recruitment_invite');
    const duplicate = await request(app)
      .post(`/api/public/recruitment/invitation/${raw}/confirm`)
      .send({ name: 'Recrue Deux', phone: '+41791111111', city: 'Genève', consent: true });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('phone_exists');

    const ok = await request(app)
      .post(`/api/public/recruitment/invitation/${raw}/confirm`)
      .send({ name: 'Recrue Deux', phone: '+41792222222', city: 'Genève', consent: true });
    expect(ok.status).toBe(200);

    // Une invitation non confirmée expire au bout de 7 jours. On force
    // l'échéance pour vérifier le refus, sans attendre.
    const third = await auth(request(app).post('/api/recruitment/invite'), agentBToken)
      .send({ email: 'recrue-trois@test.ch' });
    expect(third.status).toBe(201);
    const expiredToken = await latestTokenFor('recrue-trois@test.ch', 'recruitment_invite');
    await db
      .update(schema.recruitmentTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.recruitmentTokens.tokenHash,
        (await import('node:crypto')).createHash('sha256').update(expiredToken).digest('hex'),
      ));
    const expired = await request(app).get(`/api/public/recruitment/invitation/${expiredToken}`);
    expect(expired.status).toBe(404);
  });

  it('ne peut plus être annulée après confirmation', async () => {
    const row = await candidateByEmail('recrue-un@test.ch');
    const res = await auth(request(app).post(`/api/recruitment/${row.id}/cancel`), agentAToken);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_cancellable');
  });
});

describe('décision admin et création du compte', () => {
  it('réserve la liste et les décisions aux admins', async () => {
    const agentList = await auth(request(app).get('/api/admin/recruitment'), agentAToken);
    expect(agentList.status).toBe(403);

    const list = await auth(request(app).get('/api/admin/recruitment'), adminToken);
    expect(list.status).toBe(200);
    expect(list.body.candidates.map((item: any) => item.email)).toEqual(
      expect.arrayContaining(['public@test.ch', 'recrue-un@test.ch', 'recrue-deux@test.ch']),
    );
  });

  it('approuve, renvoie un lien de mot de passe et prévient l’admin', async () => {
    const res = await auth(
      request(app).post(`/api/admin/recruitment/${publicCandidateId}/approve`),
      adminToken,
    ).send({ note: 'Profil validé.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.candidate).toMatchObject({ status: 'approved' });
    const approvedRow = await candidateByEmail('public@test.ch');
    expect(approvedRow.decidedBy).toBe(adminId);
    expect(res.body.setPasswordLink).toMatch(/\/set-password\/[a-f0-9]{64}$/);
    expect(res.body.emailQueued).toBe(true);

    const [notification] = await db
      .select()
      .from(schema.notifications)
      .where(and(
        eq(schema.notifications.userId, adminId),
        eq(schema.notifications.kind, 'recruitment.request'),
      ))
      .limit(1);
    expect(notification).toBeTruthy();
  });

  it('crée le compte UNIQUEMENT à la définition du mot de passe', async () => {
    const row = await candidateByEmail('public@test.ch');
    expect(row.status).toBe('approved');
    expect(row.convertedUserId).toBeNull();
    const before = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, 'public@test.ch'));
    expect(before).toHaveLength(0);

    const token = await latestTokenFor('public@test.ch', 'recruitment_set_password');
    const info = await request(app).get(`/api/public/recruitment/set-password/${token}`);
    expect(info.status).toBe(200);
    expect(info.body.emailMasked).toContain('@test.ch');

    const weak = await request(app)
      .post(`/api/public/recruitment/set-password/${token}`)
      .send({ password: 'court' });
    expect(weak.status).toBe(400);

    const created = await request(app)
      .post(`/api/public/recruitment/set-password/${token}`)
      .send({ password: 'mot-de-passe-solide' });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.email).toBe('public@test.ch');

    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, 'public@test.ch'));
    expect(user).toMatchObject({ role: 'agent', name: 'Camille Public' });
    expect(user.password).not.toBe('mot-de-passe-solide');

    const after = await candidateByEmail('public@test.ch');
    expect(after.status).toBe('account_created');
    expect(after.convertedUserId).toBe(user.id);

    // L'inscription effective est le seul moment que le candidat ne peut pas
    // annoncer lui-même : cloche + email pour chaque admin actif.
    const accountNotifications = await db
      .select()
      .from(schema.notifications)
      .where(and(
        eq(schema.notifications.userId, adminId),
        eq(schema.notifications.kind, 'recruitment.account_created'),
      ));
    expect(accountNotifications).toHaveLength(1);

    const accountEmails = await db
      .select({ to: schema.emailOutbox.toEmail })
      .from(schema.emailOutbox)
      .where(eq(schema.emailOutbox.template, 'admin_account_created'));
    expect(accountEmails.map((row) => row.to)).toEqual(['ops@test.ch']);

    const replay = await request(app)
      .post(`/api/public/recruitment/set-password/${token}`)
      .send({ password: 'un-autre-mot-de-passe' });
    expect(replay.status).toBe(404);

    const replayEmails = await db
      .select({ id: schema.emailOutbox.id })
      .from(schema.emailOutbox)
      .where(eq(schema.emailOutbox.template, 'admin_account_created'));
    expect(replayEmails).toHaveLength(1);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'public@test.ch', password: 'mot-de-passe-solide' });
    expect(loginRes.status, JSON.stringify(loginRes.body)).toBe(200);
    expect(loginRes.body.user.role).toBe('agent');
  });

  it('refuse une demande et invalide ses liens', async () => {
    const row = await candidateByEmail('recrue-deux@test.ch');
    const rejected = await auth(
      request(app).post(`/api/admin/recruitment/${row.id}/reject`),
      adminToken,
    ).send({ note: 'Pas de disponibilité.' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.candidate.status).toBe('rejected');

    const link = await auth(
      request(app).post(`/api/admin/recruitment/${row.id}/link`),
      adminToken,
    );
    expect(link.status).toBe(409);
    expect(link.body.code).toBe('no_link');
  });

  it('génère un lien copiable pour une invitation encore ouverte', async () => {
    const created = await auth(request(app).post('/api/recruitment/invite'), agentBToken)
      .send({ email: 'recrue-quatre@test.ch' });
    expect(created.status).toBe(201);
    const row = await candidateByEmail('recrue-quatre@test.ch');
    const link = await auth(
      request(app).post(`/api/admin/recruitment/${row.id}/link`),
      adminToken,
    );
    expect(link.status).toBe(200);
    expect(link.body.purpose).toBe('confirm_email');
    expect(link.body.link).toMatch(/\/invitation\/[a-f0-9]{64}$/);

    const cancelled = await auth(request(app).post(`/api/recruitment/${row.id}/cancel`), agentBToken);
    expect(cancelled.status).toBe(200);
    const after = await candidateByEmail('recrue-quatre@test.ch');
    expect(after.status).toBe('rejected');
  });
describe('conservation 12 mois', () => {
  it('purge les données de recrutement au-delà de la durée de conservation', async () => {
    const row = await candidateByEmail('recrue-quatre@test.ch');
    expect(row).toBeTruthy();
    const old = new Date(Date.now() - 400 * 86_400_000);
    await db
      .update(schema.recruitmentCandidates)
      .set({ updatedAt: old })
      .where(eq(schema.recruitmentCandidates.id, row.id));

    const preview = await auth(
      request(app).get('/api/admin/retention/preview?recruitmentDays=365'),
      adminToken,
    );
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.recruitment).toBeGreaterThanOrEqual(1);

    const purge = await auth(
      request(app).post('/api/admin/retention/purge'),
      adminToken,
    ).send({ confirm: true, eventsDays: 365, auditDays: 365, recruitmentDays: 365 });
    expect(purge.status, JSON.stringify(purge.body)).toBe(200);
    expect(purge.body.recruitmentDeleted).toBeGreaterThanOrEqual(1);

    const after = await candidateByEmail('recrue-quatre@test.ch');
    expect(after).toBeUndefined();
  });
});

});
