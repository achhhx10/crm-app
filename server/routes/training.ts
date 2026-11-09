/**
 * API FORMATION — Académie interne, certification N1.
 *
 *   AGENT (ses propres données, jamais celles d'un pair)
 *     GET  /api/training/status                   → l'état des barrières du pack (gate V2)
 *     GET  /api/training/catalog                  → parcours publié + ma progression
 *     GET  /api/training/modules/:key             → détail d'un module (quiz SANS la réponse)
 *     POST /api/training/lessons/:id/progress     → marquer une leçon (seen / completed)
 *     POST /api/training/quizzes/:id/attempt      → passer le quiz (noté par le serveur)
 *     POST /api/training/roleplays                → créer un jeu de rôle (draft / submitted)
 *     GET  /api/training/me                       → mon parcours complet en un appel
 *
 *   ADMIN (console de l'encadrant)
 *     GET  /api/admin/training/overview           → état de formation de tous les agents
 *     GET  /api/admin/training/roleplays          → file de relecture des jeux de rôle
 *     POST /api/admin/training/roleplays/:id/review → publier / renvoyer un jeu de rôle
 *     POST /api/admin/training/certifications      → accorder ou révoquer une N1
 *
 * ---------------------------------------------------------------------------
 * ISOLATION — LA RÈGLE QUI TIENT CE ROUTEUR
 * ---------------------------------------------------------------------------
 *
 * L'IDENTITÉ DE L'AGENT VIENT TOUJOURS DU JETON (`req.user.userId`), JAMAIS
 * DU CORPS DE LA REQUÊTE. Aucun paramètre `userId` n'est lu sur les routes
 * agent : un agent ne peut donc pas lire — ni écrire — la progression d'un
 * pair, même en envoyant `?userId=42` dans le corps. C'est la propriété testée
 * par « un agent ne peut pas lire la progression d'un autre ».
 *
 * Les routes admin, elles, portent `requireAdmin` : un agent qui appelle
 * `/api/admin/training/overview` reçoit 403, pas 200. Les effets admin
 * (relecture d'un jeu de rôle, acord, révocation) sont AUDITÉS par le service
 * (`server/utils/audit.ts`).
 *
 * ---------------------------------------------------------------------------
 * LE QUIZ NE RÉVÈLE JAMAIS LA RÉPONSE AVANT LA TENTATIVE
 * ---------------------------------------------------------------------------
 *
 * `GET /api/training/modules/:key` renvoie l'énoncé et les propositions, mais
 * ni `correct_index` ni `explanation` : ces deux colonnes SONT la réponse. Le
 * débriefing arrive avec le retour de `POST /quizzes/:id/attempt`, une fois la
 * tentative enregistrée. Le service est le seul à lire `correct_index`, et il
 * ne le fait que dans `submitQuizAttempt`.
 *
 * Le score est CALCULÉ PAR LE SERVEUR : le client n'envoie que des choix, il
 * ne peut ni annoncer ni falsifier sa note.
 */
