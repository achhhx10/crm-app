import { randomInt } from 'node:crypto';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { userRecoveryCodes, users, userTotp } from '../db/schema.js';
import { normalizeRole } from '../middleware/policy.js';
import { audit } from '../utils/audit.js';
import { generateToken } from '../utils/jwt.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  isAdminMfaEnforced,
} from '../utils/mfaCrypto.js';
import { comparePassword, hashPassword } from '../utils/password.js';
import {
  buildOtpauthUri,
  generateTotpSecret,
  TOTP_PERIOD_SECONDS,
  verifyTotpCode,
} from '../utils/totp.js';

/**
 * SERVICE MFA — la logique métier, hors HTTP.
 *
 * Les routes ne manipulent jamais directement le secret, les codes de
 * récupération ou `last_used_step` : elles délèguent ici et se contentent de
 * traduire les erreurs. Deux invariants portés par ce module :
 *
 *   1. Le secret TOTP n'est déchiffré qu'au moment de vérifier un code, et il
 *      n'apparaît jamais dans une réponse, une exception ou une ligne d'audit.
 *   2. Un code accepté est consommé (`last_used_step`) dans la même écriture
 *      que le succès : un rejeu — y compris avec un nouveau ticket MFA — est
 *      refusé.
 */

export const MFA_TICKET_TTL_SECONDS = 5 * 60;
export const MFA_MAX_FAILED_ATTEMPTS = 5;
export const MFA_LOCKOUT_MS = 15 * 60 * 1000;
export const MFA_RECOVERY_CODE_COUNT = 10;
export const MFA_ENROLLMENT_TTL_MS = 15 * 60 * 1000;
export const MFA_ISSUER = process.env.MFA_ISSUER?.trim() || 'CRM';

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_CODE_LENGTH = 8;

/** Erreur métier : le routeur la traduit en statut/code stables pour le front. */
export class MfaError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'MfaError';
  }
}

type UserRow = {
  id: number;
  email: string;
  role: string;
  password: string;
  disabledAt: Date | null;
  tokenVersion: number;
};

type TotpRow = typeof userTotp.$inferSelect;

function isLocked(row: TotpRow | undefined | null): row is TotpRow & { lockedUntil: Date } {
  return Boolean(row?.lockedUntil && row.lockedUntil.getTime() > Date.now());
}

function lockoutError(row: TotpRow & { lockedUntil: Date }): MfaError {
  const retryAfter = Math.max(1, Math.ceil((row.lockedUntil.getTime() - Date.now()) / 1000));
  return new MfaError(
    429,
    'mfa_locked',
    'Trop de tentatives MFA. Réessayez dans quelques minutes.',
    retryAfter,
  );
}

async function getUser(userId: number): Promise<UserRow | null> {
  const row = (await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      password: users.password,
      disabledAt: users.disabledAt,
      tokenVersion: users.tokenVersion,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1))[0];
  return row ?? null;
}

async function getTotpRow(userId: number): Promise<TotpRow | null> {
  const row = (await db.select().from(userTotp).where(eq(userTotp.userId, userId)).limit(1))[0];
  return row ?? null;
}

async function countUnusedRecoveryCodes(userId: number): Promise<number> {
  const row = (await db
    .select({ n: count() })
    .from(userRecoveryCodes)
    .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt))))[0];
  return Number(row?.n ?? 0);
}

/** Forme publique du statut MFA, sans matériel cryptographique. */
export interface MfaStatus {
  enabled: boolean;
  enforced: boolean;
  locked: boolean;
  lockedUntil: Date | null;
  enabledAt: Date | null;
  recoveryCodesRemaining: number;
  pendingEnrollment: boolean;
}

export async function getMfaStatus(userId: number, role: string): Promise<MfaStatus> {
  const row = await getTotpRow(userId);
  const enabled = Boolean(row?.enabledAt);
  return {
    enabled,
    enforced: normalizeRole(role) === 'admin' && isAdminMfaEnforced(),
    locked: isLocked(row),
    lockedUntil: isLocked(row) ? row.lockedUntil : null,
    enabledAt: row?.enabledAt ?? null,
    recoveryCodesRemaining: enabled ? await countUnusedRecoveryCodes(userId) : 0,
    pendingEnrollment: Boolean(row?.pendingSecretEncrypted) && !enabled,
  };
}

/** État lu par POST /login pour décider s'il faut un challenge MFA. */
export async function getLoginMfaState(
  userId: number,
  role: string,
): Promise<{
  enabled: boolean;
  enforced: boolean;
  locked: boolean;
  recoveryCodesRemaining: number;
}> {
  const status = await getMfaStatus(userId, role);
  return {
    enabled: status.enabled,
    enforced: status.enforced,
    locked: status.locked,
    recoveryCodesRemaining: status.recoveryCodesRemaining,
  };
}

