import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle, BarChart3, CircuitBoard, Database, Gauge, GraduationCap,
  MapPin, Merge, Pencil, Radar, Target, Trash2, TrendingUp, Undo2, Users,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { DateRangePicker } from '../components/ui/date-range';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ErrorState } from '../components/ui/error-state';
import { PageHeader } from '../components/ui/page-header';
import { ScreenTabs, TabPanel } from '../components/ui/screen-tabs';
import { useToast } from '../components/ui/toast';
import {
  AgentPerformanceTable,
  type AgentPerformanceRow,
} from '../components/dashboard/AgentPerformanceTable';
import { FunnelChart, type FunnelStep } from '../components/bits/FunnelChart';
import { MicroBar } from '../components/bits/MicroBar';
import {
  api,
  userFacingErrorMessage,
  type AdminCampaignConversion,
  type AdminConversionReport,
  type CityAlias,
  type TrainingAdminOverview,
} from '../lib/api';
import { STAGES, formatCurrency, formatSource, OBJECTIONS } from '../lib/utils';
import { ADMIN_COMPLIANCE_PATH } from '../lib/permissions';
import type { ObjectionBreakdown } from '../types';

/**
 * PILOTAGE ADMIN — l'écran de DÉCISION de l'admin (E1.2).
 *
 * C'est l'accueil de l'admin (`/admin/pilotage`, cible de la redirection
 * d'un agent vers son propre espace). Il est volontairement STRICTEMENT
 * distinct de l'espace agent (`/today`) :
 *
 *   - aucun bloc de l'espace de travail agent (file d'appels, briefs,
 *     prochaines actions) ;
 *   - les chiffres viennent du CONTRAT de métriques (mêmes nombres que
 *     Prospects et Pipeline) et des KPI PERSONNELS de chaque commercial ;
 *   - ce qui n'est pas mesurable est affiché comme tel (scripts), jamais
 *     estimé ;
 *   - la formation y est MESURÉE : les chiffres de certification N1 viennent
 *     de l'aperçu de formation (la source de la console), jamais d'un
 *     recomptage local.
 *
 * Ordre de lecture de l'onglet Synthèse : entonnoir global (5 étapes, avec
 * diagnostics) → performance par agent → origines → objections → scripts →
 * formation → formation × performance. C'est l'ordre des décisions : où en est
 * l'activité, qui la produit, d'où viennent les prospects, ce qui bloque, avec
 * quelle base, qui est prêt à aller sur le terrain — et ce que la formation
 * change (ou ne change pas) à la performance observée.
 *
 * La Synthèse est le SEUL accueil admin : le Tableau de bord historique (`/`)
 * a été supprimé et ne sert plus que de redirection. Ses blocs uniques
 * (origines, objections, diagnostics) sont fusionnés ici ; ce qui était déjà
 * dans Pilotage (entonnoir, table agents) n'est pas dupliqué.
 */

type Tab = 'aujourdhui' | 'equipe' | 'previsions';

/**
 * TROIS QUESTIONS, PAS CINQ ONGLETS.
 *
 * Les anciens onglets Synthèse / Qualité / Objectifs / Prévisionnel / Conversion
 * se recoupaient. L'écran ne garde que trois entrées, chacune répondant à une
 * question concrète :
 *   - Aujourd'hui : que faut-il traiter maintenant ?
 *   - Mon équipe : qui a besoin d'aide cette semaine ?
 *   - Prévisions : que peut-on espérer signer sur la période ?
 */
const TABS: Array<{ id: Tab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'aujourdhui', label: "Aujourd'hui", icon: Gauge },
  { id: 'equipe', label: 'Mon équipe', icon: Users },
  { id: 'previsions', label: 'Prévisions', icon: TrendingUp },
];

/**
 * Anciennes URLs : un signet `?tab=objectifs` ne doit pas casser. La valeur est
 * traduite vers l'onglet qui porte désormais le contenu, sans redirection.
 */
const LEGACY_TABS: Record<string, Tab> = {
  synthese: 'aujourdhui',
  pilotage: 'aujourdhui',
  qualite: 'equipe',
  objectifs: 'equipe',
  conversion: 'previsions',
  previsionnel: 'previsions',
};

/**
 * Message affichable d'un échec d'onglet.
 *
 * Un seul vocabulaire pour les cinq onglets : le message brut du serveur quand
 * il est lisible, sinon une phrase actionnable. « Failed to fetch » ne doit
 * jamais atteindre l'écran.
 */
export function pilotageErrorMessage(error: unknown, fallback: string): string {
  return userFacingErrorMessage(error, fallback);
}

/** Heure courte de la dernière lecture réussie (« 14:05 »). */
export function formatPilotageTimestamp(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
}

/**
 * Bandeau d'erreur commun aux onglets.
 *
 * - aucun instantané valide → `ErrorState` pleine page (l'onglet n'affiche
 *   alors AUCUN chiffre, jamais des zéros) ;
 * - un instantané existe → bandeau inline qui conserve les dernières données
 *   valides et rappelle leur horodatage.
 */
export function PilotageTabError({
  title,
  error,
  hasData,
  lastUpdated,
  onRetry,
}: {
  title: string;
  error: string;
  hasData: boolean;
  lastUpdated?: string | null;
  onRetry: () => void;
}) {
  if (!hasData) {
    return (
      <ErrorState
        variant="page"
        title={title}
        description={error}
        onRetry={onRetry}
      />
    );
  }
  const label = formatPilotageTimestamp(lastUpdated ?? null);
  return (
    <ErrorState
      variant="inline"
      title="Mise à jour impossible — données conservées"
      description={label ? `${error} Dernière mise à jour réussie : ${label}.` : error}
      onRetry={onRetry}
    />
  );
}

/**
 * Redirection des anciennes URLs de Pilotage.
 *
 * `?tab=conformite` appartenait à un onglet supprimé : les signets et les liens
 * de la sidebar historique doivent atterrir sur la page dédiée. Fonction pure
 * pour être figée en test sans monter le routeur.
 */
export function pilotageRedirect(search: string): string | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  return params.get('tab') === 'conformite' ? ADMIN_COMPLIANCE_PATH : null;
}

export function AdminPilotagePage() {
  const user = JSON.parse(localStorage.getItem('crm_user') || '{}');
  const [searchParams, setSearchParams] = useSearchParams();

  // L'onglet vit dans L'URL, pas dans un état local : la sidebar pointe
  // « Conformité » vers `/admin/pilotage?tab=conformite`, et le sélecteur de
  // période du pilotage écrit aussi dans la même URL. Un état local ferait
  // rebondir l'utilisateur sur l'onglet « Conformité » dès qu'il changeait de
  // période. Source unique : l'URL.
  const requestedTab = searchParams.get('tab');
  // Ancienne URL `?tab=conformite` : une seule porte désormais, la page
  // dédiée. On redirige pour ne pas casser les liens et les signets.
  const redirectTo = pilotageRedirect(searchParams.toString());
  if (redirectTo) {
    return <Navigate to={redirectTo} replace />;
  }
  // Anciennes valeurs (`synthese`, `qualite`, `objectifs`, `conversion`,
  // `previsionnel`, `pilotage`) : traduites vers les trois onglets actuels,
  // sans casser les signets.
  const normalizedTab = requestedTab ? (LEGACY_TABS[requestedTab] ?? requestedTab) : 'aujourdhui';
  const tab: Tab = TABS.some((entry) => entry.id === normalizedTab)
    ? (normalizedTab as Tab)
    : 'aujourdhui';

  const selectTab = (next: Tab) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        // « Aujourd'hui » est l'onglet par défaut : on n'encode pas un
        // paramètre inutile, et l'URL reste lisible.
        if (next === 'aujourdhui') params.delete('tab');
        else params.set('tab', next);
        return params;
      },
      { replace: true },
    );
  };

  if (user.role !== 'admin') {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Pilotage"
        subtitle={
          <>
            Trois questions pour décider : que traiter aujourd&apos;hui, qui aider cette
            semaine, et que prévoir pour la période.
          </>
        }
      />

      <ScreenTabs
        idPrefix="pilotage"
        ariaLabel="Questions de pilotage"
        tabs={TABS}
        value={tab}
        onChange={selectTab}
        variant="underline"
        className="w-full"
      />

      <TabPanel idPrefix="pilotage" tab="aujourdhui" active={tab === 'aujourdhui'}>
        <SyntheseTab />
      </TabPanel>
      <TabPanel idPrefix="pilotage" tab="equipe" active={tab === 'equipe'}>
        <EquipeTab />
      </TabPanel>
      <TabPanel idPrefix="pilotage" tab="previsions" active={tab === 'previsions'}>
        <PrevisionsTab />
      </TabPanel>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * SYNTHÈSE — les blocs de décision, dans l'ordre de lecture.
 * ------------------------------------------------------------------ */

/**
 * Taux affichable. `formatConversionRate` est le formateur UNIQUE du
 * projet (borné à 0..1) : on le réutilise plutôt que d'en créer un second.
 * `null` / `undefined` = « non mesurable », pas « 0 % ».
 */
function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return formatConversionRate(rate);
}

export interface TrainingPerformanceAgentView {
  userId: number;
  name: string;
  calls: number;
  reached: number;
  rdv: number;
  deals: number;
}

export interface TrainingPerformanceCohortView {
  key: 'certified' | 'in_progress' | 'blocked';
  label: string;
  description: string;
  agentCount: number;
  count?: number;
  calls: number;
  reached: number;
  rdv: number;
  deals: number;
  conversion: number | null;
  perAgent?: { calls: number | null; rdv: number | null; deals: number | null };
  callsPerAgent?: number | null;
  rdvPerAgent?: number | null;
  dealsPerAgent?: number | null;
  smallSample: boolean;
  agents: TrainingPerformanceAgentView[];
}

/**
 * BLOC « FORMATION × PERFORMANCE » — corrélation, pas causalité.
 *
 * Le payload est calculé par le serveur (cohortes d'état de formation + KPI
 * de la période du funnel). L'écran ne recompte RIEN : il affiche les nombres
 * et les taux tels quels, y compris les `null` du garde-fou petit échantillon
 * (un tiret n'est pas un zéro).
 */
export interface TrainingPerformanceView {
  generatedAt?: string;
  scope: 'admin' | 'agent';
  period: { from: string; to: string; label: string };
  smallSampleThreshold: number;
  caveat: string;
  note?: string;
  totals: {
    agents: number;
    calls: number;
    reached: number;
    rdv: number;
    deals: number;
    conversion: number | null;
    perAgent?: { calls: number | null; rdv: number | null; deals: number | null };
    callsPerAgent?: number | null;
    rdvPerAgent?: number | null;
    dealsPerAgent?: number | null;
    smallSample: boolean;
  };
  cohorts: TrainingPerformanceCohortView[];
}

