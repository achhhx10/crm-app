import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Clock, Flag, ShieldAlert, ShieldOff, Trash2, XCircle, type LucideIcon } from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Dialog, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { EmptyState } from '../../components/ui/empty-state';
import { ErrorState } from '../../components/ui/error-state';
import { ScreenTabs, TabPanel, type ScreenTabItem } from '../../components/ui/screen-tabs';
import { Select } from '../../components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { Textarea } from '../../components/ui/textarea';
import { useToast } from '../../components/ui/toast';
import {
  api,
  userFacingErrorMessage,
  type ChatChannelKind,
  type ChatReport,
  type ChatReportCounts,
  type ChatReportReason,
  type ChatReportStatus,
  type ChatReportStatusFilter,
} from '../../lib/api';

/**
 * MODÉRATION — file de signalements de messages.
 *
 * L'écran est strictement admin (`/admin/moderation`). Il ne charge que des
 * métadonnées : canal, signalant, motif, note et statut. Le serveur ne renvoie
 * JAMAIS le corps d'un message direct, et cette page ne tente pas de le
 * reconstruire : un signalement `direct` s'affiche sans aperçu et SANS lien
 * vers la messagerie (l'admin non participant n'a pas à lire le fil).
 *
 * Les compteurs viennent de la réponse (`counts`) et restent globaux : changer
 * d'onglet ou filtrer par motif ne les fait pas danser. Après chaque décision,
 * la première page de l'onglet courant est relue afin que la ligne traitée
 * disparaisse et que les compteurs soient à jour.
 */

export const MAX_RESOLUTION_NOTE = 500;
export const MODERATION_PAGE_LIMIT = 25;
export const DIRECT_PRIVACY_NOTICE = 'Conversation privée — contenu non consultable';
export const MODERATION_EMPTY_TITLE = 'Aucun signalement à modérer';

export type ModerationTab = ChatReportStatusFilter;
export type ReportReasonFilter = ChatReportReason | 'all';

/**
 * Le DTO serveur ne porte pas encore de racine de fil. Le champ optionnel est
 * accepté quand il sera disponible : on ne devine JAMAIS qu'un message est une
 * racine à partir de son seul identifiant.
 */
export interface ModerationReport extends ChatReport {
  rootMessageId?: number | null;
}

export const REPORT_REASON_LABELS: Readonly<Record<ChatReportReason, string>> = {
  spam: 'Spam',
  harassment: 'Harcèlement',
  offensive: 'Contenu offensant',
  other: 'Autre',
};

export const REPORT_STATUS_LABELS: Readonly<Record<ChatReportStatus, string>> = {
  pending: 'En attente',
  resolved: 'Résolu',
  dismissed: 'Rejeté',
};

/** Libellés de compteur/onglet : le pluriel est la lecture naturelle d'un total. */
export const REPORT_TOTAL_LABELS: Readonly<Record<ChatReportStatus, string>> = {
  pending: 'En attente',
  resolved: 'Résolus',
  dismissed: 'Rejetés',
};

export const CHANNEL_KIND_LABELS: Readonly<Record<ChatChannelKind, string>> = {
  general: 'Général',
  team: 'Équipe',
  admin: 'Admin',
  custom: 'Personnalisé',
  direct: 'Direct',
};

export const MODERATION_TAB_IDS: readonly ModerationTab[] = [
  'pending',
  'resolved',
  'dismissed',
  'all',
] as const;

export const REASON_FILTERS: readonly ReportReasonFilter[] = [
  'all',
  'spam',
  'harassment',
  'offensive',
  'other',
] as const;

export function reportReasonLabel(reason: ChatReportReason): string {
  return REPORT_REASON_LABELS[reason] ?? REPORT_REASON_LABELS.other;
}

export function reportStatusLabel(status: ChatReportStatus): string {
  return REPORT_STATUS_LABELS[status] ?? REPORT_STATUS_LABELS.pending;
}

export function channelKindLabel(kind: ChatChannelKind): string {
  return CHANNEL_KIND_LABELS[kind] ?? CHANNEL_KIND_LABELS.custom;
}

