import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  chatChannelPins,
  chatChannels,
  chatMessages,
  users,
} from '../db/schema.js';
import { audit } from '../utils/audit.js';
import { emitEvent } from '../utils/events.js';
import {
  ChatError,
  channelMembers,
  getChannelForUser,
  type ChatActor,
} from './chat.js';

/**
 * ÉPINGLES DE CANAL (Lot 4a, migration 0040) — service.
 *
 * Règles produit :
 *   - seul un message RACINE peut être épinglé (un fil n'a qu'un niveau, une
 *     réponse n'a pas de contexte autonome dans le bandeau) ;
 *   - tout membre qui peut LIRE le canal peut épingler — aucune rôle admin
 *     n'est requis, la modération se fait par le retrait du message ;
 *   - plafond de 50 épingles par canal, refusé en 409 `pin_limit` ;
 *   - un canal archivé refuse l'écriture (409 `channel_archived`) mais reste
 *     lisible : `listPins` continue de fonctionner ;
 *   - chaque changement réel est audité (`chat_channel_pin`) et diffusé en
 *     `chat.channel.pin` aux SEULS membres du canal (deux participants pour un
 *     direct, jamais un admin non participant) ;
 *   - rejouer pin/unpin est idempotent : aucun doublon, aucun second audit ni
 *     événement si l'état demandé est déjà en place.
 *
 * Un tombstone supprime physiquement ses épingles dans la transaction de
 * `deleteMessage` (voir `chat.ts`) : le bandeau ne pointe jamais vers un
 * message supprimé, et `listPins` filtre malgré tout `deleted_at` pour les
 * épingles héritées d'une version antérieure.
 */

export const CHAT_PIN_LIMIT = 50;

export interface ChatPinItem {
  messageId: number;
  channelId: number;
  pinnedAt: string;
  pinnedBy: number | null;
  pinnedByName: string | null;
  authorId: number | null;
  authorName: string | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
  parentMessageId: number | null;
}

export interface ChatPinsResult {
  pins: ChatPinItem[];
  limit: number;
}

