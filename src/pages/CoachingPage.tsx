import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import {
  CheckCircle2,
  Clock,
  GraduationCap,
  Loader2,
  MessageSquareQuote,
  Pencil,
  PhoneCall,
  RefreshCw,
  Send,
  Sparkles,
  Star,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { ScreenTabs, TabPanel } from '../components/ui/screen-tabs';
import { Select } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useAuth } from '../lib/auth';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../lib/tabParams';
import {
  api,
  type CoachingCall,
  type CoachingReview,
  type CoachingSummary,
  type ManagerCallView,
  type TeamUser,
} from '../lib/api';
import {
  canEditCoaching,
  TRAINING_RETURNS_PATH,
  type CanonicalRole,
} from '../lib/permissions';
import { CALL_RESULTS, cn, formatDate, formatDuration } from '../lib/utils';

/**
 * COACHING 1.0 — L'ÉDITEUR de revues d'appels (encadrement).
 *
 * La revue d'appel est un ACTE DE FORMATION : elle ne se consulte plus dans un
 * écran agent séparé. `/coaching` est l'outil d'écriture de l'encadrement ;
 * l'agent lit ses retours publiés dans `/training?tab=retours`.
 *
 *   ADMIN   : compteurs d'équipe, filtres période/agent, onglets « Appels
 *             récents » et « Revues », éditeur (note 1–5, points forts, axes,
 *             tags) avec brouillon et publication — via `/api/coaching`.
 *   MANAGER : les appels de SON périmètre et les mêmes fonctions d'écriture,
 *             via l'API scopée `/api/manager` (le serveur reste la barrière).
 *   AGENT   : aucun accès. Il est redirigé vers l'onglet « Mes retours » de sa
 *             formation — le refus est écrit dans la route ET dans la page.
 *
 * Les helpers purs exportés ici (`coachingAccessDecision`, `scoreLabel`,
 * `parseTags`, `summaryTiles`…) sont testés unitairement en Node, sans DOM.
 */

/**
 * Ce que l'écran décide de faire, selon la session.
 *
 * L'admin ET le manager écrivent (chacun dans son périmètre serveur). L'agent
 * n'a plus d'écran ici : ses retours sont un onglet de sa formation. Une
 * session inconnue est traitée comme un agent, jamais comme un éditeur.
 */
export type CoachingAccessDecision =
  | 'allow-editor'
  | 'redirect-training'
  | 'redirect-login'
  | 'pending';

export function coachingAccessDecision(
  status: 'loading' | 'authenticated' | 'anonymous',
  role: CanonicalRole | null,
): CoachingAccessDecision {
  if (status === 'loading') return 'pending';
  if (status !== 'authenticated') return 'redirect-login';
  return canEditCoaching({ role }) ? 'allow-editor' : 'redirect-training';
}

/** Destination d'un utilisateur que `/coaching` n'accueille pas. */
export function coachingRedirectTarget(decision: CoachingAccessDecision): string | null {
  if (decision === 'redirect-training') return TRAINING_RETURNS_PATH;
  if (decision === 'redirect-login') return '/login';
  return null;
}

/** Rôle d'écriture, ou `null` si l'utilisateur n'est pas encadrant. */
export function coachingEditorRole(
  isAdmin: boolean,
  role: CanonicalRole | null,
): 'admin' | 'manager' | null {
  if (isAdmin) return 'admin';
  return role === 'manager' ? 'manager' : null;
}

/**
 * Un appel du périmètre manager, ramené à la forme commune de l'écran.
 *
 * L'API manager ne renvoie pas la note (elle n'est pas nécessaire pour
 * décider quoi revoir) : la ligne affiche le STATUT de la revue, jamais un
 * faux « 0/5 ». La note réelle est chargée à l'ouverture de l'éditeur.
 */
export function coachingCallFromManager(call: ManagerCallView): CoachingCall {
  return {
    id: call.id,
    contactId: call.contactId,
    contactName: call.contactName,
    agentId: call.agentId,
    agentName: call.agentName,
    result: call.result,
    duration: call.duration,
    notes: call.notes,
    date: call.date,
    campaignName: null,
    review: call.reviewId
      ? {
          id: call.reviewId,
          score: 0,
          status: call.reviewStatus === 'published' ? 'published' : 'draft',
        }
      : null,
  };
}