/** Jeton de session complet après un second facteur validé. */
export function issueMfaSessionToken(
  user: Pick<UserRow, 'id' | 'email' | 'role' | 'tokenVersion'>,
  method: 'totp' | 'recovery' = 'totp',
): string {
  return generateToken({
    userId: user.id,
    email: user.email,
    role: normalizeRole(user.role),
    ver: user.tokenVersion,
    // `totp` est le marqueur lu par le middleware : une session issue d'un code
    // de récupération l'inclut aussi, car le second facteur a bien été fourni.
    amr: method === 'recovery' ? ['totp', 'recovery'] : ['totp'],
  });
}

function randomRecoveryCode(): string {
  let raw = '';
  for (let i = 0; i < RECOVERY_CODE_LENGTH; i += 1) {
    raw += RECOVERY_ALPHABET[randomInt(0, RECOVERY_ALPHABET.length)];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function normalizeRecoveryCode(code: unknown): string {
  return String(code ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
}

async function generateRecoveryCodeHashes(): Promise<{ plain: string[]; hashes: string[] }> {
  const plain: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < MFA_RECOVERY_CODE_COUNT; i += 1) {
    const code = randomRecoveryCode();
    plain.push(code);
    hashes.push(await hashPassword(normalizeRecoveryCode(code)));
  }
  return { plain, hashes };
}

/** Démarre un enrôlement : secret en attente, jamais actif avant confirmation. */
export async function startEnrollment(
  userId: number,
  options: { ticketId?: string | null } = {},
): Promise<{ secret: string; otpauthUri: string }> {
  const user = await getUser(userId);
  if (!user) throw new MfaError(404, 'user_not_found', 'Utilisateur non trouvé');
  if (user.disabledAt) throw new MfaError(403, 'account_disabled', 'Compte désactivé');

  const existing = await getTotpRow(userId);
  if (existing?.enabledAt) {
    throw new MfaError(409, 'mfa_already_enabled', 'Le MFA est déjà activé sur ce compte');
  }

  const secret = generateTotpSecret();
  const encrypted = encryptTotpSecret(secret, userId);
  const now = new Date();
  const values = {
    secretEncrypted: null,
    pendingSecretEncrypted: encrypted,
    pendingTicketId: options.ticketId ?? null,
    enabledAt: null,
    lastUsedStep: 0,
    failedAttempts: 0,
    lockedUntil: null,
    updatedAt: now,
  };

  if (existing) {
    await db.update(userTotp).set(values).where(eq(userTotp.userId, userId));
  } else {
    await db.insert(userTotp).values({ userId, createdAt: now, ...values });
  }

  return {
    secret,
    otpauthUri: buildOtpauthUri({ secret, accountName: user.email, issuer: MFA_ISSUER }),
  };
}

/**
 * Confirme l'enrôlement : le premier code TOTP valide active la ligne et
 * renvoie les 10 codes de récupération EN CLAIR, une seule fois.
 */
export async function confirmEnrollment(
  userId: number,
  code: unknown,
): Promise<{ enabledAt: Date; recoveryCodes: string[] }> {
  const row = await getTotpRow(userId);
  if (!row) throw new MfaError(400, 'mfa_enrollment_not_started', 'Aucun enrôlement MFA en cours');
  if (row.enabledAt) throw new MfaError(409, 'mfa_already_enabled', 'Le MFA est déjà activé sur ce compte');
  if (!row.pendingSecretEncrypted) {
    throw new MfaError(400, 'mfa_enrollment_not_started', 'Aucun enrôlement MFA en cours');
  }
  if (Date.now() - row.updatedAt.getTime() > MFA_ENROLLMENT_TTL_MS) {
    throw new MfaError(400, 'mfa_enrollment_expired', 'L’enrôlement MFA a expiré, recommencez');
  }

  let secret: string;
  try {
    secret = decryptTotpSecret(row.pendingSecretEncrypted, userId);
  } catch {
    throw new MfaError(500, 'mfa_unavailable', 'MFA indisponible');
  }

  const verification = verifyTotpCode(secret, code, {
    window: 1,
    lastUsedStep: 0,
    digits: 6,
    periodSeconds: TOTP_PERIOD_SECONDS,
  });
  if (!verification.valid) {
    await audit({
      entity: 'users',
      entityId: userId,
      action: 'mfa_enrollment_failed',
      after: { reason: verification.reason },
    });
    throw new MfaError(401, 'mfa_invalid_code', 'Code MFA invalide');
  }

  const { plain, hashes } = await generateRecoveryCodeHashes();
  const enabledAt = new Date();

  await db.transaction(async (tx) => {
    await tx
      .update(userTotp)
      .set({
        secretEncrypted: row.pendingSecretEncrypted,
        pendingSecretEncrypted: null,
        pendingTicketId: null,
        enabledAt,
        lastUsedStep: verification.step,
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: enabledAt,
      })
      .where(eq(userTotp.userId, userId));
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx.insert(userRecoveryCodes).values(hashes.map((codeHash) => ({ userId, codeHash })));
  });

  await audit({
    entity: 'users',
    entityId: userId,
    action: 'mfa_enrolled',
    after: { enabled: true, recoveryCodesGenerated: plain.length, method: 'totp' },
  });

  return { enabledAt, recoveryCodes: plain };
}

async function registerFailure(
  userId: number,
  row: TotpRow,
  method: string,
  reason: 'invalid' | 'replay',
): Promise<{ locked: boolean }> {
  const attempts = (row.failedAttempts ?? 0) + 1;
  const locked = attempts >= MFA_MAX_FAILED_ATTEMPTS;
  await db
    .update(userTotp)
    .set({
      failedAttempts: locked ? 0 : attempts,
      lockedUntil: locked ? new Date(Date.now() + MFA_LOCKOUT_MS) : null,
      updatedAt: new Date(),
    })
    .where(eq(userTotp.userId, userId));

  await audit({
    entity: 'users',
    entityId: userId,
    action: 'mfa_verify_failed',
    after: { method, reason, attempts, locked },
  });
  return { locked };
}

async function resetFailures(userId: number): Promise<void> {
  await db
    .update(userTotp)
    .set({ failedAttempts: 0, lockedUntil: null, updatedAt: new Date() })
    .where(eq(userTotp.userId, userId));
}

/**
 * Vérifie le second facteur présenté avec un ticket `mfa` et renvoie une
 * session complète. `method` vaut `totp` (défaut) ou `recovery`.
 */
export async function verifyMfaChallenge(
  userId: number,
  code: unknown,
  method: 'totp' | 'recovery' = 'totp',
): Promise<{ token: string; user: Pick<UserRow, 'id' | 'email' | 'role'>; recoveryCodesRemaining: number }> {
  const user = await getUser(userId);
  if (!user) throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton MFA invalide');
  if (user.disabledAt) throw new MfaError(403, 'account_disabled', 'Compte désactivé');

  const row = await getTotpRow(userId);
  if (!row?.enabledAt) throw new MfaError(400, 'mfa_not_enabled', 'Le MFA n’est pas activé sur ce compte');
  if (isLocked(row)) throw lockoutError(row);

  if (method === 'totp') {
    let secret: string;
    try {
      secret = decryptTotpSecret(row.secretEncrypted ?? '', userId);
    } catch {
      throw new MfaError(500, 'mfa_unavailable', 'MFA indisponible');
    }

    const verification = verifyTotpCode(secret, code, {
      window: 1,
      lastUsedStep: Number(row.lastUsedStep),
    });

    if (!verification.valid) {
      await registerFailure(userId, row, 'totp', verification.reason);
      if (verification.reason === 'replay') {
        throw new MfaError(401, 'mfa_code_reused', 'Ce code MFA a déjà été utilisé');
      }
      throw new MfaError(401, 'mfa_invalid_code', 'Code MFA invalide');
    }

    await db
      .update(userTotp)
      .set({
        lastUsedStep: verification.step,
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(userTotp.userId, userId));

    await audit({
      entity: 'users',
      entityId: userId,
      action: 'mfa_verified',
      after: { method: 'totp' },
    });

    return {
      token: issueMfaSessionToken(user, 'totp'),
      user: { id: user.id, email: user.email, role: normalizeRole(user.role) },
      recoveryCodesRemaining: await countUnusedRecoveryCodes(userId),
    };
  }

  if (method === 'recovery') {
    const normalized = normalizeRecoveryCode(code);
    const candidates = await db
      .select({ id: userRecoveryCodes.id, codeHash: userRecoveryCodes.codeHash })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt)));

    for (const candidate of candidates) {
      if (!(await comparePassword(normalized, candidate.codeHash))) continue;

      // Consommation conditionnelle : deux requêtes concurrentes avec le même
      // code ne peuvent pas gagner toutes les deux.
      const consumed = await db
        .update(userRecoveryCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(userRecoveryCodes.id, candidate.id), isNull(userRecoveryCodes.usedAt)))
        .returning({ id: userRecoveryCodes.id });
      if (consumed.length === 0) break;

      await resetFailures(userId);
      await audit({
        entity: 'users',
        entityId: userId,
        action: 'mfa_recovery_used',
        after: { method: 'recovery' },
      });
      return {
        token: issueMfaSessionToken(user, 'recovery'),
        user: { id: user.id, email: user.email, role: normalizeRole(user.role) },
        recoveryCodesRemaining: await countUnusedRecoveryCodes(userId),
      };
    }

    await registerFailure(userId, row, 'recovery', 'invalid');
    throw new MfaError(401, 'mfa_invalid_code', 'Code de récupération invalide');
  }

  throw new MfaError(400, 'mfa_method_invalid', 'Méthode MFA invalide');
}

