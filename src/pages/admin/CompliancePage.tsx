import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronLeft, ChevronRight, Download, Filter, History, RotateCcw,
  ShieldAlert, Trash2,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { ErrorState } from '../../components/ui/error-state';
import { Dialog, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { useToast } from '../../components/ui/toast';
import { api, userFacingErrorMessage, type TeamUser } from '../../lib/api';
import {
  AUDIT_PAGE_LIMIT,
  EMPTY_AUDIT_FILTERS,
  fetchAuditPage,
  fetchRetentionPreview,
  type AuditFilters,
  type AuditPage,
  type AuditRow,
  type RetentionDays,
  type RetentionPreview,
} from '../../components/compliance/auditClient';

/**
 * CONFORMITÉ — un seul métier : prouver et configurer la conservation.
 *
 * L'écran a quitté l'onglet de Pilotage : il n'emprunte plus ni ses filtres de
 * période, ni ses composants de décision. Trois blocs seulement :
 *   1. le journal d'audit, filtrable et paginé par curseur ;
 *   2. la politique de rétention, lue puis appliquée ;
 *   3. les exports de preuve (opt-out et audit).
 *
 * Règle constante : une panne n'invente ni 90/365 jours, ni « aucune entrée ».
 * Les dernières données lues restent affichées et l'erreur est dite.
 */

export const PURGE_CONFIRMATION = 'PURGER';

/** Confirmation explicite de la purge : le mot exact, aux espaces de bord près. */
export function isPurgeConfirmed(value: string): boolean {
  return value.trim() === PURGE_CONFIRMATION;
}

export interface RetentionDraft {
  eventsDays: string;
  auditDays: string;
}

export const EMPTY_RETENTION_DRAFT: RetentionDraft = { eventsDays: '', auditDays: '' };

/** Une durée de rétention valide : entier de 1 à 3650 jours (contrat serveur). */
export function normalizeRetentionDays(raw: string): number | null {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 3650) return null;
  return value;
}

export function retentionDraftFromPreview(preview: RetentionPreview): RetentionDraft {
  return { eventsDays: String(preview.eventsDays), auditDays: String(preview.auditDays) };
}

export function parseRetentionDraft(draft: RetentionDraft): Required<RetentionDays> | null {
  const eventsDays = normalizeRetentionDays(draft.eventsDays);
  const auditDays = normalizeRetentionDays(draft.auditDays);
  if (eventsDays === null || auditDays === null) return null;
  return { eventsDays, auditDays };
}

export interface ActorOption {
  id: number;
  name: string;
}

export interface ComplianceViewProps {
  preview: RetentionPreview | null;
  /**
   * Ancienne forme (tableau déjà lu). Conservée pour les appelants qui
   * n'utilisent pas la pagination.
   */
  auditRows?: AuditRow[] | null;
  auditPage?: AuditPage | null;
  filters?: AuditFilters;
  onFiltersChange?: (next: AuditFilters) => void;
  onApplyFilters?: () => void;
  onResetFilters?: () => void;
  actorOptions?: ActorOption[];
  pageIndex?: number;
  canPrevious?: boolean;
  canNext?: boolean;
  onPreviousPage?: () => void;
  onNextPage?: () => void;
  retentionDraft?: RetentionDraft;
  onRetentionDraftChange?: (next: RetentionDraft) => void;
  onPreviewRetention?: () => void;
  previewingRetention?: boolean;
  loading: boolean;
  /** Erreur de LECTURE : les données déjà chargées restent affichées. */
  error: string | null;
  /** Erreur d'ACTION (export, purge) : message persistant. */
  actionError: string | null;
  lastUpdated: string | null;
  exporting: 'optouts' | 'audit' | null;
  busy: boolean;
  onRetry: () => void;
  onExport: (kind: 'optouts' | 'audit') => void;
  onPurgeRequest?: () => void;
  /** Compatibilité avec l'ancienne vue (purge directe). */
  onPurge?: () => void;
}

const dateFmt = new Intl.DateTimeFormat('fr-CH', {
  dateStyle: 'short',
  timeStyle: 'medium',
});

/**
 * Vocabulaire du journal.
 *
 * La base stocke des clés techniques (`update`, `contact`, `assigned_to`) :
 * elles restent dans l'attribut `title` pour la traçabilité, mais l'écran
 * n'affiche que des mots métier. Une clé inconnue est lissée (tirets et
 * points remplacés), jamais montrée telle quelle.
 */