import { Router, type Request, type Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { parseId } from '../utils/paramId.js';
import { audit } from '../utils/audit.js';
import { AGENT_ROLES } from '../utils/ownership.js';
import {
  TrainingError,
  CERTIFICATION_CAPABILITIES,
  TRAINING_LEVEL,
  bulkReviewRoleplays,
  createRoleplay,
  evaluateTrainingGateV2,
  getAdminOverview,
  getCatalog,
  getModuleDetail,
  getMyTraining,
  getRoleplayOverview,
  getTrainingStatus,
  grantCertification,
  invalidateTrainingGateV2,
  listRoleplaysForAdmin,
  markLessonProgress,
  revokeCertification,
  reviewRoleplay,
  submitQuizAttempt,
  type TrainingRoleplayView,
} from '../services/training.js';
import type { TrainingRoleplayStatus } from '../db/schema/training.js';

/* ========================================================================= *
 * OUTILS COMMUNS
 * ========================================================================= */

/**
 * Clé de comptage « IP + utilisateur », alignée sur `cleUtilisateur` de
 * `middleware/rateLimit.ts`. Le helper de ce module n'est pas exporté et ce
 * fichier ne peut pas le modifier : on en reproduit les deux règles, comme
 * `server/routes/admin.ts` le fait déjà.
 *
 * `ipKeyGenerator` est obligatoire : sans lui, express-rate-limit rejette la
 * configuration (ERR_ERL_KEY_GEN_IPV6) parce qu'une adresse IPv6 brute est
 * détournable.
 */
const cleUtilisateur = (req: Request): string =>
  `${ipKeyGenerator(req.ip ?? '')}#${(req as AuthRequest).user?.userId ?? ''}`;

/**
 * Quota des TENTATIVES DE QUIZ : 60 / 15 min, clé IP + utilisateur.
 *
 * Pourquoi un quota alors que le quiz borne déjà le nombre de tentatives
 * (`max_attempts` sur la ligne du quiz) ? Parce que les deux bornes ne protègent
 * pas la même chose : `max_attempts` compte les tentatives CONSERVÉES, il
 * n'empêche pas de marteler la route pour enregistrer des lignes. Le quota
 * ferme la porte à la boucle (agent qui reclique « envoyer », script) sans
 * fermer celle d'un agent qui reprend un parcours en cours : 60 tentatives
 * sur 15 minutes, c'est largement plus que les 21 qu'un parcours complet
 * exige (7 quiz × 3 tentatives).
 */
const quizAttemptLimiter = createLimiter({
  limit: 60,
  message: 'Trop de tentatives de quiz envoyées, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Quota de CRÉATION DE JEU DE RÔLE : 30 / 15 min, clé IP + utilisateur.
 *
 * Un jeu de rôle est une saisie longue : l'agent écrit sa mise en situation.
 * Un quota bas serait pénible ; l'absence de quota laisserait un client
 * défectueux créer des brouillons vides en boucle. 30 laisse la marge d'un
 * parcours normal (3 publiés + plusieurs brouillons) et refuse la boucle.
 */
const roleplayCreateLimiter = createLimiter({
  limit: 30,
  message: 'Trop de jeux de rôle créés, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/** Enveloppe une route async : aucune rejection non gérée ne tue le process. */
function handle(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => sendError(res, error));
  };
}

/**
 * Traduit une erreur métier en réponse HTTP.
 *
 * `TrainingError` porte son statut (400/404/409) et un `code` stable : le
 * client peut distinguer « module introuvable » de « nombre maximal de
 * tentatives atteint » sans lire le texte du message.
 */
function sendError(res: Response, error: unknown): void {
  if (error instanceof TrainingError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      details: error.details ?? undefined,
    });
    return;
  }
  console.error('[training] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

/** Réponse 400 homogeneous pour une charge utile refusée par le schéma. */
function badRequest(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: error.errors.map((issue) => issue.message).join(', '),
    code: 'invalid_payload',
  });
}

/* ========================================================================= *
 * FILE DE RELECTURE — L'AUTEUR DES JEUX DE RÔLE
 * ========================================================================= */

/** Un jeu de rôle enrichi de l'identité de son auteur (file admin). */
export interface AdminRoleplayView extends TrainingRoleplayView {
  agent: { userId: number; name: string; email: string } | null;
}

/**
 * JOINDRE L'AUTEUR — une file de relecture SANS le nom de l'agent est
 * inexploitable : on ne sait pas à QUI on écrit.
 *
 * Le service de formation expose les jeux de rôle sans leur auteur ; on le
 * complète ici, en UNE requête indexée
 * (`idx_training_roleplays_user_created`), plutôt que de modifier le service
 * (hors périmètre de ce lot) ou de faire une requête par jeu de rôle.
 *
 * `LEFT JOIN` : un compte supprimé ne doit pas faire disparaître le jeu de
 * rôle de la file — il reste à relire, avec un auteur inconnu.
 */
async function withRoleplayAuthors(roleplays: TrainingRoleplayView[]): Promise<AdminRoleplayView[]> {
  if (roleplays.length === 0) return [];
  const ids = roleplays.map((roleplay) => roleplay.id);
  const result = (await db.execute(sql`
    SELECT r.id, r.user_id, u.name, u.email
      FROM training_roleplays r
      LEFT JOIN users u ON u.id = r.user_id
     WHERE r.id IN (${sql.join(ids, sql`, `)})
  `)) as { rows?: unknown } | null;
  const rows = Array.isArray(result?.rows) ? (result?.rows as Array<Record<string, unknown>>) : [];
  const byId = new Map<number, { userId: number; name: string; email: string }>();
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isFinite(id)) continue;
    byId.set(id, {
      userId: Number(row.user_id),
      name: typeof row.name === 'string' ? row.name : 'Compte supprimé',
      email: typeof row.email === 'string' ? row.email : '',
    });
  }
  return roleplays.map((roleplay) => ({ ...roleplay, agent: byId.get(roleplay.id) ?? null }));
}

