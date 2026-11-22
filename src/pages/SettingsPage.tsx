import React, { useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  isTimeoutError,
  retryAfterLabel,
  userFacingErrorMessage,
  type ChatNotifyLevel,
  type MfaEnrollmentStart,
  type MfaStatus,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { ErrorState } from '../components/ui/error-state';
import { Skeleton } from '../components/ui/skeleton';
import { RoleBadge } from '../components/ui/status-badges';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import {
  AlertTriangle,
  Bell,
  Check,
  Copy,
  KeyRound,
  QrCode,
  ShieldCheck,
  ShieldOff,
  User,
} from 'lucide-react';
import { useToast } from '../components/ui/toast';
import { AppearanceSection } from '../components/settings/appearance-section';
import { OnboardingSummary } from '../components/onboarding/OnboardingSummary';
import { OnboardingTeamCard } from '../components/onboarding/OnboardingTeamCard';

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

/* ------------------------------------------------------------------ *
 * Notifications chat — défaut global (Lot 4b)
 * ------------------------------------------------------------------ */

/**
 * Les trois niveaux proposés, dans l'ordre du sélecteur.
 *
 * Le libellé reste volontairement court (« Toutes » / « Mentions » /
 * « Aucune ») : la description sous le champ explique la conséquence du choix
 * courant sans imposer une phrase par option dans la liste native.
 */
export const CHAT_NOTIFY_DEFAULT_OPTIONS: ReadonlyArray<{
  value: ChatNotifyLevel;
  label: string;
  description: string;
}> = [
  {
    value: 'all',
    label: 'Toutes',
    description: 'Recevoir chaque nouveau message des canaux qui suivent ce défaut.',
  },
  {
    value: 'mentions',
    label: 'Mentions',
    description: 'N’être notifié que lorsque quelqu’un vous mentionne.',
  },
  {
    value: 'none',
    label: 'Aucune',
    description: 'Aucune notification ; les messages restent consultables dans la messagerie.',
  },
];

/**
 * Copie d'aide du réglage global.
 *
 * Deux vérités à ne pas perdre : (1) un choix par canal est prioritaire, donc
 * modifier ce défaut ne réécrit aucune personnalisation ; (2) le produit
 * n'envoie aujourd'hui que les notifications de mention, « Toutes » et
 * « Mentions » sont donc équivalentes en pratique. Le texte le dit plutôt que
 * de laisser croire à une différence qui n'existe pas encore.
 */
export const CHAT_NOTIFY_DEFAULT_HELP =
  'Ce réglage s’applique aux canaux qui n’ont pas de préférence personnalisée. Un choix explicite sur un canal (Toutes, Mentions ou Aucune) reste prioritaire. Aujourd’hui, seules les notifications de mention sont envoyées : « Toutes » et « Mentions » ont donc le même effet immédiat.';

/**
 * Normalise la valeur renvoyée par `/auth/me`.
 *
 * Les sessions antérieures à la migration n'ont pas le champ : le repli est
 * `all`, comme côté serveur. Une valeur inconnue ne doit jamais casser le
 * sélecteur ni être renvoyée telle quelle au serveur.
 */
export function normalizeChatNotifyDefault(value: unknown): ChatNotifyLevel {
  if (value === 'mentions' || value === 'none') return value;
  return 'all';
}

/** Message d'erreur du PUT /me/preferences, distinct du chargement du profil. */
export function settingsChatNotifyErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 400) {
      return 'Valeur de notification invalide. Choisissez Toutes, Mentions ou Aucune.';
    }
    if (error.status === 429) {
      return 'Trop de requêtes : patientez quelques secondes avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur a rencontré une erreur. Votre préférence n’a pas été modifiée.';
    }
    const serverMessage = typeof error.payload?.error === 'string' ? error.payload.error : '';
    return serverMessage || `L’enregistrement de la préférence a échoué (HTTP ${error.status}).`;
  }
  if (isTimeoutError(error)) {
    return 'Le serveur n’a pas répondu à temps. Votre préférence n’a pas été modifiée.';
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Votre préférence n’a pas été modifiée.';
  }
  return error instanceof Error && error.message
    ? error.message
    : 'L’enregistrement de la préférence a échoué.';
}

