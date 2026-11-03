import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatStorageUnavailableError,
  DbChatStorage,
  buildChatAttachmentStorageKey,
  createChatStorage,
  getChatStorage,
  resetChatStorage,
  type ChatS3FetchClient,
} from '../../server/services/chatStorage.js';
import {
  buildChatS3ObjectUrl,
  readChatS3Config,
  type ChatS3Config,
} from '../../server/services/chatStorageS3.js';

const S3_ENV = {
  CHAT_STORAGE_DRIVER: 's3',
  CHAT_S3_ENDPOINT: 'https://r2.example.test',
  CHAT_S3_BUCKET: 'crm-media',
  CHAT_S3_ACCESS_KEY_ID: 'test-key-id',
  CHAT_S3_SECRET_ACCESS_KEY: 'test-secret',
  CHAT_S3_REGION: 'auto',
  CHAT_S3_FORCE_PATH_STYLE: 'true',
  CHAT_S3_PREFIX: 'chat',
} satisfies NodeJS.ProcessEnv;

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

interface FakeS3Call {
  url: string;
  init?: RequestInit;
}

function fakeS3(respond: (call: FakeS3Call) => Response | Promise<Response>): {
  client: ChatS3FetchClient;
  calls: FakeS3Call[];
} {
  const calls: FakeS3Call[] = [];
  return {
    calls,
    client: {
      fetch: async (url, init) => {
        const call = { url, init };
        calls.push(call);
        return respond(call);
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetChatStorage();
});

describe('chatStorage — driver base (défaut, sans environnement)', () => {
  it('écrit les octets dans data, sans clé S3, et calcule le sha256', async () => {
    const warn = vi.fn();
    const storage = createChatStorage({}, { warn });
    const buffer = Buffer.from('bonjour-piece-jointe');

    expect(storage.driver).toBe('db');
    expect(warn).not.toHaveBeenCalled();

    const stored = await storage.put(buffer, 'image/png', 42);
    expect(stored).toEqual({
      storageDriver: 'db',
      storageKey: null,
      sha256: sha256(buffer),
      data: buffer,
    });

    await expect(
      storage.get({ storageDriver: 'db', storageKey: null, data: buffer }),
    ).resolves.toEqual(buffer);
    await expect(
      storage.get({ storageDriver: 'db', storageKey: null, data: new Uint8Array(buffer) }),
    ).resolves.toEqual(buffer);

    // Supprimer une ligne db est un DELETE SQL : le driver est un no-op.
    await expect(
      storage.delete({ storageDriver: 'db', storageKey: null, data: buffer }),
    ).resolves.toBeUndefined();
  });

  it('refuse un SHA-256 fourni invalide ou qui ne correspond pas aux octets', async () => {
    const storage = new DbChatStorage();
    const buffer = Buffer.from('contenu');

    await expect(storage.put(buffer, 'application/pdf', 1, 'pas-hex')).rejects.toThrow(
      /sha256 invalide/,
    );
    await expect(
      storage.put(buffer, 'application/pdf', 1, '0'.repeat(64)),
    ).rejects.toThrow(/sha256 fourni incompatible/);
    await expect(
      storage.put(buffer, 'application/pdf', 1, sha256(buffer)),
    ).resolves.toMatchObject({ sha256: sha256(buffer) });
  });

  it('refuse un buffer vide', async () => {
    const storage = new DbChatStorage();
    await expect(storage.put(Buffer.alloc(0), 'image/png', 1)).rejects.toThrow(/Octets vides/);
  });
});

describe('chatStorage — sélection du driver S3', () => {
  it('lit la configuration S3 avec les défauts région/prefix/path-style', () => {
    const { config, missing } = readChatS3Config(S3_ENV);
    expect(missing).toEqual([]);
    expect(config).toMatchObject({
      endpoint: 'https://r2.example.test',
      bucket: 'crm-media',
      region: 'auto',
      accessKeyId: 'test-key-id',
      secretAccessKey: 'test-secret',
      forcePathStyle: true,
      prefix: 'chat',
    });
  });

  it('construit une URL path-style endpoint/bucket/clef', () => {
    const config: ChatS3Config = {
      endpoint: 'https://r2.example.test',
      bucket: 'crm-media',
      region: 'auto',
      accessKeyId: 'k',
      secretAccessKey: 's',
      forcePathStyle: true,
      prefix: 'chat',
    };
    expect(buildChatS3ObjectUrl(config, 'chat/42/abc')).toBe(
      'https://r2.example.test/crm-media/chat/42/abc',
    );
  });

  it('génère une clé chat/<channelId>/<uuid> et envoie un PUT privé content-type', async () => {
    const buffer = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]);
    const s3 = fakeS3(() => new Response(null, { status: 200 }));
    const storage = createChatStorage(S3_ENV, { s3Client: s3.client });

    expect(storage.driver).toBe('s3');
    const stored = await storage.put(buffer, 'audio/webm', 42);

    expect(stored.storageDriver).toBe('s3');
    expect(stored.data).toBeNull();
    expect(stored.storageKey).toMatch(/^chat\/42\/[0-9a-f-]{36}$/);
    expect(stored.sha256).toBe(sha256(buffer));

    expect(s3.calls).toHaveLength(1);
    expect(s3.calls[0].init?.method).toBe('PUT');
    expect(s3.calls[0].url).toBe(
      `https://r2.example.test/crm-media/${stored.storageKey}`,
    );
    expect((s3.calls[0].init?.headers as Record<string, string>)['content-type']).toBe(
      'audio/webm',
    );
    expect(Buffer.from(s3.calls[0].init?.body as Uint8Array)).toEqual(buffer);
    // Aucune URL présignée : l'URL ne porte ni X-Amz-Signature ni expiration.
    expect(s3.calls[0].url).not.toContain('X-Amz-Signature');
  });

  it('lit et supprime un objet S3, delete étant idempotent sur 404', async () => {
    const s3 = fakeS3((call) => {
      if (call.init?.method === 'GET') {
        return new Response(Buffer.from('octets-s3'), { status: 200 });
      }
      if (call.init?.method === 'DELETE') {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 200 });
    });
    const storage = createChatStorage(S3_ENV, { s3Client: s3.client });
    const row = { storageDriver: 's3', storageKey: 'chat/7/abc', data: null };

    await expect(storage.get(row)).resolves.toEqual(Buffer.from('octets-s3'));
    await expect(storage.delete(row)).resolves.toBeUndefined();

    expect(s3.calls.map((call) => call.init?.method)).toEqual(['GET', 'DELETE']);
    expect(s3.calls.every((call) => call.url.endsWith('/crm-media/chat/7/abc'))).toBe(true);
  });

  it('remonte une erreur 503 quand S3 est en panne, sans repli DB', async () => {
    const s3 = fakeS3(() => new Response('boom', { status: 500 }));
    const storage = createChatStorage(S3_ENV, { s3Client: s3.client });

    await expect(storage.put(Buffer.from('x'), 'image/png', 1)).rejects.toBeInstanceOf(
      ChatStorageUnavailableError,
    );
    await expect(
      storage.get({ storageDriver: 's3', storageKey: 'chat/1/x', data: null }),
    ).rejects.toMatchObject({ status: 503 });
    expect(s3.calls).toHaveLength(2);
  });

  it('avertit et retombe sur db quand s3 est demandé sans identifiants', async () => {
    const warn = vi.fn();
    const storage = createChatStorage(
      {
        CHAT_STORAGE_DRIVER: 's3',
        CHAT_S3_ENDPOINT: 'https://r2.example.test',
        CHAT_S3_BUCKET: 'crm-media',
      },
      { warn },
    );

    expect(storage.driver).toBe('db');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/CHAT_S3_ACCESS_KEY_ID/);
    expect(warn.mock.calls[0][0]).toMatch(/CHAT_S3_SECRET_ACCESS_KEY/);
    expect(warn.mock.calls[0][0]).toMatch(/repli/);

    const buffer = Buffer.from('fallback-db');
    const stored = await storage.put(buffer, 'image/png', 1);
    expect(stored).toMatchObject({ storageDriver: 'db', storageKey: null, data: buffer });
  });

  it('reste en db par défaut sans aucune variable', () => {
    const storage = createChatStorage({}, { warn: vi.fn() });
    expect(storage.driver).toBe('db');
  });
});

