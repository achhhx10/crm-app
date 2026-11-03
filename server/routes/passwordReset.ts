import { Router, type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { ipKeyGenerator } from 'express-rate-limit';
import { createLimiter } from '../middleware/rateLimit.js';
import {
  FORGOT_ACCEPTED_MESSAGE,
  INVALID_RESET_TOKEN_ERROR,
  PASSWORD_TOO_SHORT_ERROR,
  REDACTED_PASSWORD_RESET_BODY,
  consumePasswordResetToken,
  hashResetToken,
  requestPasswordReset,
} from '../services/passwordReset.js';

/**
 * ROUTES PUBLIQUES DE MOT DE PASSE OUBLIÉ.
 *
 * Montage attendu : `app.use('/api/auth', passwordResetRoutes)` — les chemins
 * complets sont donc `/api/auth/password/forgot` et `/api/auth/password/reset`.
 * W8 ajoute ces deux chemins à la liste publique de `middleware/globalAuth.ts`
 * (ce fichier n'appartient pas à cette cellule).
 *
 * LIMITATION DE DÉBIT — deux clés distinctes :
 *   - forgot  : 5 / 15 min par IP + e-mail. Une même IP peut demander pour
 *     plusieurs adresses (usage légitime d'un service), mais pas marteler une
 *     boîte. La clé inclut l'e-mail pour qu'un bureau derrière un NAT ne ferme
 *     pas le formulaire à tout le monde.
 *   - reset   : 10 / 15 min par IP + empreinte du jeton. Le préfixe d'empreinte
 *     (16 hex) sert uniquement de discriminant de seau : il ne permet pas de
 *     retrouver un jeton, et il évite qu'un jeton volé soit testé en boucle.
 */

const EMAIL_MAX_LENGTH = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export const forgotPasswordLimiter = createLimiter({
  limit: 5,
  message: 'Trop de demandes de réinitialisation de mot de passe, veuillez réessayer dans 15 minutes',
  keyGenerator: (req: Request) =>
    `${ipKeyGenerator(req.ip ?? '')}:${normalizeEmail((req.body as { email?: unknown } | undefined)?.email)}`,
});

export const resetPasswordLimiter = createLimiter({
  limit: 10,
  message: 'Trop de tentatives de réinitialisation de mot de passe, veuillez réessayer dans 15 minutes',
  keyGenerator: (req: Request) => {
    const token = (req.body as { token?: unknown } | undefined)?.token;
    const fingerprint = typeof token === 'string' && token.trim().length > 0
      ? createHash('sha256').update(token.trim()).digest('hex').slice(0, 16)
      : 'none';
    return `${ipKeyGenerator(req.ip ?? '')}:${fingerprint}`;
  },
});

const router = Router();

/**
 * POST /api/auth/password/forgot — demande de lien.
 *
 * Réponse 202 IDENTIQUE pour un compte actif, inconnu ou désactivé. Le corps
 * est aussi identique : un attaquant ne peut pas énumérer les comptes par le
 * statut, le message ou la présence d'un en-tête particulier. Seul un compte
 * actif déclenche l'écriture d'un jeton et d'un e-mail.
 *
 * Une adresse malformée est refusée en 400 : ce n'est pas une information sur
 * l'existence d'un compte, et cela évite de remplir l'outbox de déchets.
 */
router.post('/password/forgot', forgotPasswordLimiter, async (req: Request, res: Response) => {
  const rawEmail = (req.body as { email?: unknown } | undefined)?.email;
  const email = normalizeEmail(rawEmail);

  if (
    typeof rawEmail !== 'string'
    || email.length === 0
    || email.length > EMAIL_MAX_LENGTH
    || !EMAIL_RE.test(email)
  ) {
    res.status(400).json({ error: 'Email invalide' });
    return;
  }

  try {
    await requestPasswordReset(email, req.ip ?? undefined);
  } catch (error) {
    // Ne JAMAIS transformer une erreur interne en 500 : selon que le compte
    // existe ou non, un 500 deviendrait un oracle d'existence. La trace reste
    // dans les logs, la réponse reste générique.
    console.error('Password forgot error:', error);
  }

  res.status(202).json({ message: FORGOT_ACCEPTED_MESSAGE });
});

/**
 * POST /api/auth/password/reset — consommation du lien.
 *
 * Le jeton et le mot de passe sont validés séparément :
 *   - jeton absent/mal formé → 400 générique (même message qu'un jeton expiré) ;
 *   - mot de passe trop court → 400 explicite, SANS consommer le jeton.
 *
 * Succès : `{ success: true }` et rien d'autre. Aucun jeton, aucun hash, aucune
 * donnée de compte n'est renvoyé au client.
 */
router.post('/password/reset', resetPasswordLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { token?: unknown; password?: unknown };
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const password = body.password;

  if (token.length === 0 || token.length > 512) {
    res.status(400).json({ error: INVALID_RESET_TOKEN_ERROR });
    return;
  }

  if (typeof password !== 'string' || password.length < 8) {
    res.status(400).json({ error: PASSWORD_TOO_SHORT_ERROR });
    return;
  }

  try {
    const result = await consumePasswordResetToken(token, password);
    if (!result.ok) {
      res.status(400).json({ error: INVALID_RESET_TOKEN_ERROR });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Password reset error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;

/** Réexport utilitaire : les tests de contrat comparent le message exact. */
export {
  FORGOT_ACCEPTED_MESSAGE,
  INVALID_RESET_TOKEN_ERROR,
  PASSWORD_TOO_SHORT_ERROR,
  REDACTED_PASSWORD_RESET_BODY,
};
