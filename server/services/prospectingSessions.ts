import { and, count, desc, eq, gt, gte, inArray, isNull, lte } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  callSessions,
  prospectingSessions,
  queueClaims,
  type ProspectingSkippedContact,
  type ProspectingSession,
} from '../db/schema.js';

/**
 * SESSION DE PROSPECTION — service serveur.
 *
 * Le client ne calcule ni la durée, ni les compteurs du débrief : tout est
 * dérivé des `call_sessions` terminées dans la fenêtre de la session. Un rejeu
 * réseau ne peut donc pas incrémenter deux fois un compteur, et un F5 ne perd
 * pas la session.
 */

export const DEFAULT_OBJECTIVE_CALLS = 15;
export const DEFAULT_OBJECTIVE_RDV = 2;
export const MAX_OBJECTIVE_CALLS = 500;
export const MAX_OBJECTIVE_RDV = 100;
/** Au-delà, une session ouverte sans appel est considérée comme abandonnée. */
export const STALE_SESSION_HOURS = 12;
export const MAX_SKIPPED_CONTACTS = 200;

export type ProspectingSessionStatus = 'active' | 'paused' | 'ended';
export type ProspectingQueueSource = 'queue' | 'portfolio' | 'mixed';

export interface ProspectingSessionStats {
  calls: number;
  connected: number;
  rdv: number;
  followUps: number;
  connectedRate: number;
  durationSeconds: number;
  remainingClaims: number;
}

export interface StartProspectingSessionInput {
  objectiveCalls?: number;
  objectiveRdv?: number;
  queueSource?: ProspectingQueueSource;
  campaignId?: number | null;
  language?: string | null;
}

export class ProspectingSessionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ProspectingSessionError';
  }
}

function clampObjective(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.trunc(value)));
}

function secondsBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 1_000));
}

/** Session ouverte de l'agent, ou `null`. Ferme au passage une session abandonnée. */
export async function getOpenProspectingSession(
  userId: number,
  now: Date = new Date(),
): Promise<ProspectingSession | null> {
  const [row] = await db
    .select()
    .from(prospectingSessions)
    .where(
      and(
        eq(prospectingSessions.userId, userId),
        inArray(prospectingSessions.status, ['active', 'paused']),
      ),
    )
    .limit(1);
  if (!row) return null;

  const ageMs = now.getTime() - row.startedAt.getTime();
  if (ageMs < STALE_SESSION_HOURS * 3_600_000) return row;

  // Un appel réellement en cours protège la session : on ne la clôture pas
  // sous les pieds d'un agent qui est au téléphone.
  const [activeCall] = await db
    .select({ id: callSessions.id })
    .from(callSessions)
    .where(
      and(
        eq(callSessions.userId, userId),
        inArray(callSessions.state, ['dialing', 'in_call', 'wrap_up']),
      ),
    )
    .limit(1);
  if (activeCall) return row;

  // Dernière activité connue : fin du dernier appel de la session, sinon le
  // démarrage. On ne fabrique pas une durée de 12 h dans le débrief.
  const [latestCall] = await db
    .select({ endedAt: callSessions.endedAt })
    .from(callSessions)
    .where(
      and(
        eq(callSessions.userId, userId),
        eq(callSessions.state, 'ended'),
        gte(callSessions.endedAt, row.startedAt),
      ),
    )
    .orderBy(desc(callSessions.endedAt))
    .limit(1);
  await db
    .update(prospectingSessions)
    .set({
      status: 'ended',
      endedAt: latestCall?.endedAt ?? row.startedAt,
      pausedAt: null,
      updatedAt: now,
    })
    .where(eq(prospectingSessions.id, row.id));
  return null;
}

/**
 * Démarre une session, ou renvoie la session ouverte existante.
 *
 * Idempotent : un double-clic sur « Démarrer » ou deux onglets ne créent pas
 * deux sessions. L'index partiel PostgreSQL reste la dernière barrière.
 */
