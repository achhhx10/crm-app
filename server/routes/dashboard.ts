import { Router, Response } from 'express';
import { db } from '../db/index.js';
import { contacts, calls, deals, referrals, scripts, users } from '../db/schema.js';
import { eq, sql, count, desc, and, isNull, gte } from 'drizzle-orm';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/policy.js';
import { resolveRange } from '../utils/dateRange.js';
import {
  CONTACT_STAGES,
  activeContactCondition,
  contactScopeCondition,
  getContactMetrics,
} from '../services/metrics.js';
import {
  AGENT_PERFORMANCE_CACHE_TTL_MS,
  getAgentPerformance,
  type AgentPerformanceRow,
} from '../services/kpis.js';
import { getCampaignConversion } from '../services/conversion.js';
import {
  buildTrainingPerformance,
  emptyTrainingPerformance,
  type TrainingPerformance,
} from '../services/pilotage.js';

const router = Router();

/**
 * Fenêtre du compteur « archivés récemment » (E1.2).
 *
 * Un compteur d'archivage n'a de sens que sur une fenêtre : « archivés
 * récemment » sans fenêtre serait un nombre sans date, donc illisible.
 */
const RECENT_ARCHIVE_DAYS = 30;

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin';
}

/** Narrow a count/sum to the reporting range, scoped to the caller when not admin. */
function scoped(conditions: any[], req: AuthRequest, userColumn: any, userId: number) {
  return isAdmin(req) ? conditions : [...conditions, eq(userColumn, userId)];
}

/**
 * PERFORMANCE PAR AGENT — sortie du résumé (Vague 4).
 *
 * Le calcul (1 requête de roster + `getPersonalKpiSummary` par agent, soit
 * 4 requêtes × N agents) vit désormais dans `services/kpis.ts`, derrière
 * `getAgentPerformance` et son cache mémoire de 60 s. Le résumé ne le lance
 * plus par défaut : il ne le calcule que sur demande explicite
 * (`includeAgents=1`), pour les anciens consommateurs.
 *
 * L'écran de pilotage lit `GET /api/dashboard/agent-performance`, qui renvoie
 * EXACTEMENT les mêmes lignes (même service, même tri, mêmes chiffres).
 */

/**
 * CATALOGUE DES SCRIPTS — ce qui est réellement mesurable.
 *
 * AUCUNE « performance par script » n'est calculée ici, et c'est délibéré :
 * `calls` n'a pas de colonne `script_id`, donc aucun appel ne dit quel script a
 * été lu. Une conversion par script serait donc INVENTÉE. Ce que la base sait
 * dire, c'est l'état du catalogue : combien de scripts existent, combien sont
 * actifs, répartis par type. Le reste est déclaré impossible, pas estimé.
 */
