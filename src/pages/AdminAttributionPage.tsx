import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Briefcase,
  Check,
  CheckCircle2,
  ChevronRight,
  Globe,
  History,
  MapPin,
  Phone,
  RefreshCw,
  SearchX,
  ShieldCheck,
  SlidersHorizontal,
  Undo2,
  UserRoundCheck,
  Users,
  UserX,
  type LucideIcon,
} from 'lucide-react';
import {
  api,
  ApiError,
  attributionTargets,
  invalidateApiCache,
  repLabel,
  type AttributionFilters,
  type AttributionOwnerFilter,
  type AssignmentBatchHistoryItem,
  type BulkAssignFilterPreview,
  type FiltreSite,
  type TeamUser,
} from '../lib/api';
import { cn, formatDate, formatDateTime } from '../lib/utils';
import { ContactsFiltersDrawer, FiltersField, FiltersSection } from '../components/contacts/ContactsFiltersDrawer';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { EmptyState } from '../components/ui/empty-state';
import { FOCUS_RING } from '../components/ui/focus';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { Select } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { useToast } from '../components/ui/toast';

/**
 * ATTRIBUTION DES PROSPECTS — `/admin/attribution`.
 *
 * L'écran est un assistant en TROIS étapes, pas un mur de filtres :
 *
 *   1. « Quoi ? »    — des cartes de présélection répondent à la question ;
 *   2. « À qui ? »   — un seul commercial actif, ou le retour au pool partagé ;
 *   3. « Vérifier »  — une phrase en français dit exactement ce qui va se passer.
 *
 * Le compteur apparaît dès le premier choix : l'API d'aperçu est en lecture
 * seule, aucun prospect n'est déplacé avant « Confirmer ». Après confirmation,
 * un panneau « Annuler » reste disponible cinq minutes, y compris après un
 * rechargement de la page : l'identifiant du lot est conservé localement.
 *
 * Règles de produit portées par l'API et rendues lisibles ici :
 *   • archivés/fusionnés : jamais déplacés ;
 *   • fiches déjà travaillées (appel, affaire, RDV, session, claim actif) :
 *     protégées par défaut ;
 *   • fiches détenues par un autre agent : protégées par défaut ;
 *   • plafond de 5 000 prospects par opération.
 *
 * Aucune écriture optimiste : les chiffres affichés viennent toujours de la
 * réponse du serveur.
 */

/** Fenêtre d'annulation garantie par `POST /contacts/bulk-assign/:id/undo`. */
export const ATTRIBUTION_UNDO_WINDOW_MS = 5 * 60 * 1000;

/** Clé locale du dernier lot annulable : survit à un rechargement de page. */
export const ATTRIBUTION_UNDO_STORAGE_KEY = 'crm-app.attribution.last-batch.v1';

export type AssistantStep = 1 | 2 | 3;

export const ATTRIBUTION_STEPS: ReadonlyArray<{
  id: AssistantStep;
  label: string;
  hint: string;
}> = [
  { id: 1, label: 'Quoi ?', hint: 'Les prospects concernés' },
  { id: 2, label: 'À qui ?', hint: 'Le commercial destinataire' },
  { id: 3, label: 'Vérifier', hint: 'Le résumé avant confirmation' },
];

/** Présélections de l'étape 1 ; « Affiner » ajoute des critères à la base choisie. */
export type ScopePreset = 'unassigned' | 'city' | 'activity' | 'no-site';

/** Statut de propriété ACTUEL proposé par « Affiner ». */
type OwnerStatus = 'unassigned' | 'all' | 'agent';

interface AppliedBatch {
  batchId: string;
  changed: number;
  targetId: number | null;
  targetName: string | null;
  appliedAt: number;
  /** `batch` = lot daté ; `withdrawal` = retrait motivé. */
  kind: 'batch' | 'withdrawal';
  /** Échéance ISO du lot (null pour un retrait). */
  dueAt: string | null;
  /** Motif saisi, conservé pour l'affichage après rechargement. */
  note: string | null;
}

/** Message d'erreur API en français, sans exposer de code technique brut. */
export function attributionErrorMessage(err: unknown): string {
  if (err instanceof TypeError) {
    return "Connexion à l'API impossible. Vérifiez votre accès réseau puis réessayez.";
  }
  if (err instanceof ApiError) {
    const serverMessage = typeof err.payload?.error === 'string' ? err.payload.error : '';
    switch (err.status) {
      case 403:
        return 'Vos droits ne permettent pas cette attribution (réservée à l’administration).';
      case 409:
        return serverMessage
          || 'La base a changé depuis la vérification : relancez la vérification.';
      case 410:
        return serverMessage || 'La fenêtre d’annulation de 5 minutes est écoulée.';
      case 422:
        return serverMessage || 'Le plafond d’attribution est dépassé : affinez votre choix à l’étape 1.';
      default:
        return serverMessage || `Erreur serveur (${err.status}).`;
    }
  }
  return err instanceof Error ? err.message : 'Erreur inconnue.';
}

/** `mm:ss` restant avant la fin de la fenêtre d'annulation. */
export function formatUndoCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Pluriel français simple : au-delà de un, on accorde. */
function plural(count: number, singular: string, pluralForm: string): string {
  return count > 1 ? pluralForm : singular;
}

function formatNumber(value: number): string {
  return value.toLocaleString('fr-CH');
}

/** Initiales d'un nom, pour l'avatar des cartes destinataire. */
function initials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part.charAt(0).toUpperCase())
      .join('') || '?'
  );
}

export interface AttributionSummaryInput {
  assignable: number;
  worked: number;
  archived: number;
  otherOwner: number;
  targetName: string | null;
  reassignWorked: boolean;
}

export interface AttributionSummary {
  headline: string;
  worked: string;
  archived: string | null;
  otherOwner: string | null;
}

/**
 * Résumé en langage naturel de l'étape 3. Fonction pure : les tests peuvent
 * figer le vocabulaire sans navigateur ni serveur.
 */
export function buildAttributionSummary({
  assignable,
  worked,
  archived,
  otherOwner,
  targetName,
  reassignWorked,
}: AttributionSummaryInput): AttributionSummary {
  const headline = targetName
    ? assignable === 0
      ? `Aucun prospect ne sera attribué à ${targetName}.`
      : `${formatNumber(assignable)} ${plural(assignable, 'prospect', 'prospects')} ${plural(assignable, 'sera attribué', 'seront attribués')} à ${targetName}.`
    : assignable === 0
      ? 'Aucun prospect ne sera remis au pool partagé.'
      : `${formatNumber(assignable)} ${plural(assignable, 'prospect', 'prospects')} ${plural(assignable, 'reviendra', 'reviendront')} au pool partagé.`;

  const workedSentence = reassignWorked
    ? worked === 0
      ? 'Aucune fiche en cours n’est concernée par cette reprise.'
      : `${formatNumber(worked)} ${plural(worked, 'fiche en cours sera également réattribuée', 'fiches en cours seront également réattribuées')}.`
    : worked === 0
      ? 'Aucune fiche en cours ne sera ignorée.'
      : `${formatNumber(worked)} ${plural(worked, 'fiche en cours sera ignorée', 'fiches en cours seront ignorées')}.`;

  return {
    headline,
    worked: workedSentence,
    archived:
      archived > 0
        ? `${formatNumber(archived)} ${plural(archived, 'fiche archivée restera', 'fiches archivées resteront')} hors du lot.`
        : null,
    otherOwner:
      otherOwner > 0
        ? `${formatNumber(otherOwner)} ${plural(otherOwner, 'fiche détenue par un autre commercial restera protégée', 'fiches détenues par un autre commercial resteront protégées')}.`
        : null,
  };
}

