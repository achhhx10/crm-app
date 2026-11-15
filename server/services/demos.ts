import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index.js';
import {
  auditLog,
  contacts,
  demoRequests,
  users,
} from '../db/schema.js';
import { emitEvent, notify } from '../utils/events.js';
import {
  DEMO_ACTIVE_STATES,
  DEMO_STATE_LABELS,
  allowedDemoEvents,
  findDemoTransition,
  normalizeDemoState,
  type DemoEvent,
  type DemoState,
} from '../domain/demo.machine.js';

/**
 * DEMANDES DE DÉMONSTRATION — SERVICE UNIQUE
 *
 * Le seul code autorisé à écrire `demo_requests.status`. Les routes se
 * contentent de vérifier l'accès au prospect puis délèguent ici ; toute
 * transition passe par la table pure `server/domain/demo.machine.ts`.
 *
 * INVARIANTS
 *   1. `SELECT … FOR UPDATE` sur le prospect à la création : deux demandes
 *      simultanées pour la même fiche sont sérialisées. La seconde relit la
 *      demande active et la renvoie (`replayed: true`).
 *   2. L'index unique partiel 0058 `demo_requests_active_contact_uq` est la
 *      garantie de dernier recours : si le verrou était contourné, la base
 *      refuserait le doublon. Le service rattrape 23505 et rejoue la lecture.
 *   3. `SELECT … FOR UPDATE` sur la demande à chaque transition : deux admins
 *      qui cliquent en même temps produisent UNE transition, le second reçoit
 *      un refus exploitable (`demo_invalid_transition`) au lieu d'écraser.
 *   4. Les notifications et événements SSE sont émis APRÈS le COMMIT : le
 *      temps réel ne doit jamais annoncer une écriture annulée.
 *
 * ERREURS STABLES (mappées en HTTP par `server/routes/demos.ts`)
 *   demo_not_found         404
 *   contact_not_found      404
 *   demo_already_active    409
 *   contact_archived       409
 *   demo_invalid_transition 409
 *   demo_forbidden         403
 */

export type DemoErrorCode =
  | 'demo_not_found'
  | 'demo_already_active'
  | 'demo_invalid_transition'
  | 'demo_forbidden'
  | 'contact_not_found'
  | 'contact_archived';

export class DemoError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: DemoErrorCode,
    message: string,
    public readonly current: DemoState | null = null,
    public readonly allowedEvents: DemoEvent[] = [],
  ) {
    super(message);
    this.name = 'DemoError';
  }

  toJSON(): {
    code: DemoErrorCode;
    current: DemoState | null;
    allowedEvents: DemoEvent[];
  } {
    return { code: this.code, current: this.current, allowedEvents: this.allowedEvents };
  }
}

type DemoRow = typeof demoRequests.$inferSelect;

export interface DemoRequestView {
  id: number;
  contactId: number;
  contactName: string | null;
  requestedBy: number | null;
  requestedByName: string | null;
  callSessionId: number | null;
  note: string | null;
  status: string;
  createdAt: Date | null;
  updatedAt: Date | null;
  startedAt: Date | null;
  readyAt: Date | null;
  doneAt: Date | null;
  cancelledAt: Date | null;
  handledBy: number | null;
  handledByName: string | null;
}

const requestedUser = alias(users, 'demo_requested_user');
const handledUser = alias(users, 'demo_handled_user');

function mapView(row: DemoRow, names: {
  contactName?: string | null;
  requestedByName?: string | null;
  handledByName?: string | null;
}): DemoRequestView {
  return {
    id: row.id,
    contactId: row.contactId,
    contactName: names.contactName ?? null,
    requestedBy: row.requestedBy,
    requestedByName: names.requestedByName ?? null,
    callSessionId: row.callSessionId,
    note: row.note,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    readyAt: row.readyAt,
    doneAt: row.doneAt,
    cancelledAt: row.cancelledAt,
    handledBy: row.handledBy,
    handledByName: names.handledByName ?? null,
  };
}

function isUniqueViolation(error: unknown): boolean {
  const candidate = error as { code?: string; cause?: { code?: string } };
  return candidate?.code === '23505' || candidate?.cause?.code === '23505';
}

