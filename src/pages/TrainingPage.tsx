import React from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { AcademyPage } from './academy/AcademyPage';
import { TrainingFeedback, TrainingTabs, readTrainingTab, trainingTabParams } from './academy/TrainingFeedback';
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
 * `/training` — LA FORMATION DE L'AGENT, EN DEUX ONGLETS.
 *
 * La revue d'appel est un acte de formation, pas un écran passif séparé.
 * L'écran porte donc :
 *   - « Parcours » (défaut) : l'académie N1 — modules, quiz, jeux de rôle,
 *     examens ;
 *   - « Mes retours » (`?tab=retours`) : les revues d'appels PUBLIÉES par
 *     l'encadrant, avec la note, les points forts, les axes et les tags.
 *
 * L'onglet vit dans l'URL : F5, Retour et un lien de notification vers
 * `/coaching` retrouvent le même écran (la route `/coaching` redirige un agent
 * ici). Une valeur absente ou inconnue retombe sur « Parcours ».
 *
 * Cette page est un ESPACE AGENT : un administrateur n'y a rien à faire et est
 * renvoyé vers son propre accueil. La garde est écrite DEUX fois, volontairement
 * (route `agentOnly` + page), comme pour le cockpit agent.
 */
export function TrainingPage() {
  const { status, isAdmin } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const decision = trainingAccessDecision(status, isAdmin);
  const target = trainingRedirectTarget(decision);
  const tab = readTrainingTab(searchParams);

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

  return (
    <div className="space-y-4">
      <TrainingTabs
        tab={tab}
        onChange={(next) => setSearchParams((previous) => trainingTabParams(previous, next))}
      />
      <div
        role="tabpanel"
        id={`training-panel-${tab}`}
        aria-labelledby={`training-tab-${tab}`}
      >
        {tab === 'retours' ? <TrainingFeedback /> : <AcademyPage />}
      </div>
    </div>
  );
}
