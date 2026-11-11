import { and, count, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  CALL_DISPOSITIONS,
  NEXT_STEP_REQUIRED_DISPOSITIONS,
  RETRYABLE_DISPOSITIONS,
  callSessions,
  calls,
  campaigns,
  contacts,
  queueClaims,
  queueItems,
  type Call,
  type CallDisposition,
  type CallSession,
} from '../db/schema.js';
import {
  beginQueueItemSessionInTx,
  completeQueueItemInTx,
  expireQueueItemInTx,
  readQuotaSnapshotInTx,
  recordSessionCallInTx,
  releaseQueueItemInTx,
} from './queue.js';
import { acquireContactAggregateLocksInTx, lockAgentQuotaInTx } from './aggregateLock.js';
import { emitEvent, notify, CALL_RESULT_LABELS } from '../utils/events.js';
import { canWriteContact, CONTACT_WRITE_REFUSALS, type ScopedUser } from '../utils/ownership.js';
import {
  CALL_SESSION_STATES,
  type CallSessionState,
} from '../domain/call.machine.js';
import type { QueueItemState } from '../domain/queue.machine.js';
import { appendCallSessionTransition, auditQueueItemEvent } from './stateJournal.js';

export { CALL_SESSION_STATES };
export type { CallSessionState };

/**
 * SESSIONS D'APPEL (P1.2)
 *
 * Le téléphone du commercial est le poste d'appel ; le serveur est le seul
 * juge de la durée et du résultat. Trois principes structurent ce service :
 *
 * 1. TAXONOMIE FERMÉE. `CALL_DISPOSITIONS` est la seule liste acceptée, et le
 *    CHECK de `call_sessions.disposition` la rejoue en base. Une valeur libre
 *    rendrait les statistiques et la cadence indécidables.
 * 2. DURÉE SERVEUR. `duration_seconds` vient de `ended_at - connected_at`.
 *    Le client ne l'envoie jamais : une horloge de téléphone décalée ou un
 *    client bogué fausserait tous les comptes.
 * 3. IDEMPOTENCE. `client_ref` absorbe le rejeu du start et du compte rendu
 *    (`calls` a le même index unique partiel). Un retour réseau ne crée ni
 *    deuxième session ni deuxième appel.
 *
 * Les transitions sont explicites et refusées en 409 :
 *   dialing → in_call → ended
 *      └──────────┴──────────→ ended
 *   ended → (terminal)
 *
 * `wrap_up` n'est PAS un état serveur : c'est un panneau local du poste. La
 * session reste `in_call` pendant la saisie du compte rendu, ce qui évite une
 * session fantôme si l'onglet est fermé.
 */

export class CallError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: {
      current?: string | null;
      allowedEvents?: readonly string[];
      recovery?: string | null;
      sessionId?: number | null;
      /** Le compte rendu `calls` a-t-il été écrit malgré le refus ? */
      callRecorded?: boolean;
      /** La fiche de file a-t-elle été terminée ? */
      queueCompleted?: boolean;
      /** Complétion tardive d'un claim expiré par sa session. */
      lateCompletion?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'CallError';
  }
}

/** TTL par défaut d'une session active : 2 h (surchargeable par env). */
export const DEFAULT_SESSION_TTL_SECONDS = 7_200;

export function resolveSessionTtlSeconds(overrides: { ttlSeconds?: number } = {}): number {
  const raw = overrides.ttlSeconds ?? Number(process.env.CALL_SESSION_TTL_SECONDS ?? DEFAULT_SESSION_TTL_SECONDS);
  if (!Number.isFinite(raw)) return DEFAULT_SESSION_TTL_SECONDS;
  return Math.min(86_400, Math.max(60, Math.trunc(raw)));
}

/** États depuis lesquels un compte rendu (`/end`) est accepté. */
const ENDABLE_STATES: readonly CallSessionState[] = ['dialing', 'in_call'];
/** États depuis lesquels une annulation (`/cancel`) est acceptée. */
const CANCELABLE_STATES: readonly CallSessionState[] = ['dialing', 'in_call'];

