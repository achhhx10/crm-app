import { Router, type Request, type Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import QRCode from 'qrcode';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { normalizeRole } from '../middleware/policy.js';
import { parseId } from '../utils/paramId.js';
import { verifyMfaTicket, verifyToken } from '../utils/jwt.js';
import { isMfaEncryptionConfigured } from '../utils/mfaCrypto.js';
import {
  confirmEnrollment,
  disableMfa,
  getMfaStatus,
  issueMfaSessionToken,
  MFA_ENROLLMENT_TTL_MS,
  MfaError,
  regenerateRecoveryCodes,
  resetUserMfa,
  startEnrollment,
  verifyMfaChallenge,
} from '../services/mfa.js';

/**
 * ROUTES MFA — montées sous /api/auth par routes/auth.ts.
 *
 * Trois familles d'authentification cohabitent ici :
 *   1. routes PUBLIQUES À TICKET (`/mfa/verify`) : le ticket court remplace la
 *      session, puisqu'aucune session n'existe avant le second facteur ;
 *   2. routes « bootstrap » (`/mfa/enroll/*`, `/mfa/status`) : session OU ticket
 *      `mfa_enroll`, validés dans le routeur (le middleware laisse passer ces
 *      chemins, cf. middleware/auth.ts) ;
 *   3. routes de session (`/mfa/disable`, codes de récupération, reset admin) :
 *      `authMiddleware` + politique MFA déjà appliqués en amont.
 *
 * Les limiteurs sont définis ICI (10 / 15 min), avec une clé par utilisateur
 * quand il est identifiable, sinon par IP. Ils complètent le verrouillage
 * métier (5 échecs / 15 min) sans le remplacer : le premier borne le débit, le
 * second borne les essais sur un compte précis.
 */

const MFA_RATE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Clé de quota : utilisateur du ticket/de la session, sinon IP.
 *
 * Vérifier le ticket pour extraire `userId` est sûr — c'est exactement ce que
 * fait la route — et évite qu'un utilisateur légitime épuise le quota de tout
 * un bureau derrière la même IP. Un jeton invalide retombe sur l'IP, qui reste
 * donc bornée.
 */
function mfaActorKey(req: Request): string {
  const authenticated = (req as AuthRequest).user?.userId;
  if (authenticated) return `u${authenticated}`;

  const body = (req.body ?? {}) as Record<string, unknown>;
  if (typeof body.mfaToken === 'string' && body.mfaToken.length > 0) {
    try {
      return `u${verifyMfaTicket(body.mfaToken).userId}`;
    } catch {
      // Ticket invalide : la route le refusera ; le quota reste celui de l'IP.
    }
  }

  const authorization = req.headers.authorization;
  if (authorization?.startsWith('Bearer ')) {
    const bearer = authorization.slice('Bearer '.length);
    try {
      // Le Bearer peut être un ticket MFA (routes d'enrôlement) ou une session.
      return `u${verifyMfaTicket(bearer).userId}`;
    } catch {
      // Pas un ticket : on tente la session.
    }
    try {
      return `u${verifyToken(bearer).userId}`;
    } catch {
      // Idem : session invalide, quota par IP.
    }
  }

  return ipKeyGenerator(req.ip ?? '');
}

function mfaLimiter(message: string) {
  return createLimiter({
    limit: 10,
    windowMs: MFA_RATE_WINDOW_MS,
    message,
    keyGenerator: mfaActorKey,
  });
}

const verifyLimiter = mfaLimiter('Trop de tentatives MFA, veuillez réessayer dans 15 minutes');
const enrollLimiter = mfaLimiter('Trop de demandes d’enrôlement MFA, veuillez réessayer dans 15 minutes');
const manageLimiter = mfaLimiter('Trop d’opérations MFA, veuillez réessayer dans 15 minutes');
const resetLimiter = mfaLimiter('Trop de réinitialisations MFA, veuillez réessayer dans 15 minutes');

function sendMfaError(res: Response, error: unknown): void {
  if (error instanceof MfaError) {
    if (error.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
    }
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.retryAfterSeconds !== undefined ? { retryAfter: error.retryAfterSeconds } : {}),
    });
    return;
  }
  // Aucun corps de requête, aucun secret, aucun code n'est journalisé : le
  // message d'une erreur inattendue suffit au diagnostic.
  console.error('[mfa] erreur inattendue :', error instanceof Error ? error.message : error);
  res.status(500).json({ error: 'Erreur serveur', code: 'mfa_error' });
}

