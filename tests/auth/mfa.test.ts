import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { generateMfaTicket, generateToken } from '../../server/utils/jwt.js';
import { generateTotpCode } from '../../server/utils/totp.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  isAdminMfaEnforced,
  MfaDecryptionError,
} from '../../server/utils/mfaCrypto.js';

/**
 * MFA admin — parcours HTTP réels sur l'application Express et PGlite.
 *
 * Ce que la suite verrouille :
 *   - le login admin renvoie un ticket MFA, JAMAIS une session avant le code ;
 *   - l'enrôlement (QR + secret), la confirmation et les 10 codes de récupération ;
 *   - vérification TOTP, anti-rejeu, codes de récupération à usage unique ;
 *   - verrouillage 5 échecs / 15 min et limiteur de débit ;
 *   - barrière middleware 401 `mfa_enrollment_required` / `mfa_required` ;
 *   - un agent non enrôlé n'est pas affecté par la politique admin ;
 *   - désactivation (mot de passe + code), refus admin imposé, régénération ;
 *   - reset admin (`confirm`, audit, `token_version`, suppression des lignes) ;
 *   - aucun secret/code dans les réponses de challenge ni dans le journal d'audit.
 *
 * L'horloge système est simulée (`Date` seulement) : les pas TOTP avancent de
 * 30 s entre les actions sans rendre la suite lente ni dépendante de l'heure
 * réelle. Les timers réseau d'Express/supertest restent réels.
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

const PASSWORD = 'mfa-test-password-123';
const CLOCK_START_MS = Date.UTC(2026, 0, 1, 0, 0, 15); // 15 s après un pas de 30 s

// PGlite + bcrypt (10 hachages par enrôlement) dépassent 60 s sur une machine
// déjà chargée ; ce délai reste propre à ce fichier.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let app: any;
let pg: PGlite;
let db: any;
let clockMs = CLOCK_START_MS;

function advanceTotpStep(seconds = 30): void {
  clockMs += seconds * 1000;
  vi.setSystemTime(new Date(clockMs));
}

function setEnforcement(enabled: boolean): void {
  process.env.MFA_ENFORCE_ADMINS = enabled ? 'true' : 'false';
}

async function createUser(email: string, role: 'admin' | 'agent' = 'agent') {
  const [user] = await db
    .insert(schema.users)
    .values({
      name: email,
      email,
      password: await hashPassword(PASSWORD),
      role,
    })
    .returning();
  return user;
}

function login(email: string, password = PASSWORD) {
  return request(app).post('/api/auth/login').send({ email, password });
}

function me(token: string) {
  return request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
}

function mfaStart(payload: { mfaToken?: string; token?: string }) {
  let req = request(app).post('/api/auth/mfa/enroll/start');
  if (payload.token) req = req.set('Authorization', `Bearer ${payload.token}`);
  return req.send(payload.mfaToken ? { mfaToken: payload.mfaToken } : {});
}

function mfaConfirm(payload: { mfaToken?: string; token?: string; code: string }) {
  let req = request(app).post('/api/auth/mfa/enroll/confirm');
  if (payload.token) req = req.set('Authorization', `Bearer ${payload.token}`);
  return req.send({
    ...(payload.mfaToken ? { mfaToken: payload.mfaToken } : {}),
    code: payload.code,
  });
}

function mfaVerify(mfaToken: string, code: string, method?: 'totp' | 'recovery') {
  return request(app)
    .post('/api/auth/mfa/verify')
    .send({ mfaToken, code, ...(method ? { method } : {}) });
}

/** Enrôlement d'un agent depuis une session normale (politique désactivée). */
async function enrollAgent(email: string) {
  const user = await createUser(email, 'agent');
  const session = await login(email);
  expect(session.status, JSON.stringify(session.body)).toBe(200);
  expect(session.body.token).toBeTruthy();

  const start = await mfaStart({ token: session.body.token });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  expect(start.body.secret).toMatch(/^[A-Z2-7]{32}$/);
  expect(start.body.otpauthUri).toContain('otpauth://totp/');
  expect(start.body.qrDataUrl).toMatch(/^data:image\/png;base64,/);

  advanceTotpStep();
  const confirm = await mfaConfirm({
    token: session.body.token,
    code: generateTotpCode(start.body.secret),
  });
  expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
  expect(confirm.body.recoveryCodes).toHaveLength(10);

  return {
    user,
    secret: start.body.secret as string,
    recoveryCodes: confirm.body.recoveryCodes as string[],
    token: confirm.body.token as string,
    sessionToken: session.body.token as string,
  };
}