export function moderationTabLabel(tab: ModerationTab, counts: ChatReportCounts): string {
  const all = counts.pending + counts.resolved + counts.dismissed;
  if (tab === 'pending') return `${REPORT_TOTAL_LABELS.pending} (${counts.pending})`;
  if (tab === 'resolved') return `${REPORT_TOTAL_LABELS.resolved} (${counts.resolved})`;
  if (tab === 'dismissed') return `${REPORT_TOTAL_LABELS.dismissed} (${counts.dismissed})`;
  return `Tous (${all})`;
}

export function moderationTabs(counts: ChatReportCounts): ScreenTabItem<ModerationTab>[] {
  return MODERATION_TAB_IDS.map((tab) => ({
    id: tab,
    label: moderationTabLabel(tab, counts),
  }));
}

/**
 * Lien vers la conversation signalée.
 *
 * `null` pour un canal direct : la ligne affiche alors le message de
 * confidentialité et AUCUN lien. Pour un canal de travail, le lien ouvre le
 * canal et, quand la racine est connue, son fil (`?thread=`).
 */
export function moderationReportHref(report: Pick<ModerationReport, 'channel' | 'rootMessageId'>): string | null {
  if (report.channel.kind === 'direct') return null;
  const base = `/chat?channel=${report.channel.id}`;
  return report.rootMessageId ? `${base}&thread=${report.rootMessageId}` : base;
}

/**
 * Aperçu sûr : jamais de corps pour un direct, jamais pour un message supprimé.
 * Le serveur applique déjà la règle ; la page la re-vérifie pour qu'un DTO
 * inattendu ne puisse pas faire fuiter un DM dans l'interface.
 */
export function safeMessagePreview(
  report: Pick<ModerationReport, 'channel' | 'messageDeleted' | 'messagePreview'>,
): string | null {
  if (report.channel.kind === 'direct') return null;
  if (report.messageDeleted) return null;
  return report.messagePreview;
}

/** Une note n'est jamais rendue au-delà de 500 caractères. */
export function truncateNote(note: string | null, max = MAX_RESOLUTION_NOTE): string | null {
  if (!note) return null;
  if (note.length <= max) return note;
  return `${note.slice(0, Math.max(0, max - 1))}…`;
}

export function filterReportsByReason(
  reports: readonly ModerationReport[],
  reason: ReportReasonFilter,
): ModerationReport[] {
  if (reason === 'all') return [...reports];
  return reports.filter((report) => report.reason === reason);
}

export function mergeReports(
  current: readonly ModerationReport[],
  next: readonly ModerationReport[],
): ModerationReport[] {
  const seen = new Set(current.map((report) => report.id));
  return [...current, ...next.filter((report) => !seen.has(report.id))];
}

export function resolutionNoteError(note: string): string | null {
  if (note.length > MAX_RESOLUTION_NOTE) {
    return `La note de résolution ne peut pas dépasser ${MAX_RESOLUTION_NOTE} caractères.`;
  }
  return null;
}

