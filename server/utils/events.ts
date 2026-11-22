import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Client, type Notification as PgNotification } from 'pg';
import { db } from '../db/index.js';
import { activityEvents, contacts, notifications, users } from '../db/schema.js';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AuthRequest } from '../middleware/auth.js';
import { SSE_BUS_MAX_LISTENERS } from '../config/capacity.js';
import { CONTACT_STAGE_LABELS } from '../domain/contact.machine.js';

/**
 * Socle événementiel (cahier des charges §7).
 *
 * - `emitEvent` est appelé par toutes les écritures métier : il écrit UNE ligne
 *   dans activity_events (source de vérité), puis diffuse en mémoire.
 * - Principe 3 : le temps réel ne doit jamais bloquer une écriture métier.
 *   Toute la chaîne est encapsulée : un échec d'insertion ou de diffusion ne
 *   fait échouer ni le PUT contact ni le POST appel.
 * - Multi-instance (P6) : la diffusion en mémoire reste le cas par défaut. Une
 *   réplique supplémentaire s'active UNIQUEMENT si `EVENT_BUS=pg` est défini et
 *   que `initEventBus()` a été câblé : le bus devient alors inter-instance via
 *   PostgreSQL LISTEN/NOTIFY, sans jamais changer le code appelant. Voir la
 *   section « Bus multi-instance » en bas de fichier.
 */

export type EventKind =
  | 'contact.created'
  | 'contact.updated'
  | 'contact.assigned'
  | 'contact.stage_changed'
  | 'contact.blocked'
  | 'call.logged'
  | 'call.started'
  | 'call.completed'
  | 'call.retry_scheduled'
  | 'call.sla_breached'
  | 'deal.created'
  | 'deal.updated'
  | 'deal.signed'
  | 'referral.created'
  | 'import.completed'
  | 'import.failed'
  | 'request.opened'
  | 'request.answered'
  // Démonstrations produit (0058) : demande créée puis transitions d'état.
  // La charge utile ne porte que des identifiants et le statut ; l'UI recharge
  // la demande autorisée depuis /api/demos.
  | 'demo.requested'
  | 'demo.updated'
  | 'brief.published'
  | 'alert.triggered'
  | 'presence.changed'
  | 'meeting.scheduled'
  | 'meeting.update'
  | 'meeting.updated'
  | 'note.added'
  | 'target.set'
  | 'queue.claimed'
  | 'queue.released'
  | 'queue.completed'
  // Chat interne (P2.1). Événement de rafraîchissement : les messages sont
  // relus depuis l'API, la charge utile ne sert qu'au routage et au badge.
  | 'chat.message'
  // V2.3 — cycle de vie : édition et tombstone. Même contrat de
  // rafraîchissement, la charge utile ne contient jamais le corps.
  | 'chat.message.updated'
  | 'chat.message.deleted'
  // V2 Lot 1 — préférences / retrait / masquage d'un canal. Diffusé aux SEULS
  // membres réellement autorisés (`visibleUserIds`), jamais aux admins qui ne
  // voient pas un message direct.
  | 'chat.channel.updated'
  // Lot 2 — réaction ajoutée ou retirée. Contrat minimal :
  // { channelId, messageId, userId, reaction, added }. Jamais le corps du
  // message, jamais les octets d'une pièce jointe : le client recharge l'état
  // autorisé depuis l'API.
  | 'chat.message.reaction'
  // Lot 4a — épingle de canal ajoutée ou retirée. Contrat minimal :
  // { channelId, messageId, pinned, byUserId }. Diffusé aux SEULS membres du
  // canal (deux participants pour un direct), jamais à un admin non membre.
  | 'chat.channel.pin';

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

/**
 * Forme d'une ligne `activity_events` telle que renvoyée par Drizzle, que ce
 * soit par `.returning()` (écriture locale) ou par le SELECT de rejeu
 * (relayage inter-instance). Le mapping vers `ActivityEvent` est_factorisé
 * pour que les deux chemins produisent STRICTEMENT le même objet : le filtrage
 * de visibilité des clients SSE ne peut pas dépendre du chemin d'arrivée.
 */