const AUDIT_ACTION_LABELS: Record<string, string> = {
  create: 'Création',
  created: 'Création',
  update: 'Modification',
  edit: 'Modification',
  updated: 'Modification',
  delete: 'Suppression',
  deleted: 'Suppression',
  archive: 'Archivage',
  restore: 'Restauration',
  merge: 'Fusion',
  unmerge: 'Annulation de fusion',
  anonymize: 'Anonymisation',
  export: 'Export',
  export_contact: 'Export de fiche',
  export_errors: 'Export des erreurs',
  export_optouts: 'Export des refus de contact',
  purge: 'Purge des données',
  stage_change: 'Changement d’étape',
  assign: 'Attribution',
  unassign: 'Retrait d’attribution',
  manager_assign: 'Attribution',
  publish: 'Publication',
  grant: 'Certification accordée',
  revoke: 'Certification révoquée',
  verify: 'Vérification',
  reject: 'Refus',
  reverse: 'Annulation',
  resolve: 'Résolution',
  transition: 'Changement d’état',
  disable: 'Désactivation',
  enable: 'Réactivation',
  add_member: 'Ajout à l’équipe',
  remove_member: 'Retrait de l’équipe',
  view_readonly: 'Consultation en lecture seule',
  batch_undo: 'Annulation groupée',
};

const AUDIT_ENTITY_LABELS: Record<string, string> = {
  contact: 'Prospect',
  contacts: 'Prospects',
  deal: 'Vente',
  deals: 'Ventes',
  user: 'Utilisateur',
  users: 'Utilisateurs',
  retention: 'Conservation',
  audit_log: 'Journal d’audit',
  stage_probabilities: 'Probabilités par étape',
  city_alias: 'Alias de ville',
  contact_preference: 'Préférences de contact',
  production_case: 'Dossier de production',
  payment: 'Paiement',
  offer: 'Offre',
  import_job: 'Import',
  team_members: 'Équipe',
  teams: 'Équipe',
  department: 'Département',
  call_review: 'Revue d’appel',
  candidate_test: 'Test de recrutement',
  agent_workspace: 'Espace agent',
  chat_channel: 'Salon de discussion',
  chat_channel_pin: 'Salon épinglé',
  chat_message: 'Message',
  chat_message_report: 'Signalement de message',
  script: 'Script d’appel',
  training_agent_approval: 'Validation de formation',
  training_attempt: 'Tentative de formation',
  training_certification: 'Certification',
  training_language_qualification: 'Qualification linguistique',
  training_market_approval: 'Validation marché',
  training_program: 'Programme de formation',
  training_publication: 'Publication de formation',
  training_review_queue: 'File de relecture',
  training_roleplay: 'Jeu de rôle',
};

const AUDIT_FIELD_LABELS: Record<string, string> = {
  stage: 'Étape',
  dnc: 'Refus d’être contacté',
  phone: 'Téléphone',
  email: 'E-mail',
  business_name: 'Nom',
  contact_name: 'Contact',
  city: 'Ville',
  assigned_to: 'Assigné à',
  notes: 'Notes',
  amount: 'Montant',
  status: 'Statut',
  call_result: 'Résultat d’appel',
  source: 'Origine',
  revenue: 'Chiffre d’affaires',
  tags: 'Étiquettes',
  archived_at: 'Archivé le',
  anonymized_at: 'Anonymisé le',
};

/** Actions proposées dans le filtre — les plus fréquentes, en mots métier. */
const AUDIT_ACTION_FILTERS = [
  'update',
  'create',
  'delete',
  'archive',
  'restore',
  'merge',
  'unmerge',
  'stage_change',
  'export',
  'export_optouts',
  'anonymize',
  'grant',
  'revoke',
  'purge',
  'disable',
  'enable',
] as const;

/** Types de fiches proposés dans le filtre. */
const AUDIT_ENTITY_FILTERS = [
  'contacts',
  'contact',
  'deal',
  'users',
  'retention',
  'stage_probabilities',
  'city_alias',
  'training_certification',
  'chat_message',
  'payment',
] as const;

