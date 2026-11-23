import { Router, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  activityEvents, auditLog, contactNotes, contacts, deals, meetings,
  repTargets, stageProbabilities, users,
} from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { retentionPurgeLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { audit } from '../utils/audit.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';
import {
  RECRUITMENT_RETENTION_DAYS,
  countRecruitmentRetention,
  purgeRecruitmentRetention,
} from '../services/retention.js';
import {
  CityError,
  deleteCityAlias,
  getCityCoverage,
  listCityAliases,
  upsertCityAlias,
} from '../services/city.js';
import { cleanupContactQueueInTx } from '../services/queue.js';
import { acquireContactAggregateLocksInTx } from '../services/aggregateLock.js';

/**
 * Pilotage & qualité (cahier des charges §4 A-P0-5/A-P1-7/8/9, P4) :
 * console de données, fusion de doublons, prévisionnel pondéré, export de
 * conformité opt-out, journal d'audit, purge par politique de rétention.
 */
const router = Router();
const admin = [authMiddleware, requireRole('admin')] as const;

/**
 * Rôles « agent » côté base (F0.2) : `agent` est canonique, `demarcheur` reste
 * présent dans les bases historiques. La console des objectifs doit lister LES
 * DEUX, sinon les rep historiques disparaissent du tableau.
 */
const AGENT_ROLES = ['agent', 'demarcheur'] as const;

const run = async (template: Parameters<typeof db.execute>[0]): Promise<any[]> => {
  const res = (await db.execute(template)) as unknown as { rows?: any[] };
  return res?.rows ?? [];
};

const norm = (s: string) => s.replace(/[\s.\-()]/g, '').toLowerCase();

// ---------- Console qualité ----------

router.get('/admin/data-quality', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    // À 39 000 prospects, une liste de doublons sans recherche est inutilisable :
    // on cible une clé ou un nom (filtre serveur, pas de scan client).
    const needle = String(req.query.search || '').trim().toLowerCase();
    const like = `%${needle.replace(/[%_]/g, (c) => `\\${c}`)}%`;
    const [dupPhone, dupEmail, dupPlace, dupName, missing, undetermined, stale, cityCoverage] = await Promise.all([
      // Doublons par téléphone normalisé (le même commerce saisi deux fois).
      run(sql`
        WITH g AS (
          SELECT lower(regexp_replace(phone, '[^0-9+]', '', 'g')) AS key,
                 count(*)::int AS n, array_agg(id ORDER BY id) AS ids,
                 (array_agg(business_name ORDER BY id))[1] AS sample
          FROM contacts
          WHERE phone IS NOT NULL AND phone != '' AND archived_at IS NULL
          GROUP BY 1 HAVING count(*) > 1
        )
        SELECT * FROM g
        WHERE ${needle} = '' OR key ILIKE ${like} OR sample ILIKE ${like}
           -- Le nom cherché peut être celui d'un membre AUTRE que le premier :
           -- chercher « le doublon B » doit retrouver le groupe, pas le rater.
           OR EXISTS (SELECT 1 FROM contacts m WHERE m.id = ANY(g.ids) AND lower(m.business_name) ILIKE ${like})
        ORDER BY n DESC LIMIT 200`),      run(sql`
        WITH g AS (
          SELECT lower(email) AS key, count(*)::int AS n, array_agg(id ORDER BY id) AS ids,
                 (array_agg(business_name ORDER BY id))[1] AS sample
          FROM contacts
          WHERE email IS NOT NULL AND email != '' AND archived_at IS NULL
          GROUP BY 1 HAVING count(*) > 1
        )
        SELECT * FROM g
        WHERE ${needle} = '' OR key ILIKE ${like} OR sample ILIKE ${like}
           -- Le nom cherché peut être celui d'un membre AUTRE que le premier :
           -- chercher « le doublon B » doit retrouver le groupe, pas le rater.
           OR EXISTS (SELECT 1 FROM contacts m WHERE m.id = ANY(g.ids) AND lower(m.business_name) ILIKE ${like})
        ORDER BY n DESC LIMIT 200`),      run(sql`
        WITH g AS (
          SELECT place_id AS key, count(*)::int AS n, array_agg(id ORDER BY id) AS ids,
                 (array_agg(business_name ORDER BY id))[1] AS sample
          FROM contacts
          WHERE place_id IS NOT NULL AND place_id != '' AND archived_at IS NULL
          GROUP BY 1 HAVING count(*) > 1
        )
        SELECT * FROM g
        WHERE ${needle} = '' OR key ILIKE ${like} OR sample ILIKE ${like}
           -- Le nom cherché peut être celui d'un membre AUTRE que le premier :
           -- chercher « le doublon B » doit retrouver le groupe, pas le rater.
           OR EXISTS (SELECT 1 FROM contacts m WHERE m.id = ANY(g.ids) AND lower(m.business_name) ILIKE ${like})
        ORDER BY n DESC LIMIT 200`),      run(sql`
        WITH g AS (
          SELECT lower(business_name || '|' || coalesce(city, '')) AS key, count(*)::int AS n,
                 array_agg(id ORDER BY id) AS ids,
                 (array_agg(business_name ORDER BY id))[1] AS sample
          FROM contacts
          WHERE business_name IS NOT NULL AND archived_at IS NULL
          GROUP BY 1 HAVING count(*) > 1
        )
        SELECT * FROM g
        WHERE ${needle} = '' OR key ILIKE ${like} OR sample ILIKE ${like}
           -- Le nom cherché peut être celui d'un membre AUTRE que le premier :
           -- chercher « le doublon B » doit retrouver le groupe, pas le rater.
           OR EXISTS (SELECT 1 FROM contacts m WHERE m.id = ANY(g.ids) AND lower(m.business_name) ILIKE ${like})
        ORDER BY n DESC LIMIT 200`),      // Champs manquants : la qualité de saisie qui pollue les KPIs.
      run(sql`
        SELECT count(*) FILTER (WHERE phone IS NULL OR phone = '')::int AS sans_telephone,
               count(*) FILTER (WHERE email IS NULL OR email = '')::int AS sans_email,
               count(*) FILTER (WHERE city IS NULL OR city = '')::int AS sans_ville,
               count(*) FILTER (WHERE assigned_to IS NULL)::int AS non_assigne
        FROM contacts WHERE archived_at IS NULL`),
      run(sql`
        SELECT count(*)::int AS n FROM contacts
        WHERE language IS NULL AND archived_at IS NULL`),
      // Notes « mortes » : le rep n'a rien noté depuis 30 j sur un prospect non archivé.
      run(sql`
        SELECT count(*)::int AS n FROM contacts
        WHERE archived_at IS NULL AND notes IS NOT NULL AND notes != ''
          AND updated_at < now() - interval '30 days'`),
      // D14 — indicateur NON BLOQUANT de couverture des villes.
      getCityCoverage(),
    ]);

    // Un groupe = un ensemble d'ids à fusionner (le premier = survivant).
    const groups = [...dupPhone, ...dupEmail, ...dupPlace, ...dupName].map((r) => ({
      key: String(r.key ?? ''),
      count: Number(r.n),
      ids: (r.ids as number[] | null) ?? [],
      sample: r.sample ?? null,
    }));
    const byKind = {
      phone: groups.filter((g) => /^[+0-9]+$/.test(g.key) || g.key.length > 6),
      email: groups.filter((g) => g.key.includes('@')),
      place: groups.filter((g) => /^[A-Za-z0-9_-]{10,}$/.test(g.key) && !g.key.includes('@')),
      name: groups.filter((g) => g.key.includes('|')),
    };

    const m = missing[0] ?? {};
    res.json({
      duplicates: {
        total: groups.length,
        byKind: {
          phone: byKind.phone.length,
          email: byKind.email.length,
          placeId: byKind.place.length,
          name: byKind.name.length,
        },
        groups: groups.slice(0, 60),
      },
      missing: {
        phone: Number(m.sans_telephone ?? 0),
        email: Number(m.sans_email ?? 0),
        city: Number(m.sans_ville ?? 0),
        unassigned: Number(m.non_assigne ?? 0),
      },
      undeterminedLanguage: Number(undetermined[0]?.n ?? 0),
      staleNotes: Number(stale[0]?.n ?? 0),
      // Aucune de ces villes ne bloque une action : l'admin peut affecter
      // manuellement, ignorer l'alerte ou travailler la file partagée.
      cityCoverage,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Data quality error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------------------------------------------------------------------------
// VILLES — alias (D14). Admin uniquement ; aucune affectation automatique.
// ---------------------------------------------------------------------------

const cityAliasSchema = z.object({
  alias: z.string().trim().min(1).max(120),
  canonical: z.string().trim().min(1).max(120),
});

router.get('/admin/city-aliases', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ aliases: await listCityAliases() });
  } catch (error) {
    console.error('City aliases list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/admin/city-aliases', ...admin, validate(cityAliasSchema), async (req: AuthRequest, res: Response) => {
  try {
    const mutation = await upsertCityAlias({
      alias: req.body.alias,
      canonical: req.body.canonical,
      createdBy: req.user!.userId,
    });
    await audit({
      entity: 'city_alias',
      entityId: null,
      action: 'create',
      actorUserId: req.user!.userId,
      before: mutation.before,
      after: { ...mutation.alias, updatedContacts: mutation.updatedContacts },
    });
    res.status(mutation.before ? 200 : 201).json({
      alias: mutation.alias,
      updatedContacts: mutation.updatedContacts,
    });
  } catch (error) {
    if (error instanceof CityError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    console.error('City alias create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/admin/city-aliases/:aliasKey', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const deleted = await deleteCityAlias(req.params.aliasKey);
    await audit({
      entity: 'city_alias',
      entityId: null,
      action: 'delete',
      actorUserId: req.user!.userId,
      before: deleted,
      after: null,
    });
    res.json({ deleted: true, aliasKey: deleted.aliasKey });
  } catch (error) {
    if (error instanceof CityError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    console.error('City alias delete error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

const mergeSchema = z.object({
  contactId: z.number().int().positive(),
  survivorId: z.number().int().positive(),
});

/**
 * Enfants d'un prospect : tout ce qui pointe vers contacts.id et qui devient
 * invisible dès que le prospect est archivé, car TOUTES les vues filtrent
 * `archived_at IS NULL` (server/utils/today.ts:57,76,88,96 et quality.ts
 * ligne du prévisionnel). Un enfant laissé sur le doublon archivé est donc de
 * l'historique commercial perdu du côté du survivant.
 */
const CHILD_TABLES = [
  { key: 'deals', label: 'devis' },
  { key: 'calls', label: 'appels' },
  { key: 'referrals', label: 'parrainages' },
  { key: 'meetings', label: 'rendez-vous' },
  { key: 'notes', label: 'notes internes' },
  { key: 'stages', label: 'étapes de pipeline' },
  { key: 'quotes', label: 'liens de devis' },
] as const;

type ChildCounts = Record<(typeof CHILD_TABLES)[number]['key'], number>;

/** `db` ou le `tx` d'une transaction : même surface `execute`. */
type SqlRunner = Pick<typeof db, 'execute'>;

/**
 * Un seul aller-retour : 7 sous-requêtes scalaires, toutes indexées sur
 * contact_id. `exec` permet de relancer le contrôle DANS la transaction de
 * fusion, sinon un appel logué entre le contrôle et le commit traverserait.
 */
async function countChildren(contactId: number, exec: SqlRunner = db): Promise<ChildCounts> {
  const res = (await exec.execute(sql`
    SELECT
      (SELECT count(*)::int FROM deals                  WHERE contact_id = ${contactId}) AS deals,
      (SELECT count(*)::int FROM calls                  WHERE contact_id = ${contactId}) AS calls,
      (SELECT count(*)::int FROM referrals              WHERE source_contact_id = ${contactId}) AS referrals,
      (SELECT count(*)::int FROM meetings               WHERE contact_id = ${contactId}) AS meetings,
      (SELECT count(*)::int FROM contact_notes          WHERE contact_id = ${contactId}) AS notes,
      (SELECT count(*)::int FROM contact_stage_history  WHERE contact_id = ${contactId}) AS stages,
      (SELECT count(*)::int FROM quote_links            WHERE contact_id = ${contactId}) AS quotes`)) as { rows?: any[] };
  const [row] = res?.rows ?? [];
  return {
    deals: Number(row?.deals ?? 0),
    calls: Number(row?.calls ?? 0),
    referrals: Number(row?.referrals ?? 0),
    meetings: Number(row?.meetings ?? 0),
    notes: Number(row?.notes ?? 0),
    stages: Number(row?.stages ?? 0),
    quotes: Number(row?.quotes ?? 0),
  };
}

/**
 * Refus métier « la fusion n'a pas eu lieu » : permet à la route de répondre
 * 409 (explication actionnable) au lieu d'un 500 opaque, et garantit que la
 * transaction a bien été ANNULÉE.
 */
class MergeRefused extends Error {
  constructor(message: string, readonly conflict?: Record<string, unknown>) {
    super(message);
    this.name = 'MergeRefused';
  }
}

/**
 * Fusion de doublons : le survivant garde son id, le doublon est fusionné puis
 * archivé — jamais supprimé : la traçabilité prime (revDSG).
 *
 * F3 — OPTION (b) CHOISIE : « refuser si le doublon porte un historique ».
 *   Option (a) (re-parenter deals/calls/referrals/meetings/notes vers le
 *   survivant dans la même transaction) a été écartée, pour trois raisons :
 *   1. REVERSIBILITÉ — c'est la raison décisive. `unmerge` existe parce que les
 *      fusions sont des erreurs. Après un re-parentage, on ne sait plus quelles
 *      lignes appartenaient au doublon : l'annulation devient impossible ou
 *      destructrice. On troque la traçabilité (le principe même du fichier,
 *      cf. « jamais supprimé ») contre un confort d'affichage.
 *   2. RÉÉCRITURE D'HISTORIQUE — un appel, un devis ou une note est une preuve
 *      commerciale datée. Le rattacher au survivant le rend mensonger dès que
 *      les deux lignes n'étaient pas la même entreprise (c'est précisément le
 *      cas que la console qualité n'arbitre pas). En cas de litige, on ne peut
 *      plus répondre « à quel prospect appartenait cet appel ? ».
 *   3. SILENCE — le re-parentage est invisible pour l'admin et invisible dans
 *      l'audit. Il change des faits sans laisser de trace exploitable.
 *   Le refus, lui, est explicite, actionnable (le détail par table est renvoyé
 *   dans la réponse) et sans conséquence. Il reste À FAIRE : le re-parentage,
 *   qui doit réécrire en plus la table de correspondance pour rester
 *   réversible. Tant qu'il n'existe pas, on préfère un 409 à une perte.
 *
 * F2 — L'ensemble (archivage du doublon + héritage des champs + journal
 *   d'audit) est écrit dans UNE transaction. Avant, une coupure au milieu
 *   (redémarrage du conteneur, timeout réseau, erreur SQL sur la 2e ou la 3e
 *   instruction) laissait un état intermédiaire indéfendable : doublon archivé
 *   sans survivant renseigné, ou survivant amputé de ses champs sans doublon
 *   archivé — et le compteur de doublons de la console qualité (« archivé ⇔
 *   non compté ») ne tient plus.
 */
router.post('/admin/data-quality/merge', ...admin, validate(mergeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, survivorId } = req.body as { contactId: number; survivorId: number };
    if (contactId === survivorId) {
      res.status(400).json({ error: 'Le doublon et le survivant doivent différer' });
      return;
    }
    const rows = await db.select().from(contacts).where(inArray(contacts.id, [contactId, survivorId]));
    const dup = rows.find((c) => c.id === contactId);
    const survivor = rows.find((c) => c.id === survivorId);
    if (!dup || !survivor) {
      res.status(404).json({ error: 'Prospect introuvable' });
      return;
    }
    // Un doublon déjà fusionné, ou un survivant lui-même archivé/fusionné,
    // empilerait les fusions en chaîne : `unmerge` ne sait défaire qu'un seul
    // niveau, et la console qualité afficherait un groupe fantôme. On refuse.
    if (dup.archivedAt != null || dup.mergedInto != null) {
      res.status(409).json({ error: 'Ce prospect est déjà archivé ou déjà fusionné' });
      return;
    }
    if (survivor.archivedAt != null || survivor.mergedInto != null) {
      res.status(409).json({ error: 'Le survivant choisi est archivé ou lui-même fusionné' });
      return;
    }

    // F3 (option b) : le doublon doit être « vierge » d'historique, sinon la
    // fusion ferait disparaître cet historique de toutes les vues actives.
    const children = await countChildren(contactId);
    const blocking = CHILD_TABLES.filter((t) => children[t.key] > 0);
    if (blocking.length > 0) {
      res.status(409).json({
        error: 'Fusion refusée : ce doublon porte déjà un historique commercial. '
          + 'L’archiver le ferait disparaître de toutes les vues (elles filtrent sur les prospects actifs).',
        blocking: blocking.map((t) => ({ table: t.key, label: t.label, count: children[t.key] })),
        pending: 'Le transfert de l’historique du doublon vers le survivant reste à implémenter.',
      });
      return;
    }

    const before = { duplicate: dup, survivor };

    // Le survivant hérite des champs manquants (le meilleur de chaque).
    const patch: Record<string, any> = {};
    if (!survivor.phone && dup.phone) patch.phone = dup.phone;
    if (!survivor.email && dup.email) patch.email = dup.email;
    if (!survivor.city && dup.city) patch.city = dup.city;
    if (!survivor.activity && dup.activity) patch.activity = dup.activity;
    if (!survivor.language && dup.language) patch.language = dup.language;
    if (!survivor.notes && dup.notes) patch.notes = dup.notes;

    let after = survivor;
    let queueCleanup = { contactIds: [] as number[], skippedItems: 0, releasedClaims: 0 };
    try {
      const merged = await db.transaction(async (tx) => {
        const now = new Date();

        // Verrou d'agrégat AVANT les verrous de ligne : la fusion touche le
        // doublon, sa file et ses claims, exactement comme l'archivage.
        await acquireContactAggregateLocksInTx(tx, [contactId, survivorId]);

        // Le doublon pointe vers le survivant : toute requête future sait qui
        // est qui. La clause `IS NULL` referme la fenêtre entre le SELECT de
        // contrôle ci-dessus et cet UPDATE (fusion concurrente) : si la ligne a
        // bougé entre-temps, 0 ligne touchée ⇒ on annule tout, trace comprise.
        const touched = await tx.update(contacts)
          .set({ mergedInto: survivorId, archivedAt: now, archivedBy: req.user!.userId, updatedAt: now })
          .where(and(
            eq(contacts.id, contactId),
            isNull(contacts.archivedAt),
            isNull(contacts.mergedInto),
          ))
          .returning({ id: contacts.id });
        if (touched.length === 0) {
          throw new MergeRefused('Ce prospect a été archivé ou fusionné entre-temps : fusion annulée');
        }

        // Le doublon sort du périmètre actif : claims libérés et items
        // actionnables passés par l'exécuteur système (`skip`), dans la même
        // transaction. Fait AVANT le second contrôle d'historique : si la
        // clôture d'une session active produit un appel, la fusion est refusée
        // et le ROLLBACK annule aussi ce nettoyage.
        const cleanup = await cleanupContactQueueInTx(tx, {
          contactIds: [contactId],
          actorUserId: req.user!.userId,
          reason: 'merged',
          outcome: 'merged',
        });

        // F3 : second contrôle, cette fois DANS la transaction. Le premier
        // (avant) sert à renvoyer un 409 lisible ; celui-ci garantit que rien
        // n'a été logué sur le doublon pendant l'ouverture de la transaction.
        const stillEmpty = await countChildren(contactId, tx as unknown as SqlRunner);
        const late = CHILD_TABLES.filter((t) => stillEmpty[t.key] > 0);
        if (late.length > 0) {
          throw new MergeRefused(
            'Fusion refusée : un historique a été ajouté à ce doublon pendant l’opération.',
            { blocking: late.map((t) => ({ table: t.key, label: t.label, count: stillEmpty[t.key] })) },
          );
        }

        let updated = survivor;
        if (Object.keys(patch).length > 0) {
          const [row] = await tx.update(contacts).set({ ...patch, updatedAt: now })
            .where(eq(contacts.id, survivorId)).returning();
          updated = row ?? survivor;
        }

        // Le journal d'audit est écrit DANS la transaction, et non après :
        // audit_log est la preuve de l'historique commercial, une fusion sans
        // trace vaut moins qu'une fusion refusée. Ici, l'insertion échoue =>
        // le ROLLBACK annule la fusion elle-même.
        await tx.insert(auditLog).values({
          entity: 'contact',
          entityId: survivorId,
          action: 'merge',
          actorUserId: req.user!.userId,
          before: before as any,
          after: {
            survivor: updated,
            merged: contactId,
            inheritedFields: Object.keys(patch),
            queueCleanup: cleanup,
          } as any,
        });
        return { updated, cleanup };
      });
      after = merged.updated;
      queueCleanup = merged.cleanup;
    } catch (err) {
      if (err instanceof MergeRefused) {
        res.status(409).json({ error: err.message, ...(err.conflict ?? {}) });
        return;
      }
      throw err;
    }

    // emitEvent reste APRÈS le COMMIT : il diffuse sur un bus en mémoire et
    // lit les contacts via une autre connexion du pool, donc hors transaction.
    // L'annoncer avant le commit exposerait un événement « fusion » pour une
    // fusion annulée. Une panne entre COMMIT et diffusion se paie en temps
    // réel manquant (l'audit, lui, est déjà garanti).
    await emitEvent({
      req,
      kind: 'contact.updated',
      contactIds: [survivorId],
      summary: `Doublon fusionné : « ${dup.businessName} » → « ${survivor.businessName} »`,
      payload: { mergedId: contactId, survivorId, queueCleanup },
    });
    res.json({
      ok: true,
      survivor: after,
      mergedId: contactId,
      inherited: Object.keys(patch),
      queueCleanup,
    });
  } catch (error) {
    console.error('Merge error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Inverser une fusion : le doublon redevient actif (Oubli réel).
 *
 * INTÉGRITÉ DE L'AUDIT (F1). Cette route est la contrepartie de `merge`, donc
 * elle écrit dans audit_log. Elle ne peut pas laisser un tiers fabriquer une
 * trace : avant, elle dé-archivait N'IMPORTE QUEL id transmis par un admin et
 * journalisait `mergedInto = survivorId`, la valeur REÇUE, jamais celle lue en
 * base — la base de preuve commerciale devenait donc falsifiable à la main.
 * Trois verrous :
 * 1. `survivorId` n'est plus une DONNÉE mais une PRÉDICATE : l'UPDATE est
 *    conditionné à `merged_into = survivorId`. Un id qui n'est pas réellement
 *    issu d'une fusion vers ce survivant ne modifie aucune ligne.
 * 2. La ligne doit être ARCHIVÉE *ET* FUSIONNÉE. Sans ce test, la route
 *    servait de « dés-archive » général, capable de faire réapparaître un
 *    prospect archivé pour une tout autre raison (opt-out, erreur de saisie).
 * 3. L'audit journalise `mergedInto` / `archivedAt` / `archivedBy` LUS EN BASE
 *    (`prior`), pas la valeur de l'appelant. Même si les deux coïncident, la
 *    valeur écrite est celle que la base a réellement servie.
 * L'écriture est atomique (UPDATE + audit dans une transaction) : pas de
 * « dés-archivé sans trace », comme il n'y a plus de « fusion sans trace ».
 */
router.post('/admin/data-quality/unmerge', ...admin, validate(mergeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, survivorId } = req.body as { contactId: number; survivorId: number };
    if (contactId === survivorId) {
      res.status(400).json({ error: 'Le doublon et le survivant doivent différer' });
      return;
    }

    // 1. Lecture de l'état réel AVANT toute écriture.
    const [prior] = await db.select().from(contacts).where(eq(contacts.id, contactId));
    if (!prior) {
      res.status(404).json({ error: 'Prospect introuvable' });
      return;
    }
    // 2. Verrou : rien à annuler si la ligne n'a pas été archivée par une fusion.
    if (prior.mergedInto == null || prior.archivedAt == null) {
      res.status(409).json({
        error: 'Ce prospect n’a pas été fusionné : annulation refusée (rien à annuler).',
        mergedInto: prior.mergedInto,
        archived: prior.archivedAt != null,
      });
      return;
    }
    // 3. Verrou : le survivant annoncé est-il celui enregistré en base ?
    //    On renvoie le VRAI survivant (lu en base), jamais celui de l'appelant.
    if (prior.mergedInto !== survivorId) {
      res.status(409).json({
        error: 'Ce prospect a été fusionné dans un autre survivant : annulation refusée.',
        actualSurvivorId: prior.mergedInto,
      });
      return;
    }

    let row: typeof prior = prior;
    try {
      row = await db.transaction(async (tx) => {
        const now = new Date();
        // Les trois conditions du verrou sont réappliquées dans le WHERE : la
        // transaction referme la fenêtre entre la lecture et l'écriture.
        const [restored] = await tx.update(contacts)
          .set({ mergedInto: null, archivedAt: null, archivedBy: null, updatedAt: now })
          .where(and(
            eq(contacts.id, contactId),
            eq(contacts.mergedInto, survivorId),
            isNotNull(contacts.archivedAt),
          ))
          .returning();
        if (!restored) {
          throw new MergeRefused('Ce prospect n’est plus dans cet état : annulation refusée.');
        }
        await tx.insert(auditLog).values({
          entity: 'contact',
          entityId: contactId,
          action: 'unmerge',
          actorUserId: req.user!.userId,
          // VALEURS LUES EN BASE (`prior`), pas celles envoyées par l'appelant.
          before: {
            mergedInto: prior.mergedInto,
            archivedAt: prior.archivedAt,
            archivedBy: prior.archivedBy,
          } as any,
          after: { mergedInto: null, archivedAt: null, archivedBy: null } as any,
        });
        return restored;
      });
    } catch (err) {
      if (err instanceof MergeRefused) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }

    res.json({ ok: true, contact: row });
  } catch (error) {
    console.error('Unmerge error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Prévisionnel ----------

router.get('/admin/forecast', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const [openRows, probs] = await Promise.all([
      // La probabilité est celle de l'ÉTAPE commerciale (contacts.stage) ;
      // deals.status décrit l'état du devis (en_cours/signe), pas l'étape.
      run(sql`
        SELECT d.assigned_to, c.stage, count(*)::int AS n, COALESCE(sum(d.amount), 0) AS amount
        FROM deals d
        JOIN contacts c ON c.id = d.contact_id
        WHERE d.status = 'en_cours' AND c.archived_at IS NULL
        GROUP BY d.assigned_to, c.stage`),
      db.select().from(stageProbabilities),
    ]);
    const p = new Map(probs.map((r) => [r.stage, Number(r.probability)]));
    const getP = (stage: string) => p.get(stage) ?? 0.1;

    // Scénarios : bas = 60 % des poids, central = poids, haut = 140 %.
    const scale = (k: number) => (x: number) => Math.round(x * k * 100) / 100;
    const byStage = new Map<string, { amount: number; weighted: number; count: number }>();
    const byRep = new Map<number, { amount: number; weighted: number; count: number; name: string }>();

    for (const r of openRows) {
      const weighted = Number(r.amount) * getP(r.stage);
      const stage = byStage.get(r.stage) ?? { amount: 0, weighted: 0, count: 0 };
      stage.amount += Number(r.amount); stage.weighted += weighted; stage.count += r.n;
      byStage.set(r.stage, stage);
      if (r.assigned_to != null) {
        const rep = byRep.get(r.assigned_to) ?? { amount: 0, weighted: 0, count: 0, name: '' };
        rep.amount += Number(r.amount); rep.weighted += weighted; rep.count += r.n;
        byRep.set(r.assigned_to, rep);
      }
    }
    const repNames = new Map((await db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));

    const totalAmount = [...byStage.values()].reduce((a, v) => a + v.amount, 0);
    const totalWeighted = [...byStage.values()].reduce((a, v) => a + v.weighted, 0);
    const low = scale(0.6)(totalWeighted);
    const high = scale(1.4)(totalWeighted);

    res.json({
      generatedAt: new Date().toISOString(),
      totals: {
        openAmount: totalAmount,
        openDeals: [...byStage.values()].reduce((a, v) => a + v.count, 0),
        scenarios: { low, central: Math.round(totalWeighted * 100) / 100, high },
      },
      byStage: [...byStage.entries()].map(([stage, v]) => ({
        stage, count: v.count, amount: v.amount,
        probability: getP(stage), weighted: Math.round(v.weighted * 100) / 100,
      })).sort((a, b) => b.amount - a.amount),
      byRep: [...byRep.entries()].map(([userId, v]) => ({
        userId, name: repNames.get(userId) ?? `rep #${userId}`, deals: v.count,
        amount: v.amount, weighted: Math.round(v.weighted * 100) / 100,
      })).sort((a, b) => b.weighted - a.weighted),
      probabilities: probs.map((r) => ({ stage: r.stage, probability: Number(r.probability) })),
    });
  } catch (error) {
    console.error('Forecast error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/admin/forecast/probabilities', ...admin, validate(z.object({ probabilities: z.array(z.object({ stage: z.string(), probability: z.number().min(0).max(1) })).min(1) })), async (req: AuthRequest, res: Response) => {
  try {
    const before = await db.select().from(stageProbabilities);
    for (const p of req.body.probabilities) {
      await db.update(stageProbabilities).set({ probability: p.probability, updatedAt: new Date() })
        .where(eq(stageProbabilities.stage, p.stage));
    }
    const after = await db.select().from(stageProbabilities);
    await audit({
      entity: 'stage_probabilities', action: 'update', actorUserId: req.user!.userId,
      before, after,
    });
    res.json({ probabilities: after.map((r) => ({ stage: r.stage, probability: Number(r.probability) })) });
  } catch (error) {
    console.error('Probabilities update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Objectifs (console admin) ----------

router.get('/admin/targets/board', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const periodStart = ((await run(sql`SELECT date_trunc('month', now())::date::text AS s`))[0]?.s) as string;
    const targets = await db.select().from(repTargets).where(eq(repTargets.periodStart, periodStart));
    const done = await run(sql`
      SELECT c.assigned_to,
             (SELECT count(*)::int FROM calls cal WHERE cal.user_id = c.assigned_to AND cal.date >= date_trunc('month', now())) AS calls_done,
             (SELECT count(*)::int FROM calls cal WHERE cal.user_id = c.assigned_to AND cal.date >= date_trunc('month', now()) AND cal.result = 'rdv_obtenu') AS rdv_done,
             (SELECT count(*)::int FROM deals d WHERE d.assigned_to = c.assigned_to AND d.status = 'signe' AND d.signed_at >= date_trunc('month', now())) AS deals_done,
             (SELECT COALESCE(sum(d.amount), 0) FROM deals d WHERE d.assigned_to = c.assigned_to AND d.status = 'signe' AND d.signed_at >= date_trunc('month', now())) AS revenue_done
      FROM (SELECT DISTINCT assigned_to FROM deals WHERE assigned_to IS NOT NULL) c`);
    const reps = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.role, [...AGENT_ROLES]));
    res.json({
      periodStart,
      rows: reps.map((rep) => {
        const t = targets.find((x) => x.userId === rep.id);
        const d = done.find((x) => Number(x.assigned_to) === rep.id);
        const callsDone = Number(d?.calls_done ?? 0);
        const callsTarget = t?.calls ?? 0;
        return {
          userId: rep.id,
          name: rep.name,
          target: t ? { calls: t.calls, rdv: t.rdv, deals: t.deals, revenue: t.revenue } : null,
          progress: {
            calls: callsDone,
            rdv: Number(d?.rdv_done ?? 0),
            deals: Number(d?.deals_done ?? 0),
            revenue: Number(d?.revenue_done ?? 0),
          },
          // Écart en % : sert à l'alerte « personne sous 70 % à J-7 ».
          gapPercent: callsTarget > 0 ? Math.round((callsDone / callsTarget) * 100) : null,
        };
      }),
    });
  } catch (error) {
    console.error('Targets board error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Conformité : export opt-out (preuve LPD) ----------

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  // Protection CSV : séparateur, guillemets, saut de ligne, et neutralisation
  // des formules (=, +, -, @) à l'ouverture dans Excel.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

router.get('/admin/compliance/optouts.csv', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: contacts.id,
        businessName: contacts.businessName,
        city: contacts.city,
        phone: contacts.phone,
        email: contacts.email,
        dncReason: contacts.dncReason,
        updatedAt: contacts.updatedAt,
        archivedAt: contacts.archivedAt,
      })
      .from(contacts)
      .where(sql`COALESCE(${contacts.dnc}, 0) = 1`)
      .orderBy(desc(contacts.updatedAt))
      .limit(10_000);
    const header = 'id,entreprise,ville,telephone,email,motif_optout,date_optout,archive';
    const lines = rows.map((r) => [
      r.id, r.businessName, r.city, r.phone, r.email, r.dncReason,
      new Date(r.updatedAt ?? Date.now()).toISOString(), r.archivedAt ? 'oui' : 'non',
    ].map(csvCell).join(','));
    await audit({
      entity: 'contacts', action: 'export_optouts', actorUserId: _req.user!.userId,
      after: { count: rows.length, at: new Date().toISOString() },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="opt-outs.csv"');
    res.send(`﻿${[header, ...lines].join('\n')}`);
  } catch (error) {
    console.error('Optouts export error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Bornes de lecture du journal d'audit.
 *
 * Elles sont nommées et regroupées ici parce qu'elles engagent des
 * compromis : une page doit rester lisible, un export doit rester ouvrable
 * dans un tableur, et AUCUNE des deux ne doit tronquer en silence.
 *
 * - Page : 100 par défaut (l'ancien plafond), 500 au maximum.
 * - Export : 5 000 lignes, ET par ligne trois cellules bornées — 1 000
 *   caractères pour `avant`/`apres`, 800 pour le résumé `changements`.
 *   Le pire cas (toutes les cellules saturées) est donc de l'ordre de
 *   5 000 × 2,9 ko ≈ 14 Mo, et un historique réel de prospects de
 *   5 000 × 2 ko ≈ 10 Mo. Un CSV de plusieurs Mo est le prix de la preuve
 *   complète ; c'est pour ça qu'il est borné ET que la troncature est
 *   toujours ANNONCÉE : au-delà, on ne coupe jamais en douce, on le dit
 *   (suffixe `TRONQUE_…` dans le nom de fichier, colonne `tronque`,
 *   en-têtes HTTP et trace d'audit).
 */
const AUDIT_PAGE_LIMIT_DEFAULT = 100;
const AUDIT_PAGE_LIMIT_MAX = 500;
const AUDIT_EXPORT_MAX_ROWS = 5_000;
const AUDIT_CELL_MAX_CHARS = 1_000;
/** Le résumé « champ: avant → après » est plus bavard que l'identifiant des champs : budget plus serré. */
const AUDIT_DIFF_MAX_CHARS = 800;

/** Colonnes communes à la lecture JSON et à l'export CSV (mêmes données, donc même preuve). */
const AUDIT_COLUMNS = {
  id: auditLog.id,
  entity: auditLog.entity,
  entityId: auditLog.entityId,
  action: auditLog.action,
  actorUserId: auditLog.actorUserId,
  // Nom figé prioritaire : après suppression du compte, `actorUserId` est NULL
  // et la jointure ne rend plus rien. Le journal doit continuer à nommer
  // l'auteur des modifications, pas se rabattre sur « système ».
  actorName: sql<string | null>`coalesce(${auditLog.actorName}, ${users.name})`,
  createdAt: auditLog.createdAt,
  before: auditLog.before,
  after: auditLog.after,
};

/**
 * Filtres de lecture, partagés par la liste et le CSV : « l'historique de
 * CETTE fiche » se demande et s'exporte avec exactement les mêmes paramètres.
 * `entityId` est ce qui manquait pour suivre un prospect depuis sa fiche —
 * l'index `idx_audit_entity (entity, entity_id, created_at DESC)` couvre
 * déjà ce prédicat, aucun index supplémentaire n'est nécessaire.
 *
 * ⚠️ `entityId` est volontairement INDÉPENDANT de `entity` : les identifiants
 * se partagent entre entités (`entity='users'` et `entity='contact'` ont tous
 * deux des id numériques), donc deviner `entity='contact'` quand le client
 * n'envoie qu'un id CACHERAIT des lignes d'audit au lieu d'en révéler. Pour
 * l'historique d'une fiche, le bon appel est donc
 * `?entity=contact&entityId=<id>`, et la réponse renvoie toujours les
 * filtres réellement appliqués (`filters`) pour que l'appelant puisse le
 * vérifier plutôt que le supposer.
 *
 * L'écran de conformité ajoute deux dimensions sans changer la preuve : QUI a
 * agi (`actorUserId`) et QUAND (`from`/`to`). Les dates nues (`YYYY-MM-DD`)
 * sont interprétées en UTC, la borne haute couvrant toute la journée — sinon
 * un filtre « jusqu'au 24 » exclurait les actions du 24 après minuit.
 */
function auditDate(value: unknown, endOfDay: boolean): Date | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const date = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function auditFilters(query: Record<string, unknown>) {
  const conditions = [];
  const entity = typeof query.entity === 'string' && query.entity.trim() !== '' ? query.entity.trim() : null;
  const entityId = parseId(query.entityId);
  const action = typeof query.action === 'string' && query.action.trim() !== '' ? query.action.trim() : null;
  const actorUserId = parseId(query.actorUserId ?? query.actor);
  const from = auditDate(query.from, false);
  const to = auditDate(query.to, true);
  if (entity) conditions.push(eq(auditLog.entity, entity));
  if (entityId !== null) conditions.push(eq(auditLog.entityId, entityId));
  if (action) conditions.push(eq(auditLog.action, action));
  if (actorUserId !== null) conditions.push(eq(auditLog.actorUserId, actorUserId));
  if (from) conditions.push(gte(auditLog.createdAt, from));
  if (to) conditions.push(lte(auditLog.createdAt, to));
  return {
    conditions,
    entity,
    entityId,
    action,
    actorUserId,
    from: from ? from.toISOString() : null,
    to: to ? to.toISOString() : null,
  };
}

/**
 * Champs dont la valeur a changé entre `before` et `after`.
 *
 * Dérivé à la lecture, jamais stocké : les lignes d'audit écrites avant ce
 * correctif (merge, unmerge, cibles…) restent exploitables sans migration,
 * et `before`/`after` restent la seule source de vérité.
 */
function changedFields(before: any, after: any): string[] {
  // Un tableau n'est pas un objet à comparer champ à champ : sans ce garde,
  // un `before`/`after` de type liste renverrait des index numériques comme
  // s'ils étaient des champs de fiche.
  if (!isPlainJson(before) || !isPlainJson(after)) return [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out: string[] = [];
  for (const k of keys) {
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)) out.push(k);
  }
  return out;
}

function isPlainJson(v: any): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** « stage: identifie → contacte | dnc: 0 → 1 » — lisible sans ouvrir la base. */
function formatDiff(before: any, after: any): string {
  return changedFields(before, after)
    .map((f) => `${f}: ${JSON.stringify(before?.[f] ?? null)} → ${JSON.stringify(after?.[f] ?? null)}`)
    .join(' | ');
}

/**
 * Sérialise une cellule avant/après en la bornant. Une cellule de plusieurs
 * kilo-octets (notes, historique de fusion) rendrait le CSV illisible et le
 * fichier ingérable ; on tronque donc ICI, et on l'annonce dans la cellule
 * elle-même — la ligne complète reste consultable dans l'API ou en base.
 *
 * `max` est paramétré parce que les trois cellules textuelles n'ont pas le
 * même poids : `avant`/`apres` portent la preuve, `changements` n'est qu'un
 * résumé (et se borne donc plus tôt). Sans ce paramètre, un prospect dont les
 * `notes` font 40 ko produirait une cellule de 40 ko dans `changements`
 * alors que la colonne `avant` était, elle, correctement bornée.
 */
function auditCell(value: unknown, max = AUDIT_CELL_MAX_CHARS): string {
  if (value === null || value === undefined) return '';
  let s: string;
  if (typeof value === 'string') s = value;
  else {
    try { s = JSON.stringify(value) ?? ''; } catch { s = String(value); }
  }
  if (s.length <= max) return s;
  const lost = s.length - max;
  return `${s.slice(0, max)}…[tronqué : ${lost} caractère(s) de plus, lire la ligne complète]`;
}

router.get('/admin/audit.csv', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const { conditions, entity, entityId, action } = auditFilters(req.query);
    // Une ligne de plus que le plafond : c'est elle qui dit si l'export est
    // complet ou s'il a été amputationné.
    const rows = await db
      .select(AUDIT_COLUMNS)
      .from(auditLog)
      .leftJoin(users, eq(auditLog.actorUserId, users.id))
      .where(and(...conditions))
      .orderBy(desc(auditLog.id))
      .limit(AUDIT_EXPORT_MAX_ROWS + 1);
    const truncated = rows.length > AUDIT_EXPORT_MAX_ROWS;
    const kept = truncated ? rows.slice(0, AUDIT_EXPORT_MAX_ROWS) : rows;

    // L'export doit permettre de RECONSTITUER ce qui a changé, pas seulement
    // qu'un événement a eu lieu : d'où `avant`, `apres`, les champs touchés et
    // le rendu `champ: avant → après`. L'acteur sort en NOM (l'id seul était
    // illisible) et l'id est conservé en colonne séparée pour les jointures.
    const header = 'horodatage,entite,id,action,acteur,acteur_id,champs_modifies,changements,avant,apres,tronque';
    const lines = kept.map((r) => [
      new Date(r.createdAt ?? Date.now()).toISOString(),
      r.entity,
      r.entityId,
      r.action,
      // Nom figé par le trigger de suppression de compte (voir db/index.ts) :
      // c'est la seule façon de garder l'auteur d'une modification APRÈS la
      // disparition du compte, son `actor_user_id` étant remis à NULL.
      r.actorName ?? (r.actorUserId != null ? `utilisateur #${r.actorUserId} (supprimé)` : 'système'),
      r.actorUserId,
      changedFields(r.before, r.after).join(' '),
      auditCell(formatDiff(r.before, r.after), AUDIT_DIFF_MAX_CHARS),
      auditCell(r.before),
      auditCell(r.after),
      truncated ? 'oui' : 'non',
      // TOUTE cellule passe par csvCell : séparateur, guillemets, retour ligne
      // et neutralisation des formules (=, +, -, @). Les cellules JSON
      // commençant par « { » sont sans danger par construction, mais on ne
      // fait pas confiance à la forme du contenu : la preuve d'audit ne doit
      // pas pouvoir introduire de formule dans le tableur de l'admin.
    ].map(csvCell).join(','));

    // L'export est lui-même un acte d'administration : il se journalise avec
    // son périmètre, pour prouver QUI a sorti QUOI.
    await audit({
      entity: 'audit_log', action: 'export', actorUserId: req.user!.userId,
      after: {
        count: kept.length,
        entity, entityId, action,
        truncated,
        maxRows: AUDIT_EXPORT_MAX_ROWS,
        maxCellChars: AUDIT_CELL_MAX_CHARS,
        maxDiffChars: AUDIT_DIFF_MAX_CHARS,
        at: new Date().toISOString(),
      },
    });

    const filename = [
      'audit',
      entityId !== null ? `contact_${entityId}` : entity,
      truncated ? `TRONQUE_${kept.length}lignes` : null,
    ].filter(Boolean).join('_') + '.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // Pour un appelant programmatique : l'export est-il complet ?
    res.setHeader('X-Audit-Export-Rows', String(kept.length));
    res.setHeader('X-Audit-Export-Truncated', truncated ? 'true' : 'false');
    res.send(`﻿${[header, ...lines].join('\n')}`);
  } catch (error) {
    console.error('Audit export error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/audit', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const { conditions, entity, entityId, action, actorUserId, from, to } = auditFilters(req.query);
    const limit = Math.min(AUDIT_PAGE_LIMIT_MAX, Math.max(1, Number(req.query.limit) || AUDIT_PAGE_LIMIT_DEFAULT));

    // PAGINATION PAR CURSEUR (keyset) sur audit_log.id — pas d'offset.
    //
    // * Un offset saute ou répète des lignes dès qu'une écriture arrive entre
    //   deux appels : sur un journal qui ne fait QUE grossir, l'historique
    //   affiché « bouge » sous les yeux de l'admin et une ligne peut être
    //   manquée. Le curseur est stable.
    // * Le curseur porte sur `id`, colonne BIGSERIAL strictement croissante
    //   allouée à l'insertion : l'ordre de lecture est donc l'ordre réel
    //   d'écriture, sans trou ni doublon, et il est couvert par l'index
    //   primaire. On ne se cale pas sur `created_at` : PostgreSQL y stocke
    //   la microseconde alors que le curseur ne survit qu'au JS Date
    //   (milliseconde) — deux lignes de la même milliseconde seraient alors
    //   arbitrées au hasard et l'une des deux pourrait être perdue.
    const cursor = parseId(req.query.cursor);
    const rows = await db
      .select(AUDIT_COLUMNS)
      .from(auditLog)
      .leftJoin(users, eq(auditLog.actorUserId, users.id))
      .where(and(...(cursor !== null ? [...conditions, lt(auditLog.id, cursor)] : conditions)))
      .orderBy(desc(auditLog.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    res.json({
      audit: page.map((r) => ({
        id: r.id,
        entity: r.entity,
        entityId: r.entityId,
        action: r.action,
        actorUserId: r.actorUserId,
        actorName: r.actorName,
        createdAt: r.createdAt,
        before: r.before ?? null,
        after: r.after ?? null,
        // Dérivé, non stocké : le lecteur sait quoi regarder sans having à
        // comparer deux JSON à la main.
        changedFields: changedFields(r.before, r.after),
      })),
      limit,
      hasMore,
      // `null` = fin du journal : plus rien à lire, pas de troncature muette.
      nextCursor: hasMore ? String(page[page.length - 1].id) : null,
      filters: { entity, entityId, action, actorUserId, from, to },
    });
  } catch (error) {
    console.error('Audit list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Purge par politique de rétention ----------

/**
 * DURÉE DE CONSERVATION DE L'AUDIT — point d'entrée unique de la politique.
 *
 * ATTENTION — NE PAS CHANGER ICI SANS ARBITRAGE CLIENT : un arbitrage est en
 * cours sur la durée (365 j aujourd'hui, voir `server/db/index.ts`, commentaire
 * « Conservé 1 an »). La valeur n'est écrite qu'ici, et l'endpoint continue
 * d'accepter un `auditDays` explicite dans le corps de la purge : modifier
 * ce constant change la valeur par défaut, pas le contrat.
 *
 * (La borne basse/zéro du filtre reste dans la route : c'est l'action
 * destructive, pas la politique.)
 */
const RETENTION_AUDIT_DAYS_DEFAULT = 1095;

/**
 * Données de recrutement : 12 mois après la dernière action. Une demande
 * refusée, expirée ou convertie n'a plus de base légale au-delà ; les tokens
 * suivent en cascade. La valeur est alignée sur la promesse faite aux recrues.
 */
export const RETENTION_RECRUITMENT_DAYS_DEFAULT = RECRUITMENT_RETENTION_DAYS;

const purgeSchema = z.object({
  confirm: z.literal(true),
  eventsDays: z.number().int().min(1).max(3650).optional(),
  // Plancher à 3 ans : le journal d'audit est présenté comme la preuve des
  // décisions, pas comme un cache. Un admin ne doit pas pouvoir effacer sa
  // propre trace en réglant la purge à quelques jours.
  auditDays: z.number().int().min(1095).max(3650).optional(),
  recruitmentDays: z.number().int().min(1).max(3650).optional(),
});

// Quota ciblé (5 / 15 min, clé IP + admin), posé après le contrôle de rôle et
// AVANT `validate` : une purge est destructive et lourde (deux DELETE ...
// RETURNING), la seule barrière produit (`confirm: true`) est dans le corps —
// elle ne protège pas d'une boucle d'appels valides.
router.post('/admin/retention/purge', ...admin, retentionPurgeLimiter, validate(purgeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const eventsDays = req.body.eventsDays ?? 90;
    const auditDays = req.body.auditDays ?? RETENTION_AUDIT_DAYS_DEFAULT;
    const recruitmentDays = req.body.recruitmentDays ?? RETENTION_RECRUITMENT_DAYS_DEFAULT;
    const eventsCut = new Date(Date.now() - eventsDays * 86_400_000);
    const auditCut = new Date(Date.now() - auditDays * 86_400_000);
    const [ev, au, recruitmentDeleted] = await Promise.all([
      db.delete(activityEvents).where(lt(activityEvents.createdAt, eventsCut)).returning({ id: activityEvents.id }),
      db.delete(auditLog).where(lt(auditLog.createdAt, auditCut)).returning({ id: auditLog.id }),
      purgeRecruitmentRetention(recruitmentDays),
    ]);
    await audit({
      entity: 'retention', action: 'purge', actorUserId: req.user!.userId,
      before: { eventsDays, auditDays, recruitmentDays },
      after: {
        eventsDeleted: ev.length,
        auditDeleted: au.length,
        recruitmentDeleted,
        at: new Date().toISOString(),
      },
    });
    res.json({
      eventsDeleted: ev.length,
      auditDeleted: au.length,
      recruitmentDeleted,
      eventsDays,
      auditDays,
      recruitmentDays,
    });
  } catch (error) {
    console.error('Retention purge error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Aperçu « à purge » sans rien supprimer (l'admin décide en connaissance de cause). */
router.get('/admin/retention/preview', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const eventsDays = Number(req.query.eventsDays) || 90;
    const auditDays = Number(req.query.auditDays) || RETENTION_AUDIT_DAYS_DEFAULT;
    const recruitmentDays = Number(req.query.recruitmentDays) || RETENTION_RECRUITMENT_DAYS_DEFAULT;
    const [ev, au, recruitment] = await Promise.all([
      db.select({ n: sql<number>`count(*)::int` }).from(activityEvents)
        .where(lt(activityEvents.createdAt, new Date(Date.now() - eventsDays * 86_400_000))),
      db.select({ n: sql<number>`count(*)::int` }).from(auditLog)
        .where(lt(auditLog.createdAt, new Date(Date.now() - auditDays * 86_400_000))),
      countRecruitmentRetention(recruitmentDays),
    ]);
    res.json({
      events: Number(ev[0]?.n ?? 0),
      audit: Number(au[0]?.n ?? 0),
      recruitment,
      eventsDays,
      auditDays,
      recruitmentDays,
    });
  } catch (error) {
    console.error('Retention preview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;