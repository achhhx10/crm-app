import React, { useCallback, useEffect, useState } from 'react';
import { api, ApiError, isTimeoutError } from '../lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { ErrorState } from '../components/ui/error-state';
import { RoleBadge } from '../components/ui/status-badges';
import { User, KeyRound } from 'lucide-react';
import { useToast } from '../components/ui/toast';

/* ------------------------------------------------------------------ *
 * Erreurs — contrats purs, testables sans DOM
 * ------------------------------------------------------------------ */

export function settingsLoadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return 'Trop de requêtes : patientez quelques secondes avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur a rencontré une erreur. Votre profil n’a pas été modifié.';
    }
    const serverMessage = typeof error.payload?.error === 'string' ? error.payload.error : '';
    return serverMessage || `Le chargement du profil a échoué (HTTP ${error.status}).`;
  }
  if (isTimeoutError(error)) {
    return 'Le serveur n’a pas répondu à temps. Vérifiez votre connexion puis réessayez.';
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.';
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Le chargement du profil a échoué.';
}

export type SettingsViewState = 'loading' | 'error' | 'ready';

/**
 * Sans profil chargé, on n'affiche PAS le formulaire : un champ « Nom » vide
 * suivi d'un « Enregistrer » écraserait le vrai nom par une chaîne vide. Le
 * formulaire n'apparaît que lorsque la valeur affichée vient du serveur.
 */
export function settingsViewState(
  loading: boolean,
  hasProfile: boolean,
  error: string | null,
): SettingsViewState {
  if (hasProfile) return 'ready';
  if (error) return 'error';
  if (loading) return 'loading';
  return 'error';
}

export function settingsUpdatedLabel(timestamp: number | null): string | null {
  if (!timestamp) return null;
  try {
    return new Date(timestamp).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return null;
  }
}

export function SettingsPage() {
  const { toast } = useToast();
  const [me, setMe] = useState<{ id: number; name: string; email: string; role: string } | null>(null);
  const [name, setName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nameError, setNameError] = useState('');
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdError, setPwdError] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const data: any = await api.auth.me();
      setMe(data);
      setName(data.name || '');
      setLoadError(null);
      setLastLoadedAt(Date.now());
    } catch (error) {
      // Un rafraîchissement raté conserve le profil déjà affiché ; sans profil,
      // l'écran montre l'erreur au lieu d'un formulaire vide.
      setLoadError(settingsLoadErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const syncStoredUser = (patch: Partial<{ name: string; email: string; role: string }>) => {
    try {
      const stored = JSON.parse(localStorage.getItem('crm_user') || '{}');
      localStorage.setItem('crm_user', JSON.stringify({ ...stored, ...patch }));
    } catch {
      /* stored profile is cosmetic */
    }
  };

  const saveName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!me) return;
    const trimmed = name.trim();
    setNameError('');
    if (!trimmed) {
      setNameError('Le nom affiché ne peut pas être vide.');
      return;
    }
    setSavingName(true);
    try {
      const updated = await api.auth.updateMe({ name: trimmed });
      setMe((prev: any) => ({ ...prev, name: updated.name }));
      setName(updated.name || trimmed);
      syncStoredUser({ name: updated.name });
      toast('Profil mis à jour', 'success');
    } catch (err: any) {
      setNameError(err?.message || 'Erreur lors de la mise à jour');
    } finally {
      setSavingName(false);
    }
  };

  const savePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError('');
    if (newPassword.length < 8) {
      setPwdError('Le nouveau mot de passe doit contenir au moins 8 caractères');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('Les deux mots de passe ne correspondent pas');
      return;
    }
    setSavingPwd(true);
    try {
      await api.auth.updateMe({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast('Mot de passe modifié', 'success');
    } catch (err: any) {
      setPwdError(err?.message || 'Erreur lors du changement de mot de passe');
    } finally {
      setSavingPwd(false);
    }
  };

  const viewState = settingsViewState(loading, Boolean(me), loadError);
  const updatedAt = settingsUpdatedLabel(lastLoadedAt);

  if (viewState === 'loading') {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-muted-foreground">Chargement...</p>
      </div>
    );
  }

  // Profil indisponible : on ne rend AUCUN formulaire éditable. Le nom serait
  // vide et « Enregistrer » écraserait la vraie valeur.
  if (viewState === 'error' || !me) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Mon compte</h1>
          <p className="text-sm text-muted-foreground">Modifiez votre profil et votre mot de passe.</p>
        </div>
        <ErrorState
          title="Impossible de charger votre profil"
          description={`${loadError ?? 'Le profil n’a pas pu être chargé.'}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          } Le formulaire est désactivé tant que vos valeurs ne sont pas connues.`}
          onRetry={() => void loadProfile()}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Mon compte</h1>
        <p className="text-sm text-muted-foreground">Modifiez votre profil et votre mot de passe.</p>
      </div>

      {loadError && (
        <ErrorState
          variant="inline"
          title="Impossible d’actualiser votre profil"
          description={`${loadError}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          }`}
          onRetry={() => void loadProfile()}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-medium">
            <User className="h-4 w-4 text-primary" /> Profil
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground shrink-0">Email:</span>
              <span className="font-medium truncate">{me.email}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground shrink-0">Rôle:</span>
              <RoleBadge role={me.role} />
            </div>
          </div>
          <form onSubmit={saveName} className="max-w-md space-y-3">
            <div>
              <label htmlFor="settings-name" className="text-sm font-medium">Nom affiché</label>
              <Input
                id="settings-name"
                value={name}
                onChange={e => setName(e.target.value)}
                required
                className="mt-1"
                placeholder="Votre nom"
              />
            </div>
            <div className="flex justify-end">
              <Button type="submit" disabled={savingName || name.trim() === me.name || !name.trim()}>
                {savingName ? 'Enregistrement…' : 'Enregistrer'}
              </Button>
            </div>
            {nameError && <p role="alert" className="text-sm text-destructive">{nameError}</p>}
          </form>
          <p className="text-xs text-muted-foreground">
            Votre email est votre identifiant de connexion — seul un administrateur peut le modifier.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-medium">
            <KeyRound className="h-4 w-4 text-primary" /> Mot de passe
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={savePassword} className="max-w-md space-y-3">
            <div>
              <label htmlFor="settings-pwd-current" className="text-sm font-medium">Mot de passe actuel</label>
              <Input
                id="settings-pwd-current"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={e => setCurrentPassword(e.target.value)}
                required
                className="mt-1"
              />
            </div>
            <div>
              <label htmlFor="settings-pwd-new" className="text-sm font-medium">Nouveau mot de passe (8 caractères min.)</label>
              <Input
                id="settings-pwd-new"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={e => setNewPassword(e.target.value)}
                required
                minLength={8}
                className="mt-1"
              />
            </div>
            <div>
              <label htmlFor="settings-pwd-confirm" className="text-sm font-medium">Confirmer le nouveau mot de passe</label>
              <Input
                id="settings-pwd-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={e => setConfirmPassword(e.target.value)}
                required
                minLength={8}
                className="mt-1"
              />
            </div>
            {pwdError && <p className="text-sm text-destructive">{pwdError}</p>}
            <div className="flex justify-end">
              <Button type="submit" disabled={savingPwd}>
                {savingPwd ? 'Enregistrement…' : 'Changer le mot de passe'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
