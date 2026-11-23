import { Router, Response } from 'express';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import {
  users,
  contacts,
  auditLog,
  contactNotes,
  teams,
  teamMembers,
  departments,
  repPresence,
  chatAttachments,
  candidateTests,
  passwordResetTokens,
  calls,
  meetings,
  contactStageHistory,
} from '../db/schema.js';
import { eq, and, ne, isNull, isNotNull, count, sql, asc, desc, inArray, type SQL } from 'drizzle-orm';
import { hashPassword, comparePassword } from '../utils/password.js';
import { generateToken, generateStreamToken, generateMfaTicket, MFA_TICKET_TTL_SECONDS } from '../utils/jwt.js';
import { authMiddleware, requireRole, requireAdmin, AuthRequest } from '../middleware/auth.js';
import { normalizeRole } from '../middleware/policy.js';
import { streamTokenLimiter, refreshLimiter, passwordResetLimiter } from '../middleware/rateLimit.js';
import { parseId } from '../utils/paramId.js';
import { audit } from '../utils/audit.js';
import { isMfaEncryptionConfigured } from '../utils/mfaCrypto.js';
import { getLoginMfaState } from '../services/mfa.js';
import { deleteChatAttachmentObjects } from '../services/chat.js';
import authMfaRoutes from './authMfa.js';

const router = Router();

// ---------------------------------------------------------------------------
// INVARIANTS « DÉSACTIVATION DE COMPTE »
// Partagés par /login, /stream-token, /me, /users/:id/disable et /refresh.
// ---------------------------------------------------------------------------

/**
 * Message unique de rejet. Volontairement 401 et non 403 : front comme mobile
 * vident leur session et redirigent vers /login sur TOUT 401
 * (src/lib/api.ts et mobile/src/lib/api.ts), donc un 403 laisserait un rep
 * désactivé « connecté » avec un écran mort devant lui.
 */
const ACCOUNT_DISABLED_ERROR = 'Compte désactivé. Contactez votre administrateur.';

/**
 * Préférence de notification chat globale (Lot 4b).
 *
 * La valeur est contrôlée par la contrainte SQL, mais une base restaurée ou un
 * ancien dump peut porter autre chose : on retombe alors sur `all` plutôt que
 * d'envoyer au client une valeur qu'il ne saurait pas interpréter.
 */
function normalizeChatNotifyDefault(value: unknown): 'all' | 'mentions' | 'none' {
  return value === 'mentions' || value === 'none' ? value : 'all';
}

/** Type de la transaction Drizzle. Un helper qui reçoit le `tx` NE DOIT PAS
 *  rappeler `db.` : il ouvrirait une autre connexion du pool, hors transaction,
 *  et les verrous posés ici ne seraient pas tenus. */
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Ce qu'on expose d'un compte : jamais le hash du mot de passe. */
function accountSnapshot(user: {
  id: number; name: string; email: string; role: string; disabledAt: Date | null;
  departmentId?: number | null; country?: string | null;
}) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    disabledAt: user.disabledAt,
    departmentId: user.departmentId ?? null,
    country: user.country ?? null,
  };
}

/**
 * État SENSIBLE d'un compte, tel qu'il doit apparaître dans `audit_log`.
 *
 * Volontairement limité aux quatre champs de gouvernance : rôle, état
 * d'activation, équipe et département. Ni nom, ni email, ni mot de passe, ni
 * hash ne doivent entrer dans la trace : le journal sert à répondre à « qui a
 * changé les droits de qui, et quand ? », pas à recopier la fiche du compte.
 * Le booléen `disabled` est plus lisible qu'une date brute, et il est stable
 * entre la désactivation (date posée) et la réactivation (date effacée).
 */
function sensitiveUserAuditState(user: {
  role: string;
  disabledAt: Date | null;
  teamId?: number | null;
  departmentId?: number | null;
}) {
  return {
    role: user.role,
    disabled: user.disabledAt !== null && user.disabledAt !== undefined,
    teamId: user.teamId ?? null,
    departmentId: user.departmentId ?? null,
  };
}

/**
 * Nombre d'administrateurs ACTIFS, lu SOUS VERROU de lignes.
 *
 * `FOR UPDATE` sur les lignes `role='admin' AND disabled_at IS NULL` : deux
 * désactivations concurrentes se sérialisent sur ces lignes, et la seconde
 * relit le prédicat APRÈS avoir obtenu le verrou — en READ COMMITTED,
 * PostgreSQL réévalue la ligne qu'elle s'apprête à verrouiller. Sans ça, deux
 * admins désactivés « en même temps » passent tous les deux le test `count > 1`
 * et le CRM se retrouve avec ZÉRO administrateur : plus personne ne peut se
 * connecter pour piloter, et plus aucun moyen de revenir en arrière depuis
 * l'interface. Le verrou doit être tenu par la transaction qui APPLIQUE le
 * changement (cf. handleDisable), sinon il est relâché avant l'écriture.
 */
async function lockActiveAdminCount(tx: DbTx): Promise<number> {
  const admins = await tx.select({ id: users.id }).from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.disabledAt)))
    .for('update');
  return admins.length;
}

/**
 * RÉVOCATION DE SESSIONS, DANS LA TRANSACTION QUI ÉCRIT LE CHANGEMENT.
 *
 * `users.token_version` est la seule chose qui coupe réellement les JWT déjà
 * émis : `server/middleware/auth.ts` compare le claim `ver` du jeton à cette
 * colonne à CHAQUE requête authentifiée. Un incrément hors transaction
 * laisserait une fenêtre pendant laquelle le nouveau rôle (ou le nouveau mot
 * de passe) est en base alors que l'ancien jeton — éventuellement admin —
 * reste accepté. Le helper est donc appelé avec le `tx` de l'écriture.
 */
