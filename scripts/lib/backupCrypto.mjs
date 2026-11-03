#!/usr/bin/env node
/**
 * Chiffrement des sauvegardes hors site.
 *
 * Format d'enveloppe (binaire, un fichier = une enveloppe) :
 *
 *   offset  taille  contenu
 *   0       8       magie ASCII « CRMENC01 »
 *   8       4       longueur de l'en-tête JSON (uint32 big-endian)
 *   12      n       en-tête JSON UTF-8
 *   12+n    reste   ciphertext AES-256-GCM
 *
 * L'en-tête porte la version, l'algorithme, le key id, l'AAD (clé d'objet S3),
 * l'IV, le tag GCM, la taille et le SHA-256 du CLAIR. Le tag reste dans
 * l'en-tête : il n'est donc pas dans le ciphertext, mais toute altération du
 * tag fait échouer l'authentification GCM.
 *
 * L'AAD GCM n'est PAS seulement la clé d'objet : elle lie aussi le key id, le
 * SHA-256, la taille et l'IV. Modifier un de ces champs dans l'en-tête casse
 * l'authentification, ce qui évite qu'un attaquant réécrive les métadonnées
 * (par exemple pour faire passer un ancien chiffré pour un autre fichier).
 *
 * Rien ici ne lit l'environnement au moment de l'import : les clés sont
 * résolues explicitement par `loadBackupKey(env)`, ce qui rend le module
 * testable et empêche un import accidentel de journaliser un secret.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const MAGIC = Buffer.from('CRMENC01', 'ascii');
const ENVELOPE_VERSION = 1;
const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HEADER_MAX_BYTES = 16 * 1024;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const AAD_PREFIX = 'crm-backup-envelope-v1';

export class BackupCryptoError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'BackupCryptoError';
    this.code = 'backup_crypto_error';
  }
}

/** SHA-256 hexadécimal d'un Buffer ou d'une chaîne. */
export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Décode une clé de 32 octets.
 *
 * Forme attendue : base64 standard (44 caractères) ou base64url. Le hex de 64
 * caractères est accepté pour les environnements qui ne savent pas stocker de
 * `+`/`/`, mais la documentation officielle reste le base64.
 *
 * Le message d'erreur ne contient JAMAIS la valeur reçue : une clé mal collée
 * ne doit pas atterrir dans les logs de CI.
 */
export function parseEncryptionKey(raw, label = 'BACKUP_ENCRYPTION_KEY') {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new BackupCryptoError(`${label} est absent.`);
  }
  const value = raw.trim();
  let key;

  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, 'hex');
  } else {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
      throw new BackupCryptoError(
        `${label} n'est pas un base64 valide (attendu : 32 octets, soit 44 caractères base64).`,
      );
    }
    key = Buffer.from(normalized, 'base64');
  }

  if (key.length !== KEY_LENGTH) {
    throw new BackupCryptoError(
      `${label} doit décoder exactement ${KEY_LENGTH} octets (reçu ${key.length}).`,
    );
  }
  return key;
}

/** Valide un key id court, utilisable dans un en-tête et un manifeste. */
export function assertKeyId(keyId, label = 'BACKUP_ENCRYPTION_KEY_ID') {
  if (typeof keyId !== 'string' || !KEY_ID_PATTERN.test(keyId)) {
    throw new BackupCryptoError(
      `${label} invalide : 1 à 64 caractères [A-Za-z0-9._-] attendus.`,
    );
  }
  return keyId;
}

/**
 * Résout la clé active depuis l'environnement.
 *
 * `BACKUP_ENCRYPTION_KEY` est un secret de 32 octets en base64 ;
 * `BACKUP_ENCRYPTION_KEY_ID` identifie la clé (défaut `v1`) et permet de
 * reconnaître un chiffré produit avant rotation.
 */
export function loadBackupKey(env = process.env) {
  const raw = env.BACKUP_ENCRYPTION_KEY;
  const keyId = assertKeyId((env.BACKUP_ENCRYPTION_KEY_ID || 'v1').trim());
  const key = parseEncryptionKey(raw);
  return { key, keyId };
}

function buildAad({ aad, keyId, sha256, size, iv }) {
  return Buffer.from(
    `${AAD_PREFIX}\n${aad}\n${keyId}\n${sha256}\n${size}\n${iv.toString('base64')}`,
    'utf8',
  );
}

/**
 * Chiffre un buffer et renvoie l'enveloppe complète.
 *
 * @param {Buffer|Uint8Array|string} plaintext
 * @param {{ key: Buffer, keyId?: string, aad?: string }} options
 * @returns {Buffer}
 */
