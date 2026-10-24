import React from 'react';
import { Navigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { AcademyPage } from './academy/AcademyPage';
import { useAuth } from '../lib/auth';
import { ADMIN_HOME_PATH } from '../lib/permissions';

/**
 * Ce que l'écran décide de faire, selon la session.
 *
 * La décision est EXTRAITE de la page pour être testable sans navigateur :
 * c'est elle qui garantit qu'un admin n'atterrit jamais sur le parcours d'un
 * agent, et qu'un visiteur non authentifié est renvoyé vers la connexion.
 */
export type TrainingAccessDecision = 'allow' | 'redirect-admin' | 'redirect-login' | 'pending';

export function trainingAccessDecision(
  status: 'loading' | 'authenticated' | 'anonymous',
  isAdmin: boolean,
): TrainingAccessDecision {
  if (status === 'loading') return 'pending';
  if (status !== 'authenticated') return 'redirect-login';
  if (isAdmin) return 'redirect-admin';
  return 'allow';
}

/**
 * Où part quelqu'un que `/training` n'accueille pas.
 *
 * La destination est EXTRAITE de l'écran comme la décision : elle est
 * testable sans navigateur, et elle dit QUELQUE CHOSE — un admin est renvoyé
 * dans la zone d'administration, un visiteur anonyme vers la connexion. Une
 * redirection vers « nulle part » ne vaudrait pas mieux qu'une page blanche.
 */
export function trainingRedirectTarget(decision: TrainingAccessDecision): string | null {
  if (decision === 'redirect-admin') return ADMIN_HOME_PATH;
  if (decision === 'redirect-login') return '/login';
  return null;
}

/**
 * `/training` — L'ACADÉMIE DE FORMATION, côté agent.
 *
 * Cette page est un ESPACE AGENT : le parcours N1 est personnel (la
 * certification, les quiz, les jeux de rôle). Un administrateur n'y a rien à
 * faire et n'y doit pas atterrir : il est renvoyé vers son propre accueil.
 *
 * La garde est donc écrite DEUX fois, volontairement :
 *   - la ROUTE (`features/training.tsx`) marque `/training` `agentOnly` :
 *     l'anonyme part vers la connexion, l'admin vers la zone d'administration
 *     (Supervision), comme pour le cockpit agent ;
 *   - la PAGE répète le refus, pour rester sûre si elle est montée hors
 *     routeur (test, rendu statique) : l'admin y est renvoyé vers
 *     `/admin/pilotage`, son accueil. Les deux destinations sont dans la zone
 *     d'administration — seule la page connaît la sienne, la garde connaît
 *     celle du cockpit.
 */
export function TrainingPage() {
  const { status, isAdmin } = useAuth();
  const decision = trainingAccessDecision(status, isAdmin);
  const target = trainingRedirectTarget(decision);

  if (decision === 'pending') {
    return (
      <div className="flex min-h-64 items-center justify-center">
        <div className="flex animate-pulse items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Vérification de la session…
        </div>
      </div>
    );
  }

  if (target) {
    return <Navigate to={target} replace />;
  }

  return <AcademyPage />;
}