interface PilotageSummary {
  range?: { label?: string; fromISO?: string; toISO?: string };
  dataQuality?: {
    dnc: number;
    missingPhone: number;
    unassigned: number;
    ownershipConflicts: number;
    recentlyArchived: number;
    recentlyArchivedDays?: number;
    archived?: number;
    merged?: number;
    active?: number;
    portfolio?: number;
  };
  /**
   * Le résumé de pilotage ne porte PAS les chiffres bruts de formation : le
   * bloc « Formation » lit l'aperçu (`/admin/training/overview`), qui reste la
   * source unique des certifications. `trainingPerformance` ne les duplique
   * pas — il les croise avec les KPI de la période, côté serveur.
   */
  trainingPerformance?: TrainingPerformanceView | null;
  scripts?: {
    total: number;
    active: number;
    byKind?: Array<{ kind: string; total: number; active: number }>;
    performanceMeasurable: boolean;
    reason: string;
  };
}

/**
 * ENTONNOIR — la SEULE définition affichée : cinq étapes, servies par
 * `GET /api/dashboard/funnel`. La Synthèse ne lit plus le funnel 4 étapes du
 * résumé de pilotage : deux entonnoirs, c'étaient deux vérités.
 */
export interface FunnelView {
  steps: FunnelStep[];
  friction: { from: string; to: string; label: string; conversion: number } | null;
  note?: string;
  /** Signés / prospects — la seule définition de « conversion ». */
  conversion: number | null;
  /** Formule affichée en légende, écrite par le serveur. */
  conversionFormula: string;
}

export interface SourceRowView {
  source: string;
  prospects: number;
  qualified: number;
  quotes: number;
  quotesAmount: number;
  signed: number;
  signedAmount: number;
  closingRate: number | null;
}

export interface SourcesView {
  rows: SourceRowView[];
  note?: string;
}

export type ObjectionsView = ObjectionBreakdown;

export interface DiagnosticsView {
  cycle: {
    signedCount: number;
    averageDays: number | null;
    medianDays: number | null;
  };
  openQuotes: {
    count: number;
    averageAgeDays: number | null;
    oldestAgeDays: number | null;
    oldestAmount: number | null;
  };
}

/** Instantané atomique de la Synthèse : jamais un mélange de blocs neufs et anciens. */
export interface SyntheseSnapshot {
  summary: PilotageSummary;
  /**
   * Performance par agent — lue sur SON endpoint (Vague 4), pas dans le
   * résumé. Elle fait partie du même instantané : les cinq autres sources et
   * la table sont chargées ensemble, donc jamais un entonnoir d'une période
   * avec une table d'une autre.
   */
  agents: AgentPerformanceRow[];
  funnel: FunnelView;
  sources: SourcesView;
  objections: ObjectionsView;
  diagnostics: DiagnosticsView;
}

function SyntheseTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const preset = searchParams.get('range') || 'month';
  const range = { from: searchParams.get('from') || '', to: searchParams.get('to') || '' };

  const [snapshot, setSnapshot] = useState<SyntheseSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  /** Réponses hors séquence (changement de période) : la dernière gagne. */
  const requestRef = useRef(0);
  /**
   * L'APERÇU DE FORMATION vient de l'API de formation, pas du résumé de
   * pilotage : c'est la MÊME source que la console `/admin/formation`, donc
   * les deux écrans ne peuvent pas afficher des chiffres différents.
   */
  const [trainingOverview, setTrainingOverview] = useState<TrainingAdminOverview | null>(null);
  const [trainingError, setTrainingError] = useState<string | null>(null);

  const onRangeChange = useCallback((next: { from: string; to: string }, nextPreset: string) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set('range', nextPreset);
      if (next.from) params.set('from', next.from); else params.delete('from');
      if (next.to) params.set('to', next.to); else params.delete('to');
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    const params: Record<string, string> = {};
    if (range.from) params.from = range.from;
    if (range.to) params.to = range.to;
    try {
      // Instantané ATOMIQUE : les sources de la Synthèse sont lues ensemble.
      // Un échec partiel ne remplace donc jamais une partie des chiffres par
      // des zéros. La performance par agent a son endpoint (cache 60 s côté
      // serveur) : elle n'alourdit plus `/dashboard/summary` de son N+1.
      const [summary, agentsReport, funnel, sources, objections, diagnostics] = await Promise.all([
        api.dashboard.summary(params),
        api.dashboard.agentPerformance(params),
        api.dashboard.funnel(params),
        api.dashboard.sources(params),
        api.dashboard.objections(params),
        api.dashboard.diagnostics(params),
      ]);
      if (requestId !== requestRef.current) return;
      setSnapshot({
        summary,
        agents: agentsReport?.agents ?? [],
        funnel: {
          steps: funnel?.steps ?? [],
          friction: funnel?.friction ?? null,
          note: funnel?.note,
          conversion: typeof funnel?.conversion === 'number' ? funnel.conversion : null,
          conversionFormula: funnel?.conversionFormula ?? FUNNEL_CONVERSION_FORMULA,
        },
        sources: { rows: sources?.rows ?? [], note: sources?.note },
        objections: objections ?? { total: 0, objections: [] },
        diagnostics: diagnostics ?? {
          cycle: { signedCount: 0, averageDays: null, medianDays: null },
          openQuotes: { count: 0, averageAgeDays: null, oldestAgeDays: null, oldestAmount: null },
        },
      });
      setError(null);
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      if (requestId !== requestRef.current) return;
      // On conserve `snapshot` : le dernier instantané valide reste affiché et
      // le bandeau signale que la mise à jour a échoué.
      setError(pilotageErrorMessage(err, 'Impossible de charger le pilotage.'));
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [range.from, range.to]);

  useEffect(() => { void load(); }, [load]);

  /**
   * La formation est chargée SÉPARÉMENT du résumé : un échec de l'aperçu de
   * formation ne doit pas faire tomber tout le pilotage, et l'écran doit
   * pouvoir dire « chiffres indisponibles » au lieu de mentir avec des zéros.
   */
  const loadTraining = useCallback(async () => {
    try {
      setTrainingOverview(await api.adminTraining.overview());
      setTrainingError(null);
    } catch (err) {
      // Un rafraîchissement raté conserve l'aperçu précédent ; seul le
      // premier échec laisse `overview` à null (« indisponible »).
      setTrainingError(pilotageErrorMessage(err, 'Service de formation injoignable.'));
    }
  }, []);

  useEffect(() => { void loadTraining(); }, [loadTraining]);

  return (
    <SyntheseView
      snapshot={snapshot}
      loading={loading}
      error={error}
      lastUpdated={lastUpdated}
      range={range}
      preset={preset}
      onRangeChange={onRangeChange}
      onRetry={() => void load()}
      trainingOverview={trainingOverview}
      trainingError={trainingError}
      onTrainingRetry={() => void loadTraining()}
    />
  );
}

export interface SyntheseViewProps {
  /** `null` = aucun chargement réussi pour l'instant. */
  snapshot: SyntheseSnapshot | null;
  loading: boolean;
  error: string | null;
  lastUpdated: string | null;
  range: { from: string; to: string };
  preset: string;
  onRangeChange: (next: { from: string; to: string }, preset: string) => void;
  onRetry: () => void;
  trainingOverview: TrainingAdminOverview | null;
  trainingError?: string | null;
  onTrainingRetry?: () => void;
}

/**
 * Rendu PUR de l'onglet Synthèse (aucun accès réseau).
 *
 * Règles d'erreur verrouillées ici, comme sur l'ancien Dashboard :
 *   - échec initial (aucun instantané) → `ErrorState` pleine page, jamais des
 *     chiffres à zéro ;
 *   - échec d'un rafraîchissement (instantané présent) → bandeau inline + les
 *     derniers chiffres valides et leur horodatage.
 */
export function SyntheseView({
  snapshot,
  loading,
  error,
  lastUpdated,
  range,
  preset,
  onRangeChange,
  onRetry,
  trainingOverview,
  trainingError,
  onTrainingRetry,
}: SyntheseViewProps) {
  if (loading && !snapshot) return <PilotageSkeleton label="Chargement du pilotage…" />;
  if (error && !snapshot) {
    return (
      <PilotageTabError
        title="Impossible de charger le pilotage"
        error={error}
        hasData={false}
        onRetry={onRetry}
      />
    );
  }
  if (!snapshot) return null;

  const { summary, funnel, sources, objections, diagnostics } = snapshot;
  const lastUpdatedLabel = formatPilotageTimestamp(lastUpdated);

  return (
    <div className="space-y-6" data-testid="pilotage-decision-screen">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <DateRangePicker value={range} preset={preset} onChange={onRangeChange} />
        <div className="flex flex-col items-end gap-0.5">
          {summary.range?.label && (
            <p className="text-sm text-muted-foreground">Période analysée : {summary.range.label}</p>
          )}
          {lastUpdatedLabel && (
            <p className="text-xs text-muted-foreground">Dernière mise à jour : {lastUpdatedLabel}</p>
          )}
        </div>
      </div>

      {error && (
        <PilotageTabError
          title="Impossible de charger le pilotage"
          error={error}
          hasData
          lastUpdated={lastUpdated}
          onRetry={onRetry}
        />
      )}

      {/* 0 — LA QUESTION DU JOUR + 3 chiffres clés. */}
      <DecisionHero funnel={funnel} diagnostics={diagnostics} />

      {/* 1 — ÉTAPES DE VENTE + diagnostics (fuite, cycle, devis en attente). */}
      <FunnelBlock funnel={funnel} diagnostics={diagnostics} />

      {/* 2 — ORIGINES / SOURCES (6 colonnes). */}
      <SourcesBlock sources={sources} />

      {/* 3 — OBJECTIONS. */}
      <ObjectionsBlock objections={objections} />

      {/* 4 — SCRIPTS (la base historique de conversion vit dans Prévisions). */}
      <ScriptsBlock scripts={summary.scripts} />
    </div>
  );
}

/** La SEULE définition de « conversion » du CRM, écrite une fois. */
export const FUNNEL_CONVERSION_FORMULA = 'Signés ÷ Prospects';

/**
 * LA QUESTION DU JOUR + 3 CHIFFRES CLÉS.
 *
 * Un seul signal à traiter, puis trois nombres qui répondent à la question.
 * Les données viennent du même instantané que les étapes de vente.
 */
