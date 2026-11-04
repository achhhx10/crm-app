import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CheckCircle2, KeyRound } from 'lucide-react';
import { ApiError, api, retryAfterLabel, userFacingErrorMessage } from '../lib/api';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import {
  PublicRecruitmentError,
  PublicRecruitmentShell,
} from '../components/recruitment/PublicRecruitmentShell';

export const RESET_PASSWORD_MIN_LENGTH = 8;

/**
 * Validation locale, AVANT l'appel réseau.
 *
 * Le serveur ne consomme le jeton qu'après avoir accepté le mot de passe : une
 * confirmation qui ne correspond pas ne doit donc jamais « brûler » le lien.
 */
export function validateResetPassword(
  password: string,
  confirmation: string,
): string | null {
  if (password.length < RESET_PASSWORD_MIN_LENGTH) {
    return `Le mot de passe doit contenir au moins ${RESET_PASSWORD_MIN_LENGTH} caractères.`;
  }
  if (password !== confirmation) {
    return 'Les deux mots de passe ne correspondent pas.';
  }
  return null;
}

/**
 * Message du lien de réinitialisation.
 *
 * 400 = jeton absent, mal formé, déjà utilisé ou expiré (le serveur renvoie
 * volontairement le même message dans les quatre cas). On ne prétend pas
 * savoir lequel : la seule action utile est d'en redemander un.
 */
export function resetPasswordErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return error.retryAfter
        ? `Trop de tentatives. Réessayez dans ${retryAfterLabel(error.retryAfter)}.`
        : 'Trop de tentatives. Réessayez dans quelques minutes.';
    }
    if (error.status === 400) {
      return 'Ce lien est invalide ou a expiré. Demandez un nouveau lien de réinitialisation.';
    }
    if (error.status >= 500) {
      return 'Le serveur n’a pas pu enregistrer le mot de passe. Réessayez dans quelques instants.';
    }
    return error.message || 'Le mot de passe n’a pas pu être enregistré.';
  }
  return userFacingErrorMessage(error, 'Le mot de passe n’a pas pu être enregistré. Réessayez.');
}

export function ResetPasswordPage() {
  const { token = '' } = useParams<{ token: string }>();
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;

    if (!token) {
      setError('Ce lien est invalide ou a expiré. Demandez un nouveau lien de réinitialisation.');
      return;
    }

    const validation = validateResetPassword(password, confirmation);
    if (validation) {
      setError(validation);
      return;
    }

    setError('');
    setBusy(true);
    try {
      await api.auth.resetPassword(token, password);
      setPassword('');
      setConfirmation('');
      setDone(true);
    } catch (err) {
      setError(resetPasswordErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!token && !done) {
    return (
      <PublicRecruitmentShell>
        <PublicRecruitmentError
          title="Lien incomplet"
          message="Ce lien de réinitialisation est invalide. Demandez-en un nouveau depuis l’écran de connexion."
        />
      </PublicRecruitmentShell>
    );
  }

  if (done) {
    return (
      <PublicRecruitmentShell>
        <div className="space-y-4 text-center">
          <CheckCircle2 className="mx-auto h-10 w-10 text-success" aria-hidden="true" />
          <span className="block text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            Sécurité
          </span>
          <h1 className="font-display text-2xl font-semibold tracking-[-0.03em]">
            Mot de passe modifié
          </h1>
          <p className="text-sm text-muted-foreground">
            Votre nouveau mot de passe est actif. Toutes les sessions ouvertes avec
            l’ancien mot de passe ont été déconnectées.
          </p>
          <Button asChild className="w-full">
            <Link to="/login">Se connecter</Link>
          </Button>
        </div>
      </PublicRecruitmentShell>
    );
  }

  return (
    <PublicRecruitmentShell>
      <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
        Sécurité
      </span>
      <h1 className="mt-2 font-display text-2xl font-semibold tracking-[-0.03em]">
        Choisir un nouveau mot de passe
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Le lien est personnel, à usage unique et expire dans 60 minutes.
      </p>

      <div className="mt-4 flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
        <KeyRound className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span>Choisissez un mot de passe que vous n’utilisez nulle part ailleurs.</span>
      </div>

      <form onSubmit={submit} className="mt-5 space-y-3" noValidate>
        <div>
          <label htmlFor="reset-password" className="text-sm font-medium">
            Nouveau mot de passe
          </label>
          <Input
            id="reset-password"
            type="password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (error) setError('');
            }}
            placeholder="••••••••"
            autoComplete="new-password"
            minLength={RESET_PASSWORD_MIN_LENGTH}
            required
            className="mt-1"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Au moins {RESET_PASSWORD_MIN_LENGTH} caractères.
          </p>
        </div>
        <div>
          <label htmlFor="reset-password-confirm" className="text-sm font-medium">
            Confirmer le mot de passe
          </label>
          <Input
            id="reset-password-confirm"
            type="password"
            value={confirmation}
            onChange={(event) => {
              setConfirmation(event.target.value);
              if (error) setError('');
            }}
            placeholder="••••••••"
            autoComplete="new-password"
            minLength={RESET_PASSWORD_MIN_LENGTH}
            required
            className="mt-1"
          />
        </div>

        {error && (
          <p
            role="alert"
            aria-live="polite"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </p>
        )}

        <Button type="submit" className="w-full" loading={busy}>
          Enregistrer le nouveau mot de passe
        </Button>
      </form>

      <p className="mt-4 text-center text-xs text-muted-foreground">
        <Link to="/forgot-password" className="font-medium text-primary underline-offset-4 hover:underline">
          Demander un nouveau lien
        </Link>
      </p>
    </PublicRecruitmentShell>
  );
}
