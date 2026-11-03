import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Chiffrement au repos du secret TOTP (AES-256-GCM).
 *
 * Format : `enc:v1:<iv base64url>:<tag base64url>:<chiffré base64url>`
 *
 * Le préfixe versionné permet une rotation future sans ambiguïté : un `v1`
 * illisible est une erreur, jamais un secret interprété partiellement.
 *
 * L'AAD est `user-totp:<userId>`. Elle lie le chiffré à SON propriétaire : un
 * administrateur qui recopierait la ligne d'un autre compte dans la sienne
 * obtiendrait un déchiffrement refusé par GCM, au lieu du secret d'autrui.
 *
 * La clé `MFA_ENCRYPTION_KEY` est une valeur base64 de 32 octets exactement
 * (AES-256). Elle n'est lue qu'à l'usage, jamais au chargement du module, pour
 * que les tests puissent la poser après l'import de l'application.
 */

export const MFA_ENCRYPTION_KEY_ENV = 'MFA_ENCRYPTION_KEY';
const ENCRYPTION_PREFIX = 'enc:v1';
const IV_BYTES = 12; // taille recommandée pour GCM
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export class MfaEncryptionKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MfaEncryptionKeyError';
  }
}

export class MfaDecryptionError extends Error {
  constructor(message = 'Secret MFA illisible') {
    super(message);
    this.name = 'MfaDecryptionError';
  }
}

/** Clé de chiffrement, validée à chaque lecture (pas de cache d'env). */
export function getMfaEncryptionKey(): Buffer {
  const raw = process.env[MFA_ENCRYPTION_KEY_ENV]?.trim();
  if (!raw) {
    throw new MfaEncryptionKeyError(`${MFA_ENCRYPTION_KEY_ENV} n’est pas défini`);
  }
  // base64 standard : Buffer.from ignore le padding manquant, mais une valeur
  // qui contient autre chose que l'alphabet base64 doit être refusée.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new MfaEncryptionKeyError(`${MFA_ENCRYPTION_KEY_ENV} n’est pas une valeur base64 valide`);
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new MfaEncryptionKeyError(
      `${MFA_ENCRYPTION_KEY_ENV} doit décoder exactement ${KEY_BYTES} octets (reçu ${key.length})`,
    );
  }
  return key;
}

/** Vrai si la clé est présente et exploitable — sans exposer sa valeur. */
export function isMfaEncryptionConfigured(): boolean {
  try {
    getMfaEncryptionKey();
    return true;
  } catch {
    return false;
  }
}

function aadFor(userId: number): Buffer {
  return Buffer.from(`user-totp:${userId}`, 'utf8');
}

/** Chiffre un secret TOTP pour un utilisateur donné. */
export function encryptTotpSecret(secret: string, userId: number): string {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new MfaEncryptionKeyError('Secret TOTP vide');
  }
  const key = getMfaEncryptionKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor(userId));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTION_PREFIX}:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/**
 * Déchiffre un secret TOTP. Toute altération (tag, IV, AAD ou identifiant
 * utilisateur différent) est rejetée par GCM et remonte en MfaDecryptionError :
 * l'appelant ne doit jamais retomber sur un secret partiel.
 */
export function decryptTotpSecret(encrypted: string, userId: number): string {
  if (typeof encrypted !== 'string') throw new MfaDecryptionError();
  const parts = encrypted.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new MfaDecryptionError('Format de secret MFA inconnu');
  }
  const [, , ivPart, tagPart, ciphertextPart] = parts;
  let iv: Buffer;
  let tag: Buffer;
  let ciphertext: Buffer;
  try {
    iv = Buffer.from(ivPart, 'base64url');
    tag = Buffer.from(tagPart, 'base64url');
    ciphertext = Buffer.from(ciphertextPart, 'base64url');
  } catch {
    throw new MfaDecryptionError();
  }
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new MfaDecryptionError();

  try {
    const decipher = createDecipheriv('aes-256-gcm', getMfaEncryptionKey(), iv);
    decipher.setAAD(aadFor(userId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (err) {
    if (err instanceof MfaEncryptionKeyError) throw err;
    throw new MfaDecryptionError();
  }
}

/**
 * Politique d'application du MFA aux comptes administrateurs.
 *
 * Défaut : ACTIVÉ en production, désactivé ailleurs (tests et développement
 * local ne doivent pas exiger un téléphone pour lancer la suite). La variable
 * explicite `MFA_ENFORCE_ADMINS=false` est le seul moyen de désactiver la
 * contrainte en production — la valeur est relue à chaque appel, donc un test
 * peut la basculer sans réimporter les routeurs.
 */
export function isAdminMfaEnforced(): boolean {
  const raw = process.env.MFA_ENFORCE_ADMINS?.trim();
  if (raw !== undefined && raw !== '') {
    return !['false', '0', 'no', 'off'].includes(raw.toLowerCase());
  }
  return process.env.NODE_ENV === 'production';
}
