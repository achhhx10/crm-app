import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  purgeOrphanChatAttachments,
  purgeStaleChatDrafts,
  purgeStaleChatReports,
} from '../../server/services/chatMaintenance.js';
import type { ChatStorage } from '../../server/services/chatStorage.js';

/**
 * Purge des pièces jointes orphelines (Lot 3) — PGlite réelle.
 *
 * Ce que ces tests figent :
 *   - seules les lignes `message_id IS NULL` de plus de 24 h sont supprimées ;
 *   - un upload récent (composition en cours) et une pièce rattachée survivent ;
 *   - `batch` et `maxBatches` bornent le travail d'un tick ;
 *   - la suppression revalide `message_id IS NULL` : une pièce rattachée entre
 *     le SELECT et le DELETE n'est jamais perdue ;
 *   - le service ne lève jamais, même quand la base est indisponible.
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

const PASSWORD = 'chat-maintenance-password';

let pg: PGlite;
let db: any;

let uploaderId = 0;
let channelId = 0;
let linkedMessageId = 0;

async function insertAttachment(options: {
  size: number;
  ageHours: number;
  messageId?: number | null;
  filename?: string;
  storageDriver?: 'db' | 's3';
  storageKey?: string;
}): Promise<number> {
  const createdAt = new Date(Date.now() - options.ageHours * 3_600_000);
  const isS3 = options.storageDriver === 's3';
  const [row] = await db
    .insert(schema.chatAttachments)
    .values({
      channelId,
      uploaderId,
      messageId: options.messageId ?? null,
      filename: options.filename ?? 'purge.png',
      mime: 'image/png',
      kind: 'image',
      size: options.size,
      data: isS3 ? null : Buffer.alloc(options.size, 1),
      storageDriver: options.storageDriver ?? 'db',
      storageKey: isS3 ? (options.storageKey ?? `chat/${channelId}/${randomUUID()}`) : null,
      createdAt,
    })
    .returning({ id: schema.chatAttachments.id });
  return row.id as number;
}

async function attachmentIds(): Promise<number[]> {
  const rows = await db
    .select({ id: schema.chatAttachments.id })
    .from(schema.chatAttachments)
    .orderBy(schema.chatAttachments.id);
  return rows.map((row: { id: number }) => row.id);
}

async function insertDraft(options: {
  ageDays: number;
  body?: string;
  parentMessageId?: number | null;
}): Promise<number> {
  const touchedAt = new Date(Date.now() - options.ageDays * 86_400_000);
  const [row] = await db
    .insert(schema.chatDrafts)
    .values({
      userId: uploaderId,
      channelId,
      parentMessageId: options.parentMessageId ?? null,
      body: options.body ?? 'Brouillon de purge',
      createdAt: touchedAt,
      updatedAt: touchedAt,
    })
    .returning({ id: schema.chatDrafts.id });
  return row.id as number;
}

async function draftIds(): Promise<number[]> {
  const rows = await db
    .select({ id: schema.chatDrafts.id })
    .from(schema.chatDrafts)
    .orderBy(schema.chatDrafts.id);
  return rows.map((row: { id: number }) => row.id);
}

async function insertReport(options: {
  status: 'pending' | 'resolved' | 'dismissed';
  ageDays: number;
  messageId?: number;
}): Promise<number> {
  const createdAt = new Date(Date.now() - options.ageDays * 86_400_000);
  const resolvedAt =
    options.status === 'pending'
      ? null
      : new Date(Date.now() - options.ageDays * 86_400_000);
  const [row] = await db
    .insert(schema.chatMessageReports)
    .values({
      messageId: options.messageId ?? linkedMessageId,
      reporterId: uploaderId,
      reason: 'spam',
      status: options.status,
      resolvedAt,
      createdAt,
    })
    .returning({ id: schema.chatMessageReports.id });
  return row.id as number;
}

async function reportIds(): Promise<number[]> {
  const rows = await db
    .select({ id: schema.chatMessageReports.id })
    .from(schema.chatMessageReports)
    .orderBy(schema.chatMessageReports.id);
  return rows.map((row: { id: number }) => row.id);
}

/**
 * Faux driver S3 : la purge ne fait que `delete`, mais l'interface complète
 * garantit qu'aucun test ne dépend d'un objet partiel.
 */