describe('chatStorage — routage par ligne', () => {
  it('dispatche get/delete sur le storage_driver de la ligne, pas sur le driver courant', async () => {
    const s3 = fakeS3(() => new Response(Buffer.from('s3-bytes'), { status: 200 }));
    // L'upload reste en base (driver db), mais les identifiants S3 existent :
    // une ligne historique s3 doit rester lisible et supprimable.
    const storage = createChatStorage(
      {
        CHAT_S3_ENDPOINT: 'https://r2.example.test',
        CHAT_S3_BUCKET: 'crm-media',
        CHAT_S3_ACCESS_KEY_ID: 'key',
        CHAT_S3_SECRET_ACCESS_KEY: 'secret',
      },
      { s3Client: s3.client },
    );
    expect(storage.driver).toBe('db');

    const dbRow = { storageDriver: 'db', storageKey: null, data: Buffer.from('db-bytes') };
    await expect(storage.get(dbRow)).resolves.toEqual(Buffer.from('db-bytes'));
    expect(s3.calls).toHaveLength(0);

    const s3Row = { storageDriver: 's3', storageKey: 'chat/9/abc', data: null };
    await expect(storage.get(s3Row)).resolves.toEqual(Buffer.from('s3-bytes'));
    expect(s3.calls).toHaveLength(1);

    await expect(storage.delete(s3Row)).resolves.toBeUndefined();
    expect(s3.calls.map((call) => call.init?.method)).toEqual(['GET', 'DELETE']);
  });

  it('refuse une ligne s3 quand les identifiants manquent (pas de repli DB)', async () => {
    const storage = createChatStorage({});
    await expect(
      storage.get({ storageDriver: 's3', storageKey: 'chat/1/x', data: null }),
    ).rejects.toThrow(/Ligne S3 illisible/);
  });

  it('refuse un storage_driver inconnu plutôt que de deviner', async () => {
    const storage = createChatStorage({});
    await expect(
      storage.get({ storageDriver: 'ftp', storageKey: null, data: Buffer.from('x') }),
    ).rejects.toThrow(/storage_driver inconnu/);
  });
});

describe('chatStorage — fabrique paresseuse', () => {
  it('ne lit process.env qu’au premier getChatStorage()', () => {
    resetChatStorage();
    vi.stubEnv('CHAT_STORAGE_DRIVER', 's3');
    vi.stubEnv('CHAT_S3_ENDPOINT', 'https://r2.example.test');
    vi.stubEnv('CHAT_S3_BUCKET', 'crm-media');
    vi.stubEnv('CHAT_S3_ACCESS_KEY_ID', 'late-key');
    vi.stubEnv('CHAT_S3_SECRET_ACCESS_KEY', 'late-secret');

    // Le module a été importé bien avant ces variables : si la configuration
    // était lue à l'import, le singleton resterait en db.
    expect(getChatStorage().driver).toBe('s3');
    expect(getChatStorage()).toBe(getChatStorage());
  });

  it('construit la clé par défaut avec le préfixe chat', () => {
    expect(buildChatAttachmentStorageKey(3, 'chat', '00000000-0000-4000-8000-000000000000')).toBe(
      'chat/3/00000000-0000-4000-8000-000000000000',
    );
    expect(buildChatAttachmentStorageKey(3, '/media/chat/', 'u')).toBe('media/chat/3/u');
  });
});
