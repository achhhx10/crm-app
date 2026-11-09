import React, { useCallback, useEffect, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Loader2, Send, Target, UserRound } from 'lucide-react';
import { AcademyPage } from './academy/AcademyPage';
import { TrainingFeedback, TrainingTabs, readTrainingTab, trainingTabParams } from './academy/TrainingFeedback';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Textarea } from '../components/ui/textarea';
import { api, userFacingErrorMessage, type TrainingRoleplayScenarioCard } from '../lib/api';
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

/* ------------------------------------------------------------------ *
 * MISES EN SITUATION — LES TROIS SCÉNARIOS OFFICIELS
 * ------------------------------------------------------------------ */

/** Libellé et ton d'une carte, dérivés de l'état renvoyé par le serveur. */
export function roleplayStateLabel(state: TrainingRoleplayScenarioCard['state']): {
  label: string;
  variant: 'outline' | 'info' | 'success' | 'destructive';
} {
  switch (state) {
    case 'published':
      return { label: 'Publié', variant: 'success' };
    case 'submitted':
      return { label: 'Soumis', variant: 'info' };
    case 'rejected':
      return { label: 'Refusé', variant: 'destructive' };
    case 'draft':
      return { label: 'Brouillon', variant: 'outline' };
    default:
      return { label: 'À faire', variant: 'outline' };
  }
}

/** Une carte de scénario : l'énoncé, ma réponse, le statut et l'action. */
export function RoleplayScenarioCardView({
  card,
  onSubmitted,
}: {
  card: TrainingRoleplayScenarioCard;
  onSubmitted: () => Promise<void> | void;
}) {
  const [response, setResponse] = useState(card.roleplay?.script ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = roleplayStateLabel(card.state);
  const canSubmit = card.state !== 'submitted' && card.state !== 'published';
  const trimmed = response.trim();

  const submit = useCallback(async () => {
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.training.createRoleplay({
        scenarioKey: card.key,
        response: trimmed,
        status: 'submitted',
      });
      await onSubmitted();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Envoi impossible. Réessayez.'));
    } finally {
      setBusy(false);
    }
  }, [busy, card.key, onSubmitted, trimmed]);

  return (
    <Card className="h-full" data-testid={`roleplay-card-${card.key}`}>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle className="text-base">{card.title}</CardTitle>
          <Badge variant={state.variant} data-testid={`roleplay-state-${card.key}`}>
            {state.label}
          </Badge>
        </div>
        <CardDescription>{card.objective}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Contexte
          </p>
          <p className="mt-1 text-muted-foreground">{card.context}</p>
        </div>
        <div className="flex items-start gap-2">
          <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Rôle du prospect
            </p>
            <p className="mt-1 text-muted-foreground">{card.prospectRole}</p>
          </div>
        </div>
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Critères d’évaluation
          </p>
          <ol className="mt-1 list-decimal space-y-1 pl-5 text-muted-foreground">
            {card.evaluationCriteria.map((criteria) => (
              <li key={criteria}>{criteria}</li>
            ))}
          </ol>
        </div>

        <details className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <summary className="cursor-pointer text-xs font-medium">
            Voir un exemple de bonne réponse
          </summary>
          <p className="mt-2 whitespace-pre-line text-muted-foreground">{card.sampleAnswer}</p>
        </details>

        {card.state === 'rejected' && card.roleplay?.feedback && (
          <p
            className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-sm"
            data-testid={`roleplay-feedback-${card.key}`}
          >
            <span className="font-medium">Retour de l’encadrant : </span>
            {card.roleplay.feedback}
          </p>
        )}

        {card.roleplay?.status === 'published' && card.roleplay.feedback && (
          <p className="rounded-md border border-success/30 bg-success/5 p-2 text-sm">
            <span className="font-medium">Retour de l’encadrant : </span>
            {card.roleplay.feedback}
            {card.roleplay.score !== null ? ` (${card.roleplay.score} %)` : ''}
          </p>
        )}

        {canSubmit ? (
          <div>
            <label
              className="block text-xs font-medium"
              htmlFor={`roleplay-response-${card.key}`}
            >
              Votre réponse écrite <span aria-hidden="true">*</span>
            </label>
            <Textarea
              id={`roleplay-response-${card.key}`}
              value={response}
              onChange={(event) => setResponse(event.target.value)}
              rows={5}
              className="mt-1"
              placeholder="Ce que vous diriez, mot pour mot…"
              data-testid={`roleplay-response-${card.key}`}
            />
            {error && (
              <p role="alert" className="mt-1 text-sm text-destructive">
                {error}
              </p>
            )}
            <Button
              type="button"
              size="sm"
              className="mt-2"
              onClick={() => void submit()}
              disabled={!trimmed || busy}
              loading={busy}
              data-testid={`roleplay-submit-${card.key}`}
            >
              {!busy && <Send className="h-4 w-4" aria-hidden="true" />}
              {card.state === 'rejected' ? 'Resoumettre' : 'Envoyer pour relecture'}
            </Button>
          </div>
        ) : (
          card.roleplay?.script && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Votre réponse
              </p>
              <p className="mt-1 whitespace-pre-line text-muted-foreground">
                {card.roleplay.script}
              </p>
            </div>
          )
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Le suivi des trois mises en situation exigées par le gate legacy.
 *
 * L'écran ne calcule aucun statut : il affiche celui du serveur. Un agent voit
 * donc exactement ce qui reste avant `canCall`, et l'admin relit ces mêmes
 * lignes dans sa console.
 */
export function RoleplayTrainingSection() {
  const [cards, setCards] = useState<TrainingRoleplayScenarioCard[]>([]);
  const [published, setPublished] = useState(0);
  const [required, setRequired] = useState(3);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const overview = await api.training.roleplayOverview();
      setCards(overview.scenarios);
      setPublished(overview.published);
      setRequired(overview.required);
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Suivi des mises en situation indisponible.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="space-y-3" data-testid="roleplay-training-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Target className="h-5 w-5 text-primary" aria-hidden="true" />
            Mises en situation
          </h2>
          <p className="text-sm text-muted-foreground">
            Trois réponses écrites, relues par votre encadrant. Elles comptent pour l’accès au
            phoning.
          </p>
        </div>
        <Badge variant={published >= required ? 'success' : 'outline'} data-testid="roleplay-progress">
          {published} / {required} publiées
        </Badge>
      </div>

      {loading && (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Chargement de vos mises en situation…
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          {error}{' '}
          <button type="button" className="underline" onClick={() => void load()}>
            Réessayer
          </button>
        </div>
      )}

      {!loading && !error && cards.length > 0 && (
        <div className="grid gap-3 lg:grid-cols-3">
          {cards.map((card) => (
            <RoleplayScenarioCardView key={card.key} card={card} onSubmitted={load} />
          ))}
        </div>
      )}

      {!loading && !error && cards.length > 0 && published >= required && (
        <p className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/5 p-3 text-sm">
          <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" />
          Les trois mises en situation sont publiées : votre accès au phoning est ouvert.
        </p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * PAGE
 * ------------------------------------------------------------------ */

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
        {tab === 'retours' ? (
          <TrainingFeedback />
        ) : (
          <div className="space-y-6">
            <RoleplayTrainingSection />
            <AcademyPage />
          </div>
        )}
      </div>
    </div>
  );
}
