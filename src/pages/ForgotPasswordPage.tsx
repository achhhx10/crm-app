import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Mail } from 'lucide-react';
import { ApiError, api, retryAfterLabel, userFacingErrorMessage } from '../lib/api';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { PublicRecruitmentShell } from '../components/recruitment/PublicRecruitmentShell';

/**
 * Copie de succès UNIQUE.
 *
 * Le serveur répond 202 pour un compte actif, inconnu ou désactivé, avec le
 * même corps. L'écran ne doit jamais ajouter « cet email n'existe pas » : ce
 * serait un oracle d'existence de compte, exactement ce que W2 évite.
 */
export const FORGOT_PASSWORD_SUCCESS =
  'Si un compte est associé à cette adresse, un lien de réinitialisation vient d’être envoyé. Pensez à vérifier vos indésirables.';

/**
 * L'adresse est-elle plausible ? Même règle que le serveur (forme seulement) :
 * on évite un aller-retour réseau pour une faute évidente, sans prétendre
 * vérifier l'existence du compte.
 */
export function isValidResetEmail(value: string): boolean {
  const email = value.trim();
  return email.length > 0 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function forgotPasswordErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 400) {
      return 'Saisissez une adresse email valide.';
    }
    if (error.status === 429) {
      return error.retryAfter
        ? `Trop de demandes. Réessayez dans ${retryAfterLabel(error.retryAfter)}.`
        : 'Trop de demandes. Réessayez dans quelques minutes.';
    }
    if (error.status >= 500) {
      return 'Le serveur n’a pas pu traiter la demande. Réessayez dans quelques instants.';
    }
    return error.message || 'La demande n’a pas pu être envoyée.';
  }
  return userFacingErrorMessage(error, 'La demande n’a pas pu être envoyée. Réessayez.');
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!isValidResetEmail(email)) {
      setError('Saisissez une adresse email valide.');
      return;
    }
    setBusy(true);
    try {
      await api.auth.forgotPassword(email.trim().toLowerCase());
      // Succès générique, même si aucun compte n'existe.
      setSent(true);
    } catch (err) {
      setError(forgotPasswordErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <PublicRecruitmentShell>
        <div className="space-y-4 text-center">
          <Mail className="mx-auto h-10 w-10 text-primary" aria-hidden="true" />
          <span className="block text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            Demande envoyée
          </span>
          <h1 className="font-display text-2xl font-semibold tracking-[-0.03em]">
            Vérifiez votre boîte email
          </h1>
          <p className="text-sm text-muted-foreground">{FORGOT_PASSWORD_SUCCESS}</p>
          <p className="text-xs text-muted-foreground">
            Le lien est personnel, à usage unique et expire dans 60 minutes.
          </p>
          <Button asChild className="w-full">
            <Link to="/login">
              <ArrowLeft className="mr-2 h-4 w-4" aria-hidden="true" />
              Retour à la connexion
            </Link>
          </Button>
        </div>
      </PublicRecruitmentShell>
    );
  }

  return (
    <PublicRecruitmentShell>
      <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
        Connexion
      </span>
      <h1 className="mt-2 font-display text-2xl font-semibold tracking-[-0.03em]">
        Mot de passe oublié
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Saisissez l’adresse de votre compte. Nous vous enverrons un lien pour choisir un
        nouveau mot de passe.
      </p>

      <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
        <div>
          <label htmlFor="forgot-email" className="text-sm font-medium">Email</label>
          <Input
            id="forgot-email"
            type="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (error) setError('');
            }}
            placeholder="vous@entreprise.ch"
            autoComplete="email"
            aria-invalid={error ? true : undefined}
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
          Envoyer le lien
        </Button>
      </form>

      <p className="mt-4 text-center text-xs text-muted-foreground">
        <Link to="/login" className="font-medium text-primary underline-offset-4 hover:underline">
          Retour à la connexion
        </Link>
      </p>
    </PublicRecruitmentShell>
  );
}
