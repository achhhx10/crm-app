import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  RefreshCw,
  SearchX,
  ShieldCheck,
  Undo2,
  UserRoundCheck,
  Users,
  UserX,
} from 'lucide-react';
import {
  api,
  ApiError,
  invalidateApiCache,
  repLabel,
  type AttributionFilters,
  type AttributionOwnerFilter,
  type BulkAssignFilterPreview,
  type FiltreSite,
  type TeamUser,
} from '../lib/api';
import { roleLabel } from '../lib/permissions';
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
 * Un seul écran pour filtrer, vérifier le périmètre, puis confier les fiches à
 * UN agent (ou les remettre au pool partagé). Le parcours est en trois temps :
 *
 *   1. périmètre (filtres) + destinataire ;
 *   2. APERÇU en lecture seule — rien n'est écrit ;
 *   3. confirmation, puis annulation possible pendant 5 minutes.
 *
 * Règles de produit portées par l'API et rendues lisibles ici :
 *   • archivés/fusionnés : jamais déplacés ;
 *   • fiches déjà travaillées (appel, affaire, RDV, session, claim actif) :
 *     protégées par défaut ;
 *   • fiches détenues par un autre agent : protégées par défaut ;
 *   • plafond de 5 000 prospects par lot.
 *
 * Aucune écriture optimiste : le compteur affiché et le panneau d'annulation
 * viennent tous deux de la réponse du serveur.
 */

/** Fenêtre d'annulation garantie par `POST /contacts/bulk-assign/:id/undo`. */
export const ATTRIBUTION_UNDO_WINDOW_MS = 5 * 60 * 1000;

/** Statut de propriété actuel proposé par le filtre. */
type OwnerStatus = 'unassigned' | 'all' | 'agent';