/**
 * Désactivation par le titulaire : mot de passe + code TOTP. Un admin dont le
 * MFA est imposé par la politique ne peut pas se retirer la contrainte.
 */
export async function disableMfa(userId: number, password: unknown, code: unknown): Promise<void> {
  const user = await getUser(userId);
  if (!user) throw new MfaError(404, 'user_not_found', 'Utilisateur non trouvé');

  const row = await getTotpRow(userId);
  if (!row?.enabledAt) throw new MfaError(409, 'mfa_not_enabled', 'Le MFA n’est pas activé sur ce compte');

  if (normalizeRole(user.role) === 'admin' && isAdminMfaEnforced()) {
    throw new MfaError(
      403,
      'mfa_enforced',
      'Le MFA est imposé aux administrateurs et ne peut pas être désactivé',
    );
  }
  if (isLocked(row)) throw lockoutError(row);

  if (typeof password !== 'string' || !(await comparePassword(password, user.password))) {
    throw new MfaError(400, 'mfa_invalid_password', 'Mot de passe incorrect');
  }

  let secret: string;
  try {
    secret = decryptTotpSecret(row.secretEncrypted ?? '', userId);
  } catch {
    throw new MfaError(500, 'mfa_unavailable', 'MFA indisponible');
  }
  const verification = verifyTotpCode(secret, code, {
    window: 1,
    lastUsedStep: Number(row.lastUsedStep),
  });
  if (!verification.valid) {
    await registerFailure(userId, row, 'totp', verification.reason);
    throw new MfaError(401, 'mfa_invalid_code', 'Code MFA invalide');
  }

  await db.transaction(async (tx) => {
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx.delete(userTotp).where(eq(userTotp.userId, userId));
  });

  await audit({
    entity: 'users',
    entityId: userId,
    action: 'mfa_disabled',
    after: { enabled: false, method: 'totp' },
  });
}

