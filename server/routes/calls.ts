import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { calls, contacts } from '../db/schema.js';
import { eq, desc, sql, and, count } from 'drizzle-orm';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { resolveRange } from '../utils/dateRange.js';
import { parseId } from '../utils/paramId.js';
import { emitEvent, CALL_RESULT_LABELS } from '../utils/events.js';
import {
  canWriteContact,
  CONTACT_WRITE_REFUSALS,
  type ContactWriteBlock,
} from '../utils/ownership.js';

const callSchema = z.object({
  // clientRef : UUID généré sur le terrain. Hors-ligne, le même envoi peut être
  // rejoué après reconnexion : la clé unique absorbe le doublon.
  clientRef: z.string().max(64).optional().nullable(),
  contactId: z.number().int().positive(),
  duration: z.number().int().positive().optional().nullable(),
  result: z.string().min(1, 'Le résultat est requis'),
  objection: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  nextStep: z.string().optional().nullable(),
  nextStepAt: z.string().datetime({ offset: true }).optional().nullable()
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional().nullable()
});

const router = Router();

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin';
}

router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, followUp } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    const conditions = [];

    if (!isAdmin(req)) {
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

    // 'refus' and 'a_rappeler' are mobile-only results; counting them as
    // answered inflated the connection rate depending on the device used.
    const answeredCalls = (await db.select({ value: count() }).from(calls)
      .where(and(userFilter, inRange, sql`${calls.result} NOT IN ('pas_decroche','messagerie','refus','a_rappeler')`)))[0]?.value ?? 0;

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
 * Leads awaiting a callback.
 *
 * A scheduled follow-up stops being due as soon as the rep called the lead
 * again: the newest call for a contact is the only one that counts, otherwise a
 * follow-up set three weeks ago keeps resurfacing after every new conversation.
 */


router.get('/due', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const rows = await db.execute(sql`
      WITH last_call AS (
        SELECT DISTINCT ON (c.contact_id)
          c.id, c.contact_id, c.date, c.next_step, c.next_step_at
        FROM calls c
        WHERE c.contact_id IS NOT NULL
          AND c.next_step_at IS NOT NULL
          AND c.next_step_at <= NOW()
          ${isAdmin(req) ? sql`` : sql`AND c.user_id = ${userId}`}
        ORDER BY c.contact_id, c.date DESC
      )
      SELECT
        last_call.id,
        last_call.contact_id   AS "contactId",
        last_call.date          AS "callDate",
        last_call.next_step     AS "nextStep",
        last_call.next_step_at  AS "nextStepAt",
        contacts.business_name  AS "businessName",
        contacts.city           AS "city",
        contacts.phone          AS "phone"
      FROM last_call
      LEFT JOIN contacts ON contacts.id = last_call.contact_id
      ORDER BY last_call.next_step_at ASC
      LIMIT 200
    `);

    const now = Date.now();
    const items = (rows.rows as any[]).map(r => ({
      id: r.id,
      contactId: r.contactId,
      callDate: r.callDate,
      nextStep: r.nextStep,
      nextStepAt: r.nextStepAt,
      businessName: r.businessName,
      city: r.city,
      phone: r.phone,
      overdue: new Date(r.nextStepAt).getTime() < now,
    }));

    res.json({ due: items.length, overdue: items.filter(i => i.overdue).length, items });
  } catch (error) {
    console.error('Due follow-ups error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Badge counter for the sidebar: how many callbacks are waiting. */
router.get('/due-count', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const row = await db.execute(sql`
      WITH last_call AS (
        SELECT DISTINCT ON (c.contact_id) c.next_step_at
        FROM calls c
        WHERE c.contact_id IS NOT NULL
          AND c.next_step_at IS NOT NULL
          AND c.next_step_at <= NOW()
          ${isAdmin(req) ? sql`` : sql`AND c.user_id = ${userId}`}
        ORDER BY c.contact_id, c.date DESC
      )
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE next_step_at < NOW() - INTERVAL '1 day')::int AS overdue
      FROM last_call
    `);
    const r = (row.rows as any[])[0] || {};
    res.json({ total: Number(r.total || 0), overdue: Number(r.overdue || 0) });
  } catch (error) {
    console.error('Due follow-up count error:', error);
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

router.post('/', authMiddleware, validate(callSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, duration, result, objection, notes, nextStep, nextStepAt } = req.body;

    if (!contactId || !result) {
      res.status(400).json({ error: 'contactId et result requis' });
      return;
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

    const [call] = await db.insert(calls).values({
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