/** Lit le dernier lot annulable, en ignorant tout contenu expiré ou invalide. */
function readStoredBatch(): AppliedBatch | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ATTRIBUTION_UNDO_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AppliedBatch>;
    if (
      typeof parsed.batchId !== 'string'
      || typeof parsed.changed !== 'number'
      || typeof parsed.appliedAt !== 'number'
      || (parsed.targetId !== null && typeof parsed.targetId !== 'number')
      || (parsed.targetName !== null && typeof parsed.targetName !== 'string')
    ) {
      window.localStorage.removeItem(ATTRIBUTION_UNDO_STORAGE_KEY);
      return null;
    }
    if (parsed.appliedAt + ATTRIBUTION_UNDO_WINDOW_MS <= Date.now()) {
      window.localStorage.removeItem(ATTRIBUTION_UNDO_STORAGE_KEY);
      return null;
    }
    return {
      batchId: parsed.batchId,
      changed: parsed.changed,
      targetId: parsed.targetId ?? null,
      targetName: parsed.targetName ?? null,
      appliedAt: parsed.appliedAt,
      // Un lot mémorisé par l'ancienne version n'a pas ces champs : on le
      // relit comme un lot daté sans échéance connue, jamais comme un retrait.
      kind: parsed.kind === 'withdrawal' ? 'withdrawal' : 'batch',
      dueAt: typeof parsed.dueAt === 'string' ? parsed.dueAt : null,
      note: typeof parsed.note === 'string' ? parsed.note : null,
    };
  } catch {
    try {
      window.localStorage.removeItem(ATTRIBUTION_UNDO_STORAGE_KEY);
    } catch {
      // Stockage indisponible : rien à nettoyer.
    }
    return null;
  }
}

/** Écrit (ou efface) le lot annulable. Les erreurs de stockage sont sans effet. */
function persistBatch(batch: AppliedBatch | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (batch) {
      window.localStorage.setItem(ATTRIBUTION_UNDO_STORAGE_KEY, JSON.stringify(batch));
    } else {
      window.localStorage.removeItem(ATTRIBUTION_UNDO_STORAGE_KEY);
    }
  } catch {
    // Navigation privée ou quota plein : le panneau reste utilisable en mémoire.
  }
}

/** Compteur compact réutilisé à l'étape 1 et dans le résumé. */
function PreviewStat({
  label,
  value,
  tone = 'muted',
  testId,
}: {
  label: string;
  value: number;
  tone?: 'primary' | 'warning' | 'muted';
  testId?: string;
}) {
  const toneClass =
    tone === 'primary'
      ? 'border-primary/40 bg-primary/5 text-foreground'
      : tone === 'warning'
        ? 'border-warning/40 bg-warning/5 text-foreground'
        : 'border-border bg-muted/30 text-foreground';
  return (
    <div className={`rounded-md border px-3 py-2.5 ${toneClass}`} data-testid={testId}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-xl font-semibold tabular-nums">{formatNumber(value)}</p>
    </div>
  );
}

/** Bandeau d'erreur réutilisable, avec relance optionnelle. */
function ErrorBanner({
  message,
  onRetry,
  retrying = false,
  testId,
}: {
  message: string;
  onRetry?: () => void;
  retrying?: boolean;
  testId?: string;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <span>{message}</span>
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          <RefreshCw className={`mr-1 h-3.5 w-3.5 ${retrying ? 'animate-spin' : ''}`} /> Réessayer
        </Button>
      )}
    </div>
  );
}

/** Carte de présélection de l'étape 1 (bouton radio). */
function PresetCard({
  active,
  icon: Icon,
  title,
  description,
  onClick,
  testId,
  children,
}: {
  active: boolean;
  icon: LucideIcon;
  title: string;
  description: string;
  onClick: () => void;
  testId?: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex flex-col rounded-lg border bg-card transition-colors',
        active ? 'border-primary bg-primary/5' : 'border-border',
      )}
      data-testid={testId}
    >
      <button
        type="button"
        role="radio"
        aria-checked={active}
        onClick={onClick}
        className={cn('flex min-h-24 w-full items-start gap-3 p-4 text-left', FOCUS_RING)}
      >
        <span
          className={cn(
            'flex h-10 w-10 shrink-0 items-center justify-center rounded-md',
            active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
          )}
        >
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
            {title}
            {active && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
          </span>
          <span className="mt-1 block text-xs text-muted-foreground">{description}</span>
        </span>
      </button>
      {active && children && <div className="border-t border-border p-4 pt-3">{children}</div>}
    </div>
  );
}

/** Carte destinataire de l'étape 2 (bouton radio). */
function TargetCard({
  active,
  title,
  meta,
  onClick,
  testId,
  icon: Icon,
  initialsText,
}: {
  active: boolean;
  title: string;
  meta: React.ReactNode;
  onClick: () => void;
  testId?: string;
  icon?: LucideIcon;
  initialsText?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        'flex min-h-16 w-full items-center gap-3 rounded-lg border bg-card p-4 text-left transition-colors',
        FOCUS_RING,
        active ? 'border-primary bg-primary/5' : 'border-border hover:bg-accent/40',
      )}
    >
      <span
        className={cn(
          'flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold',
          active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
        )}
        aria-hidden="true"
      >
        {Icon ? <Icon className="h-5 w-5" /> : initialsText}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
          {title}
          {active && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{meta}</span>
      </span>
    </button>
  );
}

