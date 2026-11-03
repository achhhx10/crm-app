import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET;
const secret = JWT_SECRET || 'crm-secret-key-change-in-production';

/**
 * Valeurs de remplacement publiées dans ce dépôt : les garder en production revient
 * à signer ses jetons avec une clé que tout le monde peut lire. Le placeholder de
 * .env.example ('change-me-to-a-strong-random-secret', 35 caractères, sans espace)
 * passait le simple contrôle de longueur : c'est exactement le trou qu'il couvrait.
 */
const PUBLISHED_PLACEHOLDERS = [
  'change-me-to-a-strong-random-secret', // ancien placeholder de .env.example
  'crm-secret-key-change-in-production', // défaut historique du dépôt
  'change-in-production',
];

/**
 * Rejette les secrets qui semblent avoir été recopiés d'un mode d'emploi plutôt
 * que générés. La production a déjà tourné avec JWT_SECRET valant la chaîne
 * littérale 'openssl rand -base64 64' : n'importe qui pouvait forger un jeton.
 * Un base64 généré ne contient ni espace ni tiret, ces deux signaux sont fiables.
 */
function describeSecretProblem(value: string | undefined): string | null {
  if (!value) return 'JWT_SECRET n’est pas défini';
  if (PUBLISHED_PLACEHOLDERS.includes(value)) {
    return 'JWT_SECRET contient encore une valeur d’exemple publiée dans ce dépôt';
  }
  if (/\s/.test(value)) return 'JWT_SECRET ressemble à une commande shell, pas à un secret généré';
  if (/^(openssl|npx|node|echo|cat)\b/i.test(value)) return 'JWT_SECRET ressemble à une commande shell, pas à un secret généré';
  // Un secret réellement généré ne contient ni tiret ni underscore : ces marqueurs
  // de documentation ('change-me', 'your-secret', …) ne peuvent pas survenir par hasard.
  if (/(change[-_]?me|your[-_]?secret|placeholder)/i.test(value)) {
    return 'JWT_SECRET ressemble à un placeholder de documentation, pas à un secret généré';
  }
  if (value.length < 32) return `JWT_SECRET ne fait que ${value.length} caractères, un secret généré en fait au moins 32`;
  return null;
}

const secretProblem = describeSecretProblem(JWT_SECRET);
if (secretProblem) {
  // Aucun repli, même en développement : un jeton signé avec un secret public
  // reste un jeton forgeable, et le repli rendait le problème invisible jusqu'au
  // jour où NODE_ENV=production était oublié sur la plateforme.
  console.error(`FATAL: ${secretProblem}. Générer une vraie valeur avec : openssl rand -base64 64`);
  process.exit(1);
}

export interface JwtPayload {
  userId: number;
  email: string;
  role: string;
  /** Version de session (`users.token_version`), comparée à chaque requête. */
  ver?: number;
  /**
   * Méthodes d'authentification réellement employées. Une session complète
   * issue d'un challenge MFA porte `totp` (et éventuellement `recovery`), ce
   * que le middleware lit pour fermer les sessions antérieures à l'enrôlement.
   */
  amr?: string[];
}

/** Un jeton de portée restreinte porte toujours un claim `purpose`. */
type ScopedJwtPayload = JwtPayload & { purpose?: string };

/**
 * Durée de vie d'un ticket MFA (challenge de connexion ou enrôlement).
 * Volontairement courte : ce jeton ne remplace pas une session, il autorise
 * seulement UNE vérification de second facteur.
 */
export const MFA_TICKET_TTL_SECONDS = 5 * 60;

export type MfaTicketPurpose = 'mfa' | 'mfa_enroll';

export interface MfaTicketPayload extends JwtPayload {
  purpose: MfaTicketPurpose;
  /** Identifiant unique du ticket — trace dans `user_totp.pending_ticket_id`. */
  jti: string;
}

export function generateToken(payload: JwtPayload): string {
  return jwt.sign(payload, secret, { expiresIn: '7d' });
}