/* ========================================================================= *
 * SCHÉMAS DE VALIDATION
 * ========================================================================= */

/** Clé métier de module : stable, lisible, en minuscules (`m1-preparation`). */
const moduleKeySchema = z
  .string()
  .trim()
  .min(1, 'La clé de module est requise')
  .max(120, 'La clé de module est trop longue')
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'Clé de module invalide');

/** Progression d'une leçon : `seen` (ouvert) ou `completed` (terminé). */
const lessonProgressSchema = z
  .object({
    status: z.enum(['seen', 'in_progress', 'completed']).optional(),
    completed: z.boolean().optional(),
  })
  .strict();

/** Une réponse à une question : la clé de la question et l'option choisie. */
const answerSchema = z.object({
  questionKey: z.string().trim().min(1, 'La clé de question est requise').max(200),
  selectedIndex: z.coerce
    .number()
    .int('L\'option choisie doit être un entier')
    .min(-1, 'L\'option choisie est invalide')
    .max(50, 'L\'option choisie est invalide'),
});

/**
 * Charge utile d'une tentative.
 *
 * Deux formes acceptées : la liste explicite (`[{ questionKey, selectedIndex }]`)
 * et la table (`{ "m1-q1": 2 }`). La forme liste est la forme canonique ; la
 * forme table est acceptée parce qu'elle est plus simple à produire depuis un
 * formulaire. Les deux sont normalisées en liste avant d'atteindre le service.
 */
const quizAttemptSchema = z
  .object({
    answers: z.union([
      z.array(answerSchema).max(200),
      z.record(z.string().min(1), z.coerce.number().int().min(-1).max(50)).refine(
        (value) => Object.keys(value).length <= 200,
        'Trop de réponses',
      ),
    ]),
  })
  .strict();

/** Création d'un jeu de rôle par l'agent. */
const roleplayCreateSchema = z
  .object({
    /** Scénario officiel : le serveur retrouve module, énoncé et critères. */
    scenarioKey: z.string().trim().min(1, 'La clé du scénario est requise').max(120).optional(),
    moduleKey: moduleKeySchema.optional(),
    moduleId: z.coerce.number().int().positive().optional(),
    scenario: z.string().trim().min(1, 'La situation est requise').max(8000, 'Situation trop longue').optional(),
    /** Réponse écrite de l'agent (alias de `script`). */
    response: z.string().max(20000, 'La réponse est trop longue').nullish(),
    script: z.string().max(20000, 'Le déroulé est trop long').nullish(),
    status: z.enum(['draft', 'submitted']).optional(),
  })
  .strict()
  .refine((value) => Boolean(value.scenarioKey || value.scenario), {
    message: 'La situation est requise',
    path: ['scenario'],
  });

/** Relecture admin d'un jeu de rôle : publier ou renvoyer. */
const roleplayReviewSchema = z
  .object({
    action: z.enum(['publish', 'send_back'], {
      errorMap: () => ({ message: 'Action invalide : « publish » ou « send_back »' }),
    }),
    score: z.coerce.number().min(0, 'La note est négative').max(100, 'La note dépasse 100').nullish(),
    feedback: z.string().trim().max(5000, 'Le retour est trop long').nullish(),
    status: z.enum(['draft', 'submitted']).optional(),
  })
  .strict();

/** Relecture admin EN LOT : 1 à 50 jeux de rôle, tout ou rien. */
const roleplayBulkReviewSchema = z
  .object({
    action: z.enum(['publish', 'send_back'], {
      errorMap: () => ({ message: 'Action invalide : « publish » ou « send_back »' }),
    }),
    ids: z
      .array(z.coerce.number().int().positive('Identifiant invalide'))
      .min(1, 'Sélectionnez au moins un jeu de rôle')
      .max(50, '50 jeux de rôle maximum par lot'),
    score: z.coerce.number().min(0, 'La note est négative').max(100, 'La note dépasse 100').nullish(),
    feedback: z.string().trim().max(5000, 'Le retour est trop long').nullish(),
  })
  .strict();

