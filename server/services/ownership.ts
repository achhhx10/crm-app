import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { contacts, queueItems } from '../db/schema.js';
import { acquireContactAggregateLocksInTx } from './aggregateLock.js';
import {
  moveDealsToContactOwner,
  recordContactAssignments,
  type AssignmentReason,
  type OwnershipDatabase,
} from '../utils/ownership.js';

/**
 * SERVICE D'ASSIGNATION — UNE SEULE SOURCE DE VÉRITÉ
 *
 * DÉCISION DE MODÈLE (à lire avant de toucher `queue_items.assigned_to`) :
 *
 *   `contacts.assigned_to` est LA source de vérité de l'ownership.
 *   `queue_items.assigned_to` n'est qu'une RÉSERVATION de distribution :
 *   « l'admin souhaite que cette fiche de campagne soit travaillée par X ».
 *
 * Cette distinction existait déjà dans les commentaires du schéma, mais les
 * écritures ne la respectaient pas :
 *   • `distributeCampaign` ne touchait que `queue_items.assigned_to` ;
 *   • `reassignItem` ne touchait que `queue_items.assigned_to` ;
 *   • l'affectation en masse ne touchait que `contacts.assigned_to`.
 *
 * Résultat : un prospect pouvait appartenir à A, être réservé à B, et n'être
 * réclamable par personne (le claim exige contact libre ou déjà à soi). Ou
 * l'inverse : appartenir à A sans aucune ligne de file, donc invisible du
 * poste d'appel qui n'interrogeait que `queue_items`.
 *
 * RÈGLE UNIQUE appliquée ici :
 *   toute affectation écrit le CONTACT, puis aligne les RÉSERVATIONS de file
 *   encore ouvertes (pending, sans claim actif). Les claims en cours ne sont
 *   jamais déplacés en silence : ils représentent un travail commencé.
 *
 * Les deux écritures partagent la transaction de l'appelant. Un claim reste
 * donc atomique (item + claim + ownership dans un seul COMMIT), et une
 * distribution ne peut pas laisser un contact à moitié réassigné.
 */

export interface AssignContactOwnerInput {
  contactId: number;
  /** NULL = retour à la file partagée (désassignation). */
  toUserId: number | null;
  /** Admin/agent à l'origine du mouvement (traçabilité). */
  assignedBy: number | null;
  reason: AssignmentReason;
  /** Les deals suivent-ils le nouveau propriétaire ? Défaut : oui. */
  moveDeals?: boolean;
}

export interface AssignContactOwnerResult {
  contactId: number;
  fromUserId: number | null;
  toUserId: number | null;
  changed: boolean;
}

/**
 * Change le propriétaire d'UN prospect dans la transaction fournie.
 *
 * `SELECT … FOR UPDATE` sérialise deux affectations concurrentes du même
 * prospect : la seconde lit le propriétaire réellement écrit par la première
 * et journalise un mouvement juste (A→B puis B→C, jamais A→C sur une lecture
 * périmée).
 *
 * Une affectation idempotente (même propriétaire) n'écrit ni historique ni
 * deal : rejouer une requête admin ne doit pas polluer l'audit.
 */
export async function assignContactOwner(
  database: OwnershipDatabase,
  input: AssignContactOwnerInput,
): Promise<AssignContactOwnerResult | null> {
  if (!Number.isInteger(input.contactId) || input.contactId <= 0) {
    throw new Error('assignContactOwner : contactId invalide');
  }
  if (input.toUserId !== null && (!Number.isInteger(input.toUserId) || input.toUserId <= 0)) {
    throw new Error('assignContactOwner : toUserId invalide');
  }

  // Verrou d'agrégat AVANT le verrou de ligne. `assignContactOwner` est appelé
  // par le claim (qui tient déjà 42, réentrant), la réaffectation et les
  // affectations en masse : dans TOUS les cas l'ordre 42 -> ligne de contact
  // est le même, donc une mise à jour de contact ne peut plus tenir la ligne
  // pendant qu'un claim attend le même prospect.
  await acquireContactAggregateLocksInTx(database, input.contactId);

  const [current] = await database
    .select({ id: contacts.id, assignedTo: contacts.assignedTo })
    .from(contacts)
    .where(eq(contacts.id, input.contactId))
    .for('update');

  // Prospect supprimé entre-temps : l'appelant décide quoi faire (404/ignore).
  if (!current) return null;

  const fromUserId = current.assignedTo ?? null;
  if (fromUserId === input.toUserId) {
    return { contactId: input.contactId, fromUserId, toUserId: input.toUserId, changed: false };
  }

  await database
    .update(contacts)
    .set({ assignedTo: input.toUserId, updatedAt: new Date() })
    .where(eq(contacts.id, input.contactId));

  await recordContactAssignments(
    database,
    [
      {
        contactId: input.contactId,
        fromUserId,
        toUserId: input.toUserId,
        reason: input.reason,
      },
    ],
    input.assignedBy,
  );

  if (input.moveDeals !== false) {
    await moveDealsToContactOwner(database, [input.contactId], input.toUserId);
  }

  return { contactId: input.contactId, fromUserId, toUserId: input.toUserId, changed: true };
}

