import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * TOTP (RFC 6238) — HMAC-SHA1, 6 chiffres, pas de 30 secondes.
 *
 * Pourquoi ces paramètres, et pas d'autres :
 *   - SHA1 est le seul algorithme que TOUTES les applications d'authentification
 *     grand public savent générer sans configuration. RFC 6238 l'autorise
 *     explicitement ; 6 chiffres / 30 s est le profil par défaut de Google
 *     Authenticator, 1Password, Authy et iOS.
 *   - La fenêtre d'acceptation est ±1 pas (soit ±30 s) : elle absorbe une
 *     dérive d'horloge modeste sans élargir inutilement la fenêtre de rejeu.
 *     Le rejeu est de toute façon fermé par `last_used_step` en base, que
 *     l'appelant compare au pas retenu.
 *   - Le secret est un buffer aléatoire de 160 bits encodé en base32 (RFC 4648,
 *     sans padding), format attendu par les otpauth URI.
 *
 * Ce module est volontairement pur : aucun accès base, aucun horodatage global
 * injecté autrement que par `now`/`step`, ce qui rend les vecteurs RFC testables
 * sans horloge simulée.
 */

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_ALGORITHM = 'SHA1';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Encode un buffer en base32 RFC 4648, sans padding (`=`). */
export function base32Encode(input: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of input) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Décode une chaîne base32 (padding, espaces, tirets et minuscules tolérés).
 * Toute chaîne vide ou caractère hors alphabet est refusée : un secret corrompu
 * doit produire une erreur claire, jamais un secret partiel silencieux.
 */
export function base32Decode(input: string): Buffer {
  const normalized = String(input ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/=+$/g, '');
  if (normalized.length === 0) throw new Error('Secret base32 vide');
  if (!/^[A-Z2-7]+$/.test(normalized)) throw new Error('Secret base32 invalide');

  let bits = 0;
  let value = 0;
  const output: number[] = [];

  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Secret base32 invalide');
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(output);
}

/** 20 octets = 160 bits, la taille recommandée par la RFC 4226 pour SHA1. */
export function generateTotpSecret(bytes = 20): string {
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64) {
    throw new Error('Taille de secret TOTP invalide');
  }
  return base32Encode(randomBytes(bytes));
}

/** Pas (compteur) TOTP courant ; exposé pour les tests et l'anti-rejeu. */
export function totpStep(nowMs: number = Date.now(), periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(nowMs / 1000 / periodSeconds);
}

/**
 * HOTP (RFC 4226) : brique de base de TOTP. `counter` est un entier positif.
 * Le résultat est une chaîne à `digits` chiffres, zéros de tête compris.
 */
export function generateHotp(secret: string | Buffer, counter: number, digits = TOTP_DIGITS): string {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('Compteur HOTP invalide');
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) throw new Error('Nombre de chiffres HOTP invalide');

  const key = typeof secret === 'string' ? base32Decode(secret) : secret;
  if (key.length === 0) throw new Error('Clé HOTP vide');

  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = createHmac('sha1', key).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(binary % 10 ** digits).padStart(digits, '0');
}

export interface GenerateTotpOptions {
  /** Pas explicite (prioritaire sur `nowMs`). */
  step?: number;
  /** Horodatage en millisecondes (défaut : maintenant). */
  nowMs?: number;
  digits?: number;
  periodSeconds?: number;
}

/** Code TOTP pour un pas donné (par défaut le pas courant). */
export function generateTotpCode(secret: string, options: GenerateTotpOptions = {}): string {
  const period = options.periodSeconds ?? TOTP_PERIOD_SECONDS;
  const step = options.step ?? totpStep(options.nowMs ?? Date.now(), period);
  return generateHotp(secret, step, options.digits ?? TOTP_DIGITS);
}

export interface VerifyTotpOptions extends GenerateTotpOptions {
  /** Nombre de pas acceptés de part et d'autre du pas courant (défaut : 1). */
  window?: number;
  /** Dernier pas déjà consommé : tout code de pas <= est un rejeu. */
  lastUsedStep?: number;
}

export type TotpVerification =
  | { valid: true; step: number; delta: number }
  | { valid: false; reason: 'invalid' | 'replay' };

function safeEqual(a: string, b: string): boolean {
  // Les deux chaînes ont la même longueur par construction (code normalisé et
  // HOTP à nombre fixe de chiffres) ; le Buffer de longueurs égales est requis
  // par timingSafeEqual.
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Normalise la saisie utilisateur : espaces et tirets décoratifs retirés. */
export function normalizeTotpCode(code: unknown): string {
  return String(code ?? '').replace(/[\s-]/g, '');
}

/**
 * Vérifie un code TOTP.
 *
 * Le scan va du delta le plus grand au plus petit afin de retenir le pas le plus
 * récent en cas d'égalité (collision théorique entre deux pas) : c'est celui qui
 * protège le mieux contre un rejeu futur. Un code qui correspond uniquement à un
 * pas déjà consommé rend `reason: 'replay'` — distinct de `invalid`, pour que
 * l'appelant puisse auditer sans jamais journaliser le code lui-même.
 */
export function verifyTotpCode(
  secret: string,
  code: unknown,
  options: VerifyTotpOptions = {},
): TotpVerification {
  const digits = options.digits ?? TOTP_DIGITS;
  const period = options.periodSeconds ?? TOTP_PERIOD_SECONDS;
  const window = options.window ?? 1;
  const normalized = normalizeTotpCode(code);
  if (normalized.length !== digits || !/^\d+$/.test(normalized)) return { valid: false, reason: 'invalid' };

  const currentStep = options.step ?? totpStep(options.nowMs ?? Date.now(), period);
  const lastUsedStep = options.lastUsedStep ?? 0;
  let replayMatch = false;

  for (let delta = window; delta >= -window; delta -= 1) {
    const candidateStep = currentStep + delta;
    if (candidateStep < 0) continue;
    const expected = generateHotp(secret, candidateStep, digits);
    if (!safeEqual(normalized, expected)) continue;
    if (candidateStep <= lastUsedStep) {
      replayMatch = true;
      continue;
    }
    return { valid: true, step: candidateStep, delta };
  }

  return { valid: false, reason: replayMatch ? 'replay' : 'invalid' };
}

/**
 * URI otpauth standard, consommée par les applications d'authentification.
 * Le libellé est composé de l'émetteur et du compte ; les deux sont encodés
 * séparément pour qu'un `:` ou un `@` dans l'email ne casse pas le parsing.
 */
export function buildOtpauthUri(options: {
  secret: string;
  accountName: string;
  issuer: string;
  digits?: number;
  periodSeconds?: number;
}): string {
  const issuer = options.issuer.trim() || 'CRM';
  const accountName = options.accountName.trim();
  if (!accountName) throw new Error('Compte otpauth vide');
  const params = new URLSearchParams({
    secret: options.secret,
    issuer,
    algorithm: TOTP_ALGORITHM,
    digits: String(options.digits ?? TOTP_DIGITS),
    period: String(options.periodSeconds ?? TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?${params.toString()}`;
}