/** Accord ou révocation d'une certification N1. */
const certificationSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('grant'),
      userId: z.coerce.number().int().positive('L\'identifiant du compte est requis'),
      level: z.literal('N1').optional(),
      source: z.enum(['assessment', 'admin_override']).optional(),
      score: z.coerce.number().min(0).max(100).nullish(),
      /**
       * MOTIF de la dérogation. Obligatoire UNIQUEMENT pour
       * `source: 'admin_override'` (le défaut) : une dérogation sans motif
       * n'est pas opposable. La longueur minimale (5) est vérifiée après le
       * schéma pour renvoyer un `code` stable (`reason_required`).
       */
      reason: z.string().trim().max(1000).optional(),
      /**
       * Capacités accordées. Absent = certification complète. Une liste vide
       * est refusée : une certification qui ne couvre rien n'est pas une
       * certification.
       */
      capabilities: z.array(z.enum(CERTIFICATION_CAPABILITIES)).min(1, 'Au moins une capacité est requise').optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('revoke'),
      userId: z.coerce.number().int().positive('L\'identifiant du compte est requis'),
      /**
       * Le MOTIF est obligatoire : une révocation sans motif n'est pas
       * opposable (« pourquoi ce rep est-il bloqué ? » n'a pas de réponse).
       *
       * La longueur est vérifiée dans la route (pas ici) pour renvoyer le
       * `code` stable `reason_required` et un message explicite, au lieu du
       * « Required » de zod que l'admin lirait comme une panne.
       */
      reason: z.string().trim().max(1000).optional(),
    })
    .strict(),
]);

/** Longueur minimale d'un motif de dérogation ou de révocation. */
const CERTIFICATION_REASON_MIN_LENGTH = 5;

/**
 * Compte visé par une décision de certification.
 *
 * Une certification N1 est un droit de TRAVAIL : elle ne s'applique qu'à un
 * compte agent actif. Accorder une dérogation à un admin, un manager ou un
 * compte désactivé produirait une ligne qui ne serait jamais lue par le gate
 * (ou qui rouvrirait un compte fermé) — on refuse donc explicitement.
 */
interface CertificationTargetRow {
  id: number | string;
  role: string;
  disabled_at: unknown;
}

async function assertCertificationTarget(actorUserId: number, targetUserId: number): Promise<void> {
  // Auto-action : un admin ne se certifie pas lui-même. Le rôle admin serait
  // déjà refusé plus bas, mais le message doit dire POURQUOI sans ambiguïté.
  if (actorUserId === targetUserId) {
    throw new TrainingError(
      409,
      'Vous ne pouvez pas modifier votre propre certification',
      'self_action_forbidden',
    );
  }

  const result = (await db.execute(sql`
    SELECT id, role, disabled_at
      FROM users
     WHERE id = ${targetUserId}
     LIMIT 1
  `)) as { rows?: unknown } | null;
  const rows = Array.isArray(result?.rows) ? (result!.rows as CertificationTargetRow[]) : [];
  const target = rows[0];
  if (!target) {
    throw new TrainingError(404, 'Compte introuvable', 'account_not_found');
  }
  if (target.disabled_at !== null && target.disabled_at !== undefined) {
    throw new TrainingError(
      409,
      'Ce compte est désactivé : sa certification ne peut pas être modifiée',
      'account_disabled',
    );
  }
  const role = typeof target.role === 'string' ? target.role : '';
  if (!(AGENT_ROLES as readonly string[]).includes(role)) {
    throw new TrainingError(
      409,
      'La certification N1 ne s’applique qu’aux comptes agents',
      'not_agent_account',
    );
  }
}

/* ========================================================================= *
 * ROUTEUR AGENT — /api/training
 * ========================================================================= */

const router = Router();

// `globalApiAuth` protège déjà /api ; ce `authMiddleware` garde le routeur
// sûr même monté ailleurs (tests, futur mobile).
router.use(authMiddleware);

/**
 * GET /api/training/catalog — le parcours de l'agent.
 *
 * Modules PUBLIÉS + leçons (métadonnées) + quiz (résumé) + MA progression +
 * mon état de certification. Un agent ne voit QUE sa progression : l'identifiant
 * utilisé est celui du jeton.
 */
router.get(
  '/catalog',
  handle(async (req, res) => {
    const catalog = await getCatalog(req.user!.userId);
    res.json(catalog);
  }),
);

/**
 * GET /api/training/modules/:key — le détail d'un module.
 *
 * Le quiz est renvoyé SANS `correct_index` ni `explanation` : la réponse ne
 * sort qu'après une tentative.
 */