function fakeObjectStorage(options: { failDelete?: boolean } = {}): {
  storage: ChatStorage;
  deletedKeys: string[];
} {
  const deletedKeys: string[] = [];
  return {
    deletedKeys,
    storage: {
      driver: 's3',
      async put(buffer) {
        return {
          storageDriver: 's3',
          storageKey: `chat/test/${randomUUID()}`,
          sha256: '0'.repeat(64),
          data: null,
        };
      },
      async get() {
        return Buffer.from('objet-s3');
      },
      async delete(row) {
        if (options.failDelete) throw new Error('S3 indisponible');
        if (row.storageKey) deletedKeys.push(row.storageKey);
      },
    },
  };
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

  const [user] = await db
    .insert(schema.users)
    .values({
      name: 'Purge Uploader',
      email: 'purge-uploader@test.ch',
      password: await hashPassword(PASSWORD),
      role: 'agent',
      teamId: null,
    })
    .returning();
  uploaderId = user.id;

  const [channel] = await db
    .insert(schema.chatChannels)
    .values({
      slug: 'purge-tests',
      name: 'Purge tests',
      kind: 'custom',
      createdBy: uploaderId,
    })
    .returning();
  channelId = channel.id;

  const [message] = await db
    .insert(schema.chatMessages)
    .values({ channelId, authorId: uploaderId, body: 'Message lié pour la purge' })
    .returning({ id: schema.chatMessages.id });
  linkedMessageId = message.id;
});

beforeEach(async () => {
  await db.delete(schema.chatMessageReports);
  await db.delete(schema.chatAttachments);
  await db.delete(schema.chatDrafts);
});

afterAll(async () => {
  await pg?.close();
});

describe('Purge des pièces jointes orphelines', () => {
  it('supprime les orphelins de plus de 24 h, conserve récents et rattachés', async () => {
    const oldOrphan = await insertAttachment({ size: 123, ageHours: 48 });
    const freshOrphan = await insertAttachment({ size: 50, ageHours: 2 });
    const oldLinked = await insertAttachment({
      size: 70,
      ageHours: 48,
      messageId: linkedMessageId,
    });

    const result = await purgeOrphanChatAttachments();

    expect(result).toEqual({
      deleted: 1,
      bytes: 123,
      batches: 1,
      objectsDeleted: 0,
      objectErrors: 0,
    });
    expect(await attachmentIds()).toEqual([freshOrphan, oldLinked]);
    expect(await attachmentIds()).not.toContain(oldOrphan);
  });

  it('respecte batch et maxBatches, puis reprend au tick suivant', async () => {
    const sizes = [10, 20, 30, 40, 50];
    for (const size of sizes) {
      await insertAttachment({ size, ageHours: 72 });
    }

    const first = await purgeOrphanChatAttachments({ batch: 2, maxBatches: 2 });
    // Ordre id ASC : les quatre premiers lots/éléments partent, pas le dernier.
    expect(first).toEqual({
      deleted: 4,
      bytes: 100,
      batches: 2,
      objectsDeleted: 0,
      objectErrors: 0,
    });
    expect(await attachmentIds()).toHaveLength(1);

    const second = await purgeOrphanChatAttachments();
    expect(second).toEqual({
      deleted: 1,
      bytes: 50,
      batches: 1,
      objectsDeleted: 0,
      objectErrors: 0,
    });
    expect(await attachmentIds()).toEqual([]);
  });

  it('revalide message_id : une pièce rattachée pendant la purge est conservée', async () => {
    const orphanId = await insertAttachment({ size: 90, ageHours: 48 });

    // Le SELECT est enfilé avant l'UPDATE sur la connexion PGlite ; le DELETE
    // (enfilé après) voit donc `message_id` renseigné et ne supprime rien.
    const purgePromise = purgeOrphanChatAttachments({ batch: 200, maxBatches: 1 });
    const linkPromise = db
      .update(schema.chatAttachments)
      .set({ messageId: linkedMessageId })
      .where(eq(schema.chatAttachments.id, orphanId));

    const [purge] = await Promise.all([purgePromise, linkPromise]);

    expect(purge).toEqual({
      deleted: 0,
      bytes: 0,
      batches: 1,
      objectsDeleted: 0,
      objectErrors: 0,
    });
    const rows = await db
      .select({ id: schema.chatAttachments.id, messageId: schema.chatAttachments.messageId })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.id, orphanId));
    expect(rows).toEqual([{ id: orphanId, messageId: linkedMessageId }]);
  });

  it('respecte le seuil `hours` injecté', async () => {
    await insertAttachment({ size: 5, ageHours: 2 });

    expect(await purgeOrphanChatAttachments({ hours: 24 })).toEqual({
      deleted: 0,
      bytes: 0,
      batches: 0,
      objectsDeleted: 0,
      objectErrors: 0,
    });
    expect(await purgeOrphanChatAttachments({ hours: 1 })).toEqual({
      deleted: 1,
      bytes: 5,
      batches: 1,
      objectsDeleted: 0,
      objectErrors: 0,
    });
  });

  it('supprime les objets S3 des orphelins et compte les objets', async () => {
    const fake = fakeObjectStorage();
    const orphan = await insertAttachment({
      size: 12,
      ageHours: 48,
      storageDriver: 's3',
      storageKey: 'chat/1/orphelin-s3',
    });

    const result = await purgeOrphanChatAttachments({ storage: fake.storage });

    expect(result).toEqual({
      deleted: 1,
      bytes: 12,
      batches: 1,
      objectsDeleted: 1,
      objectErrors: 0,
    });
    expect(fake.deletedKeys).toEqual(['chat/1/orphelin-s3']);
    expect(await attachmentIds()).not.toContain(orphan);
  });

  it('conserve la suppression SQL quand S3 échoue et loggue l’objet en erreur', async () => {
    const logger = vi.fn();
    const fake = fakeObjectStorage({ failDelete: true });
    const orphan = await insertAttachment({
      size: 9,
      ageHours: 48,
      storageDriver: 's3',
      storageKey: 'chat/1/panne-s3',
    });

    const result = await purgeOrphanChatAttachments({
      storage: fake.storage,
      logger,
    });

    expect(result).toEqual({
      deleted: 1,
      bytes: 9,
      batches: 1,
      objectsDeleted: 0,
      objectErrors: 1,
    });
    expect(await attachmentIds()).not.toContain(orphan);
    expect(logger).toHaveBeenCalledTimes(1);
    expect(String(logger.mock.calls[0][0])).toContain('S3');
  });

  it('ne lève jamais : une base indisponible retourne un résultat vide', async () => {
    const logger = vi.fn();
    const realDb = state.db;
    state.db = null;
    try {
      const result = await purgeOrphanChatAttachments({ logger });
      expect(result).toEqual({
        deleted: 0,
        bytes: 0,
        batches: 0,
        objectsDeleted: 0,
        objectErrors: 0,
      });
      expect(logger).toHaveBeenCalledTimes(1);
      expect(String(logger.mock.calls[0][0])).toContain('purge');
    } finally {
      state.db = realDb;
    }
  });
});

