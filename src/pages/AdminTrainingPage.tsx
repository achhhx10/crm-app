import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  ClipboardCheck,
  Eye,
  GraduationCap,
  RefreshCw,
  ShieldOff,
  SlidersHorizontal,
  UserCheck,
  Users,
  XCircle,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ContextMenu, type ContextMenuItem } from '../components/ui/context-menu';
import { EmptyState } from '../components/ui/empty-state';
import { ErrorState } from '../components/ui/error-state';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { ScreenTabs, TabPanel } from '../components/ui/screen-tabs';
import { Select } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Textarea } from '../components/ui/textarea';
import { useToast } from '../components/ui/toast';
import { useAuth } from '../lib/auth';
import {
  TrainingReviewConsole,
  trainingMissingLabel,
  trainingTermLabel,
} from '../components/admin/TrainingReviewConsole';
import {
  ApiError,
  api,
  CERTIFICATION_CAPABILITIES,
  CERTIFICATION_CAPABILITY_LABELS,
  n1StatusKind,
  n1StatusLabel,
  type CertificationCapability,
  type N1StatusKind,
  type TrainingAdminAgentRow,
  type TrainingAdminOverview,
  type TrainingMissingItem,
  type TrainingRoleplay,
} from '../lib/api';

/**
 * ============================================================================
 * CONSOLE DE FORMATION — `/admin/formation`
 * ============================================================================
 *
 * L'ÉCRAN QUI RÉPOND À « MON REP A-T-IL FINI SA FORMATION ? ».
 *
 * C'est le pendant ADMIN de l'académie agent (`/training`). L'agent voit son
 * parcours ; l'admin voit le parcours de TOUS les agents et peut agir :
 *
 *   - relire les jeux de rôle en attente (publier / renvoyer) ;
 *   - certifier un agent dont le parcours est validé ;
 *   - révoquer une certification, avec un MOTIF obligatoire ;
 *   - savoir, pour chaque agent bloqué, CE QUI MANQUE exactement.
 *
 * ---------------------------------------------------------------------------
 * CE QUE CET ÉCRAN NE FAIT PAS
 * ---------------------------------------------------------------------------
 *
 * Il ne RECALCULE AUCUN CHIFFRE. Les compteurs globaux (certifiés, bloqués,
 * taux de complétion, jeux de rôle en attente) viennent tels quels de
 * `GET /api/admin/training/overview`, qui est calculé par le serveur. Le
 * navigateur ne recompte rien : l'écran et la base ne peuvent donc pas
 * diverger.
 *
 * ---------------------------------------------------------------------------
 * LE REFUS EST UNE RÉPONSE, PAS UNE PANNE
 * ---------------------------------------------------------------------------
 *
 * Accorder une certification `assessment` quand le parcours n'est pas validé
 * est REFUSÉ par le serveur (409, `rules_not_met`) — et c'est le bon
 * comportement : la certification constate un parcours réel. L'écran montre
 * donc le refus et la liste de ce qui manque, au lieu d'un « 0 certifié »
 * qui ferait croire à un résultat.
 */

/* ========================================================================== *
 * FORMATAGE
 * ========================================================================== */