router.get(
  '/modules/:key',
  handle(async (req, res) => {
    const parsed = moduleKeySchema.safeParse(req.params.key);
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const detail = await getModuleDetail(req.user!.userId, parsed.data);
    res.json(detail);
  }),
);

/**
 * POST /api/training/lessons/:id/progress — marquer une leçon.
 *
 * `status: 'completed'` termine la leçon (terminal : elle ne peut pas être
 * remise en cours). La progression du module est recalculée, et la N1 peut
 * alors être auto-délivrée si le parcours est complet.
 */
router.post(
  '/lessons/:id/progress',
  handle(async (req, res) => {
    const lessonId = parseId(req.params.id);
    if (lessonId === null) {
      res.status(404).json({ error: 'Leçon de formation introuvable', code: 'lesson_not_found' });
      return;
    }
    const parsed = lessonProgressSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const requested =
      parsed.data.completed === true || parsed.data.status === 'completed' ? 'completed' : 'seen';
    const result = await markLessonProgress(req.user!.userId, lessonId, requested);
    res.json(result);
  }),
);

/**
 * POST /api/training/quizzes/:id/attempt — passer le quiz.
 *
 * Le client n'envoie QUE ses choix. Le serveur note, enregistre la tentative,
 * puis renvoie le débriefing (bonne réponse + explication). La borne de
 * tentatives vient de la LIGNE DU QUIZ (`max_attempts`).
 */
router.post(
  '/quizzes/:id/attempt',
  quizAttemptLimiter,
  handle(async (req, res) => {
    const quizId = parseId(req.params.id);
    if (quizId === null) {
      res.status(404).json({ error: 'Quiz de formation introuvable', code: 'quiz_not_found' });
      return;
    }
    const parsed = quizAttemptSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const answers = Array.isArray(parsed.data.answers)
      ? parsed.data.answers
      : Object.entries(parsed.data.answers).map(([questionKey, selectedIndex]) => ({
          questionKey,
          selectedIndex,
        }));
    const attempt = await submitQuizAttempt(req.user!.userId, quizId, { answers });
    res.json(attempt);
  }),
);

/**
 * GET /api/training/roleplays/overview — les trois scénarios et leur état.
 *
 * L'agent voit EXACTEMENT ce qui reste : chaque carte porte le scénario
 * officiel, son état (`todo`, `draft`, `submitted`, `published`, `rejected`)
 * et sa dernière réponse. Aucun identifiant d'agent n'est accepté : le suivi
 * vient du jeton.
 */
router.get(
  '/roleplays/overview',
  handle(async (req, res) => {
    const overview = await getRoleplayOverview(req.user!.userId);
    res.json(overview);
  }),
);

/**
 * POST /api/training/roleplays — créer un jeu de rôle.
 *
 * `status: 'submitted'` envoie la mise en situation à l'encadrant ; par
 * défaut le jeu de rôle naît en `draft`. Seul le statut `published` compte
 * pour la certification N1.
 *
 * Avec `scenarioKey`, l'agent travaille sur un scénario OFFICIEL : le serveur
 * retrouve le module et l'énoncé dans le contenu éditorial. `response` est
 * l'alias lisible de `script`.
 */
router.post(
  '/roleplays',
  roleplayCreateLimiter,
  handle(async (req, res) => {
    const parsed = roleplayCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    if (
      !parsed.data.scenarioKey &&
      !parsed.data.moduleKey &&
      parsed.data.moduleId === undefined
    ) {
      res.status(400).json({
        error: 'Module de formation requis',
        code: 'module_required',
      });
      return;
    }
    const roleplay = await createRoleplay(req.user!.userId, parsed.data);
    res.status(201).json(roleplay);
  }),
);

/**
 * GET /api/training/status — l'état d'activation complet (gate V2).
 *
 * C'est la lecture que le cockpit utilise pour afficher les barrières du pack
 * SANS attendre un 403. `?contactId=` ajoute la barrière prospect (DNC,
 * archivage, étape, périmètre, cooldown).
 *
 * CONTRAT ADDITIF : `missing.{modules,quizzes,roleplays}`, `resumeUrl` et
 * `blockReason` restent présents pour les écrans existants.
 */