export async function startProspectingSession(
  userId: number,
  input: StartProspectingSessionInput = {},
): Promise<{ session: ProspectingSession; replayed: boolean }> {
  const now = new Date();
  // Une session laissée ouverte depuis la veille ne doit pas être reprise
  // silencieusement : elle est clôturée avant d'en créer une nouvelle.
  const existing = await getOpenProspectingSession(userId, now);
  if (existing) return { session: existing, replayed: true };
  try {
    return await db.transaction(async (tx) => {
      const [open] = await tx
        .select()
        .from(prospectingSessions)
        .where(
          and(
            eq(prospectingSessions.userId, userId),
            inArray(prospectingSessions.status, ['active', 'paused']),
          ),
        )
        .for('update');
      if (open) return { session: open, replayed: true };

      const [created] = await tx
        .insert(prospectingSessions)
        .values({
          userId,
          status: 'active',
          objectiveCalls: clampObjective(
            input.objectiveCalls,
            DEFAULT_OBJECTIVE_CALLS,
            MAX_OBJECTIVE_CALLS,
          ),
          objectiveRdv: clampObjective(input.objectiveRdv, DEFAULT_OBJECTIVE_RDV, MAX_OBJECTIVE_RDV),
          queueSource: input.queueSource ?? 'queue',
          campaignId: input.campaignId ?? null,
          language: input.language ?? null,
          startedAt: now,
          updatedAt: now,
        })
        .returning();
      return { session: created, replayed: false };
    });
  } catch (error) {
    // Course entre deux onglets : l'index partiel a refusé la seconde insertion.
    if ((error as { code?: string })?.code === '23505') {
      const open = await getOpenProspectingSession(userId);
      if (open) return { session: open, replayed: true };
    }
    throw error;
  }
}

async function loadOwnedSession(userId: number, sessionId: number): Promise<ProspectingSession> {
  const [session] = await db
    .select()
    .from(prospectingSessions)
    .where(and(eq(prospectingSessions.id, sessionId), eq(prospectingSessions.userId, userId)));
  if (!session) {
    throw new ProspectingSessionError(404, 'session_not_found', 'Session de prospection introuvable');
  }
  return session;
}

/**
 * Ajuste les objectifs d'une session ouverte. Le changement est refusé après
 * la fin : le débrief doit rester stable.
 */
export async function updateProspectingObjectives(
  userId: number,
  sessionId: number,
  input: { objectiveCalls: number; objectiveRdv: number },
): Promise<ProspectingSession> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(prospectingSessions)
      .where(and(eq(prospectingSessions.id, sessionId), eq(prospectingSessions.userId, userId)))
      .for('update');
    if (!session) {
      throw new ProspectingSessionError(404, 'session_not_found', 'Session de prospection introuvable');
    }
    if (session.status === 'ended') {
      throw new ProspectingSessionError(409, 'session_ended', 'Cette session est déjà terminée');
    }
    const now = new Date();
    const [updated] = await tx
      .update(prospectingSessions)
      .set({
        objectiveCalls: clampObjective(
          input.objectiveCalls,
          session.objectiveCalls,
          MAX_OBJECTIVE_CALLS,
        ),
        objectiveRdv: clampObjective(
          input.objectiveRdv,
          session.objectiveRdv,
          MAX_OBJECTIVE_RDV,
        ),
        updatedAt: now,
      })
      .where(eq(prospectingSessions.id, session.id))
      .returning();
    return updated;
  });
}

/**
 * Mémorise une fiche écartée automatiquement. Idempotent par contact : un
 * double appel réseau ne duplique pas l'entrée. La liste est bornée pour
 * qu'une session pathologique ne fasse pas grossir le JSON indéfiniment.
 */
export async function recordProspectingSkip(
  userId: number,
  sessionId: number,
  contactId: number,
  reason: 'dnc' | 'missing_phone',
): Promise<ProspectingSession> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(prospectingSessions)
      .where(and(eq(prospectingSessions.id, sessionId), eq(prospectingSessions.userId, userId)))
      .for('update');
    if (!session) {
      throw new ProspectingSessionError(404, 'session_not_found', 'Session de prospection introuvable');
    }
    if (session.status === 'ended') {
      throw new ProspectingSessionError(409, 'session_ended', 'Cette session est déjà terminée');
    }
    if (session.skippedContacts.some((skip) => skip.contactId === contactId)) return session;

    const next: ProspectingSkippedContact[] = [
      ...session.skippedContacts,
      { contactId, reason, skippedAt: new Date().toISOString() },
    ].slice(-MAX_SKIPPED_CONTACTS);
    const [updated] = await tx
      .update(prospectingSessions)
      .set({ skippedContacts: next, updatedAt: new Date() })
      .where(eq(prospectingSessions.id, session.id))
      .returning();
    return updated;
  });
}

