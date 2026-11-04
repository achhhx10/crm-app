import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  ApiError,
  api,
  currentUser,
  getSessionToken,
  isMfaChallenge,
  purgeSession,
  saveSession,
  secondsUntilExpiry,
  updateSessionUser,
  REFRESH_SKEW_SECONDS,
  SESSION_CLEARED_EVENT,
  SESSION_TOKEN_KEY,
  SESSION_USER_KEY,
  type AuthUser,
  type MfaLoginChallenge,
  type MfaMethod,
  type SessionUser,
} from './api';
import { canAccessAdmin, canAccessAgent, canAccessManager, normalizeRole, type CanonicalRole } from './permissions';

/**
 * État de session.
 *
 * `loading` existe pour une raison précise : au premier rendu, un jeton est
 * présent mais `/auth/me` n'a pas encore répondu. Rediriger vers /login à cet
 * instant précis déconnecterait l'utilisateur à chaque rechargement de page.
 * Les gardes attendent donc la fin de cette vérification.
 */
export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

/**
 * Résultat de `login()`.
 *
 * Le mot de passe seul ne suffit plus pour un compte MFA (ou un admin soumis à
 * la politique d'enrôlement) : le provider ne doit donc PAS écrire de session
 * tant que le second facteur n'a pas été validé. Le discriminant `kind` oblige
 * chaque appelant à traiter explicitement le challenge.
 */
export type LoginOutcome =
  | { kind: 'authenticated'; user: SessionUser }
  | { kind: 'mfa'; challenge: MfaLoginChallenge };

export interface AuthContextValue {
  user: SessionUser | null;
  token: string | null;
  /** Rôle canonique de la session, ou null si déconnecté. */
  role: CanonicalRole | null;
  teamId: number | null;
  status: AuthStatus;
  isAuthenticated: boolean;
  isAdmin: boolean;
  isManager: boolean;
  canAccessAdmin: boolean;
  canAccessAgent: boolean;
  canAccessManager: boolean;
  login: (email: string, password: string) => Promise<LoginOutcome>;
  /**
   * Valide le code d'un challenge de connexion, écrit la session et renvoie
   * l'utilisateur. Lève une `ApiError` (401 = code invalide, 429 = verrouillé).
   */
  verifyMfa: (
    challenge: MfaLoginChallenge,
    code: string,
    method?: MfaMethod,
  ) => Promise<SessionUser>;
  /**
   * Confirme un enrôlement TOTP (ticket du login imposé ou session courante).
   *
   * Écrit la session renvoyée par le serveur — elle porte `amr: ["totp"]`,
   * sans quoi la barrière MFA refuserait les requêtes suivantes — et renvoie
   * les codes de récupération, affichables une seule fois.
   */
  completeEnrollment: (input: {
    code: string;
    mfaToken?: string;
  }) => Promise<{ user: SessionUser; recoveryCodes: string[] }>;
  logout: () => void;
  /** Revalide la session auprès du serveur (`GET /auth/me`). */
  refresh: () => Promise<SessionUser | null>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function normalizeSessionUser(user: AuthUser | SessionUser): SessionUser {
  return {
    ...user,
    role: normalizeRole(user.role),
    teamId: user.teamId ?? null,
  };
}

/**
 * Contexte d'authentification.
 *
 * Il est la SEULE source de vérité pour le rôle et l'équipe dans l'arbre React.
 * Les helpers historiques de `api.ts` (`currentUser`, `isAdminUser`) restent
 * disponibles pour les écrans qui ne sont pas encore branchés, mais ils lisent
 * la même session, avec le même rôle normalisé.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  // Initialisation paresseuse : sans jeton, on est anonyme dès le premier
  // rendu (pas de splash inutile sur /login) ; avec jeton, on reste en
  // `loading` le temps que `/auth/me` confirme la session.
  const [user, setUser] = useState<SessionUser | null>(() => (getSessionToken() ? currentUser() : null));
  const [token, setToken] = useState<string | null>(() => getSessionToken());
  const [status, setStatus] = useState<AuthStatus>(() => (getSessionToken() ? 'loading' : 'anonymous'));

  // --- Amorçage : valider la session stockée une fois par montage ----------
  useEffect(() => {
    const storedToken = getSessionToken();
    const cached = currentUser();

    if (!storedToken) {
      // Session incohérente (user sans jeton) : on nettoie plutôt que de
      // laisser un écran protégé croire à une session qui n'existe plus.
      purgeSession();
      setUser(null);
      setToken(null);
      setStatus('anonymous');
      return;
    }

    let cancelled = false;
    setToken(storedToken);

    (async () => {
      try {
        const me = await api.auth.me();
        if (cancelled) return;
        const normalized = normalizeSessionUser(me);
        updateSessionUser(normalized);
        setUser(normalized);
        setToken(getSessionToken());
        setStatus('authenticated');
      } catch (err) {
        if (cancelled) return;
        // 401 : `api.ts` a déjà purgé et mémorisé le motif ; la redirection est
        // faite par `PrivateRoute` (routeur, sans rechargement). 403 : compte
        // désactivé. Dans les deux cas on aligne l'état local sans renaviguer.
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          purgeSession();
          setUser(null);
          setToken(null);
          setStatus('anonymous');
          return;
        }
        // Erreur réseau / 5xx : on conserve la session en cache. Un poste
        // hors ligne doit rester utilisable ; le prochain 401 tranchera.
        if (cached) {
          setUser(cached);
          setStatus('authenticated');
          return;
        }
        setUser(null);
        setToken(null);
        setStatus('anonymous');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // --- Synchronisation multi-onglets et purge par `api.ts` -----------------
  useEffect(() => {
    const onSessionCleared = () => {
      setUser(null);
      setToken(null);
      setStatus('anonymous');
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== SESSION_TOKEN_KEY && event.key !== SESSION_USER_KEY) return;
      const nextToken = getSessionToken();
      const nextUser = currentUser();
      if (!nextToken) {
        setUser(null);
        setToken(null);
        setStatus('anonymous');
        return;
      }
      setToken(nextToken);
      if (nextUser) {
        setUser(nextUser);
        setStatus('authenticated');
      }
    };

    window.addEventListener(SESSION_CLEARED_EVENT, onSessionCleared);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SESSION_CLEARED_EVENT, onSessionCleared);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // --- Rafraîchissement AVANT expiration ----------------------------------
  useEffect(() => {
    if (status !== 'authenticated') return;

    let cancelled = false;

    const tick = async () => {
      const remaining = secondsUntilExpiry();
      if (remaining === null) return;
      if (remaining <= 0) {
        // Le jeton est mort : inutile d'appeler /auth/refresh (401 garanti).
        purgeSession();
        return;
      }
      if (remaining > REFRESH_SKEW_SECONDS) return;

      const fresh = await api.auth.refresh();
      if (cancelled) return;
      if (fresh) {
        setToken(fresh);
        setUser(currentUser());
      }
    };

    void tick();
    const timer = window.setInterval(() => { void tick(); }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [status]);

  /**
   * Écrit la session (jeton + utilisateur) et l'état React en une opération.
   * Aucun appel réseau : le login par mot de passe renvoie déjà tout.
   */
  const applySession = useCallback((token: string, user: AuthUser | SessionUser): SessionUser => {
    const normalized = normalizeSessionUser(user);
    saveSession(token, normalized);
    setToken(token);
    setUser(normalized);
    setStatus('authenticated');
    return normalized;
  }, []);

