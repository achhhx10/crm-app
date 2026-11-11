import { createHash, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { expireStaleInvitations } from '../../server/services/recruitment.js';

/**
 * ============================================================================
 * SM4 — GARDES D'ÉTAT : RECRUTEMENT, JEUX DE RÔLE, NOTATION, CERTIFICATION
 * ============================================================================
 *
 * Ce que cette suite verrouille :
 *   - recrutement : approve uniquement depuis `pending_admin` ; reject possible
 *     avant toute création de compte, mais jamais depuis `rejected`, `expired`
 *     ou `account_created` ; reject d'un `approved` seulement si aucun compte
 *     n'existe, avec révocation des tokens et audit ;
 *   - expiration : `pending_admin` inactif > 30 j, et `approved` ancien SAUF
 *     lien de mot de passe actif de moins de 24 h ;
 *   - jeu de rôle : la relecture part UNIQUEMENT d'un `submitted` ; un
 *     brouillon, un renvoi ou une publication sont refusés (409) ;
 *   - notation : une tentative déjà notée est refusée (409 `already_graded`)
 *     sauf `force` admin explicite, et chaque note est auditée ;
 *   - certification : une seule active par utilisateur, garantie par le
 *     service ET par l'index unique partiel de la migration 0053 ;
 *   - non-régression : le parcours public recrutement et la publication d'un
 *     jeu de rôle soumis fonctionnent toujours.
 *
 * L'application Express réelle tourne contre PGlite : aucun accès réseau.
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

const PASSWORD = 'state-guards-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let adminToken = '';
let agentId = 0;
let agentToken = '';
let certAgentId = 0;
let lookupAgentId = 0;
let moduleId = 0;
let programId = 0;
let phoneSeq = 0;

const auth = (req: request.Test, token: string) =>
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
  return res.body.token as string;
}

async function insertCandidate(overrides: {
  email: string;
  status: string;
  name?: string | null;
  phone?: string | null;
  invitedBy?: number | null;
  convertedUserId?: number | null;
  createdAt?: Date;
  confirmedAt?: Date | null;
  decidedAt?: Date | null;
  updatedAt?: Date;
}): Promise<number> {
  const email = overrides.email.toLowerCase();
  phoneSeq += 1;
  const phone = overrides.phone ?? `+4179002${String(phoneSeq).padStart(4, '0')}`;
  const [row] = await db
    .insert(schema.recruitmentCandidates)
    .values({
      email,
      emailNormalized: email,
      name: overrides.name ?? 'Recrue Garde',
      phone,
      phoneNormalized: phone.replace(/[^\d+]/g, ''),
      city: 'Lausanne',
      source: 'public',
      status: overrides.status,
      invitedBy: overrides.invitedBy ?? null,
      convertedUserId: overrides.convertedUserId ?? null,
      consentAt: overrides.confirmedAt ?? null,
      confirmedAt: overrides.confirmedAt ?? null,
      decidedAt: overrides.decidedAt ?? null,
      createdAt: overrides.createdAt ?? new Date(),
      updatedAt: overrides.updatedAt ?? overrides.createdAt ?? new Date(),
    })
    .returning();
  return row.id as number;
}

async function insertToken(
  candidateId: number,
  purpose: 'confirm_email' | 'set_password',
  options: { createdAgoMs?: number; expiresInMs?: number; usedAt?: Date | null } = {},
): Promise<{ raw: string; hash: string }> {
  const raw = randomBytes(32).toString('hex');
  const hash = createHash('sha256').update(raw).digest('hex');
  await db.insert(schema.recruitmentTokens).values({
    candidateId,
    purpose,
    tokenHash: hash,
    createdAt: new Date(Date.now() - (options.createdAgoMs ?? 0)),
    expiresAt: new Date(Date.now() + (options.expiresInMs ?? 24 * 3_600_000)),
    usedAt: options.usedAt ?? null,
  });
  return { raw, hash };
}

async function candidateRow(id: number): Promise<any> {
  const [row] = await db
    .select()
    .from(schema.recruitmentCandidates)
    .where(sql`${schema.recruitmentCandidates.id} = ${id}`)
    .limit(1);
  return row;
}

async function tokensFor(candidateId: number): Promise<any[]> {
  const rows = await db
    .select()
    .from(schema.recruitmentTokens)
    .where(sql`${schema.recruitmentTokens.candidateId} = ${candidateId}`);
  return rows;
}

async function auditRows(): Promise<Array<{ id: number; action: string; before: any; after: any }>> {
  const result = await db.execute(sql`
    SELECT id, action, before, after
      FROM audit_log
     WHERE entity IN ('recruitment_candidate', 'training_roleplay', 'training_certification', 'training_attempt')
     ORDER BY id
  `);
  return ((result.rows ?? []) as any[]).map((row) => ({
    id: Number(row.id),
    action: row.action,
    before: typeof row.before === 'string' ? JSON.parse(row.before) : row.before,
    after: typeof row.after === 'string' ? JSON.parse(row.after) : row.after,
  }));
}

async function insertRoleplay(status: string, options: { feedback?: string | null; scenario?: string } = {}): Promise<number> {
  const [row] = await db
    .insert(schema.trainingRoleplays)
    .values({
      userId: agentId,
      moduleId,
      scenario: options.scenario ?? `Situation ${status}`,
      script: 'Réponse de test',
      status,
      score: status === 'published' ? 90 : null,
      feedback: options.feedback ?? null,
      reviewedAt: status === 'published' ? new Date() : null,
    })
    .returning();
  return row.id as number;
}

async function insertOpenAttempt(options: { reviewedAt?: Date | null } = {}): Promise<number> {
  const [answer] = await db
    .insert(schema.trainingOpenAnswers)
    .values({
      moduleId,
      key: `open-guard-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      prompt: 'Expliquez la règle de contact.',
      maxScore: 10,
    })
    .returning();
  const [attempt] = await db
    .insert(schema.trainingAttempts)
    .values({
      userId: agentId,
      assessmentType: 'open',
      assessmentId: answer.id,
      score: options.reviewedAt ? 50 : 0,
      passed: Boolean(options.reviewedAt),
      answers: [],
      rubricScores: {},
      reviewedAt: options.reviewedAt ?? null,
    })
    .returning();
  return attempt.id as number;
}

async function activeCertificationCount(userId: number): Promise<number> {
  const result = await db.execute(sql`
    SELECT COUNT(*)::int AS count
      FROM training_certifications
     WHERE user_id = ${userId} AND status = 'active' AND revoked_at IS NULL
  `);
  return Number((result.rows as Array<{ count: number }>)?.[0]?.count ?? 0);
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

  adminId = await insertUser('Admin Gardes', 'admin-guards@test.ch', 'admin');
  agentId = await insertUser('Agent Gardes', 'agent-guards@test.ch', 'agent');
  certAgentId = await insertUser('Agent Certif Gardes', 'cert-guards@test.ch', 'agent');
  lookupAgentId = await insertUser('Agent Lookup', 'lookup-guards@test.ch', 'agent');

  const [program] = await db
    .insert(schema.trainingPrograms)
    .values({
      key: 'crm-guards',
      title: 'Programme Gardes',
      version: 'fr-v1',
      locale: 'fr',
      status: 'published',
    })
    .returning();
  programId = program.id as number;

  const [module] = await db
    .insert(schema.trainingModules)
    .values({
      programId: program.id,
      key: 'm-guards',
      title: 'Module Gardes',
      objective: 'Vérifier les transitions',
    })
    .returning();
  moduleId = module.id as number;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-guards@test.ch');
  agentToken = await login('agent-guards@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

/* ======================================================================== *
 * RECRUTEMENT — MACHINE À ÉTATS DE LA DÉCISION ADMIN
 * ======================================================================== */

describe('Recrutement — décisions autorisées et interdites', () => {
  it('approuve une demande pending_admin, émet un seul lien et l’audite', async () => {
    const id = await insertCandidate({
      email: 'approve-pending@test.ch',
      status: 'pending_admin',
      confirmedAt: new Date(),
    });
    await insertToken(id, 'confirm_email', { usedAt: null, expiresInMs: 3_600_000 });

    const res = await auth(
      request(app).post(`/api/admin/recruitment/${id}/approve`),
      adminToken,
    ).send({ note: 'Profil validé' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.candidate.status).toBe('approved');
    expect(res.body.setPasswordLink).toMatch(/\/set-password\/[a-f0-9]{64}$/);

    const tokens = await tokensFor(id);
    const setPassword = tokens.filter((token) => token.purpose === 'set_password');
    expect(setPassword).toHaveLength(1);
    // Toute décision invalide les anciens liens ; le NOUVEAU lien de mot de
    // passe reste, lui, utilisable jusqu'à sa consommation.
    expect(setPassword[0].usedAt).toBeNull();
    expect(tokens.filter((token) => token.purpose === 'confirm_email').every((token) => token.usedAt !== null)).toBe(true);

    const audits = (await auditRows()).filter(
      (row) => row.action === 'approve' && row.after?.status === 'approved',
    );
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits[0].before).toMatchObject({ status: 'pending_admin' });
  });

  it('est idempotent sur une approbation déjà faite (aucun second lien)', async () => {
    const id = await insertCandidate({
      email: 'approve-twice@test.ch',
      status: 'approved',
      convertedUserId: null,
      decidedAt: new Date(),
    });
    const res = await auth(
      request(app).post(`/api/admin/recruitment/${id}/approve`),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.candidate.status).toBe('approved');
    expect(res.body.setPasswordLink).toBeNull();
    expect(await tokensFor(id)).toHaveLength(0);
  });

  it('refuse d’approuver une invitation non confirmée (invited / email_confirmed)', async () => {
    const invited = await insertCandidate({ email: 'approve-invited@test.ch', status: 'invited' });
    const confirmed = await insertCandidate({
      email: 'approve-confirmed@test.ch',
      status: 'email_confirmed',
    });

    for (const id of [invited, confirmed]) {
      const res = await auth(
        request(app).post(`/api/admin/recruitment/${id}/approve`),
        adminToken,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('not_ready');
      expect((await candidateRow(id)).status).not.toBe('approved');
    }
  });

  it('rejette une invitation encore ouverte, avant toute création de compte', async () => {
    const invited = await insertCandidate({ email: 'reject-invited@test.ch', status: 'invited' });
    const confirmed = await insertCandidate({
      email: 'reject-confirmed@test.ch',
      status: 'email_confirmed',
    });
    const pending = await insertCandidate({
      email: 'reject-pending@test.ch',
      status: 'pending_admin',
      confirmedAt: new Date(),
    });

    for (const id of [invited, confirmed, pending]) {
      const res = await auth(
        request(app).post(`/api/admin/recruitment/${id}/reject`),
        adminToken,
      ).send({ note: 'Pas disponible' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.candidate.status).toBe('rejected');
    }
  });

  it('refuse de rejouer un rejet ou de décider une demande expirée', async () => {
    const rejected = await insertCandidate({
      email: 'reject-rejected@test.ch',
      status: 'rejected',
      decidedAt: new Date(),
    });
    const expired = await insertCandidate({ email: 'reject-expired@test.ch', status: 'expired' });

    for (const [id, code] of [
      [rejected, 'already_rejected'],
      [expired, 'candidate_expired'],
    ] as const) {
      const res = await auth(
        request(app).post(`/api/admin/recruitment/${id}/reject`),
        adminToken,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(code);
    }

    const approveRejected = await auth(
      request(app).post(`/api/admin/recruitment/${rejected}/approve`),
      adminToken,
    );
    expect(approveRejected.status).toBe(409);
    expect(approveRejected.body.code).toBe('already_rejected');

    const approveExpired = await auth(
      request(app).post(`/api/admin/recruitment/${expired}/approve`),
      adminToken,
    );
    expect(approveExpired.status).toBe(409);
    expect(approveExpired.body.code).toBe('candidate_expired');
  });

  it('refuse TOUTE décision quand le compte est déjà créé', async () => {
    const id = await insertCandidate({
      email: 'decide-account-created@test.ch',
      status: 'account_created',
      convertedUserId: lookupAgentId,
      decidedAt: new Date(),
    });

    for (const action of ['approve', 'reject'] as const) {
      const res = await auth(
        request(app).post(`/api/admin/recruitment/${id}/${action}`),
        adminToken,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('already_created');
    }
  });

  it('rejette un approved sans compte : tokens révoqués et audit', async () => {
    const id = await insertCandidate({
      email: 'reject-approved-clean@test.ch',
      status: 'approved',
      convertedUserId: null,
      decidedAt: new Date(),
    });
    await insertToken(id, 'confirm_email', { expiresInMs: 3_600_000 });
    await insertToken(id, 'set_password', { expiresInMs: 3_600_000 });

    const res = await auth(
      request(app).post(`/api/admin/recruitment/${id}/reject`),
      adminToken,
    ).send({ note: 'Finalement refusé' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.candidate.status).toBe('rejected');

    const tokens = await tokensFor(id);
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((token) => token.usedAt !== null)).toBe(true);

    const audits = (await auditRows()).filter((row) => row.action === 'reject');
    expect(audits.some((row) => row.before?.status === 'approved')).toBe(true);
  });

  it('refuse de rejeter un approved si un compte existe déjà pour cet email', async () => {
    const id = await insertCandidate({
      email: 'agent-guards@test.ch',
      status: 'approved',
      convertedUserId: null,
      decidedAt: new Date(),
    });

    const res = await auth(
      request(app).post(`/api/admin/recruitment/${id}/reject`),
      adminToken,
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('account_exists');
    expect((await candidateRow(id)).status).toBe('approved');
  });

  it('refuse de rejeter un approved déjà converti en compte', async () => {
    const id = await insertCandidate({
      email: 'reject-approved-converted@test.ch',
      status: 'approved',
      convertedUserId: lookupAgentId,
      decidedAt: new Date(),
    });

    const res = await auth(
      request(app).post(`/api/admin/recruitment/${id}/reject`),
      adminToken,
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_created');
    expect((await candidateRow(id)).status).toBe('approved');
  });
});

describe('Recrutement — expiration des demandes mortes', () => {
  it('expire un pending_admin inactif > 30 jours et invalide ses tokens', async () => {
    const old = new Date(Date.now() - 31 * 86_400_000);
    const id = await insertCandidate({
      email: 'pending-stale@test.ch',
      status: 'pending_admin',
      confirmedAt: old,
      createdAt: old,
      updatedAt: old,
    });
    const token = await insertToken(id, 'confirm_email', { expiresInMs: 3_600_000 });

    await expireStaleInvitations();

    expect((await candidateRow(id)).status).toBe('expired');
    const [row] = await tokensFor(id);
    expect(row.usedAt).not.toBeNull();
    expect(row.tokenHash).toBe(token.hash);
  });

  it('ne touche pas un pending_admin de moins de 30 jours', async () => {
    const recent = new Date(Date.now() - 29 * 86_400_000);
    const id = await insertCandidate({
      email: 'pending-fresh@test.ch',
      status: 'pending_admin',
      confirmedAt: recent,
      createdAt: recent,
      updatedAt: recent,
    });

    await expireStaleInvitations();
    expect((await candidateRow(id)).status).toBe('pending_admin');
  });

  it('n’expire pas un approved ancien si un lien de mot de passe actif a moins de 24 h', async () => {
    const old = new Date(Date.now() - 40 * 86_400_000);
    const id = await insertCandidate({
      email: 'approved-fresh-link@test.ch',
      status: 'approved',
      convertedUserId: null,
      createdAt: old,
      decidedAt: old,
      updatedAt: old,
    });
    await insertToken(id, 'set_password', {
      createdAgoMs: 3_600_000,
      expiresInMs: 23 * 3_600_000,
    });

    await expireStaleInvitations();
    expect((await candidateRow(id)).status).toBe('approved');
  });

  it('expire un approved ancien sans lien actif, ou dont le lien est déjà mort', async () => {
    const old = new Date(Date.now() - 40 * 86_400_000);
    const noLink = await insertCandidate({
      email: 'approved-no-link@test.ch',
      status: 'approved',
      convertedUserId: null,
      createdAt: old,
      decidedAt: old,
      updatedAt: old,
    });
    const deadLink = await insertCandidate({
      email: 'approved-dead-link@test.ch',
      status: 'approved',
      convertedUserId: null,
      createdAt: old,
      decidedAt: old,
      updatedAt: old,
    });
    await insertToken(deadLink, 'set_password', {
      createdAgoMs: 30 * 3_600_000,
      expiresInMs: -6 * 3_600_000,
    });

    await expireStaleInvitations();
    expect((await candidateRow(noLink)).status).toBe('expired');
    expect((await candidateRow(deadLink)).status).toBe('expired');
  });

  it('conserve la règle historique : invitation non confirmée expirée après 7 jours', async () => {
    const old = new Date(Date.now() - 8 * 86_400_000);
    const id = await insertCandidate({
      email: 'invited-stale@test.ch',
      status: 'invited',
      createdAt: old,
      updatedAt: old,
    });
    await insertToken(id, 'confirm_email', { expiresInMs: 3_600_000 });

    await expireStaleInvitations();
    expect((await candidateRow(id)).status).toBe('expired');
    const [row] = await tokensFor(id);
    expect(row.usedAt).not.toBeNull();
  });
});

describe('Recrutement — non-régression', () => {
  it('accepte une demande publique puis l’approuve', async () => {
    const requestRes = await request(app)
      .post('/api/public/recruitment/request-access')
      .send({
        name: 'Non Régression',
        email: 'non-regression@test.ch',
        phone: '+41790001999',
        city: 'Genève',
        consent: true,
      });
    expect(requestRes.status, JSON.stringify(requestRes.body)).toBe(201);

    const [row] = await db
      .select()
      .from(schema.recruitmentCandidates)
      .where(sql`${schema.recruitmentCandidates.emailNormalized} = 'non-regression@test.ch'`)
      .limit(1);
    expect(row.status).toBe('pending_admin');

    const approved = await auth(
      request(app).post(`/api/admin/recruitment/${row.id}/approve`),
      adminToken,
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.candidate.status).toBe('approved');
    expect(approved.body.setPasswordLink).toMatch(/\/set-password\/[a-f0-9]{64}$/);
  });
});

/* ======================================================================== *
 * JEUX DE RÔLE — REVUE UNIQUEMENT DEPUIS submitted
 * ======================================================================== */

describe('Formation — états de relecture d’un jeu de rôle', () => {
  it('publie un submitted et renvoie un submitted en draft', async () => {
    const publishId = await insertRoleplay('submitted');
    const published = await auth(
      request(app).post(`/api/admin/training/roleplays/${publishId}/review`),
      adminToken,
    ).send({ action: 'publish', score: 84, feedback: 'Bien' });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body).toMatchObject({ status: 'published', score: 84, reviewerUserId: adminId });

    const sendBackId = await insertRoleplay('submitted');
    const sentBack = await auth(
      request(app).post(`/api/admin/training/roleplays/${sendBackId}/review`),
      adminToken,
    ).send({ action: 'send_back', feedback: 'À retravailler' });
    expect(sentBack.status, JSON.stringify(sentBack.body)).toBe(200);
    expect(sentBack.body.status).toBe('draft');
  });

  it('refuse draft, renvoyé et published avec 409 invalid_roleplay_state', async () => {
    const draftId = await insertRoleplay('draft');
    const rejectedId = await insertRoleplay('draft', { feedback: 'Déjà renvoyé' });
    const publishedId = await insertRoleplay('published');

    for (const [id, action] of [
      [draftId, 'publish'],
      [draftId, 'send_back'],
      [rejectedId, 'publish'],
      [rejectedId, 'send_back'],
      [publishedId, 'publish'],
      [publishedId, 'send_back'],
    ] as const) {
      const body: Record<string, unknown> = { action };
      if (action === 'publish') body.score = 75;
      else body.feedback = 'Tentative invalide';

      const res = await auth(
        request(app).post(`/api/admin/training/roleplays/${id}/review`),
        adminToken,
      ).send(body);
      expect(res.status, `${action} sur ${id}`).toBe(409);
      expect(res.body.code, `${action} sur ${id}`).toBe('invalid_roleplay_state');
    }

    // Aucun état n'a bougé.
    const rows = await db
      .select({ id: schema.trainingRoleplays.id, status: schema.trainingRoleplays.status })
      .from(schema.trainingRoleplays)
      .where(sql`${schema.trainingRoleplays.id} IN (${draftId}, ${rejectedId}, ${publishedId})`);
    const statusById = new Map(rows.map((row: any) => [Number(row.id), row.status]));
    expect(statusById.get(draftId)).toBe('draft');
    expect(statusById.get(rejectedId)).toBe('draft');
    expect(statusById.get(publishedId)).toBe('published');
  });

  it('audite uniquement les deux relectures réellement appliquées', async () => {
    const audits = (await auditRows()).filter(
      (row) => row.action === 'review_publish' || row.action === 'review_send_back',
    );
    expect(audits.length).toBe(2);
  });

  it('non-régression : un jeu créé et soumis par l’agent reste publiable', async () => {
    const created = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      moduleKey: 'm-guards',
      scenario: 'Client mécontent après un retard',
      script: 'Je reconnais le retard et propose une action concrète.',
      status: 'submitted',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.status).toBe('submitted');

    const published = await auth(
      request(app).post(`/api/admin/training/roleplays/${created.body.id}/review`),
      adminToken,
    ).send({ action: 'publish', score: 91, feedback: 'Très bonne reformulation' });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');
  });
});

/* ======================================================================== *
 * NOTATION — UNE TENTATIVE NE SE NOTE QU'UNE FOIS
 * ======================================================================== */

describe('Formation — double notation d’une tentative', () => {
  it('note une fois, refuse la seconde, puis accepte un forçage admin audité', async () => {
    const attemptId = await insertOpenAttempt();

    const first = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${attemptId}/grade`),
      adminToken,
    ).send({ points: 8, feedback: 'Première note' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.score).toBe(80);

    const second = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${attemptId}/grade`),
      adminToken,
    ).send({ points: 9, feedback: 'Tentative de renotation' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('already_graded');

    const stored = await db.execute(sql`
      SELECT score, reviewer_id, reviewed_at
        FROM training_attempts
       WHERE id = ${attemptId}
    `);
    expect(stored.rows?.[0]).toMatchObject({ score: 80, reviewer_id: adminId });
    expect(stored.rows?.[0]?.reviewed_at).not.toBeNull();

    const forced = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${attemptId}/grade`),
      adminToken,
    ).send({ points: 9, feedback: 'Renotation motivée', force: true });
    expect(forced.status, JSON.stringify(forced.body)).toBe(200);
    expect(forced.body.score).toBe(90);

    const audits = (await auditRows()).filter(
      (row) => row.action === 'training_attempt_grade',
    );
    // Deux notations ont réussi : la première et le forçage. Le refus 409 ne
    // crée volontairement aucune trace (rien n'a changé).
    expect(audits.length).toBe(2);
    // L'audit du forçage conserve la note précédente, pas un `null` mensonger.
    const forcedAudit = audits[audits.length - 1];
    expect(forcedAudit.before).toMatchObject({ score: 80, reviewerId: adminId });
    expect(forcedAudit.before.reviewedAt).not.toBeNull();
    expect(forcedAudit.after).toMatchObject({ score: 90, forced: true, reviewerId: adminId });
  });

  it('refuse le forçage sur une tentative jamais notée comme une renotation', async () => {
    const attemptId = await insertOpenAttempt();
    const graded = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${attemptId}/grade`),
      adminToken,
    ).send({ points: 7, force: true });
    expect(graded.status, JSON.stringify(graded.body)).toBe(200);
    expect(graded.body.score).toBe(70);
  });

  it('non-régression : un QCM reste non notable manuellement', async () => {
    const [quiz] = await db
      .insert(schema.trainingQuizzes)
      .values({ moduleId, programId, key: `quiz-guards-${Date.now()}`, title: 'Quiz Gardes' })
      .returning();
    const [attempt] = await db
      .insert(schema.trainingAttempts)
      .values({
        userId: agentId,
        quizId: quiz.id,
        assessmentType: 'quiz',
        score: 100,
        passed: true,
        answers: [],
      })
      .returning();

    const res = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${attempt.id}/grade`),
      adminToken,
    ).send({ points: 5 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('attempt_not_gradable');
  });
});

/* ======================================================================== *
 * CERTIFICATION — UNE SEULE ACTIVE PAR UTILISATEUR
 * ======================================================================== */

describe('Formation — unicité de la certification active', () => {
  it('refuse un second grant actif, puis l’autorise après révocation', async () => {
    const grant = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: certAgentId,
      source: 'admin_override',
      reason: 'Décision de direction',
    });
    expect(grant.status, JSON.stringify(grant.body)).toBe(201);
    expect(grant.body.certification).toMatchObject({ status: 'active', source: 'admin_override' });

    const duplicate = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: certAgentId,
      source: 'admin_override',
      reason: 'Deuxième décision',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('active_certification_exists');
    expect(await activeCertificationCount(certAgentId)).toBe(1);

    const revoked = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({ action: 'revoke', userId: certAgentId, reason: 'Contrôle qualité' });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.certification.status).toBe('revoked');
    expect(await activeCertificationCount(certAgentId)).toBe(0);

    const regrant = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: certAgentId,
      source: 'admin_override',
      reason: 'Nouvelle décision après retrait',
    });
    expect(regrant.status, JSON.stringify(regrant.body)).toBe(201);
    expect(await activeCertificationCount(certAgentId)).toBe(1);
  });

  it('l’index unique partiel refuse un second actif même en SQL direct', async () => {
    const indexAgentId = await insertUser(
      'Agent Index',
      'index-guards@test.ch',
      'agent',
    );

    await db.execute(sql`
      INSERT INTO training_certifications
        (user_id, level, source, status, score, issued_at, content_version, capabilities)
      VALUES (${indexAgentId}, 'N1', 'legacy', 'active', NULL, NOW(), 'legacy-n1-v1', '["call"]'::jsonb)
    `);

    await expect(
      db.execute(sql`
        INSERT INTO training_certifications
          (user_id, level, source, status, score, issued_at, content_version, capabilities)
        VALUES (${indexAgentId}, 'N1', 'legacy', 'active', NULL, NOW(), 'legacy-n1-v1', '["call"]'::jsonb)
      `),
    ).rejects.toThrow(/training_certifications_active_user_uq/);

    const definition = await db.execute(sql`
      SELECT indexdef
        FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname = 'training_certifications_active_user_uq'
    `);
    const indexdef = String((definition.rows as any[])?.[0]?.indexdef ?? '');
    expect(indexdef).toContain('UNIQUE');
    expect(indexdef).toContain('user_id');
    expect(indexdef).toContain("status = 'active'");
    expect(indexdef).toContain('revoked_at IS NULL');
  });

  it('une révocation préalable ne bloque pas un nouveau grant (index partiel)', async () => {
    const [row] = await db
      .insert(schema.trainingCertifications)
      .values({
        userId: lookupAgentId,
        level: 'N1',
        source: 'admin_override',
        status: 'revoked',
        issuedAt: new Date(Date.now() - 86_400_000),
        revokedAt: new Date(),
        revokeReason: 'Retrait antérieur',
        capabilities: ['call'],
      })
      .returning();

    const active = await db
      .insert(schema.trainingCertifications)
      .values({
        userId: lookupAgentId,
        level: 'N1',
        source: 'admin_override',
        status: 'active',
        issuedAt: new Date(),
        capabilities: ['call'],
      })
      .returning();
    expect(active[0].id).toBeGreaterThan(row.id);
  });

  it('non-régression : deux utilisateurs distincts peuvent être certifiés', async () => {
    const res = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: lookupAgentId,
      source: 'admin_override',
      reason: 'Second compte certifié',
    });
    // lookupAgentId a déjà une active posée directement : le service la voit.
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('active_certification_exists');

    const other = await insertUser('Autre Certifié', 'other-cert-guards@test.ch', 'agent');
    const granted = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: other,
      source: 'admin_override',
      reason: 'Compte distinct',
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);
    expect(granted.body.certification.status).toBe('active');
  });
});