type ActivityEventRow = {
  id: number;
  kind: string;
  actorUserId: number | null;
  actorRole: string | null;
  contactId: number | null;
  dealId: number | null;
  summary: string;
  payload: unknown;
  visibleUserIds: number[] | null;
  createdAt: Date | null;
};

function toActivityEvent(row: ActivityEventRow, actorName: string | null): ActivityEvent {
  return {
    id: row.id,
    kind: row.kind as EventKind,
    actorUserId: row.actorUserId,
    actorRole: row.actorRole,
    actorName,
    contactId: row.contactId,
    dealId: row.dealId,
    summary: row.summary,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    visibleUserIds: row.visibleUserIds ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
  };
}

const bus = new EventEmitter();
/**
 * Le MÊME EventEmitter porte trois flux (`activity`, `notification`,
 * `ephemeral`) et chaque connexion SSE y abonne un listener par flux. À
 * 10 agents × 2 onglets × 2 EventSource (modèle historique) cela fait
 * 120 listeners : la limite précédente de 64 produisait un
 * MaxListenersExceededWarning dès ~21 connexions. 256 couvre ce pire cas avec
 * une marge ×2 (reconnexions qui se chevauchent, cockpit admin, tests) — voir
 * server/config/capacity.ts. La valeur n'est qu'un garde-fou de diagnostic,
 * jamais une limite fonctionnelle.
 */
bus.setMaxListeners(SSE_BUS_MAX_LISTENERS);

/** Abonne un consommateur (la route SSE) ; retourne la fonction de désabonnement. */
export function onActivityEvent(listener: (e: ActivityEvent) => void): () => void {
  bus.on('activity', listener);
  return () => {
    bus.off('activity', listener);
  };
}

/**
 * Événements ÉPHÉMÈRES (Lot 3) : frappe et accusés de lecture du chat.
 *
 * Contrat volontairement différent des événements persistés :
 *   - AUCUNE écriture dans `activity_events` (pas d'historique, pas d'audit) ;
 *   - AUCUN `id` : ils ne peuvent donc pas être rejoués via Last-Event-ID ni
 *     `?cursor=` ;
 *   - diffusion en mémoire uniquement ; le bus PG (`EVENT_BUS=pg`) ne relaie
 *     que les lignes persistées, donc ces événements restent mono-instance.
 *
 * `visibleUserIds` est OBLIGATOIRE : le domaine appelant calcule exactement
 * les participants autorisés. La route SSE l'applique strictement, admins
 * compris — un admin hors du fil ne doit jamais recevoir le nom de l'acteur
 * ni l'état de frappe d'une conversation privée.
 */
export type EphemeralEventKind = 'chat.typing' | 'chat.read';

export interface EphemeralEvent {
  kind: EphemeralEventKind;
  actorUserId: number;
  payload: Record<string, unknown>;
  visibleUserIds: number[];
  createdAt: string;
}

export interface EmitEphemeralOptions {
  kind: EphemeralEventKind;
  actorUserId: number;
  payload?: Record<string, unknown>;
  /** Destinataires exacts — jamais élargis par un bypass admin. */
  visibleUserIds: number[];
}

/**
 * Diffuse un événement éphémère. Synchrone et non bloquant : un listener qui
 * lève est isolé par l'EventEmitter, rien n'est écrit en base.
 */
export function emitEphemeral(opts: EmitEphemeralOptions): void {
  try {
    const event: EphemeralEvent = {
      kind: opts.kind,
      actorUserId: opts.actorUserId,
      payload: opts.payload ?? {},
      visibleUserIds: opts.visibleUserIds,
      createdAt: new Date().toISOString(),
    };
    bus.emit('ephemeral', event);
  } catch (err: any) {
    console.error('emitEphemeral échec (non bloquant):', err?.message ?? err);
  }
}

