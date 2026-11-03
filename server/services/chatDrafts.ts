import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatDrafts } from '../db/schema.js';
import {
  assertReplyParent,
  ChatError,
  getChannelForUser,
  normalizeParentMessageId,
  type ChatActor,
} from './chat.js';

/**
 * BROUILLONS DE MESSAGE (Lot 3, migration 0039) — service.
 *
 * Un brouillon appartient à UN utilisateur et à UN contexte :
 *   - `parentMessageId = null` : composeur du canal ;
 *   - `parentMessageId = <racine>` : composeur du fil ouvert sur cette racine.
 *
 * Le corps n'est jamais journalisé ni émis dans un événement : un brouillon
 * peut contenir des informations sensibles que l'auteur n'a pas encore décidé
 * d'envoyer. Seuls `body` et `updated_at` sortent de ce module.
 *
 * ACCÈS : chaque opération commence par `getChannelForUser` (403/404), puis
 * valide le parent de fil avec le MÊME helper que l'envoi. Un brouillon de fil
 * ne peut donc jamais viser une réponse (un seul niveau) ni une racine d'un
 * autre canal.
 *
 * Le client peut perdre la réponse HTTP (reconnexion, onglet fermé) : toutes
 * les écritures sont des UPSERT sur l'index partiel adapté, donc une requête
 * rejouée ne crée jamais de doublon. Deux onglets restent « dernier écrivain
 * gagne », comme pour l'envoi lui-même.
 */

/** Longueur maximale d'un brouillon — miroir exact de la contrainte SQL. */
export const CHAT_DRAFT_MAX = 2000;

/** DTO minimal exposé au client. Aucun identifiant interne n'est nécessaire. */
export interface ChatDraft {
  body: string;
  updatedAt: string;
}

type ChatDraftRow = {
  body: string;
  updatedAt: Date | string;
};

/** Contexte d'exécution : `db` ou la transaction d'envoi. */
type DraftTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function draftOf(row: ChatDraftRow): ChatDraft {
  return {
    body: row.body,
    updatedAt: row.updatedAt instanceof Date
      ? row.updatedAt.toISOString()
      : new Date(row.updatedAt).toISOString(),
  };
}

/**
 * Corps normalisé : espaces de bord retirés. Vide est AUTORISÉ ici : c'est le
 * signal de suppression d'un brouillon. Un corps non textuel ou trop long est
 * un 400 `invalid_body`, jamais une troncature silencieuse.
 */
function normalizeDraftBody(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatError(400, 'invalid_body', 'Le brouillon doit être un texte');
  }
  const body = raw.trim();
  if (body.length > CHAT_DRAFT_MAX) {
    throw new ChatError(
      400,
      'invalid_body',
      `Le brouillon dépasse ${CHAT_DRAFT_MAX} caractères`,
    );
  }
  return body;
}

/** Filtre exact du contexte, y compris la distinction NULL / non NULL. */
function draftWhere(userId: number, channelId: number, parentMessageId: number | null) {
  const base = and(eq(chatDrafts.userId, userId), eq(chatDrafts.channelId, channelId));
  return parentMessageId === null
    ? and(base, isNull(chatDrafts.parentMessageId))
    : and(base, eq(chatDrafts.parentMessageId, parentMessageId));
}

/**
 * Valide l'accès et le parent. Retourne le parent normalisé pour que
 * l'appelant n'ait jamais à refaire la conversion.
 */
async function assertDraftTarget(
  user: ChatActor,
  channelId: number,
  rawParent: unknown,
): Promise<number | null> {
  await getChannelForUser(user, channelId);
  const parentMessageId = normalizeParentMessageId(rawParent);
  if (parentMessageId !== null) {
    await assertReplyParent(channelId, parentMessageId);
  }
  return parentMessageId;
}

/** Brouillon du contexte, ou `null` quand l'utilisateur n'en a pas. */
export async function getDraft(
  user: ChatActor,
  channelId: number,
  parentMessageId: unknown = null,
): Promise<ChatDraft | null> {
  const parent = await assertDraftTarget(user, channelId, parentMessageId);
  const [row] = await db
    .select({ body: chatDrafts.body, updatedAt: chatDrafts.updatedAt })
    .from(chatDrafts)
    .where(draftWhere(user.userId, channelId, parent))
    .limit(1);
  return row ? draftOf(row) : null;
}

/**
 * Enregistre le brouillon. Un corps vide (ou uniquement des espaces) SUPPRIME
 * le brouillon et renvoie `null` : le client n'a pas besoin d'un DELETE séparé
 * quand l'utilisateur efface tout.
 */
export async function upsertDraft(
  user: ChatActor,
  channelId: number,
  rawBody: unknown,
  parentMessageId: unknown = null,
): Promise<ChatDraft | null> {
  const parent = await assertDraftTarget(user, channelId, parentMessageId);
  const body = normalizeDraftBody(rawBody);

  if (body.length === 0) {
    await db.delete(chatDrafts).where(draftWhere(user.userId, channelId, parent));
    return null;
  }

  // Postgres ne peut pas inférer un index partiel sans son prédicat : le
  // `targetWhere` doit correspondre EXACTEMENT à `chat_drafts_root_uq` ou
  // `chat_drafts_thread_uq`, sinon l'upsert échoue au lieu de mettre à jour.
  const [row] =
    parent === null
      ? await db
          .insert(chatDrafts)
          .values({ userId: user.userId, channelId, parentMessageId: null, body })
          .onConflictDoUpdate({
            target: [chatDrafts.userId, chatDrafts.channelId],
            targetWhere: sql`${chatDrafts.parentMessageId} IS NULL`,
            set: { body, updatedAt: sql`NOW()` },
          })
          .returning({ body: chatDrafts.body, updatedAt: chatDrafts.updatedAt })
      : await db
          .insert(chatDrafts)
          .values({ userId: user.userId, channelId, parentMessageId: parent, body })
          .onConflictDoUpdate({
            target: [chatDrafts.userId, chatDrafts.channelId, chatDrafts.parentMessageId],
            targetWhere: sql`${chatDrafts.parentMessageId} IS NOT NULL`,
            set: { body, updatedAt: sql`NOW()` },
          })
          .returning({ body: chatDrafts.body, updatedAt: chatDrafts.updatedAt });

  return row ? draftOf(row) : null;
}

/** Suppression idempotente du brouillon du contexte. */
export async function deleteDraft(
  user: ChatActor,
  channelId: number,
  parentMessageId: unknown = null,
): Promise<void> {
  const parent = await assertDraftTarget(user, channelId, parentMessageId);
  await db.delete(chatDrafts).where(draftWhere(user.userId, channelId, parent));
}

/**
 * Suppression par l'envoi, DANS la transaction du message.
 *
 * Appelée après l'insertion réussie : si le message ou une pièce jointe échoue,
 * le rollback conserve le brouillon. L'accès et le parent ont déjà été validés
 * par `sendMessage` ; aucune requête supplémentaire n'est nécessaire ici.
 */
export async function deleteDraftForSend(
  tx: DraftTransaction,
  user: Pick<ChatActor, 'userId'>,
  channelId: number,
  parentMessageId: number | null,
): Promise<void> {
  await tx.delete(chatDrafts).where(draftWhere(user.userId, channelId, parentMessageId));
}
