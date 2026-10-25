import { Router, Response } from 'express';
import { sql, count, countDistinct, sum, eq, and, gte, lte, inArray, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts, calls, deals } from '../db/schema.js';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { resolveRange, previousRange, trend } from '../utils/dateRange.js';
import { dueActions, HOT_PHONE_AFTER_DAYS, STALE_QUOTE_AFTER_DAYS } from '../utils/actions.js';
import { isAdmin } from '../utils/ownership.js';
import { getContactMetrics, portfolioContactCondition } from '../services/metrics.js';

/**
 * Reporting endpoints for the dashboard.
 *
 * Additive by design: every route here is new. The pre-existing /summary,
 * /pipeline, /performance and /activity contracts are consumed by the mobile PWA
 * and were left untouched, which is exactly the mistake that broke the mobile
 * dashboard once already.
 */

const router = Router();

const SIGNED = 'signe';
const IN_PROGRESS = 'en_cours';
// A lead is "qualified" once it reaches a stage where a commercial conversation
// started, whatever the outcome afterwards.
const QUALIFIED_STAGES = ['interesse', 'rdv_programme', 'proposition_envoyee', 'signe'];

/** Contacts the caller is allowed to see, as a drizzle condition. */
function ownedDeals(req: AuthRequest, userId: number) {
  return isAdmin(req.user) ? sql`1=1` : sql`${deals.assignedTo} = ${userId}`;
}

function inPeriod(column: any, from: Date, to: Date) {
  return and(gte(column, from), lte(column, to));
}

/**
 * Level 1 — the vital metrics: signed revenue, open quotes and closing rate,
 * each with its change against the previous period of equal length.
 */