/** Abonnement au flux éphémère (la route SSE) ; retourne le désabonnement. */
export function onEphemeral(listener: (e: EphemeralEvent) => void): () => void {
  bus.on('ephemeral', listener);
  return () => {
    bus.off('ephemeral', listener);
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
// La source est le manifeste du domaine : impossible d'ajouter une étape au
// pipeline sans que le fil d'activité sache la nommer.
export const STAGE_LABELS: Record<string, string> = { ...CONTACT_STAGE_LABELS };

export const CALL_RESULT_LABELS: Record<string, string> = {
  pas_decroche: 'Pas décroché',
  messagerie: 'Messagerie',
  pas_interesse: 'Pas intéressé',
  interesse: 'Intéressé',
  rdv_obtenu: 'RDV obtenu',
  // P1.2 — taxonomie fermée : les trois valeurs mobiles manquaient au
  // dictionnaire serveur, si bien qu'un événement « refus » s'affichait « refus ».
  refus: 'Refus',
  a_rappeler: 'À rappeler',
  numero_invalide: 'Numéro invalide',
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
  /**
   * Acteur explicite. Les services (chat, file, appels) n'ont pas de `req`
   * Express ; sans ce champ leur événement aurait un auteur nul et perdrait
   * son nom dans le fil d'activité. `req` reste prioritaire pour compatibilité.
   */
  actor?: { userId: number; role?: string | null } | null;
  /**
   * Destinataires explicites — prioritaire sur le calcul par prospects.
   *
   * `undefined` = comportement historique (déduit des `contactIds`) ;
   * `null` = événement public ; `[]` = réservé aux admins. Le chat s'en sert
   * pour viser exactement les membres du canal (plus les admins), sans jamais
   * élargir la visibilité par un tableau vide accidentel.
   */
  visibleUserIds?: number[] | null;
}

export async function emitEvent(opts: EmitEventOptions): Promise<void> {
  try {
    const actor = opts.actor ?? opts.req?.user ?? null;
    const contactIds = (opts.contactIds ?? []).filter(
      (c): c is number => typeof c === 'number' && Number.isInteger(c) && c > 0,
    );

    // Visibilité destinataires = acteur ∪ commerciaux assignés aux prospects.
    let visibleUserIds: number[] | null = null; // public par défaut
    if (opts.visibleUserIds !== undefined) {
      // Liste fournie par le domaine appelant : on la respecte telle quelle
      // (y compris `[]`, qui réserve l'événement aux admins).
      visibleUserIds = opts.visibleUserIds;
    } else if (contactIds.length > 0) {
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

    const event = toActivityEvent(row, await resolveName(row.actorUserId));
    markLocal('a', event.id);
    bus.emit('activity', event);
    // Diffusion inter-instance (EVENT_BUS=pg). Volontairement NON attendue :
    // principe 3 — un NOTIFY ne doit jamais ralentir une écriture métier. Hors
    // bus PG, cette fonction est un no-op (voir plus bas).
    publishActivity(event);
  } catch (err: any) {
    console.error('emitEvent échec (non bloquant):', err?.message ?? err);
  }
}

/** Forme diffusée sur le canal « notification » de la route SSE. */
export interface NotificationEvent {
  id: number;
  userId: number;
  kind: string;
  severity: string;
  title: string;
  body: string | null;
  link: string | null;
  createdAt: string;
}

type NotificationRow = {
  id: number;
  userId: number;
  kind: string;
  severity: string | null;
  title: string;
  body: string | null;
  link: string | null;
  createdAt: Date | null;
};

function toNotificationEvent(row: NotificationRow): NotificationEvent {
  return {
    id: row.id,
    userId: row.userId,
    kind: row.kind,
    severity: row.severity || 'info',
    title: row.title,
    body: row.body ?? null,
    link: row.link ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
  };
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
    markLocal('n', row.id);
    publishNotification(row.id, opts.userId);
  } catch (err: any) {
    console.error('notify échec (non bloquant):', err?.message ?? err);
  }
}

/**
 * Notifie tous les admins actifs. Une clé de dédupe par admin : deux admins
 * reçoivent chacun la leur, et un rejeu ne duplique rien.
 */
export async function notifyAdmins(opts: {
  kind: string;
  title: string;
  body?: string | null;
  link?: string | null;
  severity?: 'info' | 'warn' | 'critical';
  dedupeKey: string;
}): Promise<void> {
  const admins = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.disabledAt)));
  for (const admin of admins) {
    await notify({
      userId: admin.id,
      kind: opts.kind,
      title: opts.title,
      body: opts.body ?? null,
      link: opts.link ?? null,
      severity: opts.severity,
      dedupeKey: `${opts.dedupeKey}:${admin.id}`,
    });
  }
}