/** Une ligne + les noms affichables (une requête, pas de N+1). */
async function loadView(id: number): Promise<DemoRequestView> {
  const [row] = await db
    .select({
      demo: demoRequests,
      contactName: contacts.businessName,
      requestedByName: requestedUser.name,
      handledByName: handledUser.name,
    })
    .from(demoRequests)
    .leftJoin(contacts, eq(demoRequests.contactId, contacts.id))
    .leftJoin(requestedUser, eq(demoRequests.requestedBy, requestedUser.id))
    .leftJoin(handledUser, eq(demoRequests.handledBy, handledUser.id))
    .where(eq(demoRequests.id, id))
    .limit(1);
  if (!row) {
    throw new DemoError(404, 'demo_not_found', 'Demande de démo introuvable');
  }
  return mapView(row.demo, row);
}

/**
 * Crée une demande de démonstration — ou renvoie la demande ACTIVE existante.
 *
 * Le verrou sur le prospect couvre le contrôle ET l'insertion : la demande
 * active ne peut pas apparaître entre les deux. Si le prospect est archivé,
 * fusionné ou anonymisé, aucune démo n'est créée (`contact_archived`) : on ne
 * relance pas un cycle commercial sur une fiche hors jeu.
 */
export async function createDemoRequest(input: {
  contactId: number;
  requestedBy: number;
  note?: string | null;
  callSessionId?: number | null;
}): Promise<{ request: DemoRequestView; replayed: boolean }> {
  if (!Number.isInteger(input.contactId) || input.contactId <= 0) {
    throw new DemoError(404, 'contact_not_found', 'Prospect introuvable');
  }
  if (!Number.isInteger(input.requestedBy) || input.requestedBy <= 0) {
    throw new DemoError(403, 'demo_forbidden', 'Demandeur invalide');
  }

  let outcome: { id: number; replayed: boolean };
  try {
    outcome = await db.transaction(async (tx) => {
      const [contact] = await tx
        .select({
          id: contacts.id,
          businessName: contacts.businessName,
          archivedAt: contacts.archivedAt,
          mergedInto: contacts.mergedInto,
          anonymizedAt: contacts.anonymizedAt,
        })
        .from(contacts)
        .where(eq(contacts.id, input.contactId))
        .for('update');

      if (!contact) {
        throw new DemoError(404, 'contact_not_found', 'Prospect introuvable');
      }
      if (contact.archivedAt || contact.mergedInto !== null || contact.anonymizedAt) {
        throw new DemoError(
          409,
          'contact_archived',
          'Prospect archivé, fusionné ou anonymisé : démo impossible',
        );
      }

      const [active] = await tx
        .select()
        .from(demoRequests)
        .where(
          and(
            eq(demoRequests.contactId, input.contactId),
            inArray(demoRequests.status, [...DEMO_ACTIVE_STATES]),
          ),
        )
        .orderBy(desc(demoRequests.createdAt), desc(demoRequests.id))
        .limit(1);

      // Rejeu fonctionnel : une seule demande active par prospect. On ne la
      // duplique ni ne la réinitialise — le demandeur voit l'état réel.
      if (active) {
        return { id: active.id, replayed: true };
      }

      const note = typeof input.note === 'string' ? input.note.trim() : '';
      const [created] = await tx
        .insert(demoRequests)
        .values({
          contactId: input.contactId,
          requestedBy: input.requestedBy,
          callSessionId: input.callSessionId ?? null,
          note: note || null,
          status: 'requested',
        })
        .returning();

      await tx.insert(auditLog).values({
        entity: 'demo_request',
        entityId: created.id,
        action: 'request',
        actorUserId: input.requestedBy,
        after: {
          contactId: input.contactId,
          status: 'requested',
          callSessionId: input.callSessionId ?? null,
          note: created.note,
        },
      });

      return { id: created.id, replayed: false };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Course perdue contre l'index partiel : une demande active existe déjà.
      const existing = await getActiveDemoForContact(input.contactId);
      if (existing) return { request: existing, replayed: true };
      throw new DemoError(409, 'demo_already_active', 'Une demande active existe déjà');
    }
    throw error;
  }

  const request = await loadView(outcome.id);

  if (!outcome.replayed) {
    // Notification des admins ACTIFS : un compte désactivé ne doit pas
    // recevoir de travail. `dedupeKey` rend le rejeu d'une insertion idempotent.
    const admins = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), isNull(users.disabledAt)));
    for (const admin of admins) {
      await notify({
        userId: admin.id,
        kind: 'demo.requested',
        severity: 'warn',
        title: `Démo à préparer — ${request.contactName ?? 'prospect sans nom'}`,
        body: request.note,
        link: `/admin/live?demo=${request.id}`,
        dedupeKey: `demo.requested:${request.id}:${admin.id}`,
      });
    }
    await emitEvent({
      kind: 'demo.requested',
      actor: { userId: input.requestedBy },
      contactIds: [request.contactId],
      // Tous les admins actifs (pas seulement l'acteur) doivent voir l'événement
      // dans le fil de supervision ; le demandeur garde la trace de sa demande.
      visibleUserIds: [...new Set([input.requestedBy, ...admins.map((admin) => admin.id)])],
      summary: `Démo demandée — ${request.contactName ?? 'prospect sans nom'}`,
      payload: {
        demoId: request.id,
        contactId: request.contactId,
        status: request.status,
      },
      dedupeKey: `demo.requested:${request.id}`,
    });
  }

  return { request, replayed: outcome.replayed };
}

