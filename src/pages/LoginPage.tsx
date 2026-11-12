import React, { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { motion, useReducedMotion } from 'motion/react';
import {
  ApiError,
  api,
  consumeSessionNotice,
  peekReturnTo,
  retryAfterLabel,
  userFacingErrorMessage,
  type MfaEnrollmentStart,
  type MfaLoginChallenge,
  type MfaMethod,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { homePathForRole } from '../lib/permissions';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  ShieldCheck,
  Smartphone,
  Sparkles,
  UserPlus,
  Users,
} from 'lucide-react';
import { BrandLogo } from '../components/brand/BrandLogo';
import { AccessRequestDialog } from '../components/recruitment/AccessRequestDialog';

/** Destination mémorisée par PrivateRoute / AdminRoute avant la redirection. */
interface LocationState {
  from?: { pathname?: string; search?: string; hash?: string };
}

/**
 * Traduit une erreur de connexion en message utile.
 *
 * Le serveur répond 401 pour un mauvais mot de passe, 403 pour un compte
 * désactivé et 429 au-delà du quota. Ces trois cas ne se corrigent pas de la
 * même façon : les confondre en « erreur de connexion » ne laisse aucune piste.
 *
 * Le 401 reste VOLONTAIREMENT indifférencié (« Email ou mot de passe
 * incorrect ») : le serveur ne dit pas si l'email existe, et cet écran ne doit
 * pas le dire non plus avant authentification. Les motifs précis (compte
 * désactivé, révoqué, disparu) ne viennent QUE d'un refus de session déjà
 * délivrée, jamais d'une tentative de connexion.
 */
export function loginErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.status) {
      case 401:
        return 'Email ou mot de passe incorrect.';
      case 403:
        return err.message || 'Ce compte est désactivé. Contactez votre administrateur.';
      case 429:
        return err.retryAfter
          ? `Trop de tentatives de connexion. Réessayez dans ${retryAfterLabel(err.retryAfter)}.`
          : 'Trop de tentatives de connexion. Réessayez dans quelques instants.';
      case 400:
        return err.message || 'Email et mot de passe sont requis.';
      case 503:
        return err.message || 'La double authentification est momentanément indisponible. Contactez votre administrateur.';
      default:
        return err.message || 'La connexion a échoué. Réessayez.';
    }
  }
  // Délai dépassé, serveur injoignable, message navigateur anglais : le
  // vocabulaire est décidé une seule fois dans `userFacingErrorMessage`.
  return userFacingErrorMessage(err, 'Erreur de connexion');
}

/**
 * Message du second facteur.
 *
 * Les codes machine du serveur sont stables (`mfa_invalid_code`,
 * `mfa_code_reused`, `mfa_locked`, `mfa_ticket_invalid`) : on les teste au lieu
 * du texte français, qui peut évoluer. Un 401 ici n'est PAS une session
 * expirée : aucune session n'existe encore.
 */
export function mfaChallengeErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'mfa_locked' || err.status === 429) {
      return err.retryAfter
        ? `Trop de tentatives. Réessayez dans ${retryAfterLabel(err.retryAfter)}.`
        : 'Trop de tentatives. Réessayez dans quelques minutes.';
    }
    if (err.code === 'mfa_code_reused') {
      return 'Ce code a déjà été utilisé. Attendez le suivant dans votre application.';
    }
    if (err.code === 'mfa_ticket_invalid') {
      return 'Votre vérification a expiré. Reconnectez-vous pour recevoir un nouveau défi.';
    }
    if (err.code === 'mfa_invalid_code') {
      return 'Code incorrect. Vérifiez les 6 chiffres affichés par votre application.';
    }
    if (err.code === 'account_disabled') {
      return 'Ce compte est désactivé. Contactez votre administrateur.';
    }
    return err.message || 'La vérification a échoué. Réessayez.';
  }
  return userFacingErrorMessage(err, 'La vérification a échoué. Réessayez.');
}

