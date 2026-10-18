import { Router, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  activityEvents, auditLog, contactNotes, contacts, deals, meetings, repTargets,
  stageProbabilities, users,
} from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { retentionPurgeLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { audit } from '../utils/audit.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';

/**
 * Pilotage & qualité (cahier des charges §4 A-P0-5/A-P1-7/8/9, P4) :
 * console de données, fusion de doublons, prévisionnel pondéré, export de
 * conformité opt-out, journal d'audit, purge par politique de rétention.
 */
const router = Router();
const admin = [authMiddleware, requireRole('admin')] as const;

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
    const [dupPhone, dupEmail, dupPlace, dupName, missing, undetermined, stale] = await Promise.all([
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
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Data quality error:', error);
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
    try {
      after = await db.transaction(async (tx) => {
        const now = new Date();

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
          after: { survivor: updated, merged: contactId, inheritedFields: Object.keys(patch) } as any,
        });
        return updated;
      });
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
      payload: { mergedId: contactId, survivorId },
    });
    res.json({ ok: true, survivor: after, mergedId: contactId, inherited: Object.keys(patch) });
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
    const reps = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.role, 'demarcheur'));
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

// ---------- Conformité : export opt-out (preuve LOPD) ----------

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

router.get('/admin/audit.csv', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(auditLog).orderBy(desc(auditLog.createdAt)).limit(10_000);
    const header = 'horodatage,entite,id,action,acteur';
    const lines = rows.map((r) => [
      new Date(r.createdAt ?? Date.now()).toISOString(), r.entity, r.entityId, r.action, r.actorUserId,
    ].map(csvCell).join(','));
    await audit({ entity: 'audit_log', action: 'export', actorUserId: _req.user!.userId, after: { count: rows.length } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="audit.csv"');
    res.send(`﻿${[header, ...lines].join('\n')}`);
  } catch (error) {
    console.error('Audit export error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/audit', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const entity = req.query.entity ? String(req.query.entity) : null;
    const rows = await db
      .select({
        id: auditLog.id, entity: auditLog.entity, entityId: auditLog.entityId,
        action: auditLog.action, actorUserId: auditLog.actorUserId, actorName: users.name,
        createdAt: auditLog.createdAt,
      })
      .from(auditLog)
      .leftJoin(users, eq(auditLog.actorUserId, users.id))
      .where(entity ? eq(auditLog.entity, entity) : undefined)
      .orderBy(desc(auditLog.createdAt))
      .limit(100);
    res.json({ audit: rows });
  } catch (error) {
    console.error('Audit list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Purge par politique de rétention ----------

const purgeSchema = z.object({
  confirm: z.literal(true),
  eventsDays: z.number().int().min(1).max(3650).optional(),
  auditDays: z.number().int().int().min(1).max(3650).optional(),
});

// Quota ciblé (5 / 15 min, clé IP + admin), posé après le contrôle de rôle et
// AVANT `validate` : une purge est destructive et lourde (deux DELETE ...
// RETURNING), la seule barrière produit (`confirm: true`) est dans le corps —
// elle ne protège pas d'une boucle d'appels valides.
router.post('/admin/retention/purge', ...admin, retentionPurgeLimiter, validate(purgeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const eventsDays = req.body.eventsDays ?? 90;
    const auditDays = req.body.auditDays ?? 365;
    const eventsCut = new Date(Date.now() - eventsDays * 86_400_000);
    const auditCut = new Date(Date.now() - auditDays * 86_400_000);

    const [ev, au] = await Promise.all([
      db.delete(activityEvents).where(lt(activityEvents.createdAt, eventsCut)).returning({ id: activityEvents.id }),
      db.delete(auditLog).where(lt(auditLog.createdAt, auditCut)).returning({ id: auditLog.id }),
    ]);
    await audit({
      entity: 'retention', action: 'purge', actorUserId: req.user!.userId,
      before: { eventsDays, auditDays },
      after: { eventsDeleted: ev.length, auditDeleted: au.length, at: new Date().toISOString() },
    });
    res.json({ eventsDeleted: ev.length, auditDeleted: au.length, eventsDays, auditDays });
  } catch (error) {
    console.error('Retention purge error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Aperçu « à purge » sans rien supprimer (l'admin décide en connaissance de cause). */
router.get('/admin/retention/preview', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const eventsDays = Number(req.query.eventsDays) || 90;
    const auditDays = Number(req.query.auditDays) || 365;
    const [ev, au] = await Promise.all([
      db.select({ n: sql<number>`count(*)::int` }).from(activityEvents)
        .where(lt(activityEvents.createdAt, new Date(Date.now() - eventsDays * 86_400_000))),
      db.select({ n: sql<number>`count(*)::int` }).from(auditLog)
        .where(lt(auditLog.createdAt, new Date(Date.now() - auditDays * 86_400_000))),
    ]);
    res.json({
      events: Number(ev[0]?.n ?? 0),
      audit: Number(au[0]?.n ?? 0),
      eventsDays,
      auditDays,
    });
  } catch (error) {
    console.error('Retention preview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;