/**
 * Applique UNE transition déclarée par la machine.
 *
 * Permissions : un admin peut tout ; un agent ne peut QUE `cancel` depuis
 * `requested`, et seulement s'il est l'auteur de la demande. Toute autre
 * combinaison est un `demo_forbidden` (403), pas un 409 : le droit manque,
 * l'état n'est pas en cause.
 */
export async function transitionDemoRequest(input: {
  demoId: number;
  event: DemoEvent;
  actorId: number;
  actorRole: string | null;
  expectedFrom?: DemoState | null;
}): Promise<{ request: DemoRequestView }> {
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(demoRequests)
      .where(eq(demoRequests.id, input.demoId))
      .for('update');

    if (!row) {
      throw new DemoError(404, 'demo_not_found', 'Demande de démo introuvable');
    }

    const current = normalizeDemoState(row.status);
    if (!current) {
      throw new DemoError(
        409,
        'demo_invalid_transition',
        `Statut de démo inconnu : ${row.status}`,
        null,
        [],
      );
    }

    if (input.expectedFrom && input.expectedFrom !== current) {
      throw new DemoError(
        409,
        'demo_invalid_transition',
        `La demande a changé d’état (attendu : ${input.expectedFrom}, actuel : ${current}).`,
        current,
        allowedDemoEvents(current),
      );
    }

    const transition = findDemoTransition(current, input.event);
    if (!transition) {
      throw new DemoError(
        409,
        'demo_invalid_transition',
        `Transition « ${input.event} » impossible depuis « ${current} ».`,
        current,
        allowedDemoEvents(current),
      );
    }

    const isAdmin = input.actorRole === 'admin';
    const requesterCancel =
      input.event === 'cancel'
      && current === 'requested'
      && row.requestedBy !== null
      && row.requestedBy === input.actorId;

    if (!isAdmin && !requesterCancel) {
      throw new DemoError(
        403,
        'demo_forbidden',
        isAdmin
          ? 'Transition non autorisée'
          : 'Seul l’admin peut cette transition ; le demandeur ne peut qu’annuler une demande encore non commencée.',
        current,
        allowedDemoEvents(current),
      );
    }

    const now = new Date();
    const patch: Partial<typeof demoRequests.$inferInsert> = {
      status: transition.to,
      updatedAt: now,
      handledBy: input.actorId,
    };
    if (input.event === 'start') patch.startedAt = now;
    if (input.event === 'ready') patch.readyAt = now;
    if (input.event === 'done') patch.doneAt = now;
    if (input.event === 'cancel') patch.cancelledAt = now;

    const [updated] = await tx
      .update(demoRequests)
      .set(patch)
      .where(and(eq(demoRequests.id, input.demoId), eq(demoRequests.status, current)))
      .returning();

    if (!updated) {
      throw new DemoError(
        409,
        'demo_invalid_transition',
        'Demande modifiée entre-temps',
        current,
        allowedDemoEvents(current),
      );
    }

    await tx.insert(auditLog).values({
      entity: 'demo_request',
      entityId: input.demoId,
      action: 'transition',
      actorUserId: input.actorId,
      before: { status: current },
      after: { status: transition.to, event: input.event },
    });

    return { previous: current, updated };
  });

  const request = await loadView(outcome.updated.id);
  const to = outcome.updated.status;
  const businessName = request.contactName ?? 'prospect sans nom';

  // Le demandeur suit sa démo : prête, terminée ou annulée. On n'auto-notifie
  // pas un acteur de sa propre action (annulation par le demandeur).
  const notifyStates: readonly string[] = ['ready', 'done', 'cancelled'];
  if (
    request.requestedBy
    && request.requestedBy !== input.actorId
    && notifyStates.includes(to)
  ) {
    const titles: Record<string, string> = {
      ready: 'Ta démo est prête',
      done: 'Démo terminée',
      cancelled: 'Démo annulée',
    };
    await notify({
      userId: request.requestedBy,
      kind: `demo.${to}`,
      severity: 'info',
      title: titles[to] ?? 'Démo mise à jour',
      body: businessName,
      link: `/contacts/${request.contactId}`,
      dedupeKey: `demo.${to}:${request.id}:${request.requestedBy}`,
    });
  }

  const admins = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.disabledAt)));
  const visibleUserIds = [...new Set([
    ...(request.requestedBy ? [request.requestedBy] : []),
    ...admins.map((admin) => admin.id),
  ])];

  await emitEvent({
    kind: 'demo.updated',
    actor: { userId: input.actorId, role: input.actorRole },
    contactIds: [request.contactId],
    visibleUserIds,
    summary: `Démo ${DEMO_STATE_LABELS[outcome.updated.status as DemoState]} — ${businessName}`,
    payload: {
      demoId: request.id,
      contactId: request.contactId,
      status: request.status,
      event: input.event,
      previousStatus: outcome.previous,
    },
    dedupeKey: `demo.${input.event}:${request.id}`,
  });

  return { request };
}

