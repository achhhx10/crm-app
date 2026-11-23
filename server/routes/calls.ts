import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { calls, contacts } from '../db/schema.js';
import { eq, desc, sql, and, count } from 'drizzle-orm';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { trainingGateMiddleware } from '../middleware/trainingGate.js';
import { onboardingGateMiddleware } from '../middleware/onboardingGate.js';
import { validate } from '../middleware/validate.js';
import { resolveRange } from '../utils/dateRange.js';
import { parseId } from '../utils/paramId.js';
import { emitEvent, CALL_RESULT_LABELS } from '../utils/events.js';
import { completeOnboardingStep } from '../services/onboarding.js';
import {
  canWriteContact,
  CONTACT_WRITE_REFUSALS,
  type ContactWriteBlock,
} from '../utils/ownership.js';
import {
  CallError,
  cancelSession,
  connectSession,
  endSession,
  getSession,
  listSessions,
  startSession,
} from '../services/calls.js';
import { CALL_MACHINE_MANIFEST } from '../domain/call.machine.js';
import { checkCallQuotaInTx } from '../services/queue.js';
import { projectContact } from '../middleware/fieldPolicy.js';
import { CALL_DISPOSITIONS } from '../db/schema.js';
import { getFollowUpSummary } from '../services/followUps.js';

// `decroche` reste accepté sur l'historique mobile (0004) mais n'est pas une
// disposition de fin de session P1.2. Fermer l'enum ici évite qu'une valeur
// libre n'atteigne le CHECK PostgreSQL et ne ressorte en 500.
const CALL_RESULT_VALUES = [...CALL_DISPOSITIONS, 'decroche'] as const;

const callSchema = z.object({
  // clientRef : UUID généré sur le terrain. Hors-ligne, le même envoi peut être
  // rejoué après reconnexion : la clé unique absorbe le doublon.
  clientRef: z.string().max(64).optional().nullable(),
  contactId: z.number().int().positive(),
  duration: z.number().int().positive().optional().nullable(),
  result: z.enum(CALL_RESULT_VALUES),
  objection: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  nextStep: z.string().optional().nullable(),
  nextStepAt: z.string().datetime({ offset: true }).optional().nullable()
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional().nullable(),
  nextStepMode: z.enum(['date', 'later', 'none']).optional().nullable(),
  nextStepReason: z.string().max(500).optional().nullable(),
});

const router = Router();

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin';
}

/**
 * P1.5 — lit `?userId=` sur une route de lecture d'appels.
 *
 * - absent : pas de filtre explicite (l'agent reste scopé par son propre
 *   userId plus bas, l'admin voit tout) ;
 * - présent et valide : l'admin peut cibler un agent, un agent ne peut cibler
 *   que lui-même (403 sinon) ;
 * - illisible : 400.
 *
 * Retourne `null` quand une réponse a déjà été envoyée.
 */
function parseUserFilter(req: AuthRequest, res: Response): number | undefined | null {
  const raw = req.query.userId;
  if (raw === undefined || raw === '') return undefined;

  const id = parseId(raw);
  if (id === null) {
    res.status(400).json({ error: 'userId invalide' });
    return null;
  }
  if (!isAdmin(req) && id !== req.user!.userId) {
    res.status(403).json({ error: 'Accès interdit' });
    return null;
  }
  return id;
}

// ---------------------------------------------------------------------------
// SESSIONS D'APPEL (P1.2)
// ---------------------------------------------------------------------------
//
// Le poste d'appel enchaîne start → connect → end (ou cancel). Les routes ne
// décident d'aucune transition : `services/calls.ts` est le seul juge, et la
// base porte les invariants (taxonomie fermée, une session active par
// prospect, idempotence client_ref). Ici on ne fait que traduire HTTP.

const sessionActor = (req: AuthRequest) => ({
  userId: req.user!.userId,
  role: req.user!.role,
});

