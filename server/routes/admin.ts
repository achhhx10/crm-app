import { Router, Request, Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  alerts,
  alertRules,
  callReviews,
  callSessions,
  calls,
  campaigns,
  contacts,
  queueItems,
  repPresence,
  teams,
  users,
} from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { normalizeRole } from '../middleware/policy.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { parseId } from '../utils/paramId.js';
import { audit } from '../utils/audit.js';
import { evaluateAlerts } from '../utils/alerts.js';
import { STAGE_LABELS } from '../utils/events.js';
import { AGENT_ROLES, getTeamLive } from '../services/supervision.js';
import { getPersonalKpiSummary } from '../services/kpis.js';
import { listAgentClaims } from '../services/queue.js';
// V2 lot 2 : l'état N1 vient du MÊME service que le gate de phoning
// (`getTrainingStatus`). La vue admin lit donc exactement ce que l'agent vit,
// jamais une reconstitution côté SQL qui pourrait diverger.
import { getTrainingStatus } from '../services/training.js';

/**
 * Poste de commandement (cahier des charges §4 A-P0-1 / §8, P1).
 * Tout est en lecture/admin : 3 requêtes agrégées max pour le tableau d'équipe,
 * jamais de N+1 (Principe 4 — le dashboard ne ment jamais).
 */
const router = Router();
const admin = [authMiddleware, requireRole('admin')] as const;

/**
 * Clé de comptage « IP + utilisateur », alignée sur `cleUtilisateur` de
 * `middleware/rateLimit.ts`. Le helper de ce module n'est pas exporté et ce
 * fichier ne peut pas le modifier : on en reproduit les deux règles, comme
 * `cleAffectation` dans `contacts.ts` (IP via `ipKeyGenerator` — jamais l'IP
 * brute, cf. ERR_ERL_KEY_GEN_IPV6 — puis identifiant utilisateur).
 */
const cleUtilisateur = (req: Request): string =>
  `${ipKeyGenerator(req.ip ?? '')}#${(req as AuthRequest).user?.userId ?? ''}`;

/**
 * Quota de la console des reps (GET /api/admin/reps/overview) : 60 / 15 min.
 *
 * C'est une LECTURE, mais la plus lourde du poste de commande côté admin :
 * à chaque ouverture, elle compte 39 260 prospects (une passe d'index sur
 * `idx_contacts_assigned`, ~9 500 lignes) et agrège appels, notes et RDV.
 * 60/15 min laisse la marge d'un écran rafraîchi toutes les 30 s et interdit
 * la boucle qui martèle la base (onglet en boucle, script forget, session admin
 * rejouée) sans rendre l'écran inutilisable. Le compteur et la fenêtre restent
 * la propriété du module partagé : seul `createLimiter` est appelé ici.
 */