/* ------------------------------------------------------------------ *
 * MFA — libellés et erreurs (testables sans DOM)
 * ------------------------------------------------------------------ */

/** Libellé court de l'état MFA, utilisé par la carte Sécurité. */
export function mfaStatusLabel(status: Pick<MfaStatus, 'enabled' | 'pendingEnrollment'> | null): string {
  if (!status) return 'Inconnu';
  if (status.enabled) return 'Activée';
  if (status.pendingEnrollment) return 'En attente de confirmation';
  return 'Désactivée';
}

/** Date lisible de l'activation, ou null si absente/illisible. */
export function mfaEnabledAtLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleDateString('fr-CH', { day: '2-digit', month: 'long', year: 'numeric' });
  } catch {
    return null;
  }
}

/** Message de chargement/état de la double authentification. */
export function mfaSettingsErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return error.retryAfter
        ? `Trop de requêtes : patientez ${retryAfterLabel(error.retryAfter)} avant de réessayer.`
        : 'Trop de requêtes : patientez quelques instants avant de réessayer.';
    }
    if (error.code === 'mfa_enforced') {
      return 'La double authentification est imposée aux administrateurs : elle ne peut pas être désactivée.';
    }
    if (error.code === 'mfa_invalid_code') {
      return 'Code de double authentification incorrect. Vérifiez les 6 chiffres de votre application.';
    }
    if (error.code === 'mfa_invalid_password') {
      return 'Mot de passe incorrect.';
    }
    if (error.code === 'mfa_already_enabled') {
      return 'La double authentification est déjà activée.';
    }
    if (error.code === 'mfa_not_enabled') {
      return 'La double authentification n’est pas activée sur ce compte.';
    }
    if (error.code === 'mfa_unavailable' || error.status === 503) {
      return 'La double authentification est momentanément indisponible (configuration serveur incomplète).';
    }
    if (error.code === 'mfa_enrollment_expired') {
      return 'Le délai d’enrôlement est écoulé. Recommencez l’activation.';
    }
    return error.message || 'L’opération de double authentification a échoué.';
  }
  return userFacingErrorMessage(error, 'L’opération de double authentification a échoué. Réessayez.');
}