async function buildScriptStats() {
  const rows = await db
    .select({
      kind: scripts.kind,
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${scripts.active})::int`,
    })
    .from(scripts)
    .groupBy(scripts.kind);

  const byKind = rows.map((row) => ({
    kind: row.kind ?? 'inconnu',
    total: Number(row.total ?? 0),
    active: Number(row.active ?? 0),
  }));

  return {
    total: byKind.reduce((sum, row) => sum + row.total, 0),
    active: byKind.reduce((sum, row) => sum + row.active, 0),
    byKind,
    // Ce que le pilotage affiche, et ce qu'il refuse d'afficher.
    performanceMeasurable: false,
    reason:
      "Aucun appel ne référence le script utilisé (la table `calls` n'a pas de colonne `script_id`) : une « performance par script » serait inventée. Seul l'état du catalogue est mesuré.",
  };
}

/**
 * PERFORMANCE PAR AGENT — endpoint dédié, ADMIN uniquement (Vague 4).
 *
 * Pourquoi un endpoint séparé : le résumé du dashboard est lu par la Synthèse
 * (entonnoir, qualité, campagnes, formation). La table « performance par
 * agent » est le seul bloc qui dépend du nombre de commerciaux — ce bloc seul
 * coûte 1 + 4 × N requêtes (~49 pour 12 agents). La garder dans le résumé
 * faisait payer ce N+1 à CHAQUE chargement de l'écran, y compris quand la
 * table n'était pas visible.
 *
 * Ici :
 *   - `requireAdmin` : un agent reçoit 403, jamais les chiffres de ses pairs ;
 *   - cache mémoire 60 s par (période, périmètre) — `?refresh=1` force un
 *     recalcul, l'en-tête `X-Agent-Performance-Cache` dit HIT ou MISS ;
 *   - mêmes lignes que l'ancien bloc `agents` du résumé : même service
 *     (`getPersonalKpiSummary`), même tri, mêmes chiffres. Aucun recalcul.
 *
 * MESURE (test `tests/dashboard/agent-performance.test.ts`, PGlite seedé,
 * compteur sur `pg.query` — authentification comprise) :
 *   - `summary` par défaut : 34 requêtes SQL, IDENTIQUE avec 3 puis 5 agents ;
 *   - `summary?includeAgents=1` : 34 + 1 (roster) + 4 × N = 55 requêtes pour
 *     5 agents, soit 83 pour 12 agents (le N+1 historique) ;
 *   - cet endpoint : 22 requêtes sur un MISS (5 agents), 1 sur un HIT.
 */
router.get('/agent-performance', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const result = await getAgentPerformance({
      // Périmètre explicite dans la clé : même si un futur appelant partageait
      // ce cache, les lignes d'un périmètre ne peuvent pas être servies à un
      // autre.
      cacheKey: `admin:${range.fromISO}:${range.toISO}`,
      force,
    });

    // Cache privé : la réponse contient des noms et des chiffres d'équipe,
    // elle ne doit jamais être stockée par un proxy partagé.
    res.set('Cache-Control', 'private, max-age=60');
    res.set('X-Agent-Performance-Cache', result.cache.toUpperCase());
    res.json({
      range,
      agents: result.agents,
      generatedAt: result.generatedAt,
      cacheTtlSeconds: AGENT_PERFORMANCE_CACHE_TTL_MS / 1000,
    });
  } catch (error) {
    console.error('Dashboard agent performance error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/summary', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;
    const inRange = sql`${calls.date} >= ${range.from} AND ${calls.date} <= ${range.to}`;

    // Contacts are a stock, never a flow: not filtered by period.
    //
    // E0.2 : le compteur historique `contacts.total` est désormais le
    // portefeuille canonique du contrat de métriques (actif, non DNC,
    // téléphone présent). Le mobile et le web lisent donc le même nombre.
    // `active` reste exposé pour les consommateurs qui veulent le stock brut.
    const contactMetrics = await getContactMetrics(req.user!);
    const totalContacts = contactMetrics.totals.portfolio;

    const totalCalls = (await db.select({ value: count() }).from(calls)
      .where(and(...scoped([inRange], req, calls.userId, userId))))[0]?.value ?? 0;

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const callsToday = (await db.select({ value: count() }).from(calls)
      .where(and(...scoped([sql`${calls.date} >= ${startOfDay}`], req, calls.userId, userId))))[0]?.value ?? 0;

    // A mobile-only "refus" must not count as answered, or the headline
    // connection rate inflates depending on which device logged the call.
    const ANSWERED = sql`${calls.result} NOT IN ('pas_decroche','messagerie','refus','a_rappeler')`;
    const answeredCalls = (await db.select({ value: count() }).from(calls)
      .where(and(...scoped([inRange, ANSWERED], req, calls.userId, userId))))[0]?.value ?? 0;

    const meetings = (await db.select({ value: count() }).from(calls)
      .where(and(...scoped([inRange, sql`${calls.result} = 'rdv_obtenu'`], req, calls.userId, userId))))[0]?.value ?? 0;

    const dealRange = sql`${deals.createdAt} >= ${range.from} AND ${deals.createdAt} <= ${range.to}`;
    const totalDeals = (await db.select({ value: count() }).from(deals)
      .where(and(...scoped([dealRange], req, deals.assignedTo, userId))))[0]?.value ?? 0;

    const signedDeals = (await db.select({ value: count() }).from(deals)
      .where(and(...scoped([dealRange, eq(deals.status, 'signe')], req, deals.assignedTo, userId))))[0]?.value ?? 0;

    // Revenue follows signedAt, not createdAt: a deal signed today but created
    // last quarter is revenue of today.
    const signedRange = sql`${deals.signedAt} >= ${range.from} AND ${deals.signedAt} <= ${range.to}`;
    const revenue = (await db.select({ value: sql<number>`COALESCE(SUM(${deals.amount}), 0)` }).from(deals)
      .where(and(...scoped([eq(deals.status, 'signe'), signedRange], req, deals.assignedTo, userId))))[0]?.value ?? 0;

    // Open pipeline value is never summed anywhere; it is the number that
    // answers "what is still in flight".
    const openPipeline = (await db.select({ value: sql<number>`COALESCE(SUM(${deals.amount}), 0)` }).from(deals)
      .where(and(...scoped([sql`${deals.status} = 'en_cours'`], req, deals.assignedTo, userId))))[0]?.value ?? 0;

    // Referrals are owned by the source contact, so ownership follows contacts.
    const referralScope = isAdmin(req)
      ? []
      : [sql`${referrals.sourceContactId} IN (SELECT id FROM contacts WHERE assigned_to = ${userId})`];
    // Both vocabularies count as signed: the web wrote 'convertie', mobile 'signe',
    // and the dashboard previously counted only 'signe'.
    const SIGNED_REFERRAL = sql`${referrals.status} IN ('signe','convertie')`;
    const totalReferrals = (await db.select({ value: count() }).from(referrals)
      .where(and(...referralScope)))[0]?.value ?? 0;
    const signedReferrals = (await db.select({ value: count() }).from(referrals)
      .where(and(...referralScope, SIGNED_REFERRAL)))[0]?.value ?? 0;

    // ---------------------------------------------------------------- //
    // ENTONNOIR GLOBAL (E1.2)                                          //
    //                                                                  //
    // Prospects → appels → RDV → contrats.                            //
    //                                                                  //
    // Le premier étage est le portefeuille du CONTRAT de métriques :  //
    // c'est littéralement le même nombre que Prospects, Pipeline et    //
    // `GET /api/metrics/contacts`. Les trois autres étages sont des   //
    // FLUX de la période (des appels, des rendez-vous, des deals) —  //
    // pas un stock.                                                    //
    //                                                                  //
    // `rates` sont des RATIOS dans [0, 1] (même convention que le     //
    // `conversionRate` du service KPI) : le client les formate, il ne  //
    // les recalcule jamais.                                            //
    // ---------------------------------------------------------------- //
    const funnel = {
      prospects: totalContacts,
      calls: totalCalls,
      rdv: meetings,
      deals: signedDeals,
      rates: {
        callsToRdv: totalCalls > 0 ? meetings / totalCalls : 0,
        rdvToDeals: meetings > 0 ? signedDeals / meetings : 0,
        prospectsToDeals: totalContacts > 0 ? signedDeals / totalContacts : 0,
      },
      scope: isAdmin(req) ? ('admin' as const) : ('agent' as const),
      // Étapes nommées + base de mesure. `basis` dit explicitement que le
      // premier étage est un STOCK et les suivants des FLUX : sans cette
      // mention, un admin comparerait 39 000 prospects à 20 appels et
      // conclurait à une erreur de saisie.
      stages: [
        { key: 'prospects', label: 'Prospects', value: totalContacts, basis: 'stock' as const },
        { key: 'calls', label: 'Appels', value: totalCalls, basis: 'flux' as const },
        { key: 'rdv', label: 'RDV', value: meetings, basis: 'flux' as const },
        { key: 'deals', label: 'Contrats signés', value: signedDeals, basis: 'flux' as const },
      ],
      period: { from: range.fromISO, to: range.toISO, label: range.label },
      note:
        "Premier étage = portefeuille actionnable (actifs, non DNC, avec téléphone), le même chiffre que Prospects et `GET /api/metrics/contacts`. Les trois suivants = flux de la période.",
    };

    // ---------------------------------------------------------------- //
    // QUALITÉ DES DONNÉES (E1.2)                                       //
    //                                                                  //
    // DNC et téléphone manquant sont repris du CONTRAT de métriques :  //
    // ils ont déjà une définition unique, on ne la redéfinit pas.      //
    //                                                                  //
    // Les trois compteurs qui n'existent pas dans le contrat sont     //
    // calculés ICI, dans le MÊME périmètre de rôle que le contrat     //
    // (`contactScopeCondition`) :                                     //
    //                                                                  //
    //   unassigned         — prospects actifs sans propriétaire : ils  //
    //                        attendent une répartition.                //
    //   ownershipConflicts — prospects actifs dont le propriétaire est //
    //                        DÉSACTIVÉ ou absent : plus personne ne   //
    //                        peut les travailler, l'admin doit les     //
    //                        réaffecter.                               //
    //   recentlyArchived   — prospects archivés dans les 30 derniers  //
    //                        jours (fenêtre explicite).                //
    //                                                                  //
    // Un agent ne reçoit que SES chiffres : son périmètre ne contient //
    // par construction aucune fiche sans propriétaire et aucun        //
    // propriétaire désactivé.                                          //
    // ---------------------------------------------------------------- //
    const recentArchiveThreshold = new Date(Date.now() - RECENT_ARCHIVE_DAYS * 86_400_000);
    const [qualityRows, recentlyArchivedRows] = await Promise.all([
      db
        .select({
          unassigned: sql<number>`count(*) FILTER (WHERE ${contacts.assignedTo} IS NULL)::int`,
          ownershipConflicts: sql<number>`count(*) FILTER (WHERE ${contacts.assignedTo} IS NOT NULL AND (${users.id} IS NULL OR ${users.disabledAt} IS NOT NULL))::int`,
        })
        .from(contacts)
        .leftJoin(users, eq(contacts.assignedTo, users.id))
        .where(and(contactScopeCondition(req.user!), activeContactCondition())),
      db
        .select({ value: count() })
        .from(contacts)
        .where(
          and(
            contactScopeCondition(req.user!),
            gte(contacts.archivedAt, recentArchiveThreshold),
          ),
        ),
    ]);

    const dataQuality = {
      dnc: contactMetrics.totals.dnc,
      missingPhone: contactMetrics.totals.missingPhone,
      unassigned: Number(qualityRows[0]?.unassigned ?? 0),
      ownershipConflicts: Number(qualityRows[0]?.ownershipConflicts ?? 0),
      recentlyArchived: Number(recentlyArchivedRows[0]?.value ?? 0),
      recentlyArchivedDays: RECENT_ARCHIVE_DAYS,
      archived: contactMetrics.totals.archived,
      merged: contactMetrics.totals.merged,
      active: contactMetrics.totals.active,
      portfolio: contactMetrics.totals.portfolio,
      scope: isAdmin(req) ? ('admin' as const) : ('agent' as const),
    };

    // ---------------------------------------------------------------- //
    // FORMATION × PERFORMANCE (V2 — Lot 5)                              //
    //                                                                  //
    // Le résumé ne porte PLUS de bloc `training` : la formation a sa   //
    // propre source (`GET /api/admin/training/overview`), lue par le    //
    // bloc « Formation » du pilotage. Dupliquer ici un agrégat de       //
    // certification créerait deux sources de vérité qui pourraient      //
    // diverger.                                                         //
    //                                                                  //
    // Le bloc ci-dessous ne duplique PAS l'état de formation : il le    //
    // lit dans `getAdminOverview` (la console) et y accole les KPI      //
    // personnels de la MÊME période que l'entonnoir. Un agent reçoit    //
    // une structure vide : les cohortes sont de l'information d'équipe. //
    // ---------------------------------------------------------------- //
    const trainingPerformance: TrainingPerformance | null = isAdmin(req)
      ? await buildTrainingPerformance(range).catch((error) => {
          // La panne d'un agrégat ne doit pas emporter tout le pilotage :
          // l'écran masque le bloc au lieu d'inventer des zéros.
          console.error('Dashboard training performance error:', error);
          return null;
        })
      : emptyTrainingPerformance(range);

    // ---------------------------------------------------------------- //
    // PERFORMANCE PAR AGENT + CAMPAGNES (E1.2)                          //
    //                                                                  //
    // Ces deux blocs sont de l'INFORMATION D'ÉQUIPE : ils n'existent  //
    // que pour l'admin. Un agent qui interroge le même endpoint       //
    // reçoit une liste VIDE et un rapport de campagnes VIDE : il ne    //
    // peut donc pas reconstituer la performance de ses collègues,     //
    // même en devinant.                                                //
    //                                                                  //
    // VAGUE 4 — le résumé ne calcule PLUS la performance par agent.   //
    // C'était le N+1 du dashboard : 4 requêtes × N agents à chaque    //
    // ouverture de la Synthèse. Les lignes sont désormais servies par  //
    // `GET /api/dashboard/agent-performance` (cache 60 s), et le      //
    // résumé ne les inclut que sur demande explicite `includeAgents=1` //
    // (compatibilité des anciens consommateurs), avec le même calcul  //
    // et les mêmes chiffres qu'avant.                                 //
    // ---------------------------------------------------------------- //
    const includeAgents = req.query.includeAgents === '1' || req.query.includeAgents === 'true';
    const [agentPerformance, campaignReport, scriptStats] = await Promise.all([
      isAdmin(req) && includeAgents
        ? getAgentPerformance({
            cacheKey: `admin:${range.fromISO}:${range.toISO}`,
          }).then((result) => result.agents)
        : Promise.resolve([] as AgentPerformanceRow[]),
      isAdmin(req)
        ? getCampaignConversion(range.from, range.to).catch((error) => {
            console.error('Dashboard campaign conversion error:', error);
            return null;
          })
        : Promise.resolve(null),
      buildScriptStats(),
    ]);

    res.json({
      range,
      contacts: {
        // Champs ajoutés, jamais retirés : les anciens consommateurs gardent
        // `total`, les nouveaux obtiennent la ventilation du contrat.
        total: totalContacts,
        active: contactMetrics.totals.active,
        portfolio: contactMetrics.totals.portfolio,
        pipeline: contactMetrics.totals.pipeline,
        terminal: contactMetrics.totals.terminal,
        hiddenTerminal: contactMetrics.totals.hiddenTerminal,
        dnc: contactMetrics.totals.dnc,
        missingPhone: contactMetrics.totals.missingPhone,
        archived: contactMetrics.totals.archived,
        merged: contactMetrics.totals.merged,
      },
      calls: {
        total: totalCalls,
        today: callsToday,
        answered: answeredCalls,
        meetings,
        connectionRate: totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 100) : 0,
        meetingRate: answeredCalls > 0 ? Math.round((meetings / answeredCalls) * 100) : 0,
      },
      deals: {
        total: totalDeals,
        signed: signedDeals,
        revenue: Number(revenue),
        openPipeline: Number(openPipeline),
        closingRate: totalDeals > 0 ? Math.round((signedDeals / totalDeals) * 100) : 0,
      },
      referrals: {
        total: totalReferrals,
        signed: signedReferrals,
      },
      // Champs additifs (E1.2) : le pilotage admin lit sa décision dans la
      // MÊME réponse, sans appel supplémentaire et sans nouvelle méthode
      // côté client. Aucun champ existant n'est supprimé ni renommé.
      funnel,
      dataQuality,
      /**
       * Formation × performance — admin uniquement. Un agent reçoit une
       * structure vide (`scope: 'agent'`, `cohorts: []`) : jamais les
       * chiffres d'un pair, jamais de réponse de quiz ni de message privé.
       */
      trainingPerformance,
      /**
       * KPI personnels par agent — VIDE pour un agent (information d'équipe).
       * `workspacePath` est le chemin de la vue lecture seule : l'admin clique
       * dessus pour ouvrir `/admin/agents/:id`, sans jamais quitter le
       * pilotage.
       */
      agents: agentPerformance,
      /**
       * Performance des campagnes sur la période — VIDE pour un agent.
       * `null` signifie « non calculable » (échec technique), `period` et
       * `totals` décrivent exactement la période couverte.
       */
      campaigns: campaignReport,
      /**
       * Catalogue des scripts. `performanceMeasurable: false` est une
       * information en soi : la base ne permet pas de mesurer une conversion
       * par script, et l'écran ne l'invente pas.
       */
      scripts: scriptStats,
    });
  } catch (error) {
    console.error('Dashboard summary error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Objection breakdown over the period. The six objection codes were stored on
 * every call and aggregated nowhere, so "what stops us most?" had no answer.
 */
router.get('/objections', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;
    const inRange = sql`${calls.date} >= ${range.from} AND ${calls.date} <= ${range.to}`;
    const hasObjection = sql`${calls.objection} IS NOT NULL AND ${calls.objection} != ''`;

    const rows = await db
      .select({
        objection: calls.objection,
        occurrences: count(),
      })
      .from(calls)
      .where(and(...scoped([inRange, hasObjection], req, calls.userId, userId)))
      .groupBy(calls.objection)
      .orderBy(desc(count()));

    const total = rows.reduce((sum, r) => sum + r.occurrences, 0);
    res.json({
      range,
      total,
      objections: rows.map(r => ({
        objection: r.objection,
        occurrences: r.occurrences,
        share: total > 0 ? Math.round((r.occurrences / total) * 100) : 0,
      })),
    });
  } catch (error) {
    console.error('Dashboard objections error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Current stage distribution. Without stage history this is a snapshot, not a
 * conversion-over-time funnel, so it reports how far each stage has advanced
 * relative to the previous one rather than a rate of conversion.
 */
router.get('/pipeline', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    // E0.2 : mêmes prédicats que Prospects et Pipeline via le contrat unique.
    // `pipeline` garde ses 7 clés (contrat historique du mobile), mais les
    // valeurs sont le portefeuille actionnable par étape — plus le stock brut
    // « non archivé » qui incluait DNC et fiches sans téléphone.
    const metrics = await getContactMetrics(req.user!);
    const stages = [...CONTACT_STAGES];

    const byStage: Record<string, number> = Object.fromEntries(stages.map(s => [s, 0]));
    for (const stage of stages) {
      byStage[stage] = metrics.byStage[stage]?.portfolio ?? 0;
    }

    const funnel = stages.map((stage, index) => {
      const value = byStage[stage];
      const previous = index > 0 ? byStage[stages[index - 1]] : null;
      return {
        stage,
        count: value,
        // Share of leads that have reached at least this stage.
        reachRate: previous && previous > 0 ? Math.round((value / previous) * 100) : null,
      };
    });

    const won = byStage.signe;
    const lost = byStage.perdu;
    const closed = won + lost;

    res.json({
      pipeline: byStage,
      funnel,
      closed,
      winRate: closed > 0 ? Math.round((won / closed) * 100) : null,
      // Champs additifs : le front peut afficher le portefeuille et les
      // exclusions sans recalculer un total à partir des barres.
      metrics,
      totals: metrics.totals,
    });
  } catch (error) {
    console.error('Dashboard pipeline error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/performance', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;
    // Never select password hashes.
    const safeColumns = { id: users.id, name: users.name };
    const allUsers = isAdmin(req)
      ? await db.select(safeColumns).from(users)
      : await db.select(safeColumns).from(users).where(eq(users.id, userId));

    const inRange = sql`${calls.date} >= ${range.from} AND ${calls.date} <= ${range.to}`;

    const performance = await Promise.all(allUsers.map(async (user) => {
      const scope = eq(calls.userId, user.id);
      const totalCalls = (await db.select({ value: count() }).from(calls)
        .where(and(scope, inRange)))[0]?.value ?? 0;
      const answeredCalls = (await db.select({ value: count() }).from(calls)
        .where(and(scope, inRange, sql`${calls.result} NOT IN ('pas_decroche','messagerie','refus','a_rappeler')`)))[0]?.value ?? 0;
      const rdvObtained = (await db.select({ value: count() }).from(calls)
        .where(and(scope, inRange, sql`${calls.result} = 'rdv_obtenu'`)))[0]?.value ?? 0;

      return {
        userId: user.id,
        name: user.name,
        totalCalls,
        answeredCalls,
        rdvObtained,
        connectionRate: totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 100) : 0,
        rdvRate: answeredCalls > 0 ? Math.round((rdvObtained / answeredCalls) * 100) : 0,
      };
    }));

    // Sorted so the chart shows the strongest performer first.
    performance.sort((a, b) => b.rdvObtained - a.rdvObtained || b.totalCalls - a.totalCalls);

    res.json({ range, performance });
  } catch (error) {
    console.error('Dashboard performance error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/activity', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const userId = req.user!.userId;

    const columns = {
      id: calls.id,
      contactId: calls.contactId,
      date: calls.date,
      result: calls.result,
      notes: calls.notes,
      userName: users.name,
      contactName: contacts.businessName,
    };

    const recentCalls = await db.select(columns)
      .from(calls)
      .leftJoin(users, eq(calls.userId, users.id))
      .leftJoin(contacts, eq(calls.contactId, contacts.id))
      .where(and(
        sql`${calls.date} >= ${range.from} AND ${calls.date} <= ${range.to}`,
        ...(isAdmin(req) ? [] : [eq(calls.userId, userId)]),
      ))
      .orderBy(desc(calls.date))
      .limit(20);

    res.json({ range, activity: recentCalls });
  } catch (error) {
    console.error('Dashboard activity error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