function humanizeKey(key: string, labels: Record<string, string>): string {
  const cleaned = key.trim();
  if (!cleaned) return 'Non précisé';
  const direct = labels[cleaned];
  if (direct) return direct;
  const last = cleaned.split('.').pop() ?? cleaned;
  if (labels[last]) return labels[last];
  return last
    .replace(/[._-]+/g, ' ')
    .replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase('fr-CH'));
}

export function humanizeAuditAction(action: string): string {
  return humanizeKey(action, AUDIT_ACTION_LABELS);
}

export function humanizeAuditEntity(entity: string): string {
  return humanizeKey(entity, AUDIT_ENTITY_LABELS);
}

export function humanizeAuditField(field: string): string {
  return humanizeKey(field, AUDIT_FIELD_LABELS);
}

function retentionSummary(preview: RetentionPreview): string {
  const total = preview.events + preview.audit;
  if (total === 0) return 'Aucun enregistrement au-delà de la politique.';
  return `${preview.events} événement${preview.events > 1 ? 's' : ''} et ${preview.audit} entrée${preview.audit > 1 ? 's' : ''} d’audit dépasseraient la période.`;
}

function ComplianceSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-label="Chargement de la conformité">
      <Skeleton variant="text" className="h-6 w-56" />
      <Skeleton variant="card" className="h-32 w-full" />
      <Skeleton variant="card" className="h-72 w-full" />
    </div>
  );
}

/**
 * Rendu PUR de la conformité. Aucun accès réseau : tout vient des props, ce
 * qui permet de figer les états de panne, de pagination et de purge en SSR.
 */
