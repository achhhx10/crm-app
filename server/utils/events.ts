import { EventEmitter } from 'node:events';
import { db } from '../db/index.js';
import { activityEvents, contacts, notifications, users } from '../db/schema.js';
import { eq, inArray } from 'drizzle-orm';
import type { AuthRequest } from '../middleware/auth.js';

/**
 * Socle événementiel (cahier des charges §7).
 *
 * - `emitEvent` est appelé par toutes les écritures métier : il écrit UNE ligne
 *   dans activity_events (source de vérité), puis diffuse en mémoire.
 * - Principe 3 : le temps réel ne doit jamais bloquer une écriture métier.
 *   Toute la chaîne est encapsulée : un échec d'insertion ou de diffusion ne
 *   fait échouer ni le PUT contact ni le POST appel.
 * - Multi-instance (P6) : la couche diffusion est l'unique point à remplacer
 *   (interface `Bus` — ici un EventEmitter proxy mono-instance).
 */

export type EventKind =
  | 'contact.created'
  | 'contact.updated'
  | 'contact.assigned'
  | 'contact.stage_changed'
  | 'contact.blocked'
  | 'call.logged'
  | 'deal.created'
  | 'deal.updated'
  | 'deal.signed'
  | 'referral.created'
  | 'import.completed'
  | 'request.opened'
  | 'request.answered'
  | 'brief.published'
  | 'alert.triggered'
  | 'presence.changed'
  | 'meeting.scheduled'
  | 'meeting.update'
  | 'meeting.updated'
  | 'note.added'
  | 'target.set';

export interface ActivityEvent {
  id: number;
  kind: EventKind;
  actorUserId: number | null;
  actorRole: string | null;
  actorName: string | null;
  contactId: number | null;
  dealId: number | null;
  summary: string;
  payload: Record<string, unknown>;
  /**
   * null = événement public (visible de tous les reps) ;
   * liste = seuls ces utilisateurs (et les admins) le voient.
   * tableau vide = réservé aux admins (aucun rep concerné).
   */
  visibleUserIds: number[] | null;
  createdAt: string;
}

const bus = new EventEmitter();
bus.setMaxListeners(64);

/** Abonne un consommateur (la route SSE) ; retourne la fonction de désabonnement. */
export function onActivityEvent(listener: (e: ActivityEvent) => void): () => void {
  bus.on('activity', listener);
  return () => {
    bus.off('activity', listener);
  };
}

/** Un rep voit ses actions et celles portant sur SES prospects (ou prospects publics). */
export function visibleToUser(
  e: Pick<ActivityEvent, 'actorUserId' | 'visibleUserIds'>,
  userId: number,
): boolean {
  if (e.visibleUserIds === null) return true;
  return e.actorUserId === userId || e.visibleUserIds.includes(userId);
}

// Libellés FR pour les résumés (miroirs de src/lib/utils.ts, côté serveur).
export const STAGE_LABELS: Record<string, string> = {
  identifie: 'Identifié',
  contacte: 'Contacté',
  interesse: 'Intéressé',
  rdv_programme: 'RDV programmé',
  proposition_envoyee: 'Proposition envoyée',
  signe: 'Signé',
  perdu: 'Perdu',
};

export const CALL_RESULT_LABELS: Record<string, string> = {
  pas_decroche: 'Pas décroché',
  messagerie: 'Messagerie',
  pas_interesse: 'Pas intéressé',
  interesse: 'Intéressé',
  rdv_obtenu: 'RDV obtenu',
};

const stageLabel = (s: string | null | undefined) => STAGE_LABELS[String(s ?? '')] ?? String(s ?? '—');

// Cache des noms d'utilisateurs (les renames sont rares ; une requête par
// nouvel acteur, plus jamais ensuite au sein du processus).
const nameCache = new Map<number, string | null>();
async function resolveName(userId: number | null): Promise<string | null> {
  if (!userId) return null;
  if (nameCache.has(userId)) return nameCache.get(userId) ?? null;
  const row = (await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId)))[0] as { name: string | null } | undefined;
  const name = row?.name ?? null;
  nameCache.set(userId, name);
  return name;
}

export interface EmitEventOptions {
  req?: AuthRequest;
  kind: EventKind;
  summary: string;
  /** Tous les prospects concernés (le premier alimente la colonne contact_id). */
  contactIds?: (number | null | undefined)[];
  dealId?: number | null;
  payload?: Record<string, unknown>;
  /** Idempotence des jobs re-joués : même clé ⇒ aucune seconde ligne. */
  dedupeKey?: string;
}

