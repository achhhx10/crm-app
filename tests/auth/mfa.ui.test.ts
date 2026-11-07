import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MfaChallengeForm,
  RecoveryCodesPanel,
  loginErrorMessage,
  mfaChallengeErrorMessage,
  mfaEnrollmentErrorMessage,
  normalizeMfaCodeInput,
  recoveryCodesText,
} from '../../src/pages/LoginPage';
import {
  mfaEnabledAtLabel,
  mfaSettingsErrorMessage,
  mfaStatusLabel,
} from '../../src/pages/SettingsPage';
import { ApiError, isMfaChallenge, type MfaLoginChallenge } from '../../src/lib/api';

/**
 * W3 — MFA côté interface.
 *
 * Pas de jsdom dans ce projet : on verrouille le contrat avec
 * `renderToStaticMarkup` (formulaires présentationnels) et avec la source des
 * écrans pour les enchaînements qui dépendent du routeur ou du provider
 * (challenge de login, enrôlement imposé, carte Paramètres, action admin).
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');

const loginSource = read('src/pages/LoginPage.tsx');
const authSource = read('src/lib/auth.tsx');
const settingsSource = read('src/pages/SettingsPage.tsx');
const usersSource = read('src/pages/UsersPage.tsx');
const routesSource = read('src/routes/index.tsx');
const apiSource = read('src/lib/api.ts');

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

const CHALLENGE: MfaLoginChallenge = {
  mfaRequired: true,
  enrollmentRequired: false,
  mfaToken: 'ticket-123',
  methods: ['totp', 'recovery'],
  expiresIn: 300,
};

describe('W3 — union LoginResult et challenge', () => {
  it('reconnaît une réponse à jeton comme une session complète', () => {
    expect(isMfaChallenge({ token: 'jwt', user: { id: 1 } as never })).toBe(false);
  });

  it('reconnaît un challenge uniquement quand le ticket est présent', () => {
    expect(isMfaChallenge(CHALLENGE)).toBe(true);
    expect(isMfaChallenge({ ...CHALLENGE, mfaToken: '' })).toBe(false);
    expect(isMfaChallenge({ ...CHALLENGE, mfaRequired: false })).toBe(false);
  });

  it('déclare le challenge et les routes MFA dans le client API', () => {
    expect(apiSource).toContain('export type LoginResult');
    expect(apiSource).toContain('export interface MfaLoginChallenge');
    expect(apiSource).toContain("'/auth/mfa/verify'");
    expect(apiSource).toContain("'/auth/mfa/enroll/start'");
    expect(apiSource).toContain("'/auth/mfa/enroll/confirm'");
    expect(apiSource).toContain("'/auth/mfa/status'");
    expect(apiSource).toContain("'/auth/mfa/disable'");
    expect(apiSource).toContain("'/auth/mfa/recovery-codes/regenerate'");
    expect(apiSource).toContain('`/auth/users/${id}/mfa/reset`');
  });

  it('le provider ne crée une session qu’après le second facteur', () => {
    const loginBody = authSource.slice(
      authSource.indexOf('const login = useCallback'),
      authSource.indexOf('const verifyMfa = useCallback'),
    );
    expect(loginBody).toContain("if (isMfaChallenge(result)) return { kind: 'mfa', challenge: result };");
    expect(loginBody).toContain('applySession(result.token, result.user)');
    // Le challenge sort AVANT l'écriture de session.
    expect(loginBody.indexOf('isMfaChallenge(result)')).toBeLessThan(
      loginBody.indexOf('applySession(result.token'),
    );
    expect(authSource).toContain('completeEnrollment');
    expect(authSource).toContain('establishSecondFactorSession(result.token, result.user)');
  });
});

describe('W3 — saisie des codes', () => {
  it('ne garde que 6 chiffres pour un code TOTP', () => {
    expect(normalizeMfaCodeInput('12 34-56 78', 'totp')).toBe('123456');
    expect(normalizeMfaCodeInput('abc123', 'totp')).toBe('123');
  });

  it('met en majuscules et conserve le tiret d’un code de récupération', () => {
    expect(normalizeMfaCodeInput('abcd-efgh', 'recovery')).toBe('ABCD-EFGH');
    expect(normalizeMfaCodeInput('AB CD EFGH', 'recovery')).toBe('ABCDEFGH');
  });

  it('copie les codes un par ligne', () => {
    expect(recoveryCodesText(['AAAA-1111', 'BBBB-2222'])).toBe('AAAA-1111\nBBBB-2222');
  });
});

describe('W3 — messages du second facteur', () => {
  it('distingue code invalide, code rejoué et ticket expiré', () => {
    expect(
      mfaChallengeErrorMessage(new ApiError(401, 'Code MFA invalide', { code: 'mfa_invalid_code' })),
    ).toContain('Code incorrect');
    expect(
      mfaChallengeErrorMessage(new ApiError(401, 'Déjà utilisé', { code: 'mfa_code_reused' })),
    ).toContain('déjà été utilisé');
    expect(
      mfaChallengeErrorMessage(new ApiError(401, 'Expiré', { code: 'mfa_ticket_invalid' })),
    ).toContain('a expiré');
  });

  it('affiche le délai de verrouillage quand le serveur le donne', () => {
    expect(
      mfaChallengeErrorMessage(new ApiError(429, 'Trop de tentatives', { code: 'mfa_locked' }, 90)),
    ).toContain('2 min');
  });

  it('explique une configuration serveur incomplète', () => {
    expect(
      mfaEnrollmentErrorMessage(new ApiError(503, 'MFA indisponible', { code: 'mfa_unavailable' })),
    ).toContain('configuration serveur incomplète');
    expect(
      mfaEnrollmentErrorMessage(new ApiError(400, 'Expiré', { code: 'mfa_enrollment_expired' })),
    ).toContain('délai d’enrôlement');
  });

  it('ne transforme pas un 401 de login en « session expirée »', () => {
    expect(loginErrorMessage(new ApiError(401, 'Email ou mot de passe incorrect'))).toBe(
      'Email ou mot de passe incorrect.',
    );
  });
});

describe('W3 — rendu SSR du challenge', () => {
  it('rend un champ one-time-code à 6 chiffres et la bascule récupération', () => {
    const html = render(
      React.createElement(MfaChallengeForm, {
        methods: ['totp', 'recovery'],
        method: 'totp',
        code: '',
        error: '',
        busy: false,
        onMethodChange: () => undefined,
        onCodeChange: () => undefined,
        onSubmit: () => undefined,
        onCancel: () => undefined,
      }),
    );

    expect(html).toContain('Code de vérification');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('maxLength="6"');
    expect(html).toContain('Utiliser un code de récupération');
    expect(html).toContain('Vérifier');
    expect(html).toContain('Annuler');
  });

  it('rend le mode récupération sans input numérique', () => {
    const html = render(
      React.createElement(MfaChallengeForm, {
        methods: ['totp', 'recovery'],
        method: 'recovery',
        code: 'ABCD-EFGH',
        error: 'Code incorrect.',
        busy: false,
        onMethodChange: () => undefined,
        onCodeChange: () => undefined,
        onSubmit: () => undefined,
        onCancel: () => undefined,
      }),
    );

    expect(html).toContain('Code de récupération');
    expect(html).toContain('XXXX-XXXX');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('Utiliser mon application d’authentification');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Code incorrect.');
  });

  it('n’expose JAMAIS les codes de récupération sans avertissement une- fois', () => {
    const codes = ['AAAA-1111', 'BBBB-2222', 'CCCC-3333'];
    const html = render(
      React.createElement(RecoveryCodesPanel, {
        codes,
        onContinue: () => undefined,
        onCopy: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="recovery-codes-panel"');
    for (const code of codes) expect(html).toContain(code);
    expect(html).toContain('ne seront plus jamais affichés');
    expect(html).toContain('J’ai noté mes codes');
    expect(html).toContain('Copier les 10 codes');
  });
});

describe('W3 — écran de connexion : challenge et enrôlement imposé', () => {
  it('garde l’habillage et le lien mot de passe oublié', () => {
    expect(loginSource).toContain('<BrandLogo variant="full"');
    expect(loginSource).toContain('Accès sécurisé');
    expect(loginSource).toContain('Demander un accès');
    expect(loginSource).toContain('to="/forgot-password"');
    expect(loginSource).toContain('Mot de passe oublié ?');
  });

  it('branche le challenge et l’enrôlement sur le ticket du login', () => {
    expect(loginSource).toContain("import { useAuth } from '../lib/auth'");
    expect(loginSource).toContain('enrollmentRequired');
    expect(loginSource).toContain('api.auth.mfaEnrollStart(nextChallenge.mfaToken)');
    expect(loginSource).toContain('completeEnrollment({');
    expect(loginSource).toContain('mfaToken: challenge.mfaToken');
    expect(loginSource).toContain('qrDataUrl');
    expect(loginSource).toContain('mfa-secret');
    expect(loginSource).toContain('<RecoveryCodesPanel');
  });

  it('bloque la redirection tant que les codes ne sont pas affichés', () => {
    expect(loginSource).toContain("if (status === 'authenticated' && step !== 'recovery')");
    expect(loginSource).toContain('setStep(\'recovery\');');
    expect(loginSource).toContain('J’ai noté mes codes — continuer');
  });
});

describe('W3 — carte Sécurité (Paramètres)', () => {
  it('libelle l’état MFA sans ambiguïté', () => {
    expect(mfaStatusLabel({ enabled: true, pendingEnrollment: false })).toBe('Activée');
    expect(mfaStatusLabel({ enabled: false, pendingEnrollment: true })).toBe(
      'En attente de confirmation',
    );
    expect(mfaStatusLabel({ enabled: false, pendingEnrollment: false })).toBe('Désactivée');
    expect(mfaStatusLabel(null)).toBe('Inconnu');
  });

  it('formate la date d’activation et ignore une valeur illisible', () => {
    expect(mfaEnabledAtLabel('2026-11-04T10:00:00.000Z')).toContain('2026');
    expect(mfaEnabledAtLabel('pas-une-date')).toBeNull();
    expect(mfaEnabledAtLabel(null)).toBeNull();
  });

  it('traduit le refus de désactivation imposé aux admins', () => {
    expect(
      mfaSettingsErrorMessage(new ApiError(403, 'Refusé', { code: 'mfa_enforced' })),
    ).toContain('imposée aux administrateurs');
  });

  it('rend les actions status / activation / régénération / désactivation', () => {
    expect(settingsSource).toContain('api.auth.mfaStatus()');
    expect(settingsSource).toContain('Activer la double authentification');
    expect(settingsSource).toContain('api.auth.mfaRegenerateRecoveryCodes()');
    expect(settingsSource).toContain('api.auth.mfaDisable(');
    expect(settingsSource).toContain('Régénérer les codes de récupération');
    expect(settingsSource).toContain('settings-recovery-codes');
    expect(settingsSource).toContain('ne seront plus jamais affichés');
    expect(settingsSource).toContain('completeEnrollment({ code: enrollCode })');
    // Trois sections seulement, et plus de « TOTP » dans les libellés.
    expect(settingsSource).toContain('settings-account-heading');
    expect(settingsSource).toContain('settings-security-heading');
    expect(settingsSource).toContain('settings-notifications-heading');
    expect(settingsSource).not.toContain('Double authentification (TOTP)');
    expect(settingsSource).not.toContain('application TOTP compatible');
    expect(settingsSource).toContain('Désactiver la double authentification');
  });
});

describe('W3 — action admin de réinitialisation MFA', () => {
  it('appelle la route dédiée et confirme les conséquences', () => {
    expect(usersSource).toContain('api.auth.resetUserMfa(mfaResetTarget.id)');
    expect(usersSource).toContain('Réinitialiser la double authentification');
    expect(usersSource).toContain('setMfaResetTarget(u)');
    expect(usersSource).toContain('La clé secrète de la double authentification et tous les codes de récupération seront supprimés');
    expect(usersSource).not.toContain('Le secret TOTP');
    expect(usersSource).toContain('Toutes ses sessions seront immédiatement révoquées');
  });
});

describe('W3 — routes publiques', () => {
  it('monte /forgot-password et /reset-password/:token hors PrivateRoute', () => {
    expect(routesSource).toContain("import { ForgotPasswordPage } from '../pages/ForgotPasswordPage'");
    expect(routesSource).toContain("import { ResetPasswordPage } from '../pages/ResetPasswordPage'");
    expect(routesSource).toContain('<Route path="/forgot-password"');
    expect(routesSource).toContain('<Route path="/reset-password/:token"');
    expect(routesSource.indexOf('/reset-password/:token')).toBeLessThan(
      routesSource.indexOf('<Route element={<PrivateRoute />}>'),
    );
  });
});