export function isCallDisposition(value: unknown): value is CallDisposition {
  return typeof value === 'string' && (CALL_DISPOSITIONS as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ *
 * DÉCISION DE PROCHAINE ACTION (V2 E2.4)
 * ------------------------------------------------------------------ */

/**
 * Les trois décisions possibles à la fin d'un appel.
 *
 *   • `date`  : relancer à une date choisie par l'agent ;
 *   • `later` : relancer plus tard — le serveur programme la cadence ;
 *   • `none`  : pas de relance — la décision est JUSTIFIÉE et conservée sur
 *                l'appel (elle n'est jamais un défaut, toujours un choix).
 */
export type NextStepMode = 'date' | 'later' | 'none';

export const NEXT_STEP_MODES: readonly NextStepMode[] = ['date', 'later', 'none'];

export function isNextStepMode(value: unknown): value is NextStepMode {
  return typeof value === 'string' && (NEXT_STEP_MODES as readonly string[]).includes(value);
}

export function assertDisposition(value: unknown): CallDisposition {
  if (!isCallDisposition(value)) {
    throw new CallError(
      400,
      'invalid_disposition',
      `Disposition invalide. Valeurs acceptées : ${CALL_DISPOSITIONS.join(', ')}`,
    );
  }
  return value;
}

function requiresNextStep(disposition: CallDisposition): boolean {
  return (NEXT_STEP_REQUIRED_DISPOSITIONS as readonly string[]).includes(disposition);
}

function isRetryable(disposition: CallDisposition): boolean {
  return (RETRYABLE_DISPOSITIONS as readonly string[]).includes(disposition);
}

// ---------------------------------------------------------------------------
// Cadence — configuration
// ---------------------------------------------------------------------------

export interface CadenceConfig {
  /** Nombre total d'appels maximum pour un prospect (toutes issues confondues). */
  maxAttemptsPerContact: number;
  /** Espacement minimal entre deux tentatives sur le même prospect. */
  minSpacingMinutes: number;
  /** Fenêtre d'appel locale, en heures pleines. `start === end` = 24 h/24. */
  windowStartHour: number;
  windowEndHour: number;
  /** Délai après lequel une suite promise est considérée en retard. */
  slaGraceMinutes: number;
  /** Backoff des tentatives sans réponse (minutes), indexé par tentative. */
  retryDelaysMinutes: number[];
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function envList(name: string, fallback: number[]): number[] {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isFinite(value) && value > 0);
  return parsed.length > 0 ? parsed : fallback;
}

/**
 * Configuration effective de la cadence.
 *
 * Entièrement surchargeable par l'environnement pour qu'un déploiement puisse
 * durcir les plafonds sans redéploiement de code ; `options` sert aux tests et
 * à un futur écran d'administration.
 */
export function resolveCadenceConfig(overrides: Partial<CadenceConfig> = {}): CadenceConfig {
  return {
    maxAttemptsPerContact:
      overrides.maxAttemptsPerContact ??
      envInt('CALL_MAX_ATTEMPTS_PER_CONTACT', 5, 1, 50),
    minSpacingMinutes:
      overrides.minSpacingMinutes ??
      envInt('CALL_MIN_SPACING_MINUTES', 120, 0, 10_080),
    windowStartHour:
      overrides.windowStartHour ?? envInt('CALL_WINDOW_START_HOUR', 8, 0, 23),
    windowEndHour:
      overrides.windowEndHour ?? envInt('CALL_WINDOW_END_HOUR', 19, 0, 23),
    slaGraceMinutes:
      overrides.slaGraceMinutes ?? envInt('CALL_CALLBACK_SLA_MINUTES', 15, 0, 10_080),
    retryDelaysMinutes:
      overrides.retryDelaysMinutes ?? envList('CALL_RETRY_DELAYS_MINUTES', [60, 240, 1_440]),
  };
}

/**
 * Fenêtre d'appel locale. Une fenêtre `start > end` est acceptée (nuit) : le
 * worker doit rester correct si un admin configure 20 h → 6 h.
 */
export function isWithinCallingWindow(
  now: Date,
  config: Pick<CadenceConfig, 'windowStartHour' | 'windowEndHour'>,
): boolean {
  const hour = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3_600;
  const { windowStartHour: start, windowEndHour: end } = config;
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function retryDelayFor(attemptNo: number, config: CadenceConfig): number {
  const index = Math.min(Math.max(attemptNo - 1, 0), config.retryDelaysMinutes.length - 1);
  return config.retryDelaysMinutes[index] ?? config.retryDelaysMinutes[0] ?? 60;
}

// ---------------------------------------------------------------------------
// Petites aides SQL (compatibles node-postgres ET PGlite)
// ---------------------------------------------------------------------------

interface Executor {
  execute(query: SQL): Promise<unknown>;
}

async function executeRows<T>(executor: Executor, query: SQL): Promise<T[]> {
  const result = (await executor.execute(query)) as { rows?: T[] } | T[];
  if (Array.isArray(result)) return result;
  return (result?.rows ?? []) as T[];
}

interface ContactRow {
  id: number;
  businessName: string | null;
  assignedTo: number | null;
  archivedAt: Date | null;
  dnc: number | null;
}

async function loadContact(contactId: number): Promise<ContactRow | null> {
  const [row] = await db
    .select({
      id: contacts.id,
      businessName: contacts.businessName,
      assignedTo: contacts.assignedTo,
      archivedAt: contacts.archivedAt,
      dnc: contacts.dnc,
    })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  return row ?? null;
}

interface QueueItemRow {
  id: number;
  contactId: number;
  campaignId: number;
  assignedTo: number | null;
  status: string;
  attempts: number;
}

async function loadQueueItem(itemId: number): Promise<QueueItemRow | null> {
  const [row] = await db
    .select({
      id: queueItems.id,
      contactId: queueItems.contactId,
      campaignId: queueItems.campaignId,
      assignedTo: queueItems.assignedTo,
      status: queueItems.status,
      attempts: queueItems.attempts,
    })
    .from(queueItems)
    .where(eq(queueItems.id, itemId))
    .limit(1);
  return row ?? null;
}

async function activeClaimOwner(itemId: number): Promise<number | null> {
  const rows = await db
    .select({ userId: queueClaims.userId })
    .from(queueClaims)
    .where(and(eq(queueClaims.queueItemId, itemId), isNull(queueClaims.releasedAt)))
    .limit(1);
  return rows[0]?.userId ?? null;
}

/** Vrai si l'item de file est déjà dans l'état terminal `done`. */
async function queueItemIsDone(
  executor: { select: (...args: any[]) => any },
  itemId: number,
): Promise<boolean> {
  const [row] = await executor
    .select({ status: queueItems.status })
    .from(queueItems)
    .where(eq(queueItems.id, itemId))
    .limit(1);
  return row?.status === 'done';
}

function isAdminActor(actor: ScopedUser): boolean {
  return actor.role === 'admin';
}

function assertCanWriteContact(actor: ScopedUser, contact: ContactRow, businessName: string): void {
  // Même règle que POST /api/calls (F0.3) : la file partagée non commencée
  // reste ouverte au terrain, l'archive est un gel, l'assignation à un pair
  // est refusée. Aucune règle locale divergente.
  const decision = canWriteContact(actor, contact);
  if (!decision.ok && decision.reason !== 'shared_not_started') {
    const refusal = CONTACT_WRITE_REFUSALS[decision.reason];
    throw new CallError(refusal.status, decision.reason, refusal.message);
  }
  if (contact.dnc) {
    throw new CallError(409, 'contact_dnc', `« ${businessName} » est en opposition au démarchage (DNC)`);
  }
}

/** Durée factuelle, calculée serveur, jamais lue depuis le client. */
export function computeDurationSeconds(connectedAt: Date | null, endedAt: Date): number {
  if (!connectedAt) return 0;
  const ms = endedAt.getTime() - new Date(connectedAt).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.floor(ms / 1000);
}

/** Normalise un booléen SQL (`t`/`true` selon le driver). */
function sqlBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
}

// ---------------------------------------------------------------------------
// START
// ---------------------------------------------------------------------------

export interface StartSessionInput {
  contactId?: number | null;
  queueItemId?: number | null;
  campaignId?: number | null;
  clientRef?: string | null;
  /** TTL de la session active (tests / déploiement durci). */
  ttlSeconds?: number;
  now?: Date;
}

export interface StartSessionResult {
  session: CallSession;
  contact: { id: number; businessName: string | null };
  replayed: boolean;
}

function normalizeClientRef(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

/**
 * Démarre une session (`dialing`). Idempotent par `clientRef`.
 *
 * La fiche DOIT être travaillable (non archivée, non DNC, non attribuée à un
 * pair). Si `queueItemId` est fourni, contact et campagne en sont dérivés — le
 * client ne peut pas appeler une fiche de file en prétendant un autre contact.
 */
export async function startSession(
  actor: ScopedUser,
  input: StartSessionInput,
): Promise<StartSessionResult> {
  const now = input.now ?? new Date();
  const clientRef = normalizeClientRef(input.clientRef);

  if (clientRef) {
    const existing = (
      await db.select().from(callSessions).where(eq(callSessions.clientRef, clientRef)).limit(1)
    )[0];
    if (existing) {
      if (existing.userId !== null && existing.userId !== actor.userId && !isAdminActor(actor)) {
        throw new CallError(409, 'client_ref_conflict', 'clientRef déjà utilisé par un autre commercial');
      }
      if (existing.state === 'ended' && existing.endedReason === 'expired') {
        throw new CallError(
          409,
          'session_expired',
          'Cette session d’appel a expiré : la fiche a été rendue à la file. Reprenez-la pour rappeler.',
          { current: 'ended', allowedEvents: [], recovery: 'resume' },
        );
      }
      const contact = await loadContact(existing.contactId);
      return {
        session: existing,
        contact: { id: existing.contactId, businessName: contact?.businessName ?? null },
        replayed: true,
      };
    }
  }

  let queueItem: QueueItemRow | null = null;
  if (input.queueItemId !== undefined && input.queueItemId !== null) {
    queueItem = await loadQueueItem(input.queueItemId);
    if (!queueItem) throw new CallError(404, 'queue_item_not_found', 'Fiche de file introuvable');
    if (input.contactId !== undefined && input.contactId !== null && input.contactId !== queueItem.contactId) {
      throw new CallError(400, 'contact_mismatch', 'contactId ne correspond pas à la fiche de file');
    }
    if (queueItem.status === 'done' || queueItem.status === 'skipped') {
      throw new CallError(409, 'queue_item_unavailable', 'Cette fiche est déjà terminée ou passée', {
        current: queueItem.status,
        allowedEvents: [],
      });
    }
    if (!isAdminActor(actor)) {
      const claimOwner = await activeClaimOwner(queueItem.id);
      // La fiche doit être RÉELLEMENT à l'agent : soit réservée par
      // l'administration, soit prise en charge par un claim actif. Accepter un
      // item `pending` non réservé laisserait la complétion de file échouer en
      // fin d'appel (completeItem ne connaît pas ce propriétaire).
      if (claimOwner !== actor.userId && queueItem.assignedTo !== actor.userId) {
        throw new CallError(
          403,
          'queue_item_not_claimed',
          'Réclamez cette fiche avant de démarrer l’appel',
        );
      }
    }
  }

  const contactId = queueItem?.contactId ?? input.contactId ?? null;
  if (!contactId) {
    throw new CallError(400, 'contact_required', 'contactId ou queueItemId requis');
  }

  const contact = await loadContact(contactId);
  if (!contact) throw new CallError(404, 'contact_not_found', 'Prospect non trouvé');
  assertCanWriteContact(actor, contact, contact.businessName ?? `#${contact.id}`);

  // APPEL DIRECT (portefeuille ou file partagée, sans item de file) :
  // l'ownership est déjà appliqué par `assertCanWriteContact` (archivage, DNC,
  // fiche d'un pair) — on ne le duplique pas ici, la file partagée non
  // commencée reste volontairement ouverte au terrain. Le TROU fermé plus bas
  // est le quota : contrairement au claim, aucun plafond n'était vérifié.
  const campaignId = queueItem?.campaignId ?? input.campaignId ?? null;
  if (!queueItem && campaignId !== null) {
    const campaign = (
      await db.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, campaignId)).limit(1)
    )[0];
    if (!campaign) throw new CallError(404, 'campaign_not_found', 'Campagne introuvable');
  }

  const ttlSeconds = resolveSessionTtlSeconds({ ttlSeconds: input.ttlSeconds });
  let session: CallSession;
  try {
    const created = await db.transaction(async (tx) => {
      // La fiche passe `claimed → in_progress` DANS la transaction qui crée la
      // session. Si l'insertion échoue (session active concurrente), la
      // transition est annulée avec elle : aucun état `in_progress` orphelin.
      let claimId: number | null = null;
      if (queueItem) {
        const begun = await beginQueueItemSessionInTx(tx, {
          itemId: queueItem.id,
          userId: actor.userId,
          admin: isAdminActor(actor),
          ttlSeconds,
        });
        if (!begun.ok) return { error: begun };
        claimId = begun.claimId ?? null;
      } else if (!isAdminActor(actor)) {
        // QUOTAS — VERROU PAR AGENT AVANT LECTURE + INSERTION.
        // Sans lui, deux appels directs simultanés lisent le même compteur
        // sous la limite et la dépassent ensemble (READ COMMITTED). 43 puis
        // 42 : aucun verrou prospect n'est pris sur ce chemin.
        await lockAgentQuotaInTx(tx, actor.userId);
        // Quotas appliqués ICI, dans la transaction : une lecture préalable
        // laisserait une course entre le compteur et l'insertion.
        const quota = await readQuotaSnapshotInTx(tx, actor.userId, campaignId);
        if (
          quota.limits.dailyCalls !== null &&
          quota.usage.callsToday >= quota.limits.dailyCalls
        ) {
          throw new CallError(
            403,
            'quota_calls',
            `Quota quotidien d'appels atteint (${quota.usage.callsToday}/${quota.limits.dailyCalls}).`,
          );
        }
        if (
          quota.limits.maxConcurrent !== null &&
          quota.usage.activeClaims >= quota.limits.maxConcurrent
        ) {
          throw new CallError(
            403,
            'quota_concurrent',
            `Limite d'appels simultanés atteinte (${quota.usage.activeClaims}/${quota.limits.maxConcurrent}).`,
          );
        }
      }

      const [row] = await tx
        .insert(callSessions)
        .values({
          contactId,
          userId: actor.userId,
          queueItemId: queueItem?.id ?? null,
          claimId,
          campaignId,
          state: 'dialing',
          startedAt: now,
          expiresAt: sql`NOW() + (${ttlSeconds} * INTERVAL '1 second')` as unknown as Date,
          clientRef,
          updatedAt: now,
        })
        .returning();
      return { session: row };
    });

    if ('error' in created) {
      const failure = created.error!;
      if (failure.code === 'claim_expired') {
        throw new CallError(
          409,
          'claim_expired',
          'Votre réservation a expiré : la fiche est revenue dans la file. Réclamez-la pour reprendre.',
          {
            current: failure.current ?? 'pending',
            allowedEvents: failure.allowedEvents ?? ['claim'],
            recovery: 'claim',
          },
        );
      }
      if (failure.code === 'queue_item_not_claimed') {
        throw new CallError(
          403,
          'queue_item_not_claimed',
          'Réclamez cette fiche avant de démarrer l’appel',
          { current: failure.current ?? 'pending', allowedEvents: ['claim'], recovery: 'claim' },
        );
      }
      if (failure.reason === 'not_found') {
        throw new CallError(404, 'queue_item_not_found', 'Fiche de file introuvable');
      }
      throw new CallError(
        409,
        failure.code ?? 'invalid_transition',
        'Cette fiche ne peut pas être travaillée dans son état actuel.',
        {
          current: failure.current ?? null,
          allowedEvents: failure.allowedEvents ?? [],
        },
      );
    }
    session = created.session;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '23505') {
      // Rejeu concurrent : l'index unique a absorbé le doublon.
      if (clientRef) {
        const existing = (
          await db.select().from(callSessions).where(eq(callSessions.clientRef, clientRef)).limit(1)
        )[0];
        if (existing) {
          if (existing.userId !== null && existing.userId !== actor.userId && !isAdminActor(actor)) {
            throw new CallError(409, 'client_ref_conflict', 'clientRef déjà utilisé par un autre commercial');
          }
          return { session: existing, contact, replayed: true };
        }
      }
      throw new CallError(
        409,
        'session_active',
        'Une session d’appel est déjà en cours (sur ce prospect, cette fiche ou cet agent).',
        { current: 'dialing', allowedEvents: [] },
      );
    }
    throw error;
  }

  await emitEvent({
    kind: 'call.started',
    contactIds: [contact.id],
    summary: `Appel démarré — « ${contact.businessName ?? `#${contact.id}`} »`,
    payload: {
      sessionId: session.id,
      queueItemId: session.queueItemId,
      campaignId: session.campaignId,
      userId: actor.userId,
    },
    dedupeKey: `call.started:${session.id}`,
  });

  return { session, contact, replayed: false };
}

