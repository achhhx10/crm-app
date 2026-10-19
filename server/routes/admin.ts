import { Router, Request, Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { alerts, alertRules, users } from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { parseId } from '../utils/paramId.js';
import { evaluateAlerts } from '../utils/alerts.js';
import { STAGE_LABELS } from '../utils/events.js';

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

/** Bornes des fenêtres glissantes d'activité, calculées par la base (jamais en JS). */
const FENETRES = { j7: sql`now() - interval '7 days'`, j30: sql`now() - interval '30 days'` };

/** Tableau d'équipe : activité du jour, deals, CA du mois, retards. */
router.get('/teams/live', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    // Bornes calculées par la base (timezone du serveur API) : compteurs du jour
    // et du mois cohérents avec les lignes réellement écrites.
    const dayStart = sql`date_trunc('day', now())`;
    const monthStart = sql`date_trunc('month', now())`;

    const members = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.role, 'demarcheur'))
      .orderBy(users.name);

    const [callsAgg, dealsAgg, lastActivity, overdueAgg] = await Promise.all([
      db.execute(sql`
        SELECT user_id,
               count(*) FILTER (WHERE date >= ${dayStart})::int AS calls_today,
               count(*) FILTER (WHERE date >= ${dayStart} AND result = 'rdv_obtenu')::int AS rdv_today
        FROM calls WHERE date >= ${dayStart} GROUP BY user_id`),
      db.execute(sql`
        SELECT assigned_to,
               count(*) FILTER (WHERE status = 'en_cours')::int AS deals_open,
               COALESCE(sum(amount) FILTER (WHERE status = 'en_cours'), 0) AS open_amount,
               count(*) FILTER (WHERE status = 'signe' AND signed_at >= ${monthStart})::int AS deals_signed,
               COALESCE(sum(amount) FILTER (WHERE status = 'signe' AND signed_at >= ${monthStart}), 0) AS revenue
        FROM deals GROUP BY assigned_to`),
      db.execute(sql`
        SELECT actor_user_id, max(created_at) AS last_at
        FROM activity_events GROUP BY actor_user_id`),
      db.execute(sql`
        WITH last_call AS (
          SELECT DISTINCT ON (contact_id) contact_id, next_step_at
          FROM calls WHERE next_step_at IS NOT NULL
          ORDER BY contact_id, date DESC
        )
        SELECT c.assigned_to, count(*)::int AS n
        FROM last_call l
        JOIN contacts c ON c.id = l.contact_id
        WHERE l.next_step_at < now() AND c.archived_at IS NULL
        GROUP BY c.assigned_to`)
    ]);

    const rows = (r: unknown) => (r as { rows?: any[] })?.rows ?? [];
    const callsBy = new Map(rows(callsAgg).map((r: any) => [r.user_id, r]));
    const dealsBy = new Map(rows(dealsAgg).map((r: any) => [r.assigned_to, r]));
    const lastBy = new Map(rows(lastActivity).map((r: any) => [r.actor_user_id, r.last_at]));
    const overdueBy = new Map(rows(overdueAgg).map((r: any) => [r.assigned_to, r.n]));

    const now = Date.now();
    const payload = members.map((m) => {
      const lastAt = lastBy.get(m.id) ? new Date(lastBy.get(m.id)).getTime() : 0;
      const minutes = lastAt ? Math.round((now - lastAt) / 60_000) : Infinity;
      return {
        userId: m.id,
        name: m.name,
        email: m.email,
        // Statut dérivé de l'activité réelle (rep_presence arrive en P2).
        status: minutes <= 30 ? 'actif' : minutes <= 24 * 60 ? 'inactif' : 'hors ligne',
        lastActivityAt: lastAt ? new Date(lastAt).toISOString() : null,
        callsToday: Number(callsBy.get(m.id)?.calls_today ?? 0),
        rdvToday: Number(callsBy.get(m.id)?.rdv_today ?? 0),
        dealsOpen: Number(dealsBy.get(m.id)?.deals_open ?? 0),
        openAmount: Number(dealsBy.get(m.id)?.open_amount ?? 0),
        dealsSigned: Number(dealsBy.get(m.id)?.deals_signed ?? 0),
        revenue: Number(dealsBy.get(m.id)?.revenue ?? 0),
        overdue: Number(overdueBy.get(m.id) ?? 0),
      };
    });
    payload.sort((a, b) => b.callsToday - a.callsToday || a.name.localeCompare(b.name));
    res.json({ members: payload, generatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('Teams live error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Console des reps — le tableau de bord par commercial (cahier des charges §4,
 * « juger l'activité de chaque rep »).
 *
 * ⚠️ L'ÉCHELLE. La base porte ~39 000 prospects dont ~9 400 sur le compte du
 * SuperAdmin. Cette route est donc un CALCUL et jamais un déversement : elle ne
 * ramène AUCUNE ligne de `contacts`, seulement des `GROUP BY`. Cinq requêtes,
 * toutes parallèles, chacune en une passe — mesuré (EXPLAIN ANALYZE) :
 *
 *   | requête                             | lignes | exécution   |Buffers |
 *   |-------------------------------------|--------|-------------|--------|
 *   | R1 roster (users ⟕ presence ⟕ cible)|     25 |      0.18 ms|      10|
 *   | R2 pipeline (GROUP BY rep, étape)   |      6 |      5.68 ms|     900|
 *   | R3 appels   (GROUP BY user_id)      |      8 |      0.09 ms|       3|
 *   | R4 notes    (GROUP BY author_id)    |      2 |      0.09 ms|       1|
 *   | R5 RDV      (GROUP BY user_id)      |      2 |      0.08 ms|       1|
 *
 * R2 est la seule à toucher `contacts`, et par `idx_contacts_assigned` (Index
 * Scan, 9 460 lignes, jamais un Seq Scan sur les 39 000). La variante N+1
 * « une requête par rep » (25 reps × 4 tables = 100 requêtes) mesure 983 ms
 * mur contre 200 ms pour ces 5 agrégats en parallèle : 5× plus lent, et cela
 * croît linéairement avec le nombre de reps.
 *
 * RÉUTILISÉ, pas réécrit :
 * - `STAGE_LABELS` (`utils/events.ts`) pour l'ordre et le libellé des étapes ;
 * - `archived_at IS NULL`, le filtre de `ownedContacts` (`utils/ownership.ts`),
 *   pour que « portefeuille » = exactement ce que la liste des prospects montre ;
 * - la règle « une trace à mon nom » de `loadContactAccess` (`contactExtras.ts`)
 *   — appel, note OU rendez-vous — pour « dernière activité » ;
 * - la forme de repli de `GET /me/presence` (`me.ts`) pour la présence ;
 * - `/teams/live` reste le panneau « aujourd'hui » : cette route ne rejoue pas
 *   ses compteurs du jour, elle répond aux trois questions qu'il ne pose pas
 *   (taille du portefeuille, avancement, période 7/30 jours + objectif).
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
        WHERE u.role IN ('demarcheur', 'admin')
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

      // R3 — appels sur 7 j / 30 j / mois, et la dernière date d'appel.
      // `date_trunc('month', now())` : même période que `rep_targets.period_start`
      // et que `GET /admin/targets/board`.
      run(sql`
        SELECT user_id,
               count(*) FILTER (WHERE date >= ${FENETRES.j7})::int   AS appels7,
               count(*) FILTER (WHERE date >= ${FENETRES.j30})::int  AS appels30,
               count(*) FILTER (WHERE date >= date_trunc('month', now()))::int AS appels_mois,
               max(date) AS dernier_appel
        FROM calls WHERE user_id IS NOT NULL
        GROUP BY user_id`),

      // R4 — notes écrites par le rep (auteur, pas propriétaire du prospect :
      // c'est ce que `contact_notes.author_id` enregistre, cf. `me.ts`/`quality.ts`).
      // C'est couvert par `idx_contact_notes_author (author_id, created_at DESC)`,
      // ajouté au bootstrap de `server/db/index.ts` : sans lui la passe serait
      // un Seq Scan intégral de `contact_notes` à chaque ouverture du panneau.
      // L'ordre DESC suit les fenêtres glissantes (7/30 jours) de `notes7`/`notes30`.
      run(sql`
        SELECT author_id,
               count(*) FILTER (WHERE created_at >= ${FENETRES.j7})::int  AS notes7,
               count(*) FILTER (WHERE created_at >= ${FENETRES.j30})::int AS notes30,
               max(created_at) AS derniere_note
        FROM contact_notes WHERE author_id IS NOT NULL
        GROUP BY author_id`),

      // R5 — rendez-vous TENUS ou MANQUÉS : `at <= now()` écarte un rendez-vous
      // simplement planifié (qui n'est pas du travail accompli), et
      // `status <> 'annule'` écarte un rendez-vous annulé. Même périmètre que
      // le `dernier_rdv` ci-dessous, pour que le compteur et la date se disent.
      run(sql`
        SELECT user_id,
               count(*) FILTER (WHERE at >= ${FENETRES.j7}  AND at <= now() AND status <> 'annule')::int AS rdv7,
               count(*) FILTER (WHERE at >= ${FENETRES.j30} AND at <= now() AND status <> 'annule')::int AS rdv30,
               max(at) FILTER (WHERE at <= now() AND status <> 'annule') AS dernier_rdv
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
      const dernierContact = [
        instant(callsBy.get(id)?.dernier_appel),
        instant(notesBy.get(id)?.derniere_note),
        instant(rdvBy.get(id)?.dernier_rdv),
      ].reduce<number | null>((max, t) => (t === null ? max : max === null || t > max ? t : max), null);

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
        parEtape,
        conversion: {
          signes,
          perdus,
          // null quand rien n'est clos : 0/0 n'est pas « 0 % de réussite ».
          tauxSignature: denominator > 0 ? signes / denominator : null,
          denominateur: denominator,
        },
        activite: {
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
        portefeuille: 'Prospects actifs (contacts.archived_at IS NULL) affectés au rep. La file partagée (assigned_to IS NULL, ~29 800) n\'est rattachée à personne et n\'apparaît donc dans aucun portefeuille.',
        parEtape: 'Instantané des étapes actuelles, pas un entonnoir dans le temps : contacts.stage ne garde que la valeur courante.',
        tauxSignature: 'signes / (signes + perdus) — part des dossiers clos par un rep qui sont gagnés. null si aucun dossier clos.',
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
    const [row] = await db
      .update(alerts)
      .set({ status: 'acked', ackedAt: new Date(), ackedBy: req.user!.userId })
      .where(eq(alerts.id, id))
      .returning();
    if (!row) {
      res.status(404).json({ error: 'Alerte introuvable' });
      return;
    }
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