/**
 * P1.5 — projection du contact renvoyé par `POST /sessions/start`.
 *
 * `startSession` rend le contact tel que le service l'a lu : `{id,
 * businessName}` sur le chemin de rejeu, et la ligne de contrôle (`assignedTo`,
 * `archivedAt`, `dnc`) sur le chemin nominal. Un agent n'a pas à recevoir
 * `archivedAt`, et la réponse ne doit pas dépendre des colonnes que le service
 * a chargées par hasard. On relit donc la fiche et on applique la MÊME liste
 * blanche que `/contacts`, `/queue/mine`, `/queue/next` et `/queue/:id/claim`.
 *
 * L'admin garde exactement la forme historique : la projection ne le concerne
 * pas, et il dispose déjà de la fiche complète sur `/api/contacts`.
 */
async function sessionContactFor(
  req: AuthRequest,
  contact: { id: number; businessName: string | null },
): Promise<unknown> {
  if (isAdmin(req)) return contact;
  const [row] = await db.select().from(contacts).where(eq(contacts.id, contact.id)).limit(1);
  return projectContact((row ?? contact) as unknown as Record<string, unknown>, req.user);
}

function sendCallError(res: Response, error: unknown): void {
  if (error instanceof CallError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details.current !== undefined ? { current: error.details.current } : {}),
      ...(error.details.allowedEvents !== undefined
        ? { allowedEvents: [...error.details.allowedEvents] }
        : {}),
      ...(error.details.recovery !== undefined ? { recovery: error.details.recovery } : {}),
      ...(error.details.sessionId !== undefined ? { sessionId: error.details.sessionId } : {}),
      ...(error.details.callRecorded !== undefined
        ? { callRecorded: error.details.callRecorded }
        : {}),
      ...(error.details.queueCompleted !== undefined
        ? { queueCompleted: error.details.queueCompleted }
        : {}),
      ...(error.details.lateCompletion !== undefined
        ? { lateCompletion: error.details.lateCompletion }
        : {}),
    });
    return;
  }
  console.error('[calls] erreur session inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

/** Enveloppe async : une rejection devient une réponse, jamais un crash. */
function handleSession(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => sendCallError(res, error));
  };
}

function parseNextStepAt(value: string | null | undefined): Date | null {
  if (value === undefined || value === null || value === '') return null;
  // Même convention que POST /api/calls : une date nue est une journée entière,
  // pas minuit UTC (sinon « dû aujourd'hui » ne couvre que les premières
  // secondes de la journée suisse).
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T09:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new CallError(400, 'invalid_date', 'nextStepAt invalide');
  }
  return date;
}

const startSessionSchema = z
  .object({
    contactId: z.number().int().positive().optional().nullable(),
    queueItemId: z.number().int().positive().optional().nullable(),
    campaignId: z.number().int().positive().optional().nullable(),
    clientRef: z.string().max(64).optional().nullable(),
  })
  .refine((value) => Boolean(value.contactId ?? value.queueItemId), {
    message: 'contactId ou queueItemId requis',
  });

const endSessionSchema = z.object({
  // Enum fermé : la couche HTTP refuse déjà toute valeur hors taxonomie ; le
  // service revalide pour les appels directs (mobile, scripts, tests).
  disposition: z.enum(CALL_DISPOSITIONS),
  objection: z.string().max(4_000).optional().nullable(),
  notes: z.string().max(20_000).optional().nullable(),
  nextStep: z.string().max(500).optional().nullable(),
  nextStepAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .nullable()
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
    .optional()
    .nullable(),
  // V2 E2.4 — la DÉCISION de prochaine action. Elle est OBLIGATOIRE pour le
  // poste d'appel : c'est ce qui rend impossible de terminer un appel sans
  // suite. « Pas de relance » reste possible, mais elle se déclare ET se
  // justifie (`nextStepReason`).
  nextStepMode: z.enum(['date', 'later', 'none']).optional().nullable(),
  nextStepReason: z.string().max(500).optional().nullable(),
});