router.get(
  '/status',
  handle(async (req, res) => {
    const rawContactId = req.query.contactId;
    const contactId = rawContactId === undefined ? null : parseId(rawContactId);
    const result = await evaluateTrainingGateV2(req.user!.userId, { contactId });
    res.json({
      ...result,
      level: TRAINING_LEVEL,
    });
  }),
);

/**
 * GET /api/training/me — tout mon parcours en un appel.
 *
 * Certifications, progression par module, résultats de quiz et jeux de rôle.
 * Les données sont celles de l'agent connecté : il n'y a aucun paramètre
 * d'identification dans la requête.
 *
 * `gate` (additif) porte l'état des barrières V2 : la page académie peut
 * l'afficher sans second appel.
 */
router.get(
  '/me',
  handle(async (req, res) => {
    const mine = await getMyTraining(req.user!.userId);
    const gate = await evaluateTrainingGateV2(req.user!.userId);
    res.json({ ...mine, gate });
  }),
);

/* ========================================================================= *
 * ROUTEUR ADMIN — /api/admin/training
 * ========================================================================= */

const adminRouter = Router();

// `requireAdmin` : un agent reçoit 403 sur TOUTES les routes de ce routeur.
// Le filtrage par rôle est fait UNE fois, ici, et non route par route.
adminRouter.use(authMiddleware, requireAdmin);

/**
 * GET /api/admin/training/overview — l'état de formation de tous les agents.
 *
 * Pour chaque agent : modules terminés, notes de quiz, jeux de rôle en
 * attente, état de la certification (legacy / assessment / admin_override),
 * certificats révoqués, dernière activité. Le tableau de bord donne le taux
 * de complétion global et la LISTE DE BLOCAGE — pour chaque agent bloqué, ce
 * qui manque EXACTEMENT (module, quiz ou jeu de rôle).
 */
adminRouter.get(
  '/overview',
  handle(async (_req, res) => {
    const overview = await getAdminOverview();
    res.json(overview);
  }),
);

/**
 * GET /api/admin/training/roleplays — la file de relecture.
 *
 * `?status=submitted` isole les jeux de rôle en attente de relecture.
 *
 * Chaque ligne porte l'AUTEUR (nom, e-mail) : relire une mise en situation
 * sans savoir de qui elle vient n'a aucun sens, et l'admin doit pouvoir
 * rattacher le retour à la personne concernée.
 */
adminRouter.get(
  '/roleplays',
  handle(async (req, res) => {
    const raw = typeof req.query.status === 'string' ? req.query.status : undefined;
    let status: TrainingRoleplayStatus | undefined;
    if (raw !== undefined) {
      const parsed = z.enum(['draft', 'submitted', 'published']).safeParse(raw);
      if (!parsed.success) {
        badRequest(res, parsed.error);
        return;
      }
      status = parsed.data;
    }
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const limit = Number.isInteger(limitRaw) && (limitRaw as number) > 0 ? (limitRaw as number) : undefined;
    const roleplays = await listRoleplaysForAdmin({ status, limit });
    res.json({ roleplays: await withRoleplayAuthors(roleplays) });
  }),
);

/**
 * POST /api/admin/training/roleplays/bulk-review — publier ou renvoyer une
 * sélection (1 à 50), en une transaction.
 *
 * Les identifiants sont les seuls paramètres : l'identité de l'admin vient du
 * jeton. Le service valide que TOUTES les lignes sont `submitted` avant
 * d'écrire ; sinon le lot entier est refusé (409). Chaque ligne est auditée.
 */
adminRouter.post(
  '/roleplays/bulk-review',
  handle(async (req, res) => {
    const parsed = roleplayBulkReviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const result = await bulkReviewRoleplays(req.user!.userId, parsed.data);
    res.json(result);
  }),
);

/**
 * POST /api/admin/training/roleplays/:id/review — relire un jeu de rôle.
 *
 * `publish` : le jeu de rôle est PUBLIÉ (note + retour) — c'est ce statut qui
 * compte pour la N1, et il peut déclencher l'auto-délivrance de la
 * certification si le parcours est complet. `send_back` : il est renvoyé à
 * l'agent en `draft` avec un retour OBLIGATOIRE. `submitted` est refusé par
 * le service : un renvoi doit sortir le jeu de rôle de la file de relecture.
 *
 * L'action est AUDITÉE par le service.
 */
