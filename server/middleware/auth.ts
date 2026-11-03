import { Request, Response, NextFunction } from 'express';
import { eq } from 'drizzle-orm';
import { verifyToken } from '../utils/jwt.js';
import type { JwtPayload } from '../utils/jwt.js';
import { db, dbReady } from '../db/index.js';
import { userTotp, users } from '../db/schema.js';
import { isAdminMfaEnforced } from '../utils/mfaCrypto.js';
import { normalizeRole } from './policy.js';

// ---------------------------------------------------------------------------
// FILET GLOBAL DE RÉVOCATION — « j'ai désactivé ce compte, il sort maintenant »
// ---------------------------------------------------------------------------
//
// LE TROU QUE CE BLOC REFERME. `verifyToken` valide la SIGNATURE d'un jeton de
// session valable 7 jours (`generateToken`, `expiresIn: '7d'`). Tant qu'il est
// le seul contrôle, un rep désactivé garde TOUTE l'API pendant sept jours : les
// routes de /api/auth sont seules à refaire le test du compte en base
// (`endsDisabledSession` dans server/routes/auth.ts), et les contacts, deals,
// notes, appels, rendez-vous, qualité et admin passent par ce seul middleware.
// Une désactivation qui n'agit que sur le login est une désactivation qui
// n'agit pas.
//
// L'HORLOGE. Aucune nouvelle colonne, aucune modification de utils/jwt.ts :
// jsonwebtoken pose `iat` (secondes, epoch) à la signature, et `users.disabled_at`
// est déjà l'horloge de révocation posée par la vague précédente. Il n'y a donc
// rien à maintenir en plus — deux valeurs qui existent déjà, comparées à chaque
// requête authentifiée. Sémantique exacte (identique au prédicat documenté dans
// server/routes/auth.ts, qui désigne ce fichier comme le filet complet) :
//
//   disabled_at IS NULL  → compte actif ou réactivé      → la session passe
//   disabled_at <= iat   → coupure PLUS ANCIENNE que le jeton → la session passe
//   disabled_at >  iat   → jeton émis AVANT la coupure   → 401, sans attendre
//                                                       l'expiration (7 jours)
//
// Le cas du milieu est indispensable : sans lui, une réactivation ne rendrait
// pas ses droits au rep tant que ses anciens jetons n'auraient pas expiré, et
// « réactiver » deviendrait un mensonge. Ici le rep qui se reconnecte obtient un
// jeton neuf, et le contrôle s'exerce sur les jetons émis après coup.
//
// AUCUNE MISE EN CACHE, ET VOILÀ POURQUOI. Un cache « utilisateur actif » serait
// le levier évident — une lecture de base par requête authentifiée n'est pas
// gratuite — mais il rouvrirait précisément ce que la désactivation doit fermer :
// pendant la durée de vie de l'entrée, le rep désactivé continuerait d'entrer,
// ce qui contredit l'exigence du client (« la désactivation prend effet
// immédiatement ») et le 401 que renvoie ce middleware. Le coût est mesuré et
// commenté plus bas ; il est dominé par l'aller-retour réseau, pas par la
// requête. Une mise en cache ne sera posée qu'après validation explicite, et
// seulement avec une invalidation poussée (LISTEN/NOTIFY depuis la route de
// désactivation, qui n'appartient pas à ce fichier) — c'est-à-dire avec une
// fenêtre nulle, ce qui n'est pas la même chose qu'un TTL.

/**
 * Routes qui doivent être joignables AVANT qu'une session MFA complète existe.
 *
 * `globalApiAuth` protège tout /api par défaut : sans cette porte, un admin
 * soumis à l'enrôlement obligatoire ne pourrait jamais appeler `/mfa/enroll/*`
 * (son jeton de session est antérieur à l'enrôlement), et un utilisateur muni
 * d'un ticket MFA ne pourrait pas appeler `/mfa/verify` (le ticket n'est pas un
 * Bearer de session). Ces chemins s'authentifient donc eux-mêmes :
 *   - `/mfa/verify` valide un ticket `mfa` + code ;
 *   - `/mfa/enroll/*` valide un ticket `mfa_enroll` OU une session, puis la
 *     logique d'enrôlement ;
 *   - `/mfa/status` valide une session et ne révèle que l'état du compte.
 * Toute autre route /api continue d'exiger une session complète.
 */