const dateFmt = new Intl.DateTimeFormat('fr-CH', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

const dateTimeFmt = new Intl.DateTimeFormat('fr-CH', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateFmt.format(date);
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateTimeFmt.format(date);
}

/** Un pourcentage à partir d'une part (0-1). `null` = non mesurable. */
function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)} %`;
}

/* ========================================================================== *
 * SECTIONS ADRESSABLES
 * ========================================================================== */

export const TRAINING_SECTION_PARAM = 'section';
export const TRAINING_SECTIONS = ['revue', 'programmes', 'certification'] as const;
export type TrainingSection = (typeof TRAINING_SECTIONS)[number];

export const TRAINING_SECTION_LABELS: Record<TrainingSection, string> = {
  revue: 'Revue',
  programmes: 'Programmes',
  certification: 'Certification',
};

/**
 * Lit la section demandée dans l'URL.
 *
 * Une valeur absente ou inconnue retombe sur `revue`, qui est le premier
 * écran de la console depuis la V2. Les anciens noms (`review`, `n1`) restent
 * acceptés pour ne casser aucun lien existant.
 */
export function readTrainingSection(
  params: Pick<URLSearchParams, 'get'>,
): TrainingSection {
  const raw = params.get(TRAINING_SECTION_PARAM);
  if (raw === 'certification' || raw === 'n1') return 'certification';
  if (raw === 'programmes' || raw === 'programs') return 'programmes';
  if (raw === 'revue' || raw === 'review') return 'revue';
  return 'revue';
}

/* ========================================================================== *
 * RECHERCHE, FILTRES ET TRI DES AGENTS
 * ========================================================================== */

export type TrainingAgentStatus = 'a_jour' | 'en_cours' | 'bloque';
export type TrainingAgentStatusFilter = 'all' | TrainingAgentStatus;
export type TrainingCertificationFilter = 'all' | 'validee' | 'a_valider' | 'revoquee';
export type TrainingAgentSort = 'name_asc' | 'name_desc' | 'progress_desc' | 'progress_asc';

export interface TrainingAgentFilters {
  query: string;
  status: TrainingAgentStatusFilter;
  certification: TrainingCertificationFilter;
  sort: TrainingAgentSort;
}

export const EMPTY_TRAINING_AGENT_FILTERS: TrainingAgentFilters = {
  query: '',
  status: 'all',
  certification: 'all',
  sort: 'name_asc',
};

export const TRAINING_AGENT_STATUS_LABELS: Record<TrainingAgentStatus, string> = {
  a_jour: 'À jour',
  en_cours: 'En cours',
  bloque: 'Bloqué',
};

export const TRAINING_CERTIFICATION_FILTER_LABELS: Record<TrainingCertificationFilter, string> = {
  all: 'Toutes les certifications',
  validee: 'Validée',
  a_valider: 'À valider',
  revoquee: 'Révoquée',
};

const nameCollator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });

function normalizeSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Progression = part des leçons requises terminées (0-1). */
export function agentProgress(row: TrainingAdminAgentRow): number {
  if (!row.modulesRequired || row.modulesRequired <= 0) return 0;
  return Math.max(0, Math.min(1, row.modulesCompleted / row.modulesRequired));
}

/** Les trois états lisibles de la formation d'un agent. */
export function agentTrainingStatus(row: TrainingAdminAgentRow): TrainingAgentStatus {
  if (row.certified) return 'a_jour';
  const started =
    row.modulesCompleted > 0 ||
    row.quizzesPassed > 0 ||
    row.roleplays.published > 0 ||
    row.roleplays.pending > 0;
  return started ? 'en_cours' : 'bloque';
}

/** « Validée / À valider / Révoquée » — jamais le code N1. */
export function agentCertificationLabel(row: TrainingAdminAgentRow): string {
  if (row.certified) return 'Validée';
  if (row.certification?.status === 'revoked') return 'Révoquée';
  return 'À valider';
}

/** D'où vient la validation, en un mot d'écran. */
export function agentCertificationSource(row: TrainingAdminAgentRow): string {
  if (row.certified) {
    switch (row.certification?.source) {
      case 'legacy':
        return 'Reprise d’activité';
      case 'admin_override':
        return 'Dérogation';
      default:
        return 'Formation initiale';
    }
  }
  if (row.certification?.status === 'revoked') return 'À refaire';
  const kind = agentN1Kind(row);
  if (kind === 'eligible') return 'Parcours complet — à certifier';
  if (kind === 'partial') return 'Certification partielle';
  return 'Parcours en cours';
}

/** Filtre et trie la liste des agents, sans toucher aux données du serveur. */
export function filterTrainingAgents(
  rows: TrainingAdminAgentRow[],
  filters: TrainingAgentFilters = EMPTY_TRAINING_AGENT_FILTERS,
): TrainingAdminAgentRow[] {
  const query = normalizeSearch(filters.query);
  const result = rows.filter((row) => {
    if (query) {
      const haystack = normalizeSearch(`${row.name} ${row.email}`);
      if (!haystack.includes(query)) return false;
    }
    if (filters.status !== 'all' && agentTrainingStatus(row) !== filters.status) {
      return false;
    }
    if (filters.certification === 'validee' && !row.certified) return false;
    if (filters.certification === 'a_valider' && (row.certified || row.certification?.status === 'revoked')) {
      return false;
    }
    if (filters.certification === 'revoquee' && row.certification?.status !== 'revoked') {
      return false;
    }
    return true;
  });

  result.sort((left, right) => {
    if (filters.sort === 'name_asc' || filters.sort === 'name_desc') {
      const byName = nameCollator.compare(left.name, right.name);
      return filters.sort === 'name_asc' ? byName : -byName;
    }
    const byProgress = agentProgress(left) - agentProgress(right);
    if (byProgress !== 0) {
      return filters.sort === 'progress_desc' ? -byProgress : byProgress;
    }
    return nameCollator.compare(left.name, right.name);
  });

  return result;
}

/** Y a-t-il un filtre actif autre que le tri par défaut ? */
export function hasTrainingAgentFilters(filters: TrainingAgentFilters): boolean {
  return (
    filters.query.trim() !== '' ||
    filters.status !== 'all' ||
    filters.certification !== 'all'
  );
}

/* ========================================================================== *
 * VOCABULAIRE DE LA CERTIFICATION
 * ========================================================================== */

/** La couleur du badge qui qualifie la certification. */
export function n1BadgeVariant(kind: N1StatusKind): 'success' | 'secondary' | 'warning' | 'destructive' | 'outline' {
  switch (kind) {
    case 'certified':
      return 'success';
    case 'legacy':
      return 'secondary';
    case 'override':
      return 'warning';
    case 'eligible':
      return 'outline';
    case 'revoked':
      return 'destructive';
    case 'expired':
      return 'warning';
    case 'partial':
      return 'warning';
    case 'missing':
      return 'outline';
  }
}

/**
 * La qualification N1 d'un agent, à partir de ce que le serveur a renvoyé.
 *
 * La source de la certification est ce qui distingue « certifié par
 * formation » d'« certifié historique » : les deux unlockent le phoning,
 * mais le second dit que le parcours n'a pas été fait.
 */
export function agentN1Kind(row: TrainingAdminAgentRow): N1StatusKind {
  return n1StatusKind({
    certified: row.certified,
    eligible: row.modulesRequired > 0 && row.modulesCompleted === row.modulesRequired,
    certification: row.certification,
  });
}

/* ========================================================================== *
 * ÉLÉMENTS DE PRÉSENTATION ( purs, testables sans DOM )
 * ========================================================================== */

/** Une carte de compteur de l'en-tête global. */
function StatCard({
  label,
  value,
  hint,
  icon: Icon,
  testId,
}: {
  label: string;
  value: string | number;
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
  testId: string;
}) {
  return (
    <div className="rounded-lg border border-border p-3" data-testid={testId}>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * EN-TÊTE GLOBAL — l'état de la formation en un coup d'œil.
 *
 * Les compteurs `certified`, `blocked` et `completionRate` sont ceux du
 * SERVEUR (`overview.global`), affichés tels quels. « En cours » n'existe pas
 * dans le contrat : c'est un CLASSEMENT des lignes que le serveur a déjà
 * envoyées (un agent non certifié qui a commencé au moins un module), pas un
 * recomptage d'un agrégat.
 */
export function TrainingGlobalHeader({ overview }: { overview: TrainingAdminOverview }) {
  const inProgress = overview.agents.filter(
    (row) => agentTrainingStatus(row) === 'en_cours',
  ).length;

  return (
    <div
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
      data-testid="training-global-header"
    >
      <StatCard
        testId="training-stat-certified"
        label="Certifiés"
        value={overview.global.certified}
        hint={`sur ${overview.global.agents} agent${overview.global.agents > 1 ? 's' : ''}`}
        icon={CheckCircle2}
      />
      <StatCard
        testId="training-stat-in-progress"
        label="En cours"
        value={inProgress}
        hint="parcours commencé, certification pas encore obtenue"
        icon={ClipboardCheck}
      />
      <StatCard
        testId="training-stat-blocked"
        label="Bloqués"
        value={overview.global.blocked}
        hint="ne peuvent pas encore phoner"
        icon={XCircle}
      />
      <StatCard
        testId="training-stat-completion"
        label="Taux de complétion"
        value={formatPercent(overview.global.completionRate)}
        hint="part des agents certifiés"
        icon={Award}
      />
      <StatCard
        testId="training-stat-pending"
        label="Mises en situation à relire"
        value={overview.global.pendingRoleplays}
        hint={`${overview.global.revokedCertifications} certification${overview.global.revokedCertifications > 1 ? 's' : ''} révoquée${overview.global.revokedCertifications > 1 ? 's' : ''}`}
        icon={GraduationCap}
      />
    </div>
  );
}

/** Squelette de chargement de la console de certification. */
export function TrainingConsoleSkeleton() {
  return (
    <div className="space-y-4" data-testid="training-console-skeleton" aria-busy="true">
      <span className="sr-only">Chargement de la console…</span>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {Array.from({ length: 5 }).map((_, index) => (
          <Skeleton key={index} variant="card" className="h-24" />
        ))}
      </div>
      <Skeleton variant="card" className="h-64" />
    </div>
  );
}

/** La liste de ce qui manque : le détail de blocage, sans ambiguïté. */
export function MissingItems({ missing }: { missing: TrainingMissingItem[] }) {
  if (missing.length === 0) {
    return <p className="text-sm text-muted-foreground">Rien à compléter — toutes les étapes sont réunies.</p>;
  }
  return (
    <ul className="space-y-1" data-testid="missing-items">
      {missing.map((item, index) => (
        <li key={`${item.code}-${item.moduleKey ?? 'global'}-${index}`} className="flex items-start gap-2 text-sm">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>{trainingMissingLabel(item)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Les capacités couvertes par une certification.
 *
 * Une capacité absente n'est pas une panne : c'est le cœur de la
 * certification partielle. On l'écrit donc explicitement, capacité par
 * capacité, au lieu de résumer par un booléen.
 */
export function CapabilityBadges({
  capabilities,
}: {
  capabilities: CertificationCapability[] | null | undefined;
}) {
  const list = capabilities ?? [];
  if (list.length === 0) {
    return <span className="text-xs text-muted-foreground">Aucune capacité</span>;
  }
  return (
    <span className="flex flex-wrap gap-1" data-testid="certification-capabilities">
      {list.map((capability) => (
        <Badge key={capability} variant="outline" className="text-[11px] font-normal">
          {CERTIFICATION_CAPABILITY_LABELS[capability] ?? capability}
        </Badge>
      ))}
    </span>
  );
}

/** La source d'une certification, sans code interne à l'écran. */
export function certificationSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case 'assessment':
      return 'Formation initiale validée';
    case 'legacy':
      return 'Reprise d’activité';
    case 'admin_override':
      return 'Dérogation administrateur';
    default:
      return source || '—';
  }
}

/** Le statut brut d'une certification, en français. */
export function certificationStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'revoked':
      return 'Révoquée';
    case 'expired':
      return 'Expirée';
    default:
      return status || '—';
  }
}

/** Le détail de certification : source, statut, dates, motif de révocation. */
export function CertificationDetail({ row }: { row: TrainingAdminAgentRow }) {
  const certification = row.certification;
  if (!certification) {
    return (
      <p className="text-sm text-muted-foreground">
        Aucune certification enregistrée pour ce compte.
      </p>
    );
  }
  return (
    <dl className="grid gap-1 text-sm sm:grid-cols-2">
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Niveau</dt>
        <dd className="font-medium">
          {certification.level === 'N1' ? 'Formation initiale' : certification.level}
        </dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Source</dt>
        <dd className="font-medium">{certificationSourceLabel(certification.source)}</dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Statut</dt>
        <dd className="font-medium">{certificationStatusLabel(certification.status)}</dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Expire le</dt>
        <dd className="font-medium tabular-nums" data-testid="certification-expiry">
          {certification.expiresAt ? formatDate(certification.expiresAt) : 'Sans expiration'}
        </dd>
      </div>
      <div className="flex justify-between gap-2 sm:col-span-2">
        <dt className="text-muted-foreground">Capacités</dt>
        <dd className="text-right">
          <CapabilityBadges capabilities={certification.capabilities} />
        </dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Délivrée le</dt>
        <dd className="font-medium tabular-nums">{formatDate(certification.issuedAt)}</dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Note</dt>
        <dd className="font-medium tabular-nums">
          {certification.score == null ? '—' : `${certification.score} / 100`}
        </dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Version du contenu</dt>
        <dd className="font-medium">{certification.contentVersion ?? '—'}</dd>
      </div>
      {certification.revokedAt && (
        <div className="flex justify-between gap-2 text-destructive">
          <dt>Révoquée le</dt>
          <dd className="font-medium tabular-nums">{formatDateTime(certification.revokedAt)}</dd>
        </div>
      )}
      {certification.revokeReason && (
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground">Motif de la révocation</dt>
          <dd className="font-medium">{certification.revokeReason}</dd>
        </div>
      )}
    </dl>
  );
}

/* ========================================================================== *
 * RECHERCHE ET FILTRES — BARRE D'OUTILS
 * ========================================================================== */

/** La barre qui permet de retrouver un agent sans parcourir un mur de lignes. */
export function TrainingAgentsToolbar({
  filters,
  onChange,
  resultCount,
  totalCount,
}: {
  filters: TrainingAgentFilters;
  onChange: (next: TrainingAgentFilters) => void;
  resultCount: number;
  totalCount: number;
}) {
  const update = (patch: Partial<TrainingAgentFilters>) =>
    onChange({ ...filters, ...patch });
  const filtered = hasTrainingAgentFilters(filters);

  return (
    <div className="space-y-2" data-testid="training-agent-filters">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Rechercher un agent
          <Input
            type="search"
            value={filters.query}
            onChange={(event) => update({ query: event.target.value })}
            placeholder="Nom ou email"
            aria-label="Rechercher un agent par nom ou email"
            className="min-h-11"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Statut
          <Select
            aria-label="Filtrer les agents par statut de formation"
            value={filters.status}
            onChange={(event) =>
              update({ status: event.target.value as TrainingAgentStatusFilter })
            }
          >
            <option value="all">Tous les statuts</option>
            <option value="a_jour">{TRAINING_AGENT_STATUS_LABELS.a_jour}</option>
            <option value="en_cours">{TRAINING_AGENT_STATUS_LABELS.en_cours}</option>
            <option value="bloque">{TRAINING_AGENT_STATUS_LABELS.bloque}</option>
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Certification
          <Select
            aria-label="Filtrer les agents par état de certification"
            value={filters.certification}
            onChange={(event) =>
              update({
                certification: event.target.value as TrainingCertificationFilter,
              })
            }
          >
            <option value="all">{TRAINING_CERTIFICATION_FILTER_LABELS.all}</option>
            <option value="validee">{TRAINING_CERTIFICATION_FILTER_LABELS.validee}</option>
            <option value="a_valider">{TRAINING_CERTIFICATION_FILTER_LABELS.a_valider}</option>
            <option value="revoquee">{TRAINING_CERTIFICATION_FILTER_LABELS.revoquee}</option>
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Trier par
          <Select
            aria-label="Trier les agents"
            value={filters.sort}
            onChange={(event) => update({ sort: event.target.value as TrainingAgentSort })}
          >
            <option value="name_asc">Nom (A–Z)</option>
            <option value="name_desc">Nom (Z–A)</option>
            <option value="progress_desc">Progression (décroissante)</option>
            <option value="progress_asc">Progression (croissante)</option>
          </Select>
        </label>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p aria-live="polite" data-testid="training-agent-count">
          {resultCount} agent{resultCount > 1 ? 's' : ''} affiché{resultCount > 1 ? 's' : ''}
          {filtered ? ` sur ${totalCount}` : ''}
        </p>
        {filtered && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange(EMPTY_TRAINING_AGENT_FILTERS)}
          >
            <SlidersHorizontal className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Effacer les filtres
          </Button>
        )}
      </div>
    </div>
  );
}

/* ========================================================================== *
 * LIGNES D'AGENT — PRÉSENTATION PARTAGÉE DESKTOP / MOBILE
 * ========================================================================== */

/** La progression d'un agent, lisible d'un coup d'œil. */
export function TrainingAgentProgress({ row }: { row: TrainingAdminAgentRow }) {
  const percent = Math.round(agentProgress(row) * 100);
  return (
    <div className="min-w-[9rem] max-w-[18rem]">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium">
          {row.modulesCompleted} / {row.modulesRequired} leçons
        </span>
        <span className="tabular-nums text-muted-foreground">{percent} %</span>
      </div>
      <div
        className="mt-1 h-2 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={`Progression de ${row.name}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">
        {row.quizzesPassed} / {row.quizzesTotal} exercices ·{' '}
        {row.roleplays.published === 1
          ? '1 mise en situation validée'
          : `${row.roleplays.published} mises en situation validées`}
        {row.roleplays.pending > 0 ? ` · ${row.roleplays.pending} à relire` : ''}
      </p>
    </div>
  );
}