export function encryptBuffer(plaintext, options = {}) {
  const { key, keyId = 'v1', aad = '' } = options;
  if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH) {
    throw new BackupCryptoError(`clé de chiffrement invalide (${KEY_LENGTH} octets attendus).`);
  }
  assertKeyId(keyId, 'keyId');
  if (typeof aad !== 'string' || aad.length === 0) {
    throw new BackupCryptoError("l'AAD (clé d'objet) est obligatoire.");
  }

  const body = Buffer.isBuffer(plaintext)
    ? plaintext
    : Buffer.from(plaintext ?? '', typeof plaintext === 'string' ? 'utf8' : undefined);
  const iv = randomBytes(IV_LENGTH);
  const digest = sha256Hex(body);
  const header = {
    v: ENVELOPE_VERSION,
    alg: ALGORITHM,
    keyId,
    aad,
    iv: iv.toString('base64'),
    tag: '',
    sha256: digest,
    size: body.length,
  };

  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(buildAad({ aad, keyId, sha256: digest, size: body.length, iv }));
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  header.tag = cipher.getAuthTag().toString('base64');

  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  if (headerBytes.length > HEADER_MAX_BYTES) {
    throw new BackupCryptoError('en-tête de chiffrement trop volumineux.');
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(headerBytes.length, 0);
  return Buffer.concat([MAGIC, length, headerBytes, ciphertext]);
}

/** Vrai si le buffer commence par la magie du format. */
export function isEncryptedEnvelope(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= MAGIC.length + 4 &&
    buffer.subarray(0, MAGIC.length).equals(MAGIC)
  );
}

/**
 * Lit l'en-tête sans déchiffrer. Les champs ne sont PAS authentifiés ici :
 * `decryptBuffer` est le seul point qui doit être cru.
 */
export function readEnvelopeHeader(envelope) {
  if (!isEncryptedEnvelope(envelope)) {
    throw new BackupCryptoError("ce buffer n'est pas une enveloppe de sauvegarde CRM.");
  }
  const headerLength = envelope.readUInt32BE(MAGIC.length);
  if (headerLength <= 0 || headerLength > HEADER_MAX_BYTES) {
    throw new BackupCryptoError('longueur d’en-tête de chiffrement invalide.');
  }
  const start = MAGIC.length + 4;
  const end = start + headerLength;
  if (end > envelope.length) {
    throw new BackupCryptoError('enveloppe tronquée : en-tête incomplet.');
  }
  let header;
  try {
    header = JSON.parse(envelope.subarray(start, end).toString('utf8'));
  } catch {
    throw new BackupCryptoError('en-tête de chiffrement JSON illisible.');
  }
  if (!header || header.v !== ENVELOPE_VERSION || header.alg !== ALGORITHM) {
    throw new BackupCryptoError('version ou algorithme de chiffrement non supporté.');
  }
  return { header, ciphertext: envelope.subarray(end) };
}

/**
 * Déchiffre, vérifie le key id, l'AAD, le tag GCM, la taille et le SHA-256.
 *
 * @param {Buffer} envelope
 * @param {{ key: Buffer, keyId?: string, aad?: string }} options
 * @returns {Buffer} le clair
 */
export function decryptBuffer(envelope, options = {}) {
  const { key, keyId, aad } = options;
  if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH) {
    throw new BackupCryptoError(`clé de chiffrement invalide (${KEY_LENGTH} octets attendus).`);
  }

  const { header, ciphertext } = readEnvelopeHeader(envelope);

  if (keyId !== undefined && header.keyId !== keyId) {
    throw new BackupCryptoError(
      `chiffré produit avec la clé « ${header.keyId} », clé active « ${keyId} ». ` +
        'Utilisez la clé correspondante ou restaurez avec BACKUP_ENCRYPTION_KEY_ID adapté.',
    );
  }
  if (aad !== undefined && header.aad !== aad) {
    throw new BackupCryptoError(
      "l'AAD du chiffré ne correspond pas à l'objet demandé (fichier déplacé ou renommé ?).",
    );
  }
  if (typeof header.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(header.sha256)) {
    throw new BackupCryptoError('SHA-256 du clair absent ou invalide dans l’en-tête.');
  }
  if (!Number.isInteger(header.size) || header.size < 0) {
    throw new BackupCryptoError('taille du clair invalide dans l’en-tête.');
  }
  const iv = Buffer.from(String(header.iv ?? ''), 'base64');
  const tag = Buffer.from(String(header.tag ?? ''), 'base64');
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new BackupCryptoError('IV ou tag GCM invalide dans l’en-tête.');
  }

  let plaintext;
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
    decipher.setAAD(
      buildAad({
        aad: String(header.aad ?? ''),
        keyId: String(header.keyId ?? ''),
        sha256: header.sha256,
        size: header.size,
        iv,
      }),
    );
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new BackupCryptoError(
      'authentification AES-256-GCM en échec : chiffré altéré, mauvaise clé ou AAD différent.',
      { cause: error },
    );
  }

  if (plaintext.length !== header.size) {
    throw new BackupCryptoError(
      `taille déchiffrée incohérente (${plaintext.length} octets, ${header.size} annoncés).`,
    );
  }
  const actual = sha256Hex(plaintext);
  const expected = Buffer.from(header.sha256, 'hex');
  const received = Buffer.from(actual, 'hex');
  if (!timingSafeEqual(expected, received)) {
    throw new BackupCryptoError('SHA-256 du clair déchiffré invalide (corruption).');
  }
  return plaintext;
}