const MFA_BOOTSTRAP_PATHS = new Set([
  '/api/auth/mfa/verify',
  '/api/auth/mfa/enroll/start',
  '/api/auth/mfa/enroll/confirm',
  '/api/auth/mfa/status',
]);

function normalizedRequestPath(req: Request): string {
  const raw = (req.originalUrl || req.url || '').split('?')[0] ?? '';
  return raw.length > 1 && raw.endsWith('/') ? raw.replace(/\/+$/, '') : raw;
}

function isMfaBootstrapPath(req: Request): boolean {
  const path = normalizedRequestPath(req);
  return MFA_BOOTSTRAP_PATHS.has(path) || MFA_BOOTSTRAP_PATHS.has(req.path);
}

/**
 * Barrière MFA des sessions déjà émises.
 *
 * Deux refus distincts, tous deux en 401 (jamais 403 : `src/lib/api.ts` purge
 * la session sur tout 401, un 403 laisserait l'utilisateur devant un écran
 * mort) :
 *   - `mfa_enrollment_required` : admin sans enrôlement alors que la politique
 *     l'impose ;
 *   - `mfa_required` : MFA activé mais jeton sans preuve de second facteur.
 *
 * Le contrôle ne s'applique qu'aux sessions déjà authentifiées. Les tickets MFA
 * ne passent jamais par ici : `verifyToken` refuse tout jeton portant un
 * `purpose`.
 */
function mfaGateRefusal(
  role: string,
  mfaEnabledAt: Date | null,
  amr: unknown,
): { error: string; code: string } | null {
  if (mfaEnabledAt) {
    const methods = Array.isArray(amr) ? amr : [];
    if (!methods.includes('totp')) {
      return {
        error: 'Authentification MFA requise. Reconnectez-vous avec votre code.',
        code: 'mfa_required',
      };
    }
    return null;
  }

  if (role === 'admin' && isAdminMfaEnforced()) {
    return {
      error: 'Enrôlement MFA requis pour les administrateurs.',
      code: 'mfa_enrollment_required',
    };
  }
  return null;
}

/**
 * Message unique de rejet. Volontairement 401 et non 403 : front comme mobile
 * vident leur session et redirigent vers /login sur TOUT 401 (src/lib/api.ts et
 * mobile/src/lib/api.ts), donc un 403 laisserait un rep désactivé « connecté »
 * avec un écran mort devant lui.
 *
 * Copie assumée de `ACCOUNT_DISABLED_ERROR` (server/routes/auth.ts) : ce fichier
 * n'a pas le droit d'importer une constante de ce module — routes/auth.ts
 * IMPORTE ce middleware, l'inverse fermerait un cycle d'import. Les deux
 * copies doivent rester identiques ; toute reformulation se fait des deux côtés.
 */
const ACCOUNT_DISABLED_ERROR = 'Compte désactivé. Contactez votre administrateur.';

/** Même cas que `endsDisabledSession` : la ligne `users` a disparu (purge manuelle). */
const USER_NOT_FOUND_ERROR = 'Utilisateur non trouvé';

/**
 * F0.2 — révocation explicite. `users.token_version` est incrémenté par la
 * désactivation, la réinitialisation d'un mot de passe, le changement de mot
 * de passe et la révocation de sessions. Un jeton dont le claim `ver` est
 * antérieur ne vaut plus rien, même si le compte a été réactivé entre-temps.
 */
const SESSION_REVOKED_ERROR = 'Session révoquée. Reconnectez-vous.';