interface LoadedUser {
  id: number;
  email: string;
  role: string;
  disabledAt: Date | null;
  tokenVersion: number;
}

async function loadUser(userId: number): Promise<LoadedUser | null> {
  const row = (await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      disabledAt: users.disabledAt,
      tokenVersion: users.tokenVersion,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1))[0];
  return row ?? null;
}

function bearerToken(req: Request): string | null {
  const authorization = req.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

async function loadSessionPrincipal(req: Request): Promise<{ user: LoadedUser; tokenVersion: number }> {
  const token = bearerToken(req);
  if (!token) throw new MfaError(401, 'mfa_auth_required', 'Session requise');
  let claims;
  try {
    claims = verifyToken(token);
  } catch {
    throw new MfaError(401, 'mfa_session_invalid', 'Session invalide');
  }
  const user = await loadUser(claims.userId);
  if (!user) throw new MfaError(401, 'mfa_session_invalid', 'Session invalide');
  if (user.disabledAt) throw new MfaError(403, 'account_disabled', 'Compte désactivé');
  if (typeof claims.ver === 'number' && claims.ver !== user.tokenVersion) {
    throw new MfaError(401, 'mfa_session_invalid', 'Session révoquée');
  }
  return { user, tokenVersion: user.tokenVersion };
}

/**
 * Principal d'enrôlement : ticket `mfa_enroll` (admin forcé, pas encore de
 * session) ou session complète (utilisateur déjà connecté qui active le MFA).
 * Le ticket `mfa` d'un challenge de connexion est explicitement refusé ici.
 *
 * Le ticket peut arriver dans le corps (`mfaToken`) ou en Bearer : les deux
 * formes sont équivalentes pour le client, aucune n'est un jeton de session.
 */
async function loadEnrollmentPrincipal(
  req: Request,
): Promise<{ user: LoadedUser; ticketId: string | null; viaTicket: boolean }> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const bodyTicket =
    typeof body.mfaToken === 'string' && body.mfaToken.length > 0 ? body.mfaToken : null;
  const rawTicket = bodyTicket ?? bearerToken(req);

  let ticket: ReturnType<typeof verifyMfaTicket> | null = null;
  if (rawTicket) {
    try {
      ticket = verifyMfaTicket(rawTicket, 'mfa_enroll');
    } catch {
      // Un jeton fourni explicitement dans le corps DOIT être un ticket
      // d'enrôlement : on ne retombe pas sur une session pour masquer l'erreur.
      if (bodyTicket) {
        throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton d’enrôlement MFA invalide ou expiré');
      }
    }
  }

  if (ticket) {
    const user = await loadUser(ticket.userId);
    if (!user) throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton d’enrôlement MFA invalide');
    if (user.disabledAt) throw new MfaError(403, 'account_disabled', 'Compte désactivé');
    if (typeof ticket.ver === 'number' && ticket.ver !== user.tokenVersion) {
      throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton d’enrôlement MFA périmé');
    }
    return { user, ticketId: ticket.jti, viaTicket: true };
  }

  const { user } = await loadSessionPrincipal(req);
  return { user, ticketId: null, viaTicket: false };
}

function publicUser(user: LoadedUser) {
  return { id: user.id, email: user.email, role: normalizeRole(user.role) };
}

function requireEncryption(): void {
  if (!isMfaEncryptionConfigured()) {
    throw new MfaError(503, 'mfa_unavailable', 'MFA indisponible : configuration serveur incomplète');
  }
}

const router = Router();

/**
 * POST /api/auth/mfa/verify — { mfaToken, code, method? }
 * Réponse : { token, user, recoveryCodesRemaining }. Aucun jeton de session
 * n'est délivré avant que le code soit validé.
 */
router.post('/mfa/verify', verifyLimiter, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawTicket =
      typeof body.mfaToken === 'string' && body.mfaToken.length > 0
        ? body.mfaToken
        : bearerToken(req);
    if (!rawTicket) {
      throw new MfaError(400, 'mfa_ticket_required', 'Jeton MFA requis');
    }

    let ticket;
    try {
      ticket = verifyMfaTicket(rawTicket, 'mfa');
    } catch {
      throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton MFA invalide ou expiré');
    }

    const user = await loadUser(ticket.userId);
    if (!user) throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton MFA invalide');
    if (user.disabledAt) throw new MfaError(403, 'account_disabled', 'Compte désactivé');
    if (typeof ticket.ver === 'number' && ticket.ver !== user.tokenVersion) {
      throw new MfaError(401, 'mfa_ticket_invalid', 'Jeton MFA périmé');
    }

    const method = body.method === undefined ? 'totp' : body.method;
    if (method !== 'totp' && method !== 'recovery') {
      throw new MfaError(400, 'mfa_method_invalid', 'Méthode MFA invalide');
    }
    requireEncryption();

    const result = await verifyMfaChallenge(user.id, body.code, method);
    res.json(result);
  } catch (error) {
    sendMfaError(res, error);
  }
});

