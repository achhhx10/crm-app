import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, GraduationCap, MessageSquareQuote, RefreshCw } from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import {
  api,
  type CoachingReview,
  type TrainingV2Catalog,
  type TrainingV2CatalogModule,
} from '../../lib/api';
import {
  AGENT_ACADEMY_PATH,
  TRAINING_PARCOURS_TAB,
  TRAINING_RETOURS_TAB,
} from '../../lib/permissions';
import { AgentReviews } from '../CoachingPage';

/**
 * FORMATION — ONGLET « MES RETOURS ».
 *
 * La revue d'appel n'est pas un écran de consultation séparé : c'est un ACTE
 * DE FORMATION. L'agent lit ici les revues PUBLIÉES par son encadrant, avec
 * la date, l'appel, la note, les points forts, les axes et les tags — les
 * mêmes données que la fiche de coaching, sans aucun contrôle d'écriture.
 *
 * DEUX RÈGLES DE VÉRITÉ :
 *   1. un brouillon n'est JAMAIS rendu, même si un payload fautif en contient
 *      un (le serveur filtre déjà ; l'écran ne s'y fie pas seul) ;
 *   2. un lien vers un module n'est affiché QUE si la revue porte
 *      explicitement `moduleKey` (et éventuellement `lessonId`). Le serveur
 *      n'en envoie pas aujourd'hui : on n'invente donc AUCUNE correspondance
 *      entre un tag et un module. À défaut, on propose le module réellement
 *      recommandé par le parcours de l'agent (premier module commencé, sinon
 *      premier module non terminé).
 *
 * Les helpers sont purs (testables sans DOM) ; le conteneur ne fait que
 * charger les données.
 */

/* ------------------------------------------------------------------ *
 * Contrat d'URL — `?tab=parcours|retours`
 * ------------------------------------------------------------------ */

export type TrainingTab = 'parcours' | 'retours';

/** Onglets dans l'ordre d'affichage (le premier est le défaut). */
export const TRAINING_TABS: readonly TrainingTab[] = [
  TRAINING_PARCOURS_TAB,
  TRAINING_RETOURS_TAB,
];

export const TRAINING_TAB_LABELS: Record<TrainingTab, string> = {
  parcours: 'Parcours',
  retours: 'Mes retours',
};

/**
 * Lit l'onglet demandé. Une valeur absente ou inconnue retombe sur
 * « Parcours » : un signet abîmé ne peut pas produire d'écran vide.
 */
export function readTrainingTab(params: Pick<URLSearchParams, 'get'>): TrainingTab {
  const raw = params.get('tab');
  return raw === TRAINING_RETOURS_TAB ? 'retours' : 'parcours';
}

/**
 * Paramètres de recherche après un changement d'onglet.
 *
 * En revenant sur « Parcours » par l'onglet, on repart du catalogue : les
 * paramètres d'une leçon ouverte ne doivent pas transformer l'onglet en
 * « reprise de lecture » silencieuse. Les liens profonds d'un module
 * (`?tab=parcours&view=module&module=…`) sont, eux, construits ailleurs.
 */
export function trainingTabParams(current: URLSearchParams, tab: TrainingTab): URLSearchParams {
  const next = new URLSearchParams(current);
  next.set('tab', tab);
  if (tab === TRAINING_PARCOURS_TAB) {
    next.delete('view');
    next.delete('module');
    next.delete('lesson');
    next.delete('variant');
  }
  return next;
}

/* ------------------------------------------------------------------ *
 * Décisions pures
 * ------------------------------------------------------------------ */

/**
 * Les revues rendues côté agent : PUBLIÉES uniquement.
 *
 * Le serveur applique déjà ce filtre pour un agent ; cette seconde barrière
 * garantit qu'un brouillon ne puisse jamais apparaître si le payload change
 * (ou si la vue est montée avec des données de test).
 */
export function publishedReviewsOnly(reviews: readonly CoachingReview[]): CoachingReview[] {
  return reviews.filter((review) => review.status === 'published');
}