/**
 * Claims réellement lus par ce middleware. `JwtPayload` (utils/jwt.ts) déclare
 * les champs applicatifs ; `iat` et `ver` sont ajoutés à la signature et ne
 * sont pas garantis sur les anciens jetons. On les relit par ce type local.
 */
type SessionClaims = JwtPayload & { iat?: unknown; ver?: unknown; amr?: unknown };

/** Ce que la revalidation renvoie : refus éventuel + équipe et état MFA. */
interface SessionRevalidation {
  refusal: string | null;
  teamId: number | null;
  departmentId: number | null;
  country: string | null;
  /** `user_totp.enabled_at` — null si MFA inactif ou jamais enrôlé. */
  mfaEnabledAt: Date | null;
  /**
   * Faux si la lecture a échoué (panne de base) : la barrière MFA est alors
   * laissée ouverte, comme le reste de cette revalidation — sinon une panne de
   * deux secondes déconnecterait tous les administrateurs (401 interprété
   * comme une session morte par le front).
   */
  mfaStateKnown: boolean;
}

/**
 * Décide si une session dont la SIGNATURE vient d'être vérifiée doit encore
 * être révoquée. Renvoie `null` si la requête peut continuer, sinon le message
 * d'erreur du 401 à renvoyer au client.
 *
 * COÛT MESURÉ (base de dev, 7 utilisateurs en table) :
 *   Seq Scan on users — Execution Time 0.042 ms, Buffers: shared hit=1
 *   temps de planification 0.268 ms (une fois : node-postgres prépare la
 *   requête par nom et réutilise le plan sur les requêtes de texte identique)
 *   soit une ligne et un aller-retour, sans écriture ni verrou : le contrôle ne
 *   peut pas sérialiser deux admins, contrairement au décompte des admins actifs
 *   de routes/auth.ts.
 * Sur ce poste, en revanche, l'aller-retour domine : 170 ms par requête vers le
 * proxy Railway mesuré sur la même connexion (et 173 ms pour un `SELECT 1`, donc
 * 100 % du temps est réseau, 0 % est la requête). Mesuré en A/B sur la même
 * instance et la même base, 5 appels par route, contrôle neutralisé puis rétabli :
 *   /api/agenda      174 ms → 358 ms   (+106 %)
 *   /api/contacts    677 ms → 914 ms   (+ 35 %)
 *   /api/deals       391 ms → 497 ms   (+ 27 %)
 * L'écart est le même partout : exactement un aller-retour, celui que la requête
 * métier suivante paie déjà. Il devient marginal dès que la base est au même
 * emplacement que l'API (0,042 ms + un aller-retour interne). Le plafond du pool
 * (10) n'est pas modifié : ce contrôle n'occupe la connexion que le temps d'un
 * aller-retour et la rend aussitôt.
 */