export function normalizeResolutionNote(note: string): string | null {
  const trimmed = note.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const dateFmt = new Intl.DateTimeFormat('fr-CH', {
  dateStyle: 'short',
  timeStyle: 'short',
});

export function formatModerationDate(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return dateFmt.format(date);
}

export function emptyStateDescription(
  tab: ModerationTab,
  reason: ReportReasonFilter,
): string {
  if (reason !== 'all') {
    return 'Aucun signalement chargé ne correspond à ce motif. Chargez la suite ou choisissez « Tous les motifs ».';
  }
  if (tab === 'pending') return 'La file est vide : aucun signalement en attente de décision.';
  if (tab === 'resolved') return 'Aucun signalement résolu pour le moment.';
  if (tab === 'dismissed') return 'Aucun signalement rejeté pour le moment.';
  return 'Aucun signalement enregistré.';
}

function statusBadgeVariant(status: ChatReportStatus) {
  if (status === 'resolved') return 'success' as const;
  if (status === 'dismissed') return 'secondary' as const;
  return 'warning' as const;
}

function MetricCard({
  label,
  value,
  icon: Icon,
  testId,
  tone,
}: {
  label: string;
  value: number;
  icon: LucideIcon;
  testId: string;
  tone: string;
}) {
  return (
    <Card data-testid={testId}>
      <CardContent className="flex items-center justify-between gap-3 p-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
        </div>
        <span className={`flex h-9 w-9 items-center justify-center rounded-md ${tone}`}>
          <Icon className="h-4 w-4" aria-hidden={true} />
        </span>
      </CardContent>
    </Card>
  );
}

export interface ModerationViewProps {
  counts: ChatReportCounts;
  activeTab: ModerationTab;
  onTabChange?: (tab: ModerationTab) => void;
  reports: readonly ModerationReport[];
  reason: ReportReasonFilter;
  onReasonChange?: (reason: ReportReasonFilter) => void;
  loading: boolean;
  loadingMore?: boolean;
  error: string | null;
  actionError?: string | null;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;
  onResolve?: (report: ModerationReport) => void;
  onDismiss?: (report: ModerationReport) => void;
  onTombstone?: (report: ModerationReport) => void;
}

/**
 * Vue pure : aucun réseau, aucun effet. Les tests la rendent en SSR pour figer
 * les compteurs, la confidentialité des DM et les états de chargement.
 */
export function ModerationView({
  counts,
  activeTab,
  onTabChange,
  reports,
  reason,
  onReasonChange,
  loading,
  loadingMore = false,
  error,
  actionError = null,
  hasMore = false,
  onLoadMore,
  onRetry,
  onResolve,
  onDismiss,
  onTombstone,
}: ModerationViewProps) {
  const visibleReports = filterReportsByReason(reports, reason);
  const firstLoad = loading && reports.length === 0;
  const showEmpty = !firstLoad && !error && visibleReports.length === 0;
  const showErrorPage = Boolean(error) && reports.length === 0 && !loading;

  return (
    <div className="space-y-4" data-testid="moderation-view" aria-busy={loading || undefined}>
      <section aria-label="Compteurs de modération" className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <MetricCard
          label={REPORT_TOTAL_LABELS.pending}
          value={counts.pending}
          icon={Clock}
          testId="moderation-count-pending"
          tone="bg-warning/10 text-warning"
        />
        <MetricCard
          label={REPORT_TOTAL_LABELS.resolved}
          value={counts.resolved}
          icon={CheckCircle2}
          testId="moderation-count-resolved"
          tone="bg-success/10 text-success"
        />
        <MetricCard
          label={REPORT_TOTAL_LABELS.dismissed}
          value={counts.dismissed}
          icon={XCircle}
          testId="moderation-count-dismissed"
          tone="bg-muted text-muted-foreground"
        />
      </section>

      <Card>
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between sm:space-y-0">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2">
              <Flag className="h-4 w-4 text-primary" aria-hidden="true" />
              File de signalements
            </CardTitle>
            <CardDescription>
              Les signalements en attente sont triés du plus récent au plus ancien. Chaque décision est
              auditée.
            </CardDescription>
          </div>
          <div className="w-full space-y-1 sm:w-56">
            <label htmlFor="moderation-reason-filter" className="text-xs font-medium text-muted-foreground">
              Motif
            </label>
            <Select
              id="moderation-reason-filter"
              data-testid="moderation-reason-filter"
              value={reason}
              onChange={(event) => onReasonChange?.(event.target.value as ReportReasonFilter)}
            >
              {REASON_FILTERS.map((value) => (
                <option key={value} value={value}>
                  {value === 'all' ? 'Tous les motifs' : reportReasonLabel(value)}
                </option>
              ))}
            </Select>
            <p className="text-[11px] text-muted-foreground">
              Filtre appliqué aux signalements chargés.
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <ScreenTabs
            idPrefix="moderation"
            ariaLabel="Statut des signalements"
            tabs={moderationTabs(counts)}
            value={activeTab}
            onChange={(tab) => onTabChange?.(tab)}
          />
          <TabPanel idPrefix="moderation" tab={activeTab} active>
            {actionError && (
              <ErrorState
                variant="inline"
                title="Dernière action non appliquée"
                description={actionError}
                onRetry={onRetry}
              />
            )}

            {firstLoad && (
              <p role="status" className="p-6 text-sm text-muted-foreground" data-testid="moderation-loading">
                Chargement des signalements…
              </p>
            )}

            {showErrorPage && (
              <div className="p-4">
                <ErrorState
                  variant="page"
                  title="Impossible de charger les signalements"
                  description={error ?? undefined}
                  onRetry={onRetry}
                />
              </div>
            )}

            {loading && reports.length > 0 && (
              <p role="status" className="text-xs text-muted-foreground" data-testid="moderation-refreshing">
                Actualisation des signalements…
              </p>
            )}

            {error && reports.length > 0 && (
              <ErrorState
                variant="inline"
                title="Mise à jour impossible — données conservées"
                description={error}
                onRetry={onRetry}
              />
            )}

            {showEmpty && (
              <EmptyState
                variant="inline"
                icon={ShieldAlert}
                title={MODERATION_EMPTY_TITLE}
                description={emptyStateDescription(activeTab, reason)}
              />
            )}

            {visibleReports.length > 0 && (
              <div className="overflow-hidden rounded-md border border-border">
                <Table caption="Signalements de messages" density="compact">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Canal</TableHead>
                      <TableHead>Signalé par</TableHead>
                      <TableHead>Motif</TableHead>
                      <TableHead>Note</TableHead>
                      <TableHead>Statut</TableHead>
                      <TableHead>Dates</TableHead>
                      <TableHead>Message</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleReports.map((report) => {
                      const href = moderationReportHref(report);
                      const preview = safeMessagePreview(report);
                      const note = truncateNote(report.note);
                      return (
                        <TableRow
                          key={report.id}
                          data-testid={`moderation-row-${report.id}`}
                          data-channel-kind={report.channel.kind}
                        >
                          <TableCell>
                            {href ? (
                              <Link
                                to={href}
                                className="font-medium text-primary underline-offset-2 hover:underline"
                                data-testid={`moderation-channel-link-${report.id}`}
                              >
                                {report.channel.name}
                              </Link>
                            ) : (
                              <span className="font-medium">{report.channel.name}</span>
                            )}
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              <Badge variant={report.channel.kind === 'direct' ? 'warning' : 'secondary'}>
                                {channelKindLabel(report.channel.kind)}
                              </Badge>
                              {report.channel.isArchived && <Badge variant="outline">Archivé</Badge>}
                            </div>
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {report.reporter?.name ?? 'Compte supprimé'}
                          </TableCell>
                          <TableCell>
                            <Badge variant="secondary">{reportReasonLabel(report.reason)}</Badge>
                          </TableCell>
                          <TableCell className="max-w-[18rem] text-sm">
                            {note ? (
                              <p className="whitespace-pre-line break-words">{note}</p>
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <Badge variant={statusBadgeVariant(report.status)}>
                              {reportStatusLabel(report.status)}
                            </Badge>
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                            <div>
                              <span className="sr-only">Signalé le </span>
                              <time dateTime={report.createdAt}>{formatModerationDate(report.createdAt)}</time>
                            </div>
                            {report.resolvedAt && (
                              <div>
                                <span className="sr-only">Clôturé le </span>
                                {formatModerationDate(report.resolvedAt)}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="max-w-[20rem] text-sm">
                            {report.channel.kind === 'direct' ? (
                              <p className="text-xs text-muted-foreground">{DIRECT_PRIVACY_NOTICE}</p>
                            ) : preview ? (
                              <p className="whitespace-pre-line break-words text-muted-foreground">{preview}</p>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                {report.messageDeleted ? 'Message supprimé' : 'Aperçu indisponible'}
                              </span>
                            )}
                            {report.channel.kind === 'direct' && report.messageDeleted && (
                              <p className="mt-1 text-xs text-muted-foreground">Message supprimé</p>
                            )}
                            <p className="mt-1 text-xs text-muted-foreground">
                              {report.messageAuthorName
                                ? `Auteur : ${report.messageAuthorName}`
                                : 'Auteur inconnu'}
                            </p>
                          </TableCell>
                          <TableCell>
                            {report.status === 'pending' ? (
                              <div className="flex flex-wrap gap-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => onResolve?.(report)}
                                  data-testid={`moderation-resolve-${report.id}`}
                                >
                                  Résoudre
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => onDismiss?.(report)}
                                  data-testid={`moderation-dismiss-${report.id}`}
                                >
                                  Rejeter
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="destructive"
                                  onClick={() => onTombstone?.(report)}
                                  disabled={report.messageDeleted}
                                  data-testid={`moderation-tombstone-${report.id}`}
                                >
                                  Supprimer
                                </Button>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">Décision prise</span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}

            {hasMore && (
              <div className="flex justify-center pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={onLoadMore}
                  loading={loadingMore}
                  disabled={loading}
                  data-testid="moderation-load-more"
                >
                  {loadingMore ? 'Chargement…' : 'Charger plus'}
                </Button>
              </div>
            )}
          </TabPanel>
        </CardContent>
      </Card>
    </div>
  );
}

export interface ModerationResolutionDialogProps {
  open: boolean;
  mode: 'resolve' | 'dismiss';
  report: Pick<ModerationReport, 'id' | 'channel' | 'reason'> | null;
  note: string;
  error: string | null;
  busy: boolean;
  onNoteChange: (value: string) => void;
  onConfirm: () => void;
  onClose: () => void;
}

/** Résolution / rejet : note optionnelle, plafonnée à 500 caractères. */
export function ModerationResolutionDialog({
  open,
  mode,
  report,
  note,
  error,
  busy,
  onNoteChange,
  onConfirm,
  onClose,
}: ModerationResolutionDialogProps) {
  if (!report) return null;
  const resolving = mode === 'resolve';
  const title = resolving ? 'Résoudre le signalement' : 'Rejeter le signalement';
  const confirmLabel = resolving ? 'Confirmer la résolution' : 'Rejeter le signalement';
  const localError = resolutionNoteError(note);
  const displayedError = localError ?? error;

  return (
    <Dialog open={open} onClose={onClose} className="max-w-lg" aria-label={title}>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          {resolving ? (
            <ShieldAlert className="h-5 w-5 text-primary" aria-hidden="true" />
          ) : (
            <ShieldOff className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          )}
          {title}
        </DialogTitle>
        <p className="text-sm text-muted-foreground">
          {report.channel.name} · {reportReasonLabel(report.reason)}
        </p>
      </DialogHeader>
      <div className="mt-4 space-y-3">
        <Textarea
          id="moderation-resolution-note"
          rows={4}
          value={note}
          maxLength={MAX_RESOLUTION_NOTE}
          onChange={(event) => onNoteChange(event.target.value)}
          placeholder={
            resolving
              ? 'Décrivez la décision (facultatif)…'
              : 'Expliquez pourquoi le signalement est rejeté (facultatif)…'
          }
          description={`${note.length} / ${MAX_RESOLUTION_NOTE} caractères`}
          error={displayedError}
          aria-label="Note de résolution"
        />
        <p className="text-xs text-muted-foreground">
          {resolving
            ? 'Le message reste visible ; le signalement est clos et la décision est auditée.'
            : 'Le message reste visible ; seul le signalement est rejeté. La décision est auditée.'}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button
            type="button"
            variant={resolving ? 'default' : 'secondary'}
            onClick={onConfirm}
            disabled={busy || Boolean(localError)}
            loading={busy}
            data-testid="moderation-resolution-confirm"
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export interface ModerationTombstoneDialogProps {
  open: boolean;
  report: Pick<ModerationReport, 'id' | 'channel' | 'reason' | 'messageDeleted' | 'messageAuthorName'> | null;
  note: string;
  error: string | null;
  busy: boolean;
  onNoteChange: (value: string) => void;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * Suppression (tombstone) : action DESTRUCTIVE et irréversible.
 *
 * Aucun aperçu de message n'est rendu ici, même pour un canal de travail :
 * la modale ne doit pas devenir un second lecteur de contenu. Pour un DM, seul
 * le nom du canal est affiché, jamais son corps.
 */
export function ModerationTombstoneDialog({
  open,
  report,
  note,
  error,
  busy,
  onNoteChange,
  onConfirm,
  onClose,
}: ModerationTombstoneDialogProps) {
  if (!report) return null;
  const localError = resolutionNoteError(note);
  const displayedError = localError ?? error;

  return (
    <Dialog open={open} onClose={onClose} className="max-w-lg" aria-label="Supprimer le message signalé">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Trash2 className="h-5 w-5 text-destructive" aria-hidden="true" />
          Supprimer le message signalé ?
        </DialogTitle>
        <p className="text-sm text-muted-foreground">
          {report.channel.name} · {reportReasonLabel(report.reason)}
          {report.messageAuthorName ? ` · ${report.messageAuthorName}` : ''}
        </p>
      </DialogHeader>
      <div className="mt-4 space-y-3">
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Cette action est destructive et irréversible. Le contenu du message sera remplacé par un
          marqueur de suppression, le signalement sera clos et l’opération sera auditée.
        </div>
        <Textarea
          id="moderation-tombstone-note"
          rows={3}
          value={note}
          maxLength={MAX_RESOLUTION_NOTE}
          onChange={(event) => onNoteChange(event.target.value)}
          placeholder="Motif de la suppression (facultatif)…"
          description={`${note.length} / ${MAX_RESOLUTION_NOTE} caractères`}
          error={displayedError}
          aria-label="Note de suppression"
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={onConfirm}
            disabled={busy || report.messageDeleted || Boolean(localError)}
            loading={busy}
            data-testid="moderation-tombstone-confirm"
          >
            {busy ? 'Suppression…' : 'Supprimer définitivement'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

type DialogState = {
  mode: 'resolve' | 'dismiss' | 'tombstone';
  report: ModerationReport;
};

/**
 * Conteneur : une seule file, un seul état. La page est rechargée depuis la
 * première page après chaque décision (la ligne traitée peut disparaître de
 * l'onglet courant) et les compteurs globaux sont repris de la réponse.
 */
export function ModerationPage() {
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState<ModerationTab>('pending');
  const [reason, setReason] = useState<ReportReasonFilter>('all');
  const [reports, setReports] = useState<ModerationReport[]>([]);
  const [counts, setCounts] = useState<ChatReportCounts>({ pending: 0, resolved: 0, dismissed: 0 });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [note, setNote] = useState('');
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestRef = useRef(0);

  const loadFirstPage = useCallback(async (status: ModerationTab) => {
    const requestId = ++requestRef.current;
    setLoadingMore(false);
    setLoading(true);
    try {
      const page = await api.chat.admin.reports({ status, limit: MODERATION_PAGE_LIMIT });
      if (requestRef.current !== requestId) return;
      setReports(page.reports);
      setCounts(page.counts);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
      setError(null);
      setActionError(null);
    } catch (err) {
      if (requestRef.current !== requestId) return;
      // Les données déjà affichées survivent à une panne de rafraîchissement.
      setError(userFacingErrorMessage(err, 'Impossible de charger les signalements.'));
    } finally {
      if (requestRef.current === requestId) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFirstPage(activeTab);
  }, [activeTab, loadFirstPage]);

  const selectTab = (tab: ModerationTab) => {
    if (tab === activeTab) return;
    // Vider la liste évite d'afficher les lignes d'un autre onglet pendant la
    // requête ; une erreur reste alors visible comme un vrai échec de page.
    requestRef.current += 1;
    setReports([]);
    setNextCursor(null);
    setHasMore(false);
    setError(null);
    setActionError(null);
    setLoading(true);
    setLoadingMore(false);
    setActiveTab(tab);
  };

  const loadMore = async () => {
    if (loading || !nextCursor || loadingMore) return;
    const requestId = ++requestRef.current;
    setLoadingMore(true);
    try {
      const page = await api.chat.admin.reports({
        status: activeTab,
        cursor: nextCursor,
        limit: MODERATION_PAGE_LIMIT,
      });
      if (requestRef.current !== requestId) return;
      setReports((current) => mergeReports(current, page.reports));
      setCounts(page.counts);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
      setError(null);
      setActionError(null);
    } catch (err) {
      if (requestRef.current !== requestId) return;
      setActionError(userFacingErrorMessage(err, 'Impossible de charger la suite des signalements.'));
    } finally {
      if (requestRef.current === requestId) setLoadingMore(false);
    }
  };

  const openDialog = (mode: DialogState['mode'], report: ModerationReport) => {
    setDialog({ mode, report });
    setNote('');
    setDialogError(null);
    setActionError(null);
  };

  const closeDialog = () => {
    if (busy) return;
    setDialog(null);
    setNote('');
    setDialogError(null);
  };

  const refreshAfterDecision = async () => {
    await loadFirstPage(activeTab);
  };

  const confirmDecision = async () => {
    if (!dialog) return;
    const noteError = resolutionNoteError(note);
    if (noteError) {
      setDialogError(noteError);
      return;
    }
    setBusy(true);
    setDialogError(null);
    const resolutionNote = normalizeResolutionNote(note);
    try {
      if (dialog.mode === 'resolve') {
        await api.chat.admin.resolveReport(dialog.report.id, resolutionNote);
        toast('Signalement résolu.', 'success');
      } else if (dialog.mode === 'dismiss') {
        await api.chat.admin.dismissReport(dialog.report.id, resolutionNote);
        toast('Signalement rejeté.', 'success');
      } else {
        await api.chat.admin.tombstoneReport(dialog.report.id, resolutionNote);
        toast('Message supprimé et signalement clos.', 'success');
      }
      setDialog(null);
      setNote('');
      await refreshAfterDecision();
    } catch (err) {
      const fallback =
        dialog.mode === 'tombstone'
          ? 'Suppression du message impossible.'
          : dialog.mode === 'dismiss'
            ? 'Rejet du signalement impossible.'
            : 'Résolution du signalement impossible.';
      const message = userFacingErrorMessage(err, fallback);
      setDialogError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ModerationView
        counts={counts}
        activeTab={activeTab}
        onTabChange={selectTab}
        reports={reports}
        reason={reason}
        onReasonChange={setReason}
        loading={loading}
        loadingMore={loadingMore}
        error={error}
        actionError={actionError}
        hasMore={hasMore}
        onLoadMore={() => void loadMore()}
        onRetry={() => void loadFirstPage(activeTab)}
        onResolve={(report) => openDialog('resolve', report)}
        onDismiss={(report) => openDialog('dismiss', report)}
        onTombstone={(report) => openDialog('tombstone', report)}
      />
      <ModerationResolutionDialog
        open={dialog?.mode === 'resolve' || dialog?.mode === 'dismiss'}
        mode={dialog?.mode === 'dismiss' ? 'dismiss' : 'resolve'}
        report={dialog?.mode === 'resolve' || dialog?.mode === 'dismiss' ? dialog.report : null}
        note={note}
        error={dialogError}
        busy={busy}
        onNoteChange={(value) => {
          setNote(value);
          setDialogError(null);
        }}
        onConfirm={() => void confirmDecision()}
        onClose={closeDialog}
      />
      <ModerationTombstoneDialog
        open={dialog?.mode === 'tombstone'}
        report={dialog?.mode === 'tombstone' ? dialog.report : null}
        note={note}
        error={dialogError}
        busy={busy}
        onNoteChange={(value) => {
          setNote(value);
          setDialogError(null);
        }}
        onConfirm={() => void confirmDecision()}
        onClose={closeDialog}
      />
    </>
  );
}