// ---------------------------------------------------------------------------
// CONNECT
// ---------------------------------------------------------------------------

export interface SessionActionResult {
  session: CallSession;
  replayed: boolean;
  /** Interne : la session a été expirée par l'appel, un 409 suit. */
  expired?: boolean;
}

async function loadSession(sessionId: number, forUpdate = false): Promise<CallSession | null> {
  const query = db.select().from(callSessions).where(eq(callSessions.id, sessionId)).limit(1);
  const rows = forUpdate ? await query.for('update') : await query;
  return rows[0] ?? null;
}

/**
 * Verrouille une session en respectant l'ORDRE UNIQUE de l'agrégat de file :
 * item -> claim actif -> session.
 *
 * Les services de file (`applyQueueItemTransitionInTx`, balayage, réaffectation)
 * verrouillent dans cet ordre. Un `SELECT ... FOR UPDATE` direct sur la session
 * puis un verrou d'item (ancien `/end`, `/cancel`) créait un cycle de deadlock
 * avec le balayage. On lit donc l'item SANS verrou, puis on verrouille dans
 * l'ordre, puis on relit la session sous verrou.
 */
async function lockSessionForUpdateInTx(tx: any, sessionId: number): Promise<CallSession | null> {
  const [snapshot] = await tx
    .select({ queueItemId: callSessions.queueItemId, contactId: callSessions.contactId })
    .from(callSessions)
    .where(eq(callSessions.id, sessionId))
    .limit(1);
  if (!snapshot) return null;

  // VERROU D'AGRÉGAT AVANT TOUT VERROU DE LIGNE : tous les chemins (claim,
  // complétion, réaffectation, cadence, conformité) prennent la même clé
  // consultative pour ce prospect. L'ordre des lignes ci-dessous reste
  // item -> claim -> session, mais il n'est plus la seule barrière.
  await acquireContactAggregateLocksInTx(tx, snapshot.contactId);

  if (snapshot.queueItemId !== null) {
    await tx
      .select({ id: queueItems.id })
      .from(queueItems)
      .where(eq(queueItems.id, snapshot.queueItemId))
      .for('update');
    await tx
      .select({ id: queueClaims.id })
      .from(queueClaims)
      .where(
        and(
          eq(queueClaims.queueItemId, snapshot.queueItemId),
          isNull(queueClaims.releasedAt),
        ),
      )
      .for('update');
  }

  const [session] = await tx
    .select()
    .from(callSessions)
    .where(eq(callSessions.id, sessionId))
    .for('update');
  return session ?? null;
}

function assertSessionOwner(actor: ScopedUser, session: CallSession): void {
  if (!isAdminActor(actor) && session.userId !== actor.userId) {
    // 404 et non 403 : ne pas révéler l'existence d'une session d'un pair.
    throw new CallError(404, 'session_not_found', 'Session introuvable');
  }
}

/** Vrai si `expires_at <= NOW()` (horloge base, pas l'horloge du process). */
async function sessionExpiredNow(executor: { execute: (query: SQL) => Promise<unknown> }, sessionId: number): Promise<boolean> {
  const rows = await executeRows<{ expired: unknown }>(
    executor,
    sql`SELECT (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired
          FROM call_sessions WHERE id = ${sessionId}`,
  );
  const value = rows[0]?.expired;
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
}

/**
 * Clôt une session active par expiration et rend la fiche à la file.
 * Utilisé par `/connect`, `/end` et `/cancel` quand `expires_at` est dépassé,
 * pour que le refus 409 laisse TOUJOURS un état cohérent derrière lui.
 */
