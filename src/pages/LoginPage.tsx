import React, { useEffect, useMemo, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { motion, useReducedMotion } from 'motion/react';
import {
  ApiError,
  consumeSessionNotice,
  peekReturnTo,
  retryAfterLabel,
  userFacingErrorMessage,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { homePathForRole } from '../lib/permissions';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Loader2 } from 'lucide-react';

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
function loginErrorMessage(err: unknown): string {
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
      default:
        return err.message || 'La connexion a échoué. Réessayez.';
    }
  }
  // Délai dépassé, serveur injoignable, message navigateur anglais : le
  // vocabulaire est décidé une seule fois dans `userFacingErrorMessage`.
  return userFacingErrorMessage(err, 'Erreur de connexion');
}

export function LoginPage() {
  const { login, status, user } = useAuth();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Motif d'un refus de session (compte désactivé/révoqué/disparu) : affiché
  // dès que la session est constatée anonyme, au lieu du générique « session
  // expirée » qui masquait la vraie raison.
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const reduce = useReducedMotion();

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      // `login()` écrit le jeton et l'utilisateur (rôle canonique + teamId)
      // puis met à jour le contexte : le retour ci-dessous est instantané.
      await login(email.trim(), password);
    } catch (err) {
      setError(loginErrorMessage(err));
    } finally {
      setLoading(false);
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
  if (status === 'authenticated') {
    return <Navigate to={redirectTo} replace />;
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-muted/30 px-4">
      {/* Subtle background accents */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse 60% 50% at 20% 0%, hsl(var(--accent) / 0.08), transparent 60%),' +
            'radial-gradient(ellipse 50% 40% at 85% 100%, hsl(var(--primary) / 0.06), transparent 60%)',
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[0.35] dark:opacity-[0.15]"
        style={{
          backgroundImage: 'radial-gradient(hsl(var(--muted-foreground) / 0.15) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
          maskImage: 'radial-gradient(ellipse 70% 60% at 50% 40%, black, transparent 75%)',
        }}
      />

      <motion.div
        className="relative w-full max-w-md"
        initial={reduce ? false : { opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      >
        <div className="rounded-lg border border-border bg-card text-card-foreground shadow-card dark:shadow-card-dark">
          <div className="space-y-1.5 p-6 pb-2 text-center">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-primary">
              <span className="text-lg font-bold text-primary-foreground">CRM</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight">Connexion</h1>
            <p className="text-sm text-muted-foreground">
              Accédez à votre espace de prospection
            </p>
          </div>
          <div className="p-6 pt-2">
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="email" className="text-sm font-medium">Email</label>
                <Input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); if (error) setError(''); }}
                  placeholder="votre@email.com"
                  required
                  autoComplete="email"
                  aria-invalid={error ? true : undefined}
                  className="mt-1"
                />
              </div>
              <div>
                <label htmlFor="password" className="text-sm font-medium">Mot de passe</label>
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
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  role="alert"
                  aria-live="polite"
                  className="text-sm text-destructive"
                >
                  {error}
                </motion.p>
              )}

              <Button type="submit" className="w-full" disabled={loading}>
                {loading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Connexion...
                  </>
                ) : (
                  'Se connecter'
                )}
              </Button>
            </form>
          </div>
        </div>
      </motion.div>
    </div>
  );
}