/**
 * Tuiles de l'encadrant manager, calculées sur les appels RÉELLEMENT chargés.
 *
 * Aucun chiffre d'équipe global n'est promis : le manager ne voit que son
 * périmètre, donc les compteurs portent sur ce périmètre.
 */
export function managerCallTiles(
  calls: readonly CoachingCall[],
): Array<{ label: string; value: string }> {
  const reviewed = calls.filter((call) => call.review !== null).length;
  const published = calls.filter((call) => call.review?.status === 'published').length;
  return [
    { label: 'Appels du périmètre', value: String(calls.length) },
    { label: 'Appels revus', value: String(reviewed) },
    { label: 'Brouillons', value: String(reviewed - published) },
    { label: 'Revues publiées', value: String(published) },
  ];
}

export const SCORE_LABELS: Record<number, string> = {
  1: 'À revoir',
  2: 'Insuffisant',
  3: 'Correct',
  4: 'Solide',
  5: 'Excellent',
};

export type Tab = TabOf<'coaching'>;

/** Onglets exposés tels quels au contrat d'URL (`?tab=`). */
export const COACHING_TABS = PAGE_TABS.coaching;

const COACHING_TAB_ITEMS: Array<{
  id: Tab;
  label: React.ReactNode;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'calls', label: 'Appels récents', icon: PhoneCall },
  { id: 'reviews', label: 'Revues', icon: MessageSquareQuote },
];

/** Libellé lisible d'une note, ou « Non noté » si absente. */
export function scoreLabel(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) return 'Non noté';
  return `${score} — ${SCORE_LABELS[Number(score)] ?? 'Note inconnue'}`;
}

/** Note moyenne formatée en français, jamais « NaN ». */
export function formatScoreAverage(value: number | null | undefined): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return n.toFixed(1).replace('.', ',');
}

/**
 * Découpe la saisie « tag1, tag2 » en tableau propre.
 *
 * Les doublons sont supprimés (comparaison insensible à la casse), les tags
 * vides ignorés et la liste plafonnée à 10 entrées de 40 caractères : les mêmes
 * bornes que le serveur, pour que l'écran n'envoie jamais un payload refusé.
 */
export function parseTags(raw: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of String(raw ?? '').split(',')) {
    const tag = part.trim().slice(0, 40);
    if (!tag) continue;
    const key = tag.toLocaleLowerCase('fr');
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 10) break;
  }
  return tags;
}

/** Tuiles de synthèse rendues en haut de page, indépendamment du DOM. */
export function summaryTiles(summary: CoachingSummary | null): Array<{ label: string; value: string }> {
  if (!summary) return [];
  if (summary.role === 'admin') {
    return [
      { label: 'Appels revus', value: String(summary.reviewedCalls) },
      { label: 'Note moyenne', value: formatScoreAverage(summary.averageScore) },
      { label: 'Brouillons', value: String(summary.drafts) },
      { label: 'Revues publiées', value: String(summary.published) },
    ];
  }
  return [
    { label: 'Revues publiées', value: String(summary.publishedCount) },
    { label: 'Note moyenne', value: formatScoreAverage(summary.averageScore) },
    { label: 'Dernière note', value: summary.latestScore === null ? '—' : `${summary.latestScore}/5` },
  ];
}

/** Bornes ISO locales d'une fenêtre glissante de `days` jours (aujourd'hui inclus). */
export function coachingRange(days: number, now = new Date()): { from: string; to: string } {
  const parsed = Number(days);
  const safeDays = Number.isFinite(parsed) ? Math.max(1, Math.min(366, Math.trunc(parsed))) : 30;
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (safeDays - 1));
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const iso = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { from: iso(from), to: iso(to) };
}

const PERIOD_OPTIONS = [
  { value: '7', label: '7 derniers jours' },
  { value: '30', label: '30 derniers jours' },
  { value: '90', label: '90 derniers jours' },
  { value: '180', label: '6 derniers mois' },
];

const SCORE_TONE: Record<number, 'destructive' | 'warning' | 'info' | 'success' | 'default'> = {
  1: 'destructive',
  2: 'warning',
  3: 'info',
  4: 'success',
  5: 'default',
};