interface AppliedBatch {
  batchId: string;
  changed: number;
  targetId: number | null;
  targetName: string | null;
  appliedAt: number;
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
          || 'La base a changé depuis l’aperçu : le nombre de prospects ne correspond plus. Relancez l’aperçu.';
      case 410:
        return serverMessage || 'La fenêtre d’annulation de 5 minutes est écoulée.';
      case 422:
        return serverMessage || 'Le plafond d’attribution est dépassé : affinez les filtres.';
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

/** Option de destinataire : `''` = pas encore choisi, `'none'` = pool partagé. */
type TargetValue = '' | 'none' | string;

/** Compteur affiché dans l'aperçu. */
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
      <p className="mt-0.5 text-xl font-semibold tabular-nums">{value.toLocaleString('fr-CH')}</p>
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

export function AdminAttributionPage() {
  const { toast } = useToast();

  // --- Référentiels ------------------------------------------------------
  const [roster, setRoster] = useState<TeamUser[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [cities, setCities] = useState<string[]>([]);
  const [activities, setActivities] = useState<string[]>([]);

  // --- Filtres -----------------------------------------------------------
  const [ownerStatus, setOwnerStatus] = useState<OwnerStatus>('unassigned');
  const [ownerId, setOwnerId] = useState('');
  const [city, setCity] = useState('');
  const [activity, setActivity] = useState('');
  const [site, setSite] = useState<FiltreSite>('tous');
  const [hasPhone, setHasPhone] = useState(false);
  const [search, setSearch] = useState('');

  // --- Cible -------------------------------------------------------------
  const [target, setTarget] = useState<TargetValue>('');

  // --- Aperçu / application ---------------------------------------------
  const [preview, setPreview] = useState<{ data: BulkAssignFilterPreview; key: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [lastBatch, setLastBatch] = useState<AppliedBatch | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const loadAgents = useCallback(async () => {
    setAgentsLoading(true);
    setAgentsError(null);
    try {
      const users = await api.auth.users();
      // On conserve TOUT le roster (désactivés et admins compris) pour le
      // filtre « portefeuille actuel » : un compte parti ou administrateur peut
      // encore détenir des fiches qu'il faut pouvoir retirer. La cible, elle,
      // est strictement filtrée sur les agents actifs plus bas.
      setRoster(users);
    } catch (err) {
      setRoster([]);
      setAgentsError(attributionErrorMessage(err));
    } finally {
      setAgentsLoading(false);
    }
  }, []);

  /**
   * Rafraîchit les portefeuilles APRÈS une écriture confirmée. Silencieux :
   * l'écran ne doit pas repasser en chargement pour une simple actualisation
   * de compteur, et aucune valeur n'est affichée avant la réponse serveur.
   */
  const refreshAgentsQuietly = useCallback(() => {
    invalidateApiCache('auth.users');
    api.auth.users()
      .then((nextRoster) => setRoster(nextRoster))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  useEffect(() => {
    let cancelled = false;
    // Les référentiels ville/activité sont une commodité de saisie : leur
    // échec ne bloque pas l'écran, les champs restent libres.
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

  // Compte à rebours de la fenêtre d'annulation : un seul intervalle, actif
  // uniquement tant qu'un lot annulable est affiché.
  useEffect(() => {
    if (!lastBatch) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [lastBatch]);

  const filters = useMemo<AttributionFilters>(() => {
    const ownerFilter: AttributionOwnerFilter | undefined =
      ownerStatus === 'unassigned'
        ? null
        : ownerStatus === 'all'
          ? 'all'
          : ownerId
            ? Number(ownerId)
            : undefined;

    const next: AttributionFilters = {};
    if (ownerFilter !== undefined) next.assignedTo = ownerFilter;
    if (city.trim()) next.city = city.trim();
    if (activity.trim()) next.activity = activity.trim();
    if (site !== 'tous') next.site = site;
    if (hasPhone) next.hasPhone = true;
    if (search.trim()) next.q = search.trim();
    return next;
  }, [ownerStatus, ownerId, city, activity, site, hasPhone, search]);

  const activeAgents = useMemo(
    () => roster.filter((user) => user.role === 'agent' && !user.disabledAt),
    [roster],
  );
  const targetId: number | null = target === 'none' || target === '' ? null : Number(target);
  const selectedAgent = useMemo(
    () => activeAgents.find((agent) => String(agent.id) === target) ?? null,
    [activeAgents, target],
  );
  // Un filtre « portefeuille d'un agent » sans agent choisi ne décrit rien :
  // l'aperçu est bloqué plutôt que d'élargir silencieusement à tous.
  const ownerFilterReady = ownerStatus !== 'agent' || ownerId !== '';

  /**
   * Empreinte du périmètre + de la cible. Un aperçu ne vaut que pour CETTE
   * empreinte : changer un filtre ou le destinataire désactive la confirmation
   * au lieu de laisser un nombre devenu faux sous le bouton.
   */
  const currentKey = useMemo(
    () => JSON.stringify({ filters, target: target === '' ? null : target }),
    [filters, target],
  );
  const previewMatches = preview !== null && preview.key === currentKey;

  const runPreview = async () => {
    if (target === '' || !ownerFilterReady) return;
    const key = currentKey;
    setPreviewing(true);
    setPreviewError(null);
    setApplyError(null);
    try {
      const data = await api.contacts.bulkAssignFilterPreview({
        filters,
        assignedTo: targetId,
        reassignWorked: false,
      });
      setPreview({ data, key });
    } catch (err) {
      setPreview(null);
      setPreviewError(attributionErrorMessage(err));
    } finally {
      setPreviewing(false);
    }
  };

  const canPreview = target !== '' && ownerFilterReady && !previewing;

  const canApply =
    previewMatches
    && preview !== null
    && target !== ''
    && ownerFilterReady
    && preview.data.assignable > 0
    && !preview.data.overCap
    && !previewing
    && !applying;

  const apply = async () => {
    if (!preview || !previewMatches || target === '') return;
    setApplying(true);
    setApplyError(null);
    try {
      const result = await api.contacts.bulkAssignFilter({
        filters,
        assignedTo: targetId,
        expectedCount: preview.data.assignable,
        confirm: true,
      });

      const targetName = targetId === null ? null : selectedAgent?.name ?? null;
      if (result.changed > 0) {
        setLastBatch({
          batchId: result.batchId,
          changed: result.changed,
          targetId,
          targetName,
          appliedAt: Date.now(),
        });
      } else {
        setLastBatch(null);
      }

      if (targetId === null) {
        toast(`${result.changed} prospect(s) remis au pool partagé.`, 'success');
      } else {
        toast(
          `${result.changed} prospect(s) attribué(s) à ${targetName ?? 'cet agent'}.`,
          'success',
        );
      }

      // L'aperçu ne décrit plus la base : on le retire pour forcer une relecture
      // avant toute nouvelle application.
      setPreview(null);
      refreshAgentsQuietly();
    } catch (err) {
      const message = attributionErrorMessage(err);
      setApplyError(message);
      toast(message, 'error');
      // 409/422 : le périmètre affiché n'est plus valide. Le retirer évite de
      // laisser un nombre faux sous un bouton encore cliquable.
      if (err instanceof ApiError && (err.status === 409 || err.status === 422)) {
        setPreview(null);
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
        `${result.restored} prospect(s) restauré(s)`
          + (result.skipped > 0 ? `, ${result.skipped} ignoré(s).` : '.'),
        'success',
      );
      setLastBatch(null);
      refreshAgentsQuietly();
    } catch (err) {
      const message = attributionErrorMessage(err);
      setUndoError(message);
      toast(message, 'error');
      if (err instanceof ApiError) {
        const conflicted = err.payload !== null && 'conflicts' in err.payload;
        // Lot expiré ou déjà annulé : plus rien à proposer.
        if (err.status === 410 || (err.status === 409 && !conflicted)) setLastBatch(null);
      }
    } finally {
      setUndoing(false);
    }
  };

  const remainingMs = lastBatch
    ? Math.max(0, lastBatch.appliedAt + ATTRIBUTION_UNDO_WINDOW_MS - now)
    : 0;
  const undoOpen = lastBatch !== null && remainingMs > 0;

  const ownerStatusOptions: Array<{ value: OwnerStatus; label: string }> = [
    { value: 'unassigned', label: 'Non assignés (pool partagé)' },
    { value: 'all', label: 'Tous les prospects' },
    { value: 'agent', label: 'Portefeuille d’un agent' },
  ];

  return (
    <div className="space-y-4" data-testid="admin-attribution-page">
      <PageHeader
        icon={UserRoundCheck}
        title="Attribution des prospects"
        subtitle={
          <>
            Filtrez les prospects, vérifiez le nombre exact qui sera déplacé, puis confiez-les à
            un seul agent. Les fiches archivées, déjà travaillées ou détenues par un autre agent
            sont protégées par défaut. Plafond : 5 000 prospects par opération, annulation
            possible pendant 5 minutes.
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
                {lastBatch.changed.toLocaleString('fr-CH')} prospect(s){' '}
                {lastBatch.targetId === null
                  ? 'remis au pool partagé'
                  : `attribués à ${lastBatch.targetName ?? `compte #${lastBatch.targetId}`}`}
                .
              </p>
              <p className="text-xs text-muted-foreground">
                {undoOpen
                  ? `Annulation possible encore ${formatUndoCountdown(remainingMs)}.`
                  : 'La fenêtre d’annulation de 5 minutes est écoulée ; l’historique conserve la trace du lot.'}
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
              <Button variant="ghost" size="sm" onClick={() => setLastBatch(null)}>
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

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Eye className="h-4 w-4 text-primary" aria-hidden="true" />
              Périmètre
            </CardTitle>
            <CardDescription>
              Les filtres décrivent l’état ACTUEL des fiches. « Non assignés » est le choix par
              défaut pour vider le pool partagé ; « Portefeuille d’un agent » permet de retirer
              ou de transférer un portefeuille précis.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="attribution-owner-status" className="text-sm font-medium">
                  Statut de propriété
                </label>
                <Select
                  id="attribution-owner-status"
                  className="mt-1"
                  value={ownerStatus}
                  onChange={(event) => setOwnerStatus(event.target.value as OwnerStatus)}
                >
                  {ownerStatusOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </div>

              {ownerStatus === 'agent' && (
                <div>
                  <label htmlFor="attribution-owner" className="text-sm font-medium">
                    Portefeuille actuel
                  </label>
                  <Select
                    id="attribution-owner"
                    className="mt-1"
                    value={ownerId}
                    onChange={(event) => setOwnerId(event.target.value)}
                  >
                    <option value="">Choisir un compte…</option>
                    {roster.map((agent) => (
                      <option key={agent.id} value={String(agent.id)}>
                        {repLabel(agent)}
                        {agent.role === 'agent' ? '' : ` (${roleLabel(agent.role)})`}
                        {typeof agent.prospectsActifs === 'number'
                          ? ` — ${agent.prospectsActifs.toLocaleString('fr-CH')} prospect(s)`
                          : ''}
                      </option>
                    ))}
                  </Select>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Nécessaire pour retirer ou transférer un portefeuille précis : le serveur
                    protège les fiches des autres agents.
                  </p>
                </div>
              )}

              <div>
                <label htmlFor="attribution-city" className="text-sm font-medium">
                  Ville
                </label>
                <Input
                  id="attribution-city"
                  list="attribution-cities"
                  className="mt-1"
                  value={city}
                  onChange={(event) => setCity(event.target.value)}
                  placeholder="Toutes les villes"
                  autoComplete="off"
                />
                <datalist id="attribution-cities">
                  {cities.map((value) => (
                    <option key={value} value={value} />
                  ))}
                </datalist>
              </div>

              <div>
                <label htmlFor="attribution-activity" className="text-sm font-medium">
                  Activité
                </label>
                <Input
                  id="attribution-activity"
                  list="attribution-activities"
                  className="mt-1"
                  value={activity}
                  onChange={(event) => setActivity(event.target.value)}
                  placeholder="Toutes les activités"
                  autoComplete="off"
                />
                <datalist id="attribution-activities">
                  {activities.map((value) => (
                    <option key={value} value={value} />
                  ))}
                </datalist>
              </div>

              <div>
                <label htmlFor="attribution-site" className="text-sm font-medium">
                  Site internet
                </label>
                <Select
                  id="attribution-site"
                  className="mt-1"
                  value={site}
                  onChange={(event) => setSite(event.target.value as FiltreSite)}
                >
                  <option value="tous">Tous</option>
                  <option value="avec">Avec site</option>
                  <option value="sans">Sans site</option>
                </Select>
              </div>

              <div>
                <span className="mb-1 block text-sm font-medium">Téléphone</span>
                <label
                  htmlFor="attribution-has-phone"
                  className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-input bg-background px-3 text-sm ${FOCUS_RING}`}
                >
                  <input
                    id="attribution-has-phone"
                    type="checkbox"
                    checked={hasPhone}
                    onChange={(event) => setHasPhone(event.target.checked)}
                    className="h-4 w-4 rounded border-input accent-primary"
                  />
                  Téléphone présent uniquement
                </label>
              </div>

              <div>
                <label htmlFor="attribution-search" className="text-sm font-medium">
                  Recherche
                </label>
                <Input
                  id="attribution-search"
                  className="mt-1"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Nom, contact, e-mail, ville…"
                />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users className="h-4 w-4 text-primary" aria-hidden="true" />
              Destinataire
            </CardTitle>
            <CardDescription>
              Un seul agent actif par opération. Choisissez « Personne » pour retirer les
              prospects et les remettre au pool partagé.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {agentsLoading ? (
              <>
                <Skeleton className="h-11 w-full" />
                <Skeleton variant="text" className="w-2/3" />
              </>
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
                title="Aucun agent actif"
                description="Activez un compte agent avant de lui confier des prospects."
              />
            ) : (
              <>
                <label htmlFor="attribution-target" className="text-sm font-medium">
                  Agent cible
                </label>
                <Select
                  id="attribution-target"
                  value={target}
                  onChange={(event) => setTarget(event.target.value)}
                >
                  <option value="">Choisir un agent…</option>
                  {activeAgents.map((agent) => (
                    <option key={agent.id} value={String(agent.id)}>
                      {agent.name}
                      {typeof agent.prospectsActifs === 'number'
                        ? ` — ${agent.prospectsActifs.toLocaleString('fr-CH')} prospect(s) actif(s)`
                        : ''}
                    </option>
                  ))}
                  <option value="none">Personne (retour au pool partagé)</option>
                </Select>

                {selectedAgent && typeof selectedAgent.prospectsActifs === 'number' && (
                  <p className="text-xs text-muted-foreground">
                    Portefeuille actuel de {selectedAgent.name} :{' '}
                    <span className="font-medium tabular-nums text-foreground">
                      {selectedAgent.prospectsActifs.toLocaleString('fr-CH')}
                    </span>{' '}
                    prospect(s) actif(s).
                  </p>
                )}
                {target === 'none' && (
                  <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                    Les prospects sélectionnés n’auront plus de propriétaire : ils reviendront
                    dans la file partagée.
                  </p>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <Card data-testid="attribution-preview-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
            Aperçu avant attribution
          </CardTitle>
          <CardDescription>
            Rien n’est écrit tant que vous n’avez pas confirmé. L’aperçu relit exactement les
            mêmes filtres et protège les fiches déjà travaillées.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void runPreview()}
              disabled={!canPreview}
              loading={previewing}
              data-testid="attribution-preview-button"
            >
              <Eye className="mr-1 h-4 w-4" aria-hidden="true" />
              Prévisualiser
            </Button>
            {target === '' && (
              <span className="text-xs text-muted-foreground">
                Choisissez d’abord un destinataire.
              </span>
            )}
            {!ownerFilterReady && (
              <span className="text-xs text-muted-foreground">
                Choisissez d’abord le portefeuille à filtrer.
              </span>
            )}
          </div>

          {previewError && (
            <ErrorBanner
              message={previewError}
              onRetry={() => void runPreview()}
              retrying={previewing}
              testId="attribution-preview-error"
            />
          )}

          {previewing && (
            <div className="space-y-2" data-testid="attribution-preview-loading">
              <Skeleton variant="row" />
              <Skeleton variant="row" />
              <Skeleton variant="row" />
            </div>
          )}

          {!previewing && !preview && !previewError && (
            <div className="flex items-center gap-2 rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
              <Eye className="h-4 w-4 shrink-0" aria-hidden="true" />
              Lancez « Prévisualiser » pour connaître le nombre exact de prospects concernés.
            </div>
          )}

          {preview && (
            <div className="space-y-3" data-testid="attribution-preview-result">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
                <PreviewStat label="Filtrés" value={preview.data.matched} testId="preview-matched" />
                <PreviewStat
                  label="Assignables"
                  value={preview.data.assignable}
                  tone={preview.data.assignable > 0 ? 'primary' : 'warning'}
                  testId="preview-assignable"
                />
                <PreviewStat
                  label="Déjà travaillés"
                  value={preview.data.protected.worked}
                  tone="warning"
                  testId="preview-worked"
                />
                <PreviewStat
                  label="Archivés exclus"
                  value={preview.data.protected.archived}
                  testId="preview-archived"
                />
                <PreviewStat
                  label="Autre portefeuille"
                  value={preview.data.protected.otherOwner}
                  tone="warning"
                  testId="preview-other-owner"
                />
              </div>

              <p className="text-xs text-muted-foreground">
                Plafond serveur : {preview.data.cap.toLocaleString('fr-CH')} prospects par lot.
                {preview.data.target
                  ? ` Destination : ${preview.data.target.name}.`
                  : ' Destination : pool partagé (aucun propriétaire).'}
              </p>

              {!previewMatches && (
                <p
                  role="alert"
                  className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
                  data-testid="attribution-preview-stale"
                >
                  Les filtres ou le destinataire ont changé depuis cet aperçu. Relancez
                  « Prévisualiser » avant de confirmer.
                </p>
              )}

              {preview.data.overCap && (
                <p
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                  data-testid="attribution-over-cap"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  Le périmètre dépasse le plafond : affinez les filtres. L’attribution est
                  bloquée avant l’appel.
                </p>
              )}

              {preview.data.assignable === 0 && (
                <EmptyState
                  variant="inline"
                  icon={SearchX}
                  title="Aucun prospect assignable"
                  description="Tous les prospects filtrés sont protégés (archivés, déjà travaillés ou détenus par un autre agent)."
                />
              )}
            </div>
          )}

          {applyError && <ErrorBanner message={applyError} testId="attribution-apply-error" />}

          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
            <Button
              onClick={() => void apply()}
              disabled={!canApply}
              loading={applying}
              data-testid="attribution-confirm"
            >
              <CheckCircle2 className="mr-1 h-4 w-4" aria-hidden="true" />
              {target === 'none' ? 'Confirmer le retrait' : 'Confirmer l’attribution'}
            </Button>
            <p className="text-xs text-muted-foreground">
              {preview === null
                ? 'La confirmation s’active après un aperçu réussi.'
                : !previewMatches
                  ? 'Relancez l’aperçu : le périmètre a changé.'
                  : preview.data.overCap
                    ? 'Plafond dépassé : la confirmation reste désactivée.'
                    : preview.data.assignable === 0
                      ? 'Aucun prospect à attribuer.'
                      : 'Le nombre confirmé est exactement celui de l’aperçu.'}
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
