import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  GraduationCap,
  Inbox,
  RefreshCw,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { ErrorState } from '../components/ui/error-state';
import { ActionsPanel, type ActionItem, type DemoActionItem } from '../components/bits/ActionsPanel';
import { api, userFacingErrorMessage, type TrainingAdminOverview } from '../lib/api';
import { subscribeLiveStream } from '../hooks/useLiveEvents';
import type { Contact } from '../types';

type ActionsPayload = {
  total: number;
  counts: { followup: number; stale_quote: number; cold_hot: number };
  thresholds: { staleQuoteAfterDays: number; coldHotAfterDays: number };
  items: ActionItem[];
  note?: string;
};

type UnassignedPayload = { contacts: Contact[]; total: number };

export interface AdminTodayData {
  actions: ActionsPayload | null;
  training: TrainingAdminOverview | null;
  unassigned: UnassignedPayload | null;
  /** Démos actives, affichées dans le quatrième groupe d'« À faire ». */
  demos?: DemoActionItem[] | null;
}

export interface AdminTodayErrors {
  actions?: string;
  training?: string;
  unassigned?: string;
  demos?: string;
}

export interface AdminTodayViewProps {
  data: AdminTodayData;
  errors: AdminTodayErrors;
  loading: boolean;
  lastUpdated: string | null;
  /** Réessai après un échec initial. */
  onRetry: () => void;
  /** Rafraîchissement manuel (les données déjà chargées restent visibles). */
  onRefresh: () => void;
  today?: string;
}

/** Heure courte « dernière mise à jour ». */
export function formatAdminTodayTimestamp(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
}

/**
 * MA JOURNÉE — ADMIN, rendu PUR.
 *
 * Chaque source a son propre état d'erreur. Un échec de `training` ne doit
 * jamais se lire « Aucun agent bloqué » : l'absence de données et l'absence
 * d'agents bloqués sont deux faits différents. Idem pour les actions et les
 * prospects non assignés.
 */