export function ComplianceView({
  preview,
  auditRows,
  auditPage,
  filters = EMPTY_AUDIT_FILTERS,
  onFiltersChange,
  onApplyFilters,
  onResetFilters,
  actorOptions = [],
  pageIndex = 0,
  canPrevious = false,
  canNext = false,
  onPreviousPage,
  onNextPage,
  retentionDraft = EMPTY_RETENTION_DRAFT,
  onRetentionDraftChange,
  onPreviewRetention,
  previewingRetention = false,
  loading,
  error,
  actionError,
  lastUpdated,
  exporting,
  busy,
  onRetry,
  onExport,
  onPurgeRequest,
  onPurge,
}: ComplianceViewProps) {
  const rows: AuditRow[] | null = auditPage?.audit ?? auditRows ?? null;

  if (loading && !preview && rows === null) {
    return <ComplianceSkeleton />;
  }

  if (error && !preview && rows === null) {
    return (
      <ErrorState
        variant="page"
        title="Impossible de charger la conformité"
        description={error}
        onRetry={onRetry}
      />
    );
  }

  const lastUpdatedLabel = lastUpdated
    ? new Date(lastUpdated).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' })
    : '';
  const purgeAction = onPurgeRequest ?? onPurge;
  const purgeCount = preview ? preview.events + preview.audit : 0;
  // Une configuration modifiée sans nouvel aperçu ne peut pas servir de base
  // à une purge : les compteurs affichés ne correspondraient plus aux jours.
  const retentionDirty = preview
    ? retentionDraft.eventsDays !== String(preview.eventsDays)
      || retentionDraft.auditDays !== String(preview.auditDays)
    : false;
  const actionHasOption = (AUDIT_ACTION_FILTERS as readonly string[]).includes(filters.action);
  const entityHasOption = (AUDIT_ENTITY_FILTERS as readonly string[]).includes(filters.entity);

  return (
    <div className="space-y-8">
      {error && (
        <ErrorState
          variant="inline"
          title="Mise à jour impossible — données conservées"
          description={
            lastUpdatedLabel
              ? `${error} Dernière mise à jour réussie : ${lastUpdatedLabel}.`
              : error
          }
          onRetry={onRetry}
        />
      )}
      {actionError && (
        <ErrorState
          variant="inline"
          title="Dernière action non appliquée"
          description={actionError}
        />
      )}
      {lastUpdatedLabel && (
        <p className="text-xs text-muted-foreground">Dernière mise à jour : {lastUpdatedLabel}</p>
      )}

      {/* 1 — LE JOURNAL : lecture seule, jamais mêlée aux actions dangereuses. */}
      <section className="space-y-3" aria-labelledby="audit-log-title">
        <div className="px-1">
          <h2 id="audit-log-title" className="flex items-center gap-2 font-display text-xl font-semibold tracking-[-0.02em]">
            <History className="h-5 w-5 text-primary" aria-hidden="true" />
            Journal d’audit
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Qui a fait quoi, et quand. Le journal se lit ; il ne se modifie pas.
          </p>
        </div>

        <Card data-testid="audit-filters">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Filter className="h-4 w-4 text-primary" aria-hidden="true" />
              Filtres du journal
            </CardTitle>
            <CardDescription>
              Recherche simple : personne, action et période. Les filtres s’appliquent au
              journal affiché ; les exports restent explicites.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1">
                <label htmlFor="audit-filter-entity" className="text-xs font-medium text-muted-foreground">
                  <span className="sr-only">Type d’entité</span>
                  Type de fiche
                </label>
                <Select
                  id="audit-filter-entity"
                  className="w-full"
                  value={filters.entity}
                  onChange={(e) => onFiltersChange?.({ ...filters, entity: e.target.value })}
                >
                  <option value="">Tous les types</option>
                  {(AUDIT_ENTITY_FILTERS as readonly string[]).map((entity) => (
                    <option key={entity} value={entity}>{humanizeAuditEntity(entity)}</option>
                  ))}
                  {filters.entity && !entityHasOption && (
                    <option value={filters.entity}>{humanizeAuditEntity(filters.entity)}</option>
                  )}
                </Select>
              </div>
              <div className="space-y-1">
                <label htmlFor="audit-filter-action" className="text-xs font-medium text-muted-foreground">
                  Action
                </label>
                <Select
                  id="audit-filter-action"
                  className="w-full"
                  value={filters.action}
                  onChange={(e) => onFiltersChange?.({ ...filters, action: e.target.value })}
                >
                  <option value="">Toutes les actions</option>
                  {(AUDIT_ACTION_FILTERS as readonly string[]).map((action) => (
                    <option key={action} value={action}>{humanizeAuditAction(action)}</option>
                  ))}
                  {filters.action && !actionHasOption && (
                    <option value={filters.action}>{humanizeAuditAction(filters.action)}</option>
                  )}
                </Select>
              </div>
              <div className="space-y-1">
                <label htmlFor="audit-filter-actor" className="text-xs font-medium text-muted-foreground">
                  Personne
                </label>
                <Select
                  id="audit-filter-actor"
                  className="w-full"
                  value={filters.actorUserId}
                  onChange={(e) => onFiltersChange?.({ ...filters, actorUserId: e.target.value })}
                >
                  <option value="">Tout le monde</option>
                  {actorOptions.map((actor) => (
                    <option key={actor.id} value={String(actor.id)}>{actor.name}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <label htmlFor="audit-filter-from" className="text-xs font-medium text-muted-foreground">
                  Du
                </label>
                <Input
                  id="audit-filter-from"
                  type="date"
                  value={filters.from}
                  onChange={(e) => onFiltersChange?.({ ...filters, from: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="audit-filter-to" className="text-xs font-medium text-muted-foreground">
                  Au
                </label>
                <Input
                  id="audit-filter-to"
                  type="date"
                  value={filters.to}
                  onChange={(e) => onFiltersChange?.({ ...filters, to: e.target.value })}
                />
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" onClick={onApplyFilters} data-testid="audit-filter-apply">
                <Filter className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Appliquer
              </Button>
              <Button size="sm" variant="outline" onClick={onResetFilters} data-testid="audit-filter-reset">
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Réinitialiser
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card data-testid="audit-log">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>Entrées récentes</CardTitle>
              {auditPage && (
                <Badge variant="secondary">
                  Page {pageIndex + 1} · {rows?.length ?? 0} entrée{(rows?.length ?? 0) > 1 ? 's' : ''}
                </Badge>
              )}
            </div>
            <CardDescription>
              {auditPage
                ? auditPage.hasMore
                  ? 'D’autres entrées existent au-delà de cette page.'
                  : 'Fin du journal atteinte.'
                : 'Lecture du journal en cours.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {rows === null ? (
              loading ? (
                <div className="space-y-2 p-4">
                  <Skeleton variant="row" />
                  <Skeleton variant="row" />
                  <Skeleton variant="row" />
                </div>
              ) : error ? (
                <div className="p-6">
                  <ErrorState
                    variant="inline"
                    title="Journal d’audit indisponible"
                    description={error}
                    onRetry={onRetry}
                  />
                </div>
              ) : (
                <p className="p-6 text-sm text-muted-foreground">Chargement du journal d’audit…</p>
              )
            ) : rows.length === 0 ? (
              <EmptyState
                variant="inline"
                icon={History}
                title="Aucune action pour ces critères"
                description="Modifiez la personne, l’action ou la période pour élargir la recherche."
                action={onResetFilters ? (
                  <Button size="sm" variant="outline" onClick={onResetFilters}>
                    Réinitialiser les filtres
                  </Button>
                ) : undefined}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-6 py-2 font-medium">Quand</th>
                      <th className="px-3 py-2 font-medium">Action</th>
                      <th className="px-3 py-2 font-medium">Sur quoi</th>
                      <th className="px-3 py-2 font-medium">Qui</th>
                      <th className="px-6 py-2 font-medium">Ce qui a changé</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {rows.map((row) => (
                      <tr key={row.id} data-testid={`audit-row-${row.id}`}>
                        <td className="whitespace-nowrap px-6 py-2 text-xs tabular-nums text-muted-foreground">
                          {dateFmt.format(new Date(row.createdAt))}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant="secondary" title={row.action}>
                            {humanizeAuditAction(row.action)}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-muted-foreground" title={row.entity}>
                          {humanizeAuditEntity(row.entity)}
                          {row.entityId ? ` #${row.entityId}` : ''}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {row.actorName ?? (row.actorUserId != null ? `Utilisateur #${row.actorUserId}` : 'Système')}
                        </td>
                        <td className="px-6 py-2">
                          {row.changedFields && row.changedFields.length > 0 ? (
                            <span className="flex flex-wrap gap-1">
                              {row.changedFields.slice(0, 6).map((field) => (
                                <Badge key={field} variant="outline" title={field}>
                                  {humanizeAuditField(field)}
                                </Badge>
                              ))}
                              {row.changedFields.length > 6 && (
                                <span className="text-xs text-muted-foreground">
                                  +{row.changedFields.length - 6}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {auditPage && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border p-4">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={onPreviousPage}
                  disabled={!canPrevious || loading}
                  data-testid="audit-prev"
                >
                  <ChevronLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  Précédent
                </Button>
                <span className="text-sm text-muted-foreground" data-testid="audit-page">
                  Page {pageIndex + 1}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={onNextPage}
                  disabled={!canNext || loading}
                  data-testid="audit-next"
                >
                  Suivant
                  <ChevronRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* 2 — LA CONSERVATION : lecture, réglage et exports de preuve. */}
      <section className="space-y-3" aria-labelledby="retention-title">
        <div className="px-1">
          <h2 id="retention-title" className="flex items-center gap-2 font-display text-xl font-semibold tracking-[-0.02em]">
            <Trash2 className="h-5 w-5 text-primary" aria-hidden="true" />
            Durée de conservation
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Conservation et droits (LPD/RGPD) : les événements d’activité et le journal
            d’audit ne sont pas conservés indéfiniment. Ces durées servent à calculer
            l’aperçu, jamais à réécrire les constantes du serveur.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Card data-testid="retention-config">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Trash2 className="h-4 w-4 text-primary" aria-hidden="true" />
                Durée de conservation
              </CardTitle>
              <CardDescription>
                {preview
                  ? `Événements ${preview.eventsDays} j · audit ${preview.auditDays} j.`
                  : 'Durée de conservation indisponible — aucune valeur par défaut affichée.'}
              </CardDescription>
              <p className="text-xs text-muted-foreground">
                Les durées ci-dessous paramètrent l’aperçu et la purge ; elles ne réécrivent
                pas les constantes serveur.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="retention-events-days" className="text-xs font-medium text-muted-foreground">
                    Événements d’activité (jours)
                  </label>
                  <Input
                    id="retention-events-days"
                    type="number"
                    min={1}
                    max={3650}
                    inputMode="numeric"
                    value={retentionDraft.eventsDays}
                    onChange={(e) => onRetentionDraftChange?.({
                      ...retentionDraft,
                      eventsDays: e.target.value,
                    })}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="retention-audit-days" className="text-xs font-medium text-muted-foreground">
                    Journal d’audit (jours)
                  </label>
                  <Input
                    id="retention-audit-days"
                    type="number"
                    min={1}
                    max={3650}
                    inputMode="numeric"
                    value={retentionDraft.auditDays}
                    onChange={(e) => onRetentionDraftChange?.({
                      ...retentionDraft,
                      auditDays: e.target.value,
                    })}
                  />
                </div>
              </div>
              <p className="text-sm text-muted-foreground">
                {preview
                  ? retentionSummary(preview)
                  : 'Le nombre d’enregistrements à purger est inconnu tant que la durée de conservation n’a pas été lue.'}
              </p>
              {retentionDirty && (
                <p className="text-xs text-warning" data-testid="retention-dirty">
                  Configuration modifiée : actualisez l’aperçu avant de purger.
                </p>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={onPreviewRetention}
                disabled={previewingRetention}
                aria-busy={previewingRetention}
                data-testid="retention-preview"
              >
                {previewingRetention ? 'Lecture…' : 'Actualiser l’aperçu'}
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Download className="h-4 w-4 text-primary" aria-hidden="true" />
                Exporter les preuves
              </CardTitle>
              <CardDescription>
                Refus d’être contacté et journal d’audit, en CSV. Ces exports documentent la
                conservation et les droits (LPD/RGPD).
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                onClick={() => onExport('optouts')}
                disabled={exporting !== null}
                aria-busy={exporting === 'optouts'}
              >
                <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                {exporting === 'optouts' ? 'Export…' : 'Refus de contact (.csv)'}
              </Button>
              <Button
                variant="outline"
                onClick={() => onExport('audit')}
                disabled={exporting !== null}
                aria-busy={exporting === 'audit'}
              >
                <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                {exporting === 'audit' ? 'Export…' : 'Journal d’audit (.csv)'}
              </Button>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* 3 — LA ZONE DANGEREUSE : en bas, séparée, avec confirmation textuelle. */}
      <section className="mt-4 border-t border-destructive/30 pt-6" aria-labelledby="purge-title">
        <Card className="border-destructive/40 bg-destructive/5" data-testid="retention-danger">
          <CardHeader>
            <CardTitle id="purge-title" className="flex items-center gap-2 text-destructive">
              <ShieldAlert className="h-4 w-4" aria-hidden="true" />
              Purge des données
            </CardTitle>
            <CardDescription>
              Zone dangereuse. Cette action supprime définitivement les enregistrements
              au-delà de la durée de conservation. Elle est tracée dans le journal d’audit.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              {preview
                ? retentionSummary(preview)
                : 'Le volume à purger est inconnu tant que la durée de conservation n’a pas été lue.'}
            </p>
            <Button
              size="sm"
              variant="destructive"
              onClick={purgeAction}
              disabled={busy || !preview || purgeCount === 0 || retentionDirty}
              data-testid="retention-purge-open"
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {busy ? 'Purge…' : 'Purger maintenant'}
            </Button>
            {retentionDirty && (
              <p className="text-xs text-warning">
                Actualisez d’abord l’aperçu : les compteurs affichés ne correspondent plus
                aux durées saisies.
              </p>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}

export interface PurgeDialogProps {
  open: boolean;
  preview: RetentionPreview | null;
  days: Required<RetentionDays> | null;
  phrase: string;
  onPhraseChange: (value: string) => void;
  onConfirm: () => void;
  onClose: () => void;
  busy: boolean;
}

/** Confirmation de purge : le mot PURGER est saisi, pas coché. */
export function PurgeDialog({
  open,
  preview,
  days,
  phrase,
  onPhraseChange,
  onConfirm,
  onClose,
  busy,
}: PurgeDialogProps) {
  const confirmed = isPurgeConfirmed(phrase);
  return (
    <Dialog open={open} onClose={onClose} className="max-w-lg" aria-label="Confirmer la purge">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Trash2 className="h-5 w-5 text-destructive" aria-hidden="true" />
          Confirmer la purge
        </DialogTitle>
        <p className="text-sm text-muted-foreground">
          Cette action supprime définitivement les enregistrements au-delà de la durée de
          conservation. Elle est tracée dans le journal d’audit.
        </p>
      </DialogHeader>
      <div className="mt-4 space-y-3">
        <p className="text-sm">
          {preview
            ? `${preview.events} événement(s) et ${preview.audit} entrée(s) d’audit seraient supprimés`
            : 'Le volume à purger est inconnu'}
          {days ? ` (événements ${days.eventsDays} j · audit ${days.auditDays} j).` : '.'}
        </p>
        <div className="space-y-1">
          <label htmlFor="purge-confirmation" className="text-sm font-medium">
            Saisissez <strong>{PURGE_CONFIRMATION}</strong> pour confirmer
          </label>
          <Input
            id="purge-confirmation"
            value={phrase}
            onChange={(e) => onPhraseChange(e.target.value)}
            autoComplete="off"
            aria-describedby="purge-confirmation-help"
          />
          <p id="purge-confirmation-help" className="text-xs text-muted-foreground">
            Le bouton reste désactivé tant que le mot exact n’est pas saisi.
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>Annuler</Button>
          <Button
            variant="destructive"
            onClick={onConfirm}
            disabled={!confirmed || busy}
            data-testid="retention-purge-confirm"
          >
            {busy ? 'Purge…' : 'Purger définitivement'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * Conteneur : une seule porte d'entrée, un seul état. Le journal est lu par
 * curseur (pas d'offset instable) et la rétention est relue après chaque
 * changement de politique.
 */
export function CompliancePage() {
  const { toast } = useToast();
  const [filters, setFilters] = useState<AuditFilters>({ ...EMPTY_AUDIT_FILTERS });
  /**
   * Filtres réellement envoyés à la page courante. Le brouillon peut changer
   * sans « Appliquer » : paginer avec le brouillon ferait sauter des lignes
   * sans que l'utilisateur l'ait demandé.
   */
  const [appliedFilters, setAppliedFilters] = useState<AuditFilters>({ ...EMPTY_AUDIT_FILTERS });
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [auditPage, setAuditPage] = useState<AuditPage | null>(null);
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [actors, setActors] = useState<ActorOption[]>([]);
  const [retentionDraft, setRetentionDraft] = useState<RetentionDraft>({ ...EMPTY_RETENTION_DRAFT });
  const [loading, setLoading] = useState(true);
  const [previewingRetention, setPreviewingRetention] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'optouts' | 'audit' | null>(null);
  const [busy, setBusy] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgePhrase, setPurgePhrase] = useState('');

  const cursor = cursorStack[cursorStack.length - 1];

  const loadAudit = useCallback(async (nextFilters: AuditFilters, nextCursor: string | null) => {
    setLoading(true);
    try {
      const page = await fetchAuditPage(nextFilters, nextCursor, AUDIT_PAGE_LIMIT);
      setAuditPage(page);
      setAuditError(null);
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      // La page déjà lue reste affichée : une panne ne vide pas la preuve.
      setAuditError(userFacingErrorMessage(err, 'Impossible de charger le journal d’audit.'));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRetention = useCallback(async (days?: RetentionDays) => {
    setPreviewingRetention(true);
    try {
      const value = await fetchRetentionPreview(days);
      setPreview(value);
      setRetentionDraft(retentionDraftFromPreview(value));
      setRetentionError(null);
    } catch (err) {
      // Aucune valeur 90/365 inventée : le brouillon reste vide si rien n'a
      // encore été lu, et les valeurs précédentes survivent à un rafraîchissement raté.
      setRetentionError(userFacingErrorMessage(err, 'Impossible de lire la durée de conservation.'));
    } finally {
      setPreviewingRetention(false);
    }
  }, []);

  const loadActors = useCallback(async () => {
    try {
      const users = await api.auth.users();
      setActors((users || []).map((user: TeamUser) => ({ id: user.id, name: user.name })));
    } catch {
      // Le filtre acteur reste utilisable à vide ; le journal n'est pas bloqué.
    }
  }, []);

  useEffect(() => {
    void loadActors();
    void loadRetention();
    void loadAudit(EMPTY_AUDIT_FILTERS, null);
  }, [loadActors, loadRetention, loadAudit]);

  const applyFilters = () => {
    setAppliedFilters(filters);
    setCursorStack([null]);
    void loadAudit(filters, null);
  };

  const resetFilters = () => {
    const empty = { ...EMPTY_AUDIT_FILTERS };
    setFilters(empty);
    setAppliedFilters(empty);
    setCursorStack([null]);
    void loadAudit(empty, null);
  };

  const goNext = () => {
    const next = auditPage?.nextCursor ?? null;
    if (!next) return;
    setCursorStack((prev) => [...prev, next]);
    void loadAudit(appliedFilters, next);
  };

  const goPrevious = () => {
    if (cursorStack.length <= 1) return;
    const nextStack = cursorStack.slice(0, -1);
    setCursorStack(nextStack);
    void loadAudit(appliedFilters, nextStack[nextStack.length - 1]);
  };

  const previewRetention = () => {
    const days = parseRetentionDraft(retentionDraft);
    if (!days) {
      setActionError('Indiquez des durées de conservation valides (1 à 3650 jours).');
      return;
    }
    setActionError(null);
    void loadRetention(days);
  };

  const requestPurge = () => {
    if (!preview || preview.events + preview.audit === 0) return;
    const dirty = retentionDraft.eventsDays !== String(preview.eventsDays)
      || retentionDraft.auditDays !== String(preview.auditDays);
    if (dirty) {
      setActionError('Actualisez l’aperçu de la durée de conservation avant de purger.');
      return;
    }
    setPurgePhrase('');
    setActionError(null);
    setPurgeOpen(true);
  };

  const confirmPurge = async () => {
    if (!preview || !isPurgeConfirmed(purgePhrase)) return;
    const days = { eventsDays: preview.eventsDays, auditDays: preview.auditDays };
    setBusy(true);
    setActionError(null);
    try {
      await api.retentionPurge({ confirm: true, ...days });
      setPurgeOpen(false);
      // Après une purge, la page courante peut être devenue vide : on repart
      // de la première page, avec les filtres réellement appliqués.
      setCursorStack([null]);
      await Promise.all([loadAudit(appliedFilters, null), loadRetention(days)]);
      toast('Purge des données effectuée.', 'success');
    } catch (err) {
      const message = userFacingErrorMessage(err, 'Purge impossible.');
      setActionError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  // window.open() n'envoie pas l'en-tête Authorization : on passe par le client API (jeton + VITE_API_URL).
  const runExport = async (kind: 'optouts' | 'audit') => {
    const label = kind === 'optouts' ? 'Export des refus de contact' : 'Export du journal d’audit';
    setExporting(kind);
    setActionError(null);
    try {
      const { filename } = kind === 'optouts'
        ? await api.exportOptoutsCsv()
        : await api.exportAuditCsv();
      toast(`${label} téléchargé (${filename})`, 'success');
    } catch (err) {
      const message = `${label} impossible : ${userFacingErrorMessage(err, 'erreur inconnue.')}`;
      setActionError(message);
      toast(message, 'error');
    } finally {
      setExporting(null);
    }
  };

  const error = [auditError, retentionError].filter(Boolean).join(' ') || null;

  return (
    <>
      <ComplianceView
        preview={preview}
        auditPage={auditPage}
        filters={filters}
        onFiltersChange={setFilters}
        onApplyFilters={applyFilters}
        onResetFilters={resetFilters}
        actorOptions={actors}
        pageIndex={cursorStack.length - 1}
        canPrevious={cursorStack.length > 1}
        canNext={Boolean(auditPage?.hasMore && auditPage.nextCursor)}
        onPreviousPage={goPrevious}
        onNextPage={goNext}
        retentionDraft={retentionDraft}
        onRetentionDraftChange={setRetentionDraft}
        onPreviewRetention={previewRetention}
        previewingRetention={previewingRetention}
        loading={loading}
        error={error}
        actionError={actionError}
        lastUpdated={lastUpdated}
        exporting={exporting}
        busy={busy}
        onRetry={() => {
          void loadAudit(appliedFilters, cursor);
          void loadRetention(parseRetentionDraft(retentionDraft) ?? undefined);
        }}
        onExport={(kind) => void runExport(kind)}
        onPurgeRequest={requestPurge}
      />
      <PurgeDialog
        open={purgeOpen}
        preview={preview}
        days={preview ? { eventsDays: preview.eventsDays, auditDays: preview.auditDays } : null}
        phrase={purgePhrase}
        onPhraseChange={setPurgePhrase}
        onConfirm={() => void confirmPurge()}
        onClose={() => setPurgeOpen(false)}
        busy={busy}
      />
    </>
  );
}