async function expireSessionInTx(
  tx: any,
  session: CallSession,
  endedAt: Date,
  actorUserId: number | null = session.userId,
): Promise<CallSession | null> {
  const [updated] = await tx
    .update(callSessions)
    .set({
      state: 'ended',
      endedAt,
      durationSeconds: computeDurationSeconds(session.connectedAt, endedAt),
      endedReason: 'expired',
      updatedAt: endedAt,
    })
    .where(
      and(
        eq(callSessions.id, session.id),
        inArray(callSessions.state, ['dialing', 'in_call']),
      ),
    )
    .returning();
  if (!updated) return null;

  // Une session CONNECTÉE laisse toujours un compte rendu factuel : la clore
  // sans écriture détruirait la conversation. Une session jamais connectée
  // n'a produit aucun échange et peut être close sans `calls`.
  if (session.connectedAt) {
    await recordSessionCallInTx(
      tx,
      {
        id: session.id,
        clientRef: session.clientRef,
        contactId: session.contactId,
        userId: session.userId,
        queueItemId: session.queueItemId,
        campaignId: session.campaignId,
        startedAt: session.startedAt,
        connectedAt: session.connectedAt,
      },
      {
        notes: 'Session expirée côté serveur : résultat non saisi par l’agent.',
        endedAt,
        durationSeconds: updated.durationSeconds ?? 0,
      },
    );
  }

  await appendCallSessionTransition(tx, {
    sessionId: session.id,
    from: session.state as CallSessionState,
    to: 'ended',
    event: 'expire',
    actorUserId: session.userId,
    reason: 'expired',
    after: { durationSeconds: updated.durationSeconds, endedReason: 'expired' },
  });

  if (session.queueItemId !== null) {
    // La session ne libère la fiche que si elle porte ENCORE le claim actif.
    // Après une réaffectation, `claim_id` est périmé : expirer l'item ici
    // volerait la prise en charge du nouvel agent. Le verrou claim a déjà été
    // pris dans l'ordre item -> claim -> session par `lockSessionForUpdateInTx`.
    const [activeClaim] = await tx
      .select({ id: queueClaims.id })
      .from(queueClaims)
      .where(
        and(
          eq(queueClaims.queueItemId, session.queueItemId),
          isNull(queueClaims.releasedAt),
        ),
      )
      .for('update');
    if (activeClaim && session.claimId !== null && activeClaim.id === session.claimId) {
      await expireQueueItemInTx(tx, {
        itemId: session.queueItemId,
        actorId: session.userId,
        reason: 'session_expired',
      });
    }
  }

  return updated;
}