export interface ChatPinToggleResult {
  channelId: number;
  messageId: number;
  pinned: boolean;
  /** Nombre d'épingles du canal après l'opération (borné à 50). */
  count: number;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function pinCount(channelId: number): Promise<number> {
  const [row] = await db
    .select({ value: sql<number>`COUNT(*)::int` })
    .from(chatChannelPins)
    .where(eq(chatChannelPins.channelId, channelId));
  return Math.max(0, Number(row?.value ?? 0));
}

/**
 * Épingles d'un canal, plus récentes d'abord.
 *
 * Lecture autorisée même sur un canal archivé. La jointure auteur est
 * `LEFT JOIN` pour conserver une épingle dont le compte auteur a été purgé
 * (`author_id` SET NULL) ; l'UI affiche alors « Auteur supprimé ».
 */
export async function listPins(
  user: ChatActor,
  channelId: number,
): Promise<ChatPinsResult> {
  const channel = await getChannelForUser(user, channelId);

  const rows = await db
    .select({
      messageId: chatChannelPins.messageId,
      channelId: chatChannelPins.channelId,
      pinnedAt: chatChannelPins.pinnedAt,
      pinnedBy: chatChannelPins.pinnedBy,
      pinnedByName: sql<string | null>`(
        SELECT pinner.name FROM users pinner WHERE pinner.id = chat_channel_pins.pinned_by
      )`,
      authorId: chatMessages.authorId,
      authorName: users.name,
      body: chatMessages.body,
      createdAt: chatMessages.createdAt,
      editedAt: chatMessages.editedAt,
      parentMessageId: chatMessages.parentMessageId,
    })
    .from(chatChannelPins)
    .innerJoin(chatMessages, eq(chatChannelPins.messageId, chatMessages.id))
    .innerJoin(chatChannels, eq(chatChannelPins.channelId, chatChannels.id))
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(
      and(
        eq(chatChannelPins.channelId, channel.id),
        isNull(chatMessages.deletedAt),
        isNull(chatMessages.parentMessageId),
      ),
    )
    .orderBy(desc(chatChannelPins.pinnedAt), desc(chatChannelPins.messageId));

  return {
    pins: rows.map((row) => ({
      messageId: row.messageId,
      channelId: row.channelId,
      pinnedAt: iso(row.pinnedAt) ?? new Date().toISOString(),
      pinnedBy: row.pinnedBy,
      pinnedByName: row.pinnedByName,
      authorId: row.authorId,
      authorName: row.authorName,
      body: row.body,
      createdAt: iso(row.createdAt) ?? new Date().toISOString(),
      editedAt: iso(row.editedAt),
      parentMessageId: row.parentMessageId,
    })),
    limit: CHAT_PIN_LIMIT,
  };
}

async function emitPinEvent(args: {
  user: ChatActor;
  channel: { id: number; slug: string; kind: string; teamId: number | null };
  messageId: number;
  pinned: boolean;
}): Promise<void> {
  const members = await channelMembers(args.channel);
  await emitEvent({
    kind: 'chat.channel.pin',
    actor: { userId: args.user.userId, role: args.user.role },
    summary: args.pinned
      ? `Message épinglé dans #${args.channel.slug}`
      : `Message désépinglé dans #${args.channel.slug}`,
    payload: {
      channelId: args.channel.id,
      messageId: args.messageId,
      pinned: args.pinned,
      byUserId: args.user.userId,
    },
    // Pour un direct, `channelMembers` ne renvoie QUE les deux participants :
    // ni les admins, ni les autres agents ne reçoivent l'événement.
    visibleUserIds: members.map((member) => member.id),
    // Pin puis unpin sont deux faits distincts : une clé unique par action.
    dedupeKey: `chat-pin:${args.channel.id}:${args.messageId}:${
      args.pinned ? 'pin' : 'unpin'
    }:${randomUUID()}`,
  });
}

/**
 * Épingle un message racine. Idempotent : épingler une racine déjà épinglée
 * renvoie `pinned: true` sans second audit ni événement, et sans consommer le
 * plafond.
 */
export async function pinMessage(
  user: ChatActor,
  channelId: number,
  messageId: number,
): Promise<ChatPinToggleResult> {
  const channel = await getChannelForUser(user, channelId);
  if (channel.isArchived) {
    throw new ChatError(409, 'channel_archived', 'Ce canal est archivé');
  }

  const [message] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      parentMessageId: chatMessages.parentMessageId,
      deletedAt: chatMessages.deletedAt,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId))
    .limit(1);

  if (!message || message.channelId !== channelId) {
    // Même réponse pour « inconnu » et « autre canal » : on ne révèle pas
    // l'existence d'un message hors périmètre.
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }
  if (message.parentMessageId !== null) {
    throw new ChatError(
      400,
      'pin_requires_root',
      'Seul un message racine peut être épinglé',
    );
  }
  if (message.deletedAt !== null) {
    throw new ChatError(409, 'message_deleted', 'Ce message a été supprimé');
  }

  const outcome = await db.transaction(async (tx) => {
    // Verrou de canal : deux épingles concurrentes sur le 50e emplacement ne
    // peuvent pas dépasser le plafond. Le verrou est relâché à la fin de la
    // transaction, avant l'audit et l'événement (hors transaction).
    await tx
      .select({ id: chatChannels.id })
      .from(chatChannels)
      .where(eq(chatChannels.id, channelId))
      .for('update');

    const [existing] = await tx
      .select({ messageId: chatChannelPins.messageId })
      .from(chatChannelPins)
      .where(
        and(
          eq(chatChannelPins.channelId, channelId),
          eq(chatChannelPins.messageId, messageId),
        ),
      )
      .limit(1);
    if (existing) return { changed: false };

    const [aggregate] = await tx
      .select({ value: sql<number>`COUNT(*)::int` })
      .from(chatChannelPins)
      .where(eq(chatChannelPins.channelId, channelId));
    if (Number(aggregate?.value ?? 0) >= CHAT_PIN_LIMIT) {
      throw new ChatError(
        409,
        'pin_limit',
        `Un canal ne peut pas contenir plus de ${CHAT_PIN_LIMIT} messages épinglés`,
      );
    }

    const inserted = await tx
      .insert(chatChannelPins)
      .values({ channelId, messageId, pinnedBy: user.userId })
      .onConflictDoNothing({
        target: [chatChannelPins.channelId, chatChannelPins.messageId],
      })
      .returning({ messageId: chatChannelPins.messageId });

    return { changed: inserted.length > 0 };
  });

  if (outcome.changed) {
    await audit({
      entity: 'chat_channel_pin',
      entityId: messageId,
      action: 'pin',
      actorUserId: user.userId,
      before: null,
      after: { channelId, messageId, pinnedBy: user.userId },
    });
    await emitPinEvent({ user, channel, messageId, pinned: true });
  }

  return {
    channelId,
    messageId,
    pinned: true,
    count: await pinCount(channelId),
  };
}

/**
 * Retire une épingle. Idempotent : retirer une épingle absente renvoie
 * `pinned: false` sans audit ni événement. Le canal doit rester non archivé,
 * comme pour l'écriture d'une épingle.
 */
export async function unpinMessage(
  user: ChatActor,
  channelId: number,
  messageId: number,
): Promise<ChatPinToggleResult> {
  const channel = await getChannelForUser(user, channelId);
  if (channel.isArchived) {
    throw new ChatError(409, 'channel_archived', 'Ce canal est archivé');
  }

  const deleted = await db
    .delete(chatChannelPins)
    .where(
      and(
        eq(chatChannelPins.channelId, channelId),
        eq(chatChannelPins.messageId, messageId),
      ),
    )
    .returning({ pinnedBy: chatChannelPins.pinnedBy });

  if (deleted.length > 0) {
    await audit({
      entity: 'chat_channel_pin',
      entityId: messageId,
      action: 'unpin',
      actorUserId: user.userId,
      before: {
        channelId,
        messageId,
        pinnedBy: deleted[0]?.pinnedBy ?? null,
      },
      after: null,
    });
    await emitPinEvent({ user, channel, messageId, pinned: false });
  }

  return {
    channelId,
    messageId,
    pinned: false,
    count: await pinCount(channelId),
  };
}