/** Abonnement au flux « notification » (utilisé par la route SSE). */
export function onNotification(listener: (n: NotificationEvent) => void): () => void {
  bus.on('notification', listener);
  return () => {
    bus.off('notification', listener);
  };
}

export { stageLabel };

// ---------------------------------------------------------------------------
// Bus multi-instance (PostgreSQL LISTEN/NOTIFY)
// ---------------------------------------------------------------------------
//
// POURQUOI. `bus` ci-dessus est un EventEmitter : il n'existe que dans la
// mémoire du process. Tant que `railway.json` porte numReplicas: 1, c'est
// exact. Le jour où deux répliques tournent, un `PUT /contacts/:id` traité par
// la réplique A n'atteint jamais le fil SSE d'un utilisateur connecté à B : le
// temps réel ment silencieusement sur la moitié de l'équipe.
//
// COMMENT. On ne diffuse que l'IDENTIFIANT de l'événement (plus les champs de
// routage minimaux), l'événement distant est REQUÊTÉ depuis `activity_events`
// par cet identifiant puis réinjecté dans le bus local. Trois raisons :
//   1. PostgreSQL plafonne la charge utile d'un NOTIFY à ~8000 octets (erreur
//      22023 au-delà) alors qu'un payload d'événement est arbitrairement gros ;
//   2. la source de vérité reste la table — le NOTIFY n'est qu'un « il existe
//      un nouveau id » ;
//   3. surtout : la VRAIE visibilité est relue en base. Un événement qui n'est
//      pas en base n'est pas rejoué (log + compteur), ce qui est préférable à
//      une diffusion fantôme que l'on ne peut plus filtrer correctement.
//
// SÉCURITÉ (propriété n°1). Un événement reçu par LISTEN repasse par
// `bus.emit('activity', …)`, c'est-à-dire par EXACTEMENT le même chemin que
// l'écriture locale : c'est la route SSE (server/routes/stream.ts, callback de
// `onActivityEvent`) qui applique `visibleToUser(e, userId)` — ou le routage
// `n.userId === userId` pour les notifications. Le filtre n'est jamais court-
// circuité, et `visibleUserIds` n'est jamais lu dans la charge utile NOTIFY :
// un pair non fiable ne pourrait pas élargir la visibilité d'un événement.
//
// DÉFAUT. Rien n'est activé sans `EVENT_BUS=pg`. En mono-instance le fichier se
// comporte donc exactement comme avant : aucun client LISTEN, aucune requête
// supplémentaire, aucun NOTIFY — `markLocal`/`publishActivity` sont des no-op.
//
// REPLI. NOTIFY est transactionnel et volatile : un NOTIFY émis pendant que la
// réplique B est déconnectée est perdu, sans erreur. C'est assumé — le trou est
// déjà réparé par la reprise existante de /api/stream (Last-Event-ID / ?cursor=,
// routes/stream.ts:94-107), qui rejoue depuis la table. Aucune file, aucun
// risque de doublon ni de désaturation d'un NOTIFY fantôme.

/** Canal Postgres. Constante (= identifiant SQL, aucune concaténation possible). */
const BUS_CHANNEL = 'crm_activity';

/**
 * Plafond de sécurité de la charge utile NOTIFY. PostgreSQL rejette au-delà de
 * ~8000 octets ; on annonce 4000 pour laisser de la marge (encodage, versions
 * plus strictes) et, surtout, pour que la longueur du message ne puisse JAMAIS
 * être la seule cause d'un échec de diffusion.
 */
const NOTIFY_MAX_BYTES = 4000;

/** Backoff de reconnexion LISTEN : 500 ms → 1 s → … → 30 s (+ gigue anti-thundering herd). */
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 30_000;