/** Enrôlement forcé d'un admin à partir du ticket `mfa_enroll` du login. */
async function enrollForcedAdmin(email: string) {
  const user = await createUser(email, 'admin');
  const challenge = await login(email);
  expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
  expect(challenge.body.enrollmentRequired).toBe(true);
  expect(challenge.body.mfaToken).toBeTruthy();

  const start = await mfaStart({ mfaToken: challenge.body.mfaToken });
  expect(start.status, JSON.stringify(start.body)).toBe(200);

  advanceTotpStep();
  const confirm = await mfaConfirm({
    mfaToken: challenge.body.mfaToken,
    code: generateTotpCode(start.body.secret),
  });
  expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);

  return {
    user,
    secret: start.body.secret as string,
    recoveryCodes: confirm.body.recoveryCodes as string[],
    token: confirm.body.token as string,
  };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(clockMs));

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

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
});

afterEach(() => {
  setEnforcement(false);
});

afterAll(async () => {
  try {
    await pg?.close();
  } finally {
    vi.useRealTimers();
  }
});

describe('MFA — chiffrement au repos et politique', () => {
  it('chiffre en AES-256-GCM avec une IV aléatoire et une AAD liée au compte', () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const first = encryptTotpSecret(secret, 42);
    const second = encryptTotpSecret(secret, 42);

    expect(first).toMatch(/^enc:v1:/);
    expect(second).not.toBe(first); // IV aléatoire
    expect(first).not.toContain(secret);
    expect(decryptTotpSecret(first, 42)).toBe(secret);

    // L'AAD `user-totp:<id>` interdit de déchiffrer la ligne d'un autre compte.
    expect(() => decryptTotpSecret(first, 43)).toThrow(MfaDecryptionError);
    expect(() => decryptTotpSecret(`${first}AA`, 42)).toThrow(MfaDecryptionError);
  });

  it('applique la politique : production par défaut, surcharge explicite', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousEnforce = process.env.MFA_ENFORCE_ADMINS;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.MFA_ENFORCE_ADMINS;
      expect(isAdminMfaEnforced()).toBe(true);

      process.env.MFA_ENFORCE_ADMINS = 'false';
      expect(isAdminMfaEnforced()).toBe(false);

      process.env.NODE_ENV = 'test';
      delete process.env.MFA_ENFORCE_ADMINS;
      expect(isAdminMfaEnforced()).toBe(false);
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
      if (previousEnforce === undefined) delete process.env.MFA_ENFORCE_ADMINS;
      else process.env.MFA_ENFORCE_ADMINS = previousEnforce;
    }
  });
});