/** Historique personnel des sessions terminées, du plus récent au plus ancien. */
export async function listProspectingSessionHistory(
  userId: number,
  limit = 20,
): Promise<Array<{
  session: ProspectingSession;
  stats: ProspectingSessionStats;
  coaching: string[];
}>> {
  const capped = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
  const rows = await db
    .select()
    .from(prospectingSessions)
    .where(
      and(
        eq(prospectingSessions.userId, userId),
        eq(prospectingSessions.status, 'ended'),
      ),
    )
    .orderBy(desc(prospectingSessions.endedAt))
    .limit(capped);

  return Promise.all(
    rows.map(async (session) => {
      const stats = await getProspectingSessionStats(session);
      return { session, stats, coaching: coachingAxes(stats) };
    }),
  );
}

/** Derniers objectifs choisis, pour préremplir la prochaine session. */
export async function getLastProspectingObjectives(
  userId: number,
): Promise<{ objectiveCalls: number; objectiveRdv: number } | null> {
  const [row] = await db
    .select({
      objectiveCalls: prospectingSessions.objectiveCalls,
      objectiveRdv: prospectingSessions.objectiveRdv,
    })
    .from(prospectingSessions)
    .where(
      and(
        eq(prospectingSessions.userId, userId),
        eq(prospectingSessions.status, 'ended'),
      ),
    )
    .orderBy(desc(prospectingSessions.endedAt))
    .limit(1);
  return row ?? null;
}

export async function pauseProspectingSession(
  userId: number,
  sessionId: number,
): Promise<{ session: ProspectingSession; replayed: boolean }> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(prospectingSessions)
      .where(and(eq(prospectingSessions.id, sessionId), eq(prospectingSessions.userId, userId)))
      .for('update');
    if (!session) {
      throw new ProspectingSessionError(404, 'session_not_found', 'Session de prospection introuvable');
    }
    if (session.status === 'ended') {
      throw new ProspectingSessionError(409, 'session_ended', 'Cette session est déjà terminée');
    }
    if (session.status === 'paused') return { session, replayed: true };

    const now = new Date();
    const [updated] = await tx
      .update(prospectingSessions)
      .set({ status: 'paused', pausedAt: now, updatedAt: now })
      .where(eq(prospectingSessions.id, session.id))
      .returning();
    return { session: updated, replayed: false };
  });
}

export async function resumeProspectingSession(
  userId: number,
  sessionId: number,
): Promise<{ session: ProspectingSession; replayed: boolean }> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(prospectingSessions)
      .where(and(eq(prospectingSessions.id, sessionId), eq(prospectingSessions.userId, userId)))
      .for('update');
    if (!session) {
      throw new ProspectingSessionError(404, 'session_not_found', 'Session de prospection introuvable');
    }
    if (session.status === 'ended') {
      throw new ProspectingSessionError(409, 'session_ended', 'Cette session est déjà terminée');
    }
    if (session.status === 'active') return { session, replayed: true };

    const now = new Date();
    const extra = session.pausedAt ? secondsBetween(session.pausedAt, now) : 0;
    const [updated] = await tx
      .update(prospectingSessions)
      .set({
        status: 'active',
        pausedAt: null,
        pausedSeconds: session.pausedSeconds + extra,
        updatedAt: now,
      })
      .where(eq(prospectingSessions.id, session.id))
      .returning();
    return { session: updated, replayed: false };
  });
}

export async function endProspectingSession(
  userId: number,
  sessionId: number,
): Promise<{ session: ProspectingSession; replayed: boolean }> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(prospectingSessions)
      .where(and(eq(prospectingSessions.id, sessionId), eq(prospectingSessions.userId, userId)))
      .for('update');
    if (!session) {
      throw new ProspectingSessionError(404, 'session_not_found', 'Session de prospection introuvable');
    }
    if (session.status === 'ended') return { session, replayed: true };

    const now = new Date();
    const extra = session.status === 'paused' && session.pausedAt
      ? secondsBetween(session.pausedAt, now)
      : 0;
    const [updated] = await tx
      .update(prospectingSessions)
      .set({
        status: 'ended',
        endedAt: now,
        pausedAt: null,
        pausedSeconds: session.pausedSeconds + extra,
        updatedAt: now,
      })
      .where(eq(prospectingSessions.id, session.id))
      .returning();
    return { session: updated, replayed: false };
  });
}