/**
 * POST /api/auth/mfa/enroll/start — { mfaToken? } (ou Bearer).
 * Réponse : { secret, otpauthUri, qrDataUrl }. Le secret reste en attente
 * (`pending_secret_encrypted`) jusqu'à la confirmation.
 */
router.post('/mfa/enroll/start', enrollLimiter, async (req: Request, res: Response) => {
  try {
    requireEncryption();
    const principal = await loadEnrollmentPrincipal(req);
    const result = await startEnrollment(principal.user.id, { ticketId: principal.ticketId });
    const qrDataUrl = await QRCode.toDataURL(result.otpauthUri, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 240,
    });
    res.json({
      secret: result.secret,
      otpauthUri: result.otpauthUri,
      qrDataUrl,
      expiresIn: Math.floor(MFA_ENROLLMENT_TTL_MS / 1000),
    });
  } catch (error) {
    sendMfaError(res, error);
  }
});

/**
 * POST /api/auth/mfa/enroll/confirm — { code, mfaToken? } (ou Bearer).
 * Active le MFA, renvoie les 10 codes de récupération UNE SEULE FOIS et une
 * session complète portant `amr: ['totp']` (l'utilisateur n'a pas à ressaisir
 * son mot de passe après l'enrôlement).
 */
router.post('/mfa/enroll/confirm', enrollLimiter, async (req: Request, res: Response) => {
  try {
    requireEncryption();
    const principal = await loadEnrollmentPrincipal(req);
    const result = await confirmEnrollment(principal.user.id, (req.body ?? {}).code);
    res.json({
      success: true,
      enabled: true,
      enabledAt: result.enabledAt,
      recoveryCodes: result.recoveryCodes,
      token: issueMfaSessionToken(principal.user),
      user: publicUser(principal.user),
    });
  } catch (error) {
    sendMfaError(res, error);
  }
});

/** GET/POST /api/auth/mfa/status — état du MFA du compte connecté. */
const statusHandler = async (req: Request, res: Response) => {
  try {
    const { user } = await loadSessionPrincipal(req);
    res.json(await getMfaStatus(user.id, user.role));
  } catch (error) {
    sendMfaError(res, error);
  }
};

router.get('/mfa/status', statusHandler);
router.post('/mfa/status', statusHandler);

/**
 * POST /api/auth/mfa/disable — { password, code }.
 * Refusé pour un admin tant que `MFA_ENFORCE_ADMINS` est actif.
 */
router.post('/mfa/disable', authMiddleware, manageLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    await disableMfa(req.user!.userId, body.password, body.code);
    res.json({ success: true, enabled: false });
  } catch (error) {
    sendMfaError(res, error);
  }
});

/** POST /api/auth/mfa/recovery-codes/regenerate — remplace les 10 codes. */
router.post(
  '/mfa/recovery-codes/regenerate',
  authMiddleware,
  manageLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const recoveryCodes = await regenerateRecoveryCodes(req.user!.userId);
      res.json({ success: true, recoveryCodes });
    } catch (error) {
      sendMfaError(res, error);
    }
  },
);

/**
 * POST /api/auth/users/:id/mfa/reset — admin.
 * `confirm: true` requis ; supprime secret + codes, incrémente `token_version`
 * (toutes les sessions de la cible tombent) et journalise l'action.
 */
router.post(
  '/users/:id/mfa/reset',
  authMiddleware,
  requireAdmin,
  resetLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        res.status(404).json({ error: 'Utilisateur non trouvé' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.confirm !== true) {
        res.status(400).json({
          error: 'Confirmation requise : renvoyer "confirm": true',
          code: 'confirmation_required',
        });
        return;
      }
      const result = await resetUserMfa(id, req.user!.userId);
      res.json({
        success: true,
        userId: result.userId,
        mfaDisabled: true,
        wasEnabled: result.wasEnabled,
        sessionsRevoked: true,
      });
    } catch (error) {
      sendMfaError(res, error);
    }
  },
);

export default router;