/** Remplace les 10 codes de récupération ; les anciens cessent immédiatement. */
export async function regenerateRecoveryCodes(userId: number): Promise<string[]> {
  const row = await getTotpRow(userId);
  if (!row?.enabledAt) throw new MfaError(409, 'mfa_not_enabled', 'Le MFA n’est pas activé sur ce compte');

  const { plain, hashes } = await generateRecoveryCodeHashes();
  await db.transaction(async (tx) => {
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx.insert(userRecoveryCodes).values(hashes.map((codeHash) => ({ userId, codeHash })));
  });

  await audit({
    entity: 'users',
    entityId: userId,
    action: 'mfa_recovery_codes_regenerated',
    after: { recoveryCodesGenerated: plain.length },
  });
  return plain;
}

/**
 * Réinitialisation par un administrateur (compte perdu). Supprime le secret et
 * les codes, incrémente `token_version` pour couper les sessions déjà émises,
 * et journalise l'action. Aucun secret n'est lisible après coup.
 */
export async function resetUserMfa(
  targetUserId: number,
  actorUserId: number,
): Promise<{ userId: number; wasEnabled: boolean; tokenVersion: number }> {
  const target = await getUser(targetUserId);
  if (!target) throw new MfaError(404, 'user_not_found', 'Utilisateur non trouvé');

  const row = await getTotpRow(targetUserId);
  const wasEnabled = Boolean(row?.enabledAt);

  const updated = await db.transaction(async (tx) => {
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, targetUserId));
    await tx.delete(userTotp).where(eq(userTotp.userId, targetUserId));
    const [rowOut] = await tx
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1` as any })
      .where(eq(users.id, targetUserId))
      .returning({ tokenVersion: users.tokenVersion });
    return rowOut;
  });

  await audit({
    entity: 'users',
    entityId: targetUserId,
    action: 'mfa_reset',
    actorUserId,
    before: { mfaEnabled: wasEnabled },
    after: { mfaEnabled: false, sessionsRevoked: true },
  });

  return { userId: targetUserId, wasEnabled, tokenVersion: updated?.tokenVersion ?? target.tokenVersion + 1 };
}