async function revokeUserSessions(tx: DbTx, userId: number): Promise<void> {
  await tx.update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1` as any })
    .where(eq(users.id, userId));
}

/**
 * Un mot de passe posé par un administrateur rend caducs les liens de
 * réinitialisation encore en circulation : ils ont été demandés pour l'ANCIEN
 * secret et ne doivent pas permettre de reprendre la main après coup. Les
 * lignes restent en base (`used_at` renseigné) pour l'audit et le diagnostic,
 * exactement comme le fait `requestPasswordReset` quand il émet un nouveau lien.
 */
async function invalidatePasswordResetTokens(tx: DbTx, userId: number): Promise<void> {
  await tx.update(passwordResetTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));
}

/**
 * Coupe la session d'un compte désactivé (ou disparu) à partir d'un jeton déjà
 * vérifié par `authMiddleware`. Renvoie `true` si la requête a été répondue.
 *
 * POURQUOI C'EST ICI ET PAS DANS LE MIDDLEWARE : `authMiddleware` valide la
 * SIGNATURE du jeton et n'interroge jamais la base ; un jeton déjà délivré
 * reste donc accepté jusqu'à son expiration (7 jours sur cette API). Chaque
 * route d'authentification repasse par ici, ce qui ferme la session côté client
 * (front comme mobile réagissent à un 401 en purgeant le jeton local et en
 * renvoyant vers /login). Le filet COMPLET — toutes les routes, pas seulement
 * /api/auth — se pose dans `server/middleware/auth.ts`, qui n'appartient pas à
 * cette correction :
 *   SELECT 1 FROM users
 *    WHERE id = $1 AND (disabled_at IS NULL OR disabled_at <= to_timestamp($2))
 * où $2 est le claim `iat` du jeton : un jeton émis AVANT la désactivation est
 * alors refusé sans attendre son expiration, et il ne faut ni nouvelle colonne
 * ni modification de utils/jwt.ts (jsonwebtoken pose `iat` tout seul).
 */
async function endsDisabledSession(userId: number, res: Response): Promise<boolean> {
  const account = (await db.select({ disabledAt: users.disabledAt }).from(users)
    .where(eq(users.id, userId)))[0];
  if (!account) {
    res.status(401).json({ error: 'Utilisateur non trouvé' });
    return true;
  }
  if (account.disabledAt) {
    res.status(401).json({ error: ACCOUNT_DISABLED_ERROR });
    return true;
  }
  return false;
}

router.post('/register', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { name, email, password, role, departmentId, country } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ error: 'Nom, email et mot de passe requis' });
      return;
    }

    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères' });
      return;
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = (await db.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.email, normalizedEmail)))[0];
    if (existing) {
      // Un rep désactivé garde son email : c'est son identité de connexion. Le
      // dire évite qu'un admin recrée le compte en doublon et rompe le lien
      // entre l'utilisateur et l'historique qui lui reste rattaché.
      res.status(400).json({
        error: existing.disabledAt
          ? 'Cet email appartient à un compte désactivé : réactivez-le au lieu de le recréer'
          : 'Cet email est déjà utilisé',
      });
      return;
    }

    // Rôles canoniques : admin, manager, agent. `demarcheur` reste un alias
    // d'entrée stocké `agent`.
    const userRole = role === 'admin' ? 'admin' : role === 'manager' ? 'manager' : 'agent';
    // Décision propriétaire : un manager SANS pays couvre TOUS les pays (null).
    // Son périmètre reste borné par le département. Pour tous les autres rôles,
    // l'absence de pays conserve le comportement historique (défaut CH).
    const countryProvided = country !== undefined && country !== null && country !== '';
    const normalizedCountry: string | null = countryProvided
      ? String(country)
      : userRole === 'manager'
        ? null
        : 'CH';
    if (normalizedCountry !== null && !['CH', 'FR', 'DE'].includes(normalizedCountry)) {
      res.status(400).json({ error: 'Pays invalide (CH, FR ou DE)' });
      return;
    }
    let resolvedDepartmentId: number | null = null;
    if (departmentId !== undefined && departmentId !== null && departmentId !== '') {
      const wanted = Number(departmentId);
      if (!Number.isInteger(wanted) || wanted <= 0) {
        res.status(400).json({ error: 'Département invalide' });
        return;
      }
      const [dept] = await db.select({ id: departments.id }).from(departments).where(eq(departments.id, wanted));
      if (!dept) {
        res.status(400).json({ error: 'Département inconnu' });
        return;
      }
      resolvedDepartmentId = wanted;
    }
    // Le département reste OBLIGATOIRE pour un manager : c'est lui qui borne
    // le périmètre quand `country` vaut NULL (« tous les pays »). Sans
    // département ET sans pays, le manager verrait tous les comptes de tous
    // les pays — ce n'est jamais ce que l'admin croit accorder en silence.
    if (userRole === 'manager' && resolvedDepartmentId === null) {
      res.status(400).json({
        error:
          'Un manager doit avoir un département de périmètre. Sans département, son périmètre serait TOUS LES PAYS : choisissez un département.',
      });
      return;
    }

    const hashedPassword = await hashPassword(password);
    const [user] = await db.insert(users).values({
      name: String(name).trim(),
      email: normalizedEmail,
      password: hashedPassword,
      role: userRole,
      departmentId: resolvedDepartmentId,
      country: normalizedCountry,
    }).returning({
      id: users.id, name: users.name, email: users.email, role: users.role,
      teamId: users.teamId, departmentId: users.departmentId, country: users.country,
    });

    // A1 — toute création de compte laisse une trace. Sans elle, un admin
    // pouvaient ouvrir des accès sans que le journal de conformité ne le
    // montre : le journal ne connaissait que les changements et suppressions.
    // `audit()` reste non bloquant (cf. utils/audit.ts) : une panne du journal
    // ne doit pas annuler un compte déjà créé. Aucun secret ici — seulement les
    // champs utiles au contrôle des droits.
    await audit({
      entity: 'user',
      entityId: user.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: {
        email: user.email,
        role: user.role,
        teamId: user.teamId ?? null,
        departmentId: user.departmentId ?? null,
        country: user.country ?? null,
      },
    });

    res.json(user);
  } catch (error) {
    console.error('Register error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({ error: 'Email et mot de passe requis' });
      return;
    }

    const user = (await db.select().from(users).where(eq(users.email, String(email).trim().toLowerCase())))[0];
    if (!user) {
      res.status(401).json({ error: 'Email ou mot de passe incorrect' });
      return;
    }

    const valid = await comparePassword(password, user.password);
    if (!valid) {
      res.status(401).json({ error: 'Email ou mot de passe incorrect' });
      return;
    }

    // Testé APRÈS le mot de passe, jamais avant : répondre « compte désactivé »
    // dès la simple saisie d'un email transformerait ce formulaire en oracle
    // d'existence de compte. Ici le demandeur a déjà prouvé qu'il en est le
    // titulaire. 403 et non 401 : à ce stade il n'y a pas de session à couper,
    // et le client ne fait rien de spécial d'un 401 sur /login.
    if (user.disabledAt) {
      res.status(403).json({ error: ACCOUNT_DISABLED_ERROR });
      return;
    }

    const role = normalizeRole(user.role);

    // AUTHENTIFICATION FORTE — le mot de passe seul ne suffit plus dans deux cas :
    //   - le compte a activé le MFA (ligne `user_totp.enabled_at` non nulle) ;
    //   - c'est un admin et la politique `MFA_ENFORCE_ADMINS` l'impose, même
    //     sans enrôlement (le ticket `mfa_enroll` mène alors à l'enrôlement).
    // La réponse ne contient AUCUN jeton de session : le client doit passer par
    // POST /mfa/verify (ou /mfa/enroll/*) avec le ticket court.
    const mfaState = await getLoginMfaState(user.id, role);
    if (mfaState.enabled || mfaState.enforced) {
      // Sans clé de chiffrement, un enrôlement ou une vérification est
      // impossible : mieux vaut un 503 explicite qu'un login qui semblerait
      // réussir puis bloquerait toutes les routes MFA.
      if (!isMfaEncryptionConfigured()) {
        res.status(503).json({
          error: 'MFA indisponible : configuration serveur incomplète',
          code: 'mfa_unavailable',
        });
        return;
      }

      const purpose = mfaState.enabled ? 'mfa' : 'mfa_enroll';
      const mfaToken = generateMfaTicket(
        { userId: user.id, email: user.email, role, ver: user.tokenVersion },
        purpose,
      );

      res.json({
        mfaRequired: true,
        enrollmentRequired: !mfaState.enabled,
        mfaToken,
        methods: mfaState.enabled
          ? (mfaState.recoveryCodesRemaining > 0 ? ['totp', 'recovery'] : ['totp'])
          : ['totp'],
        expiresIn: MFA_TICKET_TTL_SECONDS,
      });
      return;
    }

    const token = generateToken({
      userId: user.id,
      email: user.email,
      role,
      ver: user.tokenVersion,
    } as any);

    res.json({
      token,
      // `role` est canonique (admin/agent). Les clients historiques qui
      // comparaient à 'demarcheur' ne le faisaient pas pour les décisions
      // d'accès (le front ne teste que 'admin') ; F0.4 aligne les libellés.
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role,
        teamId: user.teamId ?? null,
        departmentId: user.departmentId ?? null,
        country: user.country ?? 'CH',
        chatNotifyDefault: normalizeChatNotifyDefault(user.chatNotifyDefault),
      },
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Jeton court pour le flux SSE (EventSource ne porte pas d'en-têtes ; un JWT
// de session complet en URL finirait dans les logs). Cf. routes/stream.ts.
//
// Le quota ciblé (30 / 15 min, clé IP + utilisateur) est posé APRÈS
// `authMiddleware` : la route n'est atteinte qu'avec une session valide, et le
// budget doit être celui de l'UTILISATEUR (un jeton = 10 min de flux
// renouvelable en boucle), pas celui de son IP de sortie.
router.post('/stream-token', authMiddleware, streamTokenLimiter, async (req: AuthRequest, res: Response) => {
  try {
    // Le jeton de flux est rejoué toutes les 8 min par un client qui garde son
    // onglet ouvert : sans cette revalidation, un rep désactivé conserverait son
    // « temps réel » jusqu'à la fin du flux en cours (10 min) puis pourrait le
    // renouveler indéfiniment. Coût : une lecture d'index par renouvellement.
    if (await endsDisabledSession(req.user!.userId, res)) return;

    const token = generateStreamToken({
      userId: req.user!.userId,
      email: req.user!.email,
      role: req.user!.role,
    });
    res.json({ token, expiresIn: 600 });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/me', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    // Point de rendez-vous de la session : c'est ici que le client constate son
    // état. Un 401 purge son stockage et le renvoie vers /login — donc un rep
    // désactivé perd sa session dès le prochain chargement de l'app, pas au
    // bout de 7 jours.
    if (await endsDisabledSession(req.user!.userId, res)) return;

    const user = (await db.select().from(users).where(eq(users.id, req.user!.userId)))[0];
    if (!user) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      role: normalizeRole(user.role),
      teamId: user.teamId ?? null,
      departmentId: user.departmentId ?? null,
      country: user.country ?? 'CH',
      chatNotifyDefault: normalizeChatNotifyDefault(user.chatNotifyDefault),
    });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Un paramètre d'URL unique et non vide (Express expose parfois un tableau). */
function queryString(value: unknown): string | undefined {
  if (Array.isArray(value)) return queryString(value[0]);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Entier de requête, avec repli sûr si la valeur est absente ou non numérique. */
function queryInteger(value: unknown, fallback: number): number {
  const parsed = Number(queryString(value));
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/** Échappe les jokers LIKE saisis par l'utilisateur (recherche littérale). */
function escapeLikeTerm(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** Colonnes exposées d'un compte — jamais le hash du mot de passe. */
const USER_LIST_COLUMNS = {
  id: users.id, name: users.name, email: users.email, role: users.role,
  teamId: users.teamId, departmentId: users.departmentId, country: users.country,
  disabledAt: users.disabledAt, canClose: users.canClose,
  /**
   * « Dernier accès » : la table users n'a pas d'horodatage de connexion. La
   * dernière présence connue (`rep_presence.updated_at`) est le seul signal
   * disponible sans modifier le schéma. `null` = jamais vu.
   */
  lastAccessAt: repPresence.updatedAt,
};

/**
 * Comptes actifs détenus, GROUP BY par utilisateur.
 *
 * PIÈGE RENCONTRÉ : `sql`(... ${users.id} ...)`` dans une projection plate
 * n'est PAS qualifié par drizzle — il rend `"id"`. Placé dans une
 * sous-requête `FROM contacts c`, ce `"id"` se lie à la table la plus
 * proche, donc à `c.id` : la condition devenait `c.assigned_to = c.id` et
 * renvoyait 1 pour TOUS les comptes, SuperAdmin compris. Un GROUP BY ne peut
 * pas se tromper de portée.
 */
async function activePortfolioByUser(userIds?: number[]): Promise<Map<number, number>> {
  if (userIds && userIds.length === 0) return new Map();
  const conditions = [isNull(contacts.archivedAt), isNotNull(contacts.assignedTo)];
  if (userIds) conditions.push(inArray(contacts.assignedTo, userIds));
  const rows = await db.select({ userId: contacts.assignedTo, n: count() })
    .from(contacts)
    .where(and(...conditions))
    .groupBy(contacts.assignedTo);
  return new Map(rows.map((row) => [Number(row.userId), Number(row.n)]));
}

function withProspects<T extends { id: number; role: string }>(
  rows: T[],
  parUtilisateur: Map<number, number>,
): Array<T & { role: ReturnType<typeof normalizeRole>; prospectsActifs: number }> {
  return rows.map((user) => ({
    ...user,
    role: normalizeRole(user.role),
    prospectsActifs: parUtilisateur.get(user.id) ?? 0,
  }));
}

/**
 * GET /auth/users — roster admin.
 *
 * DEUX CONTRATS, pour ne casser aucun appelant :
 *   - SANS paramètre de requête : tableau complet, forme historique consommée
 *     par le mobile et par les sélecteurs des autres pages (`api.auth.users()`);
 *   - AVEC `q`, `role`, `status`, `departmentId`, `country`, `page`, `limit`,
 *     `sort` ou `dir` : enveloppe paginée `{ users, total, ... }`.
 *
 * Les comptes désactivés RESTENT listés dans les deux cas : c'est la seule
 * façon pour l'admin de les voir et de les réactiver. `disabledAt` est exposé.
 */
router.get('/users', authMiddleware, requireRole('admin'), async (req, res) => {
  try {
    const hasQueryContract = [
      'q', 'search', 'role', 'status', 'departmentId', 'country', 'page', 'limit',
      'sort', 'sortBy', 'dir', 'sortDir',
    ].some((key) => req.query[key] !== undefined);

    const conditions: SQL[] = [];

    // `search` est l'alias utilisé par les autres listes (contacts) ; `q` est
    // le paramètre documenté de cette route. Les deux sont acceptés.
    const q = queryString(req.query.q) ?? queryString(req.query.search);
    if (q) {
      const term = `%${escapeLikeTerm(q.slice(0, 100))}%`;
      conditions.push(sql`(${users.name} ILIKE ${term} OR ${users.email} ILIKE ${term})`);
    }

    const role = queryString(req.query.role)?.toLowerCase();
    if (role === 'admin' || role === 'manager') {
      conditions.push(eq(users.role, role));
    } else if (role === 'agent') {
      // Les comptes historiques `demarcheur` sont canoniquement des agents :
      // un filtre « agent » ne doit pas les faire disparaître.
      conditions.push(and(ne(users.role, 'admin'), ne(users.role, 'manager'))!);
    }

    const status = queryString(req.query.status)?.toLowerCase();
    if (status === 'active' || status === 'actif') {
      conditions.push(isNull(users.disabledAt));
    } else if (status === 'disabled' || status === 'desactive' || status === 'inactive') {
      conditions.push(isNotNull(users.disabledAt));
    }

    const department = queryString(req.query.departmentId);
    if (department === 'none' || department === '__none__') {
      conditions.push(isNull(users.departmentId));
    } else if (department && department !== 'all') {
      const departmentId = Number(department);
      if (Number.isInteger(departmentId) && departmentId > 0) {
        conditions.push(eq(users.departmentId, departmentId));
      }
    }

    const country = queryString(req.query.country)?.toUpperCase();
    if (country && country !== 'ALL') conditions.push(eq(users.country, country));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Contrat historique : tableau complet, sans pagination.
    if (!hasQueryContract) {
      const allUsers = await db.select(USER_LIST_COLUMNS)
        .from(users)
        .leftJoin(repPresence, eq(repPresence.userId, users.id))
        .orderBy(asc(users.name), asc(users.id));
      const parUtilisateur = await activePortfolioByUser();
      res.json(withProspects(allUsers, parUtilisateur));
      return;
    }

    const requestedPage = Math.max(1, queryInteger(req.query.page, 1));
    const requestedLimit = queryInteger(req.query.limit, 25);
    // Une taille négative/0 est une valeur invalide : on retombe sur 25, on ne
    // la « borne » pas à 1 (ce qui produirait une page d'un seul compte).
    const limit = Math.min(100, requestedLimit > 0 ? requestedLimit : 25);

    let statsQuery = db.select({
      total: count(),
      activeTotal: sql<number>`count(*) FILTER (WHERE ${users.disabledAt} IS NULL)::int`,
      disabledTotal: sql<number>`count(*) FILTER (WHERE ${users.disabledAt} IS NOT NULL)::int`,
    }).from(users);
    if (whereClause) statsQuery = statsQuery.where(whereClause) as typeof statsQuery;
    const [stats] = await statsQuery;

    const total = Number(stats?.total ?? 0);
    const activeTotal = Number(stats?.activeTotal ?? 0);
    const disabledTotal = Number(stats?.disabledTotal ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    // Une suppression/restriction peut vider la dernière page : on la ramène
    // sur la dernière page réelle plutôt que de renvoyer un tableau vide.
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * limit;

    const sortRaw = queryString(req.query.sort) ?? queryString(req.query.sortBy) ?? 'name';
    const sortKey = sortRaw.toLowerCase();
    const sort = sortKey === 'role'
      ? 'role'
      : ['lastaccess', 'last_access', 'lastaccessat'].includes(sortKey)
        ? 'lastAccess'
        : 'name';
    const dirRaw = (queryString(req.query.dir) ?? queryString(req.query.sortDir) ?? 'asc').toLowerCase();
    const direction = dirRaw === 'desc' || dirRaw === 'descending' ? 'desc' : 'asc';

    let rowsQuery = db.select(USER_LIST_COLUMNS)
      .from(users)
      .leftJoin(repPresence, eq(repPresence.userId, users.id));
    if (whereClause) rowsQuery = rowsQuery.where(whereClause) as typeof rowsQuery;

    const sortDirection = direction === 'desc' ? desc : asc;
    let orderBy: any[];
    if (sort === 'role') {
      orderBy = [sortDirection(users.role), asc(users.name), asc(users.id)];
    } else if (sort === 'lastAccess') {
      orderBy = [
        direction === 'desc'
          ? sql`${repPresence.updatedAt} DESC NULLS LAST`
          : sql`${repPresence.updatedAt} ASC NULLS LAST`,
        asc(users.name),
        asc(users.id),
      ];
    } else {
      orderBy = [sortDirection(users.name), asc(users.id)];
    }

    const rows = await rowsQuery.orderBy(...orderBy).limit(limit).offset(offset);
    const parUtilisateur = await activePortfolioByUser(rows.map((row) => row.id));

    res.json({
      users: withProspects(rows, parUtilisateur),
      total,
      activeTotal,
      disabledTotal,
      page,
      limit,
      totalPages,
    });
  } catch (error) {
    console.error('List users error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Self-service profile: a rep can rename themselves and change their own
// password (re-authentication with the current one). Email and role stay
// admin-managed: email is the login identity and there is no verification
// flow to handle a change of ownership.
router.put('/me', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (await endsDisabledSession(req.user!.userId, res)) return;

    const me = (await db.select().from(users).where(eq(users.id, req.user!.userId)))[0];
    if (!me) {
      res.status(401).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    const { name, currentPassword, newPassword } = req.body ?? {};
    const patch: Partial<typeof users.$inferInsert> = {};
    let passwordChanged = false;

    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) {
        res.status(400).json({ error: 'Le nom ne peut pas être vide' });
        return;
      }
      patch.name = trimmed;
    }

    if (newPassword !== undefined && newPassword !== '') {
      if (typeof newPassword !== 'string' || newPassword.length < 8) {
        res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères' });
        return;
      }
      if (!currentPassword || !(await comparePassword(String(currentPassword), me.password))) {
        res.status(400).json({ error: 'Mot de passe actuel incorrect' });
        return;
      }
      patch.password = await hashPassword(newPassword);
      // F0.2 — toutes les sessions du compte sont révoquées, y compris celle
      // qui vient de faire la demande. Un jeton neuf, émis plus bas avec la
      // nouvelle version, garde le poste courant connecté : l'utilisateur ne
      // se retrouve pas dehors après avoir changé son propre mot de passe.
      patch.tokenVersion = sql`${users.tokenVersion} + 1` as any;
      passwordChanged = true;
    }

    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: 'Aucune modification fournie' });
      return;
    }

    const [updated] = await db.update(users).set(patch).where(eq(users.id, me.id))
      .returning({
        id: users.id, name: users.name, email: users.email, role: users.role,
        teamId: users.teamId, tokenVersion: users.tokenVersion,
      });

    const payload: Record<string, unknown> = {
      id: updated.id,
      name: updated.name,
      email: updated.email,
      role: normalizeRole(updated.role),
      teamId: updated.teamId ?? null,
    };
    if (passwordChanged) {
      payload.token = generateToken({
        userId: updated.id,
        email: updated.email,
        role: normalizeRole(updated.role),
        ver: updated.tokenVersion,
        // Le changement de mot de passe ne doit pas retirer le second facteur :
        // sans `amr`, la session réémise serait refusée par la barrière MFA.
        ...(Array.isArray(req.user!.amr) ? { amr: req.user!.amr } : {}),
      } as any);
    }
    res.json(payload);
  } catch (error) {
    console.error('Update me error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * DÉSACTIVATION — la suppression physique n'existe plus.
 *
 * Décision client : un rep qui part ne disparaît pas de l'historique. Il garde
 * ses appels, ses notes, ses rendez-vous, ses passages de stade, ses objectifs,
 * et son portefeuille reste rattaché à LUI — c'est ce qui rend l'historique
 * consultable par l'admin au moment où il compte le plus (litige, contrôle,
 * audit). C'est exactement ce que le `db.delete(users)` d'avant détruisait :
 * CASCADE sur brief_acks / notifications / rep_presence / rep_targets / alerts,
 * SET NULL sur tous les auteurs, portefeuilles renvoyés à la file partagée.
 *
 * DEUX ROUTES, ET POURQUOI — un DELETE qui ne supprime plus est un piège :
 *   - pour le lecteur : DELETE annonce une disparition et n'en produit aucune ;
 *     le prochain qui relit ce fichier peut se croire autorisé à remettre un
 *     `db.delete(users)` « comme avant » ;
 *   - pour l'appelant : le mobile (mobile/src/lib/api.ts:64) et le front
 *     (src/lib/api.ts:380) appellent DÉJÀ cette route et lisent la réponse
 *     comme un succès. La changer casse deux clients que cette correction ne
 *     possède pas.
 * On tranche donc dans les deux sens : `POST /users/:id/disable` est la route
 * explicite, et `DELETE /users/:id` reste, dépréciée, en surcharge de
 * compatibilité qui délègue à la même implémentation en annonçant sa
 * dépréciation (RFC 8594) — les appels existants ne cassent pas, et les
 * nouveaux appels n'ont plus à deviner la sémantique du verbe.
 */
async function handleDisable(req: AuthRequest, res: Response, id: number): Promise<void> {
  const actorId = req.user!.userId;

  // Garde-fou n°1 — pas d'auto-désactivation. Se désactiver soi-même retire le
  // seul utilisateur qui sait se réactiver, et la session est coupée dans la
  // foulée : plus personne ne pourrait rien piloter depuis l'interface.
  if (id === actorId) {
    res.status(400).json({ error: 'Vous ne pouvez pas désactiver votre propre compte' });
    return;
  }

  const target = (await db.select({
    id: users.id, name: users.name, email: users.email, role: users.role, disabledAt: users.disabledAt,
    teamId: users.teamId, departmentId: users.departmentId, country: users.country,
  }).from(users).where(eq(users.id, id)))[0];

  if (!target) {
    res.status(404).json({ error: 'Utilisateur non trouvé' });
    return;
  }

  // Idempotence : rejouer la désactivation ne doit pas réécrire disabled_at (on
  // perdrait la date réelle de la coupure, celle qui sert d'horloge de
  // révocation) ni journaliser un événement qui n'a rien changé.
  if (target.disabledAt) {
    res.json({ success: true, disabled: true, alreadyDisabled: true, user: accountSnapshot(target) });
    return;
  }

  const outcome = await db.transaction(async (tx) => {
    // Garde-fou n°2 — il doit rester au moins un administrateur ACTIF. Le
    // décompte tient le verrou jusqu'à l'écriture (cf. lockActiveAdminCount) :
    // sans lui, deux admins désactivés en parallèle passent tous les deux le
    // test et il ne reste plus personne pour réactiver le dernier.
    if (target.role === 'admin' && (await lockActiveAdminCount(tx)) <= 1) {
      return { lastAdmin: true as const, rows: [] };
    }
    const rows = await tx.update(users)
      .set({
        disabledAt: new Date(),
        disabledBy: actorId,
        // F0.2 — révocation durable : sans ce compteur, réactiver le compte
        // rendrait valides les jetons émis avant la coupure (`disabled_at <=
        // iat`). L'incrément les invalide même après réactivation.
        tokenVersion: sql`${users.tokenVersion} + 1` as any,
      })
      // Le `isNull` ferme la course entre deux désactivations concurrentes du
      // MÊME utilisateur : la seconde ne réécrit pas l'horloge de révocation.
      .where(and(eq(users.id, id), isNull(users.disabledAt)))
      .returning({
        id: users.id, name: users.name, email: users.email, role: users.role, disabledAt: users.disabledAt,
        teamId: users.teamId, departmentId: users.departmentId, country: users.country,
      });
    return { lastAdmin: false as const, rows };
  });

  if (outcome.lastAdmin) {
    res.status(400).json({ error: 'Impossible : il doit rester au moins un administrateur actif' });
    return;
  }
  if (outcome.rows.length === 0) {
    // L'autre désactivation concurrente a gagné : l'état demandé est atteint.
    res.json({ success: true, disabled: true, alreadyDisabled: true });
    return;
  }

  const [disabled] = outcome.rows;
  await audit({
    entity: 'users',
    entityId: id,
    action: 'disable',
    actorUserId: actorId,
    before: sensitiveUserAuditState(target),
    after: sensitiveUserAuditState(disabled),
  });

  res.json({ success: true, disabled: true, user: accountSnapshot(disabled) });
}