async function revocationRefusal(userId: number, iat: unknown, ver: unknown): Promise<SessionRevalidation> {
  try {
    // `disabled_at` est posé par le DDL de démarrage de db/index.ts. Sur une base
    // neuve, une requête arrivant PENDANT le bootstrap lirait un schéma sans la
    // colonne et échouerait. `dbReady` est la promesse de ce bootstrap : déjà
    // résolue en régime de vol, l'attendre ne coûte qu'un tick de microtâche et
    // ne fait aucune requête de plus.
    await dbReady;

    // Une seule ligne, une seule colonne : c'est le prédicat documenté dans
    // server/routes/auth.ts — « WHERE id = $1 AND (disabled_at IS NULL OR
    // disabled_at <= to_timestamp($2)) » — dont on lit la colonne au lieu de
    // l'appliquer dans le WHERE. Même coût au bit près (même index primaire,
    // même nombre d'allers-retours) et, en échange, la distinction entre les deux
    // refus que le prédicat écrase en un seul « zéro ligne » : un compte disparu
    // ne doit pas se faire répondre « compte désactivé ».
    const account = (await db
      .select({
        disabledAt: users.disabledAt,
        tokenVersion: users.tokenVersion,
        teamId: users.teamId,
        departmentId: users.departmentId,
        country: users.country,
        // Une seule lecture : la ligne MFA est jointe à la revalidation de
        // session pour que la barrière ci-dessous ne coûte aucun aller-retour
        // supplémentaire. `leftJoin` est indispensable : la majorité des
        // comptes n'ont aucune ligne `user_totp`.
        mfaEnabledAt: userTotp.enabledAt,
      })
      .from(users)
      .leftJoin(userTotp, eq(userTotp.userId, users.id))
      .where(eq(users.id, userId))
      .limit(1))[0];

    if (!account) {
      return {
        refusal: USER_NOT_FOUND_ERROR,
        teamId: null,
        departmentId: null,
        country: null,
        mfaEnabledAt: null,
        mfaStateKnown: true,
      };
    }

    // Actif, ou réactivé depuis : rien à révoquer. C'est aussi le cas le plus
    // fréquent (toute requête d'un compte en service), et le seul qui ne fasse
    // qu'une comparaison en mémoire au-dessus de ce qui précède.
    if (account.disabledAt) {
      const revokedAtMs = account.disabledAt.getTime();
      // `iat` est en secondes ; absent ou illisible il rendrait la comparaison
      // impossible. Aucun jeton émis par ce serveur n'est dans ce cas
      // (jsonwebtoken pose `iat` sauf option `noTimestamp`, absente de
      // utils/jwt.ts) : on ferme donc au doute, exactement comme le ferait
      // `to_timestamp(NULL)`, qui rend le prédicat NULL et ne renvoie aucune ligne.
      const issuedAtMs = typeof iat === 'number' && Number.isFinite(iat) ? iat * 1000 : null;

      // Coupure STRICTEMENT postérieure à l'émission → jeton révoqué.
      if (issuedAtMs === null || revokedAtMs > issuedAtMs) {
        return {
          refusal: ACCOUNT_DISABLED_ERROR,
          teamId: null,
          departmentId: null,
          country: null,
          mfaEnabledAt: null,
          mfaStateKnown: true,
        };
      }
      // Coupure antérieure à l'émission : le jeton est postérieur, la
      // désactivation ne le vise pas. La version de session ci-dessous reste,
      // elle, souveraine (une réactivation incrémente le compteur).
    }

    // Les jetons émis avant F0.2 n'ont pas de claim `ver` : ils valent la
    // version 0, exactement la valeur par défaut de la colonne. Un jeton émis
    // avant une révocation est donc refusé dès que le compteur a bougé.
    const tokenVersion = typeof ver === 'number' && Number.isFinite(ver) ? ver : 0;
    if (tokenVersion !== account.tokenVersion) {
      return {
        refusal: SESSION_REVOKED_ERROR,
        teamId: null,
        departmentId: null,
        country: null,
        mfaEnabledAt: null,
        mfaStateKnown: true,
      };
    }

    return {
      refusal: null,
      teamId: account.teamId ?? null,
      departmentId: account.departmentId ?? null,
      country: account.country ?? null,
      mfaEnabledAt: account.mfaEnabledAt ?? null,
      mfaStateKnown: true,
    };
  } catch (err) {
    // PANNE TECHNIQUE → on laisse passer, et on le crie.
    // Arbitrage explicite : fermer sur une erreur de base (réseau coupé, timeout,
    // requête tuée) mettrait dehors TOUS les utilisateurs du parc — et, par
    // construction, le front et le mobile videraient leur stockage sur ce 401 et
    // redemanderaient un mot de passe pour une panne de deux secondes. Le
    // contraire, c'est qu'une base tombée fait échouer toutes les routes métier
    // qui suivent, sur leur propre requête : ce contrôle n'est pas la seule
    // barrière, il en est la première. Le refus par désactivation, lui, reste
    // systématique dès que la base répond.
    console.error('[auth] revalidation de désactivation impossible, requête laissée passer :', err);
    return {
      refusal: null,
      teamId: null,
      departmentId: null,
      country: null,
      mfaEnabledAt: null,
      mfaStateKnown: false,
    };
  }
}

