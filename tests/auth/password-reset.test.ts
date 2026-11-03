import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, asc, eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { authMiddleware } from '../../server/middleware/auth.js';
import { generateToken } from '../../server/utils/jwt.js';
import { comparePassword, hashPassword } from '../../server/utils/password.js';

/**
 * W2 — réinitialisation de mot de passe en libre-service.
 *
 * La base est un vrai PostgreSQL embarqué (PGlite) ; `server/db/index.js` est
 * remplacé par un proxy paresseux, comme dans tests/auth/session.test.ts. Les
 * routeurs sont montés sur une application Express minimale : ce test ne
 * dépend donc pas du montage `server/index.ts` (fait par W8) et peut vérifier
 * le contrat des routes publiques dès cette cellule.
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

const PUBLIC_APP_URL = 'https://crm.reset.test';
process.env.PUBLIC_APP_URL = PUBLIC_APP_URL;

const PASSWORD = 'initial-password-123';
const NEW_PASSWORD = 'brand-new-password-456';
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

let app: any;
let pg: PGlite;
let db: any;
let messages: typeof import('../../server/routes/passwordReset.js');
let users: Record<string, any> = {};

async function forgot(email?: string) {
  return request(app)
    .post('/api/auth/password/forgot')
    .send(email === undefined ? {} : { email });
}

async function resetPassword(token: string | undefined, password: string) {
  return request(app)
    .post('/api/auth/password/reset')
    .send(token === undefined ? { password } : { token, password });
}

async function outboxFor(email: string) {
  return db
    .select()
    .from(schema.emailOutbox)
    .where(eq(schema.emailOutbox.toEmail, email))
    .orderBy(asc(schema.emailOutbox.id));
}

async function tokenRowsFor(userId: number) {
  return db
    .select()
    .from(schema.passwordResetTokens)
    .where(eq(schema.passwordResetTokens.userId, userId))
    .orderBy(asc(schema.passwordResetTokens.id));
}

function extractToken(bodyHtml: string): string {
  const match = bodyHtml.match(/\/reset-password\/([A-Za-z0-9_-]+)/);
  if (!match) throw new Error(`aucun jeton dans le corps de l'e-mail : ${bodyHtml.slice(0, 200)}`);
  return match[1];
}

function sessionToken(user: { id: number; email: string }, role = 'agent', version = 0): string {
  return generateToken({ userId: user.id, email: user.email, role, ver: version } as any);
}

async function insertToken(userId: number, rawToken: string, expiresAt: Date) {
  const [row] = await db
    .insert(schema.passwordResetTokens)
    .values({ userId, tokenHash: sha256(rawToken), expiresAt })
    .returning();
  return row;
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

  const hash = await hashPassword(PASSWORD);
  const insertUser = async (name: string, email: string, role = 'agent') => {
    const [row] = await db
      .insert(schema.users)
      .values({ name, email, password: hash, role })
      .returning();
    return row;
  };

  users = {
    known: await insertUser('Compte connu', 'known@reset.test'),
    enumKnown: await insertUser('Compte énuméré', 'enum-known@reset.test'),
    invalidate: await insertUser('Compte invalidation', 'invalidate@reset.test'),
    expiry: await insertUser('Compte expiré', 'expiry@reset.test'),
    disabled: await insertUser('Compte désactivé', 'disabled@reset.test'),
    admin: await insertUser('Admin reset', 'admin@reset.test', 'admin'),
  };
  await db
    .update(schema.users)
    .set({ disabledAt: new Date() })
    .where(eq(schema.users.id, users.disabled.id));

  messages = await import('../../server/routes/passwordReset.js');
  const loopRoutes = (await import('../../server/routes/loop.js')).default;

  app = express();
  app.use(express.json());
  app.use('/api/auth', messages.default);
  app.use('/api', loopRoutes);
  // Route de session minimale : suffit à prouver que `token_version` coupe un
  // JWT déjà émis, sans dépendre du routeur /api/auth (modifié par W1).
  app.get('/api/test/session', authMiddleware, (req: any, res: any) => {
    res.json({ ok: true, userId: req.user?.userId ?? null });
  });
});

afterAll(async () => {
  await pg?.close();
});

describe('W2 — POST /api/auth/password/forgot', () => {
  it('répond 202 avec un corps identique pour connu / inconnu / désactivé (anti-énumération)', async () => {
    const known = await forgot(users.enumKnown.email);
    const unknown = await forgot('ghost@reset.test');
    const disabled = await forgot(users.disabled.email);

    for (const response of [known, unknown, disabled]) {
      expect(response.status).toBe(202);
      expect(response.body).toEqual({ message: messages.FORGOT_ACCEPTED_MESSAGE });
    }

    // Seul le compte ACTIF produit un e-mail. Un compte désactivé ne doit pas
    // disposer d'un chemin de réactivation déguisé en « mot de passe oublié ».
    expect(await outboxFor(users.enumKnown.email)).toHaveLength(1);
    expect(await outboxFor('ghost@reset.test')).toHaveLength(0);
    expect(await outboxFor(users.disabled.email)).toHaveLength(0);
    expect(await tokenRowsFor(users.disabled.id)).toHaveLength(0);
  });

  it('valide l’adresse e-mail avant toute consultation de compte', async () => {
    const missing = await forgot();
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'Email invalide' });

    const malformed = await forgot('pas-un-email');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ error: 'Email invalide' });
  });
});

describe('W2 — POST /api/auth/password/reset', () => {
  it('ne stocke que le SHA-256, expire en 60 min, consomme le jeton et coupe l’ancienne session', async () => {
    const oldToken = sessionToken(users.known);
    const beforeReset = await request(app)
      .get('/api/test/session')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(beforeReset.status).toBe(200);

    const asked = await forgot(users.known.email);
    expect(asked.status).toBe(202);

    const outbox = await outboxFor(users.known.email);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].template).toBe('password_reset');
    expect(outbox[0].subject).not.toContain('reset-password');
    expect(outbox[0].bodyHtml).toContain(`${PUBLIC_APP_URL}/reset-password/`);

    const rawToken = extractToken(outbox[0].bodyHtml);
    expect(rawToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(outbox[0].dedupeKey).toContain(sha256(rawToken));

    const rows = await tokenRowsFor(users.known.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    // Le jeton en clair n'est JAMAIS en base : seule son empreinte de 64 hex.
    expect(row.tokenHash).toBe(sha256(rawToken));
    expect(row.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.tokenHash).not.toBe(rawToken);
    expect(row.usedAt).toBeNull();
    // `created_at` vient de NOW() côté base ; PGlite le relit dans le fuseau
    // local du process, ce qui rend le delta expires_at - created_at dépendant
    // de la machine de test. On vérifie donc l'échéance par rapport à l'horloge
    // applicative, qui est celle utilisée par `consumePasswordResetToken`.
    const ttl = row.expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThanOrEqual(PASSWORD_RESET_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(PASSWORD_RESET_TTL_MS + 5_000);
    expect(row.requestedIpHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.requestedIpHash).not.toContain('127.0.0.1');

    const ok = await resetPassword(rawToken, NEW_PASSWORD);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ success: true });
    expect(JSON.stringify(ok.body)).not.toContain(rawToken);

    const [stored] = await db
      .select({ password: schema.users.password, tokenVersion: schema.users.tokenVersion })
      .from(schema.users)
      .where(eq(schema.users.id, users.known.id));
    expect(await comparePassword(NEW_PASSWORD, stored.password)).toBe(true);
    expect(await comparePassword(PASSWORD, stored.password)).toBe(false);
    expect(stored.tokenVersion).toBe(users.known.tokenVersion + 1);

    const afterConsume = await tokenRowsFor(users.known.id);
    expect(afterConsume[0].usedAt).not.toBeNull();

    // Un JWT émis AVANT la réinitialisation est immédiatement révoqué par
    // token_version ; un poste resté connecté doit se reconnecter.
    const oldSession = await request(app)
      .get('/api/test/session')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(oldSession.status).toBe(401);

    // Usage unique : le même lien rejoué échoue avec le message générique.
    const replay = await resetPassword(rawToken, 'another-password-789');
    expect(replay.status).toBe(400);
    expect(replay.body).toEqual({ error: messages.INVALID_RESET_TOKEN_ERROR });

    const auditRows = await db
      .select()
      .from(schema.auditLog)
      .where(and(
        eq(schema.auditLog.entity, 'users'),
        eq(schema.auditLog.entityId, users.known.id),
        eq(schema.auditLog.action, 'password_reset_self'),
      ));
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].actorUserId).toBe(users.known.id);
  });

  it('invalide les jetons précédents à chaque nouvelle demande', async () => {
    expect((await forgot(users.invalidate.email)).status).toBe(202);
    expect((await forgot(users.invalidate.email)).status).toBe(202);

    const outbox = await outboxFor(users.invalidate.email);
    expect(outbox).toHaveLength(2);
    const firstToken = extractToken(outbox[0].bodyHtml);
    const secondToken = extractToken(outbox[1].bodyHtml);
    expect(firstToken).not.toBe(secondToken);

    const rows = await tokenRowsFor(users.invalidate.id);
    expect(rows).toHaveLength(2);
    expect(rows[0].usedAt).not.toBeNull();
    expect(rows[1].usedAt).toBeNull();

    const oldLink = await resetPassword(firstToken, 'invalidate-password-1');
    expect(oldLink.status).toBe(400);
    expect(oldLink.body).toEqual({ error: messages.INVALID_RESET_TOKEN_ERROR });

    const freshLink = await resetPassword(secondToken, 'invalidate-password-2');
    expect(freshLink.status).toBe(200);
  });

  it('refuse un jeton expiré sans toucher au mot de passe ni au compteur de session', async () => {
    const rawToken = 'expired-token-for-tests';
    const row = await insertToken(users.expiry.id, rawToken, new Date(Date.now() - 1_000));

    const expired = await resetPassword(rawToken, 'expired-new-password');
    expect(expired.status).toBe(400);
    expect(expired.body).toEqual({ error: messages.INVALID_RESET_TOKEN_ERROR });

    const [stored] = await db
      .select({ password: schema.users.password, tokenVersion: schema.users.tokenVersion })
      .from(schema.users)
      .where(eq(schema.users.id, users.expiry.id));
    expect(await comparePassword(PASSWORD, stored.password)).toBe(true);
    expect(stored.tokenVersion).toBe(0);

    const [after] = await db
      .select({ usedAt: schema.passwordResetTokens.usedAt })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.id, row.id));
    expect(after.usedAt).toBeNull();
  });

  it('refuse un jeton valide si le compte a été désactivé entre-temps', async () => {
    const rawToken = 'disabled-account-token';
    const row = await insertToken(users.disabled.id, rawToken, new Date(Date.now() + 60 * 60_000));

    const response = await resetPassword(rawToken, 'disabled-new-password');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: messages.INVALID_RESET_TOKEN_ERROR });

    const [after] = await db
      .select({ usedAt: schema.passwordResetTokens.usedAt })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.id, row.id));
    expect(after.usedAt).toBeNull();

    const [stored] = await db
      .select({ password: schema.users.password, tokenVersion: schema.users.tokenVersion })
      .from(schema.users)
      .where(eq(schema.users.id, users.disabled.id));
    expect(await comparePassword(PASSWORD, stored.password)).toBe(true);
    expect(stored.tokenVersion).toBe(0);
  });

  it('valide le mot de passe sans consommer le jeton', async () => {
    const missingToken = await resetPassword(undefined, 'long-enough-password');
    expect(missingToken.status).toBe(400);
    expect(missingToken.body).toEqual({ error: messages.INVALID_RESET_TOKEN_ERROR });

    const rawToken = 'short-password-token';
    const row = await insertToken(users.expiry.id, rawToken, new Date(Date.now() + 60 * 60_000));

    const shortPassword = await resetPassword(rawToken, 'short');
    expect(shortPassword.status).toBe(400);
    expect(shortPassword.body).toEqual({ error: messages.PASSWORD_TOO_SHORT_ERROR });

    const [after] = await db
      .select({ usedAt: schema.passwordResetTokens.usedAt })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.id, row.id));
    expect(after.usedAt).toBeNull();
  });
});

describe('W2 — GET /api/admin/outbox', () => {
  it('masque le corps et la clé de déduplication des e-mails de réinitialisation', async () => {
    await db.insert(schema.emailOutbox).values({
      toEmail: 'digest@reset.test',
      subject: 'Digest de test',
      bodyHtml: '<p>Contenu de digest intact</p>',
      template: 'digest',
      dedupeKey: 'digest:test',
    });

    const adminToken = sessionToken(users.admin, 'admin');
    const rawToken = extractToken((await outboxFor(users.known.email))[0].bodyHtml);
    const response = await request(app)
      .get('/api/admin/outbox')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.outbox)).toBe(true);
    // Le jeton brut ne doit apparaître nulle part dans la réponse admin.
    expect(JSON.stringify(response.body)).not.toContain(rawToken);

    const resetRows = response.body.outbox.filter(
      (row: any) => row.template === 'password_reset',
    );
    expect(resetRows.length).toBeGreaterThan(0);
    for (const row of resetRows) {
      expect(row.bodyHtml).toBe(messages.REDACTED_PASSWORD_RESET_BODY);
      expect(row.dedupeKey).toBeNull();
      expect(JSON.stringify(row)).not.toContain('/reset-password/');
    }

    // Un autre template n'est pas altéré : la rédaction est ciblée.
    const digest = response.body.outbox.find((row: any) => row.dedupeKey === 'digest:test');
    expect(digest).toBeTruthy();
    expect(digest.bodyHtml).toBe('<p>Contenu de digest intact</p>');
  });
});

describe('W2 — limitation de débit', () => {
  it('limite forgot à 5 demandes / 15 min par IP + e-mail', async () => {
    const email = 'forgot-rate-limit@reset.test';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await forgot(email);
      expect(response.status).toBe(202);
    }

    const limited = await forgot(email);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited');
    expect(limited.body.scope).toBe('route');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('limite reset à 10 tentatives / 15 min par IP + préfixe d’empreinte du jeton', async () => {
    const token = 'rate-limited-reset-token';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await resetPassword(token, 'rate-limited-password');
      expect(response.status).toBe(400);
    }

    const limited = await resetPassword(token, 'rate-limited-password');
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited');
    expect(limited.body.scope).toBe('route');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});