/** Fenêtre anti-doublon en mémoire (ids déjà émis ou déjà rejoués par ce process). */
const DEDUPE_WINDOW = 2048;

/** Ping périodique : une connexion LISTEN inerte se fait élaguer par les proxys. */
const KEEPALIVE_MS = 30_000;

/** Ce que `initEventBus` accepte comme source de connexion (le `pool` du repo). */
export interface EventBusDbClient {
  /** `Pool` de server/db/index.ts expose sa configuration ici. */
  options?: { connectionString?: string | undefined };
  /** Un `Client`/`ClientConnectionParameters` expose les siens. */
  connectionParameters?: { connectionString?: string | undefined };
}

export interface EventBusOptions {
  /**
   * 'pg' active le bus inter-instance. Absent → on lit `EVENT_BUS`.
   * Toute autre valeur (ou rien) → bus mémoire, comportement historique.
   */
  mode?: string | null;
  /** Force la chaîne du client LISTEN (sinon déduite de `dbClient`/DATABASE_URL). */
  connectionString?: string | null;
}

export interface EventBusStatus {
  mode: 'memoire' | 'pg';
  canal: string;
  instanceId: string;
  ecoute: boolean;
  compteurs: {
    /** Identifiants émis localement et mémorisés (fenêtre anti-doublon). */
    marques: number;
    /** NOTIFY effectivement partis sur le canal. */
    publies: number;
    /** NOTIFY non partis (client LISTEN indisponible) — repris par le replay SSE. */
    publiesPerdues: number;
    /** Messages NOTIFY reçus d'une autre réplique. */
    recus: number;
    /** Échos de notre propre émission, écartés. */
    echos: number;
    /** Reçus mais déjà connus (double NOTIFY, redémarrage de la réplique). */
    doublons: number;
    /** Reçus dont la ligne a disparu de la table entre-temps (non rejoués). */
    introuvables: number;
    /** Reconnexions LISTEN depuis le démarrage du bus. */
    reconnexions: number;
    erreurs: number;
  };
}

type BusMode = 'memoire' | 'pg';

/** Identifiant unique du process : sert à ignorer l'écho de nos propres NOTIFY. */
const instanceId = randomUUID();

let mode: BusMode = 'memoire';
let initialised = false;
let stopped = false;
/** Client LISTEN dédié — JAMAIS pris dans le pool applicatif (voir server/config/capacity.ts). */
let listener: Client | null = null;
let listening = false;
let reconnectTimer: NodeJS.Timeout | null = null;
let keepaliveTimer: NodeJS.Timeout | null = null;
let backoffMs = RECONNECT_MIN_MS;
/** Chaîne résolue à l'init, relue à chaque reconnexion LISTEN. */
let connectionStringCache: string | null = null;

const counters = {
  marques: 0,
  publies: 0,
  publiesPerdues: 0,
  recus: 0,
  echos: 0,
  doublons: 0,
  introuvables: 0,
  reconnexions: 0,
  erreurs: 0,
};

/** Fenêtre glissante des clés `${canal}:${id}` déjà traitées par ce process. */
const dedupeSet = new Set<string>();
const dedupeQueue: string[] = [];

/** Sans bus PG il n'y a ni NOTIFY entrant ni sortant : surcoût strictement nul. */
function busActif(): boolean {
  return mode === 'pg' && !stopped;
}

/** Mémorise un identifiant ; retourne false s'il a déjà été traité. */
function markLocal(type: 'a' | 'n', id: number): boolean {
  if (!busActif()) return true;
  const key = `${type}:${id}`;
  if (dedupeSet.has(key)) return false;
  dedupeSet.add(key);
  dedupeQueue.push(key);
  counters.marques++;
  if (dedupeQueue.length > DEDUPE_WINDOW) dedupeSet.delete(dedupeQueue.shift() as string);
  return true;
}