/**
 * Aligne les réservations de file d'un lot de prospects sur leur propriétaire.
 *
 * Périmètre volontairement étroit :
 *   • `status = 'pending'`      — une fiche déjà claimée est un travail en
 *                                 cours, pas une intention de distribution ;
 *   • aucun claim actif          — même raison, avec la ceinture de l'index
 *                                 unique partiel `queue_claims_one_active` ;
 *   • toutes campagnes confondues, y compris fermées : une réservation
 *     orpheline sur une campagne fermée ne doit pas survivre à une
 *     réaffectation.
 *
 * `ownerId = NULL` libère ces réservations : le prospect retourne à la file
 * partagée et redevient réclamable par les agents éligibles. Une réservation
 * appartenant à un AUTRE agent est donc annulée par l'affectation, ce qui est
 * exactement le sens d'une réassignation explicite.
 */
export async function syncQueueReservationsForContacts(
  database: OwnershipDatabase,
  contactIds: number[],
  ownerId: number | null,
): Promise<number> {
  const ids = [...new Set(contactIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return 0;

  // Le sync touche `queue_items` APRÈS que l'appelant a éventuellement
  // verrouillé les contacts. Reprendre 42 ici (trié, réentrant) garantit que
  // même un appelant qui aurait oublié le verrou ne peut pas créer le cycle
  // « contact puis item » / « item puis contact » avec un claim.
  await acquireContactAggregateLocksInTx(database, ids);

  const updated = await database
    .update(queueItems)
    .set({ assignedTo: ownerId, updatedAt: new Date() })
    .where(
      and(
        inArray(queueItems.contactId, ids),
        eq(queueItems.status, 'pending'),
        sql`NOT EXISTS (
          SELECT 1
            FROM queue_claims qc
           WHERE qc.queue_item_id = ${queueItems.id}
             AND qc.released_at IS NULL
        )`,
        sql`${queueItems.assignedTo} IS DISTINCT FROM ${ownerId}`,
      ),
    )
    .returning({ id: queueItems.id });

  return updated.length;
}

export interface ReserveQueueItemInput {
  itemId: number;
  contactId: number;
  userId: number;
  /** Admin à l'origine de la distribution (traçabilité). */
  assignedBy: number | null;
  reason: AssignmentReason;
  /**
   * `true` : ne distribuer que si le prospect est encore libre.
   *
   * La distribution sélectionne des contacts `assigned_to IS NULL`, mais une
   * affectation en masse peut gagner la course avant la transaction. Dans ce
   * cas la réservation d'item est ANNULÉE (pas seulement l'ownership), pour ne
   * jamais laisser un item réservé à B sur un contact appartenant à A.
   */
  requireUnassigned?: boolean;
}

/**
 * Distribution d'un item de campagne : réserve l'item ET pose l'ownership du
 * contact dans la même transaction.
 *
 * L'item n'est réservé que s'il est ENCORE libre : entre la sélection et la
 * transaction, un autre admin a pu l'attribuer. Dans ce cas on ne touche pas au
 * contact — une distribution ne doit jamais voler une réservation existante.
 *
 * L'ordre compte : l'item est verrouillé/écrit d'abord, puis le contact. Si le
 * contact n'existe plus (cascade), l'item aurait déjà été supprimé par la FK —
 * `assignContactOwner` renvoie alors `null` sans laisser de réservation
 * fantôme côté contact.
 */
export async function reserveQueueItemForAgent(
  database: OwnershipDatabase,
  input: ReserveQueueItemInput,
): Promise<AssignContactOwnerResult | null> {
  // Verrou d'agrégat AVANT l'UPDATE d'item. L'appelant (distribution) le
  // prend déjà pour tout le lot ; ce second appel est réentrant et protège
  // tout futur appelant isolé.
  await acquireContactAggregateLocksInTx(database, input.contactId);

  const reserved = await database
    .update(queueItems)
    .set({ assignedTo: input.userId, updatedAt: new Date() })
    .where(
      and(
        eq(queueItems.id, input.itemId),
        eq(queueItems.status, 'pending'),
        isNull(queueItems.assignedTo),
      ),
    )
    .returning({ id: queueItems.id });

  if (reserved.length === 0) return null;

  if (input.requireUnassigned) {
    const [current] = await database
      .select({ assignedTo: contacts.assignedTo })
      .from(contacts)
      .where(eq(contacts.id, input.contactId))
      .for('update');
    if (!current || current.assignedTo !== null) {
      // Le prospect a été affecté entre la sélection et la transaction :
      // on rend l'item à la file au lieu de créer une réservation fantôme.
      await database
        .update(queueItems)
        .set({ assignedTo: null, updatedAt: new Date() })
        .where(eq(queueItems.id, input.itemId));
      return null;
    }
  }

  return assignContactOwner(database, {
    contactId: input.contactId,
    toUserId: input.userId,
    assignedBy: input.assignedBy,
    reason: input.reason,
  });
}