/**
 * Réactivation — le symétrique indispensable : sans elle, une désactivation
 * erronée (mauvais clic sur la mauvaise ligne) serait définitive, alors que le
 * client a justement refusé le DELETE parce qu'il est irréversible.
 */
async function handleEnable(req: AuthRequest, res: Response, id: number): Promise<void> {
  // Même sens que l'auto-désactivation, et cela ferme un trou réel : un admin
  // désactivé dont le jeton n'a pas encore expiré passerait `requireRole` (qui
  // lit le rôle DANS le jeton, pas en base) et pourrait se réactiver lui-même.
  if (id === req.user!.userId) {
    res.status(400).json({ error: 'Vous ne pouvez pas réactiver votre propre compte' });
    return;
  }

  const target = (await db.select({
    id: users.id, name: users.name, email: users.email, role: users.role, disabledAt: users.disabledAt,
    teamId: users.teamId, departmentId: users.departmentId, country: users.country,
  }).from(users).where(eq(users.id, id)))[0];

  if (!target) {
    res.status(404).json({ error: 'Utilisateur non trouvé' });
    return;
  }

  if (!target.disabledAt) {
    res.json({ success: true, disabled: false, alreadyActive: true, user: accountSnapshot(target) });
    return;
  }

  const [reactivated] = await db.update(users)
    .set({ disabledAt: null, disabledBy: null })
    .where(and(eq(users.id, id), isNotNull(users.disabledAt)))
    .returning({
      id: users.id, name: users.name, email: users.email, role: users.role, disabledAt: users.disabledAt,
      teamId: users.teamId, departmentId: users.departmentId, country: users.country,
    });

  if (!reactivated) {
    res.json({ success: true, disabled: false, alreadyActive: true, user: accountSnapshot(target) });
    return;
  }

  await audit({
    entity: 'users',
    entityId: id,
    action: 'enable',
    actorUserId: req.user!.userId,
    before: sensitiveUserAuditState(target),
    after: sensitiveUserAuditState(reactivated),
  });

  res.json({ success: true, disabled: false, user: accountSnapshot(reactivated) });
}