router.get('/kpis', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const prev = previousRange(range);
    const userId = req.user!.userId;

    const revenueFor = async (from: Date, to: Date) => {
      const row = (await db
        .select({ value: sum(deals.amount) })
        .from(deals)
        .where(and(
          ownedDeals(req, userId),
          eq(deals.status, SIGNED),
          inPeriod(deals.signedAt, from, to),
        )))[0]?.value;
      return Number(row ?? 0);
    };

    const countsFor = async (from: Date, to: Date) => {
      const row = (await db
        .select({
          created: count(),
          signed: sql<number>`count(*) FILTER (WHERE ${deals.status} = ${SIGNED})`,
        })
        .from(deals)
        .where(and(ownedDeals(req, userId), inPeriod(deals.createdAt, from, to))))[0];
      const created = Number(row?.created ?? 0);
      const signed = Number(row?.signed ?? 0);
      return { created, signed, closingRate: created > 0 ? Math.round((signed / created) * 100) : null };
    };

    // Open quotes are a stock, not a flow: they are not filtered by period.
    const openRow = (await db
      .select({ value: count(), amount: sum(deals.amount) })
      .from(deals)
      .where(and(ownedDeals(req, userId), eq(deals.status, IN_PROGRESS))))[0];

    const [revenue, prevRevenue, current, previous] = await Promise.all([
      revenueFor(range.from, range.to),
      revenueFor(prev.from, prev.to),
      countsFor(range.from, range.to),
      countsFor(prev.from, prev.to),
    ]);

    res.json({
      range,
      previousRange: prev,
      revenueSigned: revenue,
      revenueTrend: trend(revenue, prevRevenue),
      openQuotes: {
        count: Number(openRow?.value ?? 0),
        amount: Number(openRow?.amount ?? 0),
      },
      closingRate: current.closingRate,
      closingRateTrend: trend(current.closingRate ?? 0, previous.closingRate ?? 0),
      dealsCreated: current.created,
      dealsSigned: current.signed,
    });
  } catch (error) {
    console.error('Dashboard kpis error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Level 2 — the sales funnel, over the stages the CRM actually records:
 * prospects, contacted, qualified, quotes sent, contracts signed.
 *
 * Visit and inbound-request counts are deliberately absent: nothing in this
 * database records website traffic, so those two rungs would only ever read zero.
 *
 * Widths are meant to be read relative to the previous step, not to the first:
 * with tens of thousands of prospects and a handful of signatures, bars scaled to
 * the top would flatten every other step to nothing.
 */
router.get('/funnel', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;

    // E0.2 : le premier étage de l'entonnoir est le portefeuille canonique
    // (actif, non DNC, téléphone présent), pas le stock brut non archivé.
    // Les clients du dashboard retrouvent donc exactement le chiffre de
    // Prospects et du Pipeline.
    const contactMetrics = await getContactMetrics(req.user!);
    const portfolio = portfolioContactCondition(req.user!);

    const [contactedRow, qualifiedRow, quotesRow, signedRow] = await Promise.all([
      // Contactés : appels du périmètre ET prospects du portefeuille. Sans la
      // jointure contacts, un appel sur une fiche archivée/DNC gonflait
      // l'entonnoir au-dessus du premier étage.
      db.select({ value: countDistinct(calls.contactId) }).from(calls)
        .innerJoin(contacts, eq(calls.contactId, contacts.id))
        .where(and(
          portfolio,
          isAdmin(req.user) ? sql`1=1` : eq(calls.userId, userId),
        )),
      db.select({ value: count() }).from(contacts).where(and(
        portfolio,
        inArray(contacts.stage, QUALIFIED_STAGES),
      )),
      db.select({ value: count() }).from(deals).where(and(
        ownedDeals(req, userId),
        inPeriod(deals.createdAt, range.from, range.to),
      )),
      db.select({ value: count() }).from(deals).where(and(
        ownedDeals(req, userId),
        eq(deals.status, SIGNED),
        inPeriod(deals.createdAt, range.from, range.to),
      )),
    ]);

    const value = (r: any) => Number(r?.value ?? 0);
    const stages = [
      { key: 'prospects', label: 'Prospects', value: contactMetrics.totals.portfolio },
      { key: 'contactes', label: 'Contactés', value: value(contactedRow[0]) },
      { key: 'qualifies', label: 'Qualifiés', value: value(qualifiedRow[0]) },
      { key: 'devis', label: 'Devis envoyés', value: value(quotesRow[0]) },
      { key: 'signes', label: 'Contrats signés', value: value(signedRow[0]) },
    ];

    // Conversion against the previous step: the reading that exposes friction.
    const steps = stages.map((stage, index) => {
      const previous = index > 0 ? stages[index - 1].value : null;
      return {
        ...stage,
        // Left unrounded on purpose: 4 contacted out of 39,254 is 0.01%, and
        // rounding it to 0% reads as "nobody". The client formats it.
        conversionFromPrevious: previous && previous > 0
          ? (stage.value / previous) * 100
          : null,
      };
    });

    // The leaky step is the one that loses the most, not the smallest bar: with
    // 39k prospects and a handful of calls, every absolute number is dominated
    // by the first stage.
    let friction: { from: string; to: string; label: string; conversion: number } | null = null;
    for (let i = 1; i < steps.length; i += 1) {
      const c = steps[i].conversionFromPrevious;
      if (c === null || steps[i].value === 0) continue;
      if (!friction || c < friction.conversion) {
        friction = {
          from: steps[i - 1].key,
          to: steps[i].key,
          label: steps[i].label,
          conversion: c,
        };
      }
    }

    res.json({
      range,
      steps,
      friction,
      /**
       * UNE SEULE définition de « conversion » pour tout le CRM :
       * signés ÷ prospects, sur les cinq étapes ci-dessus. Les autres taux
       * (RDV / appels, contrats / devis…) portent leur formule comme nom à
       * l'écran. Le client affiche ces champs, il ne les recalcule pas.
       */
      conversion: stages[0].value > 0 ? stages[4].value / stages[0].value : null,
      conversionFormula: 'Signés ÷ Prospects',
      // Champ additif : le front affiche le portefeuille et ses exclusions sans
      // jamais les déduire des barres de l'entonnoir.
      metrics: contactMetrics,
      note: 'Les visites et demandes entrantes ne sont pas suivies par ce CRM. Portefeuille : actifs, non DNC, avec téléphone.',
    });
  } catch (error) {
    console.error('Dashboard funnel error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Level 3 — tactical view, one row per lead origin.
 *
 * "Origin" is contacts.source (where the lead came from), not web traffic
 * channels: no visit or spend data exists here, so ROI is not computable and is
 * deliberately not shown.
 */
router.get('/sources', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;
    // E0.2 : la colonne « Prospects » de ce tableau est le portefeuille
    // canonique (actif, non DNC, avec téléphone), le même que Prospects et le
    // Pipeline. Sinon la ligne affichait un total différent des autres écrans.
    const scope = portfolioContactCondition(req.user!);

    const contactRows = await db
      .select({
        source: contacts.source,
        prospects: count(),
        qualified: sql<number>`count(*) FILTER (WHERE ${inArray(contacts.stage, QUALIFIED_STAGES)})`,
      })
      .from(contacts)
      .where(scope)
      .groupBy(contacts.source)
      .orderBy(desc(count()));

    const dealRows = await db
      .select({
        source: contacts.source,
        quotes: count(),
        quotesAmount: sum(deals.amount),
        signed: sql<number>`count(*) FILTER (WHERE ${deals.status} = ${SIGNED})`,
        signedAmount: sql<number>`COALESCE(SUM(${deals.amount}) FILTER (WHERE ${deals.status} = ${SIGNED}), 0)`,
      })
      .from(deals)
      .innerJoin(contacts, eq(deals.contactId, contacts.id))
      // Même défaut que /diagnostics, corrigé de la même façon. Cet agrégat
      // n'était scopé que sur la période : un commercial lisait les devis et le
      // chiffre d'affaires signé de TOUS ses collègues, regroupés par origine.
      // Les `prospects`/`qualified` du dessus sont eux bien scopés par
      // `ownedContacts`, donc la ligne affichait « 3 prospects » à côté du CA
      // du portefeuille entier — incohérent, et c'est la fuite. Même helper que
      // /kpis, /funnel et /diagnostics : un rep ne voit que ses deals, un admin
      // garde la vue consolidée (1=1 côté SQL).
      .where(and(ownedDeals(req, userId), inPeriod(deals.createdAt, range.from, range.to)))
      .groupBy(contacts.source);

    const dealsBySource = new Map(dealRows.map((r: any) => [r.source ?? 'inconnu', r]));

    const rows = contactRows.map((r: any) => {
      const key = r.source ?? 'inconnu';
      const d: any = dealsBySource.get(key);
      const signed = Number(d?.signed ?? 0);
      const quotes = Number(d?.quotes ?? 0);
      return {
        source: key,
        prospects: Number(r.prospects ?? 0),
        qualified: Number(r.qualified ?? 0),
        quotes,
        quotesAmount: Number(d?.quotesAmount ?? 0),
        signed,
        signedAmount: Number(d?.signedAmount ?? 0),
        closingRate: quotes > 0 ? Math.round((signed / quotes) * 100) : null,
      };
    });

    res.json({ range, rows, note: 'Origine du prospect. Le ROI n\'est pas calculable : aucune donnée de dépense.' });
  } catch (error) {
    console.error('Dashboard sources error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Level 2 diagnostic: how long the cycle takes, and what is stalling.
 *
 * Three things are honestly measurable here:
 *  - days between a quote being written and being signed
 *  - how long open quotes have been waiting
 *  - where the funnel leaks (returned by /funnel)
 *
 * Time in stage for a prospect is NOT available: contacts.stage holds only the
 * current value and no stage history is recorded anywhere. Anything claiming a
 * number here would be invented.
 */
router.get('/diagnostics', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;

    // Ces deux agrégats sont lus en SQL brut, donc le filtre de propriété ne
    // s'applique pas tout seul : sans `scope`, chaque commercial lisait le
    // portefeuille entier — jusqu'à 200 devis ouverts avec leur montant, le plus
    // ancien, et le cycle de vente des contrats signés de tous ses collègues.
    // On réutilise le même helper que /kpis et /funnel : un commercial ne voit
    // que ses deals, un admin garde la vue consolidée (1=1 côté SQL).
    const scope = ownedDeals(req, userId);

    const openRows = await db.execute(sql`
      SELECT id, amount, EXTRACT(EPOCH FROM (NOW() - ${deals.createdAt})) / 86400 AS age
      FROM ${deals}
      WHERE ${scope} AND ${deals.status} = ${IN_PROGRESS}
      ORDER BY ${deals.createdAt} ASC
      LIMIT 200
    `).catch(() => ({ rows: [] as any[] }));

    const signedRows = await db.execute(sql`
      SELECT EXTRACT(EPOCH FROM (${deals.signedAt} - ${deals.createdAt})) / 86400 AS days
      FROM ${deals}
      WHERE ${scope}
        AND ${deals.status} = ${SIGNED}
        AND ${deals.signedAt} >= ${range.from} AND ${deals.signedAt} <= ${range.to}
        AND ${deals.createdAt} IS NOT NULL
    `).catch(() => ({ rows: [] as any[] }));

    const clean = (v: any) => Number(v) || 0;
    const durations = (signedRows.rows as any[])
      .map(r => clean(r.days))
      .filter(d => d >= 0)
      .sort((a, b) => a - b);

    const median = durations.length
      ? (durations.length % 2
          ? durations[(durations.length - 1) / 2]
          : (durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2)
      : null;

    const ages = (openRows.rows as any[]).map(r => clean(r.age)).filter(a => a >= 0);
    // « Le plus ancien devis » doit être UN SEUL deal pour ses deux champs.
    // `oldestAmount` se fie à l'ORDER BY created_at ASC de la requête, donc à
    // rows[0]. `ages` n'est pas trié, et l'ordre de la requête est justement
    // l'inverse de l'âge (le plus ancien en premier) : `ages[ages.length - 1]`
    // désignait donc le plus RÉCENT, et les deux champs désignaient deux deals
    // différents. On lit l'âge sur la même ligne que le montant, sans retoucher
    // à la requête. Le garde `>= 0` est conservé (horodatage dans le futur).
    const oldest = (openRows.rows as any[])[0];
    const oldestAge = oldest ? clean(oldest.age) : null;

    res.json({
      range,
      cycle: {
        signedCount: durations.length,
        averageDays: durations.length
          ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
          : null,
        medianDays: median === null ? null : Math.round(median),
      },
      openQuotes: {
        count: ages.length,
        averageAgeDays: ages.length
          ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length)
          : null,
        oldestAgeDays: oldestAge !== null && oldestAge >= 0 ? Math.round(oldestAge) : null,
        oldestAmount: oldest ? Number(oldest.amount) : null,
      },
      limits: [
        'Le temps passé par étape sur un prospect est indisponible : contacts.stage ne garde que la valeur courante.',
      ],
    });
  } catch (error) {
    console.error('Dashboard diagnostics error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Level 0 — what to do now. Grouped counts plus a short list per kind, so the
 * dashboard opens on work rather than on aggregates.
 */
router.get('/actions', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const items = await dueActions(req);
    const counts = items.reduce<Record<string, number>>((acc, i) => {
      acc[i.kind] = (acc[i.kind] ?? 0) + 1;
      return acc;
    }, {});

    res.json({
      total: items.length,
      counts: {
        followup: counts.followup ?? 0,
        stale_quote: counts.stale_quote ?? 0,
        cold_hot: counts.cold_hot ?? 0,
      },
      thresholds: {
        staleQuoteAfterDays: STALE_QUOTE_AFTER_DAYS,
        coldHotAfterDays: HOT_PHONE_AFTER_DAYS,
      },
      items,
      note: 'Les relances ne remontent que si aucun appel plus récent n\'a eu lieu.',
    });
  } catch (error) {
    console.error('Dashboard actions error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