/**
 * Vérifie un jeton de session destiné à l'API (Authorization: Bearer).
 *
 * Un jeton qui porte un claim `purpose` est par construction un jeton de portée
 * restreinte : aujourd’hui `stream`, valable 10 min et transporté dans l’URL
 * (?t=) parce qu’EventSource ne sait pas envoyer d’en-tête. L’accepter ici
 * revenait à donner à un jeton de flux — qui finit dans les logs d’accès, les
 * historiques de navigateur et les captures d’écran — un accès complet à l’API.
 * On refuse donc TOUT jeton scopé, quel que soit son `purpose` : chaque portée
 * garde son vérificateur dédié (verifyStreamToken).
 */
export function verifyToken(token: string): JwtPayload {
  const decoded = jwt.verify(token, secret) as ScopedJwtPayload;
  if (typeof decoded !== 'object' || decoded === null) {
    throw new jwt.JsonWebTokenError('Charge utile de jeton invalide');
  }
  if (typeof decoded.purpose === 'string') {
    throw new jwt.JsonWebTokenError(
      `Jeton de portée « ${decoded.purpose} » refusé sur l’API : passer par le vérificateur dédié`,
    );
  }
  return decoded;
}

/**
 * Jeton court dédié au flux SSE : l'app front doit passer par l'URL (?t=),
 * un JWT de session complet y resterait dans les logs. TTL 10 min, renouvelé
 * à 8 min par le client (reconnexion transparente), claim `purpose` propre
 * pour qu'un tel jeton ne serve jamais à l'API normale.
 */
export function generateStreamToken(payload: JwtPayload): string {
  return jwt.sign({ ...payload, purpose: 'stream' }, secret, { expiresIn: '10m' });
}

/**
 * Ticket MFA court (5 min). Deux portées distinctes, jamais confondues :
 *   - `mfa`        : le mot de passe a été validé, le second facteur reste à
 *                    fournir par POST /mfa/verify ;
 *   - `mfa_enroll` : un administrateur soumis à la politique MFA n'a pas encore
 *                    d'enrôlement ; le ticket autorise uniquement les routes
 *                    /mfa/enroll/*.
 *
 * Le ticket porte `ver` comme une session : une réinitialisation admin ou une
 * révocation le périme immédiatement, sans attendre ses 5 minutes.
 */
export function generateMfaTicket(payload: JwtPayload, purpose: MfaTicketPurpose): string {
  return jwt.sign({ ...payload, purpose, jti: randomUUID() }, secret, {
    expiresIn: MFA_TICKET_TTL_SECONDS,
  });
}

/**
 * Vérifie un ticket MFA. `expectedPurpose` empêche un ticket d'enrôlement de
 * servir de challenge de connexion (et inversement). Ce vérificateur n'est
 * jamais utilisé par `verifyToken` : un ticket MFA présenté comme Bearer sur
 * l'API reste refusé, puisque `verifyToken` rejette tout claim `purpose`.
 */
export function verifyMfaTicket(token: string, expectedPurpose?: MfaTicketPurpose): MfaTicketPayload {
  const decoded = jwt.verify(token, secret) as MfaTicketPayload;
  if (typeof decoded !== 'object' || decoded === null) {
    throw new jwt.JsonWebTokenError('Charge utile de ticket MFA invalide');
  }
  if (decoded.purpose !== 'mfa' && decoded.purpose !== 'mfa_enroll') {
    throw new jwt.JsonWebTokenError('Portée de ticket MFA invalide');
  }
  if (expectedPurpose && decoded.purpose !== expectedPurpose) {
    throw new jwt.JsonWebTokenError(`Ticket MFA « ${decoded.purpose} » refusé ici`);
  }
  if (typeof decoded.userId !== 'number' || typeof decoded.jti !== 'string') {
    throw new jwt.JsonWebTokenError('Ticket MFA incomplet');
  }
  return decoded;
}

export function verifyStreamToken(token: string): JwtPayload | null {
  try {
    const decoded = jwt.verify(token, secret) as ScopedJwtPayload;
    if (typeof decoded !== 'object' || decoded === null) return null;
    if (decoded.purpose !== 'stream') return null;
    return decoded;
  } catch {
    return null;
  }
}