export async function emitEvent(opts: EmitEventOptions): Promise<void> {
  try {
    const actor = opts.req?.user ?? null;
    const contactIds = (opts.contactIds ?? []).filter(
      (c): c is number => typeof c === 'number' && Number.isInteger(c) && c > 0,
    );

    // Visibilité destinataires = acteur ∪ commerciaux assignés aux prospects.
    let visibleUserIds: number[] | null = null; // public par défaut
    if (contactIds.length > 0) {
      const rows = await db
        .select({ assignedTo: contacts.assignedTo })
        .from(contacts)
        .where(inArray(contacts.id, contactIds));
      const owners = new Set<number>();
      for (const r of rows) if (r.assignedTo) owners.add(r.assignedTo);
      if (actor) owners.add(actor.userId);
      if (owners.size === 0) {
        // Aucun prospect implicite ? (possible si id inconnu) → fallback acteur
        visibleUserIds = actor ? [actor.userId] : [];
      } else {
        visibleUserIds = [...owners];
      }
    } else {
      // Sans prospect concerné : l'acteur seul (imports, briefs… → admins).
      visibleUserIds = actor ? [actor.userId] : [];
    }

    const [row] = await db
      .insert(activityEvents)
      .values({
        kind: opts.kind,
        actorUserId: actor?.userId ?? null,
        actorRole: actor?.role ?? null,
        contactId: contactIds[0] ?? null,
        dealId: opts.dealId ?? null,
        summary: opts.summary,
        payload: opts.payload ?? {},
        visibleUserIds,
        dedupeKey: opts.dedupeKey ?? null,
      })
      // Jobs re-joués : la clé unique absorbe le doublon, on ne diffuse pas deux fois.
      .onConflictDoNothing({ target: activityEvents.dedupeKey })
      .returning();

    if (!row) return; // doublon absorbé

    const event: ActivityEvent = {
      id: row.id,
      kind: row.kind as EventKind,
      actorUserId: row.actorUserId,
      actorRole: row.actorRole,
      actorName: await resolveName(row.actorUserId),
      contactId: row.contactId,
      dealId: row.dealId,
      summary: row.summary,
      payload: (row.payload ?? {}) as Record<string, unknown>,
      visibleUserIds: row.visibleUserIds ?? null,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    };
    bus.emit('activity', event);
  } catch (err: any) {
    console.error('emitEvent échec (non bloquant):', err?.message ?? err);
  }
}

/**
 * Notification in-app (cahier des charges §5, P3).
 * - `dedupeKey` : aucun doublon si le job rejoue (ex. deux evaluates).
 * - l'év.created est nul (pas d'auteur : l'expéditeur est le titre) ;
 * - le payload porte `targetUserId` : la route SSE le route vers le SEUL
 *   destinataire, les autres clients ne le voient jamais.
 * Idem que emitEvent : un échec ici ne doit jamais faire échouer l'appelant.
 */
export async function notify(opts: {
  userId: number;
  kind: string;
  title: string;
  body?: string | null;
  link?: string | null;
  severity?: 'info' | 'warn' | 'critical';
  dedupeKey?: string;
}): Promise<void> {
  try {
    const [row] = await db
      .insert(notifications)
      .values({
        userId: opts.userId,
        kind: opts.kind,
        severity: opts.severity || 'info',
        title: opts.title,
        body: opts.body ?? null,
        link: opts.link ?? null,
        dedupeKey: opts.dedupeKey ?? null,
      })
      .onConflictDoNothing({ target: notifications.dedupeKey })
      .returning({ id: notifications.id });
    if (!row) return; // déjà notifié

    bus.emit('notification', {
      id: row.id,
      userId: opts.userId,
      kind: opts.kind,
      severity: opts.severity || 'info',
      title: opts.title,
      body: opts.body ?? null,
      link: opts.link ?? null,
      createdAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('notify échec (non bloquant):', err?.message ?? err);
  }
}

/** Abonnement au flux « notification » (utilisé par la route SSE). */
export function onNotification(listener: (n: { id: number; userId: number; kind: string; severity: string; title: string; body: string | null; link: string | null; createdAt: string }) => void): () => void {
  bus.on('notification', listener);
  return () => {
    bus.off('notification', listener);
  };
}

export { stageLabel };