adminRouter.post(
  '/roleplays/:id/review',
  handle(async (req, res) => {
    const roleplayId = parseId(req.params.id);
    if (roleplayId === null) {
      res.status(404).json({ error: 'Jeu de rôle introuvable', code: 'roleplay_not_found' });
      return;
    }
    const parsed = roleplayReviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const reviewed = await reviewRoleplay(req.user!.userId, roleplayId, parsed.data);
    res.json(reviewed);
  }),
);

/**
 * POST /api/admin/training/certifications — accorder ou révoquer une N1.
 *
 * CONTRÔLE TOTAL, MAIS TRACÉ. L'admin peut certifier N'IMPORTE QUEL compte
 * agent actif, même si son parcours n'est pas validé (`admin_override`), et
 * retirer la certification de n'importe qui. Les garde-fous sont :
 *   - le compte doit exister et être ACTIF (un compte désactivé est refusé) ;
 *   - le compte doit être un AGENT (jamais un admin ni un manager) ;
 *   - l'admin ne peut pas modifier sa propre certification ;
 *   - le MOTIF est obligatoire (5 caractères minimum) pour une dérogation
 *     comme pour une révocation ;
 *   - toute action est AUDITÉE ;
 *   - la réponse porte `canCall`, l'effet réel de l'action.
 *
 * ACCORDER (`action: 'grant'`) :
 *   - `source: 'assessment'` : refusé (409) si le parcours n'est pas validé —
 *     la certification CONSTATE un parcours réel ;
 *   - `source: 'admin_override'` : dérogation explicite, toujours possible,
 *     toujours auditée ;
 *   - la version de contenu portée est `fr-v1` (celle du parcours évalué).
 *
 * RÉVOQUER (`action: 'revoke'`) : le motif est OBLIGATOIRE et la date de
 * révocation est posée. La révocation est un VETO : l'agent reste bloqué
 * jusqu'à une nouvelle certification. Le cache du gate est invalidé pour que
 * le blocage soit IMMÉDIAT, sans attendre les 5 secondes de TTL.
 */
adminRouter.post(
  '/certifications',
  handle(async (req, res) => {
    const parsed = certificationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }

    const actorUserId = req.user!.userId;
    const targetUserId = parsed.data.userId;
    await assertCertificationTarget(actorUserId, targetUserId);

    if (parsed.data.action === 'grant') {
      const source = parsed.data.source ?? 'admin_override';
      const reason = (parsed.data.reason ?? '').trim();

      if (source === 'admin_override' && reason.length < CERTIFICATION_REASON_MIN_LENGTH) {
        res.status(400).json({
          error: 'Un motif de dérogation est obligatoire (5 caractères minimum)',
          code: 'reason_required',
        });
        return;
      }

      const certification = await grantCertification(actorUserId, {
        userId: targetUserId,
        level: parsed.data.level ?? 'N1',
        source,
        score: parsed.data.score ?? null,
        capabilities: parsed.data.capabilities,
      });

      // Le cache du gate est une optimisation, jamais une source de vérité :
      // on le vide pour que `canCall` bascule au prochain appel, sans TTL.
      invalidateTrainingGateV2(targetUserId);
      const status = await getTrainingStatus(targetUserId);

      if (source === 'admin_override') {
        // Le service audite déjà le `grant` ; cette seconde trace porte le
        // MOTIF, qui n'existe pas dans la table de certification.
        await audit({
          entity: 'training_certification',
          entityId: certification.id,
          action: 'grant_override',
          actorUserId,
          before: null,
          after: {
            userId: targetUserId,
            level: 'N1',
            source,
            reason,
            capabilities: parsed.data.capabilities ?? null,
            canCall: status.canCall,
          },
        });
      }

      res.status(201).json({ action: 'grant', certification, canCall: status.canCall });
      return;
    }

    const reason = (parsed.data.reason ?? '').trim();
    if (reason.length < CERTIFICATION_REASON_MIN_LENGTH) {
      res.status(400).json({
        error: 'Un motif de révocation est obligatoire (5 caractères minimum)',
        code: 'reason_required',
      });
      return;
    }

    const certification = await revokeCertification(actorUserId, {
      userId: targetUserId,
      reason,
    });

    invalidateTrainingGateV2(targetUserId);
    const status = await getTrainingStatus(targetUserId);

    res.json({ action: 'revoke', certification, canCall: status.canCall });
  }),
);

export { router as trainingRoutes, adminRouter as adminTrainingRoutes };
export default router;
