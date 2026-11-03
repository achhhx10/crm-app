import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  generateHotp,
  generateTotpCode,
  generateTotpSecret,
  normalizeTotpCode,
  TOTP_PERIOD_SECONDS,
  totpStep,
  verifyTotpCode,
} from '../../server/utils/totp.js';

/**
 * Vecteurs de référence RFC 6238 (HMAC-SHA1) — secret ASCII
 * « 12345678901234567890 », tronqué à 8 chiffres. Notre produit émet 6
 * chiffres : les 6 derniers d'un vecteur 8 chiffres sont exactement le code
 * attendu, puisque la troncature dynamique ne change que le modulus final.
 */
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
const RFC_VECTORS: Array<{ unixSeconds: number; digits8: string }> = [
  { unixSeconds: 59, digits8: '94287082' },
  { unixSeconds: 1111111109, digits8: '07081804' },
  { unixSeconds: 1111111111, digits8: '14050471' },
  { unixSeconds: 1234567890, digits8: '89005924' },
  { unixSeconds: 2000000000, digits8: '69279037' },
  { unixSeconds: 20000000000, digits8: '65353130' },
];

describe('TOTP — RFC 6238', () => {
  it.each(RFC_VECTORS)('produit le code de référence à T=$unixSeconds', ({ unixSeconds, digits8 }) => {
    const step = Math.floor(unixSeconds / TOTP_PERIOD_SECONDS);
    expect(generateTotpCode(RFC_SECRET, { step, digits: 8 })).toBe(digits8);
    expect(generateHotp(RFC_SECRET, step, 8)).toBe(digits8);
  });

  it('produit 6 chiffres (profil produit) = les 6 derniers du vecteur', () => {
    for (const { unixSeconds, digits8 } of RFC_VECTORS) {
      const step = Math.floor(unixSeconds / TOTP_PERIOD_SECONDS);
      expect(generateTotpCode(RFC_SECRET, { step, digits: 6 })).toBe(digits8.slice(-6));
    }
  });

  it('décode le secret ASCII de référence en base32', () => {
    expect(base32Decode(RFC_SECRET).toString('ascii')).toBe('12345678901234567890');
  });
});

describe('TOTP — base32', () => {
  it('encode sans padding et décode avec ou sans padding', () => {
    expect(base32Encode(Buffer.from('foo', 'ascii'))).toBe('MZXW6');
    expect(base32Decode('MZXW6').toString('ascii')).toBe('foo');
    expect(base32Decode('MZXW6===').toString('ascii')).toBe('foo');
    expect(base32Decode('mzxw6').toString('ascii')).toBe('foo');
  });

  it('refuse un secret vide ou hors alphabet', () => {
    expect(() => base32Decode('')).toThrow();
    expect(() => base32Decode('ABC!')).toThrow();
  });

  it('génère un secret de 160 bits en majuscules sans padding', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(secret);
  });
});

describe('TOTP — vérification', () => {
  const secret = generateTotpSecret();
  const step = 123456;

  it('accepte le pas courant et la fenêtre ±1', () => {
    expect(verifyTotpCode(secret, generateTotpCode(secret, { step }), { step })).toMatchObject({
      valid: true,
      step,
      delta: 0,
    });
    expect(
      verifyTotpCode(secret, generateTotpCode(secret, { step: step - 1 }), { step }),
    ).toMatchObject({ valid: true, step: step - 1, delta: -1 });
    expect(
      verifyTotpCode(secret, generateTotpCode(secret, { step: step + 1 }), { step }),
    ).toMatchObject({ valid: true, step: step + 1, delta: 1 });
  });

  it('refuse hors fenêtre et code mal formé', () => {
    expect(verifyTotpCode(secret, generateTotpCode(secret, { step: step + 2 }), { step })).toEqual({
      valid: false,
      reason: 'invalid',
    });
    expect(verifyTotpCode(secret, '12345', { step })).toEqual({ valid: false, reason: 'invalid' });
    expect(verifyTotpCode(secret, 'abcdef', { step })).toEqual({ valid: false, reason: 'invalid' });
    expect(verifyTotpCode(secret, '', { step })).toEqual({ valid: false, reason: 'invalid' });
  });

  it('refuse le rejeu d’un pas déjà consommé', () => {
    const code = generateTotpCode(secret, { step });
    expect(verifyTotpCode(secret, code, { step, lastUsedStep: step })).toEqual({
      valid: false,
      reason: 'replay',
    });
    // Un code du pas suivant reste accepté : l'anti-rejeu ne bloque pas l'avenir.
    expect(
      verifyTotpCode(secret, generateTotpCode(secret, { step: step + 1 }), { step, lastUsedStep: step }),
    ).toMatchObject({ valid: true, step: step + 1 });
  });

  it('normalise espaces et tirets de la saisie', () => {
    const code = generateTotpCode(secret, { step });
    const decorated = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect(normalizeTotpCode(decorated)).toBe(code);
    expect(verifyTotpCode(secret, decorated, { step })).toMatchObject({ valid: true, step });
  });

  it('calcule le pas courant à partir de l’horodatage', () => {
    expect(totpStep(59_000)).toBe(1);
    expect(totpStep(60_000)).toBe(2);
    expect(totpStep()).toBe(Math.floor(Date.now() / 1000 / 30));
  });
});

describe('TOTP — otpauth', () => {
  it('construit une URI standard lisible par les authentificateurs', () => {
    const uri = buildOtpauthUri({
      secret: 'JBSWY3DPEHPK3PXP',
      accountName: 'admin@exemple.test',
      issuer: 'CRM Test',
    });
    expect(uri.startsWith('otpauth://totp/CRM%20Test:admin%40exemple.test?')).toBe(true);
    const parsed = new URL(uri);
    expect(parsed.protocol).toBe('otpauth:');
    expect(parsed.searchParams.get('secret')).toBe('JBSWY3DPEHPK3PXP');
    expect(parsed.searchParams.get('issuer')).toBe('CRM Test');
    expect(parsed.searchParams.get('algorithm')).toBe('SHA1');
    expect(parsed.searchParams.get('digits')).toBe('6');
    expect(parsed.searchParams.get('period')).toBe('30');
  });

  it('refuse un compte vide', () => {
    expect(() =>
      buildOtpauthUri({ secret: 'JBSWY3DPEHPK3PXP', accountName: '   ', issuer: 'CRM' }),
    ).toThrow();
  });
});