export async function connectSession(
  actor: ScopedUser,
  sessionId: number,
  options: { now?: Date } = {},
): Promise<SessionActionResult> {
  const now = options.now ?? new Date();

  const result = await db.transaction(async (tx) => {
    const session = await lockSessionForUpdateInTx(tx, sessionId);
    if (!session) throw new CallError(404, 'session_not_found', 'Session introuvable');

    // L'autorisation est vérifiée AVANT toute mutation. Un UPDATE filtré par
    // le seul état laissait un agent « connecter » la session d'un pair avant
    // de recevoir un 404 : la ligne était déjà passée en `in_call`.
    assertSessionOwner(actor, session);

    if (await sessionExpiredNow(tx, sessionId)) {
      const expired = await expireSessionInTx(tx, session, now, actor.userId);
      return { session: expired ?? session, replayed: false, expired: true };
    }

    if (session.state === 'in_call') {
      return { session, replayed: true };
    }
    if (session.state !== 'dialing') {
      throw new CallError(
        409,
        'invalid_transition',
        `Transition invalide : ${session.state} → in_call`,
        { current: session.state, allowedEvents: [], recovery: 'resume' },
      );
    }

    const [updated] = await tx
      .update(callSessions)
      .set({
        state: 'in_call',
        // Un rejeu ne réécrit jamais l'heure de connexion, sinon la durée se
        // recalcule et l'appel « raccourcit » à chaque retry réseau.
        connectedAt: session.connectedAt ?? now,
        updatedAt: now,
      })
      .where(eq(callSessions.id, sessionId))
      .returning();

    await appendCallSessionTransition(tx, {
      sessionId,
      from: 'dialing',
      to: 'in_call',
      event: 'connect',
      actorUserId: actor.userId,
      after: { connectedAt: updated.connectedAt },
    });

    return { session: updated, replayed: false };
  });

  if (result.expired) {
    throw new CallError(
      409,
      'session_expired',
      'Cette session d’appel a expiré. La fiche a été rendue à la file : reprenez-la pour rappeler.',
      { current: 'ended', allowedEvents: [], recovery: 'resume' },
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// END
// ---------------------------------------------------------------------------

export interface EndSessionInput {
  disposition: CallDisposition;
  objection?: string | null;
  notes?: string | null;
  nextStep?: string | null;
  nextStepAt?: Date | null;
  /**
   * DÉCISION de prochaine action (V2 E2.4). Absente = contrat historique
   * P1.2 (la suite n'est obligatoire que pour les issues positives) : les
   * appelants internes — import, scripts, tests — n'ont pas de cockpit.
   */
  nextStepMode?: NextStepMode | null;
  /** Justification de l'absence de relance (mode `none`). */
  nextStepReason?: string | null;
  admin?: boolean;
  now?: Date;
}

export interface EndSessionResult {
  session: CallSession;
  call: Call;
  queueCompleted: boolean;
  retryAt: Date | null;
  attemptNo: number;
  replayed: boolean;
  /** Le compte rendu `calls` a été écrit (ou existait déjà). */
  callRecorded: boolean;
  /** Complétion tardive d'un claim expiré détenu par cette session. */
  lateCompletion?: boolean;
}

function emptyToNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Normalise un TIMESTAMP lu par `db.execute` en ISO.
 *
 * node-postgres rend un `Date` (fuseau du process) ; PGlite peut rendre la
 * chaîne murale du TIMESTAMP sans fuseau. Dans ce second cas, `new Date(text)`
 * la relirait dans le fuseau du process et décalerait la clé de déduplication
 * de plusieurs heures. On interprète donc le texte comme UTC quand il ne porte
 * aucune indication de fuseau : c'est la valeur que drizzle relit dans un
 * `Date` pour la même ligne, donc la même clé d'un tick à l'autre.
 */
function dbTimestampToIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const text = String(value).trim();
  if (!text) return null;
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text);
  const candidate = new Date(hasZone ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(candidate.getTime()) ? null : candidate.toISOString();
}

/**
 * Valide les champs de compte rendu AVANT toute écriture (API et service).
 *
 * V2 E2.4 — quand une DÉCISION de prochaine action est fournie, elle est
 * vérifiée comme telle :
 *   • `date`  : la date est obligatoire, l'action est obligatoire ;
 *   • `later` : l'action est obligatoire, la date est calculée par la cadence ;
 *   • `none`  : la JUSTIFICATION est obligatoire (échappatoire auditée) et
 *                aucune relance n'est programmée.
 *
 * Sans décision, le contrat historique P1.2 s'applique : la suite est
 * obligatoire pour les issues positives, la date pour `a_rappeler`.
 */
export function assertEndPayload(input: {
  disposition: unknown;
  nextStep?: string | null;
  nextStepAt?: Date | null;
  nextStepMode?: unknown;
  nextStepReason?: string | null;
}): CallDisposition {
  const disposition = assertDisposition(input.disposition);
  if (input.nextStepAt && Number.isNaN(input.nextStepAt.getTime())) {
    throw new CallError(400, 'invalid_date', 'nextStepAt invalide');
  }
  const nextStep = emptyToNull(input.nextStep);
  const reason = emptyToNull(input.nextStepReason);

  if (input.nextStepMode !== undefined && input.nextStepMode !== null) {
    if (!isNextStepMode(input.nextStepMode)) {
      throw new CallError(
        400,
        'next_step_mode_required',
        'Choisissez une prochaine action : relancer à une date, relancer plus tard, ou pas de relance justifiée.',
      );
    }
    if (input.nextStepMode === 'date' && !input.nextStepAt) {
      throw new CallError(
        400,
        'next_step_at_required',
        'Une date de relance est obligatoire quand la prochaine action est « relancer à une date ».',
      );
    }
    if (input.nextStepMode !== 'none' && !nextStep) {
      throw new CallError(
        400,
        'next_step_required',
        'La prochaine action est obligatoire : décrivez ce que vous vous engagez à faire.',
      );
    }
    if (input.nextStepMode === 'none' && !reason) {
      throw new CallError(
        400,
        'next_step_reason_required',
        'Une justification est obligatoire quand la prochaine action est « pas de relance ».',
      );
    }
    // « À rappeler » engage à une DATE : une absence de relance n'y a pas de sens.
    if (input.nextStepMode === 'none' && disposition === 'a_rappeler') {
      throw new CallError(
        400,
        'next_step_at_required',
        '« À rappeler » engage à une date : choisissez une relance.',
      );
    }
    return disposition;
  }

  if (requiresNextStep(disposition) && !nextStep) {
    throw new CallError(
      400,
      'next_step_required',
      `Une suite (nextStep) est obligatoire pour la disposition « ${CALL_RESULT_LABELS[disposition] ?? disposition} »`,
    );
  }
  if (disposition === 'a_rappeler' && !input.nextStepAt) {
    throw new CallError(400, 'next_step_at_required', 'Une date de rappel (nextStepAt) est obligatoire pour « a_rappeler »');
  }
  return disposition;
}

/**
 * Termine la session et écrit le compte rendu historique `calls`.
 *
 * - durée recalculée serveur ;
 * - `calls` idempotent par `client_ref` (`session:<id>` si le client n'en a pas) ;
 * - la complétion de file est appelée APRÈS le commit : un incident sur la file
 *   ne doit pas annuler un compte rendu déjà dicté par le commercial ;
 * - rejouer `/end` sur une session terminée renvoie l'existant sans réécrire.
 */
export async function endSession(
  actor: ScopedUser,
  sessionId: number,
  input: EndSessionInput,
): Promise<EndSessionResult> {
  const disposition = assertEndPayload(input);
  const now = input.now ?? new Date();
  const nextStep = emptyToNull(input.nextStep);
  const mode = isNextStepMode(input.nextStepMode) ? input.nextStepMode : null;
  const reason = emptyToNull(input.nextStepReason);
  const config = resolveCadenceConfig();

  const outcome = await db.transaction(async (tx) => {
    // QUOTA RDV — VERROU AGENT AVANT TOUT VERROU PROSPECT.
    //
    // `lockSessionForUpdateInTx` prend 42 (agrégat prospect), puis l'item et
    // le claim. Le quota `dailyRdv` est un read-check-write : il doit être
    // sérialisé par agent. L'ordre global est 43 puis 42 — prendre 43 ici,
    // avant `lockSessionForUpdateInTx`, évite le cycle avec un claim qui
    // tiendrait 42 et attendrait 43.
    if (disposition === 'rdv_obtenu' && !(input.admin ?? isAdminActor(actor))) {
      const [quotaOwner] = await tx
        .select({ userId: callSessions.userId })
        .from(callSessions)
        .where(eq(callSessions.id, sessionId))
        .limit(1);
      if (!quotaOwner) throw new CallError(404, 'session_not_found', 'Session introuvable');
      await lockAgentQuotaInTx(tx, quotaOwner.userId ?? actor.userId);
    }

    const session = await lockSessionForUpdateInTx(tx, sessionId);
    if (!session) throw new CallError(404, 'session_not_found', 'Session introuvable');
    assertSessionOwner(actor, session);

    if (session.state !== 'ended' && await sessionExpiredNow(tx, sessionId)) {
      const expired = await expireSessionInTx(tx, session, now, actor.userId);
      return {
        expired: true as const,
        session: expired ?? session,
        callRecorded: Boolean(session.connectedAt),
        queueCompleted: false,
      };
    }

    if (session.state === 'ended') {
      if (session.endedReason === 'expired') {
        const callRecorded = Boolean(session.connectedAt);
        throw new CallError(
          409,
          'session_expired',
          callRecorded
            ? 'Cette session d’appel a expiré : le compte rendu factuel a été conservé, mais la saisie n’a pas été enregistrée.'
            : 'Cette session d’appel a expiré : aucun compte rendu n’a été enregistré.',
          { current: 'ended', allowedEvents: [], recovery: 'resume', callRecorded },
        );
      }
      const ref = session.clientRef ?? `session:${session.id}`;
      const [existing] = await tx.select().from(calls).where(eq(calls.clientRef, ref)).limit(1);
      if (!existing) {
        throw new CallError(409, 'session_already_ended', 'Session déjà terminée sans compte rendu retrouvable');
      }
      return {
        session,
        call: existing,
        attemptNo: existing.attemptNo,
        retryAt: session.nextStepAt,
        replayed: true,
        callRecorded: true,
        queueCompleted: session.queueItemId !== null && await queueItemIsDone(tx, session.queueItemId),
      };
    }

    if (!ENDABLE_STATES.includes(session.state as CallSessionState)) {
      throw new CallError(
        409,
        'invalid_transition',
        `Transition invalide : ${session.state} → ended`,
      );
    }

    const endedAt = now;
    const durationSeconds = computeDurationSeconds(session.connectedAt, endedAt);

    // Rang de la tentative AVANT d'écrire l'appel : le compte inclut les
    // comptes rendus déjà en base, y compris ceux du mobile/import.
    const [attemptRow] = await tx
      .select({ value: count() })
      .from(calls)
      .where(eq(calls.contactId, session.contactId));
    const attemptNo = Number(attemptRow?.value ?? 0) + 1;
    const maxedOut = attemptNo >= config.maxAttemptsPerContact;

    // Due date de la relance. Elle dépend de la DÉCISION de l'agent (V2 E2.4) :
    //   • `date`  : la date choisie EST la relance ;
    //   • `later` : la cadence programme la relance (backoff) ;
    //   • `none`  : aucune relance — la justification est tracée, pas datée ;
    //   • (sans décision) : le contrat historique P1.2 — `a_rappeler` est une
    //     promesse explicite (date obligatoire), les non-réponses reçoivent un
    //     backoff calculé, sauf si le plafond de tentatives est atteint.
    let retryAt: Date | null = null;
    if (mode === 'none') {
      retryAt = null;
    } else if (mode === 'date') {
      retryAt = input.nextStepAt ?? null;
    } else if (mode === 'later') {
      if (!maxedOut) {
        retryAt = new Date(endedAt.getTime() + retryDelayFor(attemptNo, config) * 60_000);
      }
    } else if (isRetryable(disposition)) {
      if (disposition === 'a_rappeler') {
        retryAt = input.nextStepAt ?? null;
      } else if (input.nextStepAt) {
        retryAt = input.nextStepAt;
      } else if (!maxedOut) {
        retryAt = new Date(endedAt.getTime() + retryDelayFor(attemptNo, config) * 60_000);
      }
    }

    // La suite CONSERVÉE sur l'appel. En mode `none`, elle porte la
    // justification : l'absence de relance est un choix tracé, pas un trou.
    const resolvedNextStep =
      mode === 'none'
        ? `Pas de relance : ${reason}`
        : nextStep ??
          session.nextStep ??
          (disposition === 'pas_decroche'
            ? 'Rappeler — non décroché'
            : disposition === 'messagerie'
              ? 'Rappeler — messagerie'
              : null);
    const resolvedNextStepAt =
      mode === 'none' ? null : (retryAt ?? input.nextStepAt ?? session.nextStepAt ?? null);

    const [updated] = await tx
      .update(callSessions)
      .set({
        state: 'ended',
        endedAt,
        endedReason: 'completed',
        durationSeconds,
        disposition,
        objection: emptyToNull(input.objection) ?? session.objection,
        notes: emptyToNull(input.notes) ?? session.notes,
        nextStep: resolvedNextStep,
        nextStepAt: resolvedNextStepAt,
        updatedAt: endedAt,
      })
      .where(eq(callSessions.id, session.id))
      .returning();

    // `calls` et la session partagent la clé d'idempotence. Sans clientRef
    // fourni par le terrain, la clé est déterministe (session:<id>) : un rejeu
    // de /end après accident réseau ne crée pas un second compte rendu.
    const callRef = session.clientRef ?? `session:${session.id}`;
    const [preexisting] = await tx.select().from(calls).where(eq(calls.clientRef, callRef)).limit(1);
    let call: Call;
    if (preexisting) {
      if (preexisting.userId !== null && preexisting.userId !== (session.userId ?? actor.userId)) {
        throw new CallError(409, 'client_ref_conflict', 'clientRef déjà utilisé par un autre commercial');
      }
      call = preexisting;
    } else {
      // QUOTA QUOTIDIEN DE RDV À LA FIN D'APPEL.
      // `POST /api/calls` le vérifiait déjà, mais un RDV saisi via le poste
      // d'appel (`/end`) passait sans contrôle. La lecture est faite dans la
      // transaction : le compteur ne peut pas bouger entre le contrôle et
      // l'insertion.
      if (disposition === 'rdv_obtenu' && !(input.admin ?? isAdminActor(actor))) {
        const quota = await readQuotaSnapshotInTx(
          tx,
          session.userId ?? actor.userId,
          session.campaignId,
        );
        if (
          quota.limits.dailyRdv !== null &&
          quota.usage.rdvToday >= quota.limits.dailyRdv
        ) {
          throw new CallError(
            403,
            'quota_rdv',
            `Quota quotidien de rendez-vous atteint (${quota.usage.rdvToday}/${quota.limits.dailyRdv}). Choisissez un autre résultat ou faites valider le RDV par un administrateur.`,
            {
              callRecorded: false,
              queueCompleted: false,
              recovery: 'resume',
            },
          );
        }
      }
      [call] = await tx
        .insert(calls)
        .values({
          clientRef: callRef,
          contactId: session.contactId,
          userId: session.userId ?? actor.userId,
          date: session.startedAt ?? endedAt,
          duration: durationSeconds,
          result: disposition,
          objection: emptyToNull(input.objection) ?? session.objection,
          notes: emptyToNull(input.notes) ?? session.notes,
          nextStep: resolvedNextStep,
          nextStepAt: resolvedNextStepAt,
          queueItemId: session.queueItemId,
          campaignId: session.campaignId,
          direction: 'outbound',
          attemptNo,
        })
        // Même précaution que POST /api/calls : l'index est PARTIEL, le WHERE
        // est requis pour que PostgreSQL puisse l'inférer.
        .onConflictDoNothing({ target: calls.clientRef, where: sql`${calls.clientRef} is not null` })
        .returning();

      if (!call) {
        const [won] = await tx.select().from(calls).where(eq(calls.clientRef, callRef)).limit(1);
        if (!won) throw new Error('Compte rendu absorbé sans clientRef rejouable');
        if (won.userId !== null && won.userId !== (session.userId ?? actor.userId)) {
          throw new CallError(409, 'client_ref_conflict', 'clientRef déjà utilisé par un autre commercial');
        }
        call = won;
      }
    }

    // COMPLÉTION DE FILE DANS LA MÊME TRANSACTION QUE LE COMPTE RENDU.
    //
    // CONTRAT DATA-PRESERVING : une réservation expirée ne doit PLUS annuler
    // le compte rendu ni laisser la fiche `in_progress` pour toujours.
    //
    //   • claim actif détenu par CETTE session (même expiré) → complétion
    //     tardive : la fiche est terminée, le claim libéré, 200 lateCompletion ;
    //   • claim actif détenu par un AUTRE agent → le compte rendu est écrit,
    //     la session close, mais ni le claim ni la fiche de l'autre agent ne
    //     sont touchés : 409 `claim_expired`, callRecorded true ;
    //   • fiche déjà done/skipped → succès idempotent (`replayed: true`),
    //     même avec une clé d'idempotence différente. Un compte rendu ne se
    //     perd jamais sur un conflit de clé.
    let queueCompleted = false;
    let lateCompletion = false;
    let terminalReplay = false;
    let claimConflictCurrent: QueueItemState | null = null;

    if (session.queueItemId !== null) {
      // Les lignes sont déjà verrouillées par `lockSessionForUpdateInTx`
      // (item -> claim -> session). On les relit pour décider.
      const [queueItemRow] = await tx
        .select({
          status: queueItems.status,
          assignedTo: queueItems.assignedTo,
        })
        .from(queueItems)
        .where(eq(queueItems.id, session.queueItemId))
        .for('update');
      const [activeClaim] = await tx
        .select({
          id: queueClaims.id,
          userId: queueClaims.userId,
          expired: sql<boolean>`${queueClaims.expiresAt} <= NOW()`,
        })
        .from(queueClaims)
        .where(
          and(
            eq(queueClaims.queueItemId, session.queueItemId),
            isNull(queueClaims.releasedAt),
          ),
        )
        .for('update');

      const sessionOwner = session.userId ?? actor.userId;
      const claimExpired = sqlBoolean(activeClaim?.expired);
      if (!queueItemRow) {
        queueCompleted = false;
      } else if (queueItemRow.status === 'done' || queueItemRow.status === 'skipped') {
        terminalReplay = true;
        queueCompleted = queueItemRow.status === 'done';
      } else if (activeClaim && activeClaim.userId !== sessionOwner) {
        // Un autre agent détient la fiche : son état et son claim sont
        // intouchables. Le compte rendu de CETTE session est conservé.
        claimConflictCurrent = queueItemRow.status as QueueItemState;
      } else if (
        activeClaim ||
        queueItemRow.assignedTo === sessionOwner ||
        queueItemRow.status !== 'pending'
      ) {
        const completion = await completeQueueItemInTx(tx, {
          userId: sessionOwner,
          itemId: session.queueItemId,
          outcome: disposition,
          admin: input.admin ?? isAdminActor(actor),
          idempotencyKey: `call:${callRef}`,
          lateCompletion: Boolean(activeClaim) && claimExpired,
          terminalReplay: true,
        });
        if (!completion.ok) {
          // Transition réellement impossible (état incohérent) : on garde
          // l'atomicité dure, le compte rendu n'est pas écrit.
          throw new CallError(
            409,
            completion.code ?? 'queue_transition_refused',
            'La fiche a changé d’état : le compte rendu n’a pas été enregistré.',
            {
              current: completion.current ?? null,
              allowedEvents: completion.allowedEvents ?? [],
              recovery: 'resume',
            },
          );
        }
        queueCompleted = true;
        lateCompletion = Boolean(activeClaim) && claimExpired;
      } else {
        // Fiche déjà revenue `pending` sans claim : elle appartient de nouveau
        // à la file partagée. On ne la retire pas à un agent potentiel, mais
        // le compte rendu est écrit.
        claimConflictCurrent = queueItemRow.status as QueueItemState;
      }
    }

    await appendCallSessionTransition(tx, {
      sessionId: session.id,
      from: session.state as CallSessionState,
      to: 'ended',
      event: 'end',
      actorUserId: actor.userId,
      reason: disposition,
      idempotencyKey: `session-end:${session.id}`,
      after: {
        durationSeconds,
        disposition,
        queueItemId: session.queueItemId,
        queueCompleted,
        lateCompletion,
      },
    });

    return {
      session: updated,
      call,
      attemptNo,
      retryAt: retryAt && !maxedOut ? retryAt : null,
      replayed: terminalReplay,
      queueCompleted,
      callRecorded: true,
      lateCompletion,
      claimConflictCurrent,
    };
  });

  if ('expired' in outcome) {
    throw new CallError(
      409,
      'session_expired',
      outcome.callRecorded
        ? 'Cette session d’appel a expiré : le compte rendu factuel a été conservé, mais la saisie n’a pas été enregistrée.'
        : 'Cette session d’appel a expiré : aucun compte rendu n’a été enregistré et la fiche a été rendue à la file.',
      {
        current: 'ended',
        allowedEvents: [],
        recovery: 'resume',
        callRecorded: outcome.callRecorded,
        queueCompleted: false,
      },
    );
  }

  if ('claimConflictCurrent' in outcome && outcome.claimConflictCurrent !== null) {
    throw new CallError(
      409,
      'claim_expired',
      'Le compte rendu a été enregistré, mais la fiche a été reprise par un autre agent : elle n’a pas été terminée.',
      {
        current: outcome.claimConflictCurrent,
        allowedEvents: ['claim'],
        recovery: 'claim',
        callRecorded: true,
        queueCompleted: false,
      },
    );
  }

  if (!outcome.replayed) {
    await emitEvent({
      kind: 'call.completed',
      contactIds: [outcome.session.contactId],
      summary: `Appel terminé « ${CALL_RESULT_LABELS[disposition] ?? disposition} » — session #${outcome.session.id} · ${outcome.session.durationSeconds ?? 0}s`,
      payload: {
        sessionId: outcome.session.id,
        callId: outcome.call.id,
        disposition,
        durationSeconds: outcome.session.durationSeconds,
        nextStep: outcome.session.nextStep,
        nextStepAt: outcome.session.nextStepAt,
        queueItemId: outcome.session.queueItemId,
        queueCompleted: outcome.queueCompleted,
        attemptNo: outcome.attemptNo,
      },
      dedupeKey: `call.completed:${outcome.session.id}`,
    });
  }

  const { claimConflictCurrent: _claimConflict, ...publicOutcome } = outcome as typeof outcome & {
    claimConflictCurrent?: QueueItemState | null;
  };
  return publicOutcome as EndSessionResult;
}

// ---------------------------------------------------------------------------
// CANCEL
// ---------------------------------------------------------------------------

/**
 * Annule une session sans compte rendu métier (fausse manip, numéro erroné
 * avant décrochage). La fiche de file est rendue à la file si elle l'était.
 * Rejouer `/cancel` sur une session terminée est idempotent.
 */
export async function cancelSession(
  actor: ScopedUser,
  sessionId: number,
  options: { reason?: string | null; now?: Date } = {},
): Promise<SessionActionResult> {
  const now = options.now ?? new Date();
  const reason = emptyToNull(options.reason);

  const result = await db.transaction(async (tx) => {
    const session = await lockSessionForUpdateInTx(tx, sessionId);
    if (!session) throw new CallError(404, 'session_not_found', 'Session introuvable');
    assertSessionOwner(actor, session);

    if (session.state !== 'ended' && await sessionExpiredNow(tx, sessionId)) {
      const expired = await expireSessionInTx(tx, session, now, actor.userId);
      return { session: expired ?? session, replayed: false, expired: true };
    }

    if (session.state === 'ended') return { session, replayed: true };
    if (!CANCELABLE_STATES.includes(session.state as CallSessionState)) {
      throw new CallError(
        409,
        'invalid_transition',
        `Transition invalide : ${session.state} → ended (annulation)`,
        { current: session.state, allowedEvents: [], recovery: 'resume' },
      );
    }

    const [updated] = await tx
      .update(callSessions)
      .set({
        state: 'ended',
        endedAt: now,
        endedReason: 'cancelled',
        durationSeconds: computeDurationSeconds(session.connectedAt, now),
        notes: reason ? (session.notes ? `${session.notes}\n${reason}` : reason) : session.notes,
        updatedAt: now,
      })
      .where(eq(callSessions.id, session.id))
      .returning();

    if (session.queueItemId !== null) {
      // Même règle que l'expiration : seule la session qui porte le claim
      // ACTIF peut rendre la fiche. Une session d'avant réaffectation ne doit
      // jamais libérer la prise en charge du nouvel agent.
      const [activeClaim] = await tx
        .select({ id: queueClaims.id })
        .from(queueClaims)
        .where(
          and(
            eq(queueClaims.queueItemId, session.queueItemId),
            isNull(queueClaims.releasedAt),
          ),
        )
        .for('update');
      if (activeClaim && session.claimId !== null && activeClaim.id === session.claimId) {
        await releaseQueueItemInTx(tx, {
          userId: session.userId ?? actor.userId,
          itemId: session.queueItemId,
          admin: isAdminActor(actor),
          reason: 'cancelled',
        });
      }
    }

    await appendCallSessionTransition(tx, {
      sessionId: session.id,
      from: session.state as CallSessionState,
      to: 'ended',
      event: 'cancel',
      actorUserId: actor.userId,
      reason: reason ?? 'cancelled',
      idempotencyKey: `session-cancel:${session.id}`,
      after: { endedReason: 'cancelled', queueItemId: session.queueItemId },
    });

    return { session: updated, replayed: false };
  });

  if (result.expired) {
    throw new CallError(
      409,
      'session_expired',
      'Cette session d’appel a expiré : elle a été clôturée et la fiche rendue à la file.',
      { current: 'ended', allowedEvents: [], recovery: 'resume' },
    );
  }

  return result;
}

// ---------------------------------------------------------------------------
// LECTURE
// ---------------------------------------------------------------------------

export async function getSession(actor: ScopedUser, sessionId: number): Promise<CallSession> {
  const session = await loadSession(sessionId);
  if (!session) throw new CallError(404, 'session_not_found', 'Session introuvable');
  assertSessionOwner(actor, session);
  return session;
}

export interface ListSessionsOptions {
  contactId?: number | null;
  userId?: number | null;
  limit?: number;
  offset?: number;
}

/**
 * Sessions visibles : les siennes pour un agent, toutes pour un admin (avec
 * filtre `userId` optionnel). Aucun `WHERE` optionnel ne peut élargir le
 * périmètre — le filtre d'acteur est toujours posé en premier.
 */
export async function listSessions(
  actor: ScopedUser,
  options: ListSessionsOptions = {},
): Promise<CallSession[]> {
  const conditions: SQL[] = [];
  if (!isAdminActor(actor)) {
    conditions.push(eq(callSessions.userId, actor.userId) as SQL);
  } else if (options.userId !== undefined && options.userId !== null) {
    conditions.push(eq(callSessions.userId, options.userId) as SQL);
  }
  if (options.contactId !== undefined && options.contactId !== null) {
    conditions.push(eq(callSessions.contactId, options.contactId) as SQL);
  }

  // `Number('abc')` vaut NaN : sans garde, `.limit(NaN)` faisait échouer la
  // requête en 500 au lieu de retomber sur les valeurs par défaut.
  const requestedLimit = Number(options.limit ?? 50);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 100)
    : 50;
  const requestedOffset = Number(options.offset ?? 0);
  const offset = Number.isFinite(requestedOffset)
    ? Math.max(0, Math.trunc(requestedOffset))
    : 0;

  return db
    .select()
    .from(callSessions)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(callSessions.startedAt), desc(callSessions.id))
    .limit(limit)
    .offset(offset);
}