/**
 * Compteurs de la session, calculés depuis les sessions d'appel TERMINÉES.
 *
 * `durationSeconds` exclut les pauses déjà cumulées et, si la session est en
 * pause maintenant, la pause en cours. Le débrief d'une session terminée est
 * donc stable.
 */
export async function getProspectingSessionStats(
  session: ProspectingSession,
  now: Date = new Date(),
): Promise<ProspectingSessionStats> {
  const end = session.endedAt ?? now;
  const rows = await db
    .select({
      connectedAt: callSessions.connectedAt,
      disposition: callSessions.disposition,
      nextStep: callSessions.nextStep,
    })
    .from(callSessions)
    .where(
      and(
        eq(callSessions.userId, session.userId),
        eq(callSessions.state, 'ended'),
        gte(callSessions.endedAt, session.startedAt),
        lte(callSessions.endedAt, end),
      ),
    );

  const calls = rows.length;
  const connected = rows.filter((row) => row.connectedAt !== null).length;
  const rdv = rows.filter((row) => row.disposition === 'rdv_obtenu').length;
  const followUps = rows.filter(
    (row) => row.nextStep !== null && !row.nextStep.startsWith('Pas de relance'),
  ).length;

  const [claims] = await db
    .select({ value: count() })
    .from(queueClaims)
    .where(
      and(
        eq(queueClaims.userId, session.userId),
        isNull(queueClaims.releasedAt),
        gt(queueClaims.expiresAt, now),
      ),
    );

  const pausedExtra =
    session.status === 'paused' && session.pausedAt
      ? secondsBetween(session.pausedAt, now)
      : 0;
  const durationSeconds = Math.max(
    0,
    secondsBetween(session.startedAt, end) - session.pausedSeconds - pausedExtra,
  );

  return {
    calls,
    connected,
    rdv,
    followUps,
    connectedRate: calls > 0 ? connected / calls : 0,
    durationSeconds,
    remainingClaims: Number(claims?.value ?? 0),
  };
}

/**
 * Axes de coaching dérivés des dispositions, pas d'un score opaque.
 * Toujours 2 à 3 phrases : un débrief sans axe n'aide pas l'agent.
 */
export function coachingAxes(stats: ProspectingSessionStats): string[] {
  const axes: string[] = [];

  if (stats.calls === 0) {
    axes.push('Aucun appel terminé sur cette session : vérifiez que chaque conversation se clôt par un compte rendu.');
  } else if (stats.connectedRate < 0.25) {
    axes.push('Taux de décroché faible : variez les créneaux et vérifiez les numéros avant de relancer.');
  } else {
    axes.push('Taux de décroché correct : gardez le même créneau pour vos prochaines séries.');
  }

  if (stats.connected >= 3 && stats.rdv === 0) {
    axes.push('Des conversations sans rendez-vous : qualifiez la douleur et proposez un créneau ferme avant de raccrocher.');
  } else if (stats.rdv > 0) {
    axes.push('Au moins un rendez-vous obtenu : rejouez la même ouverture sur les prochaines fiches.');
  }

  if (stats.connected > 0 && stats.followUps < stats.connected) {
    axes.push('Toutes les conversations n’ont pas de suite : notez systématiquement la prochaine action.');
  } else if (stats.connected === 0) {
    axes.push('Aucune conversation qualifiée : vérifiez la qualité des numéros et l’heure des appels.');
  } else {
    axes.push('Les suites sont renseignées : le travail de relance reste exploitable par toute l’équipe.');
  }

  return axes.slice(0, 3);
}

export async function getProspectingSessionDebrief(
  userId: number,
  sessionId: number,
): Promise<{
  session: ProspectingSession;
  stats: ProspectingSessionStats;
  coaching: string[];
}> {
  const session = await loadOwnedSession(userId, sessionId);
  if (session.status !== 'ended') {
    throw new ProspectingSessionError(
      409,
      'session_not_ended',
      'Le débrief est disponible après la fin de la session',
    );
  }
  const stats = await getProspectingSessionStats(session);
  return { session, stats, coaching: coachingAxes(stats) };
}
