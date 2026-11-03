import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { emailOutbox, passwordResetTokens, users } from '../db/schema.js';
import { audit } from '../utils/audit.js';
import { drainOutbox } from '../utils/digest.js';
import { hashPassword } from '../utils/password.js';

/**
 * RÉINITIALISATION DE MOT DE PASSE EN LIBRE-SERVICE.
 *
 * Deux invariants commandent tout ce fichier :
 *
 * 1. Le jeton en clair n'existe QUE dans l'e-mail. La base ne reçoit que son
 *    empreinte SHA-256 (`password_reset_tokens.token_hash`). Une lecture de la
 *    base, une sauvegarde ou un dump ne permettent donc jamais de rejouer un
 *    lien de réinitialisation.
 * 2. La réponse HTTP ne dit jamais si l'adresse correspond à un compte. La
 *    route `forgot` répond 202 avec le même corps pour un compte actif, un
 *    compte inconnu et un compte désactivé ; seul un compte actif reçoit un
 *    e-mail. Un compte désactivé ne reçoit rien : un lien de réinitialisation
 *    ne doit pas devenir un chemin de réactivation déguisé.
 *
 * Le jeton est à usage unique et vit 60 minutes. Une nouvelle demande invalide
 * tous les jetons encore utilisables du même compte : recevoir deux e-mails ne
 * doit pas laisser deux liens valides. L'invalidation et l'insertion se font
 * dans LA MÊME transaction, sous verrou de la ligne `users`, pour que deux
 * demandes concurrentes ne puissent pas laisser deux jetons actifs.
 */

/** Durée de vie d'un lien de réinitialisation. */
export const PASSWORD_RESET_TTL_MINUTES = 60;
const PASSWORD_RESET_TTL_MS = PASSWORD_RESET_TTL_MINUTES * 60 * 1000;

/** Valeur stockée dans `email_outbox.template` pour ces e-mails. */
export const PASSWORD_RESET_TEMPLATE = 'password_reset';

/** Sujet de l'e-mail — ne contient jamais de secret. */
export const PASSWORD_RESET_SUBJECT = 'Réinitialisation de votre mot de passe CRM';

/**
 * Corps de remplacement renvoyé par `GET /api/admin/outbox` pour les e-mails de
 * réinitialisation. Le corps réel contient le lien (donc le jeton) : un admin
 * ne doit pas pouvoir rejouer la réinitialisation d'un utilisateur depuis la
 * console. L'e-mail parti reste consultable dans la boîte du destinataire.
 */
export const REDACTED_PASSWORD_RESET_BODY =
  '[Contenu masqué : e-mail de réinitialisation de mot de passe]';

/** Message unique de la route `forgot` (aucune information d'existence). */
export const FORGOT_ACCEPTED_MESSAGE =
  'Si un compte existe pour cette adresse, un e-mail de réinitialisation a été envoyé.';

/** Message unique des jetons inconnus, expirés ou déjà consommés. */
export const INVALID_RESET_TOKEN_ERROR = 'Lien de réinitialisation invalide ou expiré';

/** Message de validation du nouveau mot de passe. */
export const PASSWORD_TOO_SHORT_ERROR = 'Le mot de passe doit contenir au moins 8 caractères';

/**
 * Un jeton de 32 octets aléatoires = 256 bits d'entropie, encodés en base64url
 * (43 caractères, sans `+`, `/` ni `=` : utilisable tel quel dans une URL).
 */
function generateResetToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Empreinte SHA-256 hexadécimale d'un jeton. Seule forme stockée en base. */
export function hashResetToken(token: string): string {
  return createHash('sha256').update(token.trim()).digest('hex');
}

/**
 * Empreinte de l'adresse IP demandeuse. On ne stocke jamais l'IP en clair :
 * `requested_ip_hash` ne sert qu'aux diagnostics et à la corrélation d'abus.
 */
export function hashRequestFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Construit le lien public. `PUBLIC_APP_URL` est la seule source d'URL : sans
 * elle, un déploiement enverrait des liens vers le mauvais domaine. Une valeur
 * qui n'est pas http(s) est ignorée (jamais de `javascript:` ni de
 * `file:` dans un e-mail).
 */
