import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  GraduationCap,
  RefreshCw,
  ShieldOff,
  UserCheck,
  Users,
  XCircle,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Textarea } from '../components/ui/textarea';
import { useToast } from '../components/ui/toast';
import { useAuth } from '../lib/auth';
import { TrainingReviewConsole } from '../components/admin/TrainingReviewConsole';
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
    (row) => !row.certified && row.modulesCompleted > 0,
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
        label="Jeux de rôle à relire"
        value={overview.global.pendingRoleplays}
        hint={`${overview.global.revokedCertifications} certification${overview.global.revokedCertifications > 1 ? 's' : ''} révoquée${overview.global.revokedCertifications > 1 ? 's' : ''}`}
        icon={GraduationCap}
      />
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
          <span>{item.label}</span>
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
        <dd className="font-medium">{certification.level}</dd>
      </div>
      <div className="flex justify-between gap-2">
        <dt className="text-muted-foreground">Source</dt>
        <dd className="font-medium">{certification.source}</dd>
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

/** Le tableau des agents : une ligne par commercial. */
export function TrainingAgentsTable({
  rows,
  expandedUserId,
  onToggle,
  onGrant,
  onGrantPartial,
  onRevoke,
  renderExpandedFooter,
}: {
  rows: TrainingAdminAgentRow[];
  expandedUserId: number | null;
  onToggle: (userId: number) => void;
  onGrant: (row: TrainingAdminAgentRow) => void;
  onGrantPartial: (row: TrainingAdminAgentRow) => void;
  onRevoke: (row: TrainingAdminAgentRow) => void;
  /**
   * Contenu additionnel rendu DANS la ligne dépliée, sous les boutons.
   *
   * Les formulaires d'octroi et de révocation doivent apparaître à côté de
   * l'agent concerné, jamais sous le tableau : sinon l'admin remplit un
   * formulaire sans savoir de quelle ligne il parle.
   */
  renderExpandedFooter?: (row: TrainingAdminAgentRow) => React.ReactNode;
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">Aucun agent à afficher.</p>;
  }
  return (
    <Table
      caption="Avancement de la formation des agents, avec modules, quiz, jeux de rôle, certification N1 et dernière activité."
      density="compact"
      className="text-sm"
      data-testid="training-agents-table"
    >
      <TableHeader className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
        <TableRow>
          <TableHead className="px-3 py-2 font-medium">Agent</TableHead>
          <TableHead className="px-3 py-2 font-medium">Modules</TableHead>
          <TableHead className="px-3 py-2 font-medium">Quiz</TableHead>
          <TableHead className="px-3 py-2 font-medium">Jeux de rôle</TableHead>
          <TableHead className="px-3 py-2 font-medium">Certification</TableHead>
          <TableHead className="px-3 py-2 font-medium">Dernière activité</TableHead>
          <TableHead className="px-3 py-2 font-medium">
            <span className="sr-only">Détail</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="divide-y">
          {rows.map((row) => {
            const kind = agentN1Kind(row);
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
                      <Badge variant="destructive" className="mt-1">Compte désactivé</Badge>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 tabular-nums">
                    {row.modulesCompleted} / {row.modulesRequired}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 tabular-nums">
                    {row.quizzesPassed} / {row.quizzesTotal}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 tabular-nums">
                    {row.roleplays.published} publiés
                    {row.roleplays.pending > 0 && (
                      <span className="ml-1 text-warning">· {row.roleplays.pending} à relire</span>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5">
                    <Badge variant={n1BadgeVariant(kind)} data-testid={`n1-status-${row.userId}`}>
                      {n1StatusLabel(kind)}
                    </Badge>
                    {row.certification?.status === 'active' && (
                      <div className="mt-1 max-w-[18rem]">
                        <CapabilityBadges capabilities={row.capabilities} />
                      </div>
                    )}
                    {row.certification?.status === 'revoked' && row.certification.revokeReason && (
                      <p className="mt-1 max-w-[16rem] text-xs text-destructive">
                        {row.certification.revokeReason}
                      </p>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 tabular-nums text-muted-foreground">
                    {formatDateTime(row.lastActivityAt)}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => onToggle(row.userId)}
                      aria-expanded={expanded}
                      aria-label={`Détail de ${row.name}`}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                    >
                      {expanded ? (
                        <ChevronDown className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </TableCell>
                </TableRow>
                {expanded && (
                  <TableRow className="bg-muted/30" data-testid={`training-agent-detail-${row.userId}`}>
                    <TableCell colSpan={7} className="px-3 py-4">
                      <div className="grid gap-4 lg:grid-cols-2">
                        <div>
                          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            Ce qui manque
                          </p>
                          <div className="mt-1.5">
                            <MissingItems missing={row.missing} />
                          </div>
                          {row.blockReason && (
                            <p className="mt-2 text-xs text-muted-foreground">{row.blockReason}</p>
                          )}
                        </div>
                        <div>
                          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            Certification
                          </p>
                          <div className="mt-1.5">
                            <CertificationDetail row={row} />
                          </div>
                        </div>
                        <div className="lg:col-span-2">
                          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            Notes de quiz
                          </p>
                          {row.quizzes.length === 0 ? (
                            <p className="mt-1.5 text-sm text-muted-foreground">
                              Aucun quiz publié dans le catalogue.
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
                        <div className="flex flex-wrap gap-2 lg:col-span-2">
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid={`certify-${row.userId}`}
                            onClick={() => onGrant(row)}
                            disabled={row.fullyCertified || row.missing.length > 0}
                            title={
                              row.missing.length > 0
                                ? `Certification impossible : ${row.missing.length} étape${row.missing.length > 1 ? 's' : ''} manque${row.missing.length > 1 ? 'nt' : ''} encore.`
                                : undefined
                            }
                          >
                            <UserCheck className="h-4 w-4" aria-hidden="true" />
                            Certifier (parcours validé)
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => onGrantPartial(row)}
                          >
                            <Award className="h-4 w-4" aria-hidden="true" />
                            Capacités / dérogation
                          </Button>
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => onRevoke(row)}
                            disabled={row.certification?.status !== 'active'}
                          >
                            <ShieldOff className="h-4 w-4" aria-hidden="true" />
                            Révoquer
                          </Button>
                          {row.missing.length > 0 && (
                            <p className="self-center text-xs text-muted-foreground">
                              La certification constate un parcours validé : complétez d&apos;abord
                              les étapes manquantes.
                            </p>
                          )}
                        </div>
                        {renderExpandedFooter && (
                          <div className="lg:col-span-2">{renderExpandedFooter(row)}</div>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </React.Fragment>
            );
          })}
      </TableBody>
    </Table>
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
        Aucun agent bloqué : tous les comptes ont leur certification.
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
 * LE FORMULAIRE DE RÉVOCATION — le motif est OBLIGATOIRE.
 *
 * Une révocation sans motif n'est pas opposable : on ne peut plus expliquer
 * plus tard pourquoi l'agent a été bloqué. Le champ est donc marqué
 * obligatoire, le bouton reste désactivé tant qu'il est vide, et le serveur
 * refuse de toute façon (400, `reason_required`).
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
  const tooShort = reason.trim().length < 3;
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
        Révoquer la certification de {agentName}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Le motif est obligatoire : il sera conservé avec la certification et affiché à l&apos;admin.
        La révocation est un veto — l&apos;agent reste bloqué jusqu&apos;à une nouvelle certification.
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
        aria-required="true"
        placeholder="Ex. parcours de formation non validé, réintégration en formation"
        className="mt-1"
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="submit" variant="destructive" size="sm" loading={busy} disabled={tooShort}>
          <ShieldOff className="h-4 w-4" aria-hidden="true" />
          Révoquer la certification
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          Annuler
        </Button>
      </div>
    </form>
  );
}

/**
 * LE FORMULAIRE DE CAPACITÉS — certification complète ou partielle.
 *
 * L'admin choisit explicitement ce que la certification couvre. Le serveur
 * reste juge : `assessment` exige un parcours validé ; `admin_override` est
 * une dérogation tracée. Une liste vide est refusée des deux côtés.
 */
export function GrantCertificationForm({
  agentName,
  initialCapabilities,
  busy,
  onCancel,
  onConfirm,
}: {
  agentName: string;
  initialCapabilities: CertificationCapability[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: (input: {
    source: 'assessment' | 'admin_override';
    capabilities: CertificationCapability[];
  }) => void;
}) {
  const [source, setSource] = useState<'assessment' | 'admin_override'>('admin_override');
  const [capabilities, setCapabilities] = useState<CertificationCapability[]>(
    initialCapabilities.length > 0 ? initialCapabilities : [...CERTIFICATION_CAPABILITIES],
  );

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
      data-testid="grant-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (capabilities.length === 0 || busy) return;
        onConfirm({ source, capabilities });
      }}
    >
      <p className="text-sm font-medium">Accorder une certification à {agentName}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        Cochez les capacités réellement couvertes. « Conclure un deal » exige en plus le flag
        « Droit de conclure » dans la fiche du compte.
      </p>

      <div className="mt-3">
        <label className="block text-xs font-medium" htmlFor="grant-source">
          Source
        </label>
        <select
          id="grant-source"
          value={source}
          onChange={(event) => setSource(event.target.value as 'assessment' | 'admin_override')}
          className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="admin_override">Dérogation administrateur (tracée)</option>
          <option value="assessment">Parcours de formation validé</option>
        </select>
      </div>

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
        <Button type="submit" size="sm" loading={busy} disabled={capabilities.length === 0}>
          <UserCheck className="h-4 w-4" aria-hidden="true" />
          Accorder la certification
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
 */
export function RoleplayReviewQueue({
  roleplays,
  busyId,
  onPublish,
  onSendBack,
}: {
  roleplays: TrainingRoleplay[];
  busyId: number | null;
  onPublish: (
    roleplay: TrainingRoleplay,
    input: { score: number; feedback: string },
  ) => void;
  onSendBack: (roleplay: TrainingRoleplay, input: { feedback: string }) => void;
}) {
  if (roleplays.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="training-roleplays-empty">
        Aucun jeu de rôle en attente de relecture.
      </p>
    );
  }
  return (
    <ul className="space-y-3" data-testid="training-roleplay-queue">
      {roleplays.map((roleplay) => (
        <li key={roleplay.id}>
          <RoleplayReviewCard
            roleplay={roleplay}
            busy={busyId === roleplay.id}
            onPublish={onPublish}
            onSendBack={onSendBack}
          />
        </li>
      ))}
    </ul>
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
        Confirmer la publication de ce jeu de rôle ?
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Si le parcours de {agentName} est déjà complet, cette publication délivre automatiquement
        la certification N1 à {agentName}. Un clic « Publier » peut donc certifier l&apos;agent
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
}: {
  roleplay: TrainingRoleplay;
  busy: boolean;
  onPublish: (
    roleplay: TrainingRoleplay,
    input: { score: number; feedback: string },
  ) => void;
  onSendBack: (roleplay: TrainingRoleplay, input: { feedback: string }) => void;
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
        <p className="font-medium">
          {roleplay.agent?.name ?? 'Compte supprimé'}
          {roleplay.moduleTitle ? ` · ${roleplay.moduleTitle}` : ''}
        </p>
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
            Publier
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
  const [busyAgentId, setBusyAgentId] = useState<number | null>(null);
  const [busyRoleplayId, setBusyRoleplayId] = useState<number | null>(null);
  const [refusal, setRefusal] = useState<CertificationRefusal | null>(null);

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
    setRefusal(null);
  }, []);

  const grant = useCallback(
    async (row: TrainingAdminAgentRow) => {
      setBusyAgentId(row.userId);
      setRefusal(null);
      try {
        await api.adminTraining.grantCertification({
          userId: row.userId,
          source: 'assessment',
        });
        toast(`Certification N1 accordée à ${row.name}`, 'success');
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
      input: { source: 'assessment' | 'admin_override'; capabilities: CertificationCapability[] },
    ) => {
      setBusyAgentId(row.userId);
      setRefusal(null);
      try {
        await api.adminTraining.grantCertification({
          userId: row.userId,
          source: input.source,
          capabilities: input.capabilities,
        });
        const complete = input.capabilities.length === CERTIFICATION_CAPABILITIES.length;
        toast(
          complete
            ? `Certification complète accordée à ${row.name}`
            : `Certification partielle accordée à ${row.name}`,
          'success',
        );
        setGrantUserId(null);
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
        await api.adminTraining.revokeCertification({ userId: row.userId, reason });
        toast(`Certification de ${row.name} révoquée`, 'success');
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
        toast('Jeu de rôle publié', 'success');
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
          // `draft` : le jeu de rôle SORT de la file (`submitted`). Le serveur
          // refuse tout autre statut, précisément pour que ce bouton renvoie
          // réellement quelque chose à l'agent.
          status: 'draft',
        });
        toast('Jeu de rôle renvoyé à l’agent', 'success');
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
        title="Formation — certification N1"
        subtitle={
          <>
            Qui a fini sa formation, qui est bloqué et pour quoi, et ce qui attend encore une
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

      {loading && !overview && <p className="text-sm text-muted-foreground">Chargement de la console…</p>}
      {error && !overview && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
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
                Un clic sur le nom ouvre la supervision en lecture seule de l&apos;agent.
                Le détail d&apos;une ligne dit ce qui manque et d&apos;où vient la certification.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <TrainingAgentsTable
                rows={overview.agents}
                expandedUserId={expandedUserId}
                onToggle={toggleRow}
                onGrant={(row) => void grant(row)}
                onGrantPartial={(row) => {
                  setExpandedUserId(row.userId);
                  setGrantUserId(row.userId);
                  setRevokeUserId(null);
                  setRefusal(null);
                }}
                onRevoke={(row) => {
                  setExpandedUserId(row.userId);
                  setRevokeUserId(row.userId);
                  setGrantUserId(null);
                  setRefusal(null);
                }}
                renderExpandedFooter={(row) => {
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
                Jeux de rôle à relire
              </CardTitle>
              <CardDescription>
                Publier peut délivrer la certification N1 : une confirmation nominative est demandée.
                Renvoyer remet le jeu de rôle en brouillon et le retire de la file. Chaque relecture est auditée.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <RoleplayReviewQueue
                roleplays={roleplays}
                busyId={busyRoleplayId}
                onPublish={(roleplay, input) => void publishRoleplay(roleplay, input)}
                onSendBack={(roleplay, input) => void sendBackRoleplay(roleplay, input)}
              />
            </CardContent>
          </Card>

          <p className="px-1 text-xs text-muted-foreground">
            Parcours évalué : {overview.level} · contenu {overview.contentVersion} · état calculé le{' '}
            {formatDateTime(overview.generatedAt)}.
          </p>
        </>
      )}
    </div>
  );
}

/* ========================================================================== *
 * CONSOLE PRINCIPALE — REVUE ET PUBLICATION V2
 * ========================================================================== */

/**
 * `/admin/formation` s'ouvre désormais sur la revue et la publication du pack
 * V2. La certification N1 reste consultable dans le second onglet : elle
 * répond à une autre question (« qui peut travailler ? ») et ne doit pas
 * disparaître de la console d'encadrement.
 */
export function AdminTrainingPage() {
  const { isAdmin } = useAuth();
  const [section, setSection] = useState<'review' | 'n1'>('review');

  if (!isAdmin) {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="admin-training">
      <nav
        aria-label="Sections de la console de formation"
        className="flex flex-wrap gap-1 rounded-lg border border-border p-1"
      >
        <button
          type="button"
          aria-pressed={section === 'review'}
          onClick={() => setSection('review')}
          className={`rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            section === 'review'
              ? 'bg-primary text-primary-foreground'
              : 'text-muted-foreground hover:bg-accent/60'
          }`}
        >
          Revue et publication
        </button>
        <button
          type="button"
          aria-pressed={section === 'n1'}
          onClick={() => setSection('n1')}
          className={`rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            section === 'n1'
              ? 'bg-primary text-primary-foreground'
              : 'text-muted-foreground hover:bg-accent/60'
          }`}
        >
          Certification N1
        </button>
      </nav>

      {section === 'review' ? <TrainingReviewConsole /> : <LegacyN1Console />}
    </div>
  );
}