export function SettingsPage() {
  const { toast } = useToast();
  const { completeEnrollment } = useAuth();
  const [me, setMe] = useState<{
    id: number;
    name: string;
    email: string;
    role: string;
    chatNotifyDefault?: ChatNotifyLevel;
  } | null>(null);
  const [name, setName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nameError, setNameError] = useState('');
  const [nameSaved, setNameSaved] = useState(false);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdError, setPwdError] = useState('');
  const [pwdSaved, setPwdSaved] = useState(false);
  const [savingPwd, setSavingPwd] = useState(false);

  // Défaut global de notifications chat : chargé depuis `/auth/me`, enregistré
  // par `PUT /me/preferences`. Ne touche jamais aux préférences par canal.
  const [chatNotifyDefault, setChatNotifyDefault] = useState<ChatNotifyLevel>('all');
  const [savingNotify, setSavingNotify] = useState(false);
  const [notifyError, setNotifyError] = useState('');
  const [notifySaved, setNotifySaved] = useState(false);

  // --- Double authentification (MFA) ------------------------------------
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);
  const [mfaLoading, setMfaLoading] = useState(true);
  const [mfaLoadError, setMfaLoadError] = useState('');
  const [mfaActionError, setMfaActionError] = useState('');
  const [mfaSuccess, setMfaSuccess] = useState('');

  const [enrollOpen, setEnrollOpen] = useState(false);
  const [enrollStarting, setEnrollStarting] = useState(false);
  const [enrollStart, setEnrollStart] = useState<MfaEnrollmentStart | null>(null);
  const [enrollCode, setEnrollCode] = useState('');
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [disableOpen, setDisableOpen] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableError, setDisableError] = useState('');

  const [regenOpen, setRegenOpen] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [regenError, setRegenError] = useState('');

  /** Codes affichés UNE fois (enrôlement ou régénération). */
  const [issuedCodes, setIssuedCodes] = useState<string[]>([]);
  const [issuedCodesOrigin, setIssuedCodesOrigin] = useState('');
  const [copiedCodes, setCopiedCodes] = useState(false);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const data: any = await api.auth.me();
      setMe(data);
      setName(data.name || '');
      setChatNotifyDefault(normalizeChatNotifyDefault(data.chatNotifyDefault));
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

  const loadMfa = useCallback(async () => {
    setMfaLoading(true);
    try {
      const status = await api.auth.mfaStatus();
      setMfaStatus(status);
      setMfaLoadError('');
    } catch (error) {
      // La carte Sécurité montre son propre échec : une panne MFA ne doit pas
      // empêcher de modifier son nom ou son mot de passe.
      setMfaLoadError(mfaSettingsErrorMessage(error));
    } finally {
      setMfaLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMfa();
  }, [loadMfa]);

  const syncStoredUser = (
    patch: Partial<{ name: string; email: string; role: string; chatNotifyDefault: ChatNotifyLevel }>,
  ) => {
    try {
      const stored = JSON.parse(localStorage.getItem('crm_user') || '{}');
      localStorage.setItem('crm_user', JSON.stringify({ ...stored, ...patch }));
    } catch {
      /* stored profile is cosmetic */
    }
  };

  /**
   * Enregistre le défaut global. Optimiste : le sélecteur suit immédiatement le
   * geste, puis revient à la valeur précédente si le serveur refuse. Aucun
   * `userId` n'est envoyé — la route est strictement personnelle.
   */
  const changeChatNotifyDefault = async (value: ChatNotifyLevel) => {
    if (savingNotify || value === chatNotifyDefault) return;
    const previous = chatNotifyDefault;
    setChatNotifyDefault(value);
    setNotifyError('');
    setNotifySaved(false);
    setSavingNotify(true);
    try {
      const updated = await api.me.updatePreferences({ chatNotifyDefault: value });
      const saved = normalizeChatNotifyDefault(updated.chatNotifyDefault);
      setChatNotifyDefault(saved);
      setNotifySaved(true);
      syncStoredUser({ chatNotifyDefault: saved });
      toast('Préférence de notifications enregistrée', 'success');
    } catch (error) {
      setChatNotifyDefault(previous);
      setNotifySaved(false);
      setNotifyError(settingsChatNotifyErrorMessage(error));
    } finally {
      setSavingNotify(false);
    }
  };

  const saveName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!me) return;
    const trimmed = name.trim();
    setNameError('');
    setNameSaved(false);
    if (!trimmed) {
      setNameError('Le nom affiché ne peut pas être vide.');
      return;
    }
    setSavingName(true);
    try {
      const updated = await api.auth.updateMe({ name: trimmed });
      setMe((prev: any) => ({ ...prev, name: updated.name }));
      setName(updated.name || trimmed);
      setNameSaved(true);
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
    setPwdSaved(false);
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
      setPwdSaved(true);
      toast('Mot de passe modifié', 'success');
    } catch (err: any) {
      setPwdError(err?.message || 'Erreur lors du changement de mot de passe');
    } finally {
      setSavingPwd(false);
    }
  };

  // --- Double authentification (MFA) ------------------------------------
  const openEnrollment = async () => {
    setMfaActionError('');
    setMfaSuccess('');
    setEnrollOpen(true);
    setEnrollStart(null);
    setEnrollCode('');
    setCopiedSecret(false);
    setEnrollStarting(true);
    try {
      setEnrollStart(await api.auth.mfaEnrollStart());
    } catch (error) {
      setEnrollOpen(false);
      setMfaActionError(mfaSettingsErrorMessage(error));
    } finally {
      setEnrollStarting(false);
    }
  };

  const confirmEnrollment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (enrollBusy) return;
    if (enrollCode.replace(/\D/g, '').length !== 6) {
      setMfaActionError('Le code doit contenir 6 chiffres.');
      return;
    }
    setEnrollBusy(true);
    setMfaActionError('');
    try {
      const result = await completeEnrollment({ code: enrollCode });
      setEnrollOpen(false);
      setIssuedCodes(result.recoveryCodes);
      setIssuedCodesOrigin('Codes de récupération de la double authentification');
      setCopiedCodes(false);
      await loadMfa();
      setMfaSuccess('Double authentification activée.');
      toast('Double authentification activée', 'success');
    } catch (error) {
      setMfaActionError(mfaSettingsErrorMessage(error));
    } finally {
      setEnrollBusy(false);
    }
  };

  const copyEnrollmentSecret = async () => {
    if (!enrollStart) return;
    try {
      await navigator.clipboard.writeText(enrollStart.secret);
      setCopiedSecret(true);
    } catch {
      setMfaActionError('Copie impossible — sélectionnez la clé à la main.');
    }
  };

  const submitDisable = async (event: React.FormEvent) => {
    event.preventDefault();
    if (disableBusy) return;
    const code = disableCode.replace(/\D/g, '');
    if (!disablePassword) {
      setDisableError('Saisissez votre mot de passe actuel.');
      return;
    }
    if (code.length !== 6) {
      setDisableError('Saisissez le code à 6 chiffres de votre application.');
      return;
    }
    setDisableBusy(true);
    setDisableError('');
    try {
      await api.auth.mfaDisable({ password: disablePassword, code });
      setDisableOpen(false);
      setDisablePassword('');
      setDisableCode('');
      await loadMfa();
      setMfaSuccess('Double authentification désactivée. Votre compte est de nouveau protégé par le seul mot de passe.');
      toast('Double authentification désactivée', 'success');
    } catch (error) {
      setDisableError(mfaSettingsErrorMessage(error));
    } finally {
      setDisableBusy(false);
    }
  };

  const regenerateCodes = async () => {
    if (regenBusy) return;
    setRegenBusy(true);
    setRegenError('');
    try {
      const result = await api.auth.mfaRegenerateRecoveryCodes();
      setRegenOpen(false);
      setIssuedCodes(result.recoveryCodes);
      setIssuedCodesOrigin('Nouveaux codes de récupération de la double authentification');
      setCopiedCodes(false);
      await loadMfa();
      setMfaSuccess('Nouveaux codes de récupération générés.');
      toast('Nouveaux codes générés — les anciens ne fonctionnent plus', 'success');
    } catch (error) {
      setRegenError(mfaSettingsErrorMessage(error));
    } finally {
      setRegenBusy(false);
    }
  };

  const copyIssuedCodes = async () => {
    try {
      await navigator.clipboard.writeText(issuedCodes.join('\n'));
      setCopiedCodes(true);
    } catch {
      toast('Copie impossible — notez les codes à la main', 'error');
    }
  };

  const viewState = settingsViewState(loading, Boolean(me), loadError);
  const updatedAt = settingsUpdatedLabel(lastLoadedAt);
  const selectedNotifyOption =
    CHAT_NOTIFY_DEFAULT_OPTIONS.find((option) => option.value === chatNotifyDefault) ??
    CHAT_NOTIFY_DEFAULT_OPTIONS[0];

  if (viewState === 'loading') {
    return (
      <div className="space-y-6" aria-busy="true" aria-label="Chargement des réglages">
        <div className="space-y-2">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
        {[0, 1, 2].map((index) => (
          <div key={index} className="space-y-3 rounded-lg border p-4">
            <Skeleton className="h-5 w-40" />
            <Skeleton variant="row" className="h-10" />
            <Skeleton variant="row" className="h-10 w-2/3" />
          </div>
        ))}
      </div>
    );
  }

  // Profil indisponible : on ne rend AUCUN formulaire éditable. Le nom serait
  // vide et « Enregistrer » écraserait la vraie valeur.
  if (viewState === 'error' || !me) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Réglages</h1>
          <p className="text-sm text-muted-foreground">Mon compte, apparence, sécurité et notifications.</p>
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
    <div className="space-y-8">
      <div>
        <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Réglages</h1>
        <p className="text-sm text-muted-foreground">Mon compte, apparence, sécurité et notifications.</p>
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

      <section aria-labelledby="settings-account-heading" className="space-y-4">
        <div>
          <h2 id="settings-account-heading" className="text-lg font-semibold">Mon compte</h2>
          <p className="text-sm text-muted-foreground">Votre identité et votre mot de passe de connexion.</p>
        </div>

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
            {nameSaved && (
              <p role="status" className="text-sm text-success">Profil enregistré.</p>
            )}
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
            {pwdSaved && (
              <p role="status" className="text-sm text-success">Mot de passe modifié.</p>
            )}
            <div className="flex justify-end">
              <Button type="submit" disabled={savingPwd}>
                {savingPwd ? 'Enregistrement…' : 'Changer le mot de passe'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
      </section>

      <section aria-labelledby="settings-security-heading" className="space-y-4">
        <div>
          <h2 id="settings-security-heading" className="text-lg font-semibold">Sécurité</h2>
          <p className="text-sm text-muted-foreground">
            La double authentification protège votre compte même si votre mot de passe est volé.
          </p>
        </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-medium">
            <ShieldCheck className="h-4 w-4 text-primary" /> Double authentification
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {mfaLoading && !mfaStatus && (
            <div className="space-y-2" aria-busy="true" aria-label="Chargement de la double authentification">
              <Skeleton className="h-4 w-48" />
              <Skeleton variant="row" className="h-10" />
            </div>
          )}

          {!mfaLoading && mfaLoadError && !mfaStatus && (
            <ErrorState
              variant="inline"
              title="Impossible de charger l’état de la double authentification"
              description={mfaLoadError}
              onRetry={() => void loadMfa()}
            />
          )}

          {mfaStatus && (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">Double authentification</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Elle protège votre compte : à chaque connexion, un code temporaire de votre
                    application d’authentification s’ajoute au mot de passe.
                  </p>
                </div>
                <span
                  className={
                    mfaStatus.enabled
                      ? 'inline-flex shrink-0 items-center rounded-full border border-success/40 bg-success/10 px-2.5 py-1 text-[11px] font-medium text-success'
                      : 'inline-flex shrink-0 items-center rounded-full border border-border bg-muted px-2.5 py-1 text-[11px] font-medium text-muted-foreground'
                  }
                >
                  {mfaStatusLabel(mfaStatus)}
                </span>
              </div>

              {mfaStatus.enabled && (
                <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
                  <span>
                    Codes de récupération restants :{' '}
                    <strong className="font-medium text-foreground">
                      {mfaStatus.recoveryCodesRemaining} / 10
                    </strong>
                  </span>
                  {mfaEnabledAtLabel(mfaStatus.enabledAt) && (
                    <span>Activée le {mfaEnabledAtLabel(mfaStatus.enabledAt)}</span>
                  )}
                </div>
              )}

              {mfaStatus.enforced && (
                <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
                  La double authentification est <strong>obligatoire</strong> pour les
                  administrateurs de cette instance. Elle ne peut pas être désactivée.
                </p>
              )}

              {mfaStatus.locked && (
                <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  Vérification temporairement verrouillée après plusieurs codes incorrects.
                  {mfaStatus.lockedUntil
                    ? ` Réessayez après ${new Date(mfaStatus.lockedUntil).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' })}.`
                    : ' Réessayez dans quelques minutes.'}
                </p>
              )}

              {mfaLoadError && mfaStatus && (
                <p className="text-xs text-destructive">{mfaLoadError}</p>
              )}
              {mfaActionError && (
                <p role="alert" className="text-sm text-destructive">
                  {mfaActionError}
                </p>
              )}
              {mfaSuccess && (
                <p role="status" className="text-sm text-success">
                  {mfaSuccess}
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                {!mfaStatus.enabled && (
                  <Button type="button" onClick={() => void openEnrollment()}>
                    <QrCode className="mr-2 h-4 w-4" aria-hidden="true" />
                    Activer la double authentification
                  </Button>
                )}
                {mfaStatus.enabled && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setRegenError('');
                        setMfaSuccess('');
                        setRegenOpen(true);
                      }}
                      disabled={mfaStatus.locked}
                    >
                      <KeyRound className="mr-2 h-4 w-4" aria-hidden="true" />
                      Régénérer les codes de récupération
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="text-destructive"
                      onClick={() => {
                        setDisableError('');
                        setDisablePassword('');
                        setDisableCode('');
                        setMfaSuccess('');
                        setDisableOpen(true);
                      }}
                      disabled={mfaStatus.enforced || mfaStatus.locked}
                      title={
                        mfaStatus.enforced
                          ? 'Impossible : la double authentification est imposée aux administrateurs'
                          : undefined
                      }
                    >
                      <ShieldOff className="mr-2 h-4 w-4" aria-hidden="true" />
                      Désactiver la double authentification
                    </Button>
                  </>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>
      </section>

      <section aria-labelledby="settings-notifications-heading" className="space-y-4">
        <div>
          <h2 id="settings-notifications-heading" className="text-lg font-semibold">Notifications</h2>
          <p className="text-sm text-muted-foreground">
            Choisissez ce que vous voulez recevoir de la messagerie interne.
          </p>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base font-medium">
              <Bell className="h-4 w-4 text-primary" /> Notifications de la messagerie
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="max-w-md space-y-1">
              <label htmlFor="settings-chat-notify" className="text-sm font-medium">
                Par défaut, me notifier pour
              </label>
              <Select
                id="settings-chat-notify"
                value={chatNotifyDefault}
                disabled={savingNotify}
                onChange={(event) => {
                  setNotifySaved(false);
                  void changeChatNotifyDefault(event.target.value as ChatNotifyLevel);
                }}
              >
                {CHAT_NOTIFY_DEFAULT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
              <p className="text-xs text-muted-foreground">{selectedNotifyOption.description}</p>
              {savingNotify && (
                <p role="status" className="text-xs text-muted-foreground">
                  Enregistrement…
                </p>
              )}
              {notifySaved && (
                <p role="status" className="text-sm text-success">
                  Préférence de notifications enregistrée.
                </p>
              )}
              {notifyError && (
                <p role="alert" className="text-sm text-destructive">
                  {notifyError}
                </p>
              )}
            </div>
            <p className="max-w-2xl text-xs text-muted-foreground">{CHAT_NOTIFY_DEFAULT_HELP}</p>
          </CardContent>
        </Card>
      </section>

      {/* Apparence : préférences locales (thème, densité). */}
      <AppearanceSection />

      {/* Prise en main : résumé serveur, la visite vit dans le shell. */}
      <OnboardingSummary />

      {/* Manager / admin : progression de l'équipe. */}
      <OnboardingTeamCard />

      {/* --- Activation MFA : QR + secret + premier code ------------------- */}
      <Dialog
        open={enrollOpen}
        onClose={() => {
          if (!enrollBusy && !enrollStarting) setEnrollOpen(false);
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode className="h-5 w-5" aria-hidden="true" />
            Activer la double authentification
          </DialogTitle>
        </DialogHeader>

        {enrollStarting ? (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            Préparation du QR code…
          </p>
        ) : enrollStart ? (
          <div className="mt-4 space-y-4">
            <div className="text-center">
              <img
                src={enrollStart.qrDataUrl}
                alt="QR code à scanner avec votre application d’authentification"
                width={200}
                height={200}
                className="mx-auto rounded-md border border-border bg-white p-2"
              />
              <p className="mt-2 text-xs text-muted-foreground">
                Scannez ce QR code avec Google Authenticator, 1Password, Authy ou toute
                application d’authentification compatible.
              </p>
            </div>

            <div>
              <p className="text-xs font-medium text-muted-foreground">
                Impossible de scanner ? Saisissez cette clé :
              </p>
              <div className="mt-1 flex items-center gap-2">
                <code
                  data-testid="settings-mfa-secret"
                  className="min-w-0 flex-1 select-all rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-xs tracking-[0.14em]"
                >
                  {enrollStart.secret}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  title="Copier la clé d’enrôlement"
                  onClick={() => void copyEnrollmentSecret()}
                >
                  {copiedSecret ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
            </div>

            <form onSubmit={confirmEnrollment} className="space-y-3" noValidate>
              <div>
                <label htmlFor="settings-mfa-code" className="text-sm font-medium">
                  Code affiché par l’application
                </label>
                <Input
                  id="settings-mfa-code"
                  value={enrollCode}
                  onChange={(event) => {
                    setEnrollCode(event.target.value.replace(/\D/g, '').slice(0, 6));
                    if (mfaActionError) setMfaActionError('');
                  }}
                  placeholder="000000"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  className="mt-1 font-mono tracking-[0.2em]"
                  required
                />
              </div>

              {mfaActionError && (
                <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {mfaActionError}
                </p>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={enrollBusy}
                  onClick={() => setEnrollOpen(false)}
                >
                  Annuler
                </Button>
                <Button type="submit" loading={enrollBusy}>
                  Activer la double authentification
                </Button>
              </DialogFooter>
            </form>
          </div>
        ) : (
          <p className="py-8 text-center text-sm text-muted-foreground">
            L’enrôlement n’a pas pu démarrer. Fermez puis réessayez.
          </p>
        )}
      </Dialog>

      {/* --- Codes de récupération : affichés UNE fois --------------------- */}
      <Dialog
        open={issuedCodes.length > 0}
        onClose={() => {
          setIssuedCodes([]);
          setCopiedCodes(false);
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" aria-hidden="true" />
            {issuedCodesOrigin || 'Codes de récupération'}
          </DialogTitle>
        </DialogHeader>

        <div className="mt-4 space-y-4">
          <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <span>
              Ces codes ne seront plus jamais affichés. Chacun permet une connexion unique si
              vous perdez votre téléphone. Conservez-les dans un gestionnaire de mots de passe.
            </span>
          </div>

          <ul
            data-testid="settings-recovery-codes"
            aria-label="Codes de récupération"
            className="grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/30 p-3 font-mono text-sm"
          >
            {issuedCodes.map((code) => (
              <li key={code} className="rounded bg-card px-2 py-1 text-center tracking-[0.12em]">
                {code}
              </li>
            ))}
          </ul>

          <Button type="button" variant="outline" className="w-full" onClick={() => void copyIssuedCodes()}>
            {copiedCodes ? <Check className="mr-2 h-4 w-4 text-success" /> : <Copy className="mr-2 h-4 w-4" />}
            {copiedCodes ? 'Codes copiés' : 'Copier les 10 codes'}
          </Button>

          <DialogFooter>
            <Button
              type="button"
              onClick={() => {
                setIssuedCodes([]);
                setCopiedCodes(false);
              }}
            >
              J’ai noté mes codes
            </Button>
          </DialogFooter>
        </div>
      </Dialog>

      {/* --- Désactivation MFA : mot de passe + code ----------------------- */}
      <Dialog
        open={disableOpen}
        onClose={() => {
          if (!disableBusy) setDisableOpen(false);
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldOff className="h-5 w-5" aria-hidden="true" />
            Désactiver la double authentification ?
          </DialogTitle>
        </DialogHeader>

        <form onSubmit={submitDisable} className="mt-4 space-y-3" noValidate>
          <p className="text-sm text-muted-foreground">
            Votre compte sera de nouveau protégé par le seul mot de passe, et vos codes de
            récupération seront supprimés. Confirmez avec votre mot de passe et un code actuel.
          </p>
          <div>
            <label htmlFor="settings-mfa-disable-password" className="text-sm font-medium">
              Mot de passe actuel
            </label>
            <Input
              id="settings-mfa-disable-password"
              type="password"
              value={disablePassword}
              onChange={(event) => setDisablePassword(event.target.value)}
              autoComplete="current-password"
              required
              className="mt-1"
            />
          </div>
          <div>
            <label htmlFor="settings-mfa-disable-code" className="text-sm font-medium">
              Code de l’application
            </label>
            <Input
              id="settings-mfa-disable-code"
              value={disableCode}
              onChange={(event) => setDisableCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              className="mt-1 font-mono tracking-[0.2em]"
              required
            />
          </div>

          {disableError && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {disableError}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={disableBusy} onClick={() => setDisableOpen(false)}>
              Annuler
            </Button>
            <Button type="submit" variant="destructive" loading={disableBusy}>
              Désactiver
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* --- Régénération des codes ---------------------------------------- */}
      <Dialog
        open={regenOpen}
        onClose={() => {
          if (!regenBusy) setRegenOpen(false);
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" aria-hidden="true" />
            Régénérer les codes de récupération ?
          </DialogTitle>
        </DialogHeader>

        <div className="mt-4 space-y-3 text-sm">
          <p className="text-muted-foreground">
            Les {mfaStatus?.recoveryCodesRemaining ?? 0} code(s) encore utilisable(s)
            cesseront immédiatement de fonctionner. Dix nouveaux codes seront affichés une
            seule fois.
          </p>
          {regenError && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {regenError}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={regenBusy} onClick={() => setRegenOpen(false)}>
            Annuler
          </Button>
          <Button type="button" loading={regenBusy} onClick={() => void regenerateCodes()}>
            Générer de nouveaux codes
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
