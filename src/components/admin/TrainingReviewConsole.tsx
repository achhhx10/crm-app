import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../lib/utils';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Eye,
  FileWarning,
  GraduationCap,
  Loader2,
  LockKeyhole,
  RefreshCw,
  ShieldAlert,
  Store,
  Undo2,
  UserX,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  api,
  type TrainingAdminOverview,
  type TrainingMissingItem,
  type TrainingV2AdminConsole,
  type TrainingV2AdminMarketApproval,
  type TrainingV2AdminProgram,
  type TrainingV2AdminProgramDetail,
  type TrainingV2AdminPublication,
  type TrainingV2GradeResult,
  type TrainingV2MarketApproval,
  type TrainingV2PendingManualAttempt,
  type TrainingV2PublicationResult,
  type TrainingV2ReviewItem,
  type TrainingV2Stats,
} from '../../lib/api';
import { useToast } from '../ui/toast';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Skeleton } from '../ui/skeleton';
import {
  MARKET_STATUSES,
  REVIEW_STATUSES,
  TRAINING_LOCALES,
  TRAINING_MARKETS,
  assessmentTypeLabel,
  buildMarketMatrix,
  countByStatus,
  displayCount,
  filterReviewItems,
  formatDate,
  formatDateTime,
  formatPercent,
  isModuleReviewItem,
  latestPublicationByProgram,
  localeLabel,
  marketKey,
  marketLabel,
  marketStatusLabel,
  marketStatusVariant,
  moduleKeyFromReviewItem,
  pendingManualAttempts,
  programStatusLabel,
  programStatusVariant,
  publicationBlockers,
  reviewContext,
  reviewItemKind,
  reviewItemTitle,
  reviewKindLabel,
  reviewStatusLabel,
  reviewStatusVariant,
  sumProgramReviews,
  type MarketCell,
  type MarketStatus,
  type PublicationBlocker,
  type ReviewStatus,
} from './trainingReview';

/**
 * ============================================================================
 * CONSOLE DE REVUE ET PUBLICATION — FORMATION V2
 * ============================================================================
 *
 * Cette console ne MODIFIE aucun contenu : le pack importé reste la source.
 * Elle permet de relire ce qui a été importé, de statuer sur les marchés, puis
 * de publier une locale. La publication est l'acte fort :
 *
 *   - le programme devient visible des agents ;
 *   - l'ancien programme publié de la locale est archivé ;
 *   - TOUTES les certifications N1 actives sont révoquées ;
 *   - les agents doivent repasser le parcours.
 *
 * ---------------------------------------------------------------------------
 * AUCUN CORRIGÉ DANS LE NAVIGATEUR
 * ---------------------------------------------------------------------------
 *
 * Le serveur ne transmet ni `correct_index`, ni clé de notation, ni rubrique.
 * Cette console ne les reconstitue pas et n'affiche aucun aperçu de correction.
 * L'aperçu est structurel : volumes, modules connus, file de revue.
 */

const FIELD_CLASS =
  'flex min-h-[44px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return 'Erreur inconnue';
}

/** Les détails de refus du serveur (liste de ce qui manque) sont lisibles. */
function publicationErrorMessage(error: unknown): string {
  const base = errorMessage(error);
  if (!(error instanceof ApiError)) return base;
  const details = error.payload?.details as
    | { blockers?: Array<{ message?: string; count?: number }> }
    | undefined;
  if (!details?.blockers?.length) return base;
  const blockers = details.blockers
    .map((blocker) => {
      const count = typeof blocker.count === 'number' ? ` (${blocker.count})` : '';
      return `${blocker.message ?? 'Condition non remplie'}${count}`;
    })
    .join(' · ');
  return `${base} — ${blockers}`;
}

/* ========================================================================== *
 * VOCABULAIRE AFFICHÉ — LES CODES RESTENT INTERNES
 * ========================================================================== */

/**
 * Traduit un libellé technique en mot d'écran.
 *
 * Les codes de l'API (`quiz`, `simulation`, `roleplay`) sont inchangés : seule
 * leur mise en mots change. « N1 », « QCM », « quiz », « jeu de rôle » et
 * « simulation » ne doivent jamais rester un libellé primaire.
 */
export function trainingTermLabel(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .replace(/\bQCM\b/g, 'Exercice')
    .replace(/\bQuiz\b/g, 'Exercice')
    .replace(/\bquiz\b/g, 'exercice')
    .replace(/\bjeux de rôle\b/gi, 'mises en situation')
    .replace(/\bjeu de rôle\b/gi, 'mise en situation')
    .replace(/\bSimulations\b/g, 'Mises en situation')
    .replace(/\bSimulation\b/g, 'Mise en situation')
    .replace(/\bsimulations\b/g, 'mises en situation')
    .replace(/\bsimulation\b/g, 'mise en situation')
    .replace(/\bModules\b/g, 'Leçons')
    .replace(/\bmodules\b/g, 'leçons')
    .replace(/\bModule\b/g, 'Leçon')
    .replace(/\bmodule\b/g, 'leçon')
    .replace(/\bN1\b/g, 'Formation initiale');
}

/**
 * Ce qui manque, dit avec les mots de l'écran.
 *
 * Le serveur envoie des libellés construits sur les codes internes
 * (`module_not_completed`, `quiz_not_passed`, `roleplays_missing`). On garde
 * ces codes pour la logique et on ne traduit que le texte affiché.
 */
export function trainingMissingLabel(
  item: Pick<TrainingMissingItem, 'code' | 'label'>,
): string {
  switch (item.code) {
    case 'module_not_completed':
      return item.label.replace(/^Module/, 'Leçon').replace(/non terminé$/, 'non terminée');
    case 'quiz_not_passed':
      return item.label.replace(/^Quiz/, 'Exercice').replace(/non réussi$/, 'non validé');
    case 'roleplays_missing':
      return item.label
        .replace(/^(\d+) jeux de rôle à publier$/, '$1 mises en situation à valider')
        .replace(/^1 jeu de rôle à publier$/, '1 mise en situation à valider')
        .replace(/^jeux de rôle/, 'mises en situation')
        .replace(/^jeu de rôle/, 'mise en situation');
    case 'certification_revoked':
      return 'Formation initiale révoquée — parcours à refaire';
    default:
      return trainingTermLabel(item.label);
  }
}

/** Type d'évaluation lisible (les codes `quiz`/`simulation` restent internes). */
export function trainingAssessmentTypeLabel(type: string | null | undefined): string {
  return trainingTermLabel(assessmentTypeLabel(type));
}

/** Type d'entrée de revue lisible. */
export function trainingReviewKindDisplayLabel(kind: string | null | undefined): string {
  return trainingTermLabel(reviewKindLabel(kind));
}

/* ========================================================================== *
 * DIALOGUE ACCESSIBLE
 * ========================================================================== */

/**
 * Dialogue nommé et piégeant le focus.
 *
 * Le composant générique `ui/dialog` ne porte pas `aria-labelledby` : on ne
 * peut donc pas y désigner le titre. Ici, l'identifiant du titre est OBLIGATOIRE,
 * ce qui garantit qu'aucune fenêtre ne s'ouvre sans nom accessible.
 */
export function AdminDialog({
  open,
  onClose,
  labelledBy,
  describedBy,
  children,
  className = '',
}: {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  describedBy?: string;
  children: React.ReactNode;
  className?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const first = panel.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
      (first ?? panel).focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      if (focusables.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === panel) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown, true);
      openerRef.current?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center p-2 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div className="absolute inset-0 bg-foreground/40 backdrop-blur-sm" aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        className={cn('relative z-10 max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xl focus:outline-none sm:p-6', className)}
      >
        {children}
        <button
          type="button"
          onClick={onClose}
          aria-label="Fermer la fenêtre"
          className="absolute right-2 top-2 inline-flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function DialogFooter({ children }: { children: React.ReactNode }) {
  return <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{children}</div>;
}

function DialogError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
    >
      {message}
    </p>
  );
}

/* ========================================================================== *
 * BANDEAU D'ERREUR ET COMPTEURS
 * ========================================================================== */