/** Tri décroissant sur la date de publication (repli : création, puis id). */
export function sortReviewsNewestFirst(reviews: readonly CoachingReview[]): CoachingReview[] {
  const time = (review: CoachingReview): number => {
    const raw = review.publishedAt ?? review.createdAt;
    const parsed = raw ? Date.parse(raw) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return [...reviews].sort((a, b) => time(b) - time(a) || b.id - a.id);
}

/**
 * Module réellement recommandé par le parcours.
 *
 * - un module COMMENCÉ (pourcentage > 0 ou statut `in_progress`) passe avant
 *   un module jamais ouvert : l'agent finit ce qu'il a commencé ;
 * - sinon le premier module non terminé dans l'ordre du programme ;
 * - `null` quand tout est terminé (on n'invente pas une étape).
 */
export function recommendedModule(
  modules: readonly TrainingV2CatalogModule[],
): TrainingV2CatalogModule | null {
  const incomplete = modules.filter(
    (module) => module.status !== 'completed' && module.percent < 100,
  );
  if (incomplete.length === 0) return null;

  const started = incomplete.filter(
    (module) => module.status === 'in_progress' || module.percent > 0,
  );
  const pool = started.length > 0 ? started : incomplete;
  return [...pool].sort((a, b) => a.orderIndex - b.orderIndex || a.id - b.id)[0] ?? null;
}

/**
 * Lien EXPLICITE d'une revue vers un module / une leçon.
 *
 * Le serveur de coaching ne porte pas encore cette relation. On lit donc des
 * champs optionnels, sans jamais déduire une correspondance depuis un tag,
 * une note ou un texte libre. Pas de champ → pas de lien.
 */
export interface ReviewTrainingTarget {
  moduleKey: string;
  moduleTitle: string | null;
  lessonId: number | null;
  lessonTitle: string | null;
}

type ReviewWithTrainingLink = CoachingReview & {
  moduleKey?: string | null;
  moduleTitle?: string | null;
  lessonId?: number | null;
  lessonTitle?: string | null;
};

export function reviewTrainingTarget(review: CoachingReview): ReviewTrainingTarget | null {
  const candidate = review as ReviewWithTrainingLink;
  const moduleKey = typeof candidate.moduleKey === 'string' ? candidate.moduleKey.trim() : '';
  if (!moduleKey) return null;

  const rawLessonId = candidate.lessonId;
  const lessonId =
    typeof rawLessonId === 'number' && Number.isInteger(rawLessonId) && rawLessonId > 0
      ? rawLessonId
      : null;

  return {
    moduleKey,
    moduleTitle:
      typeof candidate.moduleTitle === 'string' && candidate.moduleTitle.trim()
        ? candidate.moduleTitle.trim()
        : null,
    lessonId,
    lessonTitle:
      lessonId !== null && typeof candidate.lessonTitle === 'string' && candidate.lessonTitle.trim()
        ? candidate.lessonTitle.trim()
        : null,
  };
}

/** URL profonde du parcours vers un module (ou une leçon) précis. */
export function trainingTargetHref(target: ReviewTrainingTarget): string {
  const params = new URLSearchParams();
  params.set('tab', TRAINING_PARCOURS_TAB);
  params.set('view', target.lessonId !== null ? 'lesson' : 'module');
  params.set('module', target.moduleKey);
  if (target.lessonId !== null) params.set('lesson', String(target.lessonId));
  return `${AGENT_ACADEMY_PATH}?${params.toString()}`;
}

/**
 * Fenêtre de lecture des retours : les 12 derniers mois.
 *
 * L'API de coaching borne toute période à 366 jours ; on demande donc 365
 * jours glissants (aujourd'hui inclus) plutôt que de laisser le serveur
 * retomber sur ses 30 jours par défaut. Aucun retour n'est inventé au-delà.
 */
export function feedbackRange(now = new Date()): { from: string; to: string } {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 364);
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const iso = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { from: iso(from), to: iso(to) };
}

/* ------------------------------------------------------------------ *
 * Barre d'onglets — présentation pure
 * ------------------------------------------------------------------ */

