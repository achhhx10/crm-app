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
}

/** Un jeton de portée restreinte porte toujours un claim `purpose`. */
type ScopedJwtPayload = JwtPayload & { purpose?: string };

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
