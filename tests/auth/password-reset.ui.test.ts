import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  FORGOT_PASSWORD_SUCCESS,
  ForgotPasswordPage,
  forgotPasswordErrorMessage,
  isValidResetEmail,
} from '../../src/pages/ForgotPasswordPage';
import {
  ResetPasswordPage,
  resetPasswordErrorMessage,
  validateResetPassword,
} from '../../src/pages/ResetPasswordPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * W3 — mot de passe oublié et réinitialisation, côté interface.
 *
 * Le rendu se fait en SSR (`renderToStaticMarkup`) : le projet n'embarque pas
 * jsdom. On verrouille les formulaires publics, leurs messages d'erreur et les
 * contrats de source (routes publiques, appels API, absence d'oracle
 * d'existence de compte).
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');

const forgotSource = read('src/pages/ForgotPasswordPage.tsx');
const resetSource = read('src/pages/ResetPasswordPage.tsx');
const loginSource = read('src/pages/LoginPage.tsx');
const routesSource = read('src/routes/index.tsx');
const apiSource = read('src/lib/api.ts');

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

const renderForgot = () =>
  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/forgot-password'] },
      React.createElement(ForgotPasswordPage),
    ),
  );

const renderReset = (path = '/reset-password/jeton-test') =>
  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: [path] },
      React.createElement(
        Routes,
        null,
        React.createElement(Route, {
          path: '/reset-password/:token',
          element: React.createElement(ResetPasswordPage),
        }),
      ),
    ),
  );

describe('W3 — formulaire mot de passe oublié', () => {
  it('valide la forme de l’email sans prétendre vérifier le compte', () => {
    expect(isValidResetEmail('vous@entreprise.ch')).toBe(true);
    expect(isValidResetEmail('  vous@entreprise.ch  ')).toBe(true);
    expect(isValidResetEmail('pas-un-email')).toBe(false);
    expect(isValidResetEmail('')).toBe(false);
    expect(isValidResetEmail(`${'a'.repeat(250)}@x.ch`)).toBe(false);
  });

  it('rend le formulaire public avec le retour connexion', () => {
    const html = renderForgot();
    expect(html).toContain('Mot de passe oublié');
    expect(html).toContain('Envoyer le lien');
    expect(html).toContain('autoComplete="email"');
    expect(html).toContain('Retour à la connexion');
    expect(html).toContain('href="/login"');
    // L'habillage public (logo) est celui des liens envoyés par email.
    expect(html).toContain('aigency-logo-anime');
  });

  it('affiche toujours un succès générique, jamais l’existence du compte', () => {
    expect(FORGOT_PASSWORD_SUCCESS).toContain('Si un compte est associé');
    expect(FORGOT_PASSWORD_SUCCESS).not.toContain('n’existe pas');
    expect(FORGOT_PASSWORD_SUCCESS).not.toContain('introuvable');
  });

  it('traduit 400, 429 et les pannes réseau', () => {
    expect(forgotPasswordErrorMessage(new ApiError(400, 'Email invalide'))).toContain(
      'adresse email valide',
    );
    expect(
      forgotPasswordErrorMessage(new ApiError(429, 'Trop de demandes', null, 90)),
    ).toContain('2 min');
    expect(forgotPasswordErrorMessage(new ApiTimeoutError(15_000))).toContain(
      'trop de temps',
    );
  });
});

describe('W3 — page de réinitialisation', () => {
  it('refuse un mot de passe trop court ou une confirmation différente', () => {
    expect(validateResetPassword('court', 'court')).toContain('au moins 8 caractères');
    expect(validateResetPassword('mot-de-passe-solide', 'autre-chose')).toContain(
      'ne correspondent pas',
    );
    expect(validateResetPassword('mot-de-passe-solide', 'mot-de-passe-solide')).toBeNull();
  });

  it('rend les deux champs, l’expiration et la confirmation', () => {
    const html = renderReset();
    expect(html).toContain('Choisir un nouveau mot de passe');
    expect(html).toContain('Nouveau mot de passe');
    expect(html).toContain('Confirmer le mot de passe');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('60 minutes');
    expect(html).toContain('Enregistrer le nouveau mot de passe');
    expect(html).toContain('Demander un nouveau lien');
    expect(html).toContain('href="/forgot-password"');
  });

  it('rend un lien incomplet sans formulaire', () => {
    const html = render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/reset-password'] },
        React.createElement(ResetPasswordPage),
      ),
    );
    expect(html).toContain('Lien incomplet');
    expect(html).toContain('Demandez-en un nouveau');
    expect(html).not.toContain('Enregistrer le nouveau mot de passe');
  });

  it('ne divulgue pas si le jeton existe, est expiré ou déjà utilisé', () => {
    const message = resetPasswordErrorMessage(
      new ApiError(400, 'Lien de réinitialisation invalide ou expiré'),
    );
    expect(message).toBe(
      'Ce lien est invalide ou a expiré. Demandez un nouveau lien de réinitialisation.',
    );
    expect(message).not.toContain('déjà utilisé');
  });

  it('respecte le délai de réessai du serveur', () => {
    expect(
      resetPasswordErrorMessage(new ApiError(429, 'Trop de tentatives', null, 120)),
    ).toContain('2 min');
  });
});

describe('W3 — contrats de source et routes publiques', () => {
  it('le login renvoie vers /forgot-password', () => {
    expect(loginSource).toContain('to="/forgot-password"');
  });

  it('les pages publiques appellent les endpoints W2', () => {
    expect(apiSource).toContain("'/auth/password/forgot'");
    expect(apiSource).toContain("'/auth/password/reset'");
    expect(apiSource).toContain('forgotPassword: (email: string)');
    expect(apiSource).toContain('resetPassword: (token: string, password: string)');
    expect(forgotSource).toContain('api.auth.forgotPassword(email.trim().toLowerCase())');
    expect(resetSource).toContain('api.auth.resetPassword(token, password)');
  });

  it('les deux routes sont publiques, avant la garde PrivateRoute', () => {
    expect(routesSource).toContain('<Route path="/forgot-password"');
    expect(routesSource).toContain('<Route path="/reset-password/:token"');
    expect(routesSource.indexOf('/forgot-password')).toBeLessThan(
      routesSource.indexOf('<Route element={<PrivateRoute />}>'),
    );
    expect(routesSource.indexOf('/reset-password/:token')).toBeLessThan(
      routesSource.indexOf('<Route element={<PrivateRoute />}>'),
    );
  });

  it('ne consomme pas le jeton pour une erreur de confirmation', () => {
    // La validation est locale et retourne AVANT l'appel `api.auth.resetPassword`.
    const submit = resetSource.slice(
      resetSource.indexOf('const submit = async'),
      resetSource.indexOf('if (!token && !done)'),
    );
    expect(submit.indexOf('validateResetPassword(password, confirmation)')).toBeLessThan(
      submit.indexOf('api.auth.resetPassword(token, password)'),
    );
  });
});
