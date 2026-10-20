import { Router, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts, deals, meetings, quoteLinks, quoteViews, scripts } from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { scriptsCreateLimiter, scriptsReadLimiter, scriptsUpdateLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { buildToday } from '../utils/today.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';
import { audit } from '../utils/audit.js';
import {
  canWriteContact,
  canReadContact,
  canReachContactForWrite,
  isAdmin,
  CONTACT_WRITE_REFUSALS,
  type ContactOwnershipRow,
  type ContactWriteBlock,
} from '../utils/ownership.js';

/**
 * Terrain (cahier des charges §10, P5) :
 * - /field/bootstrap : charge utile compacte pour l'usage hors-ligne ;
 * - /scripts : argumentaires par langue (lecture rep, gestion admin) ;
 * - /agenda : rendez-vous sur une plage, avec adresse et itinéraire ;
 * - /quotes : lien de devis partageable + journal des vues.
 */
const router = Router();

/**
 * Bootstrap hors-ligne : tout ce dont le rep a besoin pour travailler sans
 * réseau, en UNE requête groupée. Volontairement compact (le cache mobile est
 * compté) : file du jour + scripts + rendez-vous du jour.
 */
router.get('/field/bootstrap', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const [today, scriptRows, meetingRows] = await Promise.all([
      buildToday(userId, isAdmin),
      db.select({
        id: scripts.id, language: scripts.language, kind: scripts.kind,
        title: scripts.title, body: scripts.body, position: scripts.position,
        stage: scripts.stage, objection: scripts.objection,
      })
        .from(scripts)
        .where(eq(scripts.active, true))
        .orderBy(asc(scripts.language), asc(scripts.position))
        .limit(80),
      db.select({
        id: meetings.id, at: meetings.at, mode: meetings.mode, address: meetings.address,
        status: meetings.status, contactId: meetings.contactId,
        businessName: contacts.businessName, city: contacts.city,
      })
        .from(meetings)
        .leftJoin(contacts, eq(contacts.id, meetings.contactId))
        .where(and(eq(meetings.userId, userId), gte(meetings.at, sql`date_trunc('day', now())`)))
        .orderBy(asc(meetings.at))
        .limit(30),
    ]);

    res.json({
      generatedAt: new Date().toISOString(),
      items: today.items.slice(0, 40),
      done: today.done,
      scripts: scriptRows,
      meetings: meetingRows,
    });
  } catch (error) {
    console.error('Field bootstrap error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Argumentaires par langue ----------

/**
 * `?includeInactive=1` n'est honoré QUE pour un administrateur. Un agent qui
 * ajoute le paramètre continue de ne recevoir que les scripts actifs : c'est
 * une règle de sécurité, pas un confort d'affichage. Les deux écritures `1` et
 * `true` sont acceptées parce qu'un lien collé peut porter l'une ou l'autre.
 */
function wantsInactive(value: unknown): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === 1 || raw === '1' || raw === true || raw === 'true';
}

/** `''`, `'all'` et `'toutes'` veulent dire « pas de filtre » côté interface. */
function optionalFilter(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'all' || trimmed === 'toutes') return null;
  return trimmed;
}

// Quota ciblé lecture (120 / 15 min, clé IP + utilisateur) : la liste est
// filtrée et plafonnée à 200 lignes, mais c'est la route la plus sollicitée de
// la page terrain. 120 reste très au-dessus de l'usage humain et rend un
// pompage de l'argumentaire (contenu commercial reproductible) sans effet.
router.get('/scripts', authMiddleware, scriptsReadLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const language = optionalFilter(req.query.language);
    const kind = optionalFilter(req.query.kind);
    const stage = optionalFilter(req.query.stage);
    const objection = optionalFilter(req.query.objection);

    // Les agents ne voient JAMAIS l'inactif, même avec includeInactive=1.
    const includeInactive = wantsInactive(req.query.includeInactive) && isAdmin(req.user);
    const conditions = [];
    if (!includeInactive) conditions.push(eq(scripts.active, true));
    if (language) conditions.push(eq(scripts.language, language));
    if (kind) conditions.push(eq(scripts.kind, kind));
    if (stage) conditions.push(eq(scripts.stage, stage));
    if (objection) conditions.push(eq(scripts.objection, objection));

    const rows = await db.select({
      id: scripts.id,
      language: scripts.language,
      kind: scripts.kind,
      title: scripts.title,
      body: scripts.body,
      position: scripts.position,
      active: scripts.active,
      stage: scripts.stage,
      objection: scripts.objection,
      updatedBy: scripts.updatedBy,
      updatedAt: scripts.updatedAt,
      createdAt: scripts.createdAt,
    }).from(scripts)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(scripts.language), asc(scripts.position), asc(scripts.id))
      .limit(200);
    res.json({ scripts: rows });
  } catch (error) {
    console.error('Scripts list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Chaîne de contexte : vide ou blanche vaut NULL, comme la base. */
function nullableContext(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const scriptSchema = z.object({
  language: z.string().min(2).max(5),
  // Déclaré explicitement : sans lui, zod STRIPPE `active` du body (clé inconnue)
  // et une désactivation partait sans effet.
  active: z.boolean().optional(),
  kind: z.enum(['appel', 'relance', 'rdv', 'objection']).default('appel'),
  title: z.string().min(1, 'Titre requis').max(160),
  body: z.string().min(1, 'Texte requis').max(4000),
  position: z.number().int().min(0).max(999).default(0),
  /** Stade du prospect visé, ou null/absent pour « tous les stades ». */
  stage: z.string().trim().max(40, 'Stade trop long (40 caractères max)').nullish(),
  /** Objection canonique traitée, ou null/absent. */
  objection: z.string().trim().max(80, 'Objection trop longue (80 caractères max)').nullish(),
});

// Quota ciblé écriture (30 / 15 min, clé IP + admin) : un argumentaire est une
// pièce commerciale de l'équipe ; une rafale de créations est un défaut
// (import, double-envoi), pas un usage. Chaque POST émet aussi un événement
// d'activité, donc la rafale pollue le fil temps réel de tout le monde.
router.post('/scripts', authMiddleware, requireRole('admin'), scriptsCreateLimiter, validate(scriptSchema), async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body as z.infer<typeof scriptSchema>;
    const [row] = await db.insert(scripts).values({
      language: b.language, kind: b.kind, title: b.title, body: b.body,
      position: b.position,
      // `active` était déclaré dans le schéma mais jamais persisté : une
      // création « inactive » revenait active au rechargement.
      active: b.active === false ? false : true,
      stage: nullableContext(b.stage),
      objection: nullableContext(b.objection),
      updatedBy: req.user!.userId,
    }).returning();
    await audit({
      entity: 'script',
      entityId: row.id,
      action: 'created',
      actorUserId: req.user!.userId,
      after: { language: row.language, kind: row.kind, title: row.title, stage: row.stage, objection: row.objection, active: row.active },
    });
    await emitEvent({ req, kind: 'contact.updated', summary: `Argumentaire « ${b.title} » ajouté`, payload: { scriptId: row.id } });
    res.status(201).json(row);
  } catch (error) {
    // Unicité (language, kind, title) : on met à jour plutôt que d'échouer.
    if ((error as any)?.code === '23505') {
      res.status(409).json({ error: 'Un argumentaire porte déjà ce titre dans cette langue' });
      return;
    }
    console.error('Script create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Quota ciblé écriture (60 / 15 min, clé IP + admin) : deux fois le quota de
// création car la retouche d'un texte existant est un geste normal de
// rédaction (correctifs, remise en service via `active`).
router.put('/scripts/:id', authMiddleware, requireRole('admin'), scriptsUpdateLimiter, validate(scriptSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Argumentaire introuvable' });
      return;
    }
    const allowed: Record<string, unknown> = {};
    for (const k of ['language', 'kind', 'title', 'body', 'position'] as const) {
      if (k in req.body) allowed[k] = req.body[k];
    }
    if ('stage' in req.body) allowed.stage = nullableContext(req.body.stage);
    if ('objection' in req.body) allowed.objection = nullableContext(req.body.objection);
    if ('active' in req.body) allowed.active = Boolean(req.body.active);
    const [row] = await db.update(scripts).set({ ...allowed, updatedBy: req.user!.userId, updatedAt: new Date() })
      .where(eq(scripts.id, id)).returning();
    if (!row) {
      res.status(404).json({ error: 'Argumentaire introuvable' });
      return;
    }
    await audit({
      entity: 'script',
      entityId: row.id,
      action: 'updated',
      actorUserId: req.user!.userId,
      after: { language: row.language, kind: row.kind, title: row.title, stage: row.stage, objection: row.objection, active: row.active },
    });
    res.json(row);
  } catch (error) {
    if ((error as any)?.code === '23505') {
      res.status(409).json({ error: 'Un argumentaire porte déjà ce titre dans cette langue' });
      return;
    }
    console.error('Script update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Suppression d'un argumentaire — ADMIN uniquement, comme la création et la
 * modification. La ligne est lue avant le DELETE pour que le journal d'audit
 * conserve ce qui a disparu (l'audit n'est jamais bloquant).
 */
router.delete('/scripts/:id', authMiddleware, requireRole('admin'), scriptsUpdateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Argumentaire introuvable' });
      return;
    }
    const [before] = await db.select().from(scripts).where(eq(scripts.id, id));
    if (!before) {
      res.status(404).json({ error: 'Argumentaire introuvable' });
      return;
    }
    await db.delete(scripts).where(eq(scripts.id, id));
    await audit({
      entity: 'script',
      entityId: id,
      action: 'deleted',
      actorUserId: req.user!.userId,
      before: { language: before.language, kind: before.kind, title: before.title, stage: before.stage, objection: before.objection, active: before.active },
    });
    res.json({ ok: true });
  } catch (error) {
    console.error('Script delete error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Agenda / itinéraire ----------

router.get('/agenda', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(Date.now() - 86_400_000);
    const to = req.query.to ? new Date(String(req.query.to)) : new Date(Date.now() + 7 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      res.status(400).json({ error: 'Plage de dates invalide' });
      return;
    }
    const conditions = [gte(meetings.at, from), lt(meetings.at, to)];
    if (req.user!.role !== 'admin') conditions.push(eq(meetings.userId, req.user!.userId));
    const rows = await db
      .select({
        id: meetings.id, at: meetings.at, mode: meetings.mode, address: meetings.address,
        notes: meetings.notes, status: meetings.status,
        contactId: meetings.contactId,
        businessName: contacts.businessName, city: contacts.city, phone: contacts.phone,
        latitude: contacts.latitude, longitude: contacts.longitude,
      })
      .from(meetings)
      .leftJoin(contacts, eq(contacts.id, meetings.contactId))
      .where(and(...conditions))
      .orderBy(asc(meetings.at))
      .limit(200);
    res.json({ meetings: rows, from: from.toISOString(), to: to.toISOString() });
  } catch (error) {
    console.error('Agenda error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Devis partageables ----------

// ---------------------------------------------------------------------------
// Devis : règle d'ownership — la règle elle-même N'EST PAS ici.
//
// Elle vit dans `server/utils/ownership.ts` :
// - `canWriteContact` (ownership.ts:129) — fonction pure, sans dépendance base ;
// - `CONTACT_WRITE_REFUSALS` (ownership.ts:159) — code HTTP + message français ;
// - `ContactOwnershipRow` / `ContactWriteBlock` — les types du refus.
//
// `loadQuoteContactAccess` plus bas reprend la forme canonique de
// `loadContactAccess` (contactExtras.ts:76, `mode: 'read' | 'write'`) : la route
// ne charge que la fiche, c'est `canWriteContact` qui décide.
//
// Ce que cette route ajoute par-dessus, et qui n'est PAS dans `ownership.ts` :
// - l'admin voit tout (`isAdmin`, ownership.ts:19) ;
// - le créateur du devis y accède toujours ;
// - le deal est filtré sur `deals.assignedTo` : `ownership.ts` ne couvre que les
//   prospects, ce test reste donc local.
//
// Voisines alignées sur la même source : `calls.ts:339`, `deals.ts:78`,
// `referrals.ts:206`.
// ---------------------------------------------------------------------------

/**
 * Même réglage que `contactExtras.ts:53` et `deals.ts:57` : la réservation de la
 * file partagée (`assigned_to IS NULL` réservé à celui qui l'a déjà travaillé)
 * est implémentée dans `canWriteContact` mais PAS appliquée ici, parce que le
 * front avale ces refus. Le comportement d'avant — devis possible sur un prospect
 * non assigné — est donc conservé à l'identique.
 *
 * À passer à `true`, il faudra charger `hasWorkedIt` comme le fait
 * `loadContactAccess` (contactExtras.ts:86-102) : sans lui, on refuserait toute
 * écriture sur la file partagée au lieu de la réserver à celui qui l'a travaillée.
 */
const ENFORCE_SHARED_QUEUE_WRITE = false;

type QuoteContactAccess =
  | { ok: true }
  | { ok: false; error: 403 | 404 | 409; reason: ContactWriteBlock | null };

/**
 * Charge le prospect du devis et applique la règle du mode demandé.
 *
 * `mode: 'read'`  → visibilité seule : un rep voit les devis d'un prospect non
 *                    assigné (c'est la file) mais pas ceux d'un collègue, et
 *                    l'archivage NE ferme PAS la lecture — un archivé reste
 *                    auditable par son assigné et par l'admin.
 * `mode: 'write'` → la règle d'écriture : gel d'archive (409) et réservation de
 *                    la file partagée, via `canWriteContact`.
 *
 * La fiche est chargée pour TOUT le monde, admin compris : il doit voir
 * l'archivage, et un `contactId` inexistant doit répondre 404 plutôt que de
 * laisser PostgreSQL rejeter l'INSERT (clé étrangère → 500).
 */
async function loadQuoteContactAccess(
  req: AuthRequest,
  id: number,
  mode: 'read' | 'write',
): Promise<QuoteContactAccess> {
  const contact = (await db.select({
    assignedTo: contacts.assignedTo,
    // Lu, mais jamais testé par la version précédente : c'était le trou.
    archivedAt: contacts.archivedAt,
  }).from(contacts).where(eq(contacts.id, id)))[0];
  if (!contact) return { ok: false, error: 404, reason: null };

  const uid = req.user!.userId;
  if (mode === 'read') {
    // Règle de visibilité du client, désormais centralisée : un rep ne voit que
    // SES prospects, et la file partagée (`assigned_to IS NULL`) est réservée à
    // l'admin. L'ancien test laissait passer la file, donc `/quotes/:id/views`
    // restait lisible sur un prospect non assigné même après durci le reste.
    if (!canReadContact(req.user, contact)) {
      return { ok: false, error: 403, reason: null };
    }
    return { ok: true };
  }

  // ÉCRITURE : inchangée. `canReachContactForWrite` est l'ancien test local,
  // conservé tel quel — le durcir aurait fermé la porte de l'écriture sur la
  // file partagée, c'est-à-dire activé `ENFORCE_SHARED_QUEUE_WRITE` sans que
  // personne ne l'ait décidé. La décision reste celle de `canWriteContact`.
  if (!canReachContactForWrite(req.user, contact)) {
    return { ok: false, error: 403, reason: null };
  }

  const row: ContactOwnershipRow = { assignedTo: contact.assignedTo, archivedAt: contact.archivedAt };
  const decision = canWriteContact(req.user, row);
  if (decision.ok) return { ok: true };
  if (decision.reason === 'shared_not_started' && !ENFORCE_SHARED_QUEUE_WRITE) return { ok: true };
  return { ok: false, error: CONTACT_WRITE_REFUSALS[decision.reason].status, reason: decision.reason };
}

/**
 * Refus de devis sur un prospect, dans le format canonique : code et message
 * viennent de `CONTACT_WRITE_REFUSALS`, comme pour les notes, les RDV, les
 * appels et les recommandations, sinon le front ne peut pas les traiter
 * uniformément.
 */
function denyQuoteContact(res: Response, access: { error: 403 | 404 | 409; reason: ContactWriteBlock | null }): void {
  if (access.reason) {
    console.warn(`[field] écriture devis refusée (${access.reason}) — HTTP ${access.error}`);
  }
  const message = access.reason
    ? CONTACT_WRITE_REFUSALS[access.reason].message
    : access.error === 404 ? 'Prospect introuvable' : 'Accès interdit';
  res.status(access.error).json({ error: message });
}

const quoteSchema = z.object({
  dealId: z.number().int().positive().optional().nullable(),
  contactId: z.number().int().positive().optional().nullable(),
  label: z.string().max(200).optional().nullable(),
  amount: z.number().optional().nullable(),
  expiresInDays: z.number().int().min(1).max(365).default(30),
});

router.post('/quotes', authMiddleware, validate(quoteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body as z.infer<typeof quoteSchema>;
    if (!b.dealId && !b.contactId) {
      res.status(400).json({ error: 'dealId ou contactId requis' });
      return;
    }
    // F2 — contrôle d'ownership AVANT l'insertion : sans lui, un rep forgerait un
    // lien public sur le prospect d'un collègue (montant exposé, sans journal).
    // Un lien de devis est une sous-ressource écrite SUR le prospect, comme une
    // note ou un rendez-vous : c'est donc la règle d'écriture (`canWriteContact`),
    // pas la simple visibilité.
    if (b.contactId) {
      const access = await loadQuoteContactAccess(req, b.contactId, 'write');
      if (!access.ok) { denyQuoteContact(res, access); return; }
    }
    if (b.dealId) {
      const deal = (await db.select({ contactId: deals.contactId, assignedTo: deals.assignedTo })
        .from(deals).where(eq(deals.id, b.dealId)))[0];
      if (!deal) {
        res.status(404).json({ error: 'Affaire introuvable' });
        return;
      }
      // Même test que sur le contact (`calls.ts`), appliqué au `deals.assignedTo` :
      // un deal sans contact rattaché (assignedTo null) reste atteignable, sinon non.
      if (!isAdmin(req.user) && deal.assignedTo !== null && deal.assignedTo !== req.user!.userId) {
        res.status(403).json({ error: 'Accès interdit' });
        return;
      }
      if (deal.contactId) {
        const access = await loadQuoteContactAccess(req, deal.contactId, 'write');
        if (!access.ok) { denyQuoteContact(res, access); return; }
      }
    }
    // Token opaque (24 octets) : rien d'énumérable dans l'URL du client.
    const token = randomBytes(24).toString('base64url');
    const [row] = await db.insert(quoteLinks).values({
      dealId: b.dealId ?? null,
      contactId: b.contactId ?? null,
      token,
      label: b.label || 'Devis',
      amount: b.amount ?? null,
      expiresAt: new Date(Date.now() + b.expiresInDays * 86_400_000),
      createdBy: req.user!.userId,
    }).returning();
    // F2 — trace en audit. Le token n'y entre PAS : c'est le secret de la vue
    // publique, un journal lisible ne doit pas pouvoir rejouer les liens clients.
    await audit({
      entity: 'quote_link',
      entityId: row.id,
      action: 'created',
      actorUserId: req.user!.userId,
      after: { dealId: row.dealId, contactId: row.contactId, label: row.label, amount: row.amount, expiresAt: row.expiresAt },
    });
    res.status(201).json({ ...row, url: `/q/${row.token}` });
  } catch (error) {
    console.error('Quote create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Colonnes communes de la liste. Le `token` en est volontairement absent :
 * il est le secret de la route publique `GET /api/q/:token`.
 */
const quoteListColumns = {
  id: quoteLinks.id,
  label: quoteLinks.label,
  amount: quoteLinks.amount,
  expiresAt: quoteLinks.expiresAt,
  views: quoteLinks.views,
  createdAt: quoteLinks.createdAt,
  dealId: quoteLinks.dealId,
  contactId: quoteLinks.contactId,
};

router.get('/quotes', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    // F1 — la liste est filtrée, plus seulement limitée : un rep ne voit que SES
    // devis (`created_by`), l'admin voit tout le parc.
    // Le `token` ne sort que dans le cas admin — pour un rep, toutes les lignes
    // remontées sont les siennes (le front affiche et copie le lien, cf.
    // `src/pages/TerrainPage.tsx:215`). Il n'est jamais lu pour un devis
    // qu'il n'a pas créé, donc il ne peut pas fuir vers la vue publique.
    const rows = isAdmin(req.user)
      ? await db.select({ ...quoteListColumns, token: quoteLinks.token, businessName: contacts.businessName })
        .from(quoteLinks)
        .leftJoin(contacts, eq(contacts.id, quoteLinks.contactId))
        .orderBy(desc(quoteLinks.createdAt))
        .limit(100)
      : await db.select({ ...quoteListColumns, businessName: contacts.businessName })
        .from(quoteLinks)
        .leftJoin(contacts, eq(contacts.id, quoteLinks.contactId))
        .where(eq(quoteLinks.createdBy, req.user!.userId))
        .orderBy(desc(quoteLinks.createdAt))
        .limit(100);
    res.json({ quotes: rows });
  } catch (error) {
    console.error('Quote list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Vue publique du devis (le client l'ouvre) — PAS d'auth, PAS de coordonnées. */
router.get('/q/:token', async (req: AuthRequest, res: Response) => {
  try {
    const row = (await db.select().from(quoteLinks).where(eq(quoteLinks.token, String(req.params.token))))[0];
    if (!row) {
      res.status(404).send('Devis introuvable ou expiré.');
      return;
    }
    if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) {
      res.status(410).send('Ce devis a expiré. Demandez-en un nouveau.');
      return;
    }
    // F4 — anti-gonflement : une seule vue journalisée et comptée par jeton et
    // par heure. Un lien renvoyé dans un groupe de messagerie peut être ouvert
    // des centaines de fois : sans cette fenêtre, `quote_views` grossit à l'infini.
    const [last] = await db.select({ viewedAt: quoteViews.viewedAt })
      .from(quoteViews)
      .where(eq(quoteViews.quoteId, row.id))
      .orderBy(desc(quoteViews.viewedAt))
      .limit(1);
    const counted = !last?.viewedAt || Date.now() - new Date(last.viewedAt).getTime() >= 3_600_000;
    if (counted) {
      await db.insert(quoteViews).values({ quoteId: row.id });
      await db.update(quoteLinks).set({ views: Number(row.views ?? 0) + 1 }).where(eq(quoteLinks.id, row.id));
    }
    res.json({
      label: row.label,
      amount: row.amount,
      expiresAt: row.expiresAt,
      views: Number(row.views ?? 0) + (counted ? 1 : 0),
    });
  } catch (error) {
    console.error('Quote view error:', error);
    res.status(500).send('Erreur');
  }
});

/**
 * F3 — le journal des consultations est privé : il n'est rendu qu'à l'admin,
 * au créateur du devis, ou au rep dont le deal ou le prospect du devis est
 * affecté.
 *
 * Côté prospect, c'est le mode `read` de `loadQuoteContactAccess` : la
 * visibilité. La règle d'écriture de la création (gel d'archive, file partagée)
 * ne s'applique pas ici — un archivé reste lisible par son assigné et par l'admin.
 */
async function loadReadableQuote(req: AuthRequest, id: number): Promise<
  { ok: true } | { ok: false; error: 403 | 404 }
> {
  const quote = (await db.select({
    dealId: quoteLinks.dealId, contactId: quoteLinks.contactId, createdBy: quoteLinks.createdBy,
  }).from(quoteLinks).where(eq(quoteLinks.id, id)))[0];
  if (!quote) return { ok: false, error: 404 };
  if (isAdmin(req.user) || quote.createdBy === req.user!.userId) return { ok: true };
  if (quote.dealId) {
    const deal = (await db.select({ assignedTo: deals.assignedTo }).from(deals).where(eq(deals.id, quote.dealId)))[0];
    if (deal && deal.assignedTo === req.user!.userId) return { ok: true };
  }
  if (quote.contactId) {
    const access = await loadQuoteContactAccess(req, quote.contactId, 'read');
    if (access.ok) return { ok: true };
  }
  return { ok: false, error: 403 };
}

/** Journal des consultations (admin / rep du deal). */
router.get('/quotes/:id/views', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Devis introuvable' });
      return;
    }
    const access = await loadReadableQuote(req, id);
    if (!access.ok) {
      res.status(access.error).json({ error: access.error === 404 ? 'Devis introuvable' : 'Accès interdit' });
      return;
    }
    const rows = await db.select({ viewedAt: quoteViews.viewedAt })
      .from(quoteViews).where(eq(quoteViews.quoteId, id))
      .orderBy(desc(quoteViews.viewedAt)).limit(50);
    res.json({ views: rows });
  } catch (error) {
    console.error('Quote views error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;