function DecisionHero({
  funnel,
  diagnostics,
}: {
  funnel: FunnelView;
  diagnostics?: DiagnosticsView;
}) {
  const friction = funnel.friction;
  const stalled = diagnostics?.openQuotes;
  const signed = funnel.steps[funnel.steps.length - 1]?.value ?? 0;
  const prospects = funnel.steps[0]?.value ?? 0;

  const question = friction
    ? 'Où perdons-nous le plus de ventes ?'
    : stalled?.count
      ? 'Quelles ventes relancer en priorité ?'
      : 'Où en sont les ventes sur la période ?';

  const body = friction
    ? `À l’étape « ${friction.label} », ${formatRate(friction.conversion)} passent. C’est le premier levier à traiter.`
    : stalled?.count
      ? `${stalled.count} devis sans réponse, dont le plus ancien attend ${stalled.oldestAgeDays ?? '—'} jours${stalled.oldestAmount !== null ? ` pour ${formatCurrency(stalled.oldestAmount)}` : ''}.`
      : `${signed} contrats signés sur la période. Continuez à alimenter le début des étapes.`;

  return (
    <Card className="border-l-2 border-l-primary bg-card">
      <CardContent className="space-y-4 p-5">
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <div className="space-y-1">
            <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
              La question du jour
            </span>
            <h2 className="font-display text-xl font-semibold tracking-[-0.03em] md:text-2xl">{question}</h2>
            <p className="max-w-[70ch] text-sm text-muted-foreground">{body}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <Link to="/affaires">Voir les ventes</Link>
            </Button>
            <Button variant="secondary" asChild>
              <a href="#pilotage-funnel">Voir le détail</a>
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <KeyFigure
            label="Ventes en cours"
            value={stalled?.count ?? 0}
            hint="devis en attente de réponse"
          />
          <KeyFigure label="Contrats signés" value={signed} hint="sur la période" />
          <KeyFigure label="Prospects suivis" value={prospects} hint="entrés dans les étapes" />
        </div>
      </CardContent>
    </Card>
  );
}

function KeyFigure({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-background/60 p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

function PilotageSkeleton({ label }: { label: string }) {
  return (
    <div className="space-y-3" role="status" aria-label={label}>
      <Skeleton variant="card" className="h-28 w-full" />
      <Skeleton variant="card" className="h-48 w-full" />
      <Skeleton variant="card" className="h-32 w-full" />
    </div>
  );
}

function FunnelBlock({
  funnel,
  diagnostics,
}: {
  funnel: FunnelView;
  diagnostics?: DiagnosticsView;
}) {
  const friction = funnel.friction;
  const cycle = diagnostics?.cycle?.signedCount ? diagnostics.cycle : null;
  const stalled = diagnostics?.openQuotes?.count ? diagnostics.openQuotes : null;

  return (
    <Card id="pilotage-funnel" data-testid="pilotage-funnel">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Radar className="h-4 w-4 text-primary" aria-hidden="true" />
          Étapes de vente — prospects → contactés → qualifiés → devis → signés
        </CardTitle>
        <CardDescription>
          Chaque barre est dimensionnée par rapport à l&apos;étape précédente. Le taux de
          signature est calculé une seule fois : signés ÷ prospects.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {(friction || cycle || stalled) && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {friction && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                <p className="flex items-center gap-1.5 text-xs font-medium text-destructive">
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" /> Point de fuite
                </p>
                <p className="mt-1 text-sm">
                  {friction.conversion > 0 && friction.conversion < 1
                    ? '<1 %'
                    : `${Math.round(friction.conversion)} %`}
                  <span className="text-muted-foreground"> arrive à {friction.label.toLowerCase()}</span>
                </p>
              </div>
            )}
            {cycle && (
              <div className="rounded-lg border border-border bg-muted/40 p-3">
                <p className="text-xs font-medium text-muted-foreground">Cycle de vente</p>
                <p className="mt-1 text-sm">
                  {cycle.medianDays ?? cycle.averageDays ?? '—'} jours
                  <span className="text-muted-foreground"> pour signer un devis</span>
                </p>
              </div>
            )}
            {stalled && (
              <div className="rounded-lg border border-warning/30 bg-warning/5 p-3">
                <p className="text-xs font-medium text-warning">Devis en attente</p>
                <p className="mt-1 text-sm">
                  {stalled.oldestAgeDays ?? '—'} jours
                  <span className="text-muted-foreground">
                    {' '}sans réponse{stalled.oldestAmount !== null ? `, ${formatCurrency(stalled.oldestAmount)}` : ''}
                  </span>
                </p>
              </div>
            )}
          </div>
        )}
        {funnel.steps.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Aucune donnée</p>
        ) : (
          <FunnelChart steps={funnel.steps} note={funnel.note} />
        )}
        <p
          data-testid="funnel-conversion"
          className="border-t border-border pt-3 text-sm text-muted-foreground"
        >
          Conversion :{' '}
          <strong className="tabular-nums text-foreground">{formatRate(funnel.conversion)}</strong>
          {' '}— formule : <span className="font-medium text-foreground">{funnel.conversionFormula}</span>
        </p>
      </CardContent>
    </Card>
  );
}

/**
 * ORIGINES / SOURCES — 6 colonnes, exactement celles de l'ancien Dashboard.
 *
 * La dernière colonne s'appelle « Signés / devis » et non « Conversion » :
 * le CRM n'a qu'UNE définition de conversion (signés ÷ prospects, dans
 * l'entonnoir). Les autres taux portent leur formule comme nom.
 */
export function SourcesBlock({ sources }: { sources: SourcesView }) {
  const rows = sources.rows ?? [];
  const maxSigned = Math.max(...rows.map((row) => row.signedAmount ?? 0), 1);
  const maxQuotes = Math.max(...rows.map((row) => row.quotes ?? 0), 1);
  const maxProspects = Math.max(...rows.map((row) => row.prospects ?? 0), 1);

  return (
    <Card data-testid="pilotage-sources">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CircuitBoard className="h-4 w-4 text-info" aria-hidden="true" /> Pilotage par origine
        </CardTitle>
        <CardDescription>
          D&apos;où viennent les prospects et lesquels convertissent. {sources.note}
        </CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        {rows.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">Aucune donnée</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b">
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Origine</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Prospects</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Qualifiés</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Devis</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Signés (€)</th>
                  <th className="px-4 py-3 text-right font-medium text-muted-foreground">Signés / devis</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.source} className="border-b last:border-0">
                    <td className="px-4 py-3 font-medium">{formatSource(row.source)}</td>
                    <td className="px-4 py-3">
                      <MicroBar value={row.prospects} max={maxProspects} tone="muted" showLabel />
                    </td>
                    <td className="px-4 py-3">
                      <MicroBar value={row.qualified} max={maxProspects} tone="primary" showLabel />
                    </td>
                    <td className="px-4 py-3">
                      <MicroBar value={row.quotes} max={maxQuotes} tone="info" showLabel />
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {formatCurrency(row.quotesAmount)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <MicroBar value={row.signedAmount} max={maxSigned} tone="success" showLabel={false} />
                      <span className="text-xs tabular-nums">{formatCurrency(row.signedAmount)}</span>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {row.closingRate !== null ? (
                        <span className={row.closingRate >= 20 ? 'text-success' : 'text-muted-foreground'}>
                          {row.closingRate}%
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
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

/** OBJECTIONS — « ce qui bloque le plus sur la période ». */
export function ObjectionsBlock({ objections }: { objections: ObjectionsView }) {
  const rows = objections?.objections ?? [];
  return (
    <Card data-testid="pilotage-objections">
      <CardHeader>
        <CardTitle>Objections</CardTitle>
        <CardDescription>Ce qui bloque le plus sur la période.</CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            Aucune objection enregistrée sur la période
          </p>
        ) : (
          <div className="space-y-2">
            {rows.map((objection) => (
              <div key={objection.objection} className="flex items-center gap-3">
                <AlertTriangle
                  className={`h-4 w-4 shrink-0 ${objection.share >= 40 ? 'text-destructive' : 'text-muted-foreground'}`}
                  aria-hidden="true"
                />
                <span className="flex-1 truncate text-sm">
                  {OBJECTIONS[objection.objection] || humanizeTechnicalKey(objection.objection)}
                </span>
                <div className="h-2 w-28 overflow-hidden rounded bg-muted">
                  <div className="h-full bg-primary/80" style={{ width: `${objection.share}%` }} />
                </div>
                <span className="w-20 text-right text-xs tabular-nums text-muted-foreground">
                  {objection.occurrences} · {objection.share}%
                </span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * SCRIPTS — état du catalogue seulement.
 *
 * La table des campagnes a été retirée de la Synthèse : l'onglet Conversion
 * la porte déjà. On garde ici l'information qui n'existe nulle part ailleurs,
 * sans prétendre mesurer une conversion par script (impossible : `calls`
 * n'a pas de `script_id`).
 */
export function ScriptsBlock({ scripts }: { scripts?: PilotageSummary['scripts'] }) {
  return (
    <Card data-testid="pilotage-scripts">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GraduationCap className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          Scripts d&apos;appel
        </CardTitle>
        <CardDescription>
          État du catalogue. Leur conversion n&apos;est pas mesurable et n&apos;est donc pas affichée.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {scripts ? (
          <>
            <p className="text-sm text-muted-foreground">
              {scripts.active} script(s) actif(s) sur {scripts.total} au catalogue
              {scripts.byKind && scripts.byKind.length > 0 ? (
                <>
                  {' '}· {scripts.byKind.map((kind) => `${scriptKindLabel(kind.kind)} : ${kind.active}/${kind.total}`).join(' · ')}
                </>
              ) : null}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{scripts.reason}</p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Catalogue des scripts indisponible.</p>
        )}
      </CardContent>
    </Card>
  );
}

export interface DataQualityCounter {
  key: string;
  label: string;
  value: number;
  hint: string;
  /** Lien vers la liste Prospects filtrée — seulement si le filtre EXISTE. */
  href?: string;
  /** Pourquoi aucun lien n'est proposé (filtre absent ou trop large). */
  explanation?: string;
  /** Action de suivi à prévoir pour rendre le compteur actionnable. */
  followUp?: string;
}

/**
 * Compteurs de qualité → actions.
 *
 * Chaque lien est vérifié contre les filtres QUE LA PAGE PROSPECTS SAIT
 * RÉELLEMENT LIRE (`?dnc=only`, `?reach=false`, `?assignedTo=unassigned`).
 * `dueToday=all` neutralise le filtre par défaut « à appeler aujourd'hui »,
 * qui réduirait la liste sans rapport avec le compteur.
 *
 * Deux compteurs n'ont PAS de filtre fidèle :
 *   - conflits de propriété : aucun filtre « propriétaire désactivé/absent » ;
 *   - archivés récemment : la liste filtre « archivés (tous) », pas 30 jours.
 * On ne fabrique donc pas un lien qui afficherait un autre nombre : on
 * explique et on note le suivi.
 */
export function dataQualityCounters(
  quality: NonNullable<PilotageSummary['dataQuality']>,
): DataQualityCounter[] {
  const archiveDays = quality.recentlyArchivedDays ?? 30;
  return [
    {
      key: 'dnc',
      label: 'Prospects à ne pas appeler',
      value: quality.dnc,
      hint: 'Ont refusé d’être contactés',
      href: '/contacts?dnc=only&dueToday=all',
    },
    {
      key: 'missingPhone',
      label: 'Prospects sans téléphone',
      value: quality.missingPhone,
      hint: 'Non actionnables',
      href: '/contacts?reach=false&dueToday=all&dnc=include',
    },
    {
      key: 'ownershipConflicts',
      label: 'Conflits de propriété',
      value: quality.ownershipConflicts,
      hint: 'Propriétaire désactivé ou absent',
      explanation:
        "La liste Prospects n'a pas de filtre « propriétaire désactivé ou absent » : un lien afficherait une autre population que ce compteur.",
      followUp:
        'Suivi à prévoir : filtre par propriétaire désactivé, ou réaffectation guidée depuis la fiche.',
    },
    {
      key: 'unassigned',
      label: 'Prospects non assignés',
      value: quality.unassigned,
      hint: 'En attente de répartition',
      href: '/contacts?assignedTo=unassigned&dueToday=all&dnc=include',
    },
    {
      key: 'recentlyArchived',
      label: `Archivés récemment (${archiveDays} j)`,
      value: quality.recentlyArchived,
      hint: 'Hors des listes actives',
      explanation: `La liste Prospects filtre les archivés (tous), pas la fenêtre de ${archiveDays} jours : le total affiché serait différent du compteur.`,
      followUp: 'Suivi à prévoir : filtre « archivés depuis N jours » côté Prospects.',
    },
  ];
}

export function DataQualityBlock({ quality }: { quality?: PilotageSummary['dataQuality'] }) {
  if (!quality) return null;
  const counters = dataQualityCounters(quality);

  return (
    <Card data-testid="pilotage-data-quality">
      <CardHeader>
        <CardTitle>Qualité des données</CardTitle>
        <CardDescription>
          Compteurs de la base de prospects : ce qui ne peut pas être travaillé, et pourquoi.
          Les chiffres « à ne pas appeler » et « sans téléphone » viennent du contrat de
          métriques. Un compteur mène à la liste filtrée quand ce filtre existe réellement
          dans Prospects.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {counters.map((counter) => {
            const content = (
              <>
                <p className="text-xs text-muted-foreground">{counter.label}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">
                  {Number(counter.value ?? 0).toLocaleString('fr-CH')}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{counter.hint}</p>
                {counter.explanation && (
                  <p className="mt-1 text-[11px] text-muted-foreground">{counter.explanation}</p>
                )}
                {counter.followUp && (
                  <p className="mt-1 text-[11px] font-medium text-muted-foreground">
                    {counter.followUp}
                  </p>
                )}
                {counter.href && (
                  <span className="mt-1 inline-block text-[11px] font-medium text-primary underline-offset-2 group-hover:underline">
                    Voir la liste →
                  </span>
                )}
              </>
            );

            return counter.href ? (
              <Link
                key={counter.key}
                to={counter.href}
                data-testid={`quality-counter-${counter.key}`}
                className="group rounded-lg border border-border p-3 transition-colors hover:border-primary/60"
              >
                {content}
              </Link>
            ) : (
              <div
                key={counter.key}
                data-testid={`quality-counter-${counter.key}`}
                className="rounded-lg border border-dashed border-border p-3"
              >
                {content}
              </div>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          Portefeuille actionnable : {Number(quality.portfolio ?? 0).toLocaleString('fr-CH')} ·
          {' '}actifs : {Number(quality.active ?? 0).toLocaleString('fr-CH')} ·
          {' '}archivés (cumul) : {Number(quality.archived ?? 0).toLocaleString('fr-CH')} ·
          {' '}fusionnés : {Number(quality.merged ?? 0).toLocaleString('fr-CH')}
        </p>
      </CardContent>
    </Card>
  );
}

/**
 * FORMATION — les chiffres RÉELS de la certification N1.
 *
 * Avant, cet emplacement était volontairement vide : la console de formation
 * n'existait pas, et afficher « 0 certifié » aurait été un mensonge (la
 * mesure n'existait pas, ce n'était pas un résultat nul). La console est
 * livrée : le bloc affiche donc les chiffres DU SERVEUR.
 *
 * AUCUN RECOMPTAGE CÔTÉ CLIENT. Tout vient de
 * `GET /api/admin/training/overview` — le même appel que la console — et le
 * navigateur ne recalcule ni un taux, ni une moyenne, ni un total. Si le
 * pilotage et la console divergeaient, c'est que le serveur les ferait
 * diverger : il n'y a qu'une source.
 *
 * Quand la mesure est indisponible (panne, refus d'accès), on le DIT — on
 * n'invente pas un « 0 certifié » qui se lirait comme un résultat.
 */
export function TrainingBlock({
  overview,
  error,
  onRetry,
}: {
  overview: TrainingAdminOverview | null;
  error?: string | null;
  onRetry?: () => void;
}) {
  const title = (
    <CardTitle className="flex items-center gap-2">
      <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
      Formation
    </CardTitle>
  );

  if (error && !overview) {
    return (
      <Card data-testid="pilotage-training">
        <CardHeader>
          {title}
          <CardDescription>
            Parcours N1, quiz et certifications des agents. Chiffres calculés par le serveur.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ErrorState
            variant="inline"
            title="Chiffres de formation indisponibles"
            description={error}
            onRetry={onRetry}
          />
        </CardContent>
      </Card>
    );
  }

  if (!overview) {
    return (
      <Card data-testid="pilotage-training">
        <CardHeader>
          {title}
          <CardDescription>
            Parcours N1, quiz et certifications des agents. Chiffres calculés par le serveur.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">Chargement des chiffres de formation…</p>
        </CardContent>
      </Card>
    );
  }

  const global = overview.global;
  const counters = [
    { label: 'Agents', value: global.agents },
    { label: 'Certifiés', value: global.certified },
    { label: 'Bloqués', value: global.blocked },
    { label: 'Taux de complétion', value: formatRate(global.completionRate) },
    { label: 'Jeux de rôle à relire', value: global.pendingRoleplays },
  ];

  return (
    <Card data-testid="pilotage-training">
      <CardHeader>
        {title}
        <CardDescription>
          Parcours N1, quiz et certifications des agents. Chiffres calculés par le serveur.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <ErrorState
            variant="inline"
            title="Mise à jour de la formation impossible — chiffres conservés"
            description={error}
            onRetry={onRetry}
          />
        )}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {counters.map((counter) => (
            <div key={counter.label} className="rounded-lg border border-border p-3">
              <p className="text-xs text-muted-foreground">{counter.label}</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {typeof counter.value === 'number'
                  ? counter.value.toLocaleString('fr-CH')
                  : counter.value}
              </p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {global.revokedCertifications} certification
            {global.revokedCertifications > 1 ? 's' : ''} révoquée
            {global.revokedCertifications > 1 ? 's' : ''} · état calculé le{' '}
            {new Date(overview.generatedAt).toLocaleString('fr-CH')}
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to="/admin/formation">Ouvrir la console de formation</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * FORMATION × PERFORMANCE — la lecture de décision, pas une preuve.
 *
 * Le bloc croise l'état de certification N1 (source : console de formation)
 * avec les KPI de la période (source : service des KPI personnels). Il affiche
 * les nombres du serveur TELLS QUELS, y compris les `null` du garde-fou petit
 * échantillon : `—` veut dire « non publiable », jamais « 0 ».
 *
 * Un agent ne voit jamais ce bloc : le serveur lui renvoie `cohorts: []` et le
 * composant ne rend rien. Le caveat « corrélation, pas causalité » est rendu
 * dans le HTML, pas seulement dans une infobulle.
 */
export function TrainingPerformanceBlock({
  performance,
}: {
  performance?: TrainingPerformanceView | null;
}) {
  if (!performance || performance.scope !== 'admin' || performance.cohorts.length === 0) {
    return null;
  }

  const { totals } = performance;

  return (
    <Card data-testid="pilotage-training-performance">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
          Formation × performance
        </CardTitle>
        <CardDescription>
          Résumé : cohortes de certification N1 croisées avec les chiffres clés de la période.
          Le détail par agent reste dans la console de formation — cet écran n&apos;en tient
          pas une copie.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="rounded-lg border border-border bg-muted/40 p-3">
          <p className="text-sm font-medium">Corrélation, pas causalité</p>
          <p className="mt-1 text-xs text-muted-foreground">{performance.caveat}</p>
        </div>

        <p className="text-xs text-muted-foreground" data-testid="training-performance-totals">
          Total : {totals.agents.toLocaleString('fr-CH')} agent(s) ·{' '}
          {totals.calls.toLocaleString('fr-CH')} appels ·{' '}
          {totals.rdv.toLocaleString('fr-CH')} RDV ·{' '}
          {totals.deals.toLocaleString('fr-CH')} contrat(s) · RDV / appels{' '}
          <strong className="tabular-nums text-foreground">{formatRate(totals.conversion)}</strong>
        </p>

        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {performance.cohorts.map((cohort) => (
            <li
              key={cohort.key}
              data-testid={`training-cohort-${cohort.key}`}
              className="rounded-lg border border-border p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="text-sm font-semibold">{cohort.label}</p>
                {cohort.smallSample && (
                  <Badge variant="outline" className="shrink-0">petit échantillon</Badge>
                )}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {cohort.agentCount.toLocaleString('fr-CH')} agent(s) ·{' '}
                {cohort.calls.toLocaleString('fr-CH')} appels ·{' '}
                {cohort.rdv.toLocaleString('fr-CH')} RDV
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                RDV / appels :{' '}
                <strong className="tabular-nums text-foreground">{formatRate(cohort.conversion)}</strong>
              </p>
            </li>
          ))}
        </ul>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-muted-foreground">{performance.note}</p>
          <Button asChild variant="outline" size="sm">
            <Link to="/admin/formation">Voir la console de formation</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

type Quality = Awaited<ReturnType<typeof api.dataQuality>>;

function QualityTab() {
  const { toast } = useToast();
  const [data, setData] = useState<Quality | null>(null);
  /** `null` = jamais chargé (≠ « aucun alias »). */
  const [aliases, setAliases] = useState<CityAlias[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [dataError, setDataError] = useState<string | null>(null);
  const [aliasesError, setAliasesError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const [aliasDraft, setAliasDraft] = useState({ alias: '', canonical: '' });
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [aliasToDelete, setAliasToDelete] = useState<CityAlias | null>(null);

  /**
   * Les deux sources sont INDÉPENDANTES : un échec des alias ne doit pas
   * effacer l'analyse, et inversement. On ne remplace chaque état qu'en cas
   * de succès (stale-while-error).
   */
  const load = useCallback(async () => {
    setLoading(true);
    const [qualityResult, aliasesResult] = await Promise.allSettled([
      api.dataQuality(),
      api.cityAliases(),
    ]);
    if (qualityResult.status === 'fulfilled') {
      setData(qualityResult.value);
      setDataError(null);
      setLastUpdated(new Date().toISOString());
    } else {
      setDataError(pilotageErrorMessage(qualityResult.reason, 'Impossible d’analyser la qualité des données.'));
    }
    if (aliasesResult.status === 'fulfilled') {
      setAliases(aliasesResult.value.aliases);
      setAliasesError(null);
    } else {
      setAliasesError(pilotageErrorMessage(aliasesResult.reason, 'Impossible de charger les alias de villes.'));
    }
    setLoading(false);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const merge = async (contactId: number, survivorId: number) => {
    setBusy(true);
    setActionError(null);
    try {
      await api.mergeContact(contactId, survivorId);
      await load();
      toast('Doublon fusionné : le survivant est conservé, l’autre est archivé.', 'success');
    } catch (err) {
      const message = pilotageErrorMessage(err, 'Fusion impossible.');
      setActionError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const addAlias = async (event: React.FormEvent) => {
    event.preventDefault();
    if (aliasBusy) return;
    if (!aliasDraft.alias.trim() || !aliasDraft.canonical.trim()) {
      setAliasError('Renseignez l’alias et la ville canonique.');
      return;
    }
    setAliasBusy(true);
    setAliasError(null);
    try {
      const result = await api.createCityAlias(aliasDraft);
      setAliasDraft({ alias: '', canonical: '' });
      await load();
      toast(
        result.updatedContacts > 0
          ? `${result.updatedContacts} prospect(s) aligné(s) sur « ${result.alias.canonical} ».`
          : `Alias « ${result.alias.alias} » enregistré.`,
        'success',
      );
    } catch (err) {
      const message = pilotageErrorMessage(err, 'Ajout de l’alias impossible.');
      setAliasError(message);
      toast(message, 'error');
    } finally {
      setAliasBusy(false);
    }
  };

  const removeAlias = async () => {
    if (!aliasToDelete) return;
    try {
      await api.deleteCityAlias(aliasToDelete.aliasKey);
      setAliasToDelete(null);
      setAliasError(null);
      await load();
      toast('Alias supprimé. Les fiches déjà renommées ne sont pas modifiées.', 'success');
    } catch (err) {
      const message = pilotageErrorMessage(err, 'Suppression de l’alias impossible.');
      setAliasError(message);
      toast(message, 'error');
      // La boîte reste ouverte : l'admin peut réessayer sans perdre son choix.
    }
  };

  if (loading && !data) return <PilotageSkeleton label="Analyse de la qualité des données…" />;
  if (dataError && !data) {
    return (
      <PilotageTabError
        title="Impossible d’analyser la qualité des données"
        error={dataError}
        hasData={false}
        onRetry={() => void load()}
      />
    );
  }
  if (!data) return null;
  const coverage = data.cityCoverage ?? {
    scannedCities: 0,
    withoutActiveAgent: 0,
    sample: [],
    note: 'Indicateur indisponible : relancez l’analyse.',
  };
  const lastUpdatedLabel = formatPilotageTimestamp(lastUpdated);

  return (
    <div className="space-y-4">
      {dataError && (
        <PilotageTabError
          title="Impossible d’analyser la qualité des données"
          error={dataError}
          hasData
          lastUpdated={lastUpdated}
          onRetry={() => void load()}
        />
      )}
      {actionError && (
        <ErrorState
          variant="inline"
          title="Dernière action non appliquée"
          description={actionError}
          onRetry={() => void load()}
        />
      )}
      {lastUpdatedLabel && (
        <p className="text-xs text-muted-foreground">Dernière mise à jour : {lastUpdatedLabel}</p>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Groupes de doublons" value={data.duplicates.total} icon={Database} />
        <Stat label="Sans téléphone" value={data.missing.phone} />
        <Stat label="Sans langue déterminée" value={data.undeterminedLanguage} />
        <Stat label="Notes de +30 jours" value={data.staleNotes} />
      </div>
      <p className="text-xs text-muted-foreground">
        Doublons par téléphone {data.duplicates.byKind.phone} · e-mail {data.duplicates.byKind.email} ·
        {' '}identifiant Google {data.duplicates.byKind.placeId} · nom + ville {data.duplicates.byKind.name} ·
        {' '}non assignés {data.missing.unassigned}
      </p>

      <Card data-testid="quality-city-coverage">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MapPin className="h-4 w-4 text-primary" aria-hidden="true" />
            Villes et couverture
          </CardTitle>
          <CardDescription>
            Indicateur informatif : une ville est « sans agent actif » quand aucun agent actif
            n’est propriétaire d’au moins un prospect de cette ville. Aucune affectation
            automatique n’est déclenchée.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Villes avec prospects actifs" value={coverage.scannedCities} />
            <Stat label="Villes sans agent actif" value={coverage.withoutActiveAgent} />
          </div>

          {coverage.sample.length > 0 ? (
            <>
              <ul className="divide-y rounded-lg border">
                {coverage.sample.map((row) => (
                  <li key={row.city} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{row.city}</span>
                    <span className="text-xs text-muted-foreground">
                      {row.prospects.toLocaleString('fr-CH')} prospect{row.prospects > 1 ? 's' : ''}
                    </span>
                    <Link
                      to={`/contacts?city=${encodeURIComponent(row.city)}&dueToday=all&dnc=include`}
                      className="text-xs font-medium text-primary underline-offset-2 hover:underline"
                    >
                      Voir la liste →
                    </Link>
                  </li>
                ))}
              </ul>
              {coverage.withoutActiveAgent > coverage.sample.length && (
                <p className="text-xs text-muted-foreground">
                  {coverage.withoutActiveAgent - coverage.sample.length} autre(s) ville(s) non affichée(s) :
                  la liste est bornée aux {coverage.sample.length} plus gros volumes.
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Toutes les villes avec prospects actifs ont au moins un agent actif.
            </p>
          )}
          <p className="text-xs text-muted-foreground">{coverage.note}</p>

          <div className="border-t pt-4">
            <h3 className="text-sm font-semibold">Alias de villes</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Un alias aligne les nouvelles fiches et les fiches existantes sur une forme canonique.
              Il ne modifie ni l’affectation, ni la file, ni les deals.
            </p>
            <form onSubmit={(event) => void addAlias(event)} className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <div>
                <label htmlFor="city-alias" className="sr-only">Alias saisi</label>
                <Input
                  id="city-alias"
                  value={aliasDraft.alias}
                  onChange={(event) => setAliasDraft((prev) => ({ ...prev, alias: event.target.value }))}
                  placeholder="Alias (ex. Neuchatel)"
                  maxLength={120}
                  disabled={aliasBusy}
                />
              </div>
              <div>
                <label htmlFor="city-canonical" className="sr-only">Ville canonique</label>
                <Input
                  id="city-canonical"
                  value={aliasDraft.canonical}
                  onChange={(event) => setAliasDraft((prev) => ({ ...prev, canonical: event.target.value }))}
                  placeholder="Ville canonique (ex. Neuchâtel)"
                  maxLength={120}
                  disabled={aliasBusy}
                />
              </div>
              <Button type="submit" size="sm" disabled={aliasBusy}>
                {aliasBusy ? 'Ajout…' : 'Ajouter'}
              </Button>
            </form>
            {aliasError && (
              <p role="alert" className="mt-2 text-xs text-destructive">{aliasError}</p>
            )}

            {aliasesError ? (
              <div className="mt-3">
                <ErrorState
                  variant="inline"
                  title="Alias de villes indisponibles"
                  description={aliasesError}
                  onRetry={() => void load()}
                />
              </div>
            ) : !aliases ? (
              <p className="mt-3 text-sm text-muted-foreground">Chargement des alias…</p>
            ) : aliases.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">Aucun alias déclaré.</p>
            ) : (
              <ul className="mt-3 divide-y rounded-lg border">
                {aliases.map((alias) => (
                  <li key={alias.aliasKey} className="flex items-center gap-3 px-3 py-2">
                    <span className="min-w-0 flex-1 truncate text-sm">
                      <span className="font-medium">{alias.alias}</span>
                      <span className="px-1.5 text-muted-foreground">→</span>
                      <span>{alias.canonical}</span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Supprimer l’alias ${alias.alias}`}
                      title="Supprimer cet alias"
                      onClick={() => setAliasToDelete(alias)}
                      disabled={aliasBusy}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Merge className="h-4 w-4 text-primary" aria-hidden="true" />
            Doublons détectés
          </CardTitle>
          <CardDescription>
            La fusion garde le survivant (id conservé : deals, appels et notes restent rattachés) et
            archive le doublon — rien n&apos;est détruit. La liste est plafonnée côté serveur (200
            groupes par clé, 60 affichés) : ce compteur est un minimum, pas un total exhaustif.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.duplicates.groups.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucun doublon détecté. La base est propre.</p>
          ) : (
            <ul className="divide-y">
              {data.duplicates.groups.map((g) => (
                <li key={`${g.key}-${g.ids.join('-')}`} className="flex flex-wrap items-center gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{g.sample}</p>
                    <p className="truncate text-xs text-muted-foreground">{duplicateKindLabel(g.key)} · {g.count} occurrences · fiches {g.ids.join(', ')}</p>
                  </div>
                  <Select
                    className="w-auto"
                    aria-label={`Survivant pour ${g.sample}`}
                    defaultValue={String(g.ids[0])}
                    onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
                      const survivor = Number(e.target.value);
                      const others = g.ids.filter((id) => id !== survivor);
                      // Une fusion à la fois : l'admin choisit le suivant après.
                      if (others.length > 0) void merge(others[0], survivor);
                    }}
                  >
                    {g.ids.map((id) => <option key={id} value={id}>Garder #{id}</option>)}
                  </Select>
                </li>
              ))}
            </ul>
          )}
          <Button variant="ghost" size="sm" className="mt-3" onClick={() => void load()} loading={busy}>
            {busy ? 'Fusion…' : 'Ré-analyser'}
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={aliasToDelete !== null}
        title="Supprimer cet alias ?"
        description={aliasToDelete
          ? `« ${aliasToDelete.alias} » ne sera plus aligné sur « ${aliasToDelete.canonical} » pour les futures écritures. Les fiches déjà renommées ne sont pas modifiées.`
          : undefined}
        confirmLabel="Supprimer"
        destructive
        onClose={() => setAliasToDelete(null)}
        onConfirm={removeAlias}
      />
    </div>
  );
}

function Stat({ label, value, icon: Icon }: { label: string; value: number; icon?: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
        {label}
      </div>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

type TargetsBoard = Awaited<ReturnType<typeof api.targetsBoard>>;
type TargetDraft = { calls: number; rdv: number; deals: number; revenue: number };

export interface TargetsTabViewProps {
  board: TargetsBoard | null;
  loading: boolean;
  /** Erreur de LECTURE (instantané conservé s'il existe). */
  error: string | null;
  /** Erreur d'ÉCRITURE : le tableau reste affiché, la sauvegarde est signalée. */
  saveError: string | null;
  savingUserId: number | null;
  lastUpdated: string | null;
  onRetry: () => void;
  onSave: (userId: number, draft: TargetDraft) => Promise<void>;
}

/**
 * Vue PURE de l'onglet Objectifs.
 *
 * Un échec de lecture sans tableau affiche une page d'erreur — jamais des
 * objectifs à zéro. Un échec de sauvegarde laisse les valeurs en place,
 * affiche un message persistant (le toast seul disparaît trop vite) et garde
 * la ligne en édition.
 */
export function TargetsTabView({
  board,
  loading,
  error,
  saveError,
  savingUserId,
  lastUpdated,
  onRetry,
  onSave,
}: TargetsTabViewProps) {
  if (loading && !board) return <PilotageSkeleton label="Chargement des objectifs…" />;
  if (error && !board) {
    return (
      <PilotageTabError
        title="Impossible de charger les objectifs"
        error={error}
        hasData={false}
        onRetry={onRetry}
      />
    );
  }
  if (!board) return null;
  const lastUpdatedLabel = formatPilotageTimestamp(lastUpdated);

  return (
    <div className="space-y-3">
      {error && (
        <PilotageTabError
          title="Impossible de charger les objectifs"
          error={error}
          hasData
          lastUpdated={lastUpdated}
          onRetry={onRetry}
        />
      )}
      {saveError && (
        <ErrorState
          variant="inline"
          title="Objectifs non enregistrés"
          description={saveError}
          onRetry={() => onRetry()}
          retryLabel="Recharger"
        />
      )}
      {lastUpdatedLabel && (
        <p className="text-xs text-muted-foreground">Dernière mise à jour : {lastUpdatedLabel}</p>
      )}
      <TargetsBoardTable
        board={board}
        savingUserId={savingUserId}
        onSave={onSave}
      />
    </div>
  );
}

function TargetsBoardTable({
  board,
  savingUserId,
  onSave,
}: {
  board: TargetsBoard;
  savingUserId: number | null;
  onSave: (userId: number, draft: TargetDraft) => Promise<void>;
}) {
  const [editing, setEditing] = useState<TargetsBoard['rows'][number] | null>(null);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Target className="h-4 w-4 text-primary" aria-hidden="true" />
          Objectifs du mois ({formatPeriodStart(board.periodStart)})
        </CardTitle>
        <CardDescription>
          Chaque commercial a quatre objectifs. « Modifier » ouvre un formulaire dédié :
          les chiffres du tableau ne sont pas éditables directement.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-6 py-2 font-medium">Commercial</th>
                <th className="px-3 py-2 text-right font-medium">Appels</th>
                <th className="px-3 py-2 text-right font-medium">RDV</th>
                <th className="px-3 py-2 text-right font-medium">Contrats</th>
                <th className="px-3 py-2 text-right font-medium">CA</th>
                <th className="px-3 py-2 text-center font-medium">Objectif atteint</th>
                <th className="px-6 py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {board.rows.map((r) => (
                <tr key={r.userId}>
                  <td className="px-6 py-2.5 font-medium">{r.name}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.calls} / {r.target?.calls ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.rdv} / {r.target?.rdv ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.deals} / {r.target?.deals ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.revenue.toLocaleString('fr-CH')} / {r.target?.revenue ?? '—'}</td>
                  <td className="px-3 py-2.5 text-center">
                    {r.gapPercent == null ? (
                      <Badge variant="outline">à définir</Badge>
                    ) : (
                      <Badge variant={r.gapPercent >= 70 ? 'default' : 'secondary'}>{r.gapPercent} %</Badge>
                    )}
                  </td>
                  <td className="px-6 py-2.5 text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setEditing(r)}
                      aria-label={`Modifier les objectifs de ${r.name}`}
                    >
                      <Pencil className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      Modifier
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>

      <TargetEditorDialog
        row={editing}
        saving={editing !== null && savingUserId === editing.userId}
        onSave={onSave}
        onClose={() => setEditing(null)}
      />
    </Card>
  );
}

/** Tiroir d'édition : les objectifs se modifient ici, pas en cliquant un chiffre. */
function TargetEditorDialog({
  row,
  saving,
  onSave,
  onClose,
}: {
  row: TargetsBoard['rows'][number] | null;
  saving: boolean;
  onSave: (userId: number, draft: TargetDraft) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<TargetDraft>({ calls: 0, rdv: 0, deals: 0, revenue: 0 });

  useEffect(() => {
    if (!row) return;
    setDraft({
      calls: row.target?.calls ?? 0,
      rdv: row.target?.rdv ?? 0,
      deals: row.target?.deals ?? 0,
      revenue: row.target?.revenue ?? 0,
    });
  }, [row]);

  return (
    <Dialog
      open={row !== null}
      onClose={onClose}
      aria-label={row ? `Modifier les objectifs de ${row.name}` : 'Modifier les objectifs'}
    >
      <DialogHeader>
        <DialogTitle>Modifier les objectifs{row ? ` de ${row.name}` : ''}</DialogTitle>
        <p className="text-sm text-muted-foreground">
          Objectifs du mois. Un champ vide ou à zéro signifie « pas encore défini ».
        </p>
      </DialogHeader>
      {row && (
        <form
          className="mt-4 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            // L'échec est déjà affiché par le parent (message persistant) :
            // la promesse est consommée pour garder le tiroir ouvert.
            void onSave(row.userId, draft).then(onClose).catch(() => {});
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            {([
              ['calls', 'Appels'],
              ['rdv', 'Rendez-vous'],
              ['deals', 'Contrats'],
              ['revenue', 'Chiffre d’affaires'],
            ] as const).map(([key, label]) => (
              <div key={key} className="space-y-1">
                <label htmlFor={`target-${key}-${row.userId}`} className="text-xs font-medium text-muted-foreground">
                  {label}
                </label>
                <Input
                  id={`target-${key}-${row.userId}`}
                  type="number"
                  min={0}
                  inputMode="numeric"
                  value={draft[key]}
                  onChange={(event) => setDraft((prev) => ({ ...prev, [key]: Number(event.target.value) }))}
                  disabled={saving}
                />
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Annuler
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Enregistrement…' : 'Enregistrer'}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ *
 * MON ÉQUIPE — qui a besoin d'aide cette semaine ?
 * ------------------------------------------------------------------ */

type SummaryData = Awaited<ReturnType<typeof api.dashboard.summary>>;

/**
 * Bandeau commun aux onglets qui ne chargent pas un instantané existant :
 * une question, puis deux ou trois chiffres clés. Il ne recompte aucune
 * donnée : les valeurs sont celles des services serveur.
 */
function QuestionHero({
  question,
  description,
  figures,
}: {
  question: string;
  description: string;
  figures: Array<{ label: string; value: React.ReactNode; hint?: string }>;
}) {
  return (
    <div className="rounded-lg border-l-2 border-l-primary bg-card p-4 sm:p-5">
      <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
        La question
      </span>
      <h2 className="font-display text-xl font-semibold tracking-[-0.03em] md:text-2xl">{question}</h2>
      <p className="mt-1 max-w-[70ch] text-sm text-muted-foreground">{description}</p>
      <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
        {figures.map((figure) => (
          <KeyFigure key={figure.label} label={figure.label} value={figure.value} hint={figure.hint} />
        ))}
      </div>
    </div>
  );
}

function EquipeTab() {
  const { toast } = useToast();
  const [agents, setAgents] = useState<AgentPerformanceRow[] | null>(null);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [board, setBoard] = useState<TargetsBoard | null>(null);
  const [boardLoading, setBoardLoading] = useState(true);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savingUserId, setSavingUserId] = useState<number | null>(null);
  const [boardUpdated, setBoardUpdated] = useState<string | null>(null);
  const [trainingOverview, setTrainingOverview] = useState<TrainingAdminOverview | null>(null);
  const [trainingError, setTrainingError] = useState<string | null>(null);
  const [summary, setSummary] = useState<SummaryData | null>(null);

  const loadAgents = useCallback(async () => {
    setAgentsLoading(true);
    try {
      const report = await api.dashboard.agentPerformance();
      setAgents(report?.agents ?? []);
      setAgentsError(null);
    } catch (err) {
      setAgentsError(pilotageErrorMessage(err, 'Impossible de charger les chiffres clés de l’équipe.'));
    } finally {
      setAgentsLoading(false);
    }
  }, []);

  const loadBoard = useCallback(async () => {
    setBoardLoading(true);
    try {
      const next = await api.targetsBoard();
      setBoard(next);
      setBoardError(null);
      setSaveError(null);
      setBoardUpdated(new Date().toISOString());
    } catch (err) {
      setBoardError(pilotageErrorMessage(err, 'Impossible de charger les objectifs.'));
    } finally {
      setBoardLoading(false);
    }
  }, []);

  const loadTraining = useCallback(async () => {
    try {
      setTrainingOverview(await api.adminTraining.overview());
      setTrainingError(null);
    } catch (err) {
      setTrainingError(pilotageErrorMessage(err, 'Service de formation injoignable.'));
    }
  }, []);

  const loadSummary = useCallback(async () => {
    try {
      setSummary(await api.dashboard.summary());
    } catch {
      // Le résumé ne porte qu'un complément (formation × performance) :
      // son échec ne doit pas masquer les objectifs ni les chiffres clés.
      setSummary(null);
    }
  }, []);

  const loadAll = useCallback(() => {
    void loadAgents();
    void loadBoard();
    void loadTraining();
    void loadSummary();
  }, [loadAgents, loadBoard, loadTraining, loadSummary]);

  useEffect(() => { loadAll(); }, [loadAll]);

  const save = async (userId: number, draft: TargetDraft) => {
    if (!board) return;
    setSavingUserId(userId);
    setSaveError(null);
    try {
      await api.setTarget(userId, board.periodStart, draft);
      await loadBoard();
      toast('Objectifs enregistrés.', 'success');
    } catch (err) {
      const message = pilotageErrorMessage(err, 'Enregistrement des objectifs impossible.');
      setSaveError(message);
      toast(`Objectifs non enregistrés : ${message}`, 'error');
      throw err;
    } finally {
      setSavingUserId(null);
    }
  };

  const initialLoading = agentsLoading && agents === null && boardLoading && board === null;
  if (initialLoading) return <PilotageSkeleton label="Chargement de l’équipe…" />;
  if (agentsError && agents === null && boardError && board === null) {
    return (
      <PilotageTabError
        title="Impossible de charger l’équipe"
        error={`${agentsError} ${boardError}`}
        hasData={false}
        onRetry={loadAll}
      />
    );
  }

  const activeAgents = (agents ?? []).filter((agent) => !agent.disabled).length;
  const definedTargets = (board?.rows ?? []).filter((row) => row.target !== null).length;
  const totalTargets = board?.rows.length ?? 0;

  return (
    <div className="space-y-6">
      <QuestionHero
        question="Qui a besoin d’aide cette semaine ?"
        description="Les chiffres clés de chaque commercial, leurs objectifs du mois et leur avancement en formation. Une seule source par chiffre : les totaux ne sont jamais recomptés ici."
        figures={[
          {
            label: 'Commerciaux actifs',
            value: agents === null ? '—' : activeAgents,
            hint: 'hors comptes désactivés',
          },
          {
            label: 'Objectifs définis',
            value: board === null ? '—' : `${definedTargets} / ${totalTargets}`,
            hint: 'sur le mois en cours',
          },
          {
            label: 'Certifiés N1',
            value: trainingOverview === null ? '—' : trainingOverview.global.certified,
            hint: 'formation validée',
          },
        ]}
      />

      {agentsError && (
        <ErrorState
          variant="inline"
          title="Chiffres clés de l’équipe indisponibles"
          description={agentsError}
          onRetry={() => void loadAgents()}
        />
      )}

      <AgentPerformanceTable
        rows={agents ?? []}
        title="Chiffres clés par commercial"
        description="Les mêmes chiffres que sur l’accueil de chaque commercial. Un nom ouvre la lecture seule de son espace."
        emptyLabel="Aucun commercial dans l’équipe."
      />

      <TargetsTabView
        board={board}
        loading={boardLoading}
        error={boardError}
        saveError={saveError}
        savingUserId={savingUserId}
        lastUpdated={boardUpdated}
        onRetry={() => void loadBoard()}
        onSave={save}
      />

      <TrainingBlock
        overview={trainingOverview}
        error={trainingError}
        onRetry={() => void loadTraining()}
      />

      <TrainingPerformanceBlock performance={summary?.trainingPerformance} />

      <QualityDisclosure />
    </div>
  );
}

/**
 * La qualité des données reste disponible, mais ce n'est pas une décision du
 * jour : elle vit derrière un bouton explicite, sous les chiffres de l'équipe.
 */
function QualityDisclosure() {
  const [open, setOpen] = useState(false);
  return (
    <Card data-testid="quality-disclosure">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Database className="h-4 w-4 text-primary" aria-hidden="true" />
          Qualité des données
        </CardTitle>
        <CardDescription>
          Doublons, villes et prospects à ne pas appeler. Outil de fond, séparé des
          décisions du jour.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="outline" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
          {open ? 'Masquer l’analyse' : 'Afficher l’analyse'}
        </Button>
        {open && (
          <div className="mt-4">
            <QualityTab />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * PRÉVISIONS — que peut-on espérer signer ?
 * ------------------------------------------------------------------ */

function PrevisionsTab() {
  return (
    <div className="space-y-8">
      <ForecastTab />

      <section className="space-y-3" aria-labelledby="conversion-history-title">
        <div className="px-1">
          <h2 id="conversion-history-title" className="font-display text-xl font-semibold tracking-[-0.02em]">
            Base historique : performance par campagne
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Les taux ci-dessous expliquent les scénarios. Ils ne sont calculés qu’ici :
            les étapes de vente du jour n’affichent pas un second taux de conversion.
          </p>
        </div>
        <ConversionTab />
      </section>
    </div>
  );
}

type ForecastData = Awaited<ReturnType<typeof api.forecast>>;

export interface ForecastViewProps {
  data: ForecastData | null;
  loading: boolean;
  error: string | null;
  /** Échec d'écriture d'une probabilité : le prévisionnel affiché reste valide. */
  saveError: string | null;
  lastUpdated: string | null;
  onRetry: () => void;
  onCommit: (stage: string, probability: number) => Promise<void>;
}

/** Rendu PUR du Prévisionnel : erreur pleine page ou bandeau + dernier calcul. */
export function ForecastView({
  data,
  loading,
  error,
  saveError,
  lastUpdated,
  onRetry,
  onCommit,
}: ForecastViewProps) {
  const [probabilitiesOpen, setProbabilitiesOpen] = useState(false);

  if (loading && !data) return <PilotageSkeleton label="Calcul des prévisions…" />;
  if (error && !data) {
    return (
      <PilotageTabError
        title="Impossible de calculer le prévisionnel"
        error={error}
        hasData={false}
        onRetry={onRetry}
      />
    );
  }
  if (!data) return null;
  const lastUpdatedLabel = formatPilotageTimestamp(lastUpdated);

  return (
    <div className="space-y-4">
      {error && (
        <PilotageTabError
          title="Impossible de calculer le prévisionnel"
          error={error}
          hasData
          lastUpdated={lastUpdated}
          onRetry={onRetry}
        />
      )}
      {saveError && (
        <ErrorState
          variant="inline"
          title="Probabilité non enregistrée"
          description={saveError}
          onRetry={onRetry}
          retryLabel="Recharger"
        />
      )}
      {lastUpdatedLabel && (
        <p className="text-xs text-muted-foreground">Dernière mise à jour : {lastUpdatedLabel}</p>
      )}

      <div className="rounded-lg border-l-2 border-l-primary bg-card p-4 sm:p-5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          La question
        </span>
        <h2 className="font-display text-xl font-semibold tracking-[-0.03em] md:text-2xl">
          Que peut-on espérer signer sur la période ?
        </h2>
        <p className="mt-1 max-w-[70ch] text-sm text-muted-foreground">
          Trois scénarios calculés à partir des ventes en cours et de vos probabilités par
          étape. Les montants sont pondérés, pas garantis.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Stat label="Scénario bas (60 %)" value={data.totals.scenarios.low} />
        <Stat label="Scénario central" value={data.totals.scenarios.central} />
        <Stat label="Scénario haut (140 %)" value={data.totals.scenarios.high} />
      </div>
      <p className="text-xs text-muted-foreground">
        {data.totals.openDeals} devis en cours, {data.totals.openAmount.toLocaleString('fr-CH')} EUR pondérés par la probabilité de l’étape.
      </p>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BarChart3 className="h-4 w-4 text-primary" aria-hidden="true" />
              Par étape
            </CardTitle>
            <CardDescription>
              Devis en cours et montant pondéré, étape par étape.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <table className="w-full text-sm">
              <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-6 py-2 font-medium">Étape</th>
                  <th className="px-3 py-2 text-right font-medium">Devis</th>
                  <th className="px-3 py-2 text-right font-medium">Montant</th>
                  <th className="px-6 py-2 text-right font-medium">Pondéré</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.byStage.map((s) => (
                  <tr key={s.stage}>
                    <td className="px-6 py-2">{stageLabel(s.stage)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{s.count}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{s.amount.toLocaleString('fr-CH')}</td>
                    <td className="px-6 py-2 text-right tabular-nums">{s.weighted.toLocaleString('fr-CH')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Probabilités par étape</CardTitle>
            <CardDescription>
              Les estimations restent modifiables, mais dans un formulaire dédié : un clic
              sur un chiffre ne déclenche plus d’écriture.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              {data.probabilities.length} étape{data.probabilities.length > 1 ? 's' : ''} avec
              une probabilité enregistrée. Le prévisionnel suit ces estimations.
            </p>
            <Button variant="outline" onClick={() => setProbabilitiesOpen(true)}>
              <Pencil className="mr-2 h-4 w-4" aria-hidden="true" />
              Modifier les probabilités
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Par commercial</CardTitle>
          <CardDescription>Ventes en cours et montant pondéré par personne.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-6 py-2 font-medium">Commercial</th>
                <th className="px-3 py-2 text-right font-medium">Devis</th>
                <th className="px-3 py-2 text-right font-medium">Montant</th>
                <th className="px-6 py-2 text-right font-medium">Pondéré</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {data.byRep.map((r) => (
                <tr key={r.userId}>
                  <td className="px-6 py-2">{r.name}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.deals}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.amount.toLocaleString('fr-CH')}</td>
                  <td className="px-6 py-2 text-right tabular-nums font-medium">{r.weighted.toLocaleString('fr-CH')}</td>
                </tr>
              ))}
              {data.byRep.length === 0 && (
                <tr><td colSpan={4} className="px-6 py-6 text-center text-muted-foreground">Aucun devis en cours.</td></tr>
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Dialog
        open={probabilitiesOpen}
        onClose={() => setProbabilitiesOpen(false)}
        aria-label="Modifier les probabilités par étape"
      >
        <DialogHeader>
          <DialogTitle>Modifier les probabilités</DialogTitle>
          <p className="text-sm text-muted-foreground">
            La probabilité est enregistrée au relâchement du curseur, une seule fois.
          </p>
        </DialogHeader>
        <div className="mt-4 space-y-3">
          {data.probabilities.map((p) => (
            <ProbabilitySlider
              key={p.stage}
              stage={p.stage}
              probability={p.probability}
              onCommit={onCommit}
            />
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setProbabilitiesOpen(false)}>
            Fermer
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}

/** Libellé d'étape : jamais la clé technique brute. */
function stageLabel(stage: string): string {
  const label = STAGES[stage]?.label;
  if (label) return label;
  return humanizeTechnicalKey(stage);
}

/** Lisse une clé technique (`cold_call` → « Cold call »). */
function humanizeTechnicalKey(value: string): string {
  return value
    .replace(/[._-]+/g, ' ')
    .replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase('fr-CH'));
}

const CAMPAIGN_STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  paused: 'En pause',
  draft: 'Brouillon',
  completed: 'Terminée',
  archived: 'Archivée',
};

function campaignStatusLabel(status: string): string {
  return CAMPAIGN_STATUS_LABELS[status] ?? humanizeTechnicalKey(status);
}

const SCRIPT_KIND_LABELS: Record<string, string> = {
  cold_call: 'Appels à froid',
  follow_up: 'Relances',
  rdv: 'Rendez-vous',
  objection: 'Objections',
  closing: 'Conclusion',
};

function scriptKindLabel(kind: string): string {
  return SCRIPT_KIND_LABELS[kind] ?? humanizeTechnicalKey(kind);
}

const DUPLICATE_KIND_LABELS: Record<string, string> = {
  phone: 'Téléphone',
  email: 'E-mail',
  placeId: 'Identifiant Google',
  name: 'Nom + ville',
};

function duplicateKindLabel(kind: string): string {
  return DUPLICATE_KIND_LABELS[kind] ?? humanizeTechnicalKey(kind);
}

/** `2026-10-01` → `01.10.2026`, sans dépendre du fuseau du navigateur. */
function formatPeriodStart(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}

function ForecastTab() {
  const { toast } = useToast();
  const [data, setData] = useState<ForecastData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.forecast();
      setData(next);
      setError(null);
      setSaveError(null);
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      setError(pilotageErrorMessage(err, 'Impossible de calculer le prévisionnel.'));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /**
   * Écriture UNIQUE par geste.
   *
   * Le slider appelait `setProbabilities` + `load()` à chaque `onChange` :
   * un glissement de 0 à 80 % produisait ~80 écritures et 80 relectures, ce
   * qui saturait le serveur et le rate limit. L'état local suit le doigt ;
   * le serveur n'est écrit qu'au relâchement (pointeur, clavier, blur).
   *
   * Un échec est TOUJOURS signalé : toast + message persistant au-dessus du
   * prévisionnel. Auparavant, la promesse rejetée était avalée et l'admin
   * croyait sa probabilité enregistrée.
   */
  const updateProb = useCallback(async (stage: string, probability: number) => {
    setSaveError(null);
    try {
      await api.setProbabilities([{ stage, probability }]);
      await load();
    } catch (err) {
      const message = pilotageErrorMessage(err, 'Enregistrement de la probabilité impossible.');
      setSaveError(message);
      toast(`Probabilité non enregistrée : ${message}`, 'error');
      // Le slider revient à la valeur réellement enregistrée.
      throw err;
    }
  }, [load, toast]);

  return (
    <ForecastView
      data={data}
      loading={loading}
      error={error}
      saveError={saveError}
      lastUpdated={lastUpdated}
      onRetry={() => void load()}
      onCommit={updateProb}
    />
  );
}

/* ------------------------------------------------------------------ *
 * Slider de probabilité — écriture au relâchement
 * ------------------------------------------------------------------ */

/**
 * Le curseur suit le geste en local ; la valeur n'est envoyée qu'une fois.
 *
 * `onPointerUp` couvre la souris et le tactile (pointer events), `onKeyUp`
 * couvre les flèches du clavier, `onBlur` le cas où le focus part sans
 * relâchement explicite. `lastSent` évite un second PUT identique quand deux
 * de ces événements se succèdent (pointerup puis blur).
 */
function ProbabilitySlider({
  stage,
  probability,
  onCommit,
}: {
  stage: string;
  probability: number;
  onCommit: (stage: string, probability: number) => Promise<void>;
}) {
  const committed = Math.round(probability * 100);
  const [draft, setDraft] = useState(committed);
  const [saving, setSaving] = useState(false);
  const lastSent = React.useRef(committed);

  useEffect(() => {
    setDraft(committed);
    lastSent.current = committed;
  }, [committed]);

  const commit = useCallback(async () => {
    if (saving || draft === lastSent.current) return;
    const value = draft;
    lastSent.current = value;
    setSaving(true);
    try {
      await onCommit(stage, value / 100);
    } catch {
      // Échec déjà signalé par le parent : on remet le curseur sur la valeur
      // serveur pour ne pas laisser croire que l'écriture a réussi.
      lastSent.current = committed;
      setDraft(committed);
    } finally {
      setSaving(false);
    }
  }, [committed, draft, onCommit, saving, stage]);

  return (
    <div className="flex items-center gap-3">
      <span className="w-40 text-sm">{stageLabel(stage)}</span>
      <input
        type="range"
        min={0}
        max={100}
        value={draft}
        className="flex-1 accent-primary"
        aria-label={`Probabilité ${stage}`}
        aria-valuetext={`${draft} %`}
        disabled={saving}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={() => void commit()}
        onKeyUp={() => void commit()}
        onBlur={() => void commit()}
      />
      <span className="w-12 text-right text-sm tabular-nums">{draft} %</span>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Conversion par campagne (P3.1)
 * ------------------------------------------------------------------ */

export type ConversionPreset = 'month' | '30d' | 'quarter';

export const CONVERSION_PRESETS: Array<{ id: ConversionPreset; label: string }> = [
  { id: 'month', label: 'Mois courant' },
  { id: '30d', label: '30 derniers jours' },
  { id: 'quarter', label: 'Trimestre' },
];

function isoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Bornes envoyées à l'API pour chaque preset. Calculées en dates LOCALES
 * (`yyyy-mm-dd`) : le serveur interprète un jour, jamais un instant UTC, donc
 * « mois courant » ne commence pas le 30 du mois précédent en Suisse.
 */
export function conversionRange(preset: ConversionPreset, now = new Date()): { from: string; to: string } {
  if (preset === '30d') {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    return { from: isoDate(from), to: isoDate(now) };
  }
  if (preset === 'quarter') {
    const quarterStartMonth = Math.floor(now.getMonth() / 3) * 3;
    return {
      from: isoDate(new Date(now.getFullYear(), quarterStartMonth, 1)),
      to: isoDate(now),
    };
  }
  return {
    from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)),
    to: isoDate(now),
  };
}

const RATE_FORMAT = new Intl.NumberFormat('fr-CH', {
  style: 'percent',
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

export function formatConversionRate(rate: number): string {
  return RATE_FORMAT.format(Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0);
}

export function formatEur(amount: number): string {
  return new Intl.NumberFormat('fr-CH', {
    style: 'currency',
    currency: 'EUR',
    maximumFractionDigits: 0,
  }).format(Number.isFinite(amount) ? amount : 0);
}

/**
 * Meilleure campagne et goulot — uniquement parmi les campagnes qui ont reçu
 * des appels. Une campagne sans appel n'a pas « 0 % de conversion » : elle n'a
 * simplement pas encore de mesure, et la désigner goulot serait faux.
 */
export function conversionHighlights(campaigns: AdminCampaignConversion[]): {
  best: AdminCampaignConversion | null;
  bottleneck: AdminCampaignConversion | null;
} {
  const measured = campaigns.filter((campaign) => campaign.calls > 0);
  if (measured.length === 0) return { best: null, bottleneck: null };
  const best = measured.reduce((a, b) => (b.conversion > a.conversion ? b : a));
  const bottleneck = measured.reduce((a, b) => (b.callToRdv < a.callToRdv ? b : a));
  return { best, bottleneck };
}

function periodCaption(period: { from: string; to: string }): string {
  // Le serveur renvoie des dates calendaires `YYYY-MM-DD`. On les formate sans
  // `new Date` : une date seule y serait interprétée en UTC et pourrait
  // reculer d'un jour à l'ouest de Greenwich.
  const day = (value: string) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
  };
  return `${day(period.from)} → ${day(period.to)}`;
}

export function ConversionReportView({
  report,
  preset,
  onPresetChange,
}: {
  report: AdminConversionReport;
  preset: ConversionPreset;
  onPresetChange: (preset: ConversionPreset) => void;
}) {
  const { totals, campaigns } = report;
  const highlights = conversionHighlights(campaigns);

  return (
    <div className="space-y-4" data-testid="conversion-tab">
      <div className="flex flex-wrap items-center gap-2">
        {CONVERSION_PRESETS.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={preset === option.id ? 'default' : 'outline'}
            aria-pressed={preset === option.id}
            onClick={() => onPresetChange(option.id)}
          >
            {option.label}
          </Button>
        ))}
        <span className="text-xs text-muted-foreground">{periodCaption(report.period)}</span>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
        <SummaryCard label="Leads" value={totals.leads.toLocaleString('fr-CH')} />
        <SummaryCard label="Appels" value={totals.calls.toLocaleString('fr-CH')} />
        <SummaryCard label="RDV" value={totals.rdv.toLocaleString('fr-CH')} />
        <SummaryCard label="Contrats" value={totals.deals.toLocaleString('fr-CH')} />
        <SummaryCard label="CA signé" value={formatEur(totals.revenue)} />
        <SummaryCard label="Appel → RDV" value={formatConversionRate(totals.callToRdv)} />
        <SummaryCard label="RDV → contrat" value={formatConversionRate(totals.rdvToDeal)} />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">Meilleur taux contrats / appels</p>
          {highlights.best ? (
            <p className="mt-1 text-sm font-medium">
              {highlights.best.name}
              <span className="ml-2 text-success">{formatConversionRate(highlights.best.conversion)}</span>
            </p>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">Aucune campagne avec appels sur la période.</p>
          )}
        </div>
        <div className="rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">Goulot (appel → RDV le plus faible)</p>
          {highlights.bottleneck ? (
            <p className="mt-1 text-sm font-medium">
              {highlights.bottleneck.name}
              <span className="ml-2 text-destructive">{formatConversionRate(highlights.bottleneck.callToRdv)}</span>
            </p>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">Aucune campagne avec appels sur la période.</p>
          )}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
            Performance par campagne
          </CardTitle>
          <CardDescription>
            Leads = fiches de la campagne · Décrochés = appels hors non-réponse, messagerie et numéro invalide.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Campagne</th>
                  <th className="px-2 py-2 text-right font-medium">Leads</th>
                  <th className="px-2 py-2 text-right font-medium">Appels</th>
                  <th className="px-2 py-2 text-right font-medium">Décrochés</th>
                  <th className="px-2 py-2 text-right font-medium">RDV</th>
                  <th className="px-2 py-2 text-right font-medium">Contrats</th>
                  <th className="px-2 py-2 text-right font-medium">CA</th>
                  <th className="px-2 py-2 text-right font-medium">Durée moy.</th>
                  <th className="px-2 py-2 text-right font-medium">Appel→RDV</th>
                  <th className="px-2 py-2 text-right font-medium">RDV→contrat</th>
                  <th className="px-4 py-2 text-right font-medium">Contrats / appels</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {campaigns.map((campaign) => (
                  <tr key={campaign.id}>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{campaign.name}</span>
                        <Badge variant="outline">{campaignStatusLabel(campaign.status)}</Badge>
                      </div>
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.leads}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.calls}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.connected}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.rdv}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.deals}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{formatEur(campaign.revenue)}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">
                      {campaign.avgDurationSeconds > 0 ? `${Math.round(campaign.avgDurationSeconds / 60)} min` : '—'}
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{formatConversionRate(campaign.callToRdv)}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{formatConversionRate(campaign.rdvToDeal)}</td>
                    <td className="px-4 py-2.5 text-right font-medium tabular-nums">{formatConversionRate(campaign.conversion)}</td>
                  </tr>
                ))}
                {campaigns.length === 0 && (
                  <tr>
                    <td colSpan={11} className="px-4 py-6 text-center text-muted-foreground">
                      Aucune campagne pour l&apos;instant.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function ConversionTab() {
  const [preset, setPreset] = useState<ConversionPreset>('month');
  const [report, setReport] = useState<AdminConversionReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.adminConversionCampaigns(conversionRange(preset));
      setReport(next);
      setError(null);
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      // Le rapport précédent reste affiché : seul le bandeau change.
      setError(pilotageErrorMessage(err, 'Impossible de calculer la performance par campagne.'));
    } finally {
      setLoading(false);
    }
  }, [preset]);

  useEffect(() => { void load(); }, [load]);

  if (loading && !report) return <PilotageSkeleton label="Calcul de la performance par campagne…" />;
  if (error && !report) {
    return (
      <PilotageTabError
        title="Impossible de calculer la performance par campagne"
        error={error}
        hasData={false}
        onRetry={() => void load()}
      />
    );
  }
  if (!report) return null;

  return (
    <div className="space-y-3">
      {error && (
        <PilotageTabError
          title="Impossible de calculer la performance par campagne"
          error={error}
          hasData
          lastUpdated={lastUpdated}
          onRetry={() => void load()}
        />
      )}
      <ConversionReportView report={report} preset={preset} onPresetChange={setPreset} />
    </div>
  );
}

export { Merge, Undo2 };