describe('Purge des brouillons inactifs', () => {
  it('supprime les brouillons de plus de 30 jours et conserve les récents', async () => {
    const stale = await insertDraft({ ageDays: 31, body: 'Vieux brouillon' });
    const fresh = await insertDraft({
      ageDays: 29,
      body: 'Brouillon récent',
      parentMessageId: linkedMessageId,
    });

    const result = await purgeStaleChatDrafts();

    expect(result).toEqual({ deleted: 1, batches: 1 });
    expect(await draftIds()).toEqual([fresh]);
    expect(await draftIds()).not.toContain(stale);
  });

  it('revalide updated_at : un autosave pendant la purge est conservé', async () => {
    const draftId = await insertDraft({ ageDays: 45, body: 'En cours de rédaction' });

    // PGlite sérialise : le SELECT de la purge est enfilé avant l'autosave,
    // le DELETE conditionnel après. Le brouillon doit survivre.
    const purgePromise = purgeStaleChatDrafts({ batch: 200, maxBatches: 1 });
    const autosavePromise = db
      .update(schema.chatDrafts)
      .set({ updatedAt: new Date() })
      .where(eq(schema.chatDrafts.id, draftId));

    const [purge] = await Promise.all([purgePromise, autosavePromise]);

    expect(purge).toEqual({ deleted: 0, batches: 1 });
    expect(await draftIds()).toEqual([draftId]);
  });

  it('respecte batch et maxBatches, puis reprend au tick suivant', async () => {
    for (let index = 0; index < 5; index += 1) {
      const [context] = await db
        .insert(schema.chatMessages)
        .values({ channelId, authorId: uploaderId, body: `Contexte ${index}` })
        .returning({ id: schema.chatMessages.id });
      await insertDraft({ ageDays: 40, parentMessageId: context.id });
    }

    const first = await purgeStaleChatDrafts({ batch: 2, maxBatches: 2 });
    expect(first).toEqual({ deleted: 4, batches: 2 });
    expect(await draftIds()).toHaveLength(1);

    const second = await purgeStaleChatDrafts();
    expect(second).toEqual({ deleted: 1, batches: 1 });
    expect(await draftIds()).toEqual([]);
  });

  it('respecte le seuil `days` injecté', async () => {
    await insertDraft({ ageDays: 2 });

    expect(await purgeStaleChatDrafts({ days: 30 })).toEqual({ deleted: 0, batches: 0 });
    expect(await purgeStaleChatDrafts({ days: 1 })).toEqual({ deleted: 1, batches: 1 });
  });

  it('ne lève jamais : une base indisponible retourne un résultat vide', async () => {
    const logger = vi.fn();
    const realDb = state.db;
    state.db = null;
    try {
      const result = await purgeStaleChatDrafts({ logger });
      expect(result).toEqual({ deleted: 0, batches: 0 });
      expect(logger).toHaveBeenCalledTimes(1);
      expect(String(logger.mock.calls[0][0])).toContain('brouillons');
    } finally {
      state.db = realDb;
    }
  });
});