export function buildPasswordResetLink(token: string): string {
  const fallback = 'http://localhost:5173';
  const configured = (process.env.PUBLIC_APP_URL || '').trim();
  let base = fallback;
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        base = configured.replace(/\/+$/, '');
      }
    } catch {
      // Valeur illisible : on garde le repli de développement plutôt que
      // d'insérer une chaîne arbitraire dans un e-mail.
    }
  }
  return `${base}/reset-password/${encodeURIComponent(token)}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Corps HTML minimal de l'e-mail. Le lien est la seule donnée sensible ; le
 * jeton n'apparaît ni dans le sujet, ni dans le nom du destinataire.
 */
export function buildPasswordResetEmailHtml(link: string): string {
  const href = escapeHtml(link);
  return `<!doctype html>
<html lang="fr">
<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#0f172a;background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
    <h1 style="font-size:18px;margin:0 0 12px">Réinitialisation de votre mot de passe</h1>
    <p style="font-size:14px;line-height:1.5">Vous avez demandé à réinitialiser le mot de passe de votre compte CRM.</p>
    <p style="margin:20px 0">
      <a href="${href}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:8px;font-size:14px">Choisir un nouveau mot de passe</a>
    </p>
    <p style="font-size:12px;color:#475569;line-height:1.5">Ce lien est valable ${PASSWORD_RESET_TTL_MINUTES} minutes et ne peut être utilisé qu'une fois.</p>
    <p style="font-size:12px;color:#475569;line-height:1.5">Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail : votre mot de passe reste inchangé.</p>
    <p style="font-size:12px;color:#94a3b8;word-break:break-all">${href}</p>
  </div>