function buildPayload(type: 'a' | 'n', id: number, routing: Record<string, unknown>): string | null {
  const minimal = { v: 1, t: type, i: id, o: instanceId };
  let payload = JSON.stringify({ ...minimal, ...routing });
  if (Buffer.byteLength(payload, 'utf8') > NOTIFY_MAX_BYTES) {
    // Dégradé : on ne garde que l'identifiant (l'identifiant SEUL suffit à
    // recharger l'événement). Mieux vaut perdre un champ de routage que
    // laisser Postgres rejeter le message.
    payload = JSON.stringify(minimal);
    if (Buffer.byteLength(payload, 'utf8') > NOTIFY_MAX_BYTES) return null;
  }
  return payload;
}

/**
 * Envoie le NOTIFY. Jamais attendue par l'appelant, jamais rejetée.
 * `pg_notify` (et non `NOTIFY …, $1`) : le payload de NOTIFY doit être une
 * constante de chaîne dans la grammaire Postgres, un paramètre y est une erreur
 * de syntaxe ; la fonction accepte des paramètres et évite tout échappement.
 */
function send(payload: string): void {
  const cl = listener;
  if (!cl || !listening) {
    counters.publiesPerdues++;
    return;
  }
  void cl
    .query('SELECT pg_notify($1, $2)', [BUS_CHANNEL, payload])
    .then(() => { counters.publies++; })
    .catch((err: unknown) => {
      counters.erreurs++;
      // Non bloquant : la panne réseau remonte aussi via 'error' sur le client,
      // qui déclenche la reconnexion. Le trou est rattrapé par le replay SSE.
      console.error('[events] NOTIFY non envoyé (non bloquant):', (err as Error)?.message ?? err);
    });
}

function publishActivity(e: ActivityEvent): void {
  if (!busActif()) return;
  const payload = buildPayload('a', e.id, {
    u: e.actorUserId, // champs de routage, DIAGNOSTIQUES uniquement
    k: e.kind,
    ts: e.createdAt,
  });
  if (payload) send(payload);
}

function publishNotification(id: number, userId: number): void {
  if (!busActif()) return;
  const payload = buildPayload('n', id, { u: userId });
  if (payload) send(payload);
}