describe('Purge des signalements traités', () => {
  it('supprime resolved/dismissed de plus de 365 jours, conserve récent et pending', async () => {
    const oldResolved = await insertReport({ status: 'resolved', ageDays: 400 });
    const oldDismissed = await insertReport({ status: 'dismissed', ageDays: 800 });
    const recentResolved = await insertReport({ status: 'resolved', ageDays: 10 });
    const oldPending = await insertReport({ status: 'pending', ageDays: 500 });

    const result = await purgeStaleChatReports();

    expect(result).toEqual({ deleted: 2, resolved: 1, dismissed: 1, batches: 1 });
    expect(await reportIds()).toEqual([recentResolved, oldPending]);
    expect(await reportIds()).not.toContain(oldResolved);
    expect(await reportIds()).not.toContain(oldDismissed);
  });

  it('respecte batch et maxBatches, puis reprend au tick suivant', async () => {
    for (let index = 0; index < 5; index += 1) {
      await insertReport({ status: 'resolved', ageDays: 400 });
    }

    const first = await purgeStaleChatReports({ batch: 2, maxBatches: 2 });
    expect(first).toEqual({ deleted: 4, resolved: 4, dismissed: 0, batches: 2 });
    expect(await reportIds()).toHaveLength(1);

    const second = await purgeStaleChatReports();
    expect(second).toEqual({ deleted: 1, resolved: 1, dismissed: 0, batches: 1 });
    expect(await reportIds()).toEqual([]);
  });

  it('respecte le seuil `days` injecté', async () => {
    await insertReport({ status: 'dismissed', ageDays: 2 });

    expect(await purgeStaleChatReports({ days: 30 })).toEqual({
      deleted: 0,
      resolved: 0,
      dismissed: 0,
      batches: 0,
    });
    expect(await purgeStaleChatReports({ days: 1 })).toEqual({
      deleted: 1,
      resolved: 0,
      dismissed: 1,
      batches: 1,
    });
  });

  it('revalide statut et seuil : un pending redevenu récent survit', async () => {
    const reportId = await insertReport({ status: 'resolved', ageDays: 400 });

    // PGlite sérialise : le SELECT de la purge est enfilé avant l'UPDATE, le
    // DELETE conditionnel après. La ligne redevenue pending doit survivre.
    const purgePromise = purgeStaleChatReports({ batch: 200, maxBatches: 1 });
    const reopenPromise = db
      .update(schema.chatMessageReports)
      .set({ status: 'pending', resolvedAt: null })
      .where(eq(schema.chatMessageReports.id, reportId));

    const [purge] = await Promise.all([purgePromise, reopenPromise]);

    expect(purge).toEqual({ deleted: 0, resolved: 0, dismissed: 0, batches: 1 });
    expect(await reportIds()).toEqual([reportId]);
  });

  it('ne lève jamais : une base indisponible retourne un résultat vide', async () => {
    const logger = vi.fn();
    const realDb = state.db;
    state.db = null;
    try {
      const result = await purgeStaleChatReports({ logger });
      expect(result).toEqual({ deleted: 0, resolved: 0, dismissed: 0, batches: 0 });
      expect(logger).toHaveBeenCalledTimes(1);
      expect(String(logger.mock.calls[0][0])).toContain('signalements');
    } finally {
      state.db = realDb;
    }
  });
});