// ---------------------------------------------------------------------------
// CADENCE — balayage 60 s
// ---------------------------------------------------------------------------

export interface CadenceScanResult {
  /** Relances effectivement remises en file. */
  requeued: number;
  /** Promesses de rappel en retard nouvellement signalées. */
  slaBreaches: number;
  withinWindow: boolean;
  items: Array<{
    sessionId: number;
    contactId: number;
    queueItemId: number;
    userId: number | null;
    disposition: CallDisposition;
  }>;
  sla: Array<{
    sessionId: number;
    contactId: number;
    userId: number | null;
    disposition: CallDisposition | null;
    /** `Date` avec node-postgres, chaîne murale avec PGlite. */
    nextStepAt: Date | string | null;
  }>;
  skipped: {
    maxAttempts: number;
    spacing: number;
    outsideWindow: number;
  };
}

interface RetryCandidate {
  sessionId: number;
  /** Compte rendu `calls` associé (même `client_ref`), null si historique incomplet. */
  callId: number | null;
  contactId: number;
  contactName: string | null;
  queueItemId: number;
  userId: number | null;
  disposition: CallDisposition;
  nextStep: string | null;
  nextStepAt: Date | string | null;
}

interface SlaCandidate {
  sessionId: number;
  /** Compte rendu `calls` associé (même `client_ref`), null si historique incomplet. */
  callId: number | null;
  contactId: number;
  contactName: string | null;
  userId: number | null;
  disposition: CallDisposition | null;
  nextStep: string | null;
  nextStepAt: Date | string | null;
}