/** Demande ACTIVE d'un prospect (requested/preparing/ready), ou null. */
export async function getActiveDemoForContact(
  contactId: number,
): Promise<DemoRequestView | null> {
  const [row] = await db
    .select({
      demo: demoRequests,
      contactName: contacts.businessName,
      requestedByName: requestedUser.name,
      handledByName: handledUser.name,
    })
    .from(demoRequests)
    .leftJoin(contacts, eq(demoRequests.contactId, contacts.id))
    .leftJoin(requestedUser, eq(demoRequests.requestedBy, requestedUser.id))
    .leftJoin(handledUser, eq(demoRequests.handledBy, handledUser.id))
    .where(
      and(
        eq(demoRequests.contactId, contactId),
        inArray(demoRequests.status, [...DEMO_ACTIVE_STATES]),
      ),
    )
    .orderBy(desc(demoRequests.createdAt), desc(demoRequests.id))
    .limit(1);
  return row ? mapView(row.demo, row) : null;
}

/**
 * Dernière demande NON annulée d'un prospect (pour la fiche) : une démo prête
 * ou terminée reste pertinente à afficher ; une annulation n'a pas d'intérêt.
 */
export async function getLatestDemoForContact(
  contactId: number,
): Promise<DemoRequestView | null> {
  const [row] = await db
    .select({
      demo: demoRequests,
      contactName: contacts.businessName,
      requestedByName: requestedUser.name,
      handledByName: handledUser.name,
    })
    .from(demoRequests)
    .leftJoin(contacts, eq(demoRequests.contactId, contacts.id))
    .leftJoin(requestedUser, eq(demoRequests.requestedBy, requestedUser.id))
    .leftJoin(handledUser, eq(demoRequests.handledBy, handledUser.id))
    .where(and(eq(demoRequests.contactId, contactId), ne(demoRequests.status, 'cancelled')))
    .orderBy(desc(demoRequests.createdAt), desc(demoRequests.id))
    .limit(1);
  return row ? mapView(row.demo, row) : null;
}

/** File admin : demandes actives (défaut) ou historique complet. */
export async function listDemoRequests(input: {
  status?: 'active' | 'all';
  limit?: number;
}): Promise<DemoRequestView[]> {
  const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 200);
  const where = input.status === 'all'
    ? undefined
    : inArray(demoRequests.status, [...DEMO_ACTIVE_STATES]);

  const rows = await db
    .select({
      demo: demoRequests,
      contactName: contacts.businessName,
      requestedByName: requestedUser.name,
      handledByName: handledUser.name,
    })
    .from(demoRequests)
    .leftJoin(contacts, eq(demoRequests.contactId, contacts.id))
    .leftJoin(requestedUser, eq(demoRequests.requestedBy, requestedUser.id))
    .leftJoin(handledUser, eq(demoRequests.handledBy, handledUser.id))
    .where(where)
    .orderBy(desc(demoRequests.createdAt), desc(demoRequests.id))
    .limit(limit);

  return rows.map((row) => mapView(row.demo, row));
}

/** Une demande par identifiant (404 stable si absente). */
export async function getDemoRequest(id: number): Promise<DemoRequestView> {
  return loadView(id);
}