export interface AuthRequest extends Request {
  user?: {
    userId: number;
    email: string;
    role: string;
    /** Méthodes d'authentification de la session (`totp` après un challenge MFA). */
    amr?: string[];
    /** Équipe principale (F0.2), chargée en base — jamais dans le JWT. */
    teamId?: number | null;
    departmentId?: number | null;
    country?: string | null;
  };
}

export function authMiddleware(req: AuthRequest, res: Response, next: NextFunction): void {
  // F0.2 — le middleware global (`middleware/globalAuth.ts`) s'exécute avant
  // les routeurs ; les `authMiddleware` déjà posés route par route ne doivent
  // pas refaire la vérification ni la lecture de révocation. Idempotent, donc
  // une route publique qui demanderait explicitement une session continue de
  // fonctionner.
  if (req.user) {
    next();
    return;
  }

  // Portes MFA « bootstrap » : elles s'authentifient dans le routeur (ticket
  // MFA ou session selon l'opération). Les laisser passer ici est nécessaire
  // pour l'admin qui doit s'enrôler avant de disposer d'une session complète.
  if (isMfaBootstrapPath(req)) {
    next();
    return;
  }

  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Token manquant' });
    return;
  }

  const token = authHeader.split(' ')[1];

  let claims: SessionClaims;
  try {
    claims = verifyToken(token) as SessionClaims;
  } catch {
    res.status(401).json({ error: 'Token invalide' });
    return;
  }

  // EXPRESS 4 IGNORE LES PROMESES RENVOYÉES PAR UN MIDDLEWARE. Une fonction
  // `async` dont le rejet n'est pas récupéré tuerait le process sur un
  // unhandledRejection, et un `next()` appelé dans un `finally` répondrait
  // parfois après un 401. On garde donc la signature synchrone et on déroule
  // la revalidation comme une suite explicite dont TOUTES les issues sont
  // traitées : refus, passage, ou incident technique. Aucune ne laisse la
  // requête sans réponse.
  void revocationRefusal(claims.userId, claims.iat, claims.ver).then(
    (result) => {
      if (result.refusal) {
        res.status(401).json({ error: result.refusal });
        return;
      }
      // Rôle normalisé : un jeton historique `demarcheur` devient `agent` pour
      // toute la couche de politiques, sans invalider la session.
      const role = normalizeRole(claims.role);
      const mfaRefusal = result.mfaStateKnown
        ? mfaGateRefusal(role, result.mfaEnabledAt, claims.amr)
        : null;
      if (mfaRefusal) {
        res.status(401).json(mfaRefusal);
        return;
      }
      req.user = {
        ...claims,
        role,
        teamId: result.teamId,
        departmentId: result.departmentId,
        country: result.country,
      };
      next();
    },
    // Inatteignable en pratique : revocationRefusal ne rejette jamais (son corps
    // est entièrement sous try/catch). Conservé pour qu'un bug futur laisse
    // passer plutôt que de figer la requête ou tuer le process.
    (err) => {
      console.error('[auth] revalidation de désactivation en erreur, requête laissée passer :', err);
      req.user = { ...claims, role: normalizeRole(claims.role), teamId: null, departmentId: null, country: null };
      next();
    },
  );
}

/**
 * Compatibilité d'import : les routeurs existants importent `requireRole`
 * depuis ce module. L'implémentation vit désormais dans `policy.ts` (une seule
 * règle, un seul endroit), mais le point d'entrée historique reste valable.
 */
export { requireAdmin, requireManager, requireManagerOrAdmin, requireRole } from './policy.js';