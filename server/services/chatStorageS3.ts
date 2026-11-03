import { AwsClient } from 'aws4fetch';

/**
 * Driver S3 (compatible AWS S3, Cloudflare R2, MinIO) des pièces jointes chat.
 *
 * Ce module reste VOLONTAIREMENT bas niveau : il signe et exécute des requêtes
 * HTTP, sans jamais lire l'environnement au moment de l'import. La
 * configuration est résolue par `readChatS3Config(env)`, appelée seulement par
 * la factory `getChatStorage()`.
 *
 * Le bucket est PRIVÉ : aucune URL présignée n'est générée, aucune ACL n'est
 * posée. La lecture et la suppression passent par le serveur, qui a déjà
 * vérifié l'accès au canal. Le mode path-style est le défaut (R2, MinIO) ; le
 * mode virtual-hosted reste disponible pour un bucket AWS classique.
 */

export interface ChatS3Config {
  endpoint: string;
  bucket: string;
  /** `auto` pour R2, région AWS (`eu-central-1`) pour S3. */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Path-style (`endpoint/bucket/key`) par défaut. */
  forcePathStyle: boolean;
  /** Préfixe racine des clés chat ; défaut `chat`. */
  prefix: string;
}

export interface ChatS3ConfigResult {
  config: ChatS3Config | null;
  /** Variables d'environnement manquantes, dans l'ordre de lecture. */
  missing: string[];
}

/** Sous-ensemble d'AwsClient utilisé ici, injectable dans les tests. */
export interface ChatS3FetchClient {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export class ChatS3Error extends Error {
  readonly code = 'chat_s3_error';
  constructor(
    message: string,
    readonly statusCode: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ChatS3Error';
  }
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBooleanEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = readEnv(env, name);
  if (raw === undefined) return fallback;
  return !['false', '0', 'no', 'off'].includes(raw.toLowerCase());
}

/** Normalise un préfixe de clé : pas de slash initial/final, défaut `chat`. */
export function normalizeChatS3Prefix(raw: string | undefined): string {
  const prefix = (raw ?? 'chat').replace(/^\/+|\/+$/g, '');
  return prefix.length > 0 ? prefix : 'chat';
}

/**
 * Résout la configuration S3 depuis l'environnement. Aucune exception : la
 * factory décide de l'avertissement et du repli. Les identifiants sont exigés
 * ensemble ; `CHAT_S3_REGION` défaut `auto`, `CHAT_S3_PREFIX` défaut `chat`.
 */
export function readChatS3Config(env: NodeJS.ProcessEnv = process.env): ChatS3ConfigResult {
  const endpoint = readEnv(env, 'CHAT_S3_ENDPOINT');
  const bucket = readEnv(env, 'CHAT_S3_BUCKET');
  const accessKeyId = readEnv(env, 'CHAT_S3_ACCESS_KEY_ID');
  const secretAccessKey = readEnv(env, 'CHAT_S3_SECRET_ACCESS_KEY');
  const region = readEnv(env, 'CHAT_S3_REGION') ?? 'auto';
  const sessionToken = readEnv(env, 'CHAT_S3_SESSION_TOKEN');
  const forcePathStyle = readBooleanEnv(env, 'CHAT_S3_FORCE_PATH_STYLE', true);
  const prefix = normalizeChatS3Prefix(readEnv(env, 'CHAT_S3_PREFIX'));

  const missing: string[] = [];
  if (!endpoint) missing.push('CHAT_S3_ENDPOINT');
  if (!bucket) missing.push('CHAT_S3_BUCKET');
  if (!accessKeyId) missing.push('CHAT_S3_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('CHAT_S3_SECRET_ACCESS_KEY');

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return { config: null, missing };
  }

  return {
    config: {
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken,
      forcePathStyle,
      prefix,
    },
    missing: [],
  };
}

function encodeKeyPath(key: string): string {
  return key
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * URL d'un objet. En path-style : `<endpoint>/<bucket>/<key>` ; en
 * virtual-hosted : `<bucket>.<host>/<key>`. Le endpoint peut déjà porter un
 * chemin (proxy), il est conservé.
 */
export function buildChatS3ObjectUrl(config: ChatS3Config, key: string): string {
  const url = new URL(config.endpoint);
  const keyPath = encodeKeyPath(key);
  if (config.forcePathStyle) {
    const base = url.pathname.replace(/\/+$/g, '');
    url.pathname = `${base}/${encodeURIComponent(config.bucket)}/${keyPath}`;
  } else {
    url.hostname = `${config.bucket}.${url.hostname}`;
    const base = url.pathname.replace(/\/+$/g, '');
    url.pathname = `${base}/${keyPath}`;
  }
  return url.toString();
}

/** Client aws4fetch signé pour le service S3, créé à la demande. */
export function createChatS3Client(config: ChatS3Config): AwsClient {
  return new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    service: 's3',
    region: config.region,
  });
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const body = await response.text();
    return body.slice(0, 500);
  } catch {
    return '';
  }
}

async function assertOk(response: Response, operation: string, key: string): Promise<void> {
  if (response.ok) return;
  const detail = await errorDetail(response);
  throw new ChatS3Error(
    `S3 ${operation} ${key} a échoué (${response.status})${detail ? ` : ${detail}` : ''}`,
    response.status,
  );
}

/**
 * Opérations objet bas niveau. Aucun repli base : une panne S3 remonte une
 * `ChatS3Error`, que le service mappe en 503. `delete` est idempotent (S3
 * répond 204 sur une clé absente ; 404 est aussi accepté).
 */
export class ChatS3ObjectStore {
  private readonly client: ChatS3FetchClient;

  constructor(
    readonly config: ChatS3Config,
    client?: ChatS3FetchClient,
  ) {
    this.client = client ?? createChatS3Client(config);
  }

  async put(key: string, buffer: Buffer, mime: string): Promise<void> {
    let response: Response;
    try {
      response = await this.client.fetch(buildChatS3ObjectUrl(this.config, key), {
        method: 'PUT',
        body: new Uint8Array(buffer),
        headers: { 'content-type': mime },
      });
    } catch (error) {
      throw new ChatS3Error(`S3 put ${key} est injoignable`, 0, { cause: error });
    }
    await assertOk(response, 'put', key);
  }

  async get(key: string): Promise<Buffer> {
    let response: Response;
    try {
      response = await this.client.fetch(buildChatS3ObjectUrl(this.config, key), {
        method: 'GET',
      });
    } catch (error) {
      throw new ChatS3Error(`S3 get ${key} est injoignable`, 0, { cause: error });
    }
    if (response.status === 404) {
      throw new ChatS3Error(`Objet S3 introuvable : ${key}`, 404);
    }
    await assertOk(response, 'get', key);
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    let response: Response;
    try {
      response = await this.client.fetch(buildChatS3ObjectUrl(this.config, key), {
        method: 'DELETE',
      });
    } catch (error) {
      throw new ChatS3Error(`S3 delete ${key} est injoignable`, 0, { cause: error });
    }
    // S3 est idempotent : supprimer une clé déjà absente n'est pas une erreur.
    if (response.status === 404) return;
    await assertOk(response, 'delete', key);
  }
}