/** Route explicite : c'est elle qu'il faut appeler désormais. */
router.post('/users/:id/disable', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    await handleDisable(req, res, id);
  } catch (error) {
    console.error('Disable user error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/users/:id/enable', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    await handleEnable(req, res, id);
  } catch (error) {
    console.error('Enable user error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * RAPPEL — cette route NE SUPPRIME PLUS RIEN.
 *
 * Elle est conservée parce que deux clients hors périmètre de cette correction
 * l'appellent déjà (mobile/src/lib/api.ts:64, src/lib/api.ts:380) et attendent
 * `200 { success: true }` : la retirer les mettrait hors service. Elle délègue
 * donc à la désactivation et signale sa dépréciation (RFC 8594), pour que les
 * appels sortants restent identifiables et puissent basculer sans rupture.
 *
 * NOTE D'INTÉGRATION (fichiers clients hors réservation) : les libellés disent
 * encore « Supprimer », « Action définitive », « Utilisateur supprimé ». Le
 * comportement réel est « désactivé » ; seul le texte est à corriger.
 */
router.delete('/users/:id', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    res.setHeader('Deprecation', 'true');
    res.setHeader('Warning', '299 - "DELETE /api/auth/users/:id est obsolète : plus rien n\'est supprimé, le compte est DÉSACTIVÉ. Utiliser POST /api/auth/users/:id/disable."');
    res.setHeader('Cache-Control', 'no-store');

    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    await handleDisable(req, res, id);
  } catch (error) {
    console.error('Disable user (DELETE) error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * SUPPRESSION DÉFINITIVE D'UN COMPTE (purge).
 *
 * La désactivation reste le geste par défaut. Ceci est l'effacement, demandé
 * explicitement, et il n'est acceptable qu'à une condition : **l'historique
 * survit signé**. Sinon le bouton contredirait l'invariant client — « l'admin
 * doit toujours avoir accès aux notes prises par le démarcheur et aux
 * modifications de la fiche, même quand le compte est supprimé ».
 *
 * CE QUI SURVIT, ET COMMENT
 *   • notes          → `contact_notes.author_name`
 *   • journal        → `audit_log.actor_name`
 *   • appels         → `calls.user_name`
 *   • rendez-vous    → `meetings.user_name`
 *   • étapes         → `contact_stage_history.changed_by_name`
 *
 * Ces colonnes sont remplies par le trigger `users_snapshot_attribution`
 * (db/index.ts), exécuté BEFORE DELETE. Le figement vaut donc pour TOUTE voie de
 * suppression — cette route, un script, un DELETE manuel. Une garde qui ne
 * vivrait que dans cette route se contournerait en oubliant la route.
 *
 * CE QUI EST REFUSÉ
 *   • son propre compte ;
 *   • un compte au rôle admin — l'écran ne propose que les démarcheurs, et
 *     supprimer un admin doit rester une opération réfléchie, pas un clic ;
 *   • un compte qui détient encore des prospects ACTIFS (409 avec le compte
 *     exact). Une suppression qui déplacerait 1 500 prospects en silence est
 *     exactement l'accident qu'on cherche à rendre impossible ;
 *   • une confirmation qui ne reprend pas le nom exact du compte.
 *
 * POURQUOI LE JOURNAL EST ÉCRIT DANS LA TRANSACTION
 * Partout ailleurs `audit()` est non bloquant : perdre une trace est moins grave
 * que perdre l'action. Ici c'est l'inverse — l'action EST la disparition, et sa
 * trace est la seule chose qui restera. Si le journal ne peut pas être écrit, la
 * suppression ne doit pas avoir lieu.
 */
router.post('/users/:id/purge', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const actorId = req.user!.userId;
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if (id === actorId) {
      res.status(400).json({ error: 'Vous ne pouvez pas supprimer définitivement votre propre compte' });
      return;
    }

    const corps = req.body ?? {};
    if (corps.confirm !== true) {
      res.status(400).json({ error: 'Confirmation requise : renvoyer "confirm": true' });
      return;
    }

    const target = (await db.select({
      id: users.id, name: users.name, email: users.email, role: users.role, disabledAt: users.disabledAt,
      departmentId: users.departmentId, country: users.country,
    }).from(users).where(eq(users.id, id)))[0];

    if (!target) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if (target.role === 'admin') {
      res.status(400).json({
        error: 'Un compte administrateur ne se supprime pas depuis cette action : rétrogradez-le d\'abord.',
      });
      return;
    }
    // Le nom exact, pas une case à cocher : un clic réflexe ne doit pas suffire.
    const nomSaisi = String(corps.confirmName ?? '').trim();
    if (nomSaisi !== target.name) {
      res.status(400).json({
        error: `Confirmation incorrecte : saisissez exactement « ${target.name} » pour supprimer ce compte.`,
      });
      return;
    }

    const outcome = await db.transaction(async (tx) => {
      // Verrou : deux purges simultanées du même compte, ou une affectation en
      // cours, ne doivent pas se croiser. `FOR UPDATE` tient jusqu'au commit.
      const vivant = (await tx.select({
        id: users.id, name: users.name, email: users.email, role: users.role, disabledAt: users.disabledAt,
      }).from(users).where(eq(users.id, id)).for('update'))[0];
      if (!vivant) return { disparu: true as const };

      const actifs = (await tx.select({ n: count() }).from(contacts)
        .where(and(eq(contacts.assignedTo, id), isNull(contacts.archivedAt))))[0];

      if (Number(actifs?.n ?? 0) > 0) {
        return { bloques: Number(actifs.n), nom: vivant.name };
      }

      // D — PREFLIGHT RECRUTEMENT.
      //
      // `candidate_tests.candidate_user_id` est `ON DELETE RESTRICT` (0020) :
      // sans ce contrôle, la purge d'un candidat qui a passé un test heurtait
      // une clé étrangère et répondait 500 après avoir verrouillé le compte.
      // L'historique de recrutement ne se supprime PAS depuis cet écran — il
      // documente une décision (accepté/refusé) et les prospects travaillés.
      // On refuse donc explicitement en 409 avec un code que l'UI peut traiter,
      // et on laisse l'admin désactiver le compte (le geste qui préserve tout).
      const historiqueTests = (await tx.select({ n: count() }).from(candidateTests)
        .where(eq(candidateTests.candidateUserId, id)))[0];
      if (Number(historiqueTests?.n ?? 0) > 0) {
        return { historiqueTests: Number(historiqueTests.n), nom: vivant.name };
      }

      // Ce qui va rester, pour le dire à l'admin plutôt que de le lui promettre.
      const notes = (await tx.select({ n: count() }).from(contactNotes).where(eq(contactNotes.authorId, id)))[0];
      const journal = (await tx.select({ n: count() }).from(auditLog).where(eq(auditLog.actorUserId, id)))[0];

      // Lot 4d — les pièces jointes S3 de l'utilisateur vont disparaître par
      // CASCADE sur `chat_attachments.uploader_id`. Les OCTETS, eux, ne sont
      // pas dans PostgreSQL : sans cette collecte AVANT le DELETE, chaque purge
      // laisserait des objets privés orphelins dans le bucket (facturés et
      // potentiellement sensibles). On ne garde que les méta nécessaires, jamais
      // `data`, et on filtre sur le driver pour ne pas transporter inutilement
      // les lignes base. La suppression des objets se fait APRÈS le commit :
      // une panne S3 ne doit pas annuler la purge du compte.
      const attachmentObjects = await tx
        .select({
          storageDriver: chatAttachments.storageDriver,
          storageKey: chatAttachments.storageKey,
        })
        .from(chatAttachments)
        .where(
          and(
            eq(chatAttachments.uploaderId, id),
            eq(chatAttachments.storageDriver, 's3'),
          ),
        );

      // La trace de la suppression elle-même, dans la même transaction.
      await tx.insert(auditLog).values({
        entity: 'user',
        entityId: id,
        action: 'delete',
        actorUserId: actorId,
        before: {
          id: vivant.id,
          name: vivant.name,
          email: vivant.email,
          role: vivant.role,
          disabledAt: vivant.disabledAt,
          notesConservees: Number(notes?.n ?? 0),
          lignesJournalConservees: Number(journal?.n ?? 0),
        } as any,
        after: null,
      });

      await tx.delete(users).where(eq(users.id, id));

      return {
        ok: true as const,
        nom: vivant.name,
        notes: Number(notes?.n ?? 0),
        journal: Number(journal?.n ?? 0),
        attachmentObjects,
      };
    });

    if ('disparu' in outcome) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if ('bloques' in outcome) {
      res.status(409).json({
        error: `Suppression refusée : ${outcome.bloques} prospect(s) actif(s) sont encore attribués à ${outcome.nom}. Réattribuez-les ou retirez-les d'abord.`,
        prospectsActifs: outcome.bloques,
      });
      return;
    }
    if ('historiqueTests' in outcome) {
      res.status(409).json({
        error:
          `Suppression refusée : ${outcome.nom} a ${outcome.historiqueTests} test(s) candidat(s) dans l'historique de recrutement. ` +
          'Cet historique est conservé pour la traçabilité des décisions : désactivez le compte au lieu de le supprimer.',
        code: 'candidate_test_history',
        candidateTests: outcome.historiqueTests,
      });
      return;
    }

    // Nettoyage best-effort des objets S3 : le compte et ses lignes sont déjà
    // supprimés. Une panne de stockage est journalisée sans clé ni contenu (le
    // détail brut peut citer la clé) et ne change pas la réponse.
    if (outcome.attachmentObjects.length > 0) {
      try {
        const cleanup = await deleteChatAttachmentObjects(outcome.attachmentObjects, {
          logger: (_message, detail) => {
            const code =
              detail !== null && typeof detail === 'object' && 'code' in detail
                ? String((detail as { code?: unknown }).code ?? 'unknown')
                : 'unknown';
            console.error(
              `[auth] purge utilisateur ${id} : suppression d’un objet chat impossible (${code})`,
            );
          },
        });
        if (cleanup.objectErrors > 0) {
          console.error(
            `[auth] purge utilisateur ${id} : ${cleanup.objectErrors} objet(s) chat restant(s) dans le stockage`,
          );
        }
      } catch (error) {
        const code =
          error !== null && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code ?? 'unknown')
            : 'unknown';
        console.error(
          `[auth] purge utilisateur ${id} : nettoyage des objets chat impossible (${code})`,
        );
      }
    }

    res.json({
      success: true,
      deletedId: id,
      nom: outcome.nom,
      preserved: { notes: outcome.notes, auditLines: outcome.journal },
    });
  } catch (error) {
    console.error('Purge user error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/users/:id', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Identifiant invalide' });
      return;
    }

    const target = (await db.select().from(users).where(eq(users.id, id)))[0];
    if (!target) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    const { name, email, role, password, teamId, canClose, departmentId, country } = req.body ?? {};
    const patch: Partial<typeof users.$inferInsert> = {};
    // Retrograder un admin pose les mêmes contraintes qu'en désactiver un : on
    // le signale ici, on l'applique sous verrou dans la transaction finale.
    let lastAdminGuard = false;

    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) {
        res.status(400).json({ error: 'Le nom ne peut pas être vide' });
        return;
      }
      patch.name = trimmed;
    }

    if (email !== undefined) {
      const normalized = String(email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
        res.status(400).json({ error: 'Email invalide' });
        return;
      }
      const clash = (await db.select().from(users)
        .where(and(eq(users.email, normalized), ne(users.id, id))))[0];
      if (clash) {
        res.status(400).json({ error: 'Cet email est déjà utilisé' });
        return;
      }
      patch.email = normalized;
    }

    if (teamId !== undefined) {
      if (teamId === null) {
        patch.teamId = null;
      } else {
        const wanted = Number(teamId);
        if (!Number.isInteger(wanted) || wanted <= 0) {
          res.status(400).json({ error: 'Équipe invalide' });
          return;
        }
        const team = (await db.select({ id: teams.id }).from(teams).where(eq(teams.id, wanted)))[0];
        if (!team) {
          res.status(400).json({ error: 'Équipe inconnue' });
          return;
        }
        patch.teamId = wanted;
      }
    }

    if (departmentId !== undefined) {
      if (departmentId === null || departmentId === '') {
        patch.departmentId = null;
      } else {
        const wanted = Number(departmentId);
        if (!Number.isInteger(wanted) || wanted <= 0) {
          res.status(400).json({ error: 'Département invalide' });
          return;
        }
        const [dept] = await db.select({ id: departments.id }).from(departments).where(eq(departments.id, wanted));
        if (!dept) {
          res.status(400).json({ error: 'Département inconnu' });
          return;
        }
        patch.departmentId = wanted;
      }
    }

    if (role !== undefined) {
      // F0.2 — canonique admin/agent ; « demarcheur » reste un alias d'entrée
      // pour le front actuel, il n'est jamais réécrit en base.
      const normalizedRole = role === 'admin' ? 'admin' : role === 'manager' ? 'manager' : role === 'agent' || role === 'demarcheur' ? 'agent' : null;
      if (!normalizedRole) {
        res.status(400).json({ error: 'Rôle invalide' });
        return;
      }
      // Locking yourself out of your own role would leave nobody able to manage users.
      if (id === req.user!.userId && normalizedRole !== target.role) {
        res.status(400).json({ error: 'Vous ne pouvez pas modifier votre propre rôle' });
        return;
      }
      // Depuis que la désactivation existe, `role = 'admin'` ne suffit plus à
      // dire « administrateur en service » : un admin désactivé ne peut plus se
      // connecter ni rien piloter, et le décompte doit donc porter sur les
      // admins ACTIFS (cf. lockActiveAdminCount).
      if (target.role === 'admin' && normalizedRole !== 'admin') {
        // Le verrou « dernier administrateur » se pose plus bas, DANS la
        // transaction qui applique la rétrogradation, pour partager exactement
        // le même garde-fou que la désactivation (et le même verrou de lignes).
        // Le message d'erreur est émis si aucune ligne n'est écrite.
        lastAdminGuard = true;
      }
      patch.role = normalizedRole;
    }

    if (canClose !== undefined) {
      if (typeof canClose !== 'boolean') {
        res.status(400).json({ error: 'canClose doit être un booléen' });
        return;
      }
      patch.canClose = canClose;
    }

    if (password !== undefined && password !== '') {
      if (typeof password !== 'string' || password.length < 8) {
        res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères' });
        return;
      }
      patch.password = await hashPassword(password);
    }

    // V1-D — Le scope manager ne doit jamais devenir « tout le pays » par
    // accident d'édition. On bloque les deux chemins qui l'ouvriraient :
    // promotion en manager sans département, et retrait du département d'un
    // manager existant. Les managers historiques déjà sans département restent
    // modifiables (nom, mot de passe…) mais ne peuvent pas perdre davantage de
    // périmètre.
    const nextRole = patch.role ?? target.role;
    const nextDepartmentId = patch.departmentId !== undefined ? patch.departmentId : target.departmentId;
    if (patch.role === 'manager' && target.role !== 'manager' && nextDepartmentId === null) {
      res.status(400).json({
        error:
          'Un manager doit avoir un département de périmètre. Sans département, son périmètre serait TOUS LES PAYS : choisissez un département.',
      });
      return;
    }
    if (
      target.role === 'manager' &&
      nextRole === 'manager' &&
      target.departmentId !== null &&
      patch.departmentId === null
    ) {
      res.status(400).json({
        error:
          'Un manager doit conserver un département de périmètre : le retirer étendrait son accès à TOUS LES PAYS.',
      });
      return;
    }
    // Décision propriétaire — un manager peut couvrir TOUS les pays :
    // `country = null` est valide tant qu'un département borne son périmètre.
    // Pour un agent/admin, le pays reste obligatoire (comportement inchangé).
    if (country !== undefined) {
      const normalizedCountry = country === null || country === '' ? null : String(country);
      if (normalizedCountry !== null && !['CH', 'FR', 'DE'].includes(normalizedCountry)) {
        res.status(400).json({ error: 'Pays invalide (CH, FR ou DE)' });
        return;
      }
      if (normalizedCountry === null) {
        if (nextRole !== 'manager') {
          res.status(400).json({ error: 'Un pays est requis pour un compte agent ou admin (CH, FR ou DE)' });
          return;
        }
        if (nextDepartmentId === null) {
          res.status(400).json({
            error:
              'Un manager doit avoir un département de périmètre : choisissez un département avant de passer à « Tous les pays ».',
          });
          return;
        }
      }
      patch.country = normalizedCountry;
    }

    // Une rétrogradation manager → agent ne doit pas laisser un agent sans
    // pays : NULL n'a de sens que pour le rôle manager (tous les pays).
    const nextCountry = patch.country !== undefined ? patch.country : target.country;
    if (nextRole !== 'manager' && nextCountry === null) {
      res.status(400).json({ error: 'Un pays est requis pour un compte agent ou admin (CH, FR ou DE)' });
      return;
    }

    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: 'Aucune modification fournie' });
      return;
    }

    // A — Un changement de RÔLE ou de MOT DE PASSE doit couper les sessions
    // existantes. Sans incrément de `token_version`, un JWT émis avant la
    // promotion/rétrogradation continuerait de porter l'ANCIEN rôle jusqu'à
    // 7 jours (`req.user.role` vient du claim, pas de la base) : un admin
    // rétrogradé garderait donc ses droits, et un mot de passe changé côté
    // admin laisserait l'ancien titulaire connecté.
    //
    // Le patch de rôle est déjà normalisé : comparer `patch.role` à
    // `target.role` évite de révoquer sur un alias « demarcheur » → agent qui
    // ne change rien, ou sur une promotion rejouée à l'identique.
    const roleChanged = patch.role !== undefined && patch.role !== target.role;
    const passwordChanged = patch.password !== undefined;
    const shouldRevokeSessions = roleChanged || passwordChanged;

    // Une rétrogradation d'admin passe par la MÊME transaction verrouillée que la
    // désactivation : décompte des admins actifs et écriture sous un seul et même
    // verrou, sinon deux rétrogradations parallèles passent toutes les deux.
    // Zéro ligne écrite = garde-fou bloqué (l'utilisateur ne peut pas avoir
    // disparu entre-temps : il vient d'être lu).
    const rows = await db.transaction(async (tx) => {
      if (lastAdminGuard && (await lockActiveAdminCount(tx)) <= 1) return [];
      const updatedRows = await tx.update(users).set(patch).where(eq(users.id, id))
        .returning({
          id: users.id, name: users.name, email: users.email, role: users.role, teamId: users.teamId,
          departmentId: users.departmentId, disabledAt: users.disabledAt, canClose: users.canClose,
        });
      if (updatedRows.length === 0) return updatedRows;

      // La révocation est écrite DANS la même transaction que le rôle/mot de
      // passe : impossible d'avoir un compte au nouveau rôle avec des jetons
      // encore valides si l'écriture échoue, ni l'inverse.
      if (shouldRevokeSessions) {
        await revokeUserSessions(tx, id);
        if (passwordChanged) await invalidatePasswordResetTokens(tx, id);
      }

      // R1 — `users.team_id` (équipe principale, lue par la fiche) et
      // `team_members` (liste + compteur de l'onglet Équipes) doivent rester
      // cohérents. C'est l'écriture qui manquait : affecter une équipe depuis
      // la fiche ne créait aucune ligne `team_members`, d'où « 0 membre(s) ».
      // On migre l'appartenance principale : l'ancienne ligne est retirée et
      // la nouvelle posée dans la même transaction. `ensureTeamMembership`
      // répare aussi une ligne manquante quand l'équipe ne change pas.
      if (patch.teamId !== undefined) {
        if (target.teamId !== null && target.teamId !== patch.teamId) {
          await deleteTeamMembership(tx, target.teamId, id);
        }
        if (patch.teamId !== null) {
          await ensureTeamMembership(tx, patch.teamId, id);
        }
      }
      return updatedRows;
    });
    const [updated] = rows;

    if (rows.length === 0) {
      res.status(400).json({ error: 'Impossible : il doit rester au moins un administrateur actif' });
      return;
    }

    // Le flag can_close est une décision de gouvernance : on la trace même
    // quand le reste de la fiche n'a pas changé.
    if (canClose !== undefined && Boolean(canClose) !== Boolean(target.canClose)) {
      await audit({
        entity: 'users',
        entityId: id,
        action: 'can_close_change',
        actorUserId: req.user!.userId,
        before: { canClose: Boolean(target.canClose) },
        after: { canClose: Boolean(canClose) },
      });
    }

    // A1 — trace des changements SENSIBLES de la fiche compte : rôle, état
    // d'activation, équipe et département. `role_change` ci-dessous reste le
    // journal détaillé du rôle (contrat V1-D) ; cette ligne `update` donne en
    // plus une vue uniforme « compte modifié » avec exactement les quatre
    // champs de gouvernance, jamais le nom, l'email ou un secret. Aucune ligne
    // n'est écrite quand seule une donnée non sensible (nom, email, pays,
    // mot de passe) a changé.
    if (updated) {
      const beforeSensitive = sensitiveUserAuditState(target);
      const afterSensitive = sensitiveUserAuditState(updated);
      const sensitiveChanged = (
        ['role', 'disabled', 'teamId', 'departmentId'] as const
      ).some((field) => beforeSensitive[field] !== afterSensitive[field]);
      if (sensitiveChanged) {
        await audit({
          entity: 'user',
          entityId: id,
          action: 'update',
          actorUserId: req.user!.userId,
          before: beforeSensitive,
          after: afterSensitive,
        });
      }
    }

    // V1-D — Toute modification RÉELLE de `users.role` laisse une trace
    // avant/après avec l'acteur. Cela couvre la promotion en admin comme la
    // RÉVOCATION d'admin (target.role='admin' → 'agent'/'manager'), qui est la
    // décision la plus sensible de l'écran : sans elle, on ne peut pas
    // répondre à « qui a retiré les droits de X, et quand ? ».
    if (patch.role !== undefined && updated.role !== target.role) {
      await audit({
        entity: 'users',
        entityId: id,
        action: 'role_change',
        actorUserId: req.user!.userId,
        before: { role: target.role },
        after: { role: updated.role },
      });
    }

    // A — une seule ligne pour la conséquence de sécurité, quel que soit le
    // déclencheur (rôle, mot de passe, ou les deux). `before`/`after` ne
    // contiennent jamais de secret : uniquement le rôle et le fait que les
    // sessions ont été coupées. C'est la trace qui permet de répondre à
    // « pourquoi ce poste a-t-il été déconnecté à 14 h 03 ? ».
    if (shouldRevokeSessions && updated) {
      await audit({
        entity: 'user',
        entityId: id,
        action: 'session_revoked',
        actorUserId: req.user!.userId,
        before: { role: target.role },
        after: {
          role: updated.role,
          trigger: roleChanged && passwordChanged
            ? 'role_and_password_change'
            : roleChanged
              ? 'role_change'
              : 'password_change',
          passwordResetLinksInvalidated: passwordChanged,
        },
      });
    }

    res.json(updated);
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------------------------------------------------------------------------
// F0.2 — ÉQUIPES (admin uniquement)
//
// Le modèle est volontairement minimal : une équipe a un nom, des membres et un
// rôle DANS l'équipe (`admin`/`agent`). `users.team_id` reste l'appartenance
// principale, utilisée par la couche de politiques ; `team_members` garde la
// liste complète. Toutes ces routes sont admin-only : un agent ne peut ni
// créer, ni renommer, ni supprimer une équipe, ni s'y ajouter lui-même.
//
// SOURCE UNIQUE POUR L'ÉCRAN : la liste et le compteur « N membre(s) » lisent
// tous deux `team_members`. `users.team_id` n'est qu'un raccourci dénormalisé
// pour l'équipe PRINCIPALE. Toute route qui change l'un doit donc écrire
// l'autre dans la MÊME transaction — sinon la fiche du compte affiche une
// équipe alors que l'onglet Équipes affiche « 0 membre(s) » (régression R1).
// ---------------------------------------------------------------------------

/**
 * Ajoute une appartenance d'équipe sans jamais écraser un rôle existant.
 * Idempotent : rejouer l'ajout ne crée pas de doublon (clé primaire composite).
 */
async function ensureTeamMembership(
  tx: DbTx,
  teamId: number,
  userId: number,
  roleInTeam: 'admin' | 'agent' = 'agent',
): Promise<void> {
  await tx.insert(teamMembers)
    .values({ teamId, userId, roleInTeam })
    .onConflictDoNothing({ target: [teamMembers.teamId, teamMembers.userId] });
}

/**
 * Retire une appartenance précise. Idempotent : renvoie `false` si la ligne
 * était déjà absente, sans erreur — l'état demandé est déjà atteint.
 */
async function deleteTeamMembership(tx: DbTx, teamId: number, userId: number): Promise<boolean> {
  const removed = await tx.delete(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .returning({ userId: teamMembers.userId });
  return removed.length > 0;
}

// ---------------------------------------------------------------------------
// DÉPARTEMENTS (P10)
// ---------------------------------------------------------------------------

router.get('/departments', authMiddleware, requireAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(departments).orderBy(departments.name);
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/departments', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const name = String(req.body?.name ?? '').trim();
    if (!name || name.length > 120) {
      res.status(400).json({ error: 'Nom de département requis (120 caractères maximum)' });
      return;
    }
    const [created] = await db.insert(departments).values({ name, updatedAt: new Date() }).returning();
    await audit({
      entity: 'department',
      entityId: created.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: { name: created.name },
    });
    res.status(201).json(created);
  } catch (error: any) {
    if (error?.code === '23505') {
      res.status(409).json({ error: 'Un département porte déjà ce nom' });
      return;
    }
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/departments/:id', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Département introuvable' });
      return;
    }
    const name = String(req.body?.name ?? '').trim();
    if (!name || name.length > 120) {
      res.status(400).json({ error: 'Nom de département requis (120 caractères maximum)' });
      return;
    }
    const [before] = await db.select().from(departments).where(eq(departments.id, id));
    if (!before) {
      res.status(404).json({ error: 'Département introuvable' });
      return;
    }
    const [updated] = await db
      .update(departments)
      .set({ name, updatedAt: new Date() })
      .where(eq(departments.id, id))
      .returning();
    await audit({
      entity: 'department',
      entityId: id,
      action: 'update',
      actorUserId: req.user!.userId,
      before: { name: before.name },
      after: { name: updated.name },
    });
    res.json(updated);
  } catch (error: any) {
    if (error?.code === '23505') {
      res.status(409).json({ error: 'Un département porte déjà ce nom' });
      return;
    }
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/departments/:id', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Département introuvable' });
      return;
    }
    const [used] = await db
      .select({ n: count() })
      .from(users)
      .where(eq(users.departmentId, id));
    if (Number(used?.n ?? 0) > 0) {
      res.status(409).json({ error: 'Ce département est encore utilisé par un compte' });
      return;
    }
    const [deleted] = await db.delete(departments).where(eq(departments.id, id)).returning();
    if (!deleted) {
      res.status(404).json({ error: 'Département introuvable' });
      return;
    }
    await audit({
      entity: 'department',
      entityId: id,
      action: 'delete',
      actorUserId: req.user!.userId,
      before: { name: deleted.name },
      after: null,
    });
    res.json({ deleted: true, id });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/teams', authMiddleware, requireAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const [allTeams, members] = await Promise.all([
      db.select({ id: teams.id, name: teams.name, createdAt: teams.createdAt, updatedAt: teams.updatedAt })
        .from(teams).orderBy(teams.id),
      db.select({
        teamId: teamMembers.teamId,
        userId: teamMembers.userId,
        roleInTeam: teamMembers.roleInTeam,
        name: users.name,
        email: users.email,
      })
        .from(teamMembers)
        .leftJoin(users, eq(users.id, teamMembers.userId)),
    ]);

    res.json(allTeams.map((team) => ({
      ...team,
      members: members.filter((member) => member.teamId === team.id),
    })));
  } catch (error) {
    console.error('List teams error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/teams', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const name = String((req.body ?? {}).name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'Le nom de l’équipe est requis' });
      return;
    }
    const [team] = await db.insert(teams).values({ name }).returning();
    await audit({
      entity: 'teams', entityId: team.id, action: 'create',
      actorUserId: req.user!.userId, after: team,
    });
    res.status(201).json(team);
  } catch (error: any) {
    if (error?.code === '23505') {
      res.status(400).json({ error: 'Une équipe porte déjà ce nom' });
      return;
    }
    console.error('Create team error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/teams/:id', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }
    const name = String((req.body ?? {}).name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'Le nom de l’équipe est requis' });
      return;
    }
    const [team] = await db.update(teams)
      .set({ name, updatedAt: new Date() })
      .where(eq(teams.id, id))
      .returning();
    if (!team) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }
    await audit({
      entity: 'teams', entityId: id, action: 'update',
      actorUserId: req.user!.userId, after: team,
    });
    res.json(team);
  } catch (error: any) {
    if (error?.code === '23505') {
      res.status(400).json({ error: 'Une équipe porte déjà ce nom' });
      return;
    }
    console.error('Update team error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/teams/:id', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }
    const [removed] = await db.delete(teams).where(eq(teams.id, id)).returning();
    if (!removed) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }
    await audit({
      entity: 'teams', entityId: id, action: 'delete',
      actorUserId: req.user!.userId, before: removed,
    });
    res.json({ success: true, deletedId: id });
  } catch (error) {
    console.error('Delete team error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/teams/:id/members', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const teamId = parseId(req.params.id);
    if (teamId === null) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }
    const [team] = await db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId));
    if (!team) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }

    const userId = Number((req.body ?? {}).userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(400).json({ error: 'Utilisateur invalide' });
      return;
    }
    const [user] = await db.select({ id: users.id, teamId: users.teamId }).from(users).where(eq(users.id, userId));
    if (!user) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    const requestedRole = String((req.body ?? {}).roleInTeam ?? 'agent');
    if (!['admin', 'agent'].includes(requestedRole)) {
      res.status(400).json({ error: 'Rôle d’équipe invalide' });
      return;
    }

    const member = await db.transaction(async (tx) => {
      const [row] = await tx.insert(teamMembers)
        .values({ teamId, userId, roleInTeam: requestedRole })
        .onConflictDoUpdate({
          target: [teamMembers.teamId, teamMembers.userId],
          set: { roleInTeam: requestedRole },
        })
        .returning();

      // Équipe principale = première équipe seulement ; un utilisateur peut
      // être membre de plusieurs équipes, `users.team_id` ne désigne que la
      // principale. Le prédicat SQL `isNull` évite d'écraser une affectation
      // posée en parallèle entre la lecture ci-dessus et cette transaction.
      if (user.teamId === null || user.teamId === undefined) {
        await tx.update(users)
          .set({ teamId })
          .where(and(eq(users.id, userId), isNull(users.teamId)));
      }
      return row;
    });

    await audit({
      entity: 'team_members', entityId: teamId, action: 'add_member',
      actorUserId: req.user!.userId, after: { teamId, userId, roleInTeam: requestedRole },
    });

    res.status(201).json(member);
  } catch (error) {
    console.error('Add team member error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/teams/:id/members/:userId', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const teamId = parseId(req.params.id);
    const userId = parseId(req.params.userId);
    if (teamId === null || userId === null) {
      res.status(404).json({ error: 'Membre non trouvé' });
      return;
    }

    const [team] = await db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId));
    if (!team) {
      res.status(404).json({ error: 'Équipe non trouvée' });
      return;
    }
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!user) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    // R1 — Retrait des DEUX sources dans une seule transaction. La suppression
    // de la ligne `team_members` fait foi pour la liste/compteur ; si cette
    // équipe était aussi l'équipe principale (`users.team_id`), on la remet à
    // NULL. Idempotent : rejouer le DELETE renvoie un succès et laisse l'état
    // inchangé (aucune 404 de course, aucun doublon d'audit).
    const { removed } = await db.transaction(async (tx) => {
      const deleted = await deleteTeamMembership(tx, teamId, userId);
      await tx.update(users)
        .set({ teamId: null })
        .where(and(eq(users.id, userId), eq(users.teamId, teamId)));
      return { removed: deleted };
    });

    if (removed) {
      await audit({
        entity: 'team_members', entityId: teamId, action: 'remove_member',
        actorUserId: req.user!.userId, before: { teamId, userId },
      });
    }

    res.json({ success: true, teamId, userId, removed });
  } catch (error) {
    console.error('Remove team member error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * F0.2 — RÉINITIALISATION ADMIN D'UN MOT DE PASSE.
 *
 * Deux modes :
 *   - `{ password }` fourni : l'admin choisit le mot de passe (≥ 8 caractères) ;
 *   - corps vide : le serveur génère un mot de passe temporaire aléatoire et le
 *     renvoie UNE SEULE FOIS. Il n'est jamais journalisé ni stocké en clair.
 *
 * Dans les deux cas `token_version` est incrémenté : toutes les sessions du
 * compte tombent immédiatement. C'est le pendant « mot de passe oublié » de la
 * désactivation — sans lui, un mot de passe changé côté admin laisserait
 * l'ancien titulaire connecté jusqu'à 7 jours.
 */
router.post('/users/:id/reset-password', authMiddleware, requireAdmin, passwordResetLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    const target = (await db.select({
      id: users.id, name: users.name, email: users.email, disabledAt: users.disabledAt,
    }).from(users).where(eq(users.id, id)))[0];
    if (!target) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    const provided = (req.body ?? {}).password;
    let temporaryPassword: string | undefined;
    if (provided !== undefined && provided !== '') {
      if (typeof provided !== 'string' || provided.length < 8) {
        res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères' });
        return;
      }
    } else {
      // 12 octets → 16 caractères base64url, sans caractère ambigu à recopier.
      temporaryPassword = crypto.randomBytes(12).toString('base64url');
    }

    const password = provided ?? temporaryPassword!;
    const hashed = await hashPassword(password);
    // Même transaction que la révocation : le mot de passe et la coupure des
    // sessions ne peuvent pas se dissocier. Les liens de réinitialisation
    // encore en circulation sont invalidés au passage (même règle que le PUT
    // admin) : ils ont été demandés pour l'ancien secret.
    await db.transaction(async (tx) => {
      await tx.update(users).set({ password: hashed }).where(eq(users.id, id));
      await revokeUserSessions(tx, id);
      await invalidatePasswordResetTokens(tx, id);
    });

    await audit({
      entity: 'users',
      entityId: id,
      action: 'reset_password',
      actorUserId: req.user!.userId,
      before: { id: target.id, email: target.email },
      after: { id: target.id, email: target.email, sessionsRevoked: true },
    });

    res.json({
      success: true,
      userId: id,
      email: target.email,
      ...(temporaryPassword ? { temporaryPassword } : {}),
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * F0.2 — RÉVOCATION EXPLICITE DES SESSIONS.
 *
 * Incrémente `token_version` sans toucher au mot de passe : le titulaire peut
 * se reconnecter avec le même secret, mais tous les jetons déjà émis (poste
 * perdu, téléphone volé, session partagée) cessent immédiatement de valoir.
 */
router.post('/users/:id/revoke-sessions', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    const target = (await db.select({ id: users.id, email: users.email }).from(users)
      .where(eq(users.id, id)))[0];
    if (!target) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    await db.transaction(async (tx) => {
      await revokeUserSessions(tx, id);
    });

    await audit({
      entity: 'users',
      entityId: id,
      action: 'revoke_sessions',
      actorUserId: req.user!.userId,
      after: { id: target.id, email: target.email, sessionsRevoked: true },
    });

    res.json({ success: true, userId: id, sessionsRevoked: true });
  } catch (error) {
    console.error('Revoke sessions error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/refresh', authMiddleware, refreshLimiter, async (req: AuthRequest, res: Response) => {
  try {
    // Re-check the user still exists (a deleted user must not be able to refresh).
    //
    // Et surtout : un compte DÉSACTIVÉ ne doit pas pouvoir renouveler son jeton.
    // C'est le mécanisme existant qui rend la désactivation immédiate côté
    // client — le front rafraîchit tout seul quand le jeton approche de
    // l'expiration (src/lib/api.ts) et la fenêtre « Rester connecté » appelle
    // aussi cette route (src/components/SessionWarning.tsx) ; les deux
    // tombent sur ce 401 et purgent la session.
    const user = (await db.select({
      id: users.id, email: users.email, role: users.role,
      disabledAt: users.disabledAt, tokenVersion: users.tokenVersion,
    }).from(users).where(eq(users.id, req.user!.userId)))[0];
    if (!user) {
      res.status(401).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if (user.disabledAt) {
      res.status(401).json({ error: ACCOUNT_DISABLED_ERROR });
      return;
    }
    const role = normalizeRole(user.role);
    const newToken = generateToken({
      userId: user.id,
      email: user.email,
      role,
      ver: user.tokenVersion,
      // Le renouvellement conserve la preuve de second facteur déjà fournie :
      // un jeton rafraîchi sans `amr` serait immédiatement refusé par la
      // barrière MFA, ce qui déconnecterait l'utilisateur toutes les 7 jours.
      ...(Array.isArray(req.user!.amr) ? { amr: req.user!.amr } : {}),
    } as any);
    res.json({ token: newToken, user: { id: user.id, email: user.email, role } });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * ANONYMISATION D'UN COMPTE — effacer la personne, garder le travail.
 *
 * La suppression (`POST /users/:id/purge`) efface la ligne `users` et fige le
 * NOM RÉEL dans les artefacts (trigger `users_snapshot_attribution`). C'est
 * l'inverse de ce qu'on veut quand la demande porte sur les données
 * personnelles : le travail doit rester, la personne doit disparaître.
 *
 * Ici le compte devient un pseudonyme stable (« Compte supprimé #<id> ») :
 *   • identité effacée (nom, e-mail, mot de passe inutilisable, sessions
 *     révoquées, compte désactivé) ;
 *   • travail intact : notes sur les prospects, appels, rendez-vous, historique
 *     d'étapes, affaires — tous rattachés au pseudonyme ;
 *   • les colonnes « snapshot » qui portaient le nom réel sont réécrites avec
 *     le pseudonyme, y compris le journal d'audit.
 *
 * Refus identique à la purge : soi-même, un admin, et un compte qui détient
 * encore des prospects ACTIFS (409) — la désactivation d'abord, R5 libère le
 * portefeuille, puis l'anonymisation.
 */
router.post('/users/:id/anonymize', authMiddleware, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const actorId = req.user!.userId;
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if (id === actorId) {
      res.status(400).json({ error: 'Vous ne pouvez pas anonymiser votre propre compte' });
      return;
    }

    const corps = req.body ?? {};
    if (corps.confirm !== true) {
      res.status(400).json({ error: 'Confirmation requise : renvoyer "confirm": true' });
      return;
    }

    const target = (await db.select({
      id: users.id, name: users.name, email: users.email, role: users.role,
    }).from(users).where(eq(users.id, id)))[0];
    if (!target) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if (target.role === 'admin') {
      res.status(400).json({
        error: 'Un compte administrateur ne s’anonymise pas depuis cette action : rétrogradez-le d’abord.',
      });
      return;
    }
    const nomSaisi = String(corps.confirmName ?? '').trim();
    if (nomSaisi !== target.name) {
      res.status(400).json({
        error: `Confirmation incorrecte : saisissez exactement « ${target.name} » pour anonymiser ce compte.`,
      });
      return;
    }

    const pseudonyme = `Compte supprimé #${id}`;
    const resultat = await db.transaction(async (tx) => {
      const vivant = (await tx.select({ id: users.id, name: users.name, disabledAt: users.disabledAt })
        .from(users).where(eq(users.id, id)).for('update'))[0];
      if (!vivant) return { disparu: true as const };

      // Un portefeuille actif ne se déplace pas en silence : on refuse et on
      // renvoie le compte exact, comme la purge.
      const actifs = (await tx.select({ n: count() }).from(contacts)
        .where(and(eq(contacts.assignedTo, id), isNull(contacts.archivedAt))))[0];
      if (Number(actifs?.n ?? 0) > 0) {
        return { bloques: Number(actifs!.n), nom: vivant.name };
      }

      // Mot de passe : un aléa dont personne ne garde la valeur.
      const motDePasseMort = await hashPassword(crypto.randomBytes(32).toString('hex'));

      await tx.update(users).set({
        name: pseudonyme,
        // Domaine réservé RFC 2606 : ne peut jamais recevoir d'e-mail.
        email: `anonymise+${id}@invalid.local`,
        password: motDePasseMort,
        // Révoque toutes les sessions ouvertes.
        tokenVersion: sql`${users.tokenVersion} + 1`,
        disabledAt: vivant.disabledAt ?? new Date(),
        teamId: null,
        departmentId: null,
      }).where(eq(users.id, id));

      // Les snapshots portaient le nom réel : ils deviennent le pseudonyme.
      const notes = await tx.update(contactNotes)
        .set({ authorName: pseudonyme })
        .where(eq(contactNotes.authorId, id))
        .returning({ id: contactNotes.id });
      const appels = await tx.update(calls)
        .set({ userName: pseudonyme })
        .where(eq(calls.userId, id))
        .returning({ id: calls.id });
      const rdvs = await tx.update(meetings)
        .set({ userName: pseudonyme })
        .where(eq(meetings.userId, id))
        .returning({ id: meetings.id });
      const etapes = await tx.update(contactStageHistory)
        .set({ changedByName: pseudonyme })
        .where(eq(contactStageHistory.changedBy, id))
        .returning({ id: contactStageHistory.id });
      const journal = await tx.update(auditLog)
        .set({ actorName: pseudonyme })
        .where(eq(auditLog.actorUserId, id))
        .returning({ id: auditLog.id });

      // La trace de l'effacement elle-même. Écrite après le commit : `audit()`
      // utilise le pool global, pas la transaction.
      return {
        notes: notes.length,
        calls: appels.length,
        meetings: rdvs.length,
        stageHistory: etapes.length,
        audit: journal.length,
      };
    });

    if ('disparu' in resultat) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }
    if ('bloques' in resultat) {
      res.status(409).json({
        error: `Ce compte détient encore ${resultat.bloques} prospect(s) actif(s). Désactivez-le d’abord : ses fiches reviendront à la file, puis anonymisez-le.`,
        code: 'active_prospects',
        activeProspects: resultat.bloques,
      });
      return;
    }

    await audit({
      entity: 'user',
      entityId: id,
      action: 'anonymize',
      actorUserId: actorId,
      // Aucune donnée personnelle dans la trace : l'entrée prouve QU'une
      // effacement a eu lieu, par qui et quand — pas de qui il s'agissait.
      // Le lien se fait par `entityId`, qui pointe désormais le pseudonyme.
      before: { erased: true },
      after: { pseudonym: pseudonyme, ...resultat },
    });

    res.json({ ok: true, userId: id, pseudonym: pseudonyme, anonymized: resultat });
  } catch (error) {
    console.error('Anonymize user error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Routes MFA (challenge, enrôlement, codes de récupération, reset admin).
// Montées ici pour que server/index.ts n'ait qu'un seul point d'entrée /api/auth
// et que les chemins restent relatifs au routeur d'authentification.
router.use(authMfaRoutes);

export default router;
