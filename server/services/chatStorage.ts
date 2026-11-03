import { createHash, randomUUID } from 'node:crypto';
import {
  ChatS3Error,
  ChatS3ObjectStore,
  normalizeChatS3Prefix,
  readChatS3Config,
  type ChatS3Config,
  type ChatS3FetchClient,
} from './chatStorageS3.js';

export type { ChatS3Config, ChatS3FetchClient } from './chatStorageS3.js';

/**
 * STOCKAGE DES PIÈCES JOINTES CHAT (Lot 4d).
 *
 * Deux drivers, une seule interface :
 *   - `db` : les octets restent dans `chat_attachments.data` (BYTEA). C'est le
 *     défaut historique, sans variable d'environnement à fournir ;
 *   - `s3` : les octets vont dans un bucket privé compatible S3/R2/MinIO, la
 *     ligne ne garde que `storage_key` et `sha256`.
 *
 * RÈGLES DE SÉLECTION
 *   - `CHAT_STORAGE_DRIVER` vaut `db` (défaut) ou `s3` ;
 *   - si `s3` est demandé mais que les identifiants/endpoint manquent, on
 *     AVERTIT une fois puis on retombe sur `db` pour les NOUVEAUX uploads ;
 *   - la lecture et la suppression sont TOUJOURS routées par le
 *     `storage_driver` DE LA LIGNE : une pièce déjà en S3 reste lisible même si
 *     le driver d'upload est repassé à `db` ;
 *   - une panne S3 remonte une erreur (`ChatStorageUnavailableError`, mappable
 *     en 503). Aucun repli silencieux vers la base, qui ne contient pas les
 *     octets d'une ligne S3.
 *
 * AUCUNE lecture d'environnement à l'import : `getChatStorage()` construit la
 * configuration à la première utilisation, jamais au chargement du module.
 *
 * INTERFACE D'ÉCRITURE
 * `put(buffer, mime, channelId, hash)` retourne les colonnes à insérer dans
 * `chat_attachments` (`storage_driver`, `storage_key`, `sha256`, `data`). Le
 * service reste responsable de la transaction et du rattachement au message ;
 * le stockage ne connaît ni l'identifiant de la pièce ni l'utilisateur.
 */

export const CHAT_STORAGE_DRIVERS = ['db', 's3'] as const;
export type ChatStorageDriver = (typeof CHAT_STORAGE_DRIVERS)[number];

export function isChatStorageDriver(value: unknown): value is ChatStorageDriver {
  return typeof value === 'string' && (CHAT_STORAGE_DRIVERS as readonly string[]).includes(value);
}

/** Colonnes minimales lues sur `chat_attachments` pour servir les octets. */
export interface ChatAttachmentStorageRow {
  storageDriver: string | null;
  storageKey: string | null;
  data: Buffer | Uint8Array | null;
}

/** Valeurs à écrire dans la ligne après un `put`. */
export interface StoredChatAttachment {
  storageDriver: ChatStorageDriver;
  storageKey: string | null;
  sha256: string;
  /** `null` en S3 ; le buffer à insérer dans `data` en mode db. */
  data: Buffer | null;
}

export interface ChatStorage {
  /** Driver effectif des NOUVEAUX uploads (après repli éventuel). */
  readonly driver: ChatStorageDriver;
  put(
    buffer: Buffer,
    mime: string,
    channelId: number,
    hash?: string | null,
  ): Promise<StoredChatAttachment>;
  get(row: ChatAttachmentStorageRow): Promise<Buffer>;
  delete(row: ChatAttachmentStorageRow): Promise<void>;
}

export class ChatStorageConfigurationError extends Error {
  readonly code = 'chat_storage_configuration';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ChatStorageConfigurationError';
  }
}

export class ChatStorageNotFoundError extends Error {
  readonly code = 'chat_storage_not_found';
  readonly status = 404;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ChatStorageNotFoundError';
  }
}

export class ChatStorageUnavailableError extends Error {
  readonly code = 'chat_storage_unavailable';
  readonly status = 503;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ChatStorageUnavailableError';
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function computeChatAttachmentSha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Calcule — ou vérifie — l'empreinte SHA-256. Un appelant peut fournir la
 * valeur déjà calculée lors du sniffing ; elle doit alors correspondre aux
 * octets, sinon on refuse l'écriture plutôt que de stocker une preuve fausse.
 */
function resolveSha256(buffer: Buffer, hash?: string | null): string {
  const computed = computeChatAttachmentSha256(buffer);
  if (hash === undefined || hash === null) return computed;
  const normalized = hash.trim().toLowerCase();
  if (!SHA256_HEX.test(normalized)) {
    throw new ChatStorageConfigurationError('sha256 invalide : 64 caractères hexadécimaux attendus');
  }
  if (normalized !== computed) {
    throw new ChatStorageConfigurationError('sha256 fourni incompatible avec les octets');
  }
  return computed;
}

function assertWritableBuffer(buffer: Buffer): void {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ChatStorageConfigurationError('Octets vides : stockage refusé');
  }
}

/**
 * Clé objet par défaut : `<prefix>/<channelId>/<uuid>`.
 * Le préfixe par défaut est `chat`, donc `chat/42/3f...`.
 */
export function buildChatAttachmentStorageKey(
  channelId: number,
  prefix: string = 'chat',
  objectId: string = randomUUID(),
): string {
  if (!Number.isInteger(channelId) || channelId <= 0) {
    throw new ChatStorageConfigurationError('Identifiant de canal invalide pour la clé S3');
  }
  return `${normalizeChatS3Prefix(prefix)}/${channelId}/${objectId}`;
}

function toBuffer(data: Buffer | Uint8Array | null | undefined): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  throw new ChatStorageNotFoundError('Octets absents de la ligne de stockage');
}

/** Driver base : les octets sont rendus à l'appelant pour insertion BYTEA. */
export class DbChatStorage implements ChatStorage {
  readonly driver = 'db' as const;

  async put(
    buffer: Buffer,
    _mime: string,
    _channelId: number,
    hash?: string | null,
  ): Promise<StoredChatAttachment> {
    assertWritableBuffer(buffer);
    return {
      storageDriver: 'db',
      storageKey: null,
      sha256: resolveSha256(buffer, hash),
      data: buffer,
    };
  }

  async get(row: ChatAttachmentStorageRow): Promise<Buffer> {
    return toBuffer(row.data);
  }

  async delete(_row: ChatAttachmentStorageRow): Promise<void> {
    // Les octets vivent dans la ligne : les supprimer est un DELETE SQL.
  }
}

function wrapS3Error(error: unknown, operation: string, key: string): Error {
  if (error instanceof ChatStorageNotFoundError) return error;
  if (error instanceof ChatS3Error && error.statusCode === 404) {
    return new ChatStorageNotFoundError(`Pièce jointe absente du stockage S3 (${key})`, {
      cause: error,
    });
  }
  if (error instanceof ChatS3Error || error instanceof ChatStorageConfigurationError) {
    return new ChatStorageUnavailableError(
      `Stockage S3 indisponible pendant ${operation} (${key})`,
      { cause: error },
    );
  }
  return new ChatStorageUnavailableError(`Stockage S3 indisponible pendant ${operation}`, {
    cause: error,
  });
}

/** Driver S3 : clé générée côté serveur, bucket privé, aucune URL publique. */
export class S3ChatStorage implements ChatStorage {
  readonly driver = 's3' as const;
  private readonly store: ChatS3ObjectStore;

  constructor(
    readonly config: ChatS3Config,
    client?: ChatS3FetchClient,
  ) {
    this.store = new ChatS3ObjectStore(config, client);
  }

  async put(
    buffer: Buffer,
    mime: string,
    channelId: number,
    hash?: string | null,
  ): Promise<StoredChatAttachment> {
    assertWritableBuffer(buffer);
    const sha256 = resolveSha256(buffer, hash);
    const storageKey = buildChatAttachmentStorageKey(channelId, this.config.prefix);
    try {
      await this.store.put(storageKey, buffer, mime);
    } catch (error) {
      throw wrapS3Error(error, 'put', storageKey);
    }
    return { storageDriver: 's3', storageKey, sha256, data: null };
  }

  async get(row: ChatAttachmentStorageRow): Promise<Buffer> {
    const storageKey = requireStorageKey(row);
    try {
      return await this.store.get(storageKey);
    } catch (error) {
      throw wrapS3Error(error, 'get', storageKey);
    }
  }

  async delete(row: ChatAttachmentStorageRow): Promise<void> {
    const storageKey = requireStorageKey(row);
    try {
      await this.store.delete(storageKey);
    } catch (error) {
      throw wrapS3Error(error, 'delete', storageKey);
    }
  }
}