/** Le statut de formation et l'état de certification, sans code N1. */
export function TrainingAgentStatusCell({ row }: { row: TrainingAdminAgentRow }) {
  const status = agentTrainingStatus(row);
  const statusVariant =
    status === 'a_jour' ? 'success' : status === 'en_cours' ? 'warning' : 'destructive';
  const kind = agentN1Kind(row);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant={statusVariant} data-testid={`training-status-${row.userId}`}>
          {TRAINING_AGENT_STATUS_LABELS[status]}
        </Badge>
        <Badge variant={n1BadgeVariant(kind)} data-testid={`n1-kind-${row.userId}`}>
          {n1StatusLabel(kind)}
        </Badge>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Formation :{' '}
        <span className="font-medium text-foreground" data-testid={`n1-status-${row.userId}`}>
          {agentCertificationLabel(row)}
        </span>{' '}
        · {agentCertificationSource(row)}
      </p>
      {row.certification && (
        <p
          className="mt-0.5 text-xs text-muted-foreground"
          data-testid={`certification-expiry-${row.userId}`}
        >
          {row.certification.expiresAt
            ? `Expire le ${formatDate(row.certification.expiresAt)}`
            : 'Sans expiration'}
        </p>
      )}
      {row.certification?.status === 'revoked' && row.certification.revokeReason && (
        <p className="mt-1 max-w-[16rem] text-xs text-destructive">
          {row.certification.revokeReason}
        </p>
      )}
    </div>
  );
}

/**
 * Une seule action primaire par ligne : Certifier quand tout est réuni,
 * sinon Voir. Les autres actions vivent dans le menu.
 *
 * Le menu porte les deux gestes de CONTRÔLE TOTAL :
 *   - « Certifier (dérogation) » : ouvre la N1 à un agent même non éligible ;
 *   - « Retirer la certification » : révoque la dernière N1 active.
 * Les deux demandent un motif et sont audités côté serveur.
 */
export function TrainingAgentActions({
  row,
  expanded,
  onToggle,
  onGrant,
  onGrantPartial,
  onGrantOverride,
  onRevoke,
}: {
  row: TrainingAdminAgentRow;
  expanded: boolean;
  onToggle: (userId: number) => void;
  onGrant: (row: TrainingAdminAgentRow) => void;
  onGrantPartial: (row: TrainingAdminAgentRow) => void;
  /** Dérogation N1 : motif obligatoire, même parcours incomplet. */
  onGrantOverride?: (row: TrainingAdminAgentRow) => void;
  onRevoke: (row: TrainingAdminAgentRow) => void;
}) {
  const canCertify = !row.disabled && !row.certified && row.missing.length === 0;
  const canOverride = !row.disabled;
  const canRevoke = !row.disabled && row.certification?.status === 'active';
  const items: ContextMenuItem[] = [
    {
      id: 'detail',
      label: expanded ? 'Masquer le détail' : 'Voir le détail',
      icon: <Eye className="h-4 w-4" aria-hidden="true" />,
      onSelect: () => onToggle(row.userId),
    },
    {
      id: 'certify',
      label: 'Certifier la formation initiale',
      icon: <UserCheck className="h-4 w-4" aria-hidden="true" />,
      disabled: !canCertify,
      onSelect: () => onGrant(row),
    },
    {
      id: 'override',
      label: 'Certifier (dérogation)',
      icon: <Award className="h-4 w-4" aria-hidden="true" />,
      disabled: !canOverride,
      onSelect: () => onGrantOverride?.(row),
    },
    {
      id: 'capabilities',
      label: 'Certifier avec capacités…',
      icon: <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />,
      disabled: row.disabled,
      onSelect: () => onGrantPartial(row),
    },
    { type: 'separator', id: 'agent-actions-separator' },
    {
      id: 'revoke',
      label: 'Retirer la certification',
      icon: <ShieldOff className="h-4 w-4" aria-hidden="true" />,
      destructive: true,
      disabled: !canRevoke,
      onSelect: () => onRevoke(row),
    },
  ];

  return (
    <div className="flex items-center justify-end gap-1">
      {canCertify ? (
        <Button
          type="button"
          size="sm"
          data-testid={`certify-${row.userId}`}
          onClick={() => onGrant(row)}
        >
          <UserCheck className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Certifier
        </Button>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid={`view-${row.userId}`}
          onClick={() => onToggle(row.userId)}
          aria-expanded={expanded}
        >
          <Eye className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Voir
        </Button>
      )}
      <ContextMenu
        label={`Actions pour ${row.name}`}
        items={items}
        kebabLabel={`Autres actions pour ${row.name}`}
      >
        <span aria-hidden="true" />
      </ContextMenu>
    </div>
  );
}