export function TrainingTabs({
  tab,
  onChange,
}: {
  tab: TrainingTab;
  onChange: (next: TrainingTab) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Formation"
      className="flex flex-wrap gap-2 px-1"
      data-testid="training-tabs"
    >
      {TRAINING_TABS.map((value) => (
        <Button
          key={value}
          id={`training-tab-${value}`}
          role="tab"
          aria-selected={tab === value}
          aria-controls={`training-panel-${value}`}
          variant={tab === value ? 'default' : 'outline'}
          size="sm"
          onClick={() => onChange(value)}
          data-testid={`training-tab-${value}`}
        >
          {value === 'parcours' ? (
            <GraduationCap className="mr-1.5 h-4 w-4" aria-hidden="true" />
          ) : (
            <MessageSquareQuote className="mr-1.5 h-4 w-4" aria-hidden="true" />
          )}
          {TRAINING_TAB_LABELS[value]}
        </Button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Vue présentationnelle
 * ------------------------------------------------------------------ */

export function TrainingFeedbackView({
  reviews,
  catalog,
  loading,
  error,
  onRefresh,
}: {
  reviews: readonly CoachingReview[];
  catalog: TrainingV2Catalog | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const visible = publishedReviewsOnly(sortReviewsNewestFirst(reviews));
  const recommended = catalog ? recommendedModule(catalog.modules) : null;

  return (
    <section className="space-y-4" data-testid="training-feedback">
      <div className="px-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <MessageSquareQuote className="h-6 w-6 text-primary" aria-hidden="true" />
          Mes retours
        </h1>
        <p className="text-sm text-muted-foreground">
          Les revues d’appels publiées par votre encadrant. Chaque retour est un point de
          formation : points forts, axes de travail et tags pour progresser.
        </p>
        {!loading && (
          <p className="mt-1 text-xs text-muted-foreground">
            {visible.length === 0
              ? 'Aucune revue publiée sur les 12 derniers mois.'
              : `${visible.length} revue${visible.length > 1 ? 's' : ''} publiée${visible.length > 1 ? 's' : ''} sur les 12 derniers mois.`}
          </p>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" /> Réessayer
          </Button>
        </div>
      )}

      {recommended && (
        <Card data-testid="training-recommended-module">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="info">Module recommandé</Badge>
              <span className="text-xs text-muted-foreground">
                D’après votre parcours, pas d’après une revue en particulier.
              </span>
            </div>
            <CardTitle className="pt-1 text-base">{recommended.title}</CardTitle>
            <CardDescription>{recommended.objective}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-xs text-muted-foreground">
              {recommended.percent}% du module terminé
            </span>
            <Link
              to={trainingTargetHref({
                moduleKey: recommended.key,
                moduleTitle: recommended.title,
                lessonId: null,
                lessonTitle: null,
              })}
              className="inline-flex min-h-[44px] items-center gap-1 text-sm font-medium text-primary underline-offset-2 hover:underline"
            >
              {recommended.status === 'in_progress' ? 'Reprendre le module' : 'Ouvrir le module'}
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </CardContent>
        </Card>
      )}

      {(!error || visible.length > 0) && (
        <AgentReviews
          reviews={visible}
          loading={loading}
          onRefresh={onRefresh}
          renderReviewExtra={(review) => {
            const target = reviewTrainingTarget(review);
            if (!target) return null;
            const label = [target.moduleTitle ?? target.moduleKey, target.lessonTitle]
              .filter(Boolean)
              .join(' · ');
            return (
              <Link
                to={trainingTargetHref(target)}
                className="inline-flex min-h-[44px] items-center gap-1 text-sm font-medium text-primary underline-offset-2 hover:underline"
              >
                Revoir : {label}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            );
          }}
        />
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Conteneur
 * ------------------------------------------------------------------ */

export function TrainingFeedback() {
  const [reviews, setReviews] = useState<CoachingReview[]>([]);
  const [catalog, setCatalog] = useState<TrainingV2Catalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const range = feedbackRange();
    void Promise.allSettled([
      api.coaching.reviews(range),
      api.trainingV2.catalog(),
    ]).then(([reviewsResult, catalogResult]) => {
      if (cancelled) return;

      if (reviewsResult.status === 'fulfilled') {
        setReviews(reviewsResult.value.reviews ?? []);
      } else {
        setError(
          reviewsResult.reason instanceof Error
            ? reviewsResult.reason.message
            : 'Chargement de vos retours impossible.',
        );
      }

      // Le catalogue ne sert qu'à proposer un module ; son échec ne doit pas
      // masquer les retours déjà chargés.
      if (catalogResult.status === 'fulfilled') {
        setCatalog(catalogResult.value);
      }

      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const refresh = useCallback(() => setReloadToken((token) => token + 1), []);

  return (
    <TrainingFeedbackView
      reviews={reviews}
      catalog={catalog}
      loading={loading}
      error={error}
      onRefresh={refresh}
    />
  );
}