/** Stepper visible ; compact sur mobile (une étape par écran). */
function AssistantStepper({
  current,
  onGoBack,
}: {
  current: AssistantStep;
  onGoBack: (step: AssistantStep) => void;
}) {
  return (
    <nav aria-label="Étapes de l’attribution" data-testid="attribution-stepper" className="space-y-2">
      <div className="flex items-center justify-between gap-3 sm:hidden" data-testid="attribution-mobile-step">
        <p className="text-sm font-semibold">Étape {current} sur 3</p>
        <p className="text-sm text-muted-foreground">{ATTRIBUTION_STEPS[current - 1].label}</p>
      </div>

      <ol className="hidden items-center gap-1 sm:flex">
        {ATTRIBUTION_STEPS.map((item, index) => {
          const done = item.id < current;
          const active = item.id === current;
          return (
            <li key={item.id} className="flex min-w-0 flex-1 items-center gap-1">
              {index > 0 && (
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <Button
                type="button"
                variant="ghost"
                onClick={() => onGoBack(item.id)}
                disabled={item.id > current}
                aria-current={active ? 'step' : undefined}
                className={cn(
                  'h-auto min-h-11 min-w-0 flex-1 justify-start gap-2 px-2 py-1 text-left',
                  done ? 'hover:bg-accent' : 'cursor-default',
                )}
              >
                <span
                  className={cn(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                    active
                      ? 'bg-primary text-primary-foreground'
                      : done
                        ? 'bg-success/15 text-success'
                        : 'bg-muted text-muted-foreground',
                  )}
                  aria-hidden="true"
                >
                  {done ? <Check className="h-4 w-4" /> : item.id}
                </span>
                <span className="min-w-0">
                  <span
                    className={cn(
                      'block truncate text-sm font-medium',
                      active ? 'text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {item.label}
                  </span>
                  <span className="hidden truncate text-[11px] text-muted-foreground lg:block">
                    {item.hint}
                  </span>
                </span>
              </Button>
            </li>
          );
        })}
      </ol>

      <div className="flex gap-1.5 sm:hidden" aria-hidden="true">
        {ATTRIBUTION_STEPS.map((item) => (
          <span
            key={item.id}
            className={cn(
              'h-1.5 flex-1 rounded-full',
              item.id <= current ? 'bg-primary' : 'bg-muted',
            )}
          />
        ))}
      </div>
    </nav>
  );
}

export function AdminAttributionPage() {
  const { toast } = useToast();

  // --- Référentiels ------------------------------------------------------
  const [roster, setRoster] = useState<TeamUser[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [cities, setCities] = useState<string[]>([]);
  const [activities, setActivities] = useState<string[]>([]);

  // --- Assistant ---------------------------------------------------------
  const [step, setStep] = useState<AssistantStep>(1);
  const [preset, setPreset] = useState<ScopePreset>('unassigned');
  const [drawerOpen, setDrawerOpen] = useState(false);

  // --- Périmètre (étape 1) ----------------------------------------------
  const [ownerStatus, setOwnerStatus] = useState<OwnerStatus>('unassigned');
  const [ownerId, setOwnerId] = useState('');
  const [city, setCity] = useState('');
  const [activity, setActivity] = useState('');
  const [site, setSite] = useState<FiltreSite>('tous');
  const [search, setSearch] = useState('');

  // --- Destinataire (étape 2) -------------------------------------------
  const [target, setTarget] = useState<'' | 'none' | string>('');

  // --- Vérification / application ---------------------------------------
  const [reassignWorked, setReassignWorked] = useState(false);
  // --- Lot : échéance et motif ------------------------------------------
  // L'échéance n'est plus une option cachée : c'est elle qui déclenche le
  // retour du reliquat (R3). Un retrait, lui, exige un motif.
  const [dueInDays, setDueInDays] = useState(30);
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<{ data: BulkAssignFilterPreview; key: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [lastBatch, setLastBatch] = useState<AppliedBatch | null>(readStoredBatch);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // --- Historique des lots ----------------------------------------------
  // La base savait déjà tout (`kind`, `due_at`, `closed_at`, `note`) ; aucune
  // surface ne le lisait. C'est la mémoire de l'admin.
  const [history, setHistory] = useState<AssignmentBatchHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const previewSeq = useRef(0);
  const expiredPersisted = useRef(false);

  const loadAgents = useCallback(async () => {
    setAgentsLoading(true);
    setAgentsError(null);
    try {
      const users = await api.auth.users();
      // On conserve TOUT le roster pour les sélecteurs de portefeuille :
      // un compte parti ou administrateur peut encore détenir des fiches. La
      // cible, elle, est strictement filtrée sur les agents actifs plus bas.
      setRoster(users);
    } catch (err) {
      setRoster([]);
      setAgentsError(attributionErrorMessage(err));
    } finally {
      setAgentsLoading(false);
    }
  }, []);

  /** Rafraîchit les portefeuilles après une écriture, sans repasser en chargement. */
  const refreshAgentsQuietly = useCallback(() => {
    invalidateApiCache('auth.users');
    api.auth.users()
      .then((nextRoster) => setRoster(nextRoster))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const result = await api.portfolio.history(20);
      setHistory(result.batches);
    } catch (err) {
      setHistoryError(attributionErrorMessage(err));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // Passerelle depuis Répartition : `/admin/attribution?agent=42` pré-remplit
  // le destinataire. Sans cela, l'admin qui constate un déséquilibre devait
  // retrouver le même agent à la main dans l'étape 2.
  const [searchParams] = useSearchParams();
  const preselectionApplied = useRef(false);
  useEffect(() => {
    if (preselectionApplied.current) return;
    const wanted = searchParams.get('agent');
    if (!wanted) {
      preselectionApplied.current = true;
      return;
    }
    if (roster.length === 0) return;
    if (roster.some((user) => String(user.id) === wanted)) {
      setTarget(wanted);
      preselectionApplied.current = true;
    }
  }, [searchParams, roster]);

  useEffect(() => {
    let cancelled = false;
    // Les référentiels ville/activité sont une commodité : leur échec ne bloque
    // pas l'écran, la saisie libre reste possible.
    Promise.allSettled([api.contacts.cities(), api.contacts.activities()]).then(
      ([villes, activites]) => {
        if (cancelled) return;
        if (villes.status === 'fulfilled') setCities(villes.value);
        if (activites.status === 'fulfilled') setActivities(activites.value);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Compte à rebours de la fenêtre d'annulation : un seul intervalle.
  useEffect(() => {
    if (!lastBatch) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [lastBatch]);

  // Ne pas laisser un lot expiré revenir au prochain rechargement.
  useEffect(() => {
    if (!lastBatch) {
      expiredPersisted.current = false;
      return;
    }
    if (lastBatch.appliedAt + ATTRIBUTION_UNDO_WINDOW_MS <= now && !expiredPersisted.current) {
      expiredPersisted.current = true;
      persistBatch(null);
    }
  }, [lastBatch, now]);

  const filters = useMemo<AttributionFilters>(() => {
    const ownerFilter: AttributionOwnerFilter | undefined =
      ownerStatus === 'unassigned'
        ? null
        : ownerStatus === 'all'
          ? 'all'
          : ownerId
            ? Number(ownerId)
            : undefined;

    const next: AttributionFilters = {
      // Toujours inclus : les fiches sans numéro ne sont jamais proposées.
      hasPhone: true,
    };
    if (ownerFilter !== undefined) next.assignedTo = ownerFilter;
    if (city.trim()) next.city = city.trim();
    if (activity.trim()) next.activity = activity.trim();
    if (site !== 'tous') next.site = site;
    if (search.trim()) next.q = search.trim();
    return next;
  }, [ownerStatus, ownerId, city, activity, site, search]);

  const filtersReady = ownerStatus !== 'agent' || ownerId !== '';
  // Une présélection « ville » ou « activité » sans valeur ne décrit rien :
  // on n'affiche pas le compteur tant que le choix n'est pas complet, sinon il
  // montrerait le total de tous les non attribués et induirait en erreur.
  const scopeComplete =
    !(preset === 'city' && !city.trim())
    && !(preset === 'activity' && !activity.trim());

  // MP-1/MP-2 — les managers actifs sont des cibles d'attribution valides.
  // L'admin reste exclu : il n'est pas un commercial.
  const activeAgents = useMemo(() => attributionTargets(roster), [roster]);
  const selectedAgent = useMemo(
    () => activeAgents.find((agent) => String(agent.id) === target) ?? null,
    [activeAgents, target],
  );
  const targetId: number | null = target === '' || target === 'none' ? null : Number(target);

  const currentKey = useMemo(
    () => JSON.stringify({
      filters,
      target: target === '' ? null : target,
      reassignWorked,
    }),
    [filters, target, reassignWorked],
  );
  const previewMatches = preview !== null && preview.key === currentKey;

  // Vérification automatique, légèrement différée pour ne pas appeler l'API à
  // chaque frappe. Chaque requête porte un numéro : une réponse tardive ne peut
  // pas écraser un choix plus récent.
  useEffect(() => {
    if (!filtersReady || !scopeComplete) {
      previewSeq.current += 1;
      setPreview(null);
      setPreviewError(null);
      setPreviewing(false);
      return;
    }
    const seq = ++previewSeq.current;
    const key = currentKey;
    setPreviewing(true);
    setPreviewError(null);
    const timer = window.setTimeout(() => {
      api.contacts.bulkAssignFilterPreview({
        filters,
        // À l'étape 1, aucun destinataire n'est encore choisi : la vérification
        // décrit le pool partagé, ce qui suffit pour compter les prospects.
        assignedTo: targetId,
        reassignWorked,
      })
        .then((data) => {
          if (seq !== previewSeq.current) return;
          setPreview({ data, key });
        })
        .catch((err) => {
          if (seq !== previewSeq.current) return;
          setPreview(null);
          setPreviewError(attributionErrorMessage(err));
        })
        .finally(() => {
          if (seq === previewSeq.current) setPreviewing(false);
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [currentKey, filtersReady, filters, targetId, reassignWorked, previewNonce, scopeComplete]);

  const retryPreview = () => setPreviewNonce((value) => value + 1);

  const canGoNextFromScope = filtersReady && scopeComplete;
  const targetReady = target === 'none' || selectedAgent !== null;
  const canGoNext = step === 1
    ? canGoNextFromScope
    : step === 2
      ? target !== '' && targetReady
      : false;

  const goNext = () => {
    if (!canGoNext) return;
    setStep((value) => (value < 3 ? ((value + 1) as AssistantStep) : value));
  };
  const goBack = () => setStep((value) => (value > 1 ? ((value - 1) as AssistantStep) : value));

  /** Applique une présélection et remet les critères incompatibles à zéro. */
  const choosePreset = (next: ScopePreset) => {
    setPreset(next);
    setOwnerStatus('unassigned');
    setOwnerId('');
    setSearch('');
    if (next === 'unassigned') {
      setCity('');
      setActivity('');
      setSite('tous');
    } else if (next === 'city') {
      setActivity('');
      setSite('tous');
    } else if (next === 'activity') {
      setCity('');
      setSite('tous');
    } else if (next === 'no-site') {
      setCity('');
      setActivity('');
      setSite('sans');
    }
  };

  /**
   * « Réinitialiser » dans le tiroir : on ne touche qu'aux critères avancés.
   * La présélection de base (ville, activité, sans site) reste intacte.
   */
  const resetAdvancedFilters = () => {
    setOwnerStatus('unassigned');
    setOwnerId('');
    setSearch('');
    setSite(preset === 'no-site' ? 'sans' : 'tous');
  };

  const advancedCount =
    (ownerStatus !== 'unassigned' ? 1 : 0)
    + (search.trim() ? 1 : 0)
    + (site !== 'tous' && preset !== 'no-site' ? 1 : 0);

  const canApply =
    previewMatches
    && preview !== null
    && target !== ''
    && targetReady
    && filtersReady
    && preview.data.assignable > 0
    && !preview.data.overCap
    && !previewing
    && !applying
    // Un retrait sans motif serait un acte muet : le serveur le refuse, et
    // l'écran ne doit pas laisser croire qu'il suffit de cliquer.
    && (targetId !== null || note.trim().length > 0);

  const apply = async () => {
    if (
      !preview
      || !previewMatches
      || target === ''
      || (target !== 'none' && !selectedAgent)
    ) return;
    setApplying(true);
    setApplyError(null);
    try {
      const result = await api.contacts.bulkAssignFilter({
        filters,
        assignedTo: targetId,
        expectedCount: preview.data.assignable,
        reassignWorked,
        confirm: true,
        // Le lot naît daté ; un retrait transmet son motif au journal.
        dueInDays: targetId === null ? undefined : dueInDays,
        note: note.trim() || undefined,
      });

      const targetName = targetId === null ? null : selectedAgent?.name ?? null;
      const nextBatch: AppliedBatch | null = result.changed > 0
        ? {
            batchId: result.batchId,
            changed: result.changed,
            targetId,
            targetName,
            appliedAt: Date.now(),
            kind: result.kind,
            dueAt: result.dueAt,
            note: result.note,
          }
        : null;

      if (nextBatch) {
        setLastBatch(nextBatch);
        persistBatch(nextBatch);
        expiredPersisted.current = false;
        setNow(Date.now());
      }

      if (result.changed === 0) {
        toast('Aucun prospect n’a été déplacé.', 'info');
      } else if (targetId === null) {
        toast(
          `${formatNumber(result.changed)} ${plural(result.changed, 'prospect retiré', 'prospects retirés')} — motif : ${result.note ?? note.trim()}.`,
          'success',
        );
      } else {
        const echeance = result.dueAt ? ` Échéance ${formatDate(result.dueAt)}.` : '';
        toast(
          `${formatNumber(result.changed)} ${plural(result.changed, 'prospect attribué', 'prospects attribués')} à ${targetName ?? 'cet agent'}.${echeance}`,
          'success',
        );
      }
      // Le motif appartient à l'opération qui vient d'être confirmée : le
      // laisser en place ferait signer le retrait suivant avec l'ancienne raison.
      setNote('');

      // Le périmètre vient de changer : la vérification est relancée pour
      // afficher le nouveau nombre, et l'assistant revient au premier choix.
      setPreview(null);
      setPreviewNonce((value) => value + 1);
      setStep(1);
      refreshAgentsQuietly();
      void loadHistory();
      // Le panneau de succès vit en haut de page : on y ramène l'utilisateur,
      // sinon le bouton « Annuler » reste hors écran après la confirmation.
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (err) {
      const message = attributionErrorMessage(err);
      setApplyError(message);
      toast(message, 'error');
      if (err instanceof ApiError && (err.status === 409 || err.status === 422)) {
        setPreview(null);
        retryPreview();
      }
    } finally {
      setApplying(false);
    }
  };

  const undo = async () => {
    if (!lastBatch) return;
    setUndoing(true);
    setUndoError(null);
    try {
      const result = await api.contacts.bulkAssignBatchUndo(lastBatch.batchId);
      toast(
        `${formatNumber(result.restored)} ${plural(result.restored, 'prospect restauré', 'prospects restaurés')}`
          + (result.skipped > 0 ? `, ${formatNumber(result.skipped)} ignoré${result.skipped > 1 ? 's' : ''}.` : '.'),
        'success',
      );
      setLastBatch(null);
      persistBatch(null);
      setPreviewNonce((value) => value + 1);
      refreshAgentsQuietly();
    } catch (err) {
      const message = attributionErrorMessage(err);
      setUndoError(message);
      toast(message, 'error');
      if (err instanceof ApiError) {
        const conflicted = err.payload !== null && 'conflicts' in err.payload;
        // Lot expiré ou déjà annulé : plus rien à proposer.
        if (err.status === 410 || (err.status === 409 && !conflicted)) {
          setLastBatch(null);
          persistBatch(null);
        }
      }
    } finally {
      setUndoing(false);
    }
  };

  const dismissBatch = () => {
    setLastBatch(null);
    setUndoError(null);
    persistBatch(null);
  };

  const remainingMs = lastBatch
    ? Math.min(
        ATTRIBUTION_UNDO_WINDOW_MS,
        Math.max(0, lastBatch.appliedAt + ATTRIBUTION_UNDO_WINDOW_MS - now),
      )
    : 0;
  const undoOpen = lastBatch !== null && remainingMs > 0;

  const cityOptions = city && !cities.includes(city) ? [city, ...cities] : cities;
  const activityOptions = activity && !activities.includes(activity) ? [activity, ...activities] : activities;

  const scopeLabel =
    preset === 'city'
      ? city.trim()
        ? `Ville de ${city.trim()}`
        : 'Une ville à choisir'
      : preset === 'activity'
        ? activity.trim()
          ? `Activité « ${activity.trim()} »`
          : 'Une activité à choisir'
        : preset === 'no-site'
          ? 'Prospects sans site web'
          : 'Prospects non attribués';

  const targetLabel = targetId === null
    ? 'Personne (retour au pool partagé)'
    : selectedAgent?.name ?? `Compte #${targetId}`;

  const selectedOwner = roster.find((user) => String(user.id) === ownerId) ?? null;
  const ownerFilterLabel = ownerStatus === 'all'
    ? 'tous'
    : selectedOwner
      ? repLabel(selectedOwner)
      : 'à choisir';

  const summary = buildAttributionSummary({
    assignable: preview?.data.assignable ?? 0,
    worked: preview?.data.protected.worked ?? 0,
    archived: preview?.data.protected.archived ?? 0,
    otherOwner: preview?.data.protected.otherOwner ?? 0,
    targetName: targetId === null ? null : targetLabel,
    reassignWorked,
  });

  return (
    <div className="space-y-4" data-testid="admin-attribution-page">
      <PageHeader
        icon={UserRoundCheck}
        title="Attribution des prospects"
        subtitle={
          <>
            Trois étapes pour confier des prospects à un commercial : choisissez lesquels,
            à qui, puis vérifiez le résumé. Chaque attribution crée un lot daté (30 jours
            par défaut) : à l’échéance, les fiches non travaillées retournent à la file.
            Les fiches en cours et les fiches archivées sont protégées. Plafond : 5 000
            prospects par opération, annulation possible pendant 5 minutes.
          </>
        }
        actions={
          <Button variant="outline" size="sm" onClick={() => void loadAgents()} disabled={agentsLoading}>
            <RefreshCw className={`mr-1 h-3.5 w-3.5 ${agentsLoading ? 'animate-spin' : ''}`} />
            Actualiser les portefeuilles
          </Button>
        }
      />

      {lastBatch && (
        <Card
          className="border-success/40 bg-success/5"
          data-testid="attribution-undo-panel"
          role="status"
        >
          <CardContent className="flex flex-wrap items-center gap-3 p-4">
            <CheckCircle2 className="h-5 w-5 shrink-0 text-success" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {formatNumber(lastBatch.changed)} {plural(lastBatch.changed, 'prospect', 'prospects')}{' '}
                {lastBatch.targetId === null
                  ? 'remis au pool partagé'
                  : `attribués à ${lastBatch.targetName ?? `compte #${lastBatch.targetId}`}`}
                .
              </p>
              <p className="text-xs text-muted-foreground">
                {lastBatch.kind === 'withdrawal'
                  ? `Retrait motivé${lastBatch.note ? ` — ${lastBatch.note}` : ''}.`
                  : lastBatch.dueAt
                    ? `Lot daté · échéance ${formatDate(lastBatch.dueAt)}${lastBatch.note ? ` · ${lastBatch.note}` : ''}.`
                    : 'Lot sans échéance (mouvement historique).'}
              </p>
              <p className="text-xs text-muted-foreground">
                {undoOpen
                  ? `Annulation possible encore ${formatUndoCountdown(remainingMs)}.`
                  : 'La fenêtre d’annulation de 5 minutes est écoulée ; l’historique conserve la trace de l’opération.'}
              </p>
            </div>
            {undoOpen ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void undo()}
                loading={undoing}
                data-testid="attribution-undo"
              >
                <Undo2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                Annuler
              </Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={dismissBatch}>
                Fermer
              </Button>
            )}
          </CardContent>
          {undoError && (
            <div className="px-4 pb-4">
              <ErrorBanner message={undoError} testId="attribution-undo-error" />
            </div>
          )}
        </Card>
      )}

      <Card data-testid="attribution-history">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <History className="h-4 w-4 text-primary" aria-hidden="true" />
            Historique des lots
          </CardTitle>
          <CardDescription>
            Les 20 dernières opérations, attributions et retraits confondus. Chaque lot garde son
            échéance, son motif et son état de clôture.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {historyLoading ? (
            <p className="text-sm text-muted-foreground">Chargement de l’historique…</p>
          ) : historyError ? (
            <ErrorBanner
              message={historyError}
              onRetry={() => void loadHistory()}
              retrying={historyLoading}
              testId="attribution-history-error"
            />
          ) : history.length === 0 ? (
            <EmptyState
              variant="inline"
              icon={History}
              title="Aucun lot pour le moment"
              description="La première attribution ou le premier retrait apparaîtra ici, avec son échéance et son motif."
            />
          ) : (
            <ul className="divide-y divide-border rounded-md border border-border/70">
              {history.map((batch) => (
                <li
                  key={batch.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm"
                  data-testid="attribution-history-row"
                >
                  <span className="tabular-nums text-muted-foreground">
                    {formatDateTime(batch.createdAt)}
                  </span>
                  <span
                    className={cn(
                      'rounded-full border px-2 py-0.5 text-xs',
                      batch.kind === 'withdrawal'
                        ? 'border-warning/40 text-warning'
                        : 'border-border text-muted-foreground',
                    )}
                  >
                    {batch.kind === 'withdrawal'
                      ? 'Retrait'
                      : batch.kind === 'batch'
                        ? 'Lot daté'
                        : 'Historique'}
                  </span>
                  <span className="font-medium text-foreground">
                    {batch.kind === 'withdrawal'
                      ? `${formatNumber(batch.changed)} ${plural(batch.changed, 'fiche retirée', 'fiches retirées')}${batch.target ? ` à ${batch.target.name}` : ''}`
                      : `${formatNumber(batch.changed)} ${plural(batch.changed, 'fiche', 'fiches')} → ${batch.target?.name ?? '—'}`}
                  </span>
                  {batch.dueAt && (
                    <span className="text-muted-foreground">échéance {formatDate(batch.dueAt)}</span>
                  )}
                  {batch.closedAt && (
                    <span className="text-muted-foreground">
                      clos · {batch.closedReason ?? 'clôturé'}
                    </span>
                  )}
                  {batch.undoneAt && <span className="text-warning">annulé</span>}
                  {batch.note && (
                    <span className="w-full truncate text-xs text-muted-foreground">
                      « {batch.note} »
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card data-testid="attribution-assistant">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
            Attribution guidée
          </CardTitle>
          <CardDescription>
            Une question à la fois. Rien n’est modifié avant la confirmation de l’étape 3.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <AssistantStepper current={step} onGoBack={(next) => {
            if (next < step) setStep(next);
          }} />

          {/* ---------------------------------------------------------- */}
          {/* Étape 1 — Quoi ?                                            */}
          {/* ---------------------------------------------------------- */}
          {step === 1 && (
            <section className="space-y-4" data-testid="attribution-step-scope" aria-labelledby="attribution-scope-title">
              <div>
                <h3 id="attribution-scope-title" className="text-base font-semibold">
                  Quels prospects voulez-vous attribuer ?
                </h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Choisissez une catégorie. Le nombre se met à jour tout de suite, sans rien modifier.
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Prospects concernés">
                <PresetCard
                  active={preset === 'unassigned'}
                  icon={Users}
                  title="Tous les prospects non attribués"
                  description="Le choix par défaut : ceux qui attendent dans le pool partagé."
                  onClick={() => choosePreset('unassigned')}
                  testId="attribution-preset-unassigned"
                />
                <PresetCard
                  active={preset === 'city'}
                  icon={MapPin}
                  title="Ceux d’une ville"
                  description="Tous les prospects non attribués d’une ville précise."
                  onClick={() => choosePreset('city')}
                  testId="attribution-preset-city"
                >
                  <label htmlFor="attribution-city" className="block text-sm font-medium">
                    Ville
                  </label>
                  {cityOptions.length > 0 ? (
                    <Select
                      id="attribution-city"
                      className="mt-1"
                      value={city}
                      onChange={(event) => setCity(event.target.value)}
                    >
                      <option value="">Choisir une ville…</option>
                      {cityOptions.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input
                      id="attribution-city"
                      className="mt-1"
                      value={city}
                      onChange={(event) => setCity(event.target.value)}
                      placeholder="Saisir une ville"
                      autoComplete="off"
                    />
                  )}
                  <p className="mt-1 text-xs text-muted-foreground">
                    La liste vient des fiches existantes.
                  </p>
                </PresetCard>
                <PresetCard
                  active={preset === 'activity'}
                  icon={Briefcase}
                  title="Ceux d’une activité"
                  description="Tous les prospects non attribués d’un secteur d’activité."
                  onClick={() => choosePreset('activity')}
                  testId="attribution-preset-activity"
                >
                  <label htmlFor="attribution-activity" className="block text-sm font-medium">
                    Activité
                  </label>
                  {activityOptions.length > 0 ? (
                    <Select
                      id="attribution-activity"
                      className="mt-1"
                      value={activity}
                      onChange={(event) => setActivity(event.target.value)}
                    >
                      <option value="">Choisir une activité…</option>
                      {activityOptions.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input
                      id="attribution-activity"
                      className="mt-1"
                      value={activity}
                      onChange={(event) => setActivity(event.target.value)}
                      placeholder="Saisir une activité"
                      autoComplete="off"
                    />
                  )}
                </PresetCard>
                <PresetCard
                  active={preset === 'no-site'}
                  icon={Globe}
                  title="Sans site web"
                  description="Les prospects non attribués qui n’ont pas encore de site fonctionnel."
                  onClick={() => choosePreset('no-site')}
                  testId="attribution-preset-no-site"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div
                  className="flex min-h-16 items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4"
                  data-testid="attribution-preset-phone"
                >
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
                    <Phone className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      Avec téléphone
                      <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                        Inclus
                      </span>
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      Toujours inclus : les fiches sans numéro ne sont jamais proposées.
                    </span>
                  </span>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDrawerOpen(true)}
                  data-testid="attribution-preset-refine"
                  className="h-auto min-h-16 w-full justify-start gap-3 p-4 text-left"
                >
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    <SlidersHorizontal className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      Affiner
                      {advancedCount > 0 && (
                        <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                          {advancedCount} critère{advancedCount > 1 ? 's' : ''}
                        </span>
                      )}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      Portefeuille actuel, site internet, recherche…
                    </span>
                  </span>
                </Button>
              </div>

              {/* Compteur immédiat */}
              <div className="rounded-lg border border-border bg-muted/20 p-4" data-testid="attribution-scope-counter">
                {!filtersReady ? (
                  <p className="text-sm text-destructive">
                    Choisissez le portefeuille à affiner dans « Affiner » pour connaître le nombre.
                  </p>
                ) : !scopeComplete ? (
                  <p className="text-sm text-muted-foreground">
                    {preset === 'city'
                      ? 'Choisissez une ville pour afficher le nombre de prospects.'
                      : 'Choisissez une activité pour afficher le nombre de prospects.'}
                  </p>
                ) : previewError ? (
                  <ErrorBanner
                    message={previewError}
                    onRetry={retryPreview}
                    retrying={previewing}
                    testId="attribution-scope-error"
                  />
                ) : previewing || (preview !== null && !previewMatches) ? (
                  <div className="space-y-2" data-testid="attribution-scope-loading">
                    <p className="text-sm text-muted-foreground">Calcul du nombre de prospects…</p>
                    <Skeleton variant="row" />
                  </div>
                ) : preview && previewMatches ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1" aria-live="polite" aria-atomic="true">
                      <span className="text-3xl font-semibold tabular-nums" data-testid="attribution-scope-count">
                        {formatNumber(preview.data.assignable)}
                      </span>
                      <span className="text-sm text-muted-foreground">
                        {plural(preview.data.assignable, 'prospect à attribuer', 'prospects à attribuer')}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <PreviewStat label="À attribuer" value={preview.data.assignable} tone="primary" testId="scope-assignable" />
                      <PreviewStat label="Fiches en cours" value={preview.data.protected.worked} tone="warning" testId="scope-worked" />
                      <PreviewStat label="Archivées" value={preview.data.protected.archived} testId="scope-archived" />
                      <PreviewStat label="Autres portefeuilles" value={preview.data.protected.otherOwner} testId="scope-other-owner" />
                    </div>
                    {preview.data.overCap && (
                      <p
                        role="alert"
                        className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                        data-testid="attribution-scope-over-cap"
                      >
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                        Plus de {formatNumber(preview.data.cap)} prospects : réduisez votre choix à
                        l’étape 1 avant de continuer.
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Le nombre de prospects s’affichera ici dès que le choix sera complet.
                  </p>
                )}
              </div>
            </section>
          )}

          {/* ---------------------------------------------------------- */}
          {/* Étape 2 — À qui ?                                           */}
          {/* ---------------------------------------------------------- */}
          {step === 2 && (
            <section className="space-y-4" data-testid="attribution-step-target" aria-labelledby="attribution-target-title">
              <div>
                <h3 id="attribution-target-title" className="text-base font-semibold">
                  À qui confier ces prospects ?
                </h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Un seul commercial peut recevoir le lot. Choisissez « Personne » pour remettre
                  les fiches au pool partagé.
                </p>
              </div>

              {agentsLoading ? (
                <div className="space-y-2">
                  <Skeleton variant="row" />
                  <Skeleton variant="row" />
                  <Skeleton variant="row" />
                </div>
              ) : agentsError ? (
                <ErrorBanner
                  message={agentsError}
                  onRetry={() => void loadAgents()}
                  retrying={agentsLoading}
                  testId="attribution-agents-error"
                />
              ) : activeAgents.length === 0 ? (
                <EmptyState
                  variant="inline"
                  icon={UserX}
                  title="Aucun commercial actif"
                  description="Activez un compte agent ou manager avant de lui confier des prospects."
                />
              ) : (
                <div className="space-y-2" role="radiogroup" aria-label="Commercial destinataire">
                  {activeAgents.map((agent) => {
                    const load = typeof agent.prospectsActifs === 'number'
                      ? `${formatNumber(agent.prospectsActifs)} prospects en portefeuille`
                      : 'Portefeuille actuel inconnu';
                    const after =
                      ownerStatus === 'unassigned'
                      && previewMatches
                      && preview?.data.target?.id === agent.id
                      && preview.data.assignable > 0
                        ? ` Après attribution : ${formatNumber((agent.prospectsActifs ?? 0) + preview.data.assignable)}.`
                        : '';
                    return (
                      <TargetCard
                        key={agent.id}
                        active={target === String(agent.id)}
                        title={agent.name}
                        meta={`${load}.${after}`}
                        initialsText={initials(agent.name)}
                        onClick={() => setTarget(String(agent.id))}
                        testId={`attribution-target-${agent.id}`}
                      />
                    );
                  })}
                  <TargetCard
                    active={target === 'none'}
                    title="Personne (retour au pool partagé)"
                    meta="Les fiches n’auront plus de propriétaire et reviendront dans la file partagée."
                    icon={UserX}
                    onClick={() => setTarget('none')}
                    testId="attribution-target-none"
                  />
                </div>
              )}
            </section>
          )}

          {/* ---------------------------------------------------------- */}
          {/* Étape 3 — Vérifier                                          */}
          {/* ---------------------------------------------------------- */}
          {step === 3 && (
            <section className="space-y-4" data-testid="attribution-step-review" aria-labelledby="attribution-review-title">
              <div>
                <h3 id="attribution-review-title" className="text-base font-semibold">
                  Vérifiez avant de confirmer
                </h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Voici exactement ce qui va se passer. Rien n’a encore été modifié.
                </p>
              </div>

              <div className="rounded-lg border border-primary/30 bg-primary/5 p-4" data-testid="attribution-review-summary">
                {previewError ? (
                  <ErrorBanner
                    message={previewError}
                    onRetry={retryPreview}
                    retrying={previewing}
                    testId="attribution-review-error"
                  />
                ) : previewing && !previewMatches ? (
                  <p className="text-sm text-muted-foreground">Vérification en cours…</p>
                ) : previewMatches && preview ? (
                  <div className="space-y-2">
                    <p className="text-base font-semibold text-foreground">{summary.headline}</p>
                    <p className="text-sm text-muted-foreground">{summary.worked}</p>
                    {summary.archived && <p className="text-sm text-muted-foreground">{summary.archived}</p>}
                    {summary.otherOwner && <p className="text-sm text-muted-foreground">{summary.otherOwner}</p>}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    La vérification se met à jour… Le bouton « Confirmer » s’activera dès qu’elle sera terminée.
                  </p>
                )}
              </div>

              <div className="flex flex-wrap gap-2 text-xs">
                <span className="rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground">
                  Choix : <span className="font-medium text-foreground">{scopeLabel}</span>
                </span>
                <span className="rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground">
                  Destinataire : <span className="font-medium text-foreground">{targetLabel}</span>
                </span>
                <span className="rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground">
                  <span className="font-medium text-foreground">Avec téléphone</span> inclus
                </span>
                {ownerStatus !== 'unassigned' && (
                  <span className="rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground">
                    Portefeuille actuel :{' '}
                    <span className="font-medium text-foreground">{ownerFilterLabel}</span>
                  </span>
                )}
                {site !== 'tous' && preset !== 'no-site' && (
                  <span className="rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground">
                    Site :{' '}
                    <span className="font-medium text-foreground">
                      {site === 'avec' ? 'avec site' : 'sans site'}
                    </span>
                  </span>
                )}
                {search.trim() && (
                  <span className="rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground">
                    Recherche : <span className="font-medium text-foreground">« {search.trim()} »</span>
                  </span>
                )}
              </div>

              {/* Le lot : une échéance pour une attribution, un motif pour un retrait. */}
              <div className="grid gap-3 sm:grid-cols-2" data-testid="attribution-lot">
                {targetId === null ? (
                  <div className="space-y-1 sm:col-span-2">
                    <label htmlFor="attribution-note" className="text-sm font-medium">
                      Motif du retrait <span className="text-destructive">(obligatoire)</span>
                    </label>
                    <Input
                      id="attribution-note"
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                      maxLength={300}
                      placeholder="Ex. réorganisation du secteur, fiches non travaillées depuis 45 jours…"
                      data-testid="attribution-note"
                    />
                    <p className="text-xs text-muted-foreground">
                      Ce motif est enregistré avec le lot et reste lisible dans l’historique. Le
                      commercial et son manager en sont notifiés.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="space-y-1">
                      <label htmlFor="attribution-due" className="text-sm font-medium">
                        Échéance du lot
                      </label>
                      <Select
                        id="attribution-due"
                        value={String(dueInDays)}
                        onChange={(event) => setDueInDays(Number(event.target.value))}
                        data-testid="attribution-due"
                      >
                        <option value="7">7 jours</option>
                        <option value="14">14 jours</option>
                        <option value="30">30 jours (recommandé)</option>
                        <option value="60">60 jours</option>
                        <option value="90">90 jours</option>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        À cette date, les fiches non travaillées retournent à la file (R3,
                        couverture cible 80 %). Les fiches travaillées restent au commercial.
                      </p>
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="attribution-note" className="text-sm font-medium">
                        Note du lot <span className="text-muted-foreground">(facultative)</span>
                      </label>
                      <Input
                        id="attribution-note"
                        value={note}
                        onChange={(event) => setNote(event.target.value)}
                        maxLength={300}
                        placeholder="Ex. campagne Neuchâtel, reprise du secteur de Bob…"
                        data-testid="attribution-note"
                      />
                    </div>
                  </>
                )}
              </div>

              <label
                htmlFor="attribution-reassign-worked"
                className={cn(
                  'flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border bg-card p-3',
                  FOCUS_RING,
                )}
              >
                <input
                  id="attribution-reassign-worked"
                  type="checkbox"
                  checked={reassignWorked}
                  onChange={(event) => setReassignWorked(event.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
                  data-testid="attribution-reassign-worked"
                />
                <span>
                  <span className="block text-sm font-medium">Réassigner les fiches déjà travaillées</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    Désactivé par défaut : ces fiches restent à leur commercial actuel. Ne cochez
                    que si vous voulez vraiment les déplacer.
                  </span>
                </span>
              </label>

              {reassignWorked && (
                <p
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  Les fiches en cours seront retirées à leur commercial actuel.
                </p>
              )}

              {previewMatches && preview?.data.overCap && (
                <p
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                  data-testid="attribution-review-over-cap"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  Le choix dépasse la limite de {formatNumber(preview.data.cap)} prospects.
                  Revenez à l’étape 1 pour réduire votre choix.
                </p>
              )}

              {previewMatches && preview?.data.assignable === 0 && (
                <EmptyState
                  variant="inline"
                  icon={SearchX}
                  title="Aucun prospect à attribuer"
                  description="Tous les prospects de ce choix sont protégés : archivés, déjà travaillés, ou détenus par un autre commercial."
                />
              )}

              {applyError && <ErrorBanner message={applyError} testId="attribution-apply-error" />}

              <p className="text-xs text-muted-foreground" data-testid="attribution-confirm-hint">
                {previewing
                  ? 'Vérification en cours…'
                  : !previewMatches
                    ? 'La vérification se met à jour : le nombre affiché doit correspondre au choix.'
                    : preview?.data.overCap
                      ? 'Plafond dépassé : la confirmation reste désactivée.'
                      : preview?.data.assignable === 0
                        ? 'Aucun prospect à attribuer pour ce choix.'
                        : 'Le nombre affiché est exactement celui qui sera déplacé.'}
              </p>
            </section>
          )}

          {/* ---------------------------------------------------------- */}
          {/* Navigation entre étapes                                     */}
          {/* ---------------------------------------------------------- */}
          <div className="flex flex-col-reverse gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              {step > 1 && (
                <Button variant="outline" onClick={goBack} data-testid="attribution-prev">
                  <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
                  Précédent
                </Button>
              )}
            </div>
            <div className="flex flex-col items-stretch gap-2 sm:items-end">
              {step < 3 ? (
                <>
                  <Button onClick={goNext} disabled={!canGoNext} data-testid="attribution-next">
                    Suivant
                    <ArrowRight className="ml-1 h-4 w-4" aria-hidden="true" />
                  </Button>
                  {step === 1 && !canGoNextFromScope && (
                    <p className="text-xs text-muted-foreground">
                      {!filtersReady
                        ? 'Choisissez le portefeuille à affiner dans « Affiner ».'
                        : preset === 'city'
                          ? 'Choisissez une ville pour continuer.'
                          : 'Choisissez une activité pour continuer.'}
                    </p>
                  )}
                  {step === 2 && target === '' && (
                    <p className="text-xs text-muted-foreground">
                      Choisissez un commercial ou « Personne » pour continuer.
                    </p>
                  )}
                </>
              ) : (
                <Button
                  onClick={() => void apply()}
                  disabled={!canApply}
                  loading={applying}
                  data-testid="attribution-confirm"
                >
                  <CheckCircle2 className="mr-1 h-4 w-4" aria-hidden="true" />
                  Confirmer
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <ContactsFiltersDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        activeCount={advancedCount}
        onReset={resetAdvancedFilters}
        resultCount={previewMatches ? preview?.data.assignable ?? null : null}
      >
        <FiltersSection
          title="Portefeuille actuel"
          description="Par défaut, seules les fiches non attribuées sont proposées."
        >
          <FiltersField label="État actuel" htmlFor="attribution-owner-status">
            <Select
              id="attribution-owner-status"
              value={ownerStatus}
              onChange={(event) => {
                const value = event.target.value as OwnerStatus;
                setOwnerStatus(value);
                if (value !== 'agent') setOwnerId('');
              }}
            >
              <option value="unassigned">Non attribués (pool partagé)</option>
              <option value="all">Tous les prospects</option>
              <option value="agent">Portefeuille d’un commercial</option>
            </Select>
          </FiltersField>
          {ownerStatus === 'agent' && (
            <FiltersField
              label="Commercial concerné"
              htmlFor="attribution-owner"
              hint="Le serveur protège les fiches des autres commerciaux tant que leur portefeuille n’est pas choisi explicitement."
            >
              <Select
                id="attribution-owner"
                value={ownerId}
                onChange={(event) => {
                  setOwnerId(event.target.value);
                }}
              >
                <option value="">Choisir un compte…</option>
                {roster.map((agent) => (
                  <option key={agent.id} value={String(agent.id)}>
                    {repLabel(agent)}
                    {typeof agent.prospectsActifs === 'number'
                      ? ` — ${formatNumber(agent.prospectsActifs)} prospect(s)`
                      : ''}
                  </option>
                ))}
              </Select>
            </FiltersField>
          )}
        </FiltersSection>

        <FiltersSection title="Site internet">
          <FiltersField label="Site" htmlFor="attribution-site">
            <Select
              id="attribution-site"
              value={site}
              onChange={(event) => {
                const value = event.target.value as FiltreSite;
                setSite(value);
                // « Sans site » est une présélection : la quitter quand le
                // tiroir choisit un autre site évite une carte qui ment.
                if (preset === 'no-site' && value !== 'sans') setPreset('unassigned');
                if (preset === 'unassigned' && value === 'sans') setPreset('no-site');
              }}
            >
              <option value="tous">Tous</option>
              <option value="avec">Avec site</option>
              <option value="sans">Sans site</option>
            </Select>
          </FiltersField>
        </FiltersSection>

        <FiltersSection title="Recherche">
          <FiltersField label="Nom, contact, e-mail, ville…" htmlFor="attribution-search">
            <Input
              id="attribution-search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
              placeholder="Rechercher dans les prospects"
            />
          </FiltersField>
        </FiltersSection>
      </ContactsFiltersDrawer>
    </div>
  );
}