/** Le détail d'un agent : ce qui manque, la formation, les exercices. */
export function TrainingAgentDetailPanel({
  row,
  renderExpandedFooter,
}: {
  row: TrainingAdminAgentRow;
  renderExpandedFooter?: (row: TrainingAdminAgentRow) => React.ReactNode;
}) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Ce qui manque
        </p>
        <div className="mt-1.5">
          <MissingItems missing={row.missing} />
        </div>
        {row.blockReason && (
          <p className="mt-2 text-xs text-muted-foreground">
            {trainingTermLabel(row.blockReason)}
          </p>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          Dernière activité : <span className="tabular-nums">{formatDateTime(row.lastActivityAt)}</span>
        </p>
      </div>
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Formation initiale
        </p>
        <div className="mt-1.5">
          <CertificationDetail row={row} />
        </div>
        {row.certification?.status === 'active' && (
          <div className="mt-2">
            <CapabilityBadges capabilities={row.capabilities} />
          </div>
        )}
      </div>
      <div className="lg:col-span-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Résultats des exercices
        </p>
        {row.quizzes.length === 0 ? (
          <p className="mt-1.5 text-sm text-muted-foreground">
            Aucun exercice publié dans le catalogue.
          </p>
        ) : (
          <ul className="mt-1.5 grid gap-1 text-sm sm:grid-cols-2">
            {row.quizzes.map((quiz) => (
              <li key={quiz.quizKey} className="flex items-center justify-between gap-2">
                <span className="truncate text-muted-foreground">{quiz.title}</span>
                <span className="tabular-nums">
                  {quiz.bestScore == null ? '—' : `${quiz.bestScore} / ${quiz.passingScore}`}
                  {quiz.passed ? ' ✓' : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {renderExpandedFooter && <div className="lg:col-span-2">{renderExpandedFooter(row)}</div>}
    </div>
  );
}

/** La liste des agents : tableau compact sur desktop, cartes sur mobile. */
export function TrainingAgentsTable({
  rows,
  expandedUserId,
  onToggle,
  onGrant,
  onGrantPartial,
  onGrantOverride,
  onRevoke,
  renderExpandedFooter,
  emptyAction,
}: {
  rows: TrainingAdminAgentRow[];
  expandedUserId: number | null;
  onToggle: (userId: number) => void;
  onGrant: (row: TrainingAdminAgentRow) => void;
  onGrantPartial: (row: TrainingAdminAgentRow) => void;
  /** Dérogation N1 : motif obligatoire, même parcours incomplet. */
  onGrantOverride?: (row: TrainingAdminAgentRow) => void;
  onRevoke: (row: TrainingAdminAgentRow) => void;
  /**
   * Contenu additionnel rendu DANS la ligne dépliée, sous le détail.
   *
   * Les formulaires d'octroi et de révocation doivent apparaître à côté de
   * l'agent concerné, jamais sous le tableau : sinon l'admin remplit un
   * formulaire sans savoir de quelle ligne il parle.
   */
  renderExpandedFooter?: (row: TrainingAdminAgentRow) => React.ReactNode;
  /** Action proposée quand la liste filtrée est vide. */
  emptyAction?: React.ReactNode;
}) {
  if (rows.length === 0) {
    return (
      <EmptyState
        variant="inline"
        icon={Users}
        title="Aucun agent à afficher"
        description="Aucun compte ne correspond à la recherche ou aux filtres actifs."
        action={emptyAction}
      />
    );
  }

  return (
    <>
      <Table
        caption="Avancement de la formation initiale des agents : leçons, exercices, mises en situation et certification."
        density="compact"
        className="text-sm"
        containerClassName="hidden md:block"
        data-testid="training-agents-table"
      >
        <TableHeader className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
          <TableRow>
            <TableHead className="px-3 py-2 font-medium">Agent</TableHead>
            <TableHead className="px-3 py-2 font-medium">Progression</TableHead>
            <TableHead className="px-3 py-2 font-medium">Statut</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">Action</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="divide-y">
          {rows.map((row) => {
            const expanded = expandedUserId === row.userId;
            return (
              <React.Fragment key={row.userId}>
                <TableRow data-testid={`training-agent-row-${row.userId}`}>
                  <TableCell className="px-3 py-2.5">
                    <Link
                      to={`/admin/agents/${row.userId}`}
                      className="font-medium hover:underline"
                    >
                      {row.name}
                    </Link>
                    <p className="text-xs text-muted-foreground">{row.email}</p>
                    {row.disabled && (
                      <Badge variant="destructive" className="mt-1">
                        Compte désactivé
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5">
                    <TrainingAgentProgress row={row} />
                  </TableCell>
                  <TableCell className="px-3 py-2.5">
                    <TrainingAgentStatusCell row={row} />
                  </TableCell>
                  <TableCell className="px-3 py-2.5 text-right">
                    <TrainingAgentActions
                      row={row}
                      expanded={expanded}
                      onToggle={onToggle}
                      onGrant={onGrant}
                      onGrantPartial={onGrantPartial}
                      onGrantOverride={onGrantOverride}
                      onRevoke={onRevoke}
                    />
                  </TableCell>
                </TableRow>
                {expanded && (
                  <TableRow className="bg-muted/30" data-testid={`training-agent-detail-${row.userId}`}>
                    <TableCell colSpan={4} className="px-3 py-4">
                      <TrainingAgentDetailPanel
                        row={row}
                        renderExpandedFooter={renderExpandedFooter}
                      />
                    </TableCell>
                  </TableRow>
                )}
              </React.Fragment>
            );
          })}
        </TableBody>
      </Table>

      <ul className="divide-y divide-border md:hidden" data-testid="training-agents-cards">
        {rows.map((row) => {
          const expanded = expandedUserId === row.userId;
          return (
            <li key={row.userId} className="py-3" data-testid={`training-agent-card-${row.userId}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <Link
                    to={`/admin/agents/${row.userId}`}
                    className="font-medium hover:underline"
                  >
                    {row.name}
                  </Link>
                  <p className="truncate text-xs text-muted-foreground">{row.email}</p>
                  {row.disabled && (
                    <Badge variant="destructive" className="mt-1">
                      Compte désactivé
                    </Badge>
                  )}
                </div>
                <TrainingAgentActions
                  row={row}
                  expanded={expanded}
                  onToggle={onToggle}
                  onGrant={onGrant}
                  onGrantPartial={onGrantPartial}
                  onGrantOverride={onGrantOverride}
                  onRevoke={onRevoke}
                />
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <TrainingAgentProgress row={row} />
                <TrainingAgentStatusCell row={row} />
              </div>
              {expanded && (
                <div className="mt-3 rounded-md bg-muted/30 p-3" data-testid={`training-agent-detail-mobile-${row.userId}`}>
                  <TrainingAgentDetailPanel
                    row={row}
                    renderExpandedFooter={renderExpandedFooter}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** La liste des agents bloqués et la raison de leur blocage. */
export function TrainingBlockedList({
  blockingList,
}: {
  blockingList: TrainingAdminOverview['blockingList'];
}) {
  if (blockingList.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="training-no-blocked">
        Aucun agent bloqué : tous les comptes ont leur formation initiale validée.
      </p>
    );
  }
  return (
    <ul className="space-y-3" data-testid="training-blocked-list">
      {blockingList.map((entry) => (
        <li key={entry.userId} className="rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Link to={`/admin/agents/${entry.userId}`} className="font-medium hover:underline">
              {entry.name}
            </Link>
            <span className="text-xs text-muted-foreground">{entry.email}</span>
          </div>
          <div className="mt-1.5">
            <MissingItems missing={entry.missing} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * LE FORMULAIRE DE RETRAIT — le motif est OBLIGATOIRE.
 *
 * Une révocation sans motif n'est pas opposable : on ne peut plus expliquer
 * plus tard pourquoi l'agent a été bloqué. Le champ est donc marqué
 * obligatoire (5 caractères minimum), le bouton reste désactivé tant qu'il est
 * vide, et le serveur refuse de toute façon (400, `reason_required`).
 */
export function RevokeCertificationForm({
  agentName,
  busy,
  onCancel,
  onConfirm,
}: {
  agentName: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const tooShort = reason.trim().length < 5;
  return (
    <form
      className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
      data-testid="revoke-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (tooShort) return;
        onConfirm(reason.trim());
      }}
    >
      <p className="text-sm font-medium">
        Retirer la certification de {agentName}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Le motif est obligatoire (5 caractères minimum) : il sera conservé avec la
        certification et affiché à l&apos;admin. Le retrait est un veto — l&apos;agent
        reste bloqué jusqu&apos;à une nouvelle certification.
      </p>
      <label className="mt-2 block text-xs font-medium" htmlFor="revoke-reason">
        Motif de la révocation <span aria-hidden="true">*</span>
      </label>
      <Textarea
        id="revoke-reason"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        rows={2}
        required
        minLength={5}
        aria-required="true"
        placeholder="Ex. parcours de formation non validé, réintégration en formation"
        className="mt-1"
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="submit" variant="destructive" size="sm" loading={busy} disabled={tooShort}>
          <ShieldOff className="h-4 w-4" aria-hidden="true" />
          Retirer la certification
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          Annuler
        </Button>
      </div>
    </form>
  );
}

/**
 * LE FORMULAIRE DE CERTIFICATION — complète, partielle ou par dérogation.
 *
 * L'admin choisit explicitement ce que la certification couvre. Le serveur
 * reste juge : `assessment` exige un parcours validé ; `admin_override` est
 * une dérogation qui exige un MOTIF (5 caractères minimum) et reste tracée.
 * Une liste vide est refusée des deux côtés.
 *
 * `mode="admin_override"` verrouille la source : c'est le geste « Certifier
 * (dérogation) », utilisable même quand le parcours n'est pas validé. Le
 * formulaire lui-même est la confirmation : le motif est obligatoire et le
 * bouton reste désactivé tant qu'il manque.
 */
export function GrantCertificationForm({
  agentName,
  initialCapabilities,
  mode = 'choose',
  busy,
  onCancel,
  onConfirm,
}: {
  agentName: string;
  initialCapabilities: CertificationCapability[];
  mode?: 'choose' | 'admin_override';
  busy: boolean;
  onCancel: () => void;
  onConfirm: (input: {
    source: 'assessment' | 'admin_override';
    capabilities: CertificationCapability[];
    reason: string;
  }) => void;
}) {
  const [source, setSource] = useState<'assessment' | 'admin_override'>('admin_override');
  const [reason, setReason] = useState('');
  const [capabilities, setCapabilities] = useState<CertificationCapability[]>(
    initialCapabilities.length > 0 ? initialCapabilities : [...CERTIFICATION_CAPABILITIES],
  );

  const isOverride = source === 'admin_override';
  const reasonTooShort = isOverride && reason.trim().length < 5;
  const blocked = capabilities.length === 0 || reasonTooShort || busy;

  const toggle = (capability: CertificationCapability) => {
    setCapabilities((current) =>
      current.includes(capability)
        ? current.filter((item) => item !== capability)
        : [...current, capability],
    );
  };

  return (
    <form
      className="mt-3 rounded-lg border border-primary/30 bg-primary/5 p-3"
      data-testid={isOverride ? 'override-form' : 'grant-form'}
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked) return;
        onConfirm({ source, capabilities, reason: reason.trim() });
      }}
    >
      <p className="text-sm font-medium">
        {isOverride
          ? `Certifier ${agentName} par dérogation`
          : `Valider la formation initiale de ${agentName}`}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {isOverride
          ? 'La dérogation ouvre la N1 sans parcours validé. Elle est auditée avec son motif et peut être retirée à tout moment.'
          : 'Cochez les capacités réellement couvertes. « Conclure un deal » exige en plus le flag « Droit de conclure » dans la fiche du compte.'}
      </p>

      <div className="mt-3">
        <label className="block text-xs font-medium" htmlFor="grant-source">
          Source
        </label>
        <select
          id="grant-source"
          value={source}
          onChange={(event) => setSource(event.target.value as 'assessment' | 'admin_override')}
          disabled={mode === 'admin_override'}
          className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          <option value="admin_override">Dérogation administrateur (tracée)</option>
          <option value="assessment">Parcours de formation validé</option>
        </select>
      </div>

      {isOverride && (
        <div className="mt-3">
          <label className="block text-xs font-medium" htmlFor="grant-reason">
            Motif de la dérogation <span aria-hidden="true">*</span>
          </label>
          <Textarea
            id="grant-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            rows={2}
            required
            minLength={5}
            aria-required="true"
            placeholder="Ex. pilote terrain, décision de la direction, compétence vérifiée en entretien"
            className="mt-1"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            5 caractères minimum. Ce motif est conservé dans le journal d&apos;audit.
          </p>
        </div>
      )}

      <fieldset className="mt-3">
        <legend className="text-xs font-medium">Capacités couvertes</legend>
        <div className="mt-1 grid gap-1.5 sm:grid-cols-2">
          {CERTIFICATION_CAPABILITIES.map((capability) => (
            <label key={capability} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={capabilities.includes(capability)}
                onChange={() => toggle(capability)}
                className="h-4 w-4 rounded border-input"
              />
              {CERTIFICATION_CAPABILITY_LABELS[capability]}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" loading={busy} disabled={blocked}>
          <UserCheck className="h-4 w-4" aria-hidden="true" />
          {isOverride ? 'Certifier par dérogation' : 'Valider la formation initiale'}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          Annuler
        </Button>
        {capabilities.length === 0 && (
          <p className="text-xs text-destructive">Au moins une capacité est requise.</p>
        )}
      </div>
    </form>
  );
}

/**
 * Actions de relecture EN LOT proposées à la file.
 *
 * Le parent reste propriétaire de l'appel API : la file ne fait que collecter
 * la sélection et les valeurs communes (note, retour), puis délègue.
 */
export interface RoleplayBulkActions {
  onPublish: (ids: number[], input: { score: number; feedback: string }) => void;
  onSendBack: (ids: number[], input: { feedback: string }) => void;
  busy?: boolean;
}

/**
 * LA FILE DE RELECTURE DES JEUX DE RÔLE.
 *
 * L'admin lit la mise en situation et le déroulé de l'agent, puis PUBLIE
 * (avec une note et un retour) ou RENVOIE (avec un retour obligatoire).
 *
 * Publier un jeu de rôle peut déclencher l'auto-délivrance d'une
 * certification `assessment` — mais UNIQUEMENT si le parcours complet est
 * validé : la règle est côté serveur, jamais ici. Comme l'admin ne peut pas
 * savoir à l'avance si ce clic va CERTIFIER l'agent, la publication demande
 * une confirmation nominative (voir `RoleplayPublishConfirmation`).
 *
 * Quand `bulk` est fourni, la file ajoute la sélection multiple et les deux
 * actions de lot (« Publier la sélection », « Rejeter la sélection »).
 */
export function RoleplayReviewQueue({
  roleplays,
  busyId,
  onPublish,
  onSendBack,
  onRetry,
  bulk,
}: {
  roleplays: TrainingRoleplay[];
  busyId: number | null;
  onPublish: (
    roleplay: TrainingRoleplay,
    input: { score: number; feedback: string },
  ) => void;
  onSendBack: (roleplay: TrainingRoleplay, input: { feedback: string }) => void;
  onRetry?: () => void;
  bulk?: RoleplayBulkActions;
}) {
  const [selected, setSelected] = useState<number[]>([]);
  const [bulkScore, setBulkScore] = useState('100');
  const [bulkFeedback, setBulkFeedback] = useState('');

  useEffect(() => {
    setSelected((current) => current.filter((id) => roleplays.some((row) => row.id === id)));
  }, [roleplays]);

  if (roleplays.length === 0) {
    return (
      <div data-testid="training-roleplays-empty">
        <EmptyState
          variant="inline"
          icon={CheckCircle2}
          title="Aucune mise en situation à relire"
          description="Tout est à jour. Les nouvelles mises en situation envoyées par les agents apparaîtront ici."
          action={
            onRetry ? (
              <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Actualiser
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const allSelected = selected.length === roleplays.length;
  const parsedBulkScore = Number(bulkScore);
  const bulkScoreValid =
    bulkScore.trim() !== '' &&
    Number.isFinite(parsedBulkScore) &&
    parsedBulkScore >= 0 &&
    parsedBulkScore <= 100;

  const toggleAll = () => {
    setSelected(allSelected ? [] : roleplays.map((roleplay) => roleplay.id));
  };

  const toggleOne = (id: number) => {
    setSelected((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  };

  return (
    <div className="space-y-3">
      {bulk && (
        <div
          className="rounded-lg border border-border bg-muted/30 p-3"
          data-testid="roleplay-bulk-toolbar"
        >
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleAll}
                aria-label="Sélectionner toutes les mises en situation"
                data-testid="roleplay-select-all"
              />
              Tout sélectionner
            </label>
            <span className="text-sm text-muted-foreground">
              {selected.length} / {roleplays.length} sélectionnée{selected.length > 1 ? 's' : ''}
            </span>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-[8rem_1fr]">
            <div>
              <label className="block text-xs font-medium" htmlFor="roleplay-bulk-score">
                Note commune / 100
              </label>
              <Input
                id="roleplay-bulk-score"
                type="number"
                min={0}
                max={100}
                value={bulkScore}
                onChange={(event) => setBulkScore(event.target.value)}
                className="mt-1"
              />
            </div>
            <div>
              <label className="block text-xs font-medium" htmlFor="roleplay-bulk-feedback">
                Retour commun (obligatoire pour rejeter)
              </label>
              <Textarea
                id="roleplay-bulk-feedback"
                rows={2}
                value={bulkFeedback}
                onChange={(event) => setBulkFeedback(event.target.value)}
                className="mt-1"
                placeholder="Ce qui a bien fonctionné, ce qui doit être repris…"
              />
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="roleplay-bulk-publish"
              loading={bulk.busy}
              disabled={selected.length === 0 || !bulkScoreValid}
              onClick={() =>
                bulk.onPublish(selected, {
                  score: parsedBulkScore,
                  feedback: bulkFeedback.trim(),
                })
              }
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              Publier la sélection
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="roleplay-bulk-send-back"
              loading={bulk.busy}
              disabled={selected.length === 0 || bulkFeedback.trim().length === 0}
              onClick={() => bulk.onSendBack(selected, { feedback: bulkFeedback.trim() })}
            >
              <XCircle className="h-4 w-4" aria-hidden="true" />
              Rejeter la sélection
            </Button>
            {!bulkScoreValid && (
              <p className="self-center text-xs text-muted-foreground">
                Une note entre 0 et 100 est nécessaire pour publier.
              </p>
            )}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Publier peut délivrer la formation initiale des agents dont le parcours est complet.
            Le lot est refusé en entier si une seule mise en situation n’est plus soumise.
          </p>
        </div>
      )}

      <ul className="space-y-3" data-testid="training-roleplay-queue">
        {roleplays.map((roleplay) => (
          <li key={roleplay.id}>
            <RoleplayReviewCard
              roleplay={roleplay}
              busy={busyId === roleplay.id}
              onPublish={onPublish}
              onSendBack={onSendBack}
              selected={bulk ? selected.includes(roleplay.id) : undefined}
              onToggleSelected={bulk ? () => toggleOne(roleplay.id) : undefined}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * CONFIRMATION DE PUBLICATION — parce que publier peut CERTIFIER.
 *
 * Le serveur délivre la N1 automatiquement quand la publication d'un jeu de
 * rôle complète le parcours. Ce n'est pas une formalité : un clic « Publier »
 * peut donc changer le statut de l'agent. On nomme explicitement la personne
 * concernée et on demande une seconde validation.
 */
export function RoleplayPublishConfirmation({
  roleplay,
  busy,
  disabled = false,
  onCancel,
  onConfirm,
}: {
  roleplay: TrainingRoleplay;
  busy: boolean;
  /** Bloque la confirmation si la note n'est plus valide. */
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const agentName = roleplay.agent?.name ?? 'cet agent';
  return (
    <div
      role="alert"
      data-testid={`roleplay-publish-confirm-${roleplay.id}`}
      className="mt-3 rounded-lg border border-warning/50 bg-warning/10 p-3"
    >
      <p className="flex items-start gap-2 text-sm font-medium">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        Confirmer la validation de cette mise en situation ?
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Si le parcours de {agentName} est déjà complet, cette validation délivre automatiquement
        sa formation initiale à {agentName}. Un clic « Valider » peut donc certifier l&apos;agent
        sans autre validation.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          onClick={onConfirm}
          loading={busy}
          disabled={disabled}
        >
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          Confirmer et publier
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          Annuler
        </Button>
      </div>
    </div>
  );
}

/** Une carte de relecture : la situation, le déroulé, la note, le retour. */
export function RoleplayReviewCard({
  roleplay,
  busy,
  onPublish,
  onSendBack,
  selected,
  onToggleSelected,
}: {
  roleplay: TrainingRoleplay;
  busy: boolean;
  onPublish: (
    roleplay: TrainingRoleplay,
    input: { score: number; feedback: string },
  ) => void;
  onSendBack: (roleplay: TrainingRoleplay, input: { feedback: string }) => void;
  /** Sélection multiple : `undefined` = pas de case à cocher. */
  selected?: boolean;
  onToggleSelected?: () => void;
}) {
  const [score, setScore] = useState('');
  const [feedback, setFeedback] = useState('');
  const [confirmingPublish, setConfirmingPublish] = useState(false);
  const parsedScore = Number(score);
  const scoreValid = score.trim() !== '' && Number.isFinite(parsedScore) && parsedScore >= 0 && parsedScore <= 100;
  const feedbackTrimmed = feedback.trim();

  const confirmPublish = () => {
    if (!scoreValid) {
      setConfirmingPublish(false);
      return;
    }
    onPublish(roleplay, { score: parsedScore, feedback: feedbackTrimmed });
  };

  return (
    <div className="rounded-lg border border-border p-4" data-testid={`roleplay-${roleplay.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {onToggleSelected && (
            <input
              type="checkbox"
              checked={selected === true}
              onChange={onToggleSelected}
              aria-label={`Sélectionner la mise en situation de ${roleplay.agent?.name ?? 'cet agent'}`}
              data-testid={`roleplay-select-${roleplay.id}`}
            />
          )}
          <p className="font-medium">
            {roleplay.agent?.name ?? 'Compte supprimé'}
            {roleplay.moduleTitle ? ` · ${roleplay.moduleTitle}` : ''}
          </p>
        </div>
        <p className="text-xs text-muted-foreground">
          Envoyé le {formatDateTime(roleplay.createdAt)}
        </p>
      </div>

      <div className="mt-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Mise en situation
        </p>
        <p className="mt-1 whitespace-pre-wrap text-sm">{roleplay.scenario}</p>
      </div>

      {roleplay.script && (
        <div className="mt-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Déroulé
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm">{roleplay.script}</p>
        </div>
      )}

      <div className="mt-3 grid gap-3 sm:grid-cols-[8rem_1fr]">
        <div>
          <label className="block text-xs font-medium" htmlFor={`score-${roleplay.id}`}>
            Note / 100 <span aria-hidden="true">*</span>
          </label>
          <Input
            id={`score-${roleplay.id}`}
            type="number"
            min={0}
            max={100}
            value={score}
            onChange={(event) => setScore(event.target.value)}
            className="mt-1"
            placeholder="ex. 85"
          />
        </div>
        <div>
          <label className="block text-xs font-medium" htmlFor={`feedback-${roleplay.id}`}>
            Retour écrit <span aria-hidden="true">*</span>
          </label>
          <Textarea
            id={`feedback-${roleplay.id}`}
            rows={3}
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder="Ce qui a bien fonctionné, ce qui doit être repris"
            className="mt-1"
          />
        </div>
      </div>

      {confirmingPublish ? (
        <RoleplayPublishConfirmation
          roleplay={roleplay}
          busy={busy}
          disabled={!scoreValid}
          onCancel={() => setConfirmingPublish(false)}
          onConfirm={confirmPublish}
        />
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            data-testid={`publish-roleplay-${roleplay.id}`}
            onClick={() => setConfirmingPublish(true)}
            loading={busy}
            disabled={!scoreValid}
          >
            <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            Valider
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => onSendBack(roleplay, { feedback: feedbackTrimmed })}
            disabled={feedbackTrimmed.length === 0 || busy}
          >
            Renvoyer à l&apos;agent
          </Button>
          {!scoreValid && (
            <p className="self-center text-xs text-muted-foreground">
              Une note entre 0 et 100 est nécessaire pour publier.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/* ========================================================================== *
 * LE CONTENEUR
 * ========================================================================== */

/** Un refus du serveur, avec la liste de ce qui manque quand il la donne. */
export interface CertificationRefusal {
  userId: number;
  message: string;
  missing: TrainingMissingItem[];
}

/**
 * Traduit une erreur d'API en refus lisible.
 *
 * Le refus d'un accord (`409 rules_not_met`) porte la liste de ce qui manque
 * dans `details.missing` : c'est exactement ce que l'admin doit montrer.
 */
export function refusalFrom(error: unknown, userId: number): CertificationRefusal {
  if (error instanceof ApiError) {
    const details = error.payload?.details as { missing?: TrainingMissingItem[] } | undefined;
    const missing = Array.isArray(details?.missing) ? details!.missing! : [];
    return { userId, message: error.message, missing };
  }
  return {
    userId,
    message: error instanceof Error ? error.message : 'Erreur inattendue.',
    missing: [],
  };
}

/**
 * Console historique de certification N1.
 *
 * Elle reste accessible dans un onglet secondaire : la console principale est
 * désormais la revue/publication V2. Les deux écrans lisent le serveur et ne
 * recalculent aucun chiffre.
 */
function LegacyN1Console() {
  const { isAdmin } = useAuth();
  const { toast } = useToast();

  const [overview, setOverview] = useState<TrainingAdminOverview | null>(null);
  const [roleplays, setRoleplays] = useState<TrainingRoleplay[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedUserId, setExpandedUserId] = useState<number | null>(null);
  const [revokeUserId, setRevokeUserId] = useState<number | null>(null);
  const [grantUserId, setGrantUserId] = useState<number | null>(null);
  const [overrideUserId, setOverrideUserId] = useState<number | null>(null);
  const [busyAgentId, setBusyAgentId] = useState<number | null>(null);
  const [busyRoleplayId, setBusyRoleplayId] = useState<number | null>(null);
  const [bulkRoleplayBusy, setBulkRoleplayBusy] = useState(false);
  const [refusal, setRefusal] = useState<CertificationRefusal | null>(null);
  const [filters, setFilters] = useState<TrainingAgentFilters>(EMPTY_TRAINING_AGENT_FILTERS);
  const [revokeConfirmUser, setRevokeConfirmUser] = useState<TrainingAdminAgentRow | null>(null);
  const [overrideConfirmUser, setOverrideConfirmUser] = useState<TrainingAdminAgentRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [overviewResult, queue] = await Promise.all([
        api.adminTraining.overview(),
        api.adminTraining.roleplays({ status: 'submitted' }),
      ]);
      setOverview(overviewResult);
      setRoleplays(queue.roleplays);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur inconnue');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleRow = useCallback((userId: number) => {
    setExpandedUserId((current) => (current === userId ? null : userId));
    setRevokeUserId(null);
    setGrantUserId(null);
    setOverrideUserId(null);
    setRefusal(null);
  }, []);

  const grant = useCallback(
    async (row: TrainingAdminAgentRow) => {
      setBusyAgentId(row.userId);
      setRefusal(null);
      try {
        const result = await api.adminTraining.grantCertification({
          userId: row.userId,
          source: 'assessment',
        });
        toast(
          result.canCall
            ? `Formation initiale validée pour ${row.name} : l’agent peut appeler.`
            : `Formation initiale validée pour ${row.name}.`,
          'success',
        );
        setGrantUserId(null);
        setOverrideUserId(null);
        await load();
      } catch (err) {
        const detail = refusalFrom(err, row.userId);
        setRefusal(detail);
        toast('Certification refusée : le parcours n’est pas validé.', 'error');
      } finally {
        setBusyAgentId(null);
      }
    },
    [load, toast],
  );

  /**
   * Accorder une certification avec un périmètre explicite.
   *
   * Le formulaire peut envoyer les quatre capacités (complète) ou un sous-
   * ensemble (partielle). Le serveur audite la décision et refuse une liste
   * vide ; l'UI ne fait que rendre le choix lisible.
   */
  const grantWithCapabilities = useCallback(
    async (
      row: TrainingAdminAgentRow,
      input: {
        source: 'assessment' | 'admin_override';
        capabilities: CertificationCapability[];
        reason: string;
      },
    ) => {
      setBusyAgentId(row.userId);
      setRefusal(null);
      try {
        const result = await api.adminTraining.grantCertification({
          userId: row.userId,
          source: input.source,
          reason: input.source === 'admin_override' ? input.reason : undefined,
          capabilities: input.capabilities,
        });
        const complete = input.capabilities.length === CERTIFICATION_CAPABILITIES.length;
        if (input.source === 'admin_override') {
          toast(
            result.canCall
              ? `Dérogation accordée à ${row.name} : l’agent peut appeler.`
              : `Dérogation accordée à ${row.name}, mais le droit d’appeler reste fermé (capacités insuffisantes).`,
            'success',
          );
        } else {
          toast(
            complete
              ? `Certification complète accordée à ${row.name}`
              : `Certification partielle accordée à ${row.name}`,
            'success',
          );
        }
        setGrantUserId(null);
        setOverrideUserId(null);
        await load();
      } catch (err) {
        const detail = refusalFrom(err, row.userId);
        setRefusal(detail);
        toast(detail.message, 'error');
      } finally {
        setBusyAgentId(null);
      }
    },
    [load, toast],
  );

  const revoke = useCallback(
    async (row: TrainingAdminAgentRow, reason: string) => {
      setBusyAgentId(row.userId);
      try {
        const result = await api.adminTraining.revokeCertification({ userId: row.userId, reason });
        toast(
          result.canCall
            ? `Certification de ${row.name} retirée.`
            : `Certification de ${row.name} retirée : l’appel est bloqué immédiatement.`,
          'success',
        );
        setRevokeUserId(null);
        await load();
      } catch (err) {
        const detail = refusalFrom(err, row.userId);
        setRefusal(detail);
        toast(detail.message, 'error');
      } finally {
        setBusyAgentId(null);
      }
    },
    [load, toast],
  );

  const publishRoleplay = useCallback(
    async (
      roleplay: TrainingRoleplay,
      input: { score: number; feedback: string },
    ) => {
      setBusyRoleplayId(roleplay.id);
      try {
        await api.adminTraining.reviewRoleplay(roleplay.id, {
          action: 'publish',
          score: input.score,
          feedback: input.feedback || null,
        });
        toast('Mise en situation validée', 'success');
        await load();
      } catch (err) {
        const detail = refusalFrom(err, roleplay.id);
        toast(detail.message, 'error');
      } finally {
        setBusyRoleplayId(null);
      }
    },
    [load, toast],
  );

  const sendBackRoleplay = useCallback(
    async (roleplay: TrainingRoleplay, input: { feedback: string }) => {
      setBusyRoleplayId(roleplay.id);
      try {
        await api.adminTraining.reviewRoleplay(roleplay.id, {
          action: 'send_back',
          feedback: input.feedback,
          // `draft` : la mise en situation SORT de la file (`submitted`). Le
          // serveur refuse tout autre statut, précisément pour que ce bouton
          // renvoie réellement quelque chose à l'agent.
          status: 'draft',
        });
        toast('Mise en situation renvoyée à l’agent', 'success');
        await load();
      } catch (err) {
        const detail = refusalFrom(err, roleplay.id);
        toast(detail.message, 'error');
      } finally {
        setBusyRoleplayId(null);
      }
    },
    [load, toast],
  );

  const bulkPublishRoleplays = useCallback(
    async (ids: number[], input: { score: number; feedback: string }) => {
      setBulkRoleplayBusy(true);
      try {
        const result = await api.adminTraining.bulkReviewRoleplays({
          action: 'publish',
          ids,
          score: input.score,
          feedback: input.feedback || null,
        });
        toast(
          `${result.reviewed.length} mise${result.reviewed.length > 1 ? 's' : ''} en situation publiée${result.reviewed.length > 1 ? 's' : ''}`,
          'success',
        );
        await load();
      } catch (err) {
        const detail = refusalFrom(err, ids[0] ?? 0);
        toast(detail.message, 'error');
      } finally {
        setBulkRoleplayBusy(false);
      }
    },
    [load, toast],
  );

  const bulkSendBackRoleplays = useCallback(
    async (ids: number[], input: { feedback: string }) => {
      setBulkRoleplayBusy(true);
      try {
        const result = await api.adminTraining.bulkReviewRoleplays({
          action: 'send_back',
          ids,
          feedback: input.feedback,
        });
        toast(
          `${result.reviewed.length} mise${result.reviewed.length > 1 ? 's' : ''} en situation rejetée${result.reviewed.length > 1 ? 's' : ''}`,
          'success',
        );
        await load();
      } catch (err) {
        const detail = refusalFrom(err, ids[0] ?? 0);
        toast(detail.message, 'error');
      } finally {
        setBulkRoleplayBusy(false);
      }
    },
    [load, toast],
  );

  const visibleAgents = useMemo(
    () => filterTrainingAgents(overview?.agents ?? [], filters),
    [overview, filters],
  );
  const filtersActive = hasTrainingAgentFilters(filters);

  if (!isAdmin) {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="training-n1-console">
      <PageHeader
        title="Formation initiale"
        subtitle={
          <>
            Qui a terminé sa formation, qui est bloqué et pour quoi, et ce qui attend encore une
            relecture. Les chiffres viennent du serveur : rien n&apos;est recompté ici.
          </>
        }
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Actualiser
          </Button>
        }
      />

      {loading && !overview && <TrainingConsoleSkeleton />}
      {error && !overview && (
        <ErrorState
          title="Formation indisponible"
          description={error}
          onRetry={() => void load()}
        />
      )}

      {refusal && (
        <div
          role="alert"
          data-testid="certification-refusal"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-3"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {refusal.message}
          </p>
          {refusal.missing.length > 0 && (
            <div className="mt-2">
              <MissingItems missing={refusal.missing} />
            </div>
          )}
        </div>
      )}

      {overview && (
        <>
          <TrainingGlobalHeader overview={overview} />

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <Users className="h-4 w-4 text-primary" aria-hidden="true" />
                Agents
              </CardTitle>
              <CardDescription>
                Tous les comptes agent, y compris désactivés et non éligibles. Cherchez par nom
                ou email, puis certifiez par dérogation ou retirez la certification : le motif
                est obligatoire et chaque geste est audité.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <TrainingAgentsToolbar
                filters={filters}
                onChange={setFilters}
                resultCount={visibleAgents.length}
                totalCount={overview.agents.length}
              />
              <TrainingAgentsTable
                rows={visibleAgents}
                expandedUserId={expandedUserId}
                onToggle={toggleRow}
                onGrant={(row) => void grant(row)}
                onGrantPartial={(row) => {
                  setExpandedUserId(row.userId);
                  setGrantUserId(row.userId);
                  setOverrideUserId(null);
                  setRevokeUserId(null);
                  setRefusal(null);
                }}
                onGrantOverride={(row) => setOverrideConfirmUser(row)}
                onRevoke={(row) => setRevokeConfirmUser(row)}
                emptyAction={
                  filtersActive ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setFilters(EMPTY_TRAINING_AGENT_FILTERS)}
                    >
                      Effacer les filtres
                    </Button>
                  ) : (
                    <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
                      <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                      Actualiser
                    </Button>
                  )
                }
                renderExpandedFooter={(row) => {
                  if (overrideUserId === row.userId) {
                    return (
                      <GrantCertificationForm
                        agentName={row.name}
                        initialCapabilities={row.capabilities}
                        mode="admin_override"
                        busy={busyAgentId === row.userId}
                        onCancel={() => setOverrideUserId(null)}
                        onConfirm={(input) => void grantWithCapabilities(row, input)}
                      />
                    );
                  }
                  if (grantUserId === row.userId) {
                    return (
                      <GrantCertificationForm
                        agentName={row.name}
                        initialCapabilities={row.capabilities}
                        busy={busyAgentId === row.userId}
                        onCancel={() => setGrantUserId(null)}
                        onConfirm={(input) => void grantWithCapabilities(row, input)}
                      />
                    );
                  }
                  if (revokeUserId === row.userId) {
                    return (
                      <RevokeCertificationForm
                        agentName={row.name}
                        busy={busyAgentId === row.userId}
                        onCancel={() => setRevokeUserId(null)}
                        onConfirm={(reason) => void revoke(row, reason)}
                      />
                    );
                  }
                  return null;
                }}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <XCircle className="h-4 w-4 text-destructive" aria-hidden="true" />
                Agents bloqués
              </CardTitle>
              <CardDescription>
                Ces agents ne peuvent pas encore phoner. La liste dit exactement ce qui manque.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <TrainingBlockedList blockingList={overview.blockingList} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <ClipboardCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                Mises en situation à relire
              </CardTitle>
              <CardDescription>
                Valider peut délivrer la formation initiale : une confirmation nominative est
                demandée. Renvoyer remet la mise en situation en brouillon et la retire de la
                file. Chaque relecture est auditée.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <RoleplayReviewQueue
                roleplays={roleplays}
                busyId={busyRoleplayId}
                onPublish={(roleplay, input) => void publishRoleplay(roleplay, input)}
                onSendBack={(roleplay, input) => void sendBackRoleplay(roleplay, input)}
                onRetry={() => void load()}
                bulk={{
                  busy: bulkRoleplayBusy,
                  onPublish: (ids, input) => void bulkPublishRoleplays(ids, input),
                  onSendBack: (ids, input) => void bulkSendBackRoleplays(ids, input),
                }}
              />
            </CardContent>
          </Card>

          <p className="px-1 text-xs text-muted-foreground">
            Formation initiale · contenu {overview.contentVersion} · état calculé le{' '}
            {formatDateTime(overview.generatedAt)}.
          </p>
        </>
      )}

      <ConfirmDialog
        open={overrideConfirmUser !== null}
        title={`Certifier ${overrideConfirmUser?.name ?? 'cet agent'} par dérogation ?`}
        description="La dérogation accorde la N1 sans parcours de formation validé : l’agent pourra appeler immédiatement. Elle est auditée avec son motif et peut être retirée à tout moment. Un motif vous sera demandé à l’étape suivante."
        confirmLabel="Continuer"
        onClose={() => setOverrideConfirmUser(null)}
        onConfirm={() => {
          if (!overrideConfirmUser) return;
          setExpandedUserId(overrideConfirmUser.userId);
          setOverrideUserId(overrideConfirmUser.userId);
          setGrantUserId(null);
          setRevokeUserId(null);
          setRefusal(null);
          setOverrideConfirmUser(null);
        }}
      />

      <ConfirmDialog
        open={revokeConfirmUser !== null}
        title={`Retirer la certification de ${revokeConfirmUser?.name ?? 'cet agent'} ?`}
        description="Le retrait est immédiat : l’agent ne pourra plus travailler tant qu’une nouvelle certification n’aura pas été accordée. Un motif vous sera demandé à l’étape suivante."
        confirmLabel="Continuer"
        destructive
        onClose={() => setRevokeConfirmUser(null)}
        onConfirm={() => {
          if (!revokeConfirmUser) return;
          setExpandedUserId(revokeConfirmUser.userId);
          setRevokeUserId(revokeConfirmUser.userId);
          setGrantUserId(null);
          setOverrideUserId(null);
          setRefusal(null);
          setRevokeConfirmUser(null);
        }}
      />
    </div>
  );
}

/* ========================================================================== *
 * CONSOLE PRINCIPALE — REVUE ET PUBLICATION V2
 * ========================================================================== */

/**
 * `/admin/formation` — trois sections ADRESSABLES.
 *
 *   - `?section=revue` (défaut) : la file de revue et la notation ;
 *   - `?section=programmes` : les programmes, publications et marchés ;
 *   - `?section=certification` : qui a validé sa formation initiale.
 *
 * Le paramètre vit dans l'URL : F5, Retour et partage retrouvent la même
 * section. Une valeur inconnue retombe sur `revue`.
 */
export function AdminTrainingPage() {
  const { isAdmin } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const section = readTrainingSection(searchParams);
  const selectSection = (next: TrainingSection) =>
    setSearchParams((previous) => {
      const nextParams = new URLSearchParams(previous);
      nextParams.set(TRAINING_SECTION_PARAM, next);
      return nextParams;
    });

  if (!isAdmin) {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="admin-training">
      <ScreenTabs
        idPrefix="training"
        ariaLabel="Sections de la formation"
        tabs={[
          { id: 'revue', label: 'Revue', icon: ClipboardCheck },
          { id: 'programmes', label: 'Programmes', icon: GraduationCap },
          { id: 'certification', label: 'Certification', icon: Award },
        ]}
        value={section}
        onChange={selectSection}
      />

      <TabPanel idPrefix="training" tab="revue" active={section === 'revue'}>
        <TrainingReviewConsole focus="revue" />
      </TabPanel>
      <TabPanel idPrefix="training" tab="programmes" active={section === 'programmes'}>
        <TrainingReviewConsole focus="programmes" />
      </TabPanel>
      <TabPanel idPrefix="training" tab="certification" active={section === 'certification'}>
        <LegacyN1Console />
      </TabPanel>
    </div>
  );
}