/**
 * Un tick de cadence.
 *
 * 1. RELANCES : une session terminée dont la suite est due et dont la fiche de
 *    file est `done` est remise en `pending` pour l'agent. Garde-fous :
 *    plafond par prospect, espacement minimal, fenêtre d'appel. Le marqueur
 *    `retry_scheduled_at` rend le tick idempotent.
 * 2. SLA : toute promesse (`next_step_at`) dépassée au-delà de la grâce est
 *    marquée UNE fois et notifiée à son auteur. Ce balayage tourne même hors
 *    fenêtre : une alerte n'attend pas 8 h du matin.
 *
 * Aucune erreur unitaire ne fait échouer le tick : le worker suivant reprend.
 */
export async function runCadenceScan(
  options: { now?: Date; config?: Partial<CadenceConfig> } = {},
): Promise<CadenceScanResult> {
  const config = resolveCadenceConfig(options.config);
  const now = options.now ?? new Date();
  const withinWindow = isWithinCallingWindow(now, config);

  const result: CadenceScanResult = {
    requeued: 0,
    slaBreaches: 0,
    withinWindow,
    items: [],
    sla: [],
    skipped: { maxAttempts: 0, spacing: 0, outsideWindow: 0 },
  };

  if (!withinWindow) {
    result.skipped.outsideWindow = 1;
  } else {
    const retryCandidates = await executeRows<RetryCandidate>(
      db,
      sql`
        SELECT cs.id                AS "sessionId",
               cl.id                AS "callId",
               cs.contact_id        AS "contactId",
               COALESCE(c.contact_name, c.business_name) AS "contactName",
               cs.queue_item_id     AS "queueItemId",
               cs.user_id           AS "userId",
               cs.disposition       AS "disposition",
               cs.next_step         AS "nextStep",
               cs.next_step_at      AS "nextStepAt"
          FROM call_sessions cs
          JOIN queue_items qi ON qi.id = cs.queue_item_id
          JOIN contacts c ON c.id = cs.contact_id
          -- La notification est dédupliquée par APPEL (calls.id) et non par
          -- session : c'est l'identifiant que le commercial retrouve dans son
          -- historique. client_ref est partagé par les deux tables.
          LEFT JOIN calls cl
                 ON cl.client_ref = COALESCE(cs.client_ref, 'session:' || cs.id::text)
         WHERE cs.state = 'ended'
           AND cs.disposition IN ('pas_decroche', 'messagerie', 'a_rappeler')
           AND cs.next_step_at IS NOT NULL
           AND cs.next_step_at <= ${now}
           AND cs.retry_scheduled_at IS NULL
           AND qi.status = 'done'
         ORDER BY cs.next_step_at ASC
         LIMIT 200
      `,
    );

    const spacingMs = config.minSpacingMinutes * 60_000;

    for (const candidate of retryCandidates) {
      const [attemptRow] = await db
        .select({ value: count() })
        .from(calls)
        .where(eq(calls.contactId, candidate.contactId));
      const attempts = Number(attemptRow?.value ?? 0);

      if (attempts >= config.maxAttemptsPerContact) {
        // Marquer la session évite de recompter ce prospect à chaque tick.
        await db
          .update(callSessions)
          .set({ retryScheduledAt: now, updatedAt: now })
          .where(and(eq(callSessions.id, candidate.sessionId), isNull(callSessions.retryScheduledAt)));
        result.skipped.maxAttempts += 1;
        continue;
      }

      if (spacingMs > 0) {
        const [last] = await db
          .select({ lastAt: sql<Date | null>`MAX(${calls.date})` })
          .from(calls)
          .where(eq(calls.contactId, candidate.contactId));
        const lastMs = last?.lastAt ? new Date(last.lastAt).getTime() : 0;
        if (lastMs > 0 && now.getTime() - lastMs < spacingMs) {
          result.skipped.spacing += 1;
          continue;
        }
      }

      const claimed = await db.transaction(async (tx) => {
        // Verrou d'agrégat prospect AVANT de verrouiller la session puis
        // l'item : l'ancien ordre session -> item pouvait croiser le claim
        // item -> contact -> claim.
        await acquireContactAggregateLocksInTx(tx, candidate.contactId);
        const [marked] = await tx
          .update(callSessions)
          .set({ retryScheduledAt: now, updatedAt: now })
          .where(and(eq(callSessions.id, candidate.sessionId), isNull(callSessions.retryScheduledAt)))
          .returning({ id: callSessions.id });
        if (!marked) return false;

        // `done` est TERMINAL (SM3) : on ne rouvre jamais l'item. La relance
        // crée un NOUVEL item `pending` pour la même campagne/contact. L'index
        // unique partiel de 0056 (états actifs) autorise cette succession.
        const [source] = await tx
          .select()
          .from(queueItems)
          .where(and(eq(queueItems.id, candidate.queueItemId), eq(queueItems.status, 'done')))
          .for('update');
        if (!source) return false;

        const [maxRow] = await tx
          .select({ maxPosition: sql<number | null>`MAX(${queueItems.position})` })
          .from(queueItems)
          .where(eq(queueItems.campaignId, source.campaignId));

        const [created] = await tx
          .insert(queueItems)
          .values({
            campaignId: source.campaignId,
            contactId: source.contactId,
            assignedTo: candidate.userId,
            status: 'pending',
            priorityScore: source.priorityScore,
            position: Number(maxRow?.maxPosition ?? 0) + 1,
            attempts: source.attempts,
            dueAt: now,
            lastOutcome: candidate.disposition,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: queueItems.id });

        if (!created) return false;

        await auditQueueItemEvent(tx, {
          itemId: created.id,
          action: 'retry_created',
          actorUserId: candidate.userId,
          before: { previousItemId: source.id, previousStatus: 'done' },
          after: {
            status: 'pending',
            disposition: candidate.disposition,
            sessionId: candidate.sessionId,
          },
        });

        return true;
      });

      if (!claimed) continue;

      result.requeued += 1;
      result.items.push({
        sessionId: candidate.sessionId,
        contactId: candidate.contactId,
        queueItemId: candidate.queueItemId,
        userId: candidate.userId,
        disposition: candidate.disposition,
      });

      await emitEvent({
        kind: 'call.retry_scheduled',
        contactIds: [candidate.contactId],
        summary: `Relance reprogrammée (${CALL_RESULT_LABELS[candidate.disposition] ?? candidate.disposition}) — session #${candidate.sessionId}`,
        payload: {
          sessionId: candidate.sessionId,
          queueItemId: candidate.queueItemId,
          disposition: candidate.disposition,
          userId: candidate.userId,
        },
        dedupeKey: `call.retry_scheduled:${candidate.sessionId}`,
      });

      // La relance est DUE : l'agent doit le voir sans rouvrir son écran. La
      // clé inclut la date de rappel, car une même session peut être replanifiée
      // (nouvelle promesse) et doit alors produire une nouvelle notification.
      // `callId` (et non `sessionId`) est l'identifiant visible par l'agent ;
      // on retombe sur la session pour un historique sans ligne `calls`.
      if (candidate.userId !== null) {
        const retryAtIso = dbTimestampToIso(candidate.nextStepAt) ?? now.toISOString();
        const contactName = candidate.contactName ?? `Prospect #${candidate.contactId}`;
        const callKey = candidate.callId ?? candidate.sessionId;
        await notify({
          userId: candidate.userId,
          kind: 'call.callback_due',
          title: 'Relance à faire',
          body: candidate.nextStep ? `${contactName} — ${candidate.nextStep}` : contactName,
          link: '/phoning',
          severity: 'warn',
          dedupeKey: `callback:${callKey}:${retryAtIso}`,
        });
      }
    }
  }

  // --- SLA : même hors fenêtre d'appel --------------------------------------
  const graceMs = config.slaGraceMinutes * 60_000;
  const slaCutoff = new Date(now.getTime() - graceMs);
  const slaCandidates = await executeRows<SlaCandidate>(
    db,
    sql`
      SELECT cs.id            AS "sessionId",
             cl.id            AS "callId",
             cs.contact_id    AS "contactId",
             COALESCE(c.contact_name, c.business_name) AS "contactName",
             cs.user_id       AS "userId",
             cs.disposition   AS "disposition",
             cs.next_step     AS "nextStep",
             cs.next_step_at  AS "nextStepAt"
        FROM call_sessions cs
        JOIN contacts c ON c.id = cs.contact_id
        LEFT JOIN calls cl
               ON cl.client_ref = COALESCE(cs.client_ref, 'session:' || cs.id::text)
       WHERE cs.state = 'ended'
         AND cs.next_step_at IS NOT NULL
         AND cs.next_step_at < ${slaCutoff}
         AND cs.sla_breached_at IS NULL
         AND cs.disposition IN ('a_rappeler', 'interesse', 'rdv_obtenu')
       ORDER BY cs.next_step_at ASC
       LIMIT 200
    `,
  );

  for (const candidate of slaCandidates) {
    const [flagged] = await db
      .update(callSessions)
      .set({ slaBreachedAt: now, updatedAt: now })
      .where(and(eq(callSessions.id, candidate.sessionId), isNull(callSessions.slaBreachedAt)))
      .returning({ id: callSessions.id });
    if (!flagged) continue;

    result.slaBreaches += 1;
    result.sla.push(candidate);

    await emitEvent({
      kind: 'call.sla_breached',
      contactIds: [candidate.contactId],
      summary: `SLA de rappel dépassé — session #${candidate.sessionId} (${CALL_RESULT_LABELS[candidate.disposition ?? ''] ?? candidate.disposition ?? 'suite'})`,
      payload: {
        sessionId: candidate.sessionId,
        disposition: candidate.disposition,
        nextStepAt: candidate.nextStepAt,
        userId: candidate.userId,
      },
      dedupeKey: `call.sla_breached:${candidate.sessionId}`,
    });

    if (candidate.userId !== null) {
      const contactName = candidate.contactName ?? `Prospect #${candidate.contactId}`;
      const callKey = candidate.callId ?? candidate.sessionId;
      await notify({
        userId: candidate.userId,
        kind: 'call.sla_breached',
        title: 'SLA de relance dépassé',
        body: candidate.nextStep ? `${contactName} — ${candidate.nextStep}` : contactName,
        link: '/phoning',
        severity: 'critical',
        dedupeKey: `sla:${callKey}`,
      });
    }
  }

  return result;
}