  /**
   * Session issue d'un second facteur.
   *
   * Le ticket ne transporte que `id`, `email` et `role` : on écrit d'abord ce
   * minimum, puis `/auth/me` complète le nom et l'équipe pour que la sidebar et
   * l'accueil du rôle soient corrects dès la redirection. Un `/me` en échec ne
   * défait PAS la session : elle est déjà valide, le prochain chargement la
   * récupérera.
   */
  const establishSecondFactorSession = useCallback(async (
    token: string,
    user: AuthUser | SessionUser,
  ): Promise<SessionUser> => {
    const initial = applySession(token, user);
    try {
      const me = await api.auth.me();
      const normalized = normalizeSessionUser(me);
      updateSessionUser(normalized);
      setToken(getSessionToken());
      setUser(normalized);
      return normalized;
    } catch {
      return initial;
    }
  }, [applySession]);

  const login = useCallback(async (email: string, password: string): Promise<LoginOutcome> => {
    const result = await api.auth.login(email, password);
    // Challenge : AUCUNE session n'est écrite ici. Le ticket MFA ne vaut pas
    // session ; l'écrire à moitié laisserait l'application croire à une
    // connexion terminée alors que le second facteur manque encore.
    if (isMfaChallenge(result)) return { kind: 'mfa', challenge: result };
    return { kind: 'authenticated', user: applySession(result.token, result.user) };
  }, [applySession]);

  const verifyMfa = useCallback(async (
    challenge: MfaLoginChallenge,
    code: string,
    method: MfaMethod = 'totp',
  ): Promise<SessionUser> => {
    const result = await api.auth.mfaVerify({
      mfaToken: challenge.mfaToken,
      code,
      method,
    });
    return establishSecondFactorSession(result.token, result.user);
  }, [establishSecondFactorSession]);

  const completeEnrollment = useCallback(async (input: {
    code: string;
    mfaToken?: string;
  }): Promise<{ user: SessionUser; recoveryCodes: string[] }> => {
    const result = await api.auth.mfaEnrollConfirm(input.code, input.mfaToken);
    const user = await establishSecondFactorSession(result.token, result.user);
    return { user, recoveryCodes: result.recoveryCodes };
  }, [establishSecondFactorSession]);

  const logout = useCallback(() => {
    purgeSession();
    setUser(null);
    setToken(null);
    setStatus('anonymous');
  }, []);

  const refresh = useCallback(async (): Promise<SessionUser | null> => {
    try {
      const me = await api.auth.me();
      const normalized = normalizeSessionUser(me);
      updateSessionUser(normalized);
      setUser(normalized);
      setToken(getSessionToken());
      setStatus('authenticated');
      return normalized;
    } catch {
      return null;
    }
  }, []);

  const value = useMemo<AuthContextValue>(() => {
    const role = user ? normalizeRole(user.role) : null;
    return {
      user,
      token,
      role,
      teamId: user?.teamId ?? null,
      status,
      isAuthenticated: status === 'authenticated' && !!user,
      isAdmin: canAccessAdmin(user),
      isManager: canAccessManager(user),
      canAccessAdmin: canAccessAdmin(user),
      canAccessAgent: canAccessAgent(user),
      canAccessManager: canAccessManager(user),
      login,
      verifyMfa,
      completeEnrollment,
      logout,
      refresh,
    };
  }, [user, token, status, login, verifyMfa, completeEnrollment, logout, refresh]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Accès au contexte. Lève si le composant est monté hors `AuthProvider`. */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth doit être utilisé dans un <AuthProvider>');
  }
  return context;
}