</body>
</html>`;
}

export interface RequestPasswordResetResult {
  /**
   * `true` seulement quand un compte ACTIF a été trouvé et que le jeton +
   * l'e-mail ont été écrits. La route n'expose JAMAIS cette valeur : elle
   * répond 202 dans tous les cas.
   */
  queued: boolean;
}

/**
 * Demande de réinitialisation. Ne lève pas pour un compte inconnu/désactivé :
 * renvoie `{ queued: false }`. Les erreurs techniques (base indisponible)
 * remontent à l'appelant, qui les journalise sans changer sa réponse HTTP.
 */
export async function requestPasswordReset(
  email: string,
  requestedIp?: string,
): Promise<RequestPasswordResetResult> {
  const normalizedEmail = email.trim().toLowerCase();
  const candidate = (await db
    .select({ id: users.id, email: users.email, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1))[0];

  // Compte inconnu OU désactivé : aucun jeton, aucun e-mail. La route répond
  // quand même 202 avec le message générique.
  if (!candidate || candidate.disabledAt) return { queued: false };

  const token = generateResetToken();
  const tokenHash = hashResetToken(token);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
  const link = buildPasswordResetLink(token);
  const dedupeKey = `password-reset:${candidate.id}:${tokenHash}`;
  const requestedIpHash = requestedIp ? hashRequestFingerprint(requestedIp) : null;

  const queued = await db.transaction(async (tx) => {
    // Verrou par COMPTE, pas par jeton : deux demandes simultanées du même
    // utilisateur se sérialisent ici. Sans lui, les deux UPDATE d'invalidation
    // verraient « aucune ligne active » et inséreraient chacune leur jeton.
    const locked = (await tx
      .select({ id: users.id, email: users.email, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, candidate.id))
      .for('update'))[0];

    if (!locked || locked.disabledAt) return false;

    // Invalide tous les jetons encore utilisables du compte. Les lignes sont
    // conservées (used_at renseigné) pour l'audit et le diagnostic.
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(passwordResetTokens.userId, locked.id), isNull(passwordResetTokens.usedAt)));

    await tx.insert(passwordResetTokens).values({
      userId: locked.id,
      tokenHash,
      expiresAt,
      requestedIpHash,
    });

    // Outbox = jamais d'appel SMTP dans le chemin d'une requête métier. Le
    // drain est tenté après le commit, en « best effort » (voir plus bas).
    await tx
      .insert(emailOutbox)
      .values({
        toEmail: locked.email,
        subject: PASSWORD_RESET_SUBJECT,
        bodyHtml: buildPasswordResetEmailHtml(link),
        template: PASSWORD_RESET_TEMPLATE,
        dedupeKey,
      })
      .onConflictDoNothing();

    return true;
  });

  if (!queued) return { queued: false };

  // Best effort : un SMTP lent ou mort ne doit jamais faire échouer la réponse
  // (l'e-mail reste 'pending' dans l'outbox et le worker le reprendra). En
  // test, on ne tente pas le drain : un `.env` local avec SMTP_HOST ne doit pas
  // envoyer de vrais e-mails pendant la suite.
  if (process.env.NODE_ENV !== 'test') {
    void drainOutbox().catch((err) => {
      console.error('password reset — drain outbox impossible :', err?.message ?? err);
    });
  }

  return { queued: true };
}

export type ConsumePasswordResetResult =
  | { ok: true; userId: number }
  | { ok: false };

/**
 * Consomme un jeton et remplace le mot de passe.
 *
 * - vérification d'expiration et d'usage unique AVANT le calcul bcrypt (un
 *   jeton bidon ne doit pas coûter un hash) ;
 * - nouvelle vérification DANS la transaction, sous verrous `FOR UPDATE` :
 *   deux requêtes portant le même jeton ne peuvent pas réussir toutes les deux ;
 * - `token_version + 1` révoque immédiatement toutes les sessions existantes.
 *   C'est le comportement attendu d'un mot de passe oublié : un poste resté
 *   connecté avec l'ancien secret doit repasser par la page de connexion.
 *
 * Toutes les causes d'échec (inconnu, expiré, consommé, compte désactivé)
 * partagent le même résultat `{ ok: false }` : la route répond un 400 générique
 * et ne permet pas de distinguer un jeton inexistant d'un jeton expiré.
 */
export async function consumePasswordResetToken(
  token: string,
  newPassword: string,
): Promise<ConsumePasswordResetResult> {
  const tokenHash = hashResetToken(token);
  const now = new Date();

  // Pré-contrôle (hors transaction) : évite un bcrypt inutile sur un jeton
  // invalide, tout en gardant la décision finale dans la transaction.
  const pre = (await db
    .select({
      id: passwordResetTokens.id,
      userId: passwordResetTokens.userId,
      expiresAt: passwordResetTokens.expiresAt,
      usedAt: passwordResetTokens.usedAt,
      disabledAt: users.disabledAt,
    })
    .from(passwordResetTokens)
    .innerJoin(users, eq(users.id, passwordResetTokens.userId))
    .where(eq(passwordResetTokens.tokenHash, tokenHash))
    .limit(1))[0];

  if (
    !pre
    || pre.usedAt !== null
    || pre.expiresAt.getTime() <= now.getTime()
    || pre.disabledAt
  ) {
    return { ok: false };
  }

  const passwordHash = await hashPassword(newPassword);

  const consumed = await db.transaction(async (tx) => {
    // Même ordre de verrouillage que `requestPasswordReset` (utilisateur puis
    // jetons) : deux flux demande/consommation ne peuvent pas s'interbloquer.
    const user = (await tx
      .select({ id: users.id, email: users.email, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, pre.userId))
      .for('update'))[0];
    if (!user || user.disabledAt) return null;

    const current = (await tx
      .select({
        id: passwordResetTokens.id,
        userId: passwordResetTokens.userId,
        expiresAt: passwordResetTokens.expiresAt,
        usedAt: passwordResetTokens.usedAt,
      })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.tokenHash, tokenHash))
      .for('update'))[0];

    if (
      !current
      || current.userId !== user.id
      || current.usedAt !== null
      || current.expiresAt.getTime() <= now.getTime()
    ) {
      return null;
    }

    // Consomme le jeton présenté ET tout autre jeton encore actif du compte
    // (filet de sécurité si une course a laissé deux lignes actives).
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));

    await tx
      .update(users)
      .set({
        password: passwordHash,
        tokenVersion: sql`${users.tokenVersion} + 1` as any,
      })
      .where(eq(users.id, user.id));

    return { userId: user.id, email: user.email };
  });

  if (!consumed) return { ok: false };

  // Audit APRÈS le commit : l'action métier est faite, la trace ne doit pas la
  // faire échouer (`audit` est déjà non bloquant).
  await audit({
    entity: 'users',
    entityId: consumed.userId,
    action: 'password_reset_self',
    actorUserId: consumed.userId,
    before: { id: consumed.userId, email: consumed.email },
    after: { id: consumed.userId, email: consumed.email, sessionsRevoked: true },
  });

  return { ok: true, userId: consumed.userId };
}