export function TrainingErrorBanner({
  errors,
  onRetry,
  busy = false,
}: {
  errors: string[];
  onRetry: () => void;
  busy?: boolean;
}) {
  if (errors.length === 0) return null;
  return (
    <div
      role="alert"
      data-testid="training-error-banner"
      className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 sm:p-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          <div>
            <p className="text-sm font-medium text-destructive">
              Certaines données n’ont pas pu être chargées.
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
              {errors.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={busy}>
          {busy ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
          )}
          Réessayer
        </Button>
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  hint,
  icon: Icon,
  testId,
  tone = 'default',
}: {
  label: string;
  value: string;
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
  testId: string;
  tone?: 'default' | 'warning' | 'danger';
}) {
  const toneClass =
    tone === 'danger' ? 'text-destructive' : tone === 'warning' ? 'text-warning' : 'text-primary';
  return (
    <div className="rounded-lg border border-border p-3" data-testid={testId}>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className={`h-3.5 w-3.5 ${toneClass}`} aria-hidden="true" />
        {label}
      </p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function TrainingReadinessSummary({
  stats,
  programs,
  overview,
  reviewCounts,
}: {
  stats: TrainingV2Stats | null;
  programs: TrainingV2AdminProgram[] | null;
  overview: TrainingAdminOverview | null;
  reviewCounts: Record<ReviewStatus, number | null>;
}) {
  const programCount = (status: string): number | null => {
    if (stats) return countByStatus(stats.programs, status);
    if (programs) return programs.filter((program) => program.status === status).length;
    return null;
  };

  const published = programCount('published');
  const drafts = programCount('draft');
  const revues = reviewCounts.pending;
  const manual = pendingManualAttempts(stats);
  const activeN1 = stats ? stats.certifications.active : null;
  const blocked = overview ? overview.global.blocked : null;

  return (
    <div
      className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-6"
      data-testid="training-readiness-summary"
    >
      <Metric
        testId="metric-programs-published"
        label="Programmes publiés"
        value={displayCount(published)}
        hint={drafts === null ? undefined : `${displayCount(drafts)} brouillon(s)`}
        icon={GraduationCap}
      />
      <Metric
        testId="metric-reviews-pending"
        label="Revues en attente"
        value={displayCount(revues)}
        hint="Décision humaine requise"
        icon={ClipboardCheck}
        tone={revues && revues > 0 ? 'warning' : 'default'}
      />
      <Metric
        testId="metric-attempts-pending"
        label="Productions à noter"
        value={displayCount(manual)}
        hint="Réponses ouvertes et mises en situation"
        icon={FileWarning}
        tone={manual && manual > 0 ? 'warning' : 'default'}
      />
      <Metric
        testId="metric-n1-active"
        label="Formations initiales validées"
        value={displayCount(activeN1)}
        hint="Révoquées à la prochaine publication"
        icon={LockKeyhole}
      />
      <Metric
        testId="metric-agents-blocked"
        label="Agents bloqués"
        value={displayCount(blocked)}
        hint="Ne peuvent pas encore phoner"
        icon={UserX}
        tone={blocked && blocked > 0 ? 'danger' : 'default'}
      />
      <Metric
        testId="metric-market-approved"
        label="Marchés approuvés"
        value={displayCount(stats ? (stats.marketApprovals.approved ?? 0) : null)}
        hint="Aucun par défaut"
        icon={Store}
      />
    </div>
  );
}

/* ========================================================================== *
 * PROGRAMMES
 * ========================================================================== */

function Volume({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="rounded-md bg-muted/40 px-2 py-1.5">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className="text-sm font-semibold tabular-nums">{displayCount(value)}</p>
    </div>
  );
}

export function ProgramCard({
  program,
  publicationId,
  busy = false,
  onPreview,
  onPublish,
  onUnpublish,
}: {
  program: TrainingV2AdminProgram;
  publicationId?: number | null;
  busy?: boolean;
  onPreview: (program: TrainingV2AdminProgram) => void;
  onPublish: (program: TrainingV2AdminProgram) => void;
  onUnpublish: (program: TrainingV2AdminProgram) => void;
}) {
  const blockers = publicationBlockers(program);
  const publishable = blockers.length === 0;
  const isPublished = program.status === 'published';
  const canUnpublish = isPublished && typeof publicationId === 'number';
  const reasonId = `program-unpublish-reason-${program.id}`;

  return (
    <Card data-testid={`program-card-${program.id}`} className="h-full">
      <CardHeader className="gap-2 p-4 pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-base leading-snug">{program.title}</CardTitle>
            <p className="mt-1 break-all text-xs text-muted-foreground">
              {program.key} · version {program.version}
            </p>
          </div>
          <Badge variant={programStatusVariant(program.status)}>
            {programStatusLabel(program.status)}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{localeLabel(program.locale)}</span>
          <span>{program.market ? marketLabel(program.market) : 'Marché non déclaré'}</span>
          <span>Import / dernière mise à jour : {formatDate(program.updatedAt)}</span>
          {program.publishedAt && <span>Publié le : {formatDate(program.publishedAt)}</span>}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-0">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Volume label="Leçons" value={program.modules} />
          <Volume label="Sections" value={program.lessons} />
          <Volume label="Exercices" value={program.quizzes} />
          <Volume label="Questions" value={program.questions} />
        </div>

        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            Revue :{' '}
            <strong className="font-medium text-foreground">{displayCount(program.reviewsPending)}</strong>{' '}
            en attente
          </span>
          <span>{displayCount(program.reviewsApproved)} approuvée(s)</span>
          <span>{displayCount(program.reviewsRejected)} rejetée(s)</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">Marché :</span>
          <Badge variant={marketStatusVariant(program.marketStatus)}>
            {program.marketStatus ? marketStatusLabel(program.marketStatus) : 'Non approuvé'}
          </Badge>
        </div>

        {!isPublished && program.status !== 'archived' && (
          <div
            className={`rounded-md border p-2 text-xs ${
              publishable
                ? 'border-success/30 bg-success/5 text-foreground'
                : 'border-warning/40 bg-warning/10 text-foreground'
            }`}
          >
            <p className="flex items-center gap-1.5 font-medium">
              {publishable ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden="true" />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
              )}
              {publishable
                ? 'Pré-contrôle favorable à la publication.'
                : 'Publication impossible en l’état.'}
            </p>
            {!publishable && (
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {blockers.map((blocker) => (
                  <li key={blocker.code}>
                    {blocker.label}
                    {typeof blocker.count === 'number' ? ` (${blocker.count})` : ''}
                  </li>
                ))}
              </ul>
            )}
            {publishable && (
              <p className="mt-1 text-muted-foreground">
                Le serveur vérifie aussi, leçon par leçon, les sections, les exercices et les clés
                de correction au moment de publier.
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2 border-t border-border pt-3">
          <Button type="button" size="sm" variant="outline" onClick={() => onPreview(program)}>
            <Eye className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Aperçu
          </Button>
          {!isPublished && program.status !== 'archived' && (
            <Button type="button" size="sm" onClick={() => onPublish(program)} disabled={busy}>
              <GraduationCap className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Publier ce programme
            </Button>
          )}
          {isPublished && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onUnpublish(program)}
                disabled={busy || !canUnpublish}
                aria-describedby={canUnpublish ? undefined : reasonId}
              >
                <Undo2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Dépublier
              </Button>
              {!canUnpublish && (
                <p id={reasonId} className="w-full text-[11px] text-muted-foreground">
                  Aucune publication enregistrée n’est rattachée à ce programme. Publiez-le pour
                  obtenir une référence de dépublication.
                </p>
              )}
            </>
          )}
          {program.status === 'archived' && (
            <Badge variant="outline" className="self-center">
              <Archive className="mr-1 h-3 w-3" aria-hidden="true" />
              Aucune action de publication
            </Badge>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function ProgramsSection({
  programs,
  loading,
  onPreview,
  onPublish,
  onUnpublish,
  publicationIds,
  busyProgramId,
  onRetry,
}: {
  programs: TrainingV2AdminProgram[] | null;
  loading: boolean;
  onPreview: (program: TrainingV2AdminProgram) => void;
  onPublish: (program: TrainingV2AdminProgram) => void;
  onUnpublish: (program: TrainingV2AdminProgram) => void;
  publicationIds: Record<number, number>;
  busyProgramId: number | null;
  onRetry?: () => void;
}) {
  const [localeFilter, setLocaleFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  const locales = useMemo(() => {
    const seen = new Set<string>(TRAINING_LOCALES);
    for (const program of programs ?? []) seen.add(program.locale);
    return Array.from(seen).sort();
  }, [programs]);

  const filtered = useMemo(() => {
    return (programs ?? []).filter((program) => {
      if (localeFilter !== 'all' && program.locale !== localeFilter) return false;
      if (statusFilter !== 'all' && program.status !== statusFilter) return false;
      return true;
    });
  }, [programs, localeFilter, statusFilter]);

  const grouped = useMemo(() => {
    const map = new Map<string, TrainingV2AdminProgram[]>();
    for (const program of filtered) {
      const list = map.get(program.locale) ?? [];
      list.push(program);
      map.set(program.locale, list);
    }
    for (const list of map.values()) {
      const order = ['published', 'review', 'draft', 'archived'];
      list.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.id - b.id);
    }
    return map;
  }, [filtered]);

  return (
    <Card id="programmes">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
          Programmes par locale
        </CardTitle>
        <CardDescription>
          Le pack importé est la source. Un programme se relit puis se publie ici ; son contenu ne
          s’édite pas dans cette console.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground sm:w-52">
            Locale
            <Select
              aria-label="Filtrer les programmes par locale"
              value={localeFilter}
              onChange={(event) => setLocaleFilter(event.target.value)}
            >
              <option value="all">Toutes les locales</option>
              {locales.map((locale) => (
                <option key={locale} value={locale}>
                  {localeLabel(locale)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground sm:w-52">
            Statut
            <Select
              aria-label="Filtrer les programmes par statut"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
            >
              <option value="all">Tous les statuts</option>
              <option value="draft">Brouillon</option>
              <option value="review">En revue</option>
              <option value="published">Publié</option>
              <option value="archived">Archivé</option>
            </Select>
          </label>
        </div>

        {loading && !programs && (
          <div className="space-y-2" role="status" data-testid="programs-loading">
            <span className="sr-only">Chargement des programmes…</span>
            <Skeleton variant="row" />
            <Skeleton variant="row" />
            <Skeleton variant="row" />
          </div>
        )}
        {!loading && !programs && (
          <EmptyState
            variant="inline"
            icon={GraduationCap}
            title="Programmes indisponibles"
            description="La liste n’a pas pu être chargée. Relancez le chargement : aucune publication ne doit se décider à l’aveugle."
            action={
              onRetry ? (
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                  <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Réessayer
                </Button>
              ) : undefined
            }
          />
        )}
        {programs && filtered.length === 0 && (
          <EmptyState
            variant="inline"
            icon={GraduationCap}
            title="Aucun programme pour ces filtres"
            description="Élargissez la locale ou le statut pour retrouver un programme."
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setLocaleFilter('all');
                  setStatusFilter('all');
                }}
              >
                Effacer les filtres
              </Button>
            }
          />
        )}

        {Array.from(grouped.entries()).map(([locale, list]) => (
          <section key={locale} aria-labelledby={`programs-${locale}`} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-1">
              <h3 id={`programs-${locale}`} className="text-sm font-semibold">
                {localeLabel(locale)}
              </h3>
              <span className="text-xs text-muted-foreground">
                {displayCount(list.length)} programme(s)
              </span>
            </div>
            <div className="grid gap-3 lg:grid-cols-2">
              {list.map((program) => (
                <ProgramCard
                  key={program.id}
                  program={program}
                  publicationId={publicationIds[program.id]}
                  busy={busyProgramId === program.id}
                  onPreview={onPreview}
                  onPublish={onPublish}
                  onUnpublish={onUnpublish}
                />
              ))}
            </div>
          </section>
        ))}
      </CardContent>
    </Card>
  );
}

/* ========================================================================== *
 * PUBLICATIONS — HISTORIQUE SERVEUR
 * ========================================================================== */

export function PublicationsSection({
  publications,
  loading = false,
  error = null,
  onRetry,
}: {
  publications: TrainingV2AdminPublication[] | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  return (
    <Card id="publications">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Archive className="h-4 w-4 text-primary" aria-hidden="true" />
          Publications enregistrées
        </CardTitle>
        <CardDescription>
          Chaque publication porte sa référence réelle. C’est elle qui permet de dépublier après
          rechargement, sans dépendre de la session en cours.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && <DialogError message={`Publications : ${error}`} />}
        {loading && !publications && (
          <div className="space-y-2" role="status" data-testid="publications-loading">
            <span className="sr-only">Chargement des publications…</span>
            <Skeleton variant="row" />
            <Skeleton variant="row" />
          </div>
        )}
        {!loading && publications && publications.length === 0 && (
          <EmptyState
            variant="inline"
            icon={Archive}
            title="Aucune publication enregistrée"
            description="Publiez un programme pour créer la première référence de publication."
            action={
              onRetry ? (
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                  <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Actualiser
                </Button>
              ) : undefined
            }
          />
        )}
        {publications && publications.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-sm">
              <caption className="sr-only">
                Publications de formation : référence, programme, locale, version, auteur et date
              </caption>
              <thead>
                <tr className="border-b border-border text-left">
                  <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                    Référence
                  </th>
                  <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                    Programme
                  </th>
                  <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                    Locale
                  </th>
                  <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                    Version
                  </th>
                  <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                    Auteur
                  </th>
                  <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                    Date
                  </th>
                </tr>
              </thead>
              <tbody>
                {publications.map((publication) => (
                  <tr
                    key={publication.publicationId}
                    className="border-b border-border last:border-0"
                    data-testid={`publication-${publication.publicationId}`}
                  >
                    <td className="px-2 py-2 font-mono text-xs">#{publication.publicationId}</td>
                    <td className="px-2 py-2">
                      <span className="font-medium">{publication.programTitle}</span>
                      <span className="ml-1 text-xs text-muted-foreground">
                        ({publication.programKey})
                      </span>
                    </td>
                    <td className="px-2 py-2">{localeLabel(publication.locale)}</td>
                    <td className="px-2 py-2 tabular-nums">{publication.version}</td>
                    <td className="px-2 py-2">
                      {publication.author?.name || publication.authorName || '—'}
                    </td>
                    <td className="px-2 py-2 tabular-nums">{formatDateTime(publication.publishedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ========================================================================== *
 * APERÇU — STRUCTURE, SANS CONTENU DE CORRECTION
 * ========================================================================== */

export function ProgramPreviewDialog({
  open,
  program,
  reviewItems,
  moduleStats = [],
  detail = null,
  detailLoading = false,
  detailError = null,
  onClose,
}: {
  open: boolean;
  program: TrainingV2AdminProgram | null;
  reviewItems: TrainingV2ReviewItem[];
  moduleStats?: TrainingV2Stats['completionByModule'];
  detail?: TrainingV2AdminProgramDetail | null;
  detailLoading?: boolean;
  detailError?: string | null;
  onClose: () => void;
}) {
  const modules = useMemo(() => {
    if (detail) return detail.modules;
    const map = new Map<
      string,
      { key: string; title: string; stats: TrainingV2Stats['completionByModule'][number] | null }
    >();
    for (const stat of moduleStats) {
      map.set(stat.key, { key: stat.key, title: stat.title, stats: stat });
    }
    for (const item of reviewItems) {
      const key = moduleKeyFromReviewItem(item);
      if (!key) continue;
      if (!map.has(key)) {
        map.set(key, { key, title: reviewItemTitle(item), stats: null });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
  }, [detail, moduleStats, reviewItems]);

  if (!program) return null;

  const byType = new Map<string, TrainingV2ReviewItem[]>();
  for (const item of reviewItems) {
    const kind = reviewItemKind(item);
    const list = byType.get(kind) ?? [];
    list.push(item);
    byType.set(kind, list);
  }

  return (
    <AdminDialog open={open} onClose={onClose} labelledBy="program-preview-title" describedBy="program-preview-description">
      <h2 id="program-preview-title" className="pr-8 text-lg font-semibold">
        Aperçu — {program.title}
      </h2>
      <p id="program-preview-description" className="mt-1 text-xs text-muted-foreground">
        {program.key} · version {program.version} · {localeLabel(program.locale)} ·{' '}
        {programStatusLabel(program.status)}
      </p>

      <div className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3">
        <p className="flex items-start gap-2 text-xs font-medium">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          Aperçu sans corrigé : aucune bonne réponse, aucune clé de notation et aucune rubrique ne
          sont reçues ni affichées. La console ne reconstitue rien.
        </p>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Volume label="Leçons" value={detail?.volumes.modules ?? program.modules} />
        <Volume label="Sections" value={detail?.volumes.lessons ?? program.lessons} />
        <Volume label="Exercices" value={detail?.volumes.quizzes ?? program.quizzes} />
        <Volume label="Questions" value={detail?.volumes.questions ?? program.questions} />
        {detail && (
          <>
            <Volume label="Sections publiées" value={detail.volumes.lessonsPublished} />
            <Volume label="Réponses ouvertes" value={detail.volumes.openAnswers} />
            <Volume label="Cas décisionnels" value={detail.volumes.decisionCases} />
            <Volume label="Mises en situation" value={detail.volumes.simulations} />
          </>
        )}
      </div>

      {detailLoading && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="preview-detail-loading">
          Chargement de la structure…
        </p>
      )}
      {detailError && (
        <p className="mt-3 text-xs text-destructive" role="alert" data-testid="preview-detail-error">
          Structure indisponible : {detailError}
        </p>
      )}

      <section className="mt-5" aria-labelledby="preview-modules-title">
        <h3 id="preview-modules-title" className="text-sm font-semibold">
          Leçons du programme
        </h3>
        {modules.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Aucune structure de leçon n’est transmise pour ce programme.
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {modules.map((module) => (
              <li
                key={module.key}
                className="rounded-md border border-border px-3 py-2 text-sm"
                data-testid={`preview-module-${module.key}`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium">
                    {module.key} — {module.title}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {'isPublished' in module && (
                      <Badge variant={module.isPublished ? 'success' : 'secondary'}>
                        {module.isPublished ? 'Publié' : 'Brouillon'}
                      </Badge>
                    )}
                    {'isArchived' in module && module.isArchived && (
                      <Badge variant="outline">Archivé</Badge>
                    )}
                    {'stats' in module && module.stats && (
                      <span className="text-xs text-muted-foreground">
                        {displayCount(module.stats.learners)} apprenant(s) ·{' '}
                        {displayCount(module.stats.completed)} terminé(s) ·{' '}
                        {formatPercent(module.stats.completionRate)}
                      </span>
                    )}
                  </div>
                </div>

                {'lessons' in module ? (
                  <>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Ordre {module.orderIndex} · {module.durationMinutes} min ·{' '}
                      {module.lessonsPublished}/{module.lessonsTotal} sections publiées ·{' '}
                      {module.quiz
                        ? `Exercice · ${module.quiz.questions} questions`
                        : 'aucun exercice'}{' '}
                      · {module.openAnswers} réponse(s) ouverte(s) · {module.decisionCases}{' '}
                      cas décisionnel(s) · {module.simulations} mise(s) en situation
                    </p>
                    {module.lessons.length > 0 && (
                      <ol className="mt-1.5 space-y-1 border-t border-border pt-1.5">
                        {module.lessons.map((lesson) => (
                          <li
                            key={lesson.id}
                            className="flex flex-wrap items-center justify-between gap-2 text-xs"
                            data-testid={`preview-lesson-${lesson.key}`}
                          >
                            <span>
                              {lesson.orderIndex}. {lesson.title}{' '}
                              <span className="text-muted-foreground">
                                ({lesson.kind === 'lesson' ? 'Leçon' : lesson.kind === 'exercise' ? 'Exercice' : trainingTermLabel(lesson.kind)})
                              </span>
                            </span>
                            <span className="text-muted-foreground">
                              {lesson.durationMinutes} min ·{' '}
                              {lesson.isPublished ? 'publiée' : 'brouillon'}
                            </span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          {displayCount(detail?.volumes.lessons ?? program.lessons)} section(s) au total. Les
          énoncés et corrections ne sont pas exposés à cette console : aucun texte n’est inventé.
        </p>
      </section>

      <section className="mt-5" aria-labelledby="preview-reviews-title">
        <h3 id="preview-reviews-title" className="text-sm font-semibold">
          Éléments soumis à revue
        </h3>
        {reviewItems.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">Aucune entrée de revue pour ce programme.</p>
        ) : (
          <div className="mt-2 space-y-3">
            {Array.from(byType.entries()).map(([type, items]) => (
              <div key={type}>
                <p className="text-xs font-medium text-muted-foreground">
                  {trainingReviewKindDisplayLabel(type)} ({items.length})
                </p>
                <ul className="mt-1 space-y-1">
                  {items.slice(0, 12).map((item) => {
                    const context = reviewContext(item);
                    return (
                      <li key={item.id} className="rounded-md border border-border px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium">{reviewItemTitle(item)}</span>
                          <Badge variant={reviewStatusVariant(item.status)}>
                            {reviewStatusLabel(item.status)}
                          </Badge>
                        </div>
                        <p className="mt-0.5 break-all text-[11px] text-muted-foreground">
                          {item.itemRef}
                          {context.question && context.question !== reviewItemTitle(item)
                            ? ` · ${context.question}`
                            : ''}
                        </p>
                        {context.note && (
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            Note : {context.note}
                          </p>
                        )}
                      </li>
                    );
                  })}
                  {items.length > 12 && (
                    <li className="text-[11px] text-muted-foreground">
                      … et {items.length - 12} autre(s), visibles dans la file de revue.
                    </li>
                  )}
                </ul>
              </div>
            ))}
          </div>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          Les énoncés d’exercices et leurs corrections ne sont pas transmis à la console. La revue
          porte sur les références importées, jamais sur une réponse reconstituée.
        </p>
      </section>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Fermer
        </Button>
      </DialogFooter>
    </AdminDialog>
  );
}

/* ========================================================================== *
 * FILE DE REVUE
 * ========================================================================== */

export function ReviewDecisionDialog({
  open,
  item,
  decision,
  busy = false,
  error = null,
  onClose,
  onConfirm,
}: {
  open: boolean;
  item: TrainingV2ReviewItem | null;
  decision: 'approve' | 'reject';
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (notes: string) => void;
}) {
  const [notes, setNotes] = useState('');

  useEffect(() => {
    if (open) setNotes('');
  }, [open, item?.id, decision]);

  if (!item) return null;

  const approve = decision === 'approve';
  const moduleKey = moduleKeyFromReviewItem(item);
  const kindLabel = trainingReviewKindDisplayLabel(reviewItemKind(item));
  const noteRequiredId = 'review-decision-note-help';
  const disabled = busy || notes.trim().length < 3;
  const dialogTitle = moduleKey
    ? `${approve ? 'Approuver' : 'Rejeter'} la leçon ${moduleKey}`
    : `${approve ? 'Approuver' : 'Rejeter'} l’élément de revue`;

  return (
    <AdminDialog open={open} onClose={onClose} labelledBy="review-decision-title" describedBy="review-decision-description">
      <h2 id="review-decision-title" className="pr-8 text-lg font-semibold">
        {dialogTitle}
      </h2>
      <p id="review-decision-description" className="mt-1 text-sm text-muted-foreground">
        {moduleKey ? `Leçon ${moduleKey}` : kindLabel} · {reviewItemTitle(item)}
      </p>
      <p className="mt-1 break-all text-xs text-muted-foreground">
        {item.itemRef} · {localeLabel(item.programLocale)}
      </p>

      <form
        className="mt-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled) return;
          onConfirm(notes.trim());
        }}
      >
        <label htmlFor="review-decision-note" className="text-sm font-medium">
          Note de décision <span className="text-destructive">(obligatoire)</span>
        </label>
        <textarea
          id="review-decision-note"
          className={`${FIELD_CLASS} mt-1 min-h-[96px]`}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          required
          minLength={3}
          aria-describedby={noteRequiredId}
        />
        <p id={noteRequiredId} className="mt-1 text-xs text-muted-foreground">
          La note est conservée dans l’audit avec votre identité et la date de décision. Aucune
          décision n’est prise automatiquement.
        </p>
        {notes.trim().length > 0 && notes.trim().length < 3 && (
          <p className="mt-1 text-xs text-destructive">La note doit contenir au moins 3 caractères.</p>
        )}
        <DialogError message={error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button type="submit" variant={approve ? 'default' : 'destructive'} disabled={disabled}>
            {busy ? 'Enregistrement…' : approve ? 'Approuver' : 'Rejeter'}
          </Button>
        </DialogFooter>
      </form>
    </AdminDialog>
  );
}

export function ReviewQueueSection({
  items,
  status,
  counts,
  programs,
  loading,
  busyId,
  onStatusChange,
  onDecide,
  onRetry,
}: {
  items: TrainingV2ReviewItem[] | null;
  status: ReviewStatus;
  counts: Record<ReviewStatus, number | null>;
  programs: TrainingV2AdminProgram[] | null;
  loading: boolean;
  busyId: number | null;
  onStatusChange: (status: ReviewStatus) => void;
  onDecide: (item: TrainingV2ReviewItem, decision: 'approve' | 'reject') => void;
  onRetry?: () => void;
}) {
  const [programFilter, setProgramFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');

  const programTitle = useCallback(
    (programId: number) => programs?.find((program) => program.id === programId)?.title ?? `Programme #${programId}`,
    [programs],
  );

  const types = useMemo(() => {
    const seen = new Set<string>();
    for (const item of items ?? []) seen.add(reviewItemKind(item));
    return Array.from(seen).sort();
  }, [items]);

  const filtered = useMemo(
    () => filterReviewItems(items, { programId: programFilter, kind: typeFilter }),
    [items, programFilter, typeFilter],
  );

  return (
    <Card id="revue">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ClipboardCheck className="h-4 w-4 text-primary" aria-hidden="true" />
          File de revue
        </CardTitle>
        <CardDescription>
          Chaque entrée se tranche avec une note obligatoire. Une décision est datée, signée et
          conservée dans l’audit.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-3 gap-2" role="group" aria-label="Filtrer par statut de revue">
          {REVIEW_STATUSES.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={status === value}
              onClick={() => onStatusChange(value)}
              className={`rounded-md border px-2 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                status === value
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border text-muted-foreground hover:bg-accent/50'
              }`}
            >
              <span className="block font-medium">{reviewStatusLabel(value)}</span>
              <span className="mt-0.5 block text-base font-semibold tabular-nums">
                {displayCount(counts[value])}
              </span>
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground sm:w-64">
            Programme
            <Select
              aria-label="Filtrer la file de revue par programme"
              value={programFilter}
              onChange={(event) => setProgramFilter(event.target.value)}
            >
              <option value="all">Tous les programmes</option>
              {(programs ?? []).map((program) => (
                <option key={program.id} value={String(program.id)}>
                  {program.title} ({localeLabel(program.locale)})
                </option>
              ))}
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground sm:w-64">
            Type
            <Select
              aria-label="Filtrer la file de revue par type"
              value={typeFilter}
              onChange={(event) => setTypeFilter(event.target.value)}
            >
              <option value="all">Tous les types</option>
              {types.map((type) => (
                <option key={type} value={type}>
                  {trainingReviewKindDisplayLabel(type)}
                </option>
              ))}
            </Select>
          </label>
        </div>

        {loading && !items && (
          <div className="space-y-2" role="status" data-testid="review-loading">
            <span className="sr-only">Chargement de la file…</span>
            <Skeleton variant="row" />
            <Skeleton variant="row" />
            <Skeleton variant="row" />
          </div>
        )}
        {!loading && !items && (
          <EmptyState
            variant="inline"
            icon={ClipboardCheck}
            title="File indisponible"
            description="Aucune décision ne doit être prise à l’aveugle. Relancez le chargement."
            action={
              onRetry ? (
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                  <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Réessayer
                </Button>
              ) : undefined
            }
          />
        )}
        {items && filtered.length === 0 && (
          <EmptyState
            variant="inline"
            icon={CheckCircle2}
            title={
              programFilter !== 'all' || typeFilter !== 'all'
                ? 'Aucune entrée pour ces filtres'
                : status === 'pending'
                  ? 'Aucune mise en situation à relire'
                  : 'Aucune entrée pour ce statut'
            }
            description={
              programFilter !== 'all' || typeFilter !== 'all'
                ? 'Élargissez le programme ou le type de contenu.'
                : 'La file de revue est à jour.'
            }
            action={
              programFilter !== 'all' || typeFilter !== 'all' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setProgramFilter('all');
                    setTypeFilter('all');
                  }}
                >
                  Effacer les filtres
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onStatusChange(status === 'pending' ? 'approved' : 'pending')}
                >
                  {status === 'pending'
                    ? 'Voir les éléments approuvés'
                    : 'Revenir aux éléments en attente'}
                </Button>
              )
            }
          />
        )}

        <ul className="space-y-2">
          {filtered.map((item) => {
            const context = reviewContext(item);
            const isPending = item.status === 'pending';
            return (
              <li
                key={item.id}
                data-testid={`review-item-${item.id}`}
                className="rounded-lg border border-border p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={isModuleReviewItem(item) ? 'outline' : 'secondary'}
                        data-testid={`review-kind-${item.id}`}
                      >
                        {trainingReviewKindDisplayLabel(reviewItemKind(item))}
                      </Badge>
                      <Badge variant={reviewStatusVariant(item.status)}>
                        {reviewStatusLabel(item.status)}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {localeLabel(item.programLocale)}
                      </span>
                    </div>
                    <p className="mt-1 text-sm font-medium">{reviewItemTitle(item)}</p>
                    <p className="break-all text-[11px] text-muted-foreground">
                      {item.itemRef} · {programTitle(item.programId)}
                    </p>
                    {context.question && context.question !== reviewItemTitle(item) && (
                      <p className="mt-1 text-xs text-muted-foreground">{context.question}</p>
                    )}
                    {context.note && item.status === 'pending' && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        Contexte d’import : {context.note}
                      </p>
                    )}
                    {item.decisionNotes && item.status !== 'pending' && (
                      <p className="mt-1 text-xs">
                        <span className="text-muted-foreground">Décision : </span>
                        {item.decisionNotes}
                      </p>
                    )}
                  </div>
                  <div className="text-right text-[11px] text-muted-foreground">
                    <p>Créée le {formatDate(item.createdAt)}</p>
                    {item.decidedAt && <p>Décidée le {formatDateTime(item.decidedAt)}</p>}
                  </div>
                </div>

                {isPending && (
                  <div className="mt-2 flex flex-wrap gap-2 border-t border-border pt-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => onDecide(item, 'approve')}
                      disabled={busyId === item.id}
                    >
                      Approuver
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={() => onDecide(item, 'reject')}
                      disabled={busyId === item.id}
                    >
                      Rejeter
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

/* ========================================================================== *
 * MARCHÉS
 * ========================================================================== */

export function MarketMatrix({
  cells,
  busyKey = null,
  available = true,
  loading = false,
  onDecide,
}: {
  cells: MarketCell[];
  busyKey?: string | null;
  available?: boolean;
  loading?: boolean;
  onDecide: (cell: MarketCell) => void;
}) {
  return (
    <Card id="marches">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Store className="h-4 w-4 text-primary" aria-hidden="true" />
          Marchés et locales
        </CardTitle>
        <CardDescription>
          Aucun marché n’est approuvé par défaut. L’import crée des demandes en attente ; chaque
          approbation exige une preuve et reste horodatée.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs">
          <p className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            Aucun marché n’est approuvé par défaut. Une publication reste refusée tant que le
            marché déclaré par le programme n’est pas approuvé.
          </p>
        </div>

        {!available ? (
          loading ? (
            <div className="space-y-2" role="status" data-testid="markets-loading">
              <span className="sr-only">Chargement des marchés…</span>
              <Skeleton variant="row" />
              <Skeleton variant="row" />
            </div>
          ) : (
            <EmptyState
              variant="inline"
              icon={Store}
              title="État des marchés indisponible"
              description="Aucune décision ne peut être enregistrée sans la liste des programmes importés."
            />
          )
        ) : (
          <>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <caption className="sr-only">
              État des approbations par marché et par locale, avec action de décision
            </caption>
            <thead>
              <tr className="border-b border-border text-left">
                <th scope="col" className="px-2 py-2 text-xs font-medium text-muted-foreground">
                  Marché
                </th>
                {TRAINING_LOCALES.map((locale) => (
                  <th
                    key={locale}
                    scope="col"
                    className="px-2 py-2 text-xs font-medium text-muted-foreground"
                  >
                    {localeLabel(locale)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {TRAINING_MARKETS.map((market) => (
                <tr key={market} className="border-b border-border last:border-0">
                  <th scope="row" className="px-2 py-2 text-left text-xs font-semibold">
                    {market} — {marketLabel(market)}
                  </th>
                  {TRAINING_LOCALES.map((locale) => {
                    const cell = cells.find(
                      (candidate) => candidate.market === market && candidate.locale === locale,
                    ) ?? {
                      market,
                      locale,
                      status: null,
                      programId: null,
                      programTitle: null,
                      evidence: null,
                      approvedAt: null,
                    };
                    const key = marketKey(market, locale);
                    return (
                      <td key={locale} className="px-2 py-2 align-top" data-testid={`market-${market}-${locale}`}>
                        <div className="flex flex-col items-start gap-1.5">
                          <Badge variant={marketStatusVariant(cell.status)}>
                            {marketStatusLabel(cell.status)}
                          </Badge>
                          {cell.programTitle && (
                            <span className="max-w-[180px] text-[11px] text-muted-foreground">
                              {cell.programTitle}
                            </span>
                          )}
                          {cell.evidence && (
                            <span className="max-w-[180px] break-words text-[11px] text-muted-foreground">
                              Preuve : {cell.evidence}
                            </span>
                          )}
                          {cell.approvedAt && (
                            <span className="text-[11px] text-muted-foreground">
                              Décidé le {formatDate(cell.approvedAt)}
                            </span>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => onDecide(cell)}
                            disabled={busyKey === key || cell.programId === null}
                            aria-label={
                              cell.programId === null
                                ? `Aucun programme importé pour ${marketLabel(market)} et ${localeLabel(locale)}`
                                : `Décider pour ${marketLabel(market)} et ${localeLabel(locale)}`
                            }
                          >
                            {cell.programId === null
                              ? 'Sans programme'
                              : cell.status
                                ? 'Modifier'
                                : 'Décider'}
                          </Button>
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground">
          Les statuts et preuves affichés viennent de la liste serveur des approbations. Une
          combinaison sans décision reste « Non approuvé » : elle n’est jamais affichée comme
          approuvée.
        </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function MarketDecisionDialog({
  open,
  cell,
  busy = false,
  error = null,
  onClose,
  onConfirm,
}: {
  open: boolean;
  cell: MarketCell | null;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (input: { status: MarketStatus; evidence: string; notes: string }) => void;
}) {
  const [status, setStatus] = useState<MarketStatus>('approved');
  const [evidence, setEvidence] = useState('');
  const [notes, setNotes] = useState('');

  useEffect(() => {
    if (!open) return;
    const current =
      cell?.status && MARKET_STATUSES.includes(cell.status as MarketStatus)
        ? (cell.status as MarketStatus)
        : 'approved';
    setStatus(current);
    setEvidence('');
    setNotes('');
  }, [open, cell?.market, cell?.locale, cell?.status]);

  if (!cell) return null;

  const evidenceRequired = status === 'approved';
  const evidenceMissing = evidenceRequired && evidence.trim().length === 0;

  return (
    <AdminDialog open={open} onClose={onClose} labelledBy="market-decision-title" describedBy="market-decision-description">
      <h2 id="market-decision-title" className="pr-8 text-lg font-semibold">
        Décision marché — {marketLabel(cell.market)}
      </h2>
      <p id="market-decision-description" className="mt-1 text-sm text-muted-foreground">
        {localeLabel(cell.locale)} ·{' '}
        {cell.programTitle ? cell.programTitle : 'Aucun programme importé pour ce couple'}
      </p>

      <form
        className="mt-4 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || evidenceMissing) return;
          onConfirm({ status, evidence: evidence.trim(), notes: notes.trim() });
        }}
      >
        <label htmlFor="market-status" className="block text-sm font-medium">
          Décision
          <Select
            id="market-status"
            className="mt-1"
            value={status}
            onChange={(event) => setStatus(event.target.value as MarketStatus)}
          >
            {MARKET_STATUSES.map((value) => (
              <option key={value} value={value}>
                {marketStatusLabel(value)}
              </option>
            ))}
          </Select>
        </label>

        <label htmlFor="market-evidence" className="block text-sm font-medium">
          Preuve {evidenceRequired && <span className="text-destructive">(obligatoire)</span>}
          <textarea
            id="market-evidence"
            className={`${FIELD_CLASS} mt-1 min-h-[72px]`}
            value={evidence}
            onChange={(event) => setEvidence(event.target.value)}
            required={evidenceRequired}
            aria-describedby="market-evidence-help"
          />
        </label>
        <p id="market-evidence-help" className="text-xs text-muted-foreground">
          Référence de la décision juridique ou commerciale (document, date, instance). Une
          approbation sans preuve n’est pas recevable.
        </p>

        <label htmlFor="market-notes" className="block text-sm font-medium">
          Notes
          <textarea
            id="market-notes"
            className={`${FIELD_CLASS} mt-1 min-h-[64px]`}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
        </label>

        <p className="rounded-md border border-border bg-muted/40 p-2 text-xs text-muted-foreground">
          Aucun marché n’est approuvé par défaut. La décision est horodatée et auditée ; elle
          n’est jamais déduite d’un import.
        </p>

        <DialogError message={error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button type="submit" disabled={busy || evidenceMissing}>
            {busy ? 'Enregistrement…' : 'Enregistrer la décision'}
          </Button>
        </DialogFooter>
      </form>
    </AdminDialog>
  );
}

/* ========================================================================== *
 * PUBLICATION ET DÉPUBLICATION
 * ========================================================================== */

export function PublicationDialog({
  open,
  program,
  blockers,
  busy = false,
  error = null,
  onClose,
  onConfirm,
}: {
  open: boolean;
  program: TrainingV2AdminProgram | null;
  blockers: PublicationBlocker[];
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [impact, setImpact] = useState<{ locale: string; agentsAffected: number } | null>(null);
  const [impactError, setImpactError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setReason('');
    setConfirmed(false);
  }, [open, program?.id]);

  useEffect(() => {
    if (!open || !program) return;
    let cancelled = false;
    setImpact(null);
    setImpactError(null);
    api.adminTrainingV2.publicationImpact(program.id)
      .then((result) => {
        if (!cancelled) setImpact(result);
      })
      .catch((err) => {
        if (!cancelled) setImpactError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, program?.id]);

  if (!program) return null;

  const blocked = blockers.length > 0;
  const disabled = busy || blocked || reason.trim().length < 3 || !confirmed;

  return (
    <AdminDialog
      open={open}
      onClose={onClose}
      labelledBy="publication-dialog-title"
      describedBy="publication-dialog-description"
      className="max-w-3xl"
    >
      <h2 id="publication-dialog-title" className="pr-8 text-lg font-semibold">
        Publier « {program.title} »
      </h2>
      <p id="publication-dialog-description" className="mt-1 text-sm text-muted-foreground">
        {localeLabel(program.locale)} · version {program.version}. Cette action est définitive pour
        les agents de cette locale.
      </p>

      <div className="mt-4 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
        <p className="flex items-center gap-2 text-sm font-semibold text-destructive">
          <ShieldAlert className="h-4 w-4" aria-hidden="true" />
          Conséquences de la publication
        </p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
          <li>
            Le programme devient <strong>visible des agents</strong> de la locale{' '}
            {localeLabel(program.locale)}.
          </li>
          <li>
            L’ancien programme publié de cette locale, s’il existe, est <strong>archivé</strong>.
          </li>
          <li className="font-semibold text-destructive">
            Les formations initiales validées de la locale {localeLabel(program.locale)} sont
            révoquées.
          </li>
          <li>
            Les agents de cette locale devront <strong>repasser le parcours</strong> pour retrouver
            leur formation initiale.
          </li>
        </ul>
        {impact && (
          <p
            data-testid="publication-impact"
            className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive"
          >
            {impact.agentsAffected} agent{impact.agentsAffected > 1 ? 's' : ''} de la locale{' '}
            {localeLabel(impact.locale)} perdront leur formation initiale validée.
          </p>
        )}
        {impactError && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            Impact indisponible : {impactError}
          </p>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          La révocation est enregistrée avec le motif « programme remplacé ». Cette console ne peut
          pas l’annuler.
        </p>
      </div>

      {blocked && (
        <div
          role="alert"
          data-testid="publication-blockers"
          className="mt-3 rounded-md border border-warning/40 bg-warning/10 p-3"
        >
          <p className="flex items-center gap-2 text-sm font-medium">
            <AlertTriangle className="h-4 w-4 text-warning" aria-hidden="true" />
            Publication refusée : la revue, les marchés ou le contenu ne sont pas complets.
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
            {blockers.map((blocker) => (
              <li key={blocker.code}>
                {blocker.label}
                {typeof blocker.count === 'number' ? ` (${blocker.count})` : ''}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">
            Le serveur peut aussi refuser sur le contenu détaillé (section par leçon, exercice par
            leçon, clés de correction). Ces contrôles restent côté serveur.
          </p>
        </div>
      )}

      <form
        className="mt-3 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled) return;
          onConfirm(reason.trim());
        }}
      >
        <label htmlFor="publication-reason" className="block text-sm font-medium">
          Motif de la publication <span className="text-destructive">(obligatoire)</span>
          <textarea
            id="publication-reason"
            className={`${FIELD_CLASS} mt-1 min-h-[72px]`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            minLength={3}
            aria-describedby="publication-reason-help"
          />
        </label>
        <p id="publication-reason-help" className="text-xs text-muted-foreground">
          Le motif est conservé dans l’audit avec votre identité et la date.
        </p>

        <label className="flex items-start gap-2 rounded-md border border-border p-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded border-input"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            required
          />
          <span>
            Je comprends que cette publication{' '}
            <strong>révoque les formations initiales validées de cette locale</strong> et que ses
            agents devront repasser le parcours.
          </span>
        </label>

        <DialogError message={error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button type="submit" variant="destructive" disabled={disabled}>
            {busy ? 'Publication…' : 'Publier et révoquer les formations de cette locale'}
          </Button>
        </DialogFooter>
      </form>
    </AdminDialog>
  );
}

export function PublicationResultPanel({ result }: { result: TrainingV2PublicationResult }) {
  return (
    <Card data-testid="publication-result" className="border-success/40">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" />
          Publication enregistrée
        </CardTitle>
        <CardDescription>
          {localeLabel(result.publication.locale)} · version {result.publication.version} ·{' '}
          {formatDateTime(result.publication.publishedAt)}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p>
          Programme publié. Ancien programme archivé :{' '}
          {result.archivedProgramId ? `#${result.archivedProgramId}` : 'aucun'}.
        </p>
        <p className={result.revokedCertifications > 0 ? 'font-medium text-destructive' : ''}>
          Formations initiales révoquées : {displayCount(result.revokedCertifications)}.
        </p>
        <p className="text-xs text-muted-foreground">
          Contenu publié : {displayCount(result.publishedContent.quizzes)} exercice(s),{' '}
          {displayCount(result.publishedContent.openAnswers)} réponse(s) ouverte(s),{' '}
          {displayCount(result.publishedContent.decisionCases)} cas décisionnel(s),{' '}
          {displayCount(result.publishedContent.simulations)} mise(s) en situation,{' '}
          {displayCount(result.publishedContent.examVariants)} examen(s).
        </p>
      </CardContent>
    </Card>
  );
}

export function UnpublishDialog({
  open,
  program,
  publicationId,
  busy = false,
  error = null,
  onClose,
  onConfirm,
}: {
  open: boolean;
  program: TrainingV2AdminProgram | null;
  publicationId: number | null;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (open) setReason('');
  }, [open, program?.id]);

  if (!program) return null;

  const missingPublicationId = typeof publicationId !== 'number';
  const disabled = busy || missingPublicationId || reason.trim().length < 3;

  return (
    <AdminDialog open={open} onClose={onClose} labelledBy="unpublish-dialog-title" describedBy="unpublish-dialog-description">
      <h2 id="unpublish-dialog-title" className="pr-8 text-lg font-semibold">
        Dépublier « {program.title} »
      </h2>
      <p id="unpublish-dialog-description" className="mt-1 text-sm text-muted-foreground">
        {localeLabel(program.locale)} · version {program.version}
      </p>

      <div className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
        <p className="font-medium">Conséquences de la dépublication</p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
          <li>Le programme n’est plus visible des agents de cette locale.</li>
          <li>Son contenu est retiré du catalogue publié.</li>
          <li>Les certifications déjà accordées ne sont pas révoquées par cette action.</li>
        </ul>
      </div>

      {missingPublicationId && (
        <p
          role="alert"
          className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
        >
          Aucune publication n’est enregistrée pour ce programme. La dépublication n’est possible
          qu’après une publication réelle ; la console ne devine aucune référence.
        </p>
      )}

      <form
        className="mt-3 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled) return;
          onConfirm(reason.trim());
        }}
      >
        <label htmlFor="unpublish-reason" className="block text-sm font-medium">
          Motif de la dépublication <span className="text-destructive">(obligatoire)</span>
          <textarea
            id="unpublish-reason"
            className={`${FIELD_CLASS} mt-1 min-h-[64px]`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            minLength={3}
          />
        </label>
        <DialogError message={error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button type="submit" variant="destructive" disabled={disabled}>
            {busy ? 'Dépublication…' : 'Dépublier'}
          </Button>
        </DialogFooter>
      </form>
    </AdminDialog>
  );
}

/* ========================================================================== *
 * NOTATION MANUELLE
 * ========================================================================== */

export function GradingSection({
  stats,
  pending,
  pendingLoading = false,
  pendingError = null,
  busy = false,
  error = null,
  lastGrade = null,
  onGrade,
}: {
  stats: TrainingV2Stats | null;
  pending: TrainingV2PendingManualAttempt[] | null;
  pendingLoading?: boolean;
  pendingError?: string | null;
  busy?: boolean;
  error?: string | null;
  lastGrade?: TrainingV2GradeResult | null;
  onGrade: (input: { attemptId: number; points: number; feedback: string }) => void;
}) {
  const openPending = stats
    ? (stats.attempts.find((row) => row.assessmentType === 'open')?.pendingReview ?? 0)
    : null;
  const simulationPending = stats
    ? (stats.attempts.find((row) => row.assessmentType === 'simulation')?.pendingReview ?? 0)
    : null;
  const totalPending = pending ? pending.length : pendingManualAttempts(stats);

  return (
    <Card id="notation">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <FileWarning className="h-4 w-4 text-primary" aria-hidden="true" />
          Notation manuelle des productions
        </CardTitle>
        <CardDescription>
          Les réponses ouvertes et les mises en situation ne reçoivent jamais de note automatique.
          La file ci-dessous vient du serveur : chaque note est saisie par un humain, puis auditée.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-3 gap-2">
          <Metric
            testId="grading-open-pending"
            label="Réponses ouvertes"
            value={displayCount(openPending)}
            hint="En attente"
            icon={FileWarning}
            tone={openPending && openPending > 0 ? 'warning' : 'default'}
          />
          <Metric
            testId="grading-simulation-pending"
            label="Mises en situation"
            value={displayCount(simulationPending)}
            hint="En attente"
            icon={ClipboardCheck}
            tone={simulationPending && simulationPending > 0 ? 'warning' : 'default'}
          />
          <Metric
            testId="grading-total-pending"
            label="Total à noter"
            value={displayCount(totalPending)}
            hint="Aucune note automatique"
            icon={ClipboardCheck}
          />
        </div>

        {pendingError && <DialogError message={`File de notation : ${pendingError}`} />}

        {pendingLoading && !pending && (
          <p className="text-sm text-muted-foreground">Chargement des tentatives à noter…</p>
        )}
        {!pendingLoading && pending && pending.length === 0 && (
          <p className="text-sm text-muted-foreground" data-testid="grading-empty">
            Aucune production en attente de notation.
          </p>
        )}

        {pending && pending.length > 0 && (
          <ul className="space-y-2" data-testid="grading-pending-list">
            {pending.map((item) => (
              <PendingGradingRow key={item.id} item={item} busy={busy} onGrade={onGrade} />
            ))}
          </ul>
        )}

        <DialogError message={error} />

        {lastGrade && (
          <div className="rounded-md border border-success/40 bg-success/5 p-3 text-sm" data-testid="last-grade">
            <p className="font-medium">
              Note enregistrée : {lastGrade.points} / {lastGrade.maxScore} —{' '}
              {Math.round(lastGrade.score)} %
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {lastGrade.passed ? 'Validé' : 'Non validé'} · révision du{' '}
              {formatDateTime(lastGrade.reviewedAt)}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PendingGradingRow({
  item,
  busy,
  onGrade,
}: {
  item: TrainingV2PendingManualAttempt;
  busy: boolean;
  onGrade: (input: { attemptId: number; points: number; feedback: string }) => void;
}) {
  const [points, setPoints] = useState('');
  const [feedback, setFeedback] = useState('');
  const numeric = Number(points);
  const invalid =
    points.trim() === '' || Number.isNaN(numeric) || numeric < 0 || numeric > item.item.maxScore;

  return (
    <li
      className="rounded-lg border border-border p-3 text-sm"
      data-testid={`pending-attempt-${item.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">
            {item.agent.name}{' '}
            <span className="text-xs font-normal text-muted-foreground">{item.agent.email}</span>
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {trainingAssessmentTypeLabel(item.assessmentType)} · {item.item.title || item.item.key} ·{' '}
            {item.module ? `${item.module.key} — ${item.module.title}` : 'Leçon inconnue'} ·{' '}
            {item.program ? item.program.title : 'Programme inconnu'}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Reçue le {formatDateTime(item.submittedAt)} · barème {item.item.maxScore} points
          </p>
        </div>
        <Badge variant="warning">À noter</Badge>
      </div>

      <form
        className="mt-2 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (invalid || busy) return;
          onGrade({ attemptId: item.id, points: numeric, feedback: feedback.trim() });
          setPoints('');
          setFeedback('');
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Points (0–{item.item.maxScore})
          <Input
            type="number"
            min={0}
            max={item.item.maxScore}
            step="0.5"
            value={points}
            onChange={(event) => setPoints(event.target.value)}
            className="w-28"
            required
            aria-label={`Points pour la tentative ${item.id}`}
          />
        </label>
        <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-xs text-muted-foreground">
          Retour à l’agent
          <Input
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            aria-label={`Retour pour la tentative ${item.id}`}
          />
        </label>
        <Button type="submit" size="sm" disabled={invalid || busy}>
          {busy ? 'Enregistrement…' : 'Enregistrer la note'}
        </Button>
      </form>
    </li>
  );
}

/* ========================================================================== *
 * STATISTIQUES
 * ========================================================================== */

export function StatsSection({
  stats,
  overview,
}: {
  stats: TrainingV2Stats | null;
  overview: TrainingAdminOverview | null;
}) {
  return (
    <Card id="statistiques">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4 text-primary" aria-hidden="true" />
          Statistiques et agents bloqués
        </CardTitle>
        <CardDescription>
          Volumes importés, progression par leçon et agents qui ne peuvent pas encore travailler.
          Les chiffres viennent du serveur.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <section aria-labelledby="stats-volumes-title">
          <h3 id="stats-volumes-title" className="text-sm font-semibold">
            Volumes
          </h3>
          {!stats ? (
            <p className="mt-1 text-sm text-muted-foreground">Volumes indisponibles.</p>
          ) : (
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Volume label="Leçons" value={stats.volumes.modules} />
              <Volume label="Sections" value={stats.volumes.lessons} />
              <Volume label="Exercices" value={stats.volumes.quizzes} />
              <Volume label="Questions" value={stats.volumes.questions} />
              <Volume label="Réponses ouvertes" value={stats.volumes.openAnswers} />
              <Volume label="Cas décisionnels" value={stats.volumes.decisionCases} />
              <Volume label="Mises en situation" value={stats.volumes.simulations} />
              <Volume label="Examens" value={stats.volumes.examVariants} />
            </div>
          )}
        </section>

        <section aria-labelledby="stats-attempts-title">
          <h3 id="stats-attempts-title" className="text-sm font-semibold">
            Tentatives
          </h3>
          {!stats ? (
            <p className="mt-1 text-sm text-muted-foreground">Tentatives indisponibles.</p>
          ) : stats.attempts.length === 0 ? (
            <p className="mt-1 text-sm text-muted-foreground">Aucune tentative enregistrée.</p>
          ) : (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[480px] border-collapse text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th scope="col" className="px-2 py-1.5 font-medium">Évaluation</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">Total</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">Réussies</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">À noter</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.attempts.map((row) => (
                    <tr key={row.assessmentType} className="border-b border-border last:border-0">
                      <th scope="row" className="px-2 py-1.5 text-left font-medium">
                        {trainingAssessmentTypeLabel(row.assessmentType)}
                      </th>
                      <td className="px-2 py-1.5 tabular-nums">{displayCount(row.total)}</td>
                      <td className="px-2 py-1.5 tabular-nums">{displayCount(row.passed)}</td>
                      <td className="px-2 py-1.5 tabular-nums">{displayCount(row.pendingReview)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section aria-labelledby="stats-completion-title">
          <h3 id="stats-completion-title" className="text-sm font-semibold">
            Progression par leçon
          </h3>
          {!stats ? (
            <p className="mt-1 text-sm text-muted-foreground">Complétion indisponible.</p>
          ) : stats.completionByModule.length === 0 ? (
            <p className="mt-1 text-sm text-muted-foreground">
              Aucune donnée de complétion pour les programmes publiés.
            </p>
          ) : (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[560px] border-collapse text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th scope="col" className="px-2 py-1.5 font-medium">Locale</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">Leçon</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">Apprenants</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">Terminés</th>
                    <th scope="col" className="px-2 py-1.5 font-medium">Taux</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.completionByModule.map((row) => (
                    <tr key={row.moduleId} className="border-b border-border last:border-0">
                      <td className="px-2 py-1.5">{localeLabel(row.locale)}</td>
                      <th scope="row" className="px-2 py-1.5 text-left font-medium">
                        {row.key} — {row.title}
                      </th>
                      <td className="px-2 py-1.5 tabular-nums">{displayCount(row.learners)}</td>
                      <td className="px-2 py-1.5 tabular-nums">{displayCount(row.completed)}</td>
                      <td className="px-2 py-1.5 tabular-nums">{formatPercent(row.completionRate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section aria-labelledby="stats-blocked-title">
          <h3 id="stats-blocked-title" className="text-sm font-semibold">
            Agents bloqués
          </h3>
          {!overview ? (
            <p className="mt-1 text-sm text-muted-foreground">Liste des agents bloqués indisponible.</p>
          ) : overview.blockingList.length === 0 ? (
            <p className="mt-1 text-sm text-muted-foreground">Aucun agent bloqué.</p>
          ) : (
            <ul className="mt-2 space-y-2">
              {overview.blockingList.map((agent) => (
                <li key={agent.userId} className="rounded-md border border-border p-2 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium">{agent.name}</span>
                    <span className="break-all text-xs text-muted-foreground">{agent.email}</span>
                  </div>
                  <p className="mt-0.5 text-xs">{agent.blockReason}</p>
                  {agent.missing.length > 0 && (
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                      {agent.missing.map((missing) => (
                        <li key={`${agent.userId}-${missing.code}-${missing.label}`}>
                          {trainingMissingLabel(missing)}
                          {typeof missing.count === 'number' ? ` (${missing.count})` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {stats && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
            <span>Formations initiales validées : {displayCount(stats.certifications.active)}</span>
            <span>Formations initiales révoquées : {displayCount(stats.certifications.revoked)}</span>
            <span>Publications : {displayCount(stats.publications)}</span>
            <span>
              Revues : {displayCount(stats.reviews.pending ?? 0)} en attente ·{' '}
              {displayCount(stats.reviews.approved ?? 0)} approuvées ·{' '}
              {displayCount(stats.reviews.rejected ?? 0)} rejetées
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ========================================================================== *
 * CONTENEUR
 * ========================================================================== */

interface SourceErrors {
  programs: string | null;
  review: string | null;
  /** Toutes les entrées de revue (pour l'aperçu), indépendamment du filtre. */
  allReview: string | null;
  stats: string | null;
  overview: string | null;
  publications: string | null;
  markets: string | null;
  pending: string | null;
}

const EMPTY_ERRORS: SourceErrors = {
  programs: null,
  review: null,
  allReview: null,
  stats: null,
  overview: null,
  publications: null,
  markets: null,
  pending: null,
};

/** Section affichée par la console. Sans valeur, toutes les sections restent visibles. */
export type TrainingConsoleFocus = 'revue' | 'programmes';

export function TrainingReviewConsole({ focus }: { focus?: TrainingConsoleFocus } = {}) {
  const { toast } = useToast();

  const [programs, setPrograms] = useState<TrainingV2AdminProgram[] | null>(null);
  const [allReviewItems, setAllReviewItems] = useState<TrainingV2ReviewItem[] | null>(null);
  const [stats, setStats] = useState<TrainingV2Stats | null>(null);
  const [overview, setOverview] = useState<TrainingAdminOverview | null>(null);
  const [publications, setPublications] = useState<TrainingV2AdminPublication[] | null>(null);
  const [marketApprovals, setMarketApprovals] = useState<TrainingV2AdminMarketApproval[] | null>(null);
  const [pendingAttempts, setPendingAttempts] = useState<TrainingV2PendingManualAttempt[] | null>(null);
  const [pendingLoading, setPendingLoading] = useState(true);

  const [loading, setLoading] = useState(true);
  const [reviewLoading, setReviewLoading] = useState(true);
  const [errors, setErrors] = useState<SourceErrors>(EMPTY_ERRORS);

  const [reviewFilter, setReviewFilter] = useState<ReviewStatus>('pending');
  const [reviewItems, setReviewItems] = useState<TrainingV2ReviewItem[] | null>(null);

  const [publicationIds, setPublicationIds] = useState<Record<number, number>>({});
  const [publicationResult, setPublicationResult] = useState<TrainingV2PublicationResult | null>(null);
  const [busyProgramId, setBusyProgramId] = useState<number | null>(null);

  const [previewTarget, setPreviewTarget] = useState<TrainingV2AdminProgram | null>(null);
  const [previewDetail, setPreviewDetail] = useState<TrainingV2AdminProgramDetail | null>(null);
  const [previewDetailLoading, setPreviewDetailLoading] = useState(false);
  const [previewDetailError, setPreviewDetailError] = useState<string | null>(null);
  const previewRequestRef = useRef(0);
  const [publishTarget, setPublishTarget] = useState<TrainingV2AdminProgram | null>(null);
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [unpublishTarget, setUnpublishTarget] = useState<TrainingV2AdminProgram | null>(null);
  const [unpublishBusy, setUnpublishBusy] = useState(false);
  const [unpublishError, setUnpublishError] = useState<string | null>(null);

  const [reviewTarget, setReviewTarget] = useState<{
    item: TrainingV2ReviewItem;
    decision: 'approve' | 'reject';
  } | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  const [marketTarget, setMarketTarget] = useState<MarketCell | null>(null);
  const [marketOverrides, setMarketOverrides] = useState<Record<string, string>>({});
  const [marketBusy, setMarketBusy] = useState(false);
  const [marketError, setMarketError] = useState<string | null>(null);

  const [gradeBusy, setGradeBusy] = useState(false);
  const [gradeError, setGradeError] = useState<string | null>(null);
  const [lastGrade, setLastGrade] = useState<TrainingV2GradeResult | null>(null);

  const loadReview = useCallback(async (status: ReviewStatus) => {
    setReviewLoading(true);
    try {
      const result = await api.adminTrainingV2.review(status);
      setReviewItems(result.items);
      setErrors((current) => ({ ...current, review: null }));
    } catch (error) {
      setReviewItems(null);
      setErrors((current) => ({
        ...current,
        review: `File de revue : ${errorMessage(error)}`,
      }));
    } finally {
      setReviewLoading(false);
    }
  }, []);

  const applyConsole = useCallback((result: TrainingV2AdminConsole) => {
    setPrograms(result.programs);
    setAllReviewItems(result.reviewAll);
    setReviewItems(result.review);
    setStats(result.stats);
    setOverview(result.overview);
    setPublications(result.publications);
    setMarketApprovals(result.markets);
    setPendingAttempts(result.pendingAttempts);
    setErrors({
      programs: result.errors.programs ? `Programmes : ${result.errors.programs}` : null,
      review: result.errors.review ? `File de revue : ${result.errors.review}` : null,
      allReview: result.errors.reviewAll ? `Aperçu de revue : ${result.errors.reviewAll}` : null,
      stats: result.errors.stats ? `Statistiques : ${result.errors.stats}` : null,
      overview: result.errors.overview ? `Agents bloqués : ${result.errors.overview}` : null,
      publications: result.errors.publications ? `Publications : ${result.errors.publications}` : null,
      markets: result.errors.markets ? `Marchés : ${result.errors.markets}` : null,
      pending: result.errors.pendingAttempts ? `Tentatives à noter : ${result.errors.pendingAttempts}` : null,
    });
  }, []);

  /**
   * UN appel pour toute la console. Les huit requêtes parallèles d'avant
   * saturaient le quota global et faisaient afficher huit cartes 429.
   */
  const loadAll = useCallback(async (reviewStatus: ReviewStatus) => {
    setLoading(true);
    setPendingLoading(true);
    setReviewLoading(true);
    try {
      applyConsole(await api.adminTrainingV2.console(reviewStatus));
    } catch (error) {
      const message = errorMessage(error);
      setPrograms(null);
      setAllReviewItems(null);
      setReviewItems(null);
      setStats(null);
      setOverview(null);
      setPublications(null);
      setMarketApprovals(null);
      setPendingAttempts(null);
      setErrors({
        programs: `Programmes : ${message}`,
        review: `File de revue : ${message}`,
        allReview: `Aperçu de revue : ${message}`,
        stats: `Statistiques : ${message}`,
        overview: `Agents bloqués : ${message}`,
        publications: `Publications : ${message}`,
        markets: `Marchés : ${message}`,
        pending: `Tentatives à noter : ${message}`,
      });
    } finally {
      setLoading(false);
      setPendingLoading(false);
      setReviewLoading(false);
    }
  }, [applyConsole]);

  useEffect(() => {
    void loadAll('pending');
  }, [loadAll]);

  const retryAll = useCallback(() => {
    void loadAll(reviewFilter);
  }, [loadAll, reviewFilter]);

  const changeReviewStatus = useCallback(
    (status: ReviewStatus) => {
      setReviewFilter(status);
      // Un changement de filtre ne recharge que la file : le reste n'a pas bougé.
      void loadReview(status);
    },
    [loadReview],
  );

  const reloadAfterDecision = useCallback(async () => {
    // L'agrégat inclut déjà la file filtrée : inutile de la redemander.
    await loadAll(reviewFilter);
  }, [loadAll, reviewFilter]);

  /* --- publication ------------------------------------------------------ */

  const openPreview = useCallback(async (program: TrainingV2AdminProgram) => {
    previewRequestRef.current += 1;
    const requestId = previewRequestRef.current;
    setPreviewTarget(program);
    setPreviewDetail(null);
    setPreviewDetailError(null);
    setPreviewDetailLoading(true);
    try {
      const detail = await api.adminTrainingV2.programDetail(program.id);
      if (previewRequestRef.current !== requestId) return;
      setPreviewDetail(detail);
    } catch (error) {
      if (previewRequestRef.current !== requestId) return;
      setPreviewDetailError(errorMessage(error));
    } finally {
      if (previewRequestRef.current === requestId) setPreviewDetailLoading(false);
    }
  }, []);

  const openPublish = useCallback((program: TrainingV2AdminProgram) => {
    setPublicationResult(null);
    setPublishError(null);
    setPublishTarget(program);
  }, []);

  const confirmPublish = useCallback(
    async (reason: string) => {
      if (!publishTarget) return;
      setPublishBusy(true);
      setPublishError(null);
      setBusyProgramId(publishTarget.id);
      try {
        const result = await api.adminTrainingV2.publish(publishTarget.id, reason);
        setPublicationIds((current) => ({
          ...current,
          [publishTarget.id]: result.publication.id,
        }));
        setPublicationResult(result);
        setPublishTarget(null);
        toast(
          'Programme publié. Les formations initiales validées de cette locale ont été révoquées.',
          'success',
        );
        await reloadAfterDecision();
      } catch (error) {
        setPublishError(publicationErrorMessage(error));
      } finally {
        setPublishBusy(false);
        setBusyProgramId(null);
      }
    },
    [publishTarget, reloadAfterDecision, toast],
  );

  const openUnpublish = useCallback((program: TrainingV2AdminProgram) => {
    setUnpublishError(null);
    setUnpublishTarget(program);
  }, []);

  const confirmUnpublish = useCallback(
    async (reason: string) => {
      if (!unpublishTarget) return;
      const fromServer = latestPublicationByProgram(publications);
      const publicationId =
        fromServer[unpublishTarget.id]?.publicationId ?? publicationIds[unpublishTarget.id];
      if (typeof publicationId !== 'number') {
        setUnpublishError(
          'Aucune publication enregistrée n’est rattachée à ce programme. Publiez-le pour obtenir une référence de dépublication.',
        );
        return;
      }
      setUnpublishBusy(true);
      setUnpublishError(null);
      setBusyProgramId(unpublishTarget.id);
      try {
        await api.adminTrainingV2.unpublish(publicationId, reason);
        setUnpublishTarget(null);
        setPublicationResult(null);
        toast('Programme dépublié et archivé.', 'success');
        await reloadAfterDecision();
      } catch (error) {
        setUnpublishError(errorMessage(error));
      } finally {
        setUnpublishBusy(false);
        setBusyProgramId(null);
      }
    },
    [publicationIds, publications, reloadAfterDecision, toast, unpublishTarget],
  );

  /* --- revue ------------------------------------------------------------ */

  const openReview = useCallback((item: TrainingV2ReviewItem, decision: 'approve' | 'reject') => {
    setReviewError(null);
    setReviewTarget({ item, decision });
  }, []);

  const confirmReview = useCallback(
    async (notes: string) => {
      if (!reviewTarget) return;
      setReviewBusy(true);
      setReviewError(null);
      try {
        await api.adminTrainingV2.decideReview(
          reviewTarget.item.id,
          reviewTarget.decision,
          notes,
        );
        toast(
          reviewTarget.decision === 'approve' ? 'Élément approuvé.' : 'Élément rejeté.',
          'success',
        );
        setReviewTarget(null);
        await reloadAfterDecision();
      } catch (error) {
        setReviewError(errorMessage(error));
      } finally {
        setReviewBusy(false);
      }
    },
    [reloadAfterDecision, reviewTarget, toast],
  );

  /* --- marchés ---------------------------------------------------------- */

  const openMarket = useCallback((cell: MarketCell) => {
    setMarketError(null);
    setMarketTarget(cell);
  }, []);

  const confirmMarket = useCallback(
    async (input: { status: MarketStatus; evidence: string; notes: string }) => {
      if (!marketTarget) return;
      setMarketBusy(true);
      setMarketError(null);
      try {
        const approval: TrainingV2MarketApproval = await api.adminTrainingV2.approveMarket(
          marketTarget.market,
          {
            locale: marketTarget.locale,
            status: input.status,
            evidence: input.evidence || undefined,
            notes: input.notes || undefined,
          },
        );
        setMarketOverrides((current) => ({
          ...current,
          [marketKey(marketTarget.market, marketTarget.locale)]: approval.status,
        }));
        setMarketTarget(null);
        toast('Décision marché enregistrée.', 'success');
        await reloadAfterDecision();
      } catch (error) {
        setMarketError(errorMessage(error));
      } finally {
        setMarketBusy(false);
      }
    },
    [marketTarget, reloadAfterDecision, toast],
  );

  /* --- notation --------------------------------------------------------- */

  const grade = useCallback(
    async (input: { attemptId: number; points: number; feedback: string }) => {
      setGradeBusy(true);
      setGradeError(null);
      try {
        const result = await api.adminTrainingV2.gradeAttempt(input.attemptId, {
          points: input.points,
          feedback: input.feedback || undefined,
        });
        setLastGrade(result);
        toast('Note enregistrée.', 'success');
        await loadAll(reviewFilter);
      } catch (error) {
        setGradeError(errorMessage(error));
      } finally {
        setGradeBusy(false);
      }
    },
    [loadAll, reviewFilter, toast],
  );

  /* --- dérivés ---------------------------------------------------------- */

  const reviewCounts = useMemo<Record<ReviewStatus, number | null>>(() => {
    const fromStats = (status: ReviewStatus): number | null =>
      stats ? countByStatus(stats.reviews, status) : sumProgramReviews(programs, status);
    return {
      pending: fromStats('pending'),
      approved: fromStats('approved'),
      rejected: fromStats('rejected'),
    };
  }, [stats, programs]);

  const marketCells = useMemo(
    () => buildMarketMatrix(programs, marketOverrides, marketApprovals),
    [programs, marketOverrides, marketApprovals],
  );

  /** Référence de publication RÉELLE : liste serveur + publication de la session. */
  const publicationIdByProgram = useMemo(() => {
    const fromServer = latestPublicationByProgram(publications);
    const result: Record<number, number> = {};
    for (const [programId, publication] of Object.entries(fromServer)) {
      result[Number(programId)] = publication.publicationId;
    }
    return { ...result, ...publicationIds };
  }, [publications, publicationIds]);

  const previewItems = useMemo(() => {
    if (!previewTarget) return [];
    return (allReviewItems ?? []).filter((item) => item.programId === previewTarget.id);
  }, [allReviewItems, previewTarget]);

  const previewModules = useMemo(() => {
    if (!previewTarget || !stats) return [];
    return stats.completionByModule.filter((row) => row.programId === previewTarget.id);
  }, [previewTarget, stats]);

  const errorList = useMemo(
    () =>
      [
        errors.programs,
        errors.review,
        errors.allReview,
        errors.stats,
        errors.overview,
        errors.publications,
        errors.markets,
        errors.pending,
      ].filter(Boolean) as string[],
    [errors],
  );

  const publishBlockers = useMemo(
    () => (publishTarget ? publicationBlockers(publishTarget) : []),
    [publishTarget],
  );

  // La console est aussi montée directement dans les tests : sans `focus`,
  // elle conserve toutes ses sections. Les onglets de `/admin/formation`
  // passent une section explicite pour éviter le mur de cartes.
  const showPrograms = focus === undefined || focus === 'programmes';
  const showReview = focus === undefined || focus === 'revue';

  return (
    <div className="space-y-5" data-testid="training-review-console">
      <div className="flex flex-col gap-3 px-1 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">
            Formation initiale — revue et publication
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Relire le contenu importé, approuver les marchés, publier une locale. Aucun contenu
            n’est modifié ici : le pack reste la source.
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={retryAll} disabled={loading}>
          <RefreshCw className={`mr-2 h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Actualiser
        </Button>
      </div>

      <TrainingErrorBanner errors={errorList} onRetry={retryAll} busy={loading || reviewLoading} />

      <TrainingReadinessSummary
        stats={stats}
        programs={programs}
        overview={overview}
        reviewCounts={reviewCounts}
      />

      {publicationResult && <PublicationResultPanel result={publicationResult} />}

      {showPrograms && (
        <>
          <ProgramsSection
            programs={programs}
            loading={loading}
            publicationIds={publicationIdByProgram}
            busyProgramId={busyProgramId}
            onPreview={(program) => void openPreview(program)}
            onPublish={openPublish}
            onUnpublish={openUnpublish}
            onRetry={retryAll}
          />

          <PublicationsSection
            publications={publications}
            loading={loading}
            error={errors.publications}
            onRetry={retryAll}
          />

          <MarketMatrix
            cells={marketCells}
            busyKey={null}
            available={programs !== null || marketApprovals !== null}
            loading={loading}
            onDecide={openMarket}
          />
        </>
      )}

      {showReview && (
        <>
          <ReviewQueueSection
            items={reviewItems}
            status={reviewFilter}
            counts={reviewCounts}
            programs={programs}
            loading={reviewLoading}
            busyId={reviewTarget?.item.id ?? null}
            onStatusChange={changeReviewStatus}
            onDecide={openReview}
            onRetry={retryAll}
          />

          <GradingSection
            stats={stats}
            pending={pendingAttempts}
            pendingLoading={pendingLoading}
            pendingError={errors.pending}
            busy={gradeBusy}
            error={gradeError}
            lastGrade={lastGrade}
            onGrade={(input) => void grade(input)}
          />

          <StatsSection stats={stats} overview={overview} />
        </>
      )}

      <ProgramPreviewDialog
        open={previewTarget !== null}
        program={previewTarget}
        reviewItems={previewItems}
        moduleStats={previewModules}
        detail={previewDetail}
        detailLoading={previewDetailLoading}
        detailError={previewDetailError}
        onClose={() => {
          previewRequestRef.current += 1;
          setPreviewTarget(null);
          setPreviewDetail(null);
          setPreviewDetailError(null);
        }}
      />

      <PublicationDialog
        open={publishTarget !== null}
        program={publishTarget}
        blockers={publishBlockers}
        busy={publishBusy}
        error={publishError}
        onClose={() => {
          if (publishBusy) return;
          setPublishTarget(null);
          setPublishError(null);
        }}
        onConfirm={(reason) => void confirmPublish(reason)}
      />

      <UnpublishDialog
        open={unpublishTarget !== null}
        program={unpublishTarget}
        publicationId={unpublishTarget ? (publicationIdByProgram[unpublishTarget.id] ?? null) : null}
        busy={unpublishBusy}
        error={unpublishError}
        onClose={() => {
          if (unpublishBusy) return;
          setUnpublishTarget(null);
          setUnpublishError(null);
        }}
        onConfirm={(reason) => void confirmUnpublish(reason)}
      />

      <ReviewDecisionDialog
        open={reviewTarget !== null}
        item={reviewTarget?.item ?? null}
        decision={reviewTarget?.decision ?? 'approve'}
        busy={reviewBusy}
        error={reviewError}
        onClose={() => {
          if (reviewBusy) return;
          setReviewTarget(null);
          setReviewError(null);
        }}
        onConfirm={(notes) => void confirmReview(notes)}
      />

      <MarketDecisionDialog
        open={marketTarget !== null}
        cell={marketTarget}
        busy={marketBusy}
        error={marketError}
        onClose={() => {
          if (marketBusy) return;
          setMarketTarget(null);
          setMarketError(null);
        }}
        onConfirm={(input) => void confirmMarket(input)}
      />

    </div>
  );
}