export function AdminTodayView({
  data,
  errors,
  loading,
  lastUpdated,
  onRetry,
  onRefresh,
  today,
}: AdminTodayViewProps) {
  const { actions, training, unassigned } = data;
  const demos = data.demos ?? [];
  const errorList = [errors.actions, errors.training, errors.unassigned].filter(
    (value): value is string => Boolean(value),
  );
  const nothingLoaded = !actions && !training && !unassigned && !data.demos;
  const lastUpdatedLabel = formatAdminTodayTimestamp(lastUpdated);
  const dateLabel = today ?? new Date().toLocaleDateString('fr-CH', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  if (errorList.length > 0 && nothingLoaded) {
    return (
      <ErrorState
        variant="page"
        title="Impossible de charger votre journée"
        description={errorList.join(' ')}
        onRetry={onRetry}
      />
    );
  }

  const blocked = training?.global.blocked ?? null;
  const pendingRoleplays = training?.global.pendingRoleplays ?? null;
  const trainingUnavailable = Boolean(errors.training) && !training;
  const actionsUnavailable = Boolean(errors.actions) && !actions;
  const demosUnavailable = Boolean(errors.demos) && !data.demos;
  const unassignedUnavailable = Boolean(errors.unassigned) && !unassigned;
  const hasDemoWork = demos.length > 0;
  const hasActionWork = Boolean(actions && actions.items.length > 0);
  const showActionsPanel = hasActionWork || hasDemoWork;

  return (
    <div className="space-y-6" data-testid="admin-today">
      <div className="flex flex-wrap items-start justify-between gap-3 px-1">
        <div>
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Ma journée</h1>
          <p className="text-sm text-muted-foreground">
            {dateLabel} · ce qui m&apos;attend personnellement aujourd&apos;hui.
          </p>
          {lastUpdatedLabel && (
            <p className="text-xs text-muted-foreground">Dernière mise à jour : {lastUpdatedLabel}</p>
          )}
        </div>
        <Button variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Actualiser
        </Button>
      </div>

      {errorList.length > 0 && (
        <ErrorState
          variant="inline"
          title="Certaines données de votre journée sont indisponibles"
          description={
            <span>
              {errorList.join(' ')} Les blocs déjà chargés restent affichés.
            </span>
          }
          onRetry={onRetry}
        />
      )}

      {showActionsPanel ? (
        <>
          {actionsUnavailable && (
            <p role="alert" className="px-1 text-xs text-destructive">
              Actions dues indisponibles : {errors.actions}
            </p>
          )}
          <ActionsPanel
            items={actions?.items ?? []}
            thresholds={actions?.thresholds}
            demos={demos}
          />
        </>
      ) : actionsUnavailable && !hasDemoWork ? (
        <ErrorState
          variant="inline"
          title="Actions dues indisponibles"
          description={errors.actions}
          onRetry={onRetry}
        />
      ) : !loading && actions ? (
        <Card>
          <CardContent className="flex items-center gap-3 p-5 text-sm text-muted-foreground">
            <CheckCircle2 className="h-5 w-5 text-success" aria-hidden="true" />
            {errors.actions
              ? 'Aucune action due lors de la dernière lecture réussie.'
              : 'Aucune action due dans les critères actuels. Les prospects non assignés restent visibles ci-dessous.'}
          </CardContent>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">Chargement des actions dues…</p>
      )}

      {demosUnavailable && (
        <ErrorState
          variant="inline"
          title="Démos indisponibles"
          description={errors.demos}
          onRetry={onRetry}
        />
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <ShortcutCard
          icon={Users}
          title="Prospects non assignés"
          value={unassigned?.total ?? null}
          description={
            unassignedUnavailable
              ? 'Indisponible — la liste n’a pas pu être lue.'
              : 'À couvrir ou à laisser dans la file partagée.'
          }
          to="/contacts?assignedTo=unassigned"
          linkLabel="Ouvrir les prospects"
        />
        <ShortcutCard
          icon={ShieldAlert}
          title="Certifications bloquées"
          value={blocked}
          description={
            trainingUnavailable
              ? 'Indisponible — la formation n’a pas pu être lue.'
              : 'Agents qui ne peuvent pas encore travailler.'
          }
          to="/admin/formation"
          linkLabel="Ouvrir la formation"
        />
        <ShortcutCard
          icon={ClipboardCheck}
          title="Jeux de rôle à relire"
          value={pendingRoleplays}
          description={
            trainingUnavailable
              ? 'Indisponible — la formation n’a pas pu être lue.'
              : 'Décisions de certification en attente.'
          }
          to="/admin/formation"
          linkLabel="Relire"
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Inbox className="h-4 w-4 text-primary" aria-hidden="true" />
              Derniers prospects non assignés
            </CardTitle>
            <CardDescription>
              Les cinq derniers entrants sans propriétaire. Le filtre complet est sur la page
              Prospects.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {unassignedUnavailable ? (
              <ErrorState
                variant="inline"
                title="Prospects non assignés indisponibles"
                description={errors.unassigned}
                onRetry={onRetry}
              />
            ) : !unassigned ? (
              <p className="text-sm text-muted-foreground">Chargement des prospects…</p>
            ) : unassigned.contacts.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {errors.unassigned
                  ? 'Aucun prospect non assigné lors de la dernière lecture réussie.'
                  : 'Aucun prospect non assigné.'}
              </p>
            ) : (
              <ul className="divide-y">
                {unassigned.contacts.map((contact) => (
                  <li key={contact.id} className="flex items-center gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      <Link
                        to={`/contacts/${contact.id}`}
                        className="truncate text-sm font-medium hover:underline"
                      >
                        {contact.businessName}
                      </Link>
                      <p className="truncate text-xs text-muted-foreground">
                        {[contact.city, contact.phone].filter(Boolean).join(' · ') || 'Coordonnées absentes'}
                      </p>
                    </div>
                    <Button asChild size="sm" variant="ghost">
                      <Link to={`/contacts/${contact.id}`} aria-label={`Ouvrir ${contact.businessName}`}>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
              Agents à certifier
            </CardTitle>
            <CardDescription>
              Les premiers blocages à traiter. La console Formation donne le détail et les
              actions.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {trainingUnavailable ? (
              <ErrorState
                variant="inline"
                title="Certifications indisponibles"
                description={errors.training}
                onRetry={onRetry}
              />
            ) : !training ? (
              <p className="text-sm text-muted-foreground">Chargement des certifications…</p>
            ) : training.blockingList.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {errors.training
                  ? 'Aucun agent bloqué lors de la dernière lecture réussie.'
                  : 'Aucun agent bloqué.'}
              </p>
            ) : (
              <ul className="space-y-3">
                {training.blockingList.slice(0, 5).map((entry) => (
                  <li key={entry.userId} className="rounded-lg border border-border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Link to={`/admin/agents/${entry.userId}`} className="text-sm font-medium hover:underline">
                        {entry.name}
                      </Link>
                      <Badge variant="warning">Bloqué</Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{entry.blockReason}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

/**
 * MA JOURNÉE — ADMIN.
 *
 * Distincte du Pilotage (`/admin/pilotage`, l'accueil admin) : ici, l'admin ne
 * lit pas les KPI de l'équipe, il voit ce qui l'attend PERSONNELLEMENT
 * aujourd'hui. Les
 * données viennent du serveur (actions dues, prospects non assignés,
 * certifications) ; aucun compteur n'est recalculé dans le navigateur.
 */
export function AdminTodayPage() {
  const [actions, setActions] = useState<ActionsPayload | null>(null);
  const [training, setTraining] = useState<TrainingAdminOverview | null>(null);
  const [unassigned, setUnassigned] = useState<UnassignedPayload | null>(null);
  const [demos, setDemos] = useState<DemoActionItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<AdminTodayErrors>({});
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  /**
   * `allSettled` plutôt que `all` : chaque bloc a son état d'erreur. Un échec
   * de la formation ne doit ni vider les actions ni faire croire que personne
   * n'est bloqué.
   */
  const load = useCallback(async () => {
    setLoading(true);
    // Un réessai repart proprement : les erreurs de la tentative précédente
    // ne restent pas affichées pendant que la nouvelle lecture court.
    setErrors({});
    const [due, overview, unassignedPage, demoPage] = await Promise.allSettled([
      api.dashboard.actions(),
      api.adminTraining.overview(),
      api.contacts.list({
        assignedTo: 'unassigned',
        page: '1',
        limit: '5',
        archived: 'exclude',
        dnc: 'exclude',
      }),
      api.demos.active(),
    ]);

    const nextErrors: AdminTodayErrors = {};
    if (due.status === 'fulfilled') setActions(due.value);
    else nextErrors.actions = userFacingErrorMessage(due.reason, 'Impossible de charger les actions dues.');

    if (overview.status === 'fulfilled') setTraining(overview.value);
    else nextErrors.training = userFacingErrorMessage(overview.reason, 'Impossible de charger les certifications.');

    if (unassignedPage.status === 'fulfilled') {
      setUnassigned({
        contacts: (unassignedPage.value.contacts ?? []) as Contact[],
        total: Number(unassignedPage.value.total ?? 0),
      });
    } else {
      nextErrors.unassigned = userFacingErrorMessage(
        unassignedPage.reason,
        'Impossible de charger les prospects non assignés.',
      );
    }

    if (demoPage.status === 'fulfilled') {
      setDemos(
        (demoPage.value.requests ?? []).map((request) => ({
          id: request.id,
          contactId: request.contactId,
          contactName: request.contactName ?? null,
          note: request.note ?? '',
          status: request.status,
          requestedByName: request.requestedByName ?? null,
          createdAt: request.createdAt,
          link: `/contacts/${request.contactId}`,
        })),
      );
    } else {
      nextErrors.demos = userFacingErrorMessage(demoPage.reason, 'Impossible de charger les démos à préparer.');
    }

    setErrors(nextErrors);
    if ([due, overview, unassignedPage, demoPage].some((result) => result.status === 'fulfilled')) {
      setLastUpdated(new Date().toISOString());
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
    // La file et les certifications bougent pendant la journée. Un
    // rafraîchissement discret évite de devoir recharger la page.
    const timer = setInterval(() => void load(), 120_000);
    // Une demande de démo doit apparaître dans « À faire » sans attendre le
    // prochain tick : le SSE porte le même kind que la carte Supervision.
    const off = subscribeLiveStream({
      events: {
        activity: (event) => {
          try {
            const payload = JSON.parse(event.data) as { kind?: string };
            if (payload.kind === 'demo.requested' || payload.kind === 'demo.updated') {
              void load();
            }
          } catch {
            /* charge utile illisible : le polling reprend */
          }
        },
      },
    });
    return () => {
      clearInterval(timer);
      off();
    };
  }, [load]);

  return (
    <AdminTodayView
      data={{ actions, training, unassigned, demos }}
      errors={errors}
      loading={loading}
      lastUpdated={lastUpdated}
      onRetry={() => void load()}
      onRefresh={() => void load()}
    />
  );
}

function ShortcutCard({
  icon: Icon,
  title,
  value,
  description,
  to,
  linkLabel,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  value: number | null;
  description: string;
  to: string;
  linkLabel: string;
}) {
  return (
    <Card className="h-full">
      <CardContent className="flex h-full flex-col p-5">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
          <p className="text-sm font-medium text-muted-foreground">{title}</p>
        </div>
        <p className="mt-3 font-mono text-3xl font-semibold tabular-nums">
          {value === null ? '—' : value.toLocaleString('fr-CH')}
        </p>
        <p className="mt-1 flex-1 text-xs text-muted-foreground">{description}</p>
        <Button asChild variant="outline" size="sm" className="mt-4 self-start">
          <Link to={to}>{linkLabel}</Link>
        </Button>
      </CardContent>
    </Card>
  );
}