function requireStorageKey(row: ChatAttachmentStorageRow): string {
  if (typeof row.storageKey !== 'string' || row.storageKey.trim().length === 0) {
    throw new ChatStorageConfigurationError('Ligne S3 sans storage_key');
  }
  return row.storageKey;
}

export interface ChatStorageOptions {
  /** Client aws4fetch (ou faux client de test) injecté dans le driver S3. */
  s3Client?: ChatS3FetchClient;
  /** Journal d'avertissement injectable ; défaut `console.warn`. */
  warn?: (message: string) => void;
}

function requestedDriver(env: NodeJS.ProcessEnv, warn: (message: string) => void): ChatStorageDriver {
  const raw = env.CHAT_STORAGE_DRIVER?.trim().toLowerCase();
  if (raw === undefined || raw === '') return 'db';
  if (isChatStorageDriver(raw)) return raw;
  warn(`[chatStorage] CHAT_STORAGE_DRIVER="${raw}" inconnu — repli sur db.`);
  return 'db';
}

/**
 * Implémentation routée : l'upload suit la configuration, la lecture et la
 * suppression suivent la ligne. C'est ce qui permet une migration progressive
 * (lignes db historiques + nouveaux objets s3 dans la même table).
 */
class RoutedChatStorage implements ChatStorage {
  readonly driver: ChatStorageDriver;
  private readonly env: NodeJS.ProcessEnv;
  private readonly options: ChatStorageOptions;
  private readonly warn: (message: string) => void;

  constructor(env: NodeJS.ProcessEnv, options: ChatStorageOptions) {
    this.env = env;
    this.options = options;
    this.warn = options.warn ?? ((message) => console.warn(message));

    const requested = requestedDriver(env, this.warn);
    if (requested === 's3') {
      const { config, missing } = readChatS3Config(env);
      if (!config) {
        this.warn(
          `[chatStorage] CHAT_STORAGE_DRIVER=s3 mais ${missing.join(', ')} manquant(s) — repli sur le stockage base.`,
        );
        this.driver = 'db';
      } else {
        this.driver = 's3';
      }
    } else {
      this.driver = requested;
    }
  }

  private driverForWrite(): ChatStorage {
    if (this.driver === 's3') {
      const { config } = readChatS3Config(this.env);
      // Le constructeur a validé la présence ; une variable retirée entre-
      // temps ne doit pas faire écrire silencieusement dans la base.
      if (!config) {
        throw new ChatStorageConfigurationError(
          'Driver s3 sélectionné mais configuration incomplète',
        );
      }
      return new S3ChatStorage(config, this.options.s3Client);
    }
    return new DbChatStorage();
  }

  private driverForRow(row: ChatAttachmentStorageRow): ChatStorage {
    const raw = row.storageDriver;
    if (raw === null || raw === undefined || raw === '') return new DbChatStorage();
    if (!isChatStorageDriver(raw)) {
      throw new ChatStorageConfigurationError(
        `storage_driver inconnu sur la ligne : ${String(raw)}`,
      );
    }
    if (raw === 's3') {
      const { config, missing } = readChatS3Config(this.env);
      if (!config) {
        throw new ChatStorageConfigurationError(
          `Ligne S3 illisible : ${missing.join(', ')} manquant(s)`,
        );
      }
      return new S3ChatStorage(config, this.options.s3Client);
    }
    return new DbChatStorage();
  }

  async put(
    buffer: Buffer,
    mime: string,
    channelId: number,
    hash?: string | null,
  ): Promise<StoredChatAttachment> {
    return this.driverForWrite().put(buffer, mime, channelId, hash);
  }

  async get(row: ChatAttachmentStorageRow): Promise<Buffer> {
    return this.driverForRow(row).get(row);
  }

  async delete(row: ChatAttachmentStorageRow): Promise<void> {
    return this.driverForRow(row).delete(row);
  }
}

/**
 * Fabrique PURE : aucune lecture implicite de `process.env` si un env explicite
 * est fourni. Utilisée par les tests et par le singleton applicatif.
 */
export function createChatStorage(
  env: NodeJS.ProcessEnv = process.env,
  options: ChatStorageOptions = {},
): ChatStorage {
  return new RoutedChatStorage(env, options);
}

let singleton: ChatStorage | null = null;

/** Singleton paresseux : l'environnement est lu au premier appel seulement. */
export function getChatStorage(): ChatStorage {
  if (!singleton) singleton = createChatStorage();
  return singleton;
}

/** Réinitialise le singleton (tests/config rechargée). */
export function resetChatStorage(): void {
  singleton = null;
}