/** Recharge une notification depuis `notifications` puis la réinjecte localement. */
async function relayNotification(id: number): Promise<void> {
  const [row] = await db
    .select({
      id: notifications.id,
      userId: notifications.userId,
      kind: notifications.kind,
      severity: notifications.severity,
      title: notifications.title,
      body: notifications.body,
      link: notifications.link,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .where(eq(notifications.id, id))
    .limit(1);
  if (!row) {
    counters.introuvables++;
    return;
  }
  // Même emission locale que dans notify() : le routage vers le seul
  // destinataire reste fait par la route SSE (n.userId === userId).
  bus.emit('notification', toNotificationEvent(row));
}

/**
 * Recharge un événement depuis `activity_events` puis le réinjecte localement.
 * Si la ligne a disparu (prospect supprimé en cascade, purge), l'événement
 * n'est PAS rejoué : mieux vaut un trou visible qu'un événement reconstruit
 * depuis une charge utile tronquée et donc potentiellement mal filtrée.
 */
async function relayActivity(id: number): Promise<void> {
  const [row] = await db
    .select({
      id: activityEvents.id,
      kind: activityEvents.kind,
      actorUserId: activityEvents.actorUserId,
      actorRole: activityEvents.actorRole,
      actorName: users.name,
      contactId: activityEvents.contactId,
      dealId: activityEvents.dealId,
      summary: activityEvents.summary,
      payload: activityEvents.payload,
      visibleUserIds: activityEvents.visibleUserIds,
      createdAt: activityEvents.createdAt,
    })
    .from(activityEvents)
    .leftJoin(users, eq(activityEvents.actorUserId, users.id))
    .where(eq(activityEvents.id, id))
    .limit(1);
  if (!row) {
    counters.introuvables++;
    return;
  }
  bus.emit('activity', toActivityEvent(row, row.actorName ?? null));
}

/** Point d'entrée du handler LISTEN : NE DOIT JAMAIS rejeter. */
function handleMessage(raw: string): void {
  let msg: { v?: unknown; t?: unknown; i?: unknown; o?: unknown };
  try {
    msg = JSON.parse(raw);
  } catch {
    return; // charge utile illisible : on ignore, le replay SSE rattrape le trou
  }
  if (!msg || msg.v !== 1 || (msg.t !== 'a' && msg.t !== 'n') || typeof msg.i !== 'number') return;
  if (msg.o === instanceId) {
    counters.echos++; // notre propre émission : déjà diffusée en local
    return;
  }
  counters.recus++;
  if (!markLocal(msg.t, msg.i)) {
    counters.doublons++;
    return;
  }
  const work = msg.t === 'a' ? relayActivity(msg.i) : relayNotification(msg.i);
  void work.catch((err: unknown) => {
    counters.erreurs++;
    console.error('[events] rejeu inter-instance impossible:', (err as Error)?.message ?? err);
  });
}

/** Ferme un client pg sans jamais laisser un rejet non géré (→ unhandledRejection). */
async function closeQuietly(cl: Client): Promise<void> {
  let settled = false;
  const ended = cl.end().then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await Promise.race([
    ended,
    new Promise<void>((resolve) => { const t = setTimeout(resolve, 2000); t.unref?.(); }),
  ]);
  if (!settled) {
    // Connexion figée : on coupe le socket pour ne pas garder le process vivant.
    try { (cl as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.(); } catch { /* rien à faire */ }
  }
}

function scheduleReconnect(reason: string): void {
  if (stopped || mode !== 'pg' || reconnectTimer) return;
  const current = listener;
  listener = null;
  listening = false;
  if (current) void closeQuietly(current); // sans ça, chaque panne fuit un socket

  const delay = Math.min(backoffMs, RECONNECT_MAX_MS);
  backoffMs = Math.min(Math.round(backoffMs * 2), RECONNECT_MAX_MS);
  counters.reconnexions++;
  console.warn(`[events] bus PG : ${reason}, reconnexion dans ${delay} ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay + Math.floor(Math.random() * 250)); // gigue : évite que les répliques se reconnectent en même temps
  reconnectTimer.unref?.();
}

async function connect(): Promise<void> {
  if (stopped || mode !== 'pg' || listener) return;
  const connectionString = connectionStringOf();
  if (!connectionString) {
    mode = 'memoire'; // plus rien à écouter : on rebascule en mono-instance
    return;
  }
  const cl = new Client({
    connectionString,
    application_name: 'crm-eventbus',
    // Sans délai, une connexion blackholée resterait pendante indéfiniment
    // (aucune panne, aucun retry) : le délai la fait tomber dans le backoff.
    connectionTimeoutMillis: 10_000,
    // TCP keepalive en plus du ping applicatif : un tunnel mort est détecté.
    keepAlive: true,
  });

  listener = cl;
  // Attache immédiate et PERMANENTE : un pg Client sans listener 'error' lève
  // une exception non rattrapée → process.exit(1) via le garde-fou de index.ts.
  cl.on('error', (err: unknown) => {
    counters.erreurs++;
    console.warn('[events] bus PG : erreur client LISTEN:', (err as Error)?.message ?? err);
    scheduleReconnect('erreur client');
  });
  cl.on('end', () => {
    if (stopped) return; // fermeture volontaire (stopEventBus)
    scheduleReconnect('connexion LISTEN fermée');
  });
  cl.on('notification', (m: PgNotification) => {
    if (m.channel !== BUS_CHANNEL || stopped || !m.payload) return;
    handleMessage(m.payload);
  });

  try {
    await cl.connect();
    // BUS_CHANNEL est une constante : identifiant SQL sûr, aucune concaténation.
    await cl.query(`LISTEN ${BUS_CHANNEL}`);
    listening = true;
    backoffMs = RECONNECT_MIN_MS; // connexion rétablie : on repart du délai minimal
    startKeepalive();
    console.log(`[events] bus PG actif sur "${BUS_CHANNEL}" (instance ${instanceId.slice(0, 8)})`);
  } catch (err) {
    counters.erreurs++;
    if (listener === cl) { listener = null; }
    listening = false;
    await closeQuietly(cl);
    scheduleReconnect('connexion LISTEN impossible');
    console.warn('[events] bus PG :', (err as Error)?.message ?? err);
  }
}

function startKeepalive(): void {
  if (keepaliveTimer || stopped) return;
  keepaliveTimer = setInterval(() => {
    const cl = listener;
    if (!cl || !listening) return;
    void cl.query('SELECT 1').catch(() => {
      // La mort du socket finit toujours par remonter en 'error'/'end' ; on
      // tente la reconnexion tout de même au cas où (idempotent).
      scheduleReconnect('ping LISTEN en échec');
    });
  }, KEEPALIVE_MS);
  keepaliveTimer.unref?.();
}

function stopKeepalive(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

/** Chaîne de connexion du client LISTEN (fixée à l'init, relue à chaque reconnexion). */
function connectionStringOf(): string | null {
  return connectionStringCache;
}

function resolveConnectionString(dbClient?: EventBusDbClient | null): string | null {
  const direct = (dbClient as { options?: { connectionString?: string } } | null | undefined)?.options?.connectionString;
  const fromClient = (dbClient as { connectionParameters?: { connectionString?: string } } | null | undefined)
    ?.connectionParameters?.connectionString;
  const env = process.env.DATABASE_URL;
  return direct || fromClient || env || null;
}

/**
 * Initialise le bus inter-instance. À appeler UNE SEULE FOIS au démarrage,
 * sans await bloquant pour le serveur (et surtout : sans jamais faire échouer
 * le démarrage).
 *
 * ```ts
 * // server/index.ts, dans start(), APRÈS `await dbReady` :
 * import { initEventBus } from './utils/events.js';
 * import { dbReady, pool } from './db/index.js';
 * await dbReady;
 * await initEventBus(pool); // EVENT_BUS=pg → LISTEN ; sinon no-op silencieux
 * ```
 *
 * Ne lève jamais : une base injoignable, un DATABASE_URL absent ou un refus
 * d'authentification laissent l'API démarrer en bus mémoire.
 */
export async function initEventBus(
  dbClient?: EventBusDbClient | null,
  options: EventBusOptions = {},
): Promise<void> {
  if (initialised) {
    console.warn('[events] initEventBus déjà appelé : initialisation ignorée.');
    return;
  }
  const requested = String(options.mode ?? process.env.EVENT_BUS ?? '').trim().toLowerCase();
  const wanted = ['pg', 'postgres', 'notify', 'multi', 'on', 'true', '1'].includes(requested);
  initialised = true;

  if (!wanted) {
    // Défaut : strictement le comportement historique, aucun log supplémentaire.
    return;
  }

  const connectionString = options.connectionString ?? resolveConnectionString(dbClient);
  if (!connectionString) {
    console.warn('[events] EVENT_BUS=pg mais DATABASE_URL absente : bus mémoire conservé.');
    return;
  }

  mode = 'pg';
  stopped = false;
  // Compteurs remis à zéro : ils décrivent la vie du bus, pas celle du process
  // (un test peut arrêt/reprendre le bus dans le même process).
  for (const key of Object.keys(counters) as (keyof typeof counters)[]) counters[key] = 0;
  backoffMs = RECONNECT_MIN_MS;
  // connectionStringCache sert à toutes les reconnexions ultérieures.
  connectionStringCache = connectionString;
  await connect();
}

/** Arrêt propre : indispensable avant `pool.end()` et dans TOUT test. */
export async function stopEventBus(): Promise<void> {
  stopped = true;
  initialised = false;
  mode = 'memoire';
  listening = false;
  stopKeepalive();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const cl = listener;
  listener = null;
  dedupeSet.clear();
  dedupeQueue.length = 0;
  connectionStringCache = null;
  if (!cl) return;
  try {
    await cl.query(`UNLISTEN ${BUS_CHANNEL}`);
  } catch { /* connexion déjà morte : on ferme quand même */ }
  await closeQuietly(cl);
}

/** État du bus pour les logs de démarrage / un éventuel /api/health. */
export function eventBusStatus(): EventBusStatus {
  return {
    mode,
    canal: BUS_CHANNEL,
    instanceId,
    ecoute: listening,
    compteurs: { ...counters },
  };
}