describe('MFA — login admin', () => {
  it('laisse passer un admin sans MFA quand la politique est désactivée', async () => {
    setEnforcement(false);
    await createUser('admin.plain@mfa.test', 'admin');

    const res = await login('admin.plain@mfa.test');
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.mfaRequired).toBeUndefined();
    expect((await me(res.body.token)).status).toBe(200);
  });

  it('impose l’enrôlement d’un admin : ticket, QR, codes, session amr', async () => {
    setEnforcement(true);
    const user = await createUser('admin.force@mfa.test', 'admin');

    const challenge = await login(user.email);
    expect(challenge.status).toBe(200);
    expect(challenge.body).toMatchObject({
      mfaRequired: true,
      enrollmentRequired: true,
      methods: ['totp'],
      expiresIn: 300,
    });
    expect(challenge.body.token).toBeUndefined();
    expect(JSON.stringify(challenge.body)).not.toContain('secret');

    // Un ticket `mfa_enroll` n'est pas une session API.
    expect((await me(challenge.body.mfaToken)).status).toBe(401);

    const start = await mfaStart({ mfaToken: challenge.body.mfaToken });
    expect(start.status).toBe(200);
    expect(start.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(start.body.otpauthUri).toContain('otpauth://totp/');
    expect(start.body.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(start.body.expiresIn).toBe(900);

    advanceTotpStep();
    const confirm = await mfaConfirm({
      mfaToken: challenge.body.mfaToken,
      code: generateTotpCode(start.body.secret),
    });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
    expect(confirm.body.enabled).toBe(true);
    expect(confirm.body.recoveryCodes).toHaveLength(10);
    expect(confirm.body.token).toBeTruthy();

    // Session complète : la barrière MFA la reconnaît (amr contient totp).
    expect((await me(confirm.body.token)).status).toBe(200);

    const status = await request(app)
      .get('/api/auth/mfa/status')
      .set('Authorization', `Bearer ${confirm.body.token}`);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      enabled: true,
      enforced: true,
      recoveryCodesRemaining: 10,
      pendingEnrollment: false,
    });
    // Aucune trace du secret chiffré dans le statut.
    expect(JSON.stringify(status.body)).not.toContain('secretEncrypted');
    expect(JSON.stringify(status.body)).not.toContain('pendingSecretEncrypted');
  });

  it('refuse un ticket MFA comme Bearer de session (verifyToken rejette purpose)', async () => {
    setEnforcement(false);
    const user = await createUser('ticket.bearer@mfa.test', 'agent');
    const ticket = generateMfaTicket(
      { userId: user.id, email: user.email, role: 'agent', ver: user.tokenVersion },
      'mfa',
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${ticket}`);
    expect(res.status).toBe(401);
  });
});

describe('MFA — barrière middleware', () => {
  it('401 mfa_enrollment_required pour un admin non enrôlé, mfa_required si MFA actif', async () => {
    setEnforcement(false);
    const plainAdmin = await createUser('admin.gate@mfa.test', 'admin');
    const plainLogin = await login(plainAdmin.email);
    expect(plainLogin.status).toBe(200);

    // Jeton émis avant l'activation de la politique : refus d'enrôlement.
    setEnforcement(true);
    const enrollmentGate = await me(plainLogin.body.token);
    expect(enrollmentGate.status).toBe(401);
    expect(enrollmentGate.body.code).toBe('mfa_enrollment_required');

    // MFA activé mais jeton fabriqué sans `amr` : refus MFA.
    setEnforcement(false);
    const enrolled = await enrollAgent('agent.gate@mfa.test');
    const withoutAmr = generateToken({
      userId: enrolled.user.id,
      email: enrolled.user.email,
      role: 'agent',
      ver: enrolled.user.tokenVersion,
    });
    setEnforcement(true);
    const mfaGate = await me(withoutAmr);
    expect(mfaGate.status).toBe(401);
    expect(mfaGate.body.code).toBe('mfa_required');
    expect((await me(enrolled.token)).status).toBe(200);

    // Un agent non enrôlé reste unaffected par la politique réservée aux admins.
    const agent = await createUser('agent.unaffected@mfa.test', 'agent');
    const agentLogin = await login(agent.email);
    expect(agentLogin.status).toBe(200);
    expect(agentLogin.body.token).toBeTruthy();
    expect((await me(agentLogin.body.token)).status).toBe(200);
  });
});

describe('MFA — vérification, rejeu, récupération', () => {
  it('challenge → code TOTP, anti-rejeu, code de récupération à usage unique', async () => {
    setEnforcement(false);
    const enrolled = await enrollAgent('agent.verify@mfa.test');
    expect(enrolled.recoveryCodes).toHaveLength(10);

    advanceTotpStep();
    const challenge = await login('agent.verify@mfa.test');
    expect(challenge.status).toBe(200);
    expect(challenge.body).toMatchObject({
      mfaRequired: true,
      enrollmentRequired: false,
      methods: ['totp', 'recovery'],
      expiresIn: 300,
    });
    expect(challenge.body.token).toBeUndefined();

    // Mauvais code : 401, un échec enregistré, jamais de session.
    const expected = generateTotpCode(enrolled.secret);
    const wrong = `${(Number(expected[0]) + 1) % 10}${expected.slice(1)}`;
    const invalid = await mfaVerify(challenge.body.mfaToken, wrong);
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe('mfa_invalid_code');
    expect(invalid.body.token).toBeUndefined();

    // Code valide : session complète.
    const verified = await mfaVerify(challenge.body.mfaToken, expected);
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.token).toBeTruthy();
    expect(verified.body.recoveryCodesRemaining).toBe(10);
    expect((await me(verified.body.token)).status).toBe(200);

    // Le renouvellement conserve `amr` : sinon la nouvelle session tomberait
    // aussitôt sous la barrière MFA.
    const refreshed = await request(app)
      .post('/api/auth/refresh')
      .set('Authorization', `Bearer ${verified.body.token}`);
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect((await me(refreshed.body.token)).status).toBe(200);

    // Rejeu du même code avec un NOUVEAU ticket : refusé.
    const replayChallenge = await login('agent.verify@mfa.test');
    const replay = await mfaVerify(replayChallenge.body.mfaToken, expected);
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('mfa_code_reused');

    // Code de récupération consommé une seule fois.
    const recoveryChallenge = await login('agent.verify@mfa.test');
    const recovery = await mfaVerify(recoveryChallenge.body.mfaToken, enrolled.recoveryCodes[0], 'recovery');
    expect(recovery.status, JSON.stringify(recovery.body)).toBe(200);
    expect(recovery.body.token).toBeTruthy();
    expect(recovery.body.recoveryCodesRemaining).toBe(9);

    const reuseChallenge = await login('agent.verify@mfa.test');
    const reuse = await mfaVerify(reuseChallenge.body.mfaToken, enrolled.recoveryCodes[0], 'recovery');
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('mfa_invalid_code');
  });

  it('verrouille après 5 échecs (429 + Retry-After) même avec le bon code', async () => {
    setEnforcement(false);
    const enrolled = await enrollAgent('agent.locked@mfa.test');
    advanceTotpStep();

    const challenge = await login('agent.locked@mfa.test');
    const real = generateTotpCode(enrolled.secret);
    const wrong = `${real[0] === '0' ? '1' : '0'}${real.slice(1)}`;
    for (let i = 0; i < 5; i += 1) {
      const res = await mfaVerify(challenge.body.mfaToken, wrong);
      expect(res.status).toBe(401);
    }

    const locked = await mfaVerify(challenge.body.mfaToken, generateTotpCode(enrolled.secret));
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('mfa_locked');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('n’écrit jamais le code ni le secret dans l’audit', async () => {
    setEnforcement(false);
    const enrolled = await enrollAgent('agent.audit@mfa.test');
    advanceTotpStep();
    const challenge = await login('agent.audit@mfa.test');
    const code = '111111';
    // On s'assure que ce n'est pas le bon code pour ce pas.
    const real = generateTotpCode(enrolled.secret);
    const wrong = real === code ? '222222' : code;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logs = '';
    try {
      await mfaVerify(challenge.body.mfaToken, wrong);
      logs = JSON.stringify([...errorSpy.mock.calls, ...logSpy.mock.calls]);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }

    expect(logs).not.toContain(wrong);
    expect(logs).not.toContain(enrolled.secret);

    const rows = await db
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'mfa_verify_failed'));
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(wrong);
    expect(serialized).not.toContain(enrolled.secret);
  });
});

describe('MFA — désactivation et codes de récupération', () => {
  it('désactive avec mot de passe + code, puis le login redevient simple', async () => {
    setEnforcement(false);
    const enrolled = await enrollAgent('agent.disable@mfa.test');
    advanceTotpStep();

    const disabled = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${enrolled.token}`)
      .send({ password: PASSWORD, code: generateTotpCode(enrolled.secret) });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(disabled.body.enabled).toBe(false);

    const status = await request(app)
      .get('/api/auth/mfa/status')
      .set('Authorization', `Bearer ${enrolled.token}`);
    expect(status.status).toBe(200);
    expect(status.body.enabled).toBe(false);

    const loginAgain = await login('agent.disable@mfa.test');
    expect(loginAgain.status).toBe(200);
    expect(loginAgain.body.token).toBeTruthy();
    expect(loginAgain.body.mfaRequired).toBeUndefined();
  });

  it('refuse la désactivation d’un admin tant que MFA_ENFORCE_ADMINS est actif', async () => {
    setEnforcement(true);
    const admin = await enrollForcedAdmin('admin.disable@mfa.test');
    advanceTotpStep();

    const res = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ password: PASSWORD, code: generateTotpCode(admin.secret) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('mfa_enforced');

    const row = await db
      .select()
      .from(schema.userTotp)
      .where(eq(schema.userTotp.userId, admin.user.id));
    expect(row).toHaveLength(1);
    expect(row[0].enabledAt).not.toBeNull();
  });

  it('régénère 10 codes et invalide les anciens', async () => {
    setEnforcement(false);
    const enrolled = await enrollAgent('agent.regen@mfa.test');
    const oldCode = enrolled.recoveryCodes[0];

    const regenerated = await request(app)
      .post('/api/auth/mfa/recovery-codes/regenerate')
      .set('Authorization', `Bearer ${enrolled.token}`);
    expect(regenerated.status, JSON.stringify(regenerated.body)).toBe(200);
    expect(regenerated.body.recoveryCodes).toHaveLength(10);
    expect(regenerated.body.recoveryCodes).not.toContain(oldCode);

    advanceTotpStep();
    const oldChallenge = await login('agent.regen@mfa.test');
    const oldAttempt = await mfaVerify(oldChallenge.body.mfaToken, oldCode, 'recovery');
    expect(oldAttempt.status).toBe(401);

    const newChallenge = await login('agent.regen@mfa.test');
    const newAttempt = await mfaVerify(newChallenge.body.mfaToken, regenerated.body.recoveryCodes[0], 'recovery');
    expect(newAttempt.status, JSON.stringify(newAttempt.body)).toBe(200);
  });
});