const repsOverviewLimiter = createLimiter({
  limit: 60,
  message: 'Trop de consultations de la console des reps, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Quota de la vue agent en lecture seule : 120 / 15 min.
 *
 * Chaque ouverture écrit une ligne d'audit et lit plusieurs agrégats ; la
 * limite empêche qu'un onglet oublié ou un script transforme la supervision en
 * martèlement de la base, sans gêner un admin qui ouvre quelques fiches.
 */
const agentWorkspaceLimiter = createLimiter({
  limit: 120,
  message: 'Trop de consultations de fiches agent, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/** Exécute un agrégat SQL brut et rend ses lignes (même convention que `quality.ts`). */
const run = async (template: Parameters<typeof db.execute>[0]): Promise<any[]> => {
  const res = (await db.execute(template)) as unknown as { rows?: any[] };
  return res?.rows ?? [];
};

/**
 * Le pipeline, dans l'ordre, est celui de déclaration de `STAGE_LABELS`
 * (`utils/events.ts`, miroir serveur de `src/lib/utils.ts`). Aucune liste
 * d'étapes n'est réécrite ici : ni `contacts.ts` (`VALID_STAGES`), ni
 * `dashboard.ts` (`/pipeline`), ni `PipelinePage.tsx` n'ont leur propre source
 * de vérité, donc en ajouter une quatrième divergerait.
 */
const ETAPES = Object.keys(STAGE_LABELS);

/**
 * Étapes TERMINÉES : un prospect dans l'une d'elles n'est plus à travailler.
 * Un dossier signé est gagné, un dossier perdu est mort ; dans les deux cas il
 * ne justifie ni un rappel ni une nouvelle liste. C'est la seule partition que
 * la route a besoin de connaître, donc on n'écrit PAS une deuxième liste
 * d'étapes : `resteATravailler` se calcule en soustrayant ces deux noms à
 * `ETAPES`, et toute étape qui n'est ni ici ni dans `STAGE_LABELS` (donnée
 * héritée, import ancien) reste du côté prudent — voir `definitions`.
 *
 * La liste reprend `TERMINAL_STAGES` de `contacts.ts` (`GET /contacts/pipeline`,
 * qui filtre exactement ces deux-là quand `includeTerminal` est absent) et le
 * couple `won + lost` de `GET /dashboard/pipeline` (`dashboard.ts`) : les trois
 * endroits doivent continuer à désigner le même ensemble.
 */
const ETAPES_CLOSES: readonly string[] = ['signe', 'perdu'];

/** Bornes des fenêtres glissantes d'activité, calculées par la base (jamais en JS). */
const FENETRES = { j7: sql`now() - interval '7 days'`, j30: sql`now() - interval '30 days'` };

/** Tableau d'équipe : activité du jour, deals, CA du mois, retards. */
/**
 * Tableau d'équipe en direct : activité du jour, deals, CA du mois, retards,
 * présence déclarée, appel et prise en charge en cours.
 *
 * Le calcul vit dans `services/supervision.ts` : la route ne fait que
 * sérialiser, et reste strictement réservée aux admins (un agent reçoit 403
 * AVANT toute lecture — aucun nom, téléphone ou montant ne fuit).
 */
const teamLiveHandler = async (_req: AuthRequest, res: Response) => {
  try {
    res.json(await getTeamLive());
  } catch (error) {
    console.error('Teams live error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
};

// `/teams/live` est le chemin historique consommé par `api.teamsLive` et les
// tests de régression. `/admin/teams/live` est l'alias documenté dans le
// cahier des charges P2 : même handler, même garde admin, zéro divergence.
router.get('/teams/live', ...admin, teamLiveHandler);
router.get('/admin/teams/live', ...admin, teamLiveHandler);

/**
 * VUE AGENT EN LECTURE SEULE — supervision de support (`/admin/agents/:id`).
 *
 * L'admin a besoin de voir exactement ce que voit un agent (profil, KPI
 * personnels, file/claims, appels récents, formation) pour diagnostiquer un
 * problème. Il ne doit pour autant jamais emprunter son cockpit : cette route
 * est un GET strictement admin, sans aucune écriture métier.
 *
 * GARANTIES :
 *   - `requireRole('admin')` avant toute lecture (un agent reçoit 403) ;
 *   - la cible doit être un agent canonique, sinon 404 (pas de fuite admin) ;
 *   - aucune mutation : pas de claim, pas d'appel, pas de changement
 *     d'assignation, pas d'événement d'activité (donc aucun KPI pollué) ;
 *   - chaque consultation écrit une ligne `audit_log` (`view_readonly`).
 *
 * Les KPI viennent de `getPersonalKpiSummary`, la même source que `/me/summary`
 * pour que la fiche admin ne puisse pas diverger des chiffres de l'agent.
 *
 * L'état de FORMATION N1 vient de `getTrainingStatus`, la même fonction que le
 * gate de phoning : la supervision affiche l'état réel (certifié, historique,
 * manquant, révoqué) et non une reconstitution qui pourrait diverger.
 */
router.get(
  '/admin/agents/:id/workspace',
  ...admin,
  agentWorkspaceLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        res.status(404).json({ error: 'Agent introuvable' });
        return;
      }

      const [profile] = await db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
          teamId: users.teamId,
          teamName: teams.name,
          disabledAt: users.disabledAt,
          createdAt: users.createdAt,
        })
        .from(users)
        .leftJoin(teams, eq(users.teamId, teams.id))
        .where(eq(users.id, id))
        .limit(1);

      // Un admin n'est pas une cible de « vue agent » : 404 plutôt que 403,
      // pour ne pas transformer cette route en annuaire des comptes admin.
      if (!profile || normalizeRole(profile.role) !== 'agent') {
        res.status(404).json({ error: 'Agent introuvable' });
        return;
      }

      const [presenceRows, kpis, claims, assignedRows, recentCallRows, trainingAgg, latestReviewRows, activeCallRows, n1Status] =
        await Promise.all([
          db.select().from(repPresence).where(eq(repPresence.userId, id)).limit(1),
          getPersonalKpiSummary(id),
          listAgentClaims(id),
          db
            .select({ item: queueItems, contact: contacts, campaign: campaigns })
            .from(queueItems)
            .innerJoin(contacts, eq(queueItems.contactId, contacts.id))
            .innerJoin(campaigns, eq(queueItems.campaignId, campaigns.id))
            .where(
              and(
                eq(queueItems.assignedTo, id),
                inArray(queueItems.status, ['pending', 'claimed', 'in_progress']),
              ),
            )
            .orderBy(asc(queueItems.position), asc(queueItems.id))
            .limit(20),
          db
            .select({
              id: calls.id,
              date: calls.date,
              result: calls.result,
              duration: calls.duration,
              direction: calls.direction,
              attemptNo: calls.attemptNo,
              nextStep: calls.nextStep,
              nextStepAt: calls.nextStepAt,
              contactId: calls.contactId,
              contactName: contacts.businessName,
              campaignId: calls.campaignId,
              campaignName: campaigns.name,
            })
            .from(calls)
            .leftJoin(contacts, eq(calls.contactId, contacts.id))
            .leftJoin(campaigns, eq(calls.campaignId, campaigns.id))
            .where(eq(calls.userId, id))
            .orderBy(desc(calls.date), desc(calls.id))
            .limit(20),
          db
            .select({
              total: sql<number>`count(*)::int`,
              published: sql<number>`count(*) filter (where ${callReviews.status} = 'published')::int`,
              averageScore: sql<number | null>`round(avg(${callReviews.score}) filter (where ${callReviews.status} = 'published'), 1)`,
            })
            .from(callReviews)
            .where(eq(callReviews.agentId, id)),
          db
            .select({
              score: callReviews.score,
              publishedAt: callReviews.publishedAt,
              strengths: callReviews.strengths,
              improvements: callReviews.improvements,
            })
            .from(callReviews)
            .where(and(eq(callReviews.agentId, id), eq(callReviews.status, 'published')))
            .orderBy(desc(callReviews.publishedAt), desc(callReviews.id))
            .limit(1),
          db
            .select({
              id: callSessions.id,
              state: callSessions.state,
              contactId: callSessions.contactId,
              contactName: contacts.businessName,
              campaignId: callSessions.campaignId,
              campaignName: campaigns.name,
              startedAt: callSessions.startedAt,
              connectedAt: callSessions.connectedAt,
            })
            .from(callSessions)
            .leftJoin(contacts, eq(callSessions.contactId, contacts.id))
            .leftJoin(campaigns, eq(callSessions.campaignId, campaigns.id))
            .where(
              and(
                eq(callSessions.userId, id),
                inArray(callSessions.state, ['dialing', 'in_call', 'wrap_up']),
              ),
            )
            .orderBy(desc(callSessions.startedAt), desc(callSessions.id))
            .limit(1),
          // L'état N1 réel : obtenu, historique, manquant ou révoqué.
          getTrainingStatus(id),
        ]);

      const contactSummary = (contact: typeof contacts.$inferSelect) => ({
        id: contact.id,
        businessName: contact.businessName,
        city: contact.city,
        phone: contact.phone,
        email: contact.email,
      });

      const presence = presenceRows[0];
      const training = trainingAgg[0];
      const publishedReviews = Number(training?.published ?? 0);
      const latestReview = latestReviewRows[0];
      const activeCall = activeCallRows[0];
      const generatedAt = new Date().toISOString();

      // L'audit est attendu AVANT la réponse : le test et un audit interne
      // doivent pouvoir constater la consultation dès que le JSON est reçu.
      // `audit()` est non bloquant en cas d'échec (il loggue), on ne perd donc
      // jamais la lecture à cause du journal.
      await audit({
        entity: 'agent_workspace',
        entityId: id,
        action: 'view_readonly',
        actorUserId: req.user!.userId,
        before: null,
        after: { targetUserId: id, targetName: profile.name, readOnly: true },
      });

      res.json({
        readOnly: true,
        generatedAt,
        agent: {
          id: profile.id,
          name: profile.name,
          email: profile.email,
          role: normalizeRole(profile.role),
          teamId: profile.teamId,
          teamName: profile.teamName ?? null,
          disabled: profile.disabledAt != null,
          disabledAt: profile.disabledAt ? new Date(profile.disabledAt).toISOString() : null,
          createdAt: profile.createdAt ? new Date(profile.createdAt).toISOString() : null,
          presence: presence
            ? {
                status: presence.status,
                note: presence.note ?? null,
                since: presence.since ? new Date(presence.since).toISOString() : null,
                updatedAt: presence.updatedAt ? new Date(presence.updatedAt).toISOString() : null,
              }
            : { status: 'off', note: null, since: null, updatedAt: null },
        },
        kpis,
        currentCall: activeCall
          ? {
              id: activeCall.id,
              state: activeCall.state,
              contactId: activeCall.contactId,
              contactName: activeCall.contactName ?? null,
              campaignId: activeCall.campaignId,
              campaignName: activeCall.campaignName ?? null,
              startedAt: activeCall.startedAt ? new Date(activeCall.startedAt).toISOString() : null,
              connectedAt: activeCall.connectedAt ? new Date(activeCall.connectedAt).toISOString() : null,
            }
          : null,
        queue: {
          activeClaims: claims.map((row) => ({
            claimId: row.claim.id,
            queueItemId: row.item.id,
            status: row.item.status,
            claimedAt: row.claim.claimedAt ? new Date(row.claim.claimedAt).toISOString() : null,
            expiresAt: row.claim.expiresAt ? new Date(row.claim.expiresAt).toISOString() : null,
            campaign: { id: row.campaign.id, name: row.campaign.name },
            contact: contactSummary(row.contact),
          })),
          assignedItems: assignedRows.map((row) => ({
            queueItemId: row.item.id,
            status: row.item.status,
            attempts: row.item.attempts,
            dueAt: row.item.dueAt ? new Date(row.item.dueAt).toISOString() : null,
            campaign: { id: row.campaign.id, name: row.campaign.name },
            contact: contactSummary(row.contact),
          })),
          counts: {
            activeClaims: claims.length,
            assignedItems: assignedRows.length,
          },
        },
        recentCalls: recentCallRows.map((row) => ({
          id: row.id,
          date: row.date ? new Date(row.date).toISOString() : null,
          result: row.result,
          duration: row.duration,
          direction: row.direction,
          attemptNo: row.attemptNo,
          nextStep: row.nextStep ?? null,
          nextStepAt: row.nextStepAt ? new Date(row.nextStepAt).toISOString() : null,
          contactId: row.contactId,
          contactName: row.contactName ?? null,
          campaignId: row.campaignId,
          campaignName: row.campaignName ?? null,
        })),
        training: {
          source: 'coaching',
          available: publishedReviews > 0,
          totalReviews: Number(training?.total ?? 0),
          publishedReviews,
          averageScore: training?.averageScore == null ? null : Number(training.averageScore),
          latestScore: latestReview?.score ?? null,
          latestPublishedAt: latestReview?.publishedAt
            ? new Date(latestReview.publishedAt).toISOString()
            : null,
          latestStrengths: latestReview?.strengths ?? null,
          latestImprovements: latestReview?.improvements ?? null,
        },
        /**
         * VRAIE FORMATION N1.
         *
         * Avant, cette vue ne disait que le coaching (revues d'appels), ce qui
         * pouvait laisser croire que le rep était formé alors que le gate de
         * phoning le refusait. `n1` répond à la question qui compte :
         * l'agent est-il certifié, et si non, qu'est-ce qui lui manque ?
         *
         * La source est le service de formation (même fonction que le gate) :
         * il n'y a donc pas deux définitions de « certifié » dans l'application.
         */
        n1: {
          certified: n1Status.certified,
          eligible: n1Status.eligible,
          level: n1Status.level,
          contentVersion: n1Status.contentVersion,
          certification: n1Status.certification,
          modules: n1Status.modules,
          roleplays: n1Status.roleplays,
          missing: n1Status.missing,
          blockReason: n1Status.blockReason,
        },
      });
    } catch (error) {
      console.error('Agent workspace view error:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  },
);

/**
 * Console des reps — le tableau de bord par commercial (cahier des charges §4,
 * « juger l'activité de chaque rep »).
 *
 * ⚠️ L'ÉCHELLE. La base porte ~39 600 prospects dont ~9 440 sur le compte du
 * SuperAdmin. Cette route est donc un CALCUL et jamais un déversement : elle ne
 * ramène AUCUNE ligne de `contacts`, seulement des `GROUP BY`. Cinq requêtes,
 * toutes parallèles, chacune en une passe — mesuré (EXPLAIN ANALYZE,
 * PostgreSQL de prod, 19/10/2026, n=30 entrelacés avant/après) :
 *
 *   | requête                             | lignes | exécution  |Buffers |
 *   |-------------------------------------|--------|------------|--------|
 *   | R1 roster (users ⟕ presence ⟕ cible)|     44 |     0.21 ms|     283|
 *   | R2 pipeline (GROUP BY rep, étape)   |  10 920|     7.57 ms|     259|
 *   | R3 appels   (GROUP BY user_id)      |     56|     0.10 ms|       3|
 *   | R4 notes    (GROUP BY author_id)    |      4|     0.07 ms|       1|
 *   | R5 RDV      (GROUP BY user_id)      |      4|     0.07 ms|       1|
 *
 * R2 est la seule à toucher `contacts`, et par `idx_contacts_assigned` (Index
 * Scan, 10 920 lignes, jamais un Seq Scan sur les 39 600) : elle concentre
 * 94 % du temps serveur, et tout ce que la route calcule en dehors d'elle est
 * délibérément gratuit.
 *
 * `resteATravailler` ne coûte RIEN parce qu'il se déduit de `parEtape` en JS :
 * une 6ᵉ agrégation sur `contacts` aurait rejoué cette passe de 7,5 ms pour rien.
 * `premierContact` ne coûte rien non plus : c'est un `min()` ajouté à
 * l'intérieur des agrégats R3/R4/R5, qui parcouraient déjà leurs index.
 * A/B sur les trois seules requêtes modifiées, n=30 entrelacés :
 *
 *   | requête | avant (médiane) | après (médiane) | écart    |
 *   |---------|----------------|-----------------|----------|
 *   | R3      | 0.103 ms       | 0.100 ms        | -0.003 ms|
 *   | R4      | 0.066 ms       | 0.066 ms        |  0.000 ms|
 *   | R5      | 0.072 ms       | 0.072 ms        |  0.000 ms|
 *
 * Sur les 5 requêtes complètes (n=20 entrelacés) : 6.58 → 6.67 ms de temps
 * serveur, soit +0.09 ms (+1.3 %) — dans le bruit, puisque R2, qui n'a pas
 * changé, varie seule de ±0.4 ms entre deux exécutions.
 *
 * La variante N+1 « une requête par rep », remesurée dans les mêmes conditions
 * (44 reps × 2 requêtes = 88 requêtes), mesure 3 353 ms mur contre 191 ms pour
 * ces 5 agrégats en parallèle : 17× plus lent, et cela croît linéairement avec
 * le nombre de reps. La variante historique (25 reps, 100 requêtes) mesurait
 * 983 ms contre 200 ms.
 *
 * RÉUTILISÉ, pas réécrit :
 * - `STAGE_LABELS` (`utils/events.ts`) pour l'ordre et le libellé des étapes ;
 * - `TERMINAL_STAGES` de `contacts.ts` / le couple `won + lost` de
 *   `dashboard.ts` pour `ETAPES_CLOSES`, c'est-à-dire « ce qui n'est plus à
 *   travailler » — voir la définition de `resteATravailler` plus bas ;
 * - `archived_at IS NULL`, le filtre de `ownedContacts` (`utils/ownership.ts`),
 *   pour que « portefeuille » = exactement ce que la liste des prospects montre ;
 * - la règle « une trace à mon nom » de `loadContactAccess` (`contactExtras.ts`)
 *   — appel, note OU rendez-vous — pour « première » et « dernière activité » ;
 * - la forme de repli de `GET /me/presence` (`me.ts`) pour la présence ;
 * - `/teams/live` reste le panneau « aujourd'hui » : cette route ne rejoue pas
 *   ses compteurs du jour, elle répond aux trois questions qu'il ne pose pas
 *   (taille du portefeuille, avancement, période 7/30 jours + objectif).
 *
 * « IL A FINI SA FILE ? » — `resteATravailler` + `activite.premierContact`.
 * Ces deux champs lèvent l'ambiguïté que `parEtape` seule laissait ouverte :
 * un rep sans activité depuis 30 jours a pu TERMINER sa liste ou ne l'avoir
 * jamais COMMENCÉE — deux décisions opposées pour le client, une seule donnée
 * visible. `premierContact` sépare les deux cas, `resteATravailler` dit ce
 * qu'il lui reste à traiter. Ni l'un ni l'autre n'est un suivi dans le temps :
 * `contacts.stage` ne garde que la valeur courante (cf. `definitions.parEtape`).
 *
 * ⚠️ COUPLAGE AVEC `utils/ownership.ts` — À REVOIR.
 * Cette route n'emploie PAS `ownedContacts` : elle écrit son propre
 * `archived_at IS NULL AND assigned_to IS NOT NULL`, parce que le portefeuille
 * d'un rep est par définition non partagé. Ses chiffres sont donc IMMUNES au
 * changement de règle de visibilité (`ownedContacts` est désormais
 * `assigned_to = userId` pour un rep, la file partagée étant réservée à
 * l'admin) : les deux filtres n'ont jamais rien eu en commun.
 *
 * Ce qui change en revanche est le CONTEXTE de lecture du client, et il est
 * assez important pour être noté ici : les 28 300 prospects de la file partagée
 * ne sont plus travaillables par un rep sans affectation explicite, alors
 * qu'aucun portefeuille de ce panneau ne les porte. La somme de
 * `resteATravailler` sur tous les reps (10 920) ne mesure donc plus « le
 * travail restant » tout court, mais « le travail DÉJÀ distribué ». Le reliquat
 * non distribué n'apparaît nulle part dans cette route ; si le client veut
 * répondre « combien reste-t-il à donner ? », il faut une ligne de synthèse
 * pour la file, et elle n'existe pas ici.
 *
 * Si la règle de visibilité évolue encore (portage d'un prospect par un tiers,
 * ou file partagée recomptée pour tout rep), il faudra redéfinir ce que « SON
 * portefeuille » désigne — donc `resteATravailler`, qui en dérive par
 * différence — et son entrée de `definitions`. Aucun test de non-régression ne
 * couvre ce couplage aujourd'hui.
 */
router.get('/admin/reps/overview', ...admin, repsOverviewLimiter, async (_req: AuthRequest, res: Response) => {
  try {
    // Toutes les bornes sont calculées par la base : le serveur API peut être en
    // UTC+2 alors que NOW() est UTC (même raison que `/teams/live`).
    const [roster, pipeline, callsAgg, notesAgg, rdvAgg] = await Promise.all([
      // R1 — l'équipe, avec la présence et l'objectif du mois courant ramenés
      // dans la MÊME passe (deux `LEFT JOIN` 1-1 : rep_presence a `user_id` en
      // clé primaire, rep_targets est UNIQUE sur (user_id, period_start) —
      // aucune multiplication de ligne, et deux allers-retours économisés).
      run(sql`
        SELECT u.id, u.name, u.email, u.role, u.disabled_at,
               p.status  AS presence_status,
               p.note    AS presence_note,
               p.since   AS presence_since,
               p.updated_at AS presence_updated_at,
               t.calls   AS cible_appels,
               (SELECT to_char(date_trunc('month', now()), 'YYYY-MM')) AS periode
        FROM users u
        LEFT JOIN rep_presence p ON p.user_id = u.id
        LEFT JOIN rep_targets t
               ON t.user_id = u.id
              AND t.period_start = date_trunc('month', now())::date
        WHERE u.role IN (${sql.join(
          [...AGENT_ROLES, 'admin'].map((role) => sql`${role}`),
          sql`, `,
        )})
        ORDER BY u.name`),

      // R2 — répartition par étape. UN SEUL balayage pour tous les reps : c'est
      // le `GROUP BY assigned_to` qui remplace les 25 requêtes par rep. Un
      // `COALESCE(stage, 'identifie')` évite de perdre une étape NULL, sinon
      // `portefeuille` ne serait pas la somme de `parEtape`.
      run(sql`
        SELECT assigned_to, COALESCE(stage, 'identifie') AS stage, count(*)::int AS n
        FROM contacts
        WHERE archived_at IS NULL AND assigned_to IS NOT NULL
        GROUP BY assigned_to, COALESCE(stage, 'identifie')`),

      // R3 — appels sur 7 j / 30 j / mois, la PREMIÈRE et la DERNIÈRE date
      // d'appel. `min()` ne coûte pas une requête de plus : l'agrégat est le
      // même balayage du même groupe, la passe sur `idx_calls_user` est déjà
      // faite pour `count(*)`/`max()`.
      // `date_trunc('month', now())` : même période que `rep_targets.period_start`
      // et que `GET /admin/targets/board`.
      run(sql`
        SELECT user_id,
               count(*) FILTER (WHERE date >= ${FENETRES.j7})::int   AS appels7,
               count(*) FILTER (WHERE date >= ${FENETRES.j30})::int  AS appels30,
               count(*) FILTER (WHERE date >= date_trunc('month', now()))::int AS appels_mois,
               max(date) AS dernier_appel,
               min(date) AS premier_appel
        FROM calls WHERE user_id IS NOT NULL
        GROUP BY user_id`),

      // R4 — notes écrites par le rep (auteur, pas propriétaire du prospect :
      // c'est ce que `contact_notes.author_id` enregistre, cf. `me.ts`/`quality.ts`).
      // C'est couvert par `idx_contact_notes_author (author_id, created_at DESC)`,
      // ajouté au bootstrap de `server/db/index.ts` : sans lui la passe serait
      // un Seq Scan intégral de `contact_notes` à chaque ouverture du panneau.
      // L'ordre DESC suit les fenêtres glissantes (7/30 jours) de `notes7`/`notes30`.
      // `min(created_at)` : même groupe, même passe, donc premierContact reste
      // gratuit — l'index est déjà parcouru dans les deux sens.
      run(sql`
        SELECT author_id,
               count(*) FILTER (WHERE created_at >= ${FENETRES.j7})::int  AS notes7,
               count(*) FILTER (WHERE created_at >= ${FENETRES.j30})::int AS notes30,
               max(created_at) AS derniere_note,
               min(created_at) AS premiere_note
        FROM contact_notes WHERE author_id IS NOT NULL
        GROUP BY author_id`),

      // R5 — rendez-vous TENUS ou MANQUÉS : `at <= now()` écarte un rendez-vous
      // simplement planifié (qui n'est pas du travail accompli), et
      // `status <> 'annule'` écarte un rendez-vous annulé. Même périmètre que
      // le `dernier_rdv` ci-dessous, pour que le compteur et la date se disent.
      // `premier_rdv` REJOINT LE MÊME FILTRE : sans lui, le premier rendez-vous
      // d'un rep serait un rendez-vous à venir qu'il n'a jamais eu, et
      // premierContact pourrait être postérieur à dernierContact.
      run(sql`
        SELECT user_id,
               count(*) FILTER (WHERE at >= ${FENETRES.j7}  AND at <= now() AND status <> 'annule')::int AS rdv7,
               count(*) FILTER (WHERE at >= ${FENETRES.j30} AND at <= now() AND status <> 'annule')::int AS rdv30,
               max(at) FILTER (WHERE at <= now() AND status <> 'annule') AS dernier_rdv,
               min(at) FILTER (WHERE at <= now() AND status <> 'annule') AS premier_rdv
        FROM meetings WHERE user_id IS NOT NULL
        GROUP BY user_id`),
    ]);

    // Un `GROUP BY` par table d'activité : une ligne par rep, indexation
    // directe. Le pipeline, lui, rend une ligne par (rep, étape) : on le
    // replie en `Map<rep, étape → nombre>` avant d'assembler la réponse.
    const parUser = (lignes: any[], cle: string): Map<number, any> =>
      new Map(lignes.map((l: any) => [Number(l[cle]), l]));

    const etapesBy = new Map<number, Map<string, number>>();
    for (const l of pipeline as any[]) {
      const id = Number(l.assigned_to);
      let etapes = etapesBy.get(id);
      if (!etapes) { etapes = new Map<string, number>(); etapesBy.set(id, etapes); }
      etapes.set(l.stage, Number(l.n));
    }

    const callsBy = parUser(callsAgg, 'user_id');
    const notesBy = parUser(notesAgg, 'author_id');
    const rdvBy = parUser(rdvAgg, 'user_id');

    // `pg` renvoie les `timestamp without time zone` en `Date`, mais on ne veut
    // pas que le-route se vide silencieusement si un parseur custom change un
    // jour : on normalise par l'horodatage, et `NaN` est traité comme « absent ».
    const instant = (v: unknown): number | null => {
      if (v == null) return null;
      const t = new Date(v as string).getTime();
      return Number.isNaN(t) ? null : t;
    };
    const iso = (v: unknown): string | null => {
      const t = instant(v);
      return t === null ? null : new Date(t).toISOString();
    };

    const reps = roster.map((u: any) => {
      const id = Number(u.id);

      // (a) Répartition par étape : les sept étapes canoniques TOUJOURS
      // présentes (zéros inclus, sinon le client doit gérer une liste variable),
      // puis toute étape inconnue rencontrée en base, pour que la somme
      // reste égale au portefeuille.
      const compte = etapesBy.get(id) ?? new Map<string, number>();
      const inconnues = [...compte.keys()].filter((e) => !ETAPES.includes(e));
      const parEtape = [...ETAPES, ...inconnues].map((etape) => ({
        etape,
        libelle: STAGE_LABELS[etape] ?? etape,
        nombre: compte.get(etape) ?? 0,
      }));
      const portefeuille = parEtape.reduce((s, e) => s + e.nombre, 0);

      // (a bis) RESTE À TRAVAILLER — la seule question que le client se pose :
      // « il a fini sa file ? ». C'est la part du portefeuille qui est encore
      // dans une étape d'OUVERTURE, c'est-à-dire tout ce qui n'est ni signé ni
      // perdu. Un prospect signé est gagné, un prospect perdu est mort : ni
      // l'un ni l'autre ne justifie une nouvelle liste.
      //
      // Calculé ici, en JS, et NON par un sixième agrégat : `parEtape` porte
      // déjà exactement les mêmes nombres, donc la somme ne peut pas diverger
      // du portefeuille — et la passe de 10 920 lignes sur `idx_contacts_assigned`
      // n'est PAS rejouée. Un `GROUP BY` de plus aurait coûté ~7 ms (cf. R2).
      //
      // Deux garde-fous :
      // 1. une étape INCONNUE (ni `STAGE_LABELS` ni `ETAPES_CLOSES` — donnée
      //    importée d'un ancien mapping) n'est JAMAIS comptée : on ignore si
      //    elle est terminale, donc on ne prétend pas qu'il reste du travail.
      //    C'est ce qui garantit `resteATravailler <= portefeuille`.
      // 2. `null` et non `0` quand la somme vaut 0 : un rep dont la liste est
      //    terminée (portefeuille > 0, tout clos) et un rep qui n'a aucun
      //    portefeuille partagent la même réponse — « plus rien à travailler ».
      //    Un 0 se lirait comme un échec, ce qu'il n'est pas. Même règle que
      //    `conversion.tauxSignature` (null quand le dénominateur est vide) et
      //    que `objectif.cible` (null quand aucun objectif n'est posé).
      const ouvert = parEtape.reduce(
        (s, e) => (ETAPES.includes(e.etape) && !ETAPES_CLOSES.includes(e.etape) ? s + e.nombre : s),
        0,
      );
      const resteATravailler = ouvert > 0 ? ouvert : null;

      // (a) Conversion. DÉNOMINATEUR : `signes + perdus`, les seules étapes
      // TERMINÉES. C'est la définition de `GET /api/dashboard/pipeline`
      // (`closed = won + lost`, puis `winRate = won / closed`) : le taux mesure
      // « quand un dossier est clos, il est gagné », jamais « combien de mes
      // prospects sont signés » (un 0 % sur 15 000 `identifie` ne mesurerait
      // rien). `denominateur` est renvoyé pour que le ratio soit vérifiable.
      const signes = compte.get('signe') ?? 0;
      const perdus = compte.get('perdu') ?? 0;
      const denominator = signes + perdus;

      // (b) Dernière activité = la plus RÉCENTE entre appel, note et RDV : les
      // trois tables que `loadContactAccess` (`contactExtras.ts`) considère
      // comme « une trace à mon nom ». On ne prend PAS `activity_events` :
      // ce journal mélange les actes admin (objectif posé, présence) et sert
      // déjà `/teams/live`, qui répond à « le rep a-t-il fait quelque chose
      // aujourd'hui », pas « sur quel prospect a-t-il travaillé ».
      //
      // `premierContact` en est le symétrique EXACT (le plus ancien des trois,
      // mêmes filtres) : c'est ce qui sépare « il a fini sa liste » de « il ne
      // l'a jamais commencée ». Les deux se lisent ensemble :
      //
      //   premierContact = null                     → jamais rien eu
      //   premierContact ancien + dernierContact ≥30j → a commencé, puis s'est arrêté
      //   premierContact ancien + dernierContact récent → travaille
      //
      // Sans `premierContact`, ces trois situations ne donnaient qu'un
      // `dernierContact` muet, et le rep sans activité depuis 30 jours pouvait
      // être lu comme inactif alors qu'il avait vidé sa liste.
      const dernierContact = [
        instant(callsBy.get(id)?.dernier_appel),
        instant(notesBy.get(id)?.derniere_note),
        instant(rdvBy.get(id)?.dernier_rdv),
      ].reduce<number | null>((max, t) => (t === null ? max : max === null || t > max ? t : max), null);

      // Même opération, inversée. Par construction `premierContact <=
      // dernierContact` : chaque `min` est pris sur le même ensemble que son
      // `max` (cf. R5, dont le filtre est aligné).
      const premierContact = [
        instant(callsBy.get(id)?.premier_appel),
        instant(notesBy.get(id)?.premiere_note),
        instant(rdvBy.get(id)?.premier_rdv),
      ].reduce<number | null>((min, t) => (t === null ? min : min === null || t < min ? t : min), null);

      // (c) Objectif mensuel. `rep_targets` est presque toujours vide : quand
      // aucune ligne n'existe pour la période, `cible` vaut NULL et non 0 — un
      // 0 se lit comme « il a raté sa cible », un null se lit « pas d'objectif ».
      // Même choix que `closedRate`/`winRate` de `dashboard.ts`, qui renvoient
      // null (et non 0) quand le dénominateur est vide.
      const cible = u.cible_appels == null ? null : Number(u.cible_appels);
      const realise = Number(callsBy.get(id)?.appels_mois ?? 0);

      return {
        userId: id,
        nom: u.name,
        email: u.email,
        role: u.role,
        // Les comptes désactivés APPARAISSENT : leur historique reste
        // consultable (cf. le commentaire de `users.disabledAt` sur le
        // ON DELETE SET NULL qui préserve `calls.user_id`, `contact_notes.
        // author_id`…). Filtrer ici serait une décision d'affichage qui
        // appartient au client, pas à l'API.
        desactive: u.disabled_at != null,
        disabledAt: iso(u.disabled_at),
        // La base n'enregistre AUCUNE connexion : pas de colonne sur `users`,
        // pas de table de sessions, et `POST /api/auth/login` n'émet ni
        // événement ni audit. Le champ est conservé (contrat) mais vaut
        // toujours null plutôt qu'un instant inventé — même règle que
        // « le temps passé par étape est indisponible » dans `/diagnostics`.
        // Ce que la base sait réellement: `presence.updatedAt` et
        // `activite.dernierContact`.
        derniereConnexion: null as string | null,
        presence: u.presence_status == null
          ? { status: 'off', note: null, since: null, updatedAt: null }
          : {
              status: u.presence_status,
              note: u.presence_note ?? null,
              since: iso(u.presence_since),
              updatedAt: iso(u.presence_updated_at),
            },
        portefeuille,
        // null = plus rien à travailler (liste terminée, ou aucun portefeuille).
        resteATravailler,
        parEtape,
        conversion: {
          signes,
          perdus,
          // null quand rien n'est clos : 0/0 n'est pas « 0 % de réussite ».
          tauxSignature: denominator > 0 ? signes / denominator : null,
          denominateur: denominator,
        },
        activite: {
          // null = aucune trace à son nom, jamais. À ne pas confondre avec
          // « trace ancienne » : c'est `premierContact` qui répond à ça.
          premierContact: premierContact === null ? null : new Date(premierContact).toISOString(),
          dernierContact: dernierContact === null ? null : new Date(dernierContact).toISOString(),
          appels7: Number(callsBy.get(id)?.appels7 ?? 0),
          appels30: Number(callsBy.get(id)?.appels30 ?? 0),
          notes7: Number(notesBy.get(id)?.notes7 ?? 0),
          notes30: Number(notesBy.get(id)?.notes30 ?? 0),
          rdv7: Number(rdvBy.get(id)?.rdv7 ?? 0),
          rdv30: Number(rdvBy.get(id)?.rdv30 ?? 0),
        },
        objectif: {
          defini: cible !== null,
          // `YYYY-MM`, la période que couvre `rep_targets.period_start`.
          periode: String(u.periode ?? ''),
          cible,
          realise,
          taux: cible !== null && cible > 0 ? realise / cible : null,
        },
      };
    });

    // Portefeuille décroissant : le rep qui porte le plus de prospects en tête,
    // puis le nom (ordre stable entre deux appels, indispensable pour que
    // l'admin ne voie pas les lignes se réordonner à chaque rafraîchissement).
    reps.sort((a, b) => b.portefeuille - a.portefeuille || a.nom.localeCompare(b.nom));

    res.json({
      reps,
      genereLe: new Date().toISOString(),
      // Les définitions voyagent avec les chiffres : un pourcentage que
      // personne ne sait calculer ne vaut pas mieux qu'un chiffre absent.
      definitions: {
        portefeuille: 'Prospects actifs (contacts.archived_at IS NULL) affectés au rep. La file partagée (assigned_to IS NULL, ~28 300) n\'est rattachée à personne et n\'apparaît donc dans aucun portefeuille.',
        resteATravailler: 'Prospects du portefeuille dont l\'étape ACTUELLE est une étape d\'ouverture (identifié, contacté, intéressé, RDV programmé, proposition envoyée). Un prospect signé ou perdu n\'est JAMAIS compté : un dossier clos n\'est plus du travail. Somme de parEtape sur ces étapes-là, donc toujours ≤ portefeuille. null (et non 0) quand plus rien n\'est ouvert : liste terminée (portefeuille > 0, tout clos) ou aucun portefeuille — les deux cas disent la même chose, « plus rien à travailler », qu\'un 0 ferait lire comme un échec. L\'écart avec portefeuille se décompose en conversion.denominateur (signes + perdus) et en un éventuel reliquat d\'étapes hors pipeline connu, jamais compté ici par prudence.',
        parEtape: 'Instantané des étapes actuelles, pas un entonnoir dans le temps : contacts.stage ne garde que la valeur courante.',
        tauxSignature: 'signes / (signes + perdus) — part des dossiers clos par un rep qui sont gagnés. null si aucun dossier clos.',
        premierContact: 'Le plus ancien entre calls.date, contact_notes.created_at et meetings.at — même périmètre que dernierContact, donc premierContact ≤ dernierContact toujours. null = ce rep n\'a jamais laissé de trace à son nom : sa file n\'est pas « finie », elle n\'a jamais commencé. Un premierContact ancien ET un dernierContact de plus de 30 jours signifient « a commencé puis s\'est arrêté », pas « inactif ».',
        dernierContact: 'Le plus récent entre calls.date, contact_notes.created_at et meetings.at (rendez-vous tenus ou manqués, annulés exclus).',
        'appels7 / appels30': 'Fenêtres GLISSANTES de 7 et 30 jours sur calls.date, tous résultats confondus.',
        'notes7 / notes30': 'Fenêtres glissantes sur contact_notes.created_at, par auteur.',
        'rdv7 / rdv30': 'Rendez-vous meetings.at échus et non annulés dans la fenêtre (un rendez-vous planifié à venir n\'est pas du travail accompli).',
        objectif: 'rep_targets.calls pour le mois courant contre les appels du même mois. cible = null quand aucun objectif n\'est posé.',
        derniereConnexion: 'Toujours null : la base n\'enregistre aucune connexion. Utilisez activite.dernierContact et presence.updatedAt.',
      },
    });
  } catch (error) {
    console.error('Reps overview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/alerts', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const status = String(req.query.status || 'open');
    const conditions = status === 'all' ? undefined : eq(alerts.status, status);
    const rows = await db
      .select({
        id: alerts.id,
        ruleCode: alerts.ruleCode,
        contactId: alerts.contactId,
        userId: alerts.userId,
        openedAt: alerts.openedAt,
        ackedAt: alerts.ackedAt,
        ackedBy: alerts.ackedBy,
        status: alerts.status,
        summary: alerts.summary,
      })
      .from(alerts)
      .where(conditions)
      .orderBy(desc(alerts.openedAt))
      .limit(100);
    res.json({ alerts: rows });
  } catch (error) {
    console.error('Alerts list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/admin/alerts/:id/ack', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Alerte introuvable' });
      return;
    }
    const existing = (await db.select().from(alerts).where(eq(alerts.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Alerte introuvable' });
      return;
    }
    const current = String(existing.status ?? '');
    // Acquitter deux fois est idempotent : l'auteur et l'instant du PREMIER
    // acquittement sont conservés. Sans cela, un second clic réécrirait qui a
    // traité l'alerte et quand.
    if (current === 'acked') {
      res.json(existing);
      return;
    }
    // `closed` est posé par l'anonymisation RGPD (services/compliance.ts) :
    // une alerte dont le prospect a été effacé ne doit pas être rouverte.
    if (current !== 'open') {
      res.status(409).json({
        error: 'Alerte clôturée : acquittement impossible',
        code: 'alert_closed',
        current,
      });
      return;
    }

    const [row] = await db
      .update(alerts)
      .set({ status: 'acked', ackedAt: new Date(), ackedBy: req.user!.userId })
      .where(and(eq(alerts.id, id), eq(alerts.status, 'open')))
      .returning();
    if (!row) {
      res.status(409).json({ error: 'Alerte modifiée entre-temps', code: 'stale_state' });
      return;
    }

    await audit({
      entity: 'alert',
      entityId: id,
      action: 'transition',
      actorUserId: req.user!.userId,
      before: { status: 'open' },
      after: { status: 'acked', ackedBy: req.user!.userId },
    });
    res.json(row);
  } catch (error) {
    console.error('Alert ack error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/alerts/rules', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const rules = await db.select().from(alertRules).orderBy(alertRules.label);
    res.json({ rules });
  } catch (error) {
    console.error('Alert rules error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/admin/alerts/rules/:code', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const { enabled } = req.body ?? {};
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled (boolean) requis' });
      return;
    }
    const [row] = await db
      .update(alertRules)
      .set({ enabled: enabled ? 1 : 0 })
      .where(eq(alertRules.code, String(req.params.code)))
      .returning();
    if (!row) {
      res.status(404).json({ error: 'Règle inconnue' });
      return;
    }
    res.json(row);
  } catch (error) {
    console.error('Alert rule update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Évaluation à la demande (« Vérifier maintenant ») : idempotent. */
router.post('/admin/alerts/evaluate', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const result = await evaluateAlerts();
    res.json(result);
  } catch (error) {
    console.error('Alert evaluation error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;