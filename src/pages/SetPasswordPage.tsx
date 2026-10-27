import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CheckCircle2, KeyRound } from 'lucide-react';
import { api, userFacingErrorMessage, type RecruitmentSetPasswordInfo } from '../lib/api';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import {
  PublicRecruitmentError,
  PublicRecruitmentLoading,
  PublicRecruitmentShell,
} from '../components/recruitment/PublicRecruitmentShell';

const MIN_PASSWORD = 8;

/**
 * Page PUBLIQUE de définition du mot de passe.
 *
 * Dernière étape du parcours : le compte `users` n'existe pas avant la
 * soumission de ce formulaire. Un lien expiré ou déjà utilisé ne crée donc
 * jamais de compte dormant.
 */
export function SetPasswordPage() {
  const { token = '' } = useParams<{ token: string }>();
  const [info, setInfo] = useState<RecruitmentSetPasswordInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!token) {
      setLoadError('Lien invalide ou expiré.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError('');
    api.recruitment.setPasswordInfo(token)
      .then((data) => { if (!cancelled) setInfo(data); })
      .catch((error) => {
        if (!cancelled) setLoadError(userFacingErrorMessage(error, 'Lien invalide ou expiré.'));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [token]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (password.length < MIN_PASSWORD) {
      return setFormError(`Le mot de passe doit contenir au moins ${MIN_PASSWORD} caractères.`);
    }
    if (password !== confirmation) {
      return setFormError('Les deux mots de passe ne correspondent pas.');
    }
    setBusy(true);
    setFormError('');
    try {
      await api.recruitment.setPassword(token, password);
      setDone(true);
      setPassword('');
      setConfirmation('');
    } catch (error) {
      setFormError(userFacingErrorMessage(error, 'Le mot de passe n’a pas pu être enregistré.'));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <PublicRecruitmentLoading />;

  if (loadError) {
    return (
      <PublicRecruitmentShell>
        <PublicRecruitmentError
          title="Lien indisponible"
          message={loadError}
        />
      </PublicRecruitmentShell>
    );
  }

  if (done) {
    return (
      <PublicRecruitmentShell>
        <div className="space-y-4 text-center">
          <CheckCircle2 className="mx-auto h-10 w-10 text-success" aria-hidden="true" />
          <h1 className="font-display text-xl font-semibold tracking-[-0.03em]">Compte activé</h1>
          <p className="text-sm text-muted-foreground">
            Votre mot de passe est enregistré. Vous pouvez maintenant vous connecter avec
            votre email.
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
        Activation
      </span>
      <h1 className="mt-2 font-display text-2xl font-semibold tracking-[-0.03em]">
        Définir mon mot de passe
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {info?.name ? `Bienvenue ${info.name}. ` : ''}
        Choisissez le mot de passe de <span className="font-medium">{info?.emailMasked}</span>.
      </p>

      <div className="mt-4 flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
        <KeyRound className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span>Le lien est personnel, à usage unique et expire dans 24 heures.</span>
      </div>

      <form onSubmit={submit} className="mt-5 space-y-3" noValidate>
        <div>
          <label htmlFor="new-password" className="text-sm font-medium">Mot de passe</label>
          <Input
            id="new-password"
            type="password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); setFormError(''); }}
            placeholder="••••••••"
            autoComplete="new-password"
            minLength={MIN_PASSWORD}
            required
            className="mt-1"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Au moins {MIN_PASSWORD} caractères.
          </p>
        </div>
        <div>
          <label htmlFor="confirm-password" className="text-sm font-medium">Confirmer le mot de passe</label>
          <Input
            id="confirm-password"
            type="password"
            value={confirmation}
            onChange={(e) => { setConfirmation(e.target.value); setFormError(''); }}
            placeholder="••••••••"
            autoComplete="new-password"
            minLength={MIN_PASSWORD}
            required
            className="mt-1"
          />
        </div>

        {formError && (
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {formError}
          </p>
        )}

        <Button type="submit" className="w-full" loading={busy}>
          Activer mon compte
        </Button>
      </form>
    </PublicRecruitmentShell>
  );
}