describe('MFA — reset administrateur', () => {
  it('confirme, supprime les lignes, incrémente token_version et audite', async () => {
    setEnforcement(false);
    const admin = await createUser('admin.reset@mfa.test', 'admin');
    const adminLogin = await login(admin.email);
    expect(adminLogin.status).toBe(200);

    const target = await enrollAgent('agent.reset@mfa.test');
    const before = await db
      .select({ tokenVersion: schema.users.tokenVersion })
      .from(schema.users)
      .where(eq(schema.users.id, target.user.id));
    const beforeVersion = before[0].tokenVersion;

    const missingConfirm = await request(app)
      .post(`/api/auth/users/${target.user.id}/mfa/reset`)
      .set('Authorization', `Bearer ${adminLogin.body.token}`)
      .send({});
    expect(missingConfirm.status).toBe(400);
    expect(missingConfirm.body.code).toBe('confirmation_required');

    const reset = await request(app)
      .post(`/api/auth/users/${target.user.id}/mfa/reset`)
      .set('Authorization', `Bearer ${adminLogin.body.token}`)
      .send({ confirm: true });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.success).toBe(true);
    expect(reset.body.wasEnabled).toBe(true);
    expect(reset.body.sessionsRevoked).toBe(true);

    const totpRows = await db
      .select()
      .from(schema.userTotp)
      .where(eq(schema.userTotp.userId, target.user.id));
    expect(totpRows).toHaveLength(0);
    const recoveryRows = await db
      .select()
      .from(schema.userRecoveryCodes)
      .where(eq(schema.userRecoveryCodes.userId, target.user.id));
    expect(recoveryRows).toHaveLength(0);

    const after = await db
      .select({ tokenVersion: schema.users.tokenVersion })
      .from(schema.users)
      .where(eq(schema.users.id, target.user.id));
    expect(after[0].tokenVersion).toBe(beforeVersion + 1);

    // Toutes les sessions de la cible tombent immédiatement.
    expect((await me(target.token)).status).toBe(401);

    // Et le login redevient simple (MFA supprimé).
    const relogin = await login('agent.reset@mfa.test');
    expect(relogin.status).toBe(200);
    expect(relogin.body.token).toBeTruthy();
    expect(relogin.body.mfaRequired).toBeUndefined();

    const audits = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entityId, target.user.id),
          eq(schema.auditLog.action, 'mfa_reset'),
        ),
      );
    expect(audits).toHaveLength(1);
  });
});