function ScoreBadge({ score }: { score: number }) {
  return (
    <Badge variant={SCORE_TONE[score] ?? 'secondary'} className="whitespace-nowrap">
      {score}/5 · {SCORE_LABELS[score] ?? 'Note'}
    </Badge>
  );
}

function StatusBadge({ status }: { status: 'draft' | 'published' }) {
  return status === 'published' ? (
    <Badge variant="success" className="gap-1">
      <CheckCircle2 className="h-3 w-3" aria-hidden="true" /> Publiée
    </Badge>
  ) : (
    <Badge variant="outline" className="gap-1">
      <Clock className="h-3 w-3" aria-hidden="true" /> Brouillon
    </Badge>
  );
}

function SummaryCards({
  summary,
  tilesOverride,
}: {
  summary: CoachingSummary | null;
  tilesOverride?: Array<{ label: string; value: string }>;
}) {
  const tiles = tilesOverride ?? summaryTiles(summary);
  if (tiles.length === 0) {
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, index) => (
          <Skeleton key={index} className="h-24 w-full rounded-lg" />
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {tiles.map((tile) => (
        <Card key={tile.label}>
          <CardContent className="p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{tile.label}</p>
            <p className="mt-1 text-2xl font-bold tabular-nums">{tile.value}</p>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

interface EditorState {
  call: CoachingCall;
  review: CoachingReview | null;
  loadingReview: boolean;
}

export function CoachingPage() {
  const { status, isAdmin, role } = useAuth();
  const decision = coachingAccessDecision(status, role);
  const editorRole = coachingEditorRole(isAdmin, role);

  const [periodDays, setPeriodDays] = useState('30');
  const [agentFilter, setAgentFilter] = useState('');
  const [agents, setAgents] = useState<TeamUser[]>([]);
  // L'onglet vit dans l'URL : F5, Retour et partage conservent la même vue.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('coaching', searchParams);
  const selectTab = (next: Tab) =>
    setSearchParams((prev) => withTab('coaching', prev, next));

  const [summary, setSummary] = useState<CoachingSummary | null>(null);
  const [calls, setCalls] = useState<CoachingCall[]>([]);
  const [reviews, setReviews] = useState<CoachingReview[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [publishingId, setPublishingId] = useState<number | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);

  const range = useMemo(() => coachingRange(Number(periodDays)), [periodDays]);

  const load = useCallback(async () => {
    // La page répète le refus de la route : montée hors routeur, elle ne
    // déclenche AUCUNE requête pour un agent.
    if (editorRole === null) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      if (editorRole === 'admin') {
        const [nextSummary, nextCalls, nextReviews] = await Promise.all([
          api.coaching.summary(range),
          api.coaching.calls({
            ...range,
            agentId: agentFilter ? Number(agentFilter) : undefined,
            limit: 100,
          }),
          api.coaching.reviews({
            ...range,
            agentId: agentFilter ? Number(agentFilter) : undefined,
          }),
        ]);
        setSummary(nextSummary);
        setCalls(nextCalls.calls ?? []);
        setReviews(nextReviews.reviews ?? []);
      } else {
        // Manager : l'API globale est admin-only. On lit SON périmètre via
        // `/api/manager` (mêmes droits d'écriture, appliqués par le serveur).
        const nextCalls = await api.manager.calls({
          agentId: agentFilter ? Number(agentFilter) : undefined,
          limit: 100,
        });
        setSummary(null);
        setCalls((nextCalls.calls ?? []).map(coachingCallFromManager));
        setReviews([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement du coaching impossible.');
    } finally {
      setLoading(false);
    }
  }, [editorRole, range, agentFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadAgents = useCallback(async () => {
    if (editorRole === null) return;
    try {
      if (editorRole === 'admin') {
        const users = await api.auth.users();
        setAgents(users.filter((user) => !user.disabledAt));
      } else {
        const overview = await api.manager.overview();
        setAgents(
          overview.agents.map((agent) => ({
            id: agent.id,
            name: agent.name,
            email: agent.email,
            role: 'agent' as const,
            teamId: agent.teamId,
            departmentId: agent.departmentId,
            country: agent.country,
            disabledAt: null,
          })),
        );
      }
    } catch {
      // Le filtre agent est un confort : la page reste utilisable sans lui.
    }
  }, [editorRole]);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const openEditor = useCallback(async (call: CoachingCall) => {
    const reviewRef = call.review;
    setEditor({ call, review: null, loadingReview: Boolean(reviewRef) });
    if (!reviewRef) return;
    try {
      const full = await api.coaching.review(reviewRef.id);
      setEditor({ call, review: full, loadingReview: false });
    } catch (err) {
      setEditor({ call, review: null, loadingReview: false });
      setError(err instanceof Error ? err.message : 'Revue illisible.');
    }
  }, []);

  const openEditorFromReview = useCallback((review: CoachingReview) => {
    const call: CoachingCall = {
      id: review.call.id,
      contactId: review.call.contactId,
      contactName: review.call.contactName,
      agentId: review.agentId,
      agentName: review.agentName,
      result: review.call.result,
      duration: review.call.duration,
      notes: review.call.notes,
      date: review.call.date,
      campaignName: review.call.campaignName,
      review: { id: review.id, score: review.score, status: review.status },
    };
    setEditor({ call, review, loadingReview: false });
  }, []);

  const saveReview = useCallback(
    async (input: {
      score: number;
      strengths: string;
      improvements: string;
      tagsRaw: string;
      publish: boolean;
    }) => {
      if (!editor) return;
      setSaving(true);
      setError(null);
      try {
        const payload = {
          score: input.score,
          strengths: input.strengths.trim() ? input.strengths.trim() : null,
          improvements: input.improvements.trim() ? input.improvements.trim() : null,
          tags: parseTags(input.tagsRaw),
          publish: input.publish,
        };
        if (editorRole === 'admin') {
          if (editor.review) {
            await api.coaching.updateReview(editor.review.id, payload);
          } else {
            await api.coaching.createReview({ callId: editor.call.id, ...payload });
          }
        } else if (editor.review) {
          await api.manager.updateReview(editor.review.id, payload);
        } else {
          await api.manager.review({ callId: editor.call.id, ...payload });
        }
        setEditor(null);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Enregistrement impossible.');
      } finally {
        setSaving(false);
      }
    },
    [editor, editorRole, load],
  );

  const publishDraft = useCallback(
    async (review: CoachingReview) => {
      setPublishingId(review.id);
      setError(null);
      try {
        await api.coaching.updateReview(review.id, { publish: true });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Publication impossible.');
      } finally {
        setPublishingId(null);
      }
    },
    [load],
  );

  /* ---------------- Accès ---------------- */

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

  const redirect = coachingRedirectTarget(decision);
  if (redirect) {
    return <Navigate to={redirect} replace />;
  }

  const effectiveTab: Tab = editorRole === 'admin' ? tab : 'calls';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="px-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold">
            <GraduationCap className="h-6 w-6 text-primary" aria-hidden="true" />
            Revues d’appels
          </h1>
          <p className="text-sm text-muted-foreground">
            {editorRole === 'admin'
              ? 'Revoyez les appels récents, notez-les et publiez un feedback actionnable.'
              : 'Revoyez les appels de votre périmètre, notez-les et publiez un feedback actionnable.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 px-1">
          {editorRole === 'admin' && (
            <>
              <label className="text-xs font-medium text-muted-foreground" htmlFor="coaching-period">
                Période
              </label>
              <Select
                id="coaching-period"
                className="h-9 w-auto min-w-[10rem]"
                value={periodDays}
                onChange={(event) => setPeriodDays(event.target.value)}
              >
                {PERIOD_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
            </>
          )}
          <label className="text-xs font-medium text-muted-foreground" htmlFor="coaching-agent">
            Agent
          </label>
          <Select
            id="coaching-agent"
            className="h-9 w-auto min-w-[10rem]"
            value={agentFilter}
            onChange={(event) => setAgentFilter(event.target.value)}
          >
            <option value="">Tous les agents</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agent.name}</option>
            ))}
          </Select>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn('mr-1.5 h-4 w-4', loading && 'animate-spin')} aria-hidden="true" />
            Actualiser
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <SummaryCards
        summary={summary}
        tilesOverride={editorRole === 'manager' ? managerCallTiles(calls) : undefined}
      />

      {editorRole === 'admin' ? (
        <>
          <ScreenTabs
            idPrefix="coaching"
            ariaLabel="Sections de coaching"
            tabs={COACHING_TAB_ITEMS.map((entry) => ({
              ...entry,
              label: (
                <>
                  {entry.label}
                  <span className="ml-2 rounded-full bg-background/20 px-1.5 text-xs tabular-nums">
                    {entry.id === 'calls' ? calls.length : reviews.length}
                  </span>
                </>
              ),
            }))}
            value={effectiveTab}
            onChange={selectTab}
          />

          <TabPanel idPrefix="coaching" tab="calls" active={effectiveTab === 'calls'}>
            <RecentCallsTab calls={calls} loading={loading} onEdit={openEditor} />
          </TabPanel>
          <TabPanel idPrefix="coaching" tab="reviews" active={effectiveTab === 'reviews'}>
            <ReviewsTab
              reviews={reviews}
              loading={loading}
              publishingId={publishingId}
              onEdit={openEditorFromReview}
              onPublish={publishDraft}
            />
          </TabPanel>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">Appels de votre périmètre</h2>
            <span className="text-xs text-muted-foreground">
              Créez ou mettez à jour une revue. Publier la rend visible à l’agent ; un brouillon reste interne.
            </span>
          </div>
          <RecentCallsTab
            calls={calls}
            loading={loading}
            onEdit={openEditor}
            showScores={false}
          />
        </>
      )}

      <ReviewEditorDialog
        editor={editor}
        saving={saving}
        onClose={() => setEditor(null)}
        onSave={saveReview}
      />
    </div>
  );
}

export function AgentReviews({
  reviews,
  loading,
  onRefresh,
  renderReviewExtra,
}: {
  reviews: CoachingReview[];
  loading: boolean;
  onRefresh: () => void;
  /**
   * Complément optionnel sous une revue (ex. lien explicite vers un module).
   * La vue de formation s'en sert ; la page de coaching ne l'utilise pas.
   */
  renderReviewExtra?: (review: CoachingReview) => React.ReactNode;
}) {
  if (loading) {
    return (
      <div className="space-y-3">
        {Array.from({ length: 3 }).map((_, index) => (
          <Skeleton key={index} className="h-32 w-full rounded-lg" />
        ))}
      </div>
    );
  }

  if (reviews.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Sparkles className="h-6 w-6" aria-hidden="true" />
          </span>
          <div>
            <p className="font-semibold">Aucun feedback publié pour le moment</p>
            <p className="mt-1 max-w-md text-sm text-muted-foreground">
              Vos appels continuent d&apos;être suivis. Dès qu&apos;un responsable publie une revue,
              elle apparaîtra ici avec sa note, ses points forts et ses axes de progression.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" /> Actualiser
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      {reviews.map((review) => (
        <Card key={review.id}>
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <ScoreBadge score={review.score} />
                <Badge variant="secondary">{review.call.contactName ?? 'Prospect'}</Badge>
                <span className="text-xs text-muted-foreground">
                  Appel du {formatDate(review.call.date)}
                </span>
              </div>
              <span className="text-xs text-muted-foreground">
                Publié le {formatDate(review.publishedAt)}
              </span>
            </div>
          </CardHeader>
          <CardContent className="space-y-3 pt-1">
            {review.strengths && (
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-emerald-600">Points forts</p>
                <p className="mt-0.5 whitespace-pre-line text-sm">{review.strengths}</p>
              </div>
            )}
            {review.improvements && (
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-primary">Axes d&apos;amélioration</p>
                <p className="mt-0.5 whitespace-pre-line text-sm">{review.improvements}</p>
              </div>
            )}
            {review.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {review.tags.map((tag) => (
                  <Badge key={tag} variant="outline">{tag}</Badge>
                ))}
              </div>
            )}
            {renderReviewExtra?.(review)}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

export function RecentCallsTab({
  calls,
  loading,
  onEdit,
  showScores = true,
}: {
  calls: CoachingCall[];
  loading: boolean;
  onEdit: (call: CoachingCall) => void;
  /** Le manager ne reçoit pas la note dans la liste : on n'affiche pas 0/5. */
  showScores?: boolean;
}) {
  if (loading) {
    return (
      <Card>
        <CardContent className="space-y-3 p-4">
          {Array.from({ length: 5 }).map((_, index) => (
            <Skeleton key={index} className="h-10 w-full" />
          ))}
        </CardContent>
      </Card>
    );
  }

  if (calls.length === 0) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          Aucun appel sur cette période. Élargissez la période ou choisissez un autre agent.
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="p-0">
        <Table
          caption="Appels récents à revoir"
          density="compact"
          className="min-w-[46rem] text-sm"
        >
          <TableHeader className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <TableRow>
              <TableHead className="px-4 py-2.5 font-semibold">Date</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Contact</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Agent</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Résultat</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Durée</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Revue</TableHead>
              <TableHead className="px-4 py-2.5 text-right font-semibold">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {calls.map((call) => (
              <TableRow key={call.id} className="border-b last:border-0 hover:bg-muted/30">
                <TableCell className="whitespace-nowrap px-4 py-3 text-muted-foreground">{formatDate(call.date)}</TableCell>
                <TableCell className="px-4 py-3 font-medium">{call.contactName ?? 'Prospect supprimé'}</TableCell>
                <TableCell className="px-4 py-3 text-muted-foreground">{call.agentName ?? '—'}</TableCell>
                <TableCell className="px-4 py-3">
                  <Badge variant="secondary">{CALL_RESULTS[call.result] ?? call.result}</Badge>
                </TableCell>
                <TableCell className="whitespace-nowrap px-4 py-3 text-muted-foreground">{formatDuration(call.duration)}</TableCell>
                <TableCell className="px-4 py-3">
                  {call.review ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {showScores && <ScoreBadge score={call.review.score} />}
                      <StatusBadge status={call.review.status} />
                    </div>
                  ) : (
                    <Badge variant="outline">À revoir</Badge>
                  )}
                </TableCell>
                <TableCell className="px-4 py-3 text-right">
                  <Button variant="outline" size="sm" onClick={() => onEdit(call)}>
                    <Pencil className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    {call.review ? 'Modifier la revue' : 'Créer la revue'}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export function ReviewsTab({
  reviews,
  loading,
  publishingId,
  onEdit,
  onPublish,
}: {
  reviews: CoachingReview[];
  loading: boolean;
  publishingId: number | null;
  onEdit: (review: CoachingReview) => void;
  onPublish: (review: CoachingReview) => void;
}) {
  if (loading) {
    return (
      <Card>
        <CardContent className="space-y-3 p-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <Skeleton key={index} className="h-12 w-full" />
          ))}
        </CardContent>
      </Card>
    );
  }

  if (reviews.length === 0) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          Aucune revue sur cette période. Créez-en une depuis l&apos;onglet « Appels récents ».
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="p-0">
        <Table
          caption="Revues de coaching"
          density="compact"
          className="min-w-[52rem] text-sm"
        >
          <TableHeader className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <TableRow>
              <TableHead className="px-4 py-2.5 font-semibold">Note</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Agent</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Contact</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Appel</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Statut</TableHead>
              <TableHead className="px-4 py-2.5 font-semibold">Publiée le</TableHead>
              <TableHead className="px-4 py-2.5 text-right font-semibold">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {reviews.map((review) => (
              <TableRow key={review.id} className="border-b last:border-0 hover:bg-muted/30">
                <TableCell className="px-4 py-3"><ScoreBadge score={review.score} /></TableCell>
                <TableCell className="px-4 py-3 font-medium">{review.agentName ?? '—'}</TableCell>
                <TableCell className="px-4 py-3">{review.call.contactName ?? 'Prospect supprimé'}</TableCell>
                <TableCell className="whitespace-nowrap px-4 py-3 text-muted-foreground">{formatDate(review.call.date)}</TableCell>
                <TableCell className="px-4 py-3"><StatusBadge status={review.status} /></TableCell>
                <TableCell className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                  {review.publishedAt ? formatDate(review.publishedAt) : '—'}
                </TableCell>
                <TableCell className="px-4 py-3">
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button variant="outline" size="sm" onClick={() => onEdit(review)}>
                      <Pencil className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> Modifier
                    </Button>
                    {review.status === 'draft' && (
                      <Button
                        size="sm"
                        onClick={() => onPublish(review)}
                        disabled={publishingId === review.id}
                      >
                        <Send className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                        {publishingId === review.id ? 'Publication…' : 'Publier'}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function ReviewEditorDialog({
  editor,
  saving,
  onClose,
  onSave,
}: {
  editor: EditorState | null;
  saving: boolean;
  onClose: () => void;
  onSave: (input: {
    score: number;
    strengths: string;
    improvements: string;
    tagsRaw: string;
    publish: boolean;
  }) => Promise<void>;
}) {
  const [score, setScore] = useState(3);
  const [strengths, setStrengths] = useState('');
  const [improvements, setImprovements] = useState('');
  const [tagsRaw, setTagsRaw] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const callId = editor?.call.id ?? null;
  const reviewId = editor?.review?.id ?? null;

  useEffect(() => {
    if (!editor) return;
    setScore(editor.review?.score ?? 3);
    setStrengths(editor.review?.strengths ?? '');
    setImprovements(editor.review?.improvements ?? '');
    setTagsRaw((editor.review?.tags ?? []).join(', '));
    setFormError(null);
  }, [editor, callId, reviewId]);

  const submit = async (publish: boolean) => {
    if (score < 1 || score > 5) {
      setFormError('Choisissez une note entre 1 et 5.');
      return;
    }
    if (!publish && !strengths.trim() && !improvements.trim()) {
      setFormError('Renseignez au moins un point fort ou un axe d’amélioration avant d’enregistrer.');
      return;
    }
    setFormError(null);
    await onSave({ score, strengths, improvements, tagsRaw, publish });
  };

  return (
    <Dialog open={Boolean(editor)} onClose={onClose} className="max-w-xl">
      <DialogHeader>
        <DialogTitle>
          {editor?.review ? 'Modifier la revue' : 'Créer une revue de coaching'}
        </DialogTitle>
        {editor && (
          <p className="text-sm text-muted-foreground">
            {editor.call.contactName ?? 'Prospect'} · appel du {formatDate(editor.call.date)}
            {editor.call.agentName ? ` · ${editor.call.agentName}` : ''}
          </p>
        )}
      </DialogHeader>

      {editor?.loadingReview ? (
        <div className="mt-4 space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : (
        <form
          className="mt-4 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <fieldset>
            <legend className="text-sm font-medium">Note de l&apos;appel</legend>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-5" role="radiogroup" aria-label="Note de 1 à 5">
              {[1, 2, 3, 4, 5].map((value) => (
                <label
                  key={value}
                  className={cn(
                    'flex cursor-pointer flex-col items-center gap-1 rounded-lg border p-2 text-center text-xs transition-colors',
                    score === value
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-input hover:bg-muted/50',
                  )}
                >
                  <input
                    type="radio"
                    name="coaching-score"
                    value={value}
                    checked={score === value}
                    onChange={() => setScore(value)}
                    className="sr-only"
                  />
                  <span className="text-base font-bold">{value}</span>
                  <span>{SCORE_LABELS[value]}</span>
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
              Note sélectionnée : {scoreLabel(score)}
            </p>
          </fieldset>

          <div>
            <label htmlFor="coaching-strengths" className="text-sm font-medium">Points forts</label>
            <textarea
              id="coaching-strengths"
              value={strengths}
              onChange={(event) => setStrengths(event.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="Ce qui a bien fonctionné pendant l’appel…"
              className="mt-1 flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
          </div>

          <div>
            <label htmlFor="coaching-improvements" className="text-sm font-medium">Axes d&apos;amélioration</label>
            <textarea
              id="coaching-improvements"
              value={improvements}
              onChange={(event) => setImprovements(event.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="Une action concrète à travailler sur le prochain appel…"
              className="mt-1 flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
          </div>

          <div>
            <label htmlFor="coaching-tags" className="text-sm font-medium">Tags</label>
            <input
              id="coaching-tags"
              type="text"
              value={tagsRaw}
              onChange={(event) => setTagsRaw(event.target.value)}
              placeholder="écoute, découverte, closing (séparés par des virgules)"
              className="mt-1 flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
            <p className="mt-1 text-xs text-muted-foreground">10 tags maximum, 40 caractères par tag.</p>
          </div>

          {formError && (
            <p role="alert" className="text-sm text-destructive">{formError}</p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Annuler
            </Button>
            <Button type="submit" variant="secondary" disabled={saving}>
              Enregistrer le brouillon
            </Button>
            <Button type="button" onClick={() => void submit(true)} disabled={saving}>
              <Star className="mr-1.5 h-4 w-4" aria-hidden="true" />
              {saving ? 'Enregistrement…' : 'Publier'}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

export default CoachingPage;