/** Message d'enrôlement : expiration, code, configuration serveur. */
export function mfaEnrollmentErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'mfa_enrollment_expired') {
      return 'Le délai d’enrôlement est écoulé. Reconnectez-vous pour recommencer.';
    }
    if (err.code === 'mfa_enrollment_not_started') {
      return 'Aucun enrôlement en cours. Reconnectez-vous pour recommencer.';
    }
    if (err.code === 'mfa_already_enabled') {
      return 'La double authentification est déjà activée sur ce compte.';
    }
    if (err.code === 'mfa_invalid_code') {
      return 'Code incorrect. Vérifiez les 6 chiffres affichés par votre application.';
    }
    if (err.code === 'mfa_unavailable' || err.status === 503) {
      return 'La double authentification est indisponible : configuration serveur incomplète.';
    }
    if (err.status === 429) {
      return err.retryAfter
        ? `Trop de tentatives. Réessayez dans ${retryAfterLabel(err.retryAfter)}.`
        : 'Trop de tentatives. Réessayez dans quelques minutes.';
    }
    return err.message || 'L’enrôlement a échoué. Réessayez.';
  }
  return userFacingErrorMessage(err, 'L’enrôlement a échoué. Réessayez.');
}

/**
 * Normalise la saisie d'un code.
 *
 * TOTP : chiffres uniquement, 6 maximum. Récupération : les codes sont générés
 * en `XXXX-XXXX` ; on accepte aussi les minuscules et les espaces, que le
 * serveur sait déjà ignorer, tout en gardant le tiret lisible.
 */
export function normalizeMfaCodeInput(raw: string, method: MfaMethod): string {
  if (method === 'totp') return raw.replace(/\D/g, '').slice(0, 6);
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return cleaned.slice(0, 9);
}

/** Texte copiable des codes de récupération : un code par ligne. */
export function recoveryCodesText(codes: readonly string[]): string {
  return codes.join('\n');
}

/* ------------------------------------------------------------------ *
 * Écrans du second facteur — composants présentationnels testables SSR
 * ------------------------------------------------------------------ */

export interface MfaChallengeFormProps {
  methods: MfaMethod[];
  method: MfaMethod;
  code: string;
  error: string;
  busy: boolean;
  onMethodChange: (method: MfaMethod) => void;
  onCodeChange: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  onCancel: () => void;
}

/**
 * Formulaire TOTP / code de récupération.
 *
 * Il est exporté pour être rendu en `renderToStaticMarkup` : le harnais du
 * projet n'installe pas jsdom, et on veut verrouiller les libellés, l'`input`
 * `autocomplete="one-time-code"` et la bascule vers un code de récupération.
 */
export function MfaChallengeForm({
  methods,
  method,
  code,
  error,
  busy,
  onMethodChange,
  onCodeChange,
  onSubmit,
  onCancel,
}: MfaChallengeFormProps) {
  const recovery = method === 'recovery';
  const canUseRecovery = methods.includes('recovery');

  return (
    <form onSubmit={onSubmit} className="mt-6 space-y-4" noValidate>
      <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span>
          {recovery
            ? 'Saisissez l’un de vos codes de récupération. Chaque code ne fonctionne qu’une seule fois.'
            : 'Ouvrez votre application d’authentification et saisissez le code à 6 chiffres.'}
        </span>
      </div>

      <div>
        <label htmlFor="mfa-code" className="text-sm font-medium">
          {recovery ? 'Code de récupération' : 'Code de vérification'}
        </label>
        <Input
          id="mfa-code"
          value={code}
          onChange={(event) => onCodeChange(event.target.value)}
          placeholder={recovery ? 'XXXX-XXXX' : '000000'}
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete="one-time-code"
          autoFocus
          maxLength={recovery ? 9 : 6}
          aria-invalid={error ? true : undefined}
          className="mt-1 font-mono tracking-[0.2em]"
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

      <Button type="submit" className="w-full" loading={busy} disabled={busy || code.trim().length === 0}>
        Vérifier
      </Button>

      <div className="flex items-center justify-between gap-2 text-xs">
        <button
          type="button"
          className="font-medium text-primary underline-offset-4 hover:underline disabled:opacity-50"
          onClick={() => onMethodChange(recovery ? 'totp' : 'recovery')}
          disabled={!canUseRecovery && !recovery}
        >
          {recovery ? 'Utiliser mon application d’authentification' : 'Utiliser un code de récupération'}
        </button>
        <button
          type="button"
          className="text-muted-foreground underline-offset-4 hover:underline"
          onClick={onCancel}
        >
          Annuler
        </button>
      </div>
    </form>
  );
}

export function RecoveryCodesPanel({
  codes,
  onContinue,
  onCopy,
  copied = false,
}: {
  codes: readonly string[];
  onContinue: () => void;
  onCopy?: () => void;
  copied?: boolean;
}) {
  return (
    <div className="mt-6 space-y-4" data-testid="recovery-codes-panel">
      <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span>
          Ces codes ne seront plus jamais affichés. Conservez-les hors de ce poste :
          chacun permet de vous connecter une seule fois si vous perdez votre téléphone.
        </span>
      </div>

      <ul
        data-testid="recovery-codes"
        className="grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/30 p-3 font-mono text-sm"
        aria-label="Codes de récupération"
      >
        {codes.map((code) => (
          <li key={code} className="rounded bg-card px-2 py-1 text-center tracking-[0.12em]">
            {code}
          </li>
        ))}
      </ul>

      {onCopy && (
        <Button type="button" variant="outline" className="w-full" onClick={onCopy}>
          {copied ? <Check className="mr-2 h-4 w-4 text-success" /> : <Copy className="mr-2 h-4 w-4" />}
          {copied ? 'Codes copiés' : 'Copier les 10 codes'}
        </Button>
      )}

      <Button type="button" className="w-full" onClick={onContinue}>
        J’ai noté mes codes — continuer
      </Button>
    </div>
  );
}

type LoginStep = 'credentials' | 'mfa' | 'enrollment' | 'recovery';

export function LoginPage() {
  const { login, verifyMfa, completeEnrollment, status, user } = useAuth();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Motif d'un refus de session (compte désactivé/révoqué/disparu) : affiché
  // dès que la session est constatée anonyme, au lieu du générique « session
  // expirée » qui masquait la vraie raison.
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const reduce = useReducedMotion();

  // --- Second facteur ----------------------------------------------------
  const [step, setStep] = useState<LoginStep>('credentials');
  const [challenge, setChallenge] = useState<MfaLoginChallenge | null>(null);
  const [method, setMethod] = useState<MfaMethod>('totp');
  const [mfaCode, setMfaCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [enrollment, setEnrollment] = useState<MfaEnrollmentStart | null>(null);
  const [enrollmentCode, setEnrollmentCode] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [confirmingEnrollment, setConfirmingEnrollment] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);

  // La destination est lue UNE fois au montage : `saveSession()` l'efface
  // ensuite (elle a servi), et la relire à chaque rendu la ferait disparaître
  // juste avant la redirection.
  const [rememberedReturnTo] = useState(() => peekReturnTo());

  // Le motif est consommé dès que la session est tranchée (anonyme). On attend
  // la fin de `status === 'loading'` : au tout premier rendu, le 401 de
  // `/auth/me` n'a pas encore répondu et le motif n'existe pas encore.
  useEffect(() => {
    if (status === 'loading') return;
    const notice = consumeSessionNotice();
    if (notice) setError((current) => current || notice.message);
  }, [status]);

  /**
   * Retour à la page demandée (jamais une URL externe).
   *
   * Trois sources, dans cet ordre :
   *   1. `state.from` — la redirection vient d'une garde de route (le plus précis) ;
   *   2. `crm_return_to` — un 401 a mémorisé la route AVANT la purge (query
   *      comprise) ; c'est ce qui évite de perdre un lien profond ;
   *   3. l'accueil du rôle.
   */
  const redirectTo = useMemo(() => {
    const from = (location.state as LocationState | null)?.from;
    if (from?.pathname) return `${from.pathname}${from.search ?? ''}${from.hash ?? ''}`;
    if (rememberedReturnTo) return rememberedReturnTo;
    return homePathForRole(user?.role);
  }, [location.state, user?.role, rememberedReturnTo]);

  const resetChallenge = () => {
    setChallenge(null);
    setStep('credentials');
    setMfaCode('');
    setMethod('totp');
    setEnrollment(null);
    setEnrollmentCode('');
    setRecoveryCodes([]);
    setError('');
    setCopiedSecret(false);
    setCopiedCodes(false);
  };

  /** Démarre l'enrôlement imposé (admin) ou volontaire, avec le ticket du login. */
  const startEnrollment = async (nextChallenge: MfaLoginChallenge) => {
    setEnrolling(true);
    setError('');
    try {
      const data = await api.auth.mfaEnrollStart(nextChallenge.mfaToken);
      setEnrollment(data);
      setEnrollmentCode('');
    } catch (err) {
      setError(mfaEnrollmentErrorMessage(err));
      // Impossible de démarrer : on revient au formulaire, pas au second
      // facteur (le compte n'a pas encore de secret à vérifier).
      setChallenge(null);
      setStep('credentials');
    } finally {
      setEnrolling(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      // `login()` écrit la session UNIQUEMENT si le serveur renvoie un jeton.
      // Un compte MFA reçoit un challenge : on ne quitte pas cet écran.
      const outcome = await login(email.trim(), password);
      if (outcome.kind === 'mfa') {
        setChallenge(outcome.challenge);
        setMfaCode('');
        setMethod('totp');
        if (outcome.challenge.enrollmentRequired) {
          setStep('enrollment');
          await startEnrollment(outcome.challenge);
        } else {
          setStep('mfa');
        }
      }
    } catch (err) {
      setError(loginErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    if (mfaCode.trim().length === 0) {
      setError(method === 'totp' ? 'Saisissez le code à 6 chiffres.' : 'Saisissez un code de récupération.');
      return;
    }
    setError('');
    setVerifying(true);
    try {
      await verifyMfa(challenge, mfaCode, method);
      // `verifyMfa` a écrit la session : le rendu suivant redirige.
    } catch (err) {
      setError(mfaChallengeErrorMessage(err));
    } finally {
      setVerifying(false);
    }
  };

  const handleConfirmEnrollment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    if (normalizeMfaCodeInput(enrollmentCode, 'totp').length !== 6) {
      setError('Le code doit contenir 6 chiffres.');
      return;
    }
    setError('');
    // On passe à « recovery » AVANT l'appel : `completeEnrollment` écrit la
    // session, et la garde de redirection ne doit pas démonter l'écran avant
    // que les codes aient été affichés. Le panneau montre un état d'attente
    // tant que `recoveryCodes` est vide.
    setStep('recovery');
    setRecoveryCodes([]);
    setConfirmingEnrollment(true);
    try {
      const result = await completeEnrollment({
        code: enrollmentCode,
        mfaToken: challenge.mfaToken,
      });
      setRecoveryCodes(result.recoveryCodes);
    } catch (err) {
      setStep('enrollment');
      setError(mfaEnrollmentErrorMessage(err));
    } finally {
      setConfirmingEnrollment(false);
    }
  };

  const copySecret = async () => {
    if (!enrollment) return;
    try {
      await navigator.clipboard.writeText(enrollment.secret);
      setCopiedSecret(true);
    } catch {
      setError('Copie impossible — sélectionnez la clé à la main.');
    }
  };

  const copyRecoveryCodes = async () => {
    try {
      await navigator.clipboard.writeText(recoveryCodesText(recoveryCodes));
      setCopiedCodes(true);
    } catch {
      setError('Copie impossible — notez les codes à la main avant de continuer.');
    }
  };

  if (status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="animate-pulse text-sm text-muted-foreground">Vérification de la session…</div>
      </div>
    );
  }

  // Déjà connecté (session restaurée ou connexion qui vient d'aboutir).
  // Pendant l'affichage des codes de récupération, on NE redirige PAS : les
  // codes ne sont visibles qu'une fois et seraient perdus au démontage.
  if (status === 'authenticated' && step !== 'recovery') {
    return <Navigate to={redirectTo} replace />;
  }

  const heading =
    step === 'mfa'
      ? { eyebrow: 'Double authentification', title: 'Vérification en deux étapes' }
      : step === 'enrollment'
        ? { eyebrow: 'Configuration requise', title: 'Activer la double authentification' }
        : step === 'recovery'
          ? { eyebrow: 'Sécurité', title: 'Vos codes de récupération' }
          : { eyebrow: 'Connexion', title: 'Accès sécurisé' };

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-background px-4 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-70"
        style={{
          backgroundImage:
            'linear-gradient(hsl(var(--border) / 0.55) 1px, transparent 1px),' +
            'linear-gradient(90deg, hsl(var(--border) / 0.55) 1px, transparent 1px)',
          backgroundSize: '48px 48px',
          maskImage: 'radial-gradient(ellipse 70% 62% at 50% 38%, black, transparent 76%)',
        }}
      />

      <motion.div
        className="relative w-full max-w-[400px]"
        initial={reduce ? false : { opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduce ? { duration: 0 } : { duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      >
        <div className="mb-7 flex justify-center">
          <BrandLogo variant="full" className="h-20 max-w-[340px]" />
        </div>

        <div className="rounded-card border border-border bg-card p-7 shadow-card">
          <div className="text-center">
            <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-primary-text">
              {heading.eyebrow}
            </span>
            <h1 className="mt-2 font-display text-[28px] font-bold leading-tight tracking-[-0.035em]">
              {heading.title}
            </h1>
          </div>

          {step === 'credentials' && (
            <form onSubmit={handleSubmit} className="mt-6 space-y-4">
              <div>
                <label htmlFor="email" className="text-sm font-medium">Email</label>
                <Input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); if (error) setError(''); }}
                  placeholder="vous@entreprise.ch"
                  required
                  autoComplete="email"
                  aria-invalid={error ? true : undefined}
                  className="mt-1"
                />
              </div>
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="password" className="text-sm font-medium">Mot de passe</label>
                  <Link
                    to="/forgot-password"
                    className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                  >
                    Mot de passe oublié ?
                  </Link>
                </div>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); if (error) setError(''); }}
                  placeholder="••••••••"
                  required
                  autoComplete="current-password"
                  aria-invalid={error ? true : undefined}
                  className="mt-1"
                />
              </div>

              {error && (
                <motion.p
                  initial={reduce ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  role="alert"
                  aria-live="polite"
                  className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  {error}
                </motion.p>
              )}

              <Button type="submit" className="w-full" loading={loading}>
                Se connecter
              </Button>
            </form>
          )}

          {step === 'mfa' && challenge && (
            <MfaChallengeForm
              methods={challenge.methods}
              method={method}
              code={mfaCode}
              error={error}
              busy={verifying}
              onMethodChange={(next) => {
                setMethod(next);
                setMfaCode('');
                setError('');
              }}
              onCodeChange={(value) => {
                setMfaCode(normalizeMfaCodeInput(value, method));
                if (error) setError('');
              }}
              onSubmit={handleVerifyMfa}
              onCancel={resetChallenge}
            />
          )}

          {step === 'enrollment' && (
            <div className="mt-6 space-y-4">
              <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  {challenge?.enrollmentRequired
                    ? 'Votre rôle impose la double authentification. Elle sera active dès la confirmation de ce premier code.'
                    : 'Renforcez la sécurité de votre compte avec une application d’authentification.'}
                </span>
              </div>

              {enrolling && (
                <p role="status" className="py-6 text-center text-sm text-muted-foreground">
                  Préparation du QR code…
                </p>
              )}

              {!enrolling && enrollment && (
                <>
                  <div className="text-center">
                    <img
                      src={enrollment.qrDataUrl}
                      alt="QR code à scanner avec votre application d’authentification"
                      width={200}
                      height={200}
                      className="mx-auto rounded-md border border-border bg-white p-2"
                    />
                    <p className="mt-2 text-xs text-muted-foreground">
                      Scannez ce QR code avec Google Authenticator, 1Password, Authy ou une
                      application TOTP équivalente.
                    </p>
                  </div>

                  <div>
                    <p className="text-xs font-medium text-muted-foreground">
                      Impossible de scanner ? Saisissez cette clé :
                    </p>
                    <div className="mt-1 flex items-center gap-2">
                      <code
                        data-testid="mfa-secret"
                        className="min-w-0 flex-1 select-all rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-xs tracking-[0.14em]"
                      >
                        {enrollment.secret}
                      </code>
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="shrink-0"
                        title="Copier la clé d’enrôlement"
                        onClick={copySecret}
                      >
                        {copiedSecret ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
                      </Button>
                    </div>
                  </div>

                  <form onSubmit={handleConfirmEnrollment} className="space-y-3" noValidate>
                    <div>
                      <label htmlFor="mfa-enroll-code" className="text-sm font-medium">
                        Code affiché par l’application
                      </label>
                      <Input
                        id="mfa-enroll-code"
                        value={enrollmentCode}
                        onChange={(e) => {
                          setEnrollmentCode(normalizeMfaCodeInput(e.target.value, 'totp'));
                          if (error) setError('');
                        }}
                        placeholder="000000"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        aria-invalid={error ? true : undefined}
                        className="mt-1 font-mono tracking-[0.2em]"
                      />
                    </div>

                    {error && (
                      <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                        {error}
                      </p>
                    )}

                    <Button type="submit" className="w-full" loading={confirmingEnrollment}>
                      Activer la double authentification
                    </Button>
                    <button
                      type="button"
                      className="w-full text-xs text-muted-foreground underline-offset-4 hover:underline"
                      onClick={resetChallenge}
                    >
                      Annuler et revenir à la connexion
                    </button>
                  </form>
                </>
              )}
            </div>
          )}

          {step === 'recovery' && (
            recoveryCodes.length > 0 ? (
              <>
                <RecoveryCodesPanel
                  codes={recoveryCodes}
                  copied={copiedCodes}
                  onCopy={() => { void copyRecoveryCodes(); }}
                  onContinue={() => {
                    setRecoveryCodes([]);
                    setStep('credentials');
                  }}
                />
                {error && (
                  <p role="alert" className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {error}
                  </p>
                )}
              </>
            ) : (
              <div className="mt-6 space-y-3 py-6 text-center">
                <p role="status" className="text-sm text-muted-foreground">
                  Activation en cours et préparation de vos codes…
                </p>
                {error && (
                  <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {error}
                  </p>
                )}
              </div>
            )
          )}

          {step === 'credentials' && (
            <p className="mt-4 text-center text-[11px] leading-relaxed text-muted-foreground">
              Accès sur invitation. Demandez votre accès.
            </p>
          )}
        </div>

        {step === 'credentials' && (
          <div className="mt-4 text-center">
            <Button type="button" variant="outline" onClick={() => setAccessOpen(true)}>
              <UserPlus className="mr-2 h-4 w-4" aria-hidden="true" />
              Demander un accès
            </Button>
          </div>
        )}

        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-[10px] font-medium text-muted-foreground">
            <Users className="h-3 w-3 text-primary" aria-hidden="true" /> Pensé pour les équipes commerciales
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-[10px] font-medium text-muted-foreground">
            {step === 'credentials'
              ? <Sparkles className="h-3 w-3 text-primary" aria-hidden="true" />
              : <KeyRound className="h-3 w-3 text-primary" aria-hidden="true" />}
            {step === 'credentials' ? 'Formation intégrée' : 'Connexion protégée par MFA'}
          </span>
        </div>
      </motion.div>

      <AccessRequestDialog open={accessOpen} onClose={() => setAccessOpen(false)} />
    </div>
  );
}