router.post(
  '/sessions/start',
  authMiddleware,
  // GATE DE FORMATION : sans certification N1, aucune session d'appel n'est
  // ouverte. Le contrôle est posé AVANT la validation et AVANT `startSession`,
  // donc un refus ne crée aucune ligne `call_sessions`, ne touche aucun
  // ownership et ne consomme aucun quota. La réponse est un 403 structuré
  // (`training_required`) : le cockpit affiche « Formation requise » et propose
  // de reprendre le parcours, au lieu d'une erreur serveur.
  trainingGateMiddleware(),
  onboardingGateMiddleware(),
  validate(startSessionSchema),
  handleSession(async (req, res) => {
    const body = req.body as z.infer<typeof startSessionSchema>;
    const result = await startSession(sessionActor(req), {
      contactId: body.contactId ?? null,
      queueItemId: body.queueItemId ?? null,
      campaignId: body.campaignId ?? null,
      clientRef: body.clientRef ?? null,
    });
    // VALIDATION AUTOMATIQUE — le premier appel réel prouve la maîtrise du
    // poste, même si l'agent a sauté la démonstration. Idempotent et sans
    // effet sur la réponse : un échec du journal ne bloque jamais l'appel.
    if (req.user!.role === 'agent') {
      void completeOnboardingStep(req.user!.userId, 'phoning', 'auto_server', {
        sessionId: result.session.id,
        real: true,
      }).catch(() => undefined);
    }
    res.status(result.replayed ? 200 : 201).json({
      session: result.session,
      // P1.5 — jamais la ligne brute : le contact de la session suit la
      // projection agent (téléphone et nom utiles à l'appel uniquement).
      contact: await sessionContactFor(req, result.contact),
      replayed: result.replayed,
    });
  }),
);

router.post(
  '/sessions/:id/connect',
  authMiddleware,
  handleSession(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new CallError(404, 'session_not_found', 'Session introuvable');
    const result = await connectSession(sessionActor(req), id);
    res.json({ session: result.session, replayed: result.replayed });
  }),
);

router.post(
  '/sessions/:id/end',
  authMiddleware,
  validate(endSessionSchema),
  handleSession(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new CallError(404, 'session_not_found', 'Session introuvable');
    const body = req.body as z.infer<typeof endSessionSchema>;
    // V2 E2.4 — aucun appel ne se termine SANS décision de prochaine action.
    // Le refus est explicite et la session reste active : l'agent peut
    // corriger son compte rendu sans perdre la conversation.
    if (!body.nextStepMode) {
      throw new CallError(
        400,
        'next_step_mode_required',
        'Choisissez une prochaine action : relancer à une date, relancer plus tard, ou pas de relance justifiée.',
      );
    }
    const result = await endSession(sessionActor(req), id, {
      disposition: body.disposition,
      objection: body.objection ?? null,
      notes: body.notes ?? null,
      nextStep: body.nextStep ?? null,
      nextStepAt: parseNextStepAt(body.nextStepAt),
      nextStepMode: body.nextStepMode,
      nextStepReason: body.nextStepReason ?? null,
      admin: isAdmin(req),
    });
    if (req.user!.role === 'agent') {
      void completeOnboardingStep(req.user!.userId, 'phoning-report', 'auto_server', {
        sessionId: id,
        disposition: body.disposition,
        real: true,
      }).catch(() => undefined);
    }
    res.json(result);
  }),
);

router.post(
  '/sessions/:id/cancel',
  authMiddleware,
  handleSession(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new CallError(404, 'session_not_found', 'Session introuvable');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : null;
    const result = await cancelSession(sessionActor(req), id, { reason });
    res.json({ session: result.session, replayed: result.replayed });
  }),
);

router.get(
  '/sessions',
  authMiddleware,
  handleSession(async (req, res) => {
    const contactId = req.query.contactId === undefined ? null : parseId(req.query.contactId);
    if (req.query.contactId !== undefined && contactId === null) {
      throw new CallError(400, 'invalid_contact', 'contactId invalide');
    }
    // P1.5 — même règle que GET /api/calls : un agent ne peut pas demander
    // les sessions d'un pair (403), l'admin peut filtrer sur un agent.
    const userId = parseUserFilter(req, res);
    if (userId === null) return;
    const sessions = await listSessions(sessionActor(req), {
      contactId,
      userId,
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
      offset: req.query.offset === undefined ? undefined : Number(req.query.offset),
    });
    // P1.5 — `listSessions` ne joint AUCUN objet contact : la session ne porte
    // que `contactId`, il n'y a donc rien à projeter ici. Le seul contact
    // embarqué dans une réponse de session est celui de `/sessions/start`,
    // projeté juste au-dessus.
    res.json({ sessions });
  }),
);

router.get(
  '/sessions/machine',
  authMiddleware,
  handleSession(async (_req, res) => {
    res.json({ machine: CALL_MACHINE_MANIFEST });
  }),
);

router.get(
  '/sessions/:id',
  authMiddleware,
  handleSession(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new CallError(404, 'session_not_found', 'Session introuvable');
    res.json({ session: await getSession(sessionActor(req), id) });
  }),
);

// `CALL_SESSION_STATES` (domaine) reste la référence d'affichage côté clients ;
// aucune décision de route ne s'appuie sur une copie locale de la liste.

router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, followUp } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    // P1.5 — `?userId=` : l'admin peut consulter un agent, un agent ne peut
    // consulter que lui-même. Sans paramètre, un agent reste scopé à son
    // userId et l'admin voit l'ensemble.
    const requestedUserId = parseUserFilter(req, res);
    if (requestedUserId === null) return;

    const conditions = [];

    if (requestedUserId !== undefined) {
      conditions.push(eq(calls.userId, requestedUserId));
    } else if (!isAdmin(req)) {
      conditions.push(eq(calls.userId, req.user!.userId));
    }

    if (contactId && typeof contactId === 'string') {
      conditions.push(eq(calls.contactId, Number(contactId)));
    }

    // followUp=true -> only calls that scheduled a callback, due or overdue first.
    if (followUp === 'true') {
      conditions.push(sql`${calls.nextStepAt} IS NOT NULL AND ${calls.nextStepAt} <= NOW()`);
    }

    const allCalls = await db
      .select({
        id: calls.id,
        contactId: calls.contactId,
        userId: calls.userId,
        date: calls.date,
        duration: calls.duration,
        result: calls.result,
        objection: calls.objection,
        notes: calls.notes,
        nextStep: calls.nextStep,
        nextStepAt: calls.nextStepAt,
        // Joined so the UI can label each row instead of showing "Sans contact".
        businessName: contacts.businessName,
        contactCity: contacts.city,
        contactPhone: contacts.phone,
      })
      .from(calls)
      .leftJoin(contacts, eq(calls.contactId, contacts.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(calls.date))
      .limit(limit)
      .offset(offset);

    // Drizzle queries are immutable: `.where()` returns a new query and leaves
    // the original untouched, so the filtered query must be used explicitly or
    // the filters silently vanish from the pagination total.
    const base = db.select({ value: count() }).from(calls);
    const totalQuery = conditions.length > 0 ? base.where(and(...conditions)) : base;
    const total = (await totalQuery)[0]?.value ?? 0;

    res.json({ calls: allCalls, total });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/contact/:contactId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const contactId = parseId(req.params.contactId);
    if (contactId === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    const conditions = [eq(calls.contactId, contactId)];
    if (!isAdmin(req)) {
      conditions.push(eq(calls.userId, req.user!.userId));
    }
    const contactCalls = await db
      .select({
        id: calls.id,
        contactId: calls.contactId,
        userId: calls.userId,
        date: calls.date,
        duration: calls.duration,
        result: calls.result,
        objection: calls.objection,
        notes: calls.notes,
        nextStep: calls.nextStep,
        nextStepAt: calls.nextStepAt,
        businessName: contacts.businessName,
      })
      .from(calls)
      .leftJoin(contacts, eq(calls.contactId, contacts.id))
      .where(and(...conditions))
      .orderBy(desc(calls.date));
    res.json(contactCalls);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    // Explicit window instead of a rolling 30 days presented as "ce mois".
    const range = resolveRange(req.query as Record<string, unknown>);
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const userFilter = isAdmin(req) ? sql`1=1` : eq(calls.userId, req.user!.userId);
    const inRange = sql`${calls.date} >= ${range.from} AND ${calls.date} <= ${range.to}`;

    const totalCalls = (await db.select({ value: count() }).from(calls)
      .where(and(userFilter, inRange)))[0]?.value ?? 0;
    const callsToday = (await db.select({ value: count() }).from(calls)
      .where(and(userFilter, sql`${calls.date} >= ${startOfDay}`)))[0]?.value ?? 0;

    // 'refus', 'a_rappeler' and 'numero_invalide' are not a conversation :
    // counting them as answered inflated the connection rate depending on the
    // device used (web vs mobile) or on a bad phone number.
    const answeredCalls = (await db.select({ value: count() }).from(calls)
      .where(and(userFilter, inRange, sql`${calls.result} NOT IN ('pas_decroche','messagerie','refus','a_rappeler','numero_invalide')`)))[0]?.value ?? 0;

    const rdvObtained = (await db.select({ value: count() }).from(calls)
      .where(and(userFilter, inRange, eq(calls.result, 'rdv_obtenu'))))[0]?.value ?? 0;

    res.json({
      range,
      total: totalCalls,
      today: callsToday,
      answered: answeredCalls,
      rdvObtained,
      connectionRate: totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 100) : 0,
    });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Relances dues — DÉFINITION UNIQUE (`services/followUps.ts`).
 *
 * `GET /api/calls/due` et son compteur `GET /api/calls/due-count` ne
 * réécrivent plus la règle : ils sérialisent `getFollowUpSummary(userId)`.
 * Le badge de la barre latérale et l'écran « Relances & suivi » lisent donc
 * exactement le même total que le KPI `dueFollowUps` et que `me.tracking`.
 *
 * PÉRIMÈTRE : `req.user.userId`, admin compris — « mes relances », comme
 * `/api/me/*`. La vue d'équipe de l'admin vit dans la supervision.
 */
router.get('/due', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const summary = await getFollowUpSummary(req.user!.userId, { limit: 200 });
    res.json({
      ...summary,
      // Compat : `due` était le nombre de lignes renvoyées. Il vaut désormais
      // le total de la définition unique (qui peut dépasser la liste plafonnée).
      due: summary.total,
    });
  } catch (error) {
    console.error('Due follow-ups error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Badge counter for the sidebar: same source, same total. */
router.get('/due-count', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const summary = await getFollowUpSummary(req.user!.userId, { limit: 0 });
    res.json({
      total: summary.total,
      overdue: summary.overdue,
      today: summary.today,
      definition: summary.definition,
    });
  } catch (error) {
    console.error('Due follow-up count error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * REPORTER UNE RELANCE — « demain » / « +3 j » depuis la worklist.
 *
 * `:id` est l'identifiant de l'appel porteur (celui que renvoie la liste).
 * La date est recalée à 09:00 (Zurich) sur le jour visé : une relance « de
 * demain » doit être visible toute la journée de demain, pas à minuit UTC.
 * Seul le dernier appel du prospect peut être repoussé : repousser un appel
 * ancien ne changerait rien à la relance affichée.
 */
const postponeFollowUpSchema = z.object({
  days: z.number().int().min(1).max(30),
});

router.post('/follow-ups/:id/postpone', authMiddleware, validate(postponeFollowUpSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Relance introuvable' });
      return;
    }
    const { days } = req.body as z.infer<typeof postponeFollowUpSchema>;
    const userId = req.user!.userId;

    const updateResult = (await db.execute(sql`
      UPDATE calls AS c
      SET next_step_at = (
        (
          (date_trunc('day', now() AT TIME ZONE 'Europe/Zurich') + (${days}::int * interval '1 day') + interval '9 hours')
          AT TIME ZONE 'Europe/Zurich'
        ) AT TIME ZONE 'UTC'
      )
      WHERE c.id = ${id}
        AND c.user_id = ${userId}
        AND c.next_step_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM calls newer
          WHERE newer.contact_id = c.contact_id
            AND newer.next_step_at IS NOT NULL
            AND (newer.date > c.date OR (newer.date = c.date AND newer.id > c.id))
        )
      RETURNING c.id, c.next_step_at AS "nextStepAt"
    `)) as unknown as { rows?: any[] };

    const updated = updateResult.rows?.[0];
    if (!updated) {
      // Distinguer « pas à moi / inexistante » (404, pas de fuite) de
      // « ce n'est plus le dernier appel » (409, la worklist est périmée).
      const ownResult = (await db.execute(sql`
        SELECT id FROM calls WHERE id = ${id} AND user_id = ${userId}
      `)) as unknown as { rows?: any[] };
      if (!ownResult.rows?.[0]) {
        res.status(404).json({ error: 'Relance introuvable' });
        return;
      }
      res.status(409).json({
        error: 'Relance périmée : un appel plus récent existe déjà pour ce prospect',
        code: 'stale_follow_up',
      });
      return;
    }

    if (req.user!.role === 'agent') {
      void completeOnboardingStep(userId, 'followups', 'auto_server', {
        callId: Number(updated.id),
        days,
      }).catch(() => undefined);
    }
    res.json({ id: Number(updated.id), nextStepAt: updated.nextStepAt, days });
  } catch (error) {
    console.error('Postpone follow-up error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

type ReplayHit = { row: typeof calls.$inferSelect; foreign: boolean };

/** Appel déjà en base pour ce clientRef, et à quel commercial il appartient. */
async function findReplay(clientRef: string, userId: number): Promise<ReplayHit | null> {
  const row = (await db.select().from(calls).where(eq(calls.clientRef, clientRef)))[0];
  return row ? { row, foreign: row.userId !== userId } : null;
}

/**
 * Réponse du chemin « rejeu ».
 * - 200 + la ligne existante quand l'appel est bien à ce commercial : le rep
 *   reçoit exactement ce qu'il a déjà envoyé, la file marque « sent ».
 * - 409 quand le clientRef appartient à un AUTRE commercial. Renvoyer la ligne
 *   ferait récupérer au B les notes du A, et la file client marquerait « sent »
 *   un appel jamais écrit pour lui (perte silencieuse) : refus explicite +
 *   trace serveur, pour que la collision reste diagnosable.
 */
function answerReplay(res: Response, hit: ReplayHit, userId: number): void {
  if (!hit.foreign) {
    res.json(hit.row);
    return;
  }
  console.error(
    `[calls] Collision clientRef ${hit.row.clientRef} : appel #${hit.row.id} (user ${hit.row.userId}) ` +
    `réclamé par user ${userId} — envoi rejeté`
  );
  res.status(409).json({ error: 'clientRef déjà utilisé par un autre commercial' });
}

/**
 * Refus d'écriture sur le prospect, dans le format canonique.
 *
 * Le code et le message viennent de `CONTACT_WRITE_REFUSALS` : un même refus
 * doit être identique quelle que soit la route touchée (appel, note, RDV,
 * recommandation), sinon le front ne peut pas le traiter uniformément — et ne
 * peut pas le distinguer d'une vraie erreur serveur.
 */
function denyWrite(res: Response, reason: ContactWriteBlock): void {
  const refusal = CONTACT_WRITE_REFUSALS[reason];
  // La file hors-ligne marque l'entrée en « failed » sans rien dire au rep
  // (offlineQueue.ts) : sans trace serveur, le refus est indiagnosticable.
  console.warn(`[calls] écriture refusée (${reason}) — HTTP ${refusal.status}`);
  res.status(refusal.status).json({ error: refusal.message });
}

/**
 * ENREGISTREMENT D'UN APPEL — GATÉ COMME LE DÉMARRAGE.
 *
 * Un appel est une preuve d'activité commerciale : il ne s'enregistre pas
 * depuis un compte qui n'a plus le droit d'appeler. Le contrôle est posé
 * AVANT la validation et AVANT l'insertion : un refus ne crée AUCUNE ligne
 * `calls`, ne déplace aucun ownership et ne consomme aucun quota.
 *
 * Le mobile hors ligne rejoue ce POST : si le compte a été révoqué entre le
 * stockage local et le rejeu, le refus est un 403 `training_required` que la
 * file locale peut remonter — l'appel est refusé avec sa raison, pas perdu
 * en silence.
 */
router.post('/', authMiddleware, trainingGateMiddleware(), validate(callSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, duration, result, objection, notes, nextStep, nextStepAt } = req.body;

    if (!contactId || !result) {
      res.status(400).json({ error: 'contactId et result requis' });
      return;
    }

    // Même règle que la fin de session : un appel CONNECTÉ ne s'enregistre pas
    // sans décision de suite. Les résultats non connectés (pas décroché,
    // messagerie, numéro invalide) n'ont pas à inventer une relance.
    const connectedResults = new Set([
      'interesse',
      'pas_interesse',
      'refus',
      'a_rappeler',
      'rdv_obtenu',
      'decroche',
    ]);
    if (connectedResults.has(result)) {
      const nextStepMode =
        req.body.nextStepMode ??
        (req.body.nextStepAt ? 'date' : req.body.nextStep ? 'later' : null);
      if (!nextStepMode) {
        res.status(400).json({
          error: 'Choisissez une prochaine action : date, plus tard, ou pas de relance justifiée.',
          code: 'next_step_mode_required',
        });
        return;
      }
      if (nextStepMode === 'date' && !req.body.nextStepAt) {
        res.status(400).json({ error: 'La date de relance est requise.', code: 'next_step_date_required' });
        return;
      }
      if (nextStepMode === 'later' && !String(req.body.nextStep ?? '').trim()) {
        res.status(400).json({ error: 'La relance à faire est requise.', code: 'next_step_label_required' });
        return;
      }
      if (nextStepMode === 'none' && !String(req.body.nextStepReason ?? '').trim()) {
        res.status(400).json({ error: 'Le motif d’absence de relance est requis.', code: 'next_step_reason_required' });
        return;
      }
    }

    // --- Contrôle d'accès, à l'entrée --------------------------------------
    //
    // La règle N'EST PAS rejouée ici : elle est dans `canWriteContact`
    // (`utils/ownership.ts`), celle qu'appliquent déjà les notes internes et les
    // rendez-vous. L'ancien test local ne regardait que `assigned_to`, si bien
    // qu'un appel pouvait être enregistré sur un prospect ARCHIVÉ — la même
    // écriture sur une note est refusée en 409, sur un appel elle passait en
    // 200. Le prospect gelé réapparaissait donc dans l'historique et les
    // compteurs, et l'application se comportait différemment selon le type
    // d'écriture.
    //
    // La fiche est chargée pour TOUT le monde, admin compris : il doit voir
    // l'archivage, et un `contactId` inexistant doit répondre 404 plutôt que de
    // laisser PostgreSQL rejeter l'INSERT (violation de clé étrangère → 500).
    //
    // Le gel d'archive n'a pas d'exception admin, c'est le choix explicite de
    // `canWriteContact` et le seul qui rende « archivé = gelé » vrai : l'admin
    // reste libre partout ailleurs, et le contre-passement est
    // `POST /api/contacts/:id/restore`.
    const contact = (await db
      .select({
        id: contacts.id,
        assignedTo: contacts.assignedTo,
        // Lu, mais jamais testé par l'ancienne version : c'était le trou.
        archivedAt: contacts.archivedAt,
      })
      .from(contacts)
      .where(eq(contacts.id, Number(contactId))))[0];
    if (!contact) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }

    const decision = canWriteContact(req.user, contact);
    // `shared_not_started` n'est pas appliqué, comme partout ailleurs : la
    // réservation de la file partagée attend que le front affiche le refus
    // (drapeau ENFORCE_SHARED_QUEUE_WRITE, contactExtras.ts).Ici, enregistrer un
    // appel SUR la file partagée EST la revendication implicite : bloquer ce
    // cas casserait le travail terrain, qui est justement ce que la règle
    // cherche à protéger. Le comportement d'avant (prospect non assigné =>
    // écriture ouverte) est donc conservé à l'identique.
    if (!decision.ok && decision.reason !== 'shared_not_started') {
      denyWrite(res, decision.reason);
      return;
    }

    const userId = req.user!.userId;
    const clientRef = (req.body.clientRef as string | undefined) || null;

    // Rejeu séquentiel (l'entrée est déjà en base) : chemin rapide, et surtout
    // pas de valeur gaspillée dans la séquence `id` à chaque rejeu.
    if (clientRef) {
      const hit = await findReplay(clientRef, userId);
      if (hit) {
        answerReplay(res, hit, userId);
        return;
      }
    }

    // QUOTAS QUOTIDIENS HORS FILE.
    //
    // Le claim de file applique `daily_calls`/`daily_rdv` dans sa requête ;
    // l'enregistrement direct, lui, ne passait par aucune porte. Un agent
    // pouvait donc dépasser son plafond en saisissant ses appels à la main.
    // Le contrôle est placé APRÈS le rejeu : un appel déjà écrit (même refusé
    // par un précédent envoi réseau) n'est ni bloqué ni compté deux fois.
    // L'admin est exempté dans `checkCallQuotaInTx`; un manager reste soumis à
    // ses quotas s'il en a. On ne regarde PAS `maxConcurrent` : l'appel est
    // déjà passé, on refuse seulement d'en enregistrer un de plus.
    //
    // ATOMICITÉ : le verrou 43, la lecture du compteur et l'INSERT partagent
    // LA MÊME transaction. Sinon deux POST simultanés lisaient le compteur
    // avant que l'un des deux n'écrive, et les deux passaient sous la limite.
    const created = await db.transaction(async (tx) => {
      const quota = await checkCallQuotaInTx(tx, {
        userId,
        role: req.user!.role,
        result,
      });
      if (!quota.allowed) return { refused: quota, call: null };

      const [call] = await tx.insert(calls).values({
        clientRef,
        contactId: Number(contactId),
        userId,
        duration: duration || null,
        result,
        objection: objection || null,
        notes: notes || null,
        nextStep: nextStep || null,
        // A bare "2026-03-04" must land at 09:00 local, not midnight UTC, so that
        // "due today" matches all day instead of only the first seconds.
        nextStepAt: nextStepAt ? new Date(`${nextStepAt}T09:00:00`) : null,
      })
        // Idempotence hors-ligne : deux rejeux du même clientRef partent en même
        // temps au retour du réseau (deux onglets, la synchro + un envoi manuel).
        // Un « SELECT puis INSERT » laisse une fenêtre entre les deux : les deux
        // passent le SELECT, le second INSERT viole l'index unique (PG 23505),
        // tombe dans le catch et répond 500 — et la file le reprogramme en boucle
        // (src/lib/offlineQueue.ts). ON CONFLICT DO NOTHING confie l'arbitrage à
        // l'index unique lui-même : atomique, sans fenêtre. Le perdant récupère
        // zéro ligne de RETURNING et relit l'appel déjà écrit.
        //
        // Le `where` est obligatoire : idx_calls_client_ref est un index PARTIEL
        // (`WHERE client_ref IS NOT NULL`), et PostgreSQL n'infère jamais un index
        // partiel sans son prédicat — sans ce WHERE, chaque INSERT échouerait en
        // 42P10 « there is no unique or exclusion constraint matching ».
        .onConflictDoNothing({ target: calls.clientRef, where: sql`${calls.clientRef} is not null` })
        .returning();

      return { refused: null, call: call ?? null };
    });

    if (created.refused) {
      const quota = created.refused;
      // Course avec un rejeu identique : si l'appel a été écrit entre notre
      // lecture de rejeu et le contrôle de quota, on renvoie la ligne
      // existante (200) au lieu d'un refus trompeur.
      if (clientRef) {
        const hit = await findReplay(clientRef, userId);
        if (hit) {
          answerReplay(res, hit, userId);
          return;
        }
      }
      res.status(403).json({
        error: quota.message,
        code: quota.code,
        quota: {
          dailyCalls: quota.dailyCalls,
          callsToday: quota.callsToday,
          dailyRdv: quota.dailyRdv,
          rdvToday: quota.rdvToday,
        },
      });
      return;
    }

    const call = created.call;
    if (!call) {
      // Course perdue : l'index a absorbé le doublon, on répond 200 avec la
      // ligne gagnante — même chemin, même corps de réponse qu'un rejeu
      // séquentiel. Sans clientRef, un DO NOTHING ne peut venir que d'une
      // séquence `id` désynchronisée : vrai bug, on le laisse remonter en 500.
      const hit = clientRef ? await findReplay(clientRef, userId) : null;
      if (!hit) {
        throw new Error('Insertion d\'appel absorbée sans clientRef rejouable');
      }
      answerReplay(res, hit, userId);
      return;
    }

    const c = (await db.select({ businessName: contacts.businessName })
      .from(contacts).where(eq(contacts.id, call.contactId!)))[0];
    await emitEvent({
      req,
      kind: 'call.logged',
      contactIds: [call.contactId],
      summary: `Appel « ${CALL_RESULT_LABELS[result] ?? result} » — « ${c?.businessName ?? `#${call.contactId}`} »${call.duration ? ` · ${Math.max(1, Math.round(call.duration / 60))} min` : ''}`,
      payload: { callId: call.id, result, duration: call.duration ?? null },
    });
    res.json(call);
  } catch (error) {
    console.error('Create call error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
