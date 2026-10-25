import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  CalendarClock,
  GraduationCap,
  ListChecks,
  PhoneCall,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useAuth } from '../lib/auth';
import {
  ApiError,
  api,
  n1StatusKind,
  n1StatusLabel,
  type AdminAgentN1Status,
  type AdminAgentQueueRow,
  type AdminAgentWorkspace,
  type N1StatusKind,
  type PersonalKpis,
} from '../lib/api';

/**
 * VUE AGENT EN LECTURE SEULE — `/admin/agents/:id`.
 *
 * Objectif : permettre à un admin de diagnostiquer/supporter un commercial
 * sans prendre sa place. Cette page ne contient VOLONTAIREMENT aucune action
 * de file (claim, skip, release), aucun bouton d'appel et aucun formulaire de
 * compte rendu. La seule écriture est l'audit serveur de la consultation.
 *
 * Les données viennent de `GET /admin/agents/:id/workspace`, strictement admin,
 * et réutilisent les mêmes sources que le cockpit agent (`/me/summary`,
 * `listAgentClaims`) pour que les chiffres ne divergent jamais.
 */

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

function percent(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)} %`;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Cette vue est réservée aux administrateurs.";
    if (error.status === 404) return "Cet agent n'existe pas ou n'est plus un compte agent.";
    return error.message;
  }
  return error instanceof Error ? error.message : 'Erreur inattendue.';
}

/**
 * L'ÉTAT N1 — la formation RÉELLE de l'agent.
 *
 * Elle est lue par le même service que le gate de phoning : ce que l'écran
 * montre est exactement ce que l'agent vit. Les quatre situations que
 * l'admin doit distinguer :
 *
 *   - obtenue       : la N1 est délivrée et active ;
 *   - historique    : reprise d'un agent déjà en activité (pas de parcours) ;
 *   - manquante     : le parcours n'est pas terminé — la liste dit quoi ;
 *   - révoquée      : un veto : l'agent reste bloqué.
 */
export function N1StatusCard({ n1 }: { n1: AdminAgentN1Status }) {
  const kind: N1StatusKind = n1StatusKind({
    certified: n1.certified,
    eligible: n1.eligible,
    certification: n1.certification,
  });
  const badgeVariant =
    kind === 'certified'
      ? 'success'
      : kind === 'legacy'
        ? 'secondary'
        : kind === 'override'
          ? 'warning'
          : kind === 'revoked'
            ? 'destructive'
            : 'outline';

  return (
    <div className="rounded-lg border border-border p-3" data-testid="agent-n1-status">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        Certification N1
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <Badge variant={badgeVariant}>{n1StatusLabel(kind)}</Badge>
        {n1.certification && (
          <span className="text-xs text-muted-foreground">
            {n1.certification.level} · source {n1.certification.source}
            {n1.certification.issuedAt ? ` · délivrée le ${formatDate(n1.certification.issuedAt)}` : ''}
          </span>
        )}
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm">
        <span className="text-muted-foreground">Modules</span>
        <span className="text-right font-medium tabular-nums">
          {n1.modules.completed} / {n1.modules.total}
        </span>
        <span className="text-muted-foreground">Quiz réussis</span>
        <span className="text-right font-medium tabular-nums">
          {n1.modules.quizzesPassed} / {n1.modules.quizzesTotal}
        </span>
        <span className="text-muted-foreground">Jeux de rôle publiés</span>
        <span className="text-right font-medium tabular-nums">
          {n1.roleplays.published} / {n1.roleplays.required}
        </span>
      </div>

      {n1.missing.length > 0 && (
        <ul className="mt-2.5 space-y-1 border-t border-border pt-2.5">
          {n1.missing.map((item, index) => (
            <li key={`${item.code}-${item.moduleKey ?? 'global'}-${index}`} className="text-xs text-muted-foreground">
              {item.label}
            </li>
          ))}
        </ul>
      )}

      {n1.certification?.revokedAt && (
        <p className="mt-2.5 border-t border-border pt-2.5 text-xs text-destructive">
          Révoquée le {formatDateTime(n1.certification.revokedAt)}
          {n1.certification.revokeReason ? ` — ${n1.certification.revokeReason}` : ''}
        </p>
      )}
    </div>
  );
}

function KpiCard({ label, kpis }: { label: string; kpis: PersonalKpis }) {
  return (
    <div className="rounded-lg border border-border p-3" data-testid={`agent-kpi-${kpis.period}`}>
      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm">
        <span className="text-muted-foreground">Appels</span>
        <span className="text-right font-medium tabular-nums">{kpis.calls}</span>
        <span className="text-muted-foreground">RDV</span>
        <span className="text-right font-medium tabular-nums">{kpis.rdv}</span>
        <span className="text-muted-foreground">Conversion</span>
        <span className="text-right font-medium tabular-nums">{percent(kpis.conversionRate)}</span>
        <span className="text-muted-foreground">Relances dues</span>
        <span className="text-right font-medium tabular-nums">{kpis.dueFollowUps}</span>
      </div>
    </div>
  );
}

function QueueRows({ rows, empty }: { rows: AdminAgentQueueRow[]; empty: string }) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">{empty}</p>;
  }
  return (
    <ul className="divide-y">
      {rows.map((row) => (
        <li key={`${row.claimId ?? 'item'}-${row.queueItemId}`} className="flex flex-wrap items-center gap-2 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{row.contact.businessName}</p>
            <p className="truncate text-xs text-muted-foreground">
              {row.campaign.name}
              {row.contact.city ? ` · ${row.contact.city}` : ''}
              {row.contact.phone ? ` · ${row.contact.phone}` : ''}
            </p>
          </div>
          <Badge variant={row.status === 'claimed' || row.status === 'in_progress' ? 'default' : 'secondary'}>
            {row.status}
          </Badge>
          {row.expiresAt && (
            <span className="text-xs tabular-nums text-muted-foreground">
              expire {formatDateTime(row.expiresAt)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function AdminAgentViewPage() {
  const { isAdmin } = useAuth();
  const { id: rawId } = useParams<{ id: string }>();
  const id = Number(rawId);
  const validId = Number.isInteger(id) && id > 0;

  const [data, setData] = useState<AdminAgentWorkspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (background = false) => {
    if (!validId) {
      setLoading(false);
      setError('Identifiant agent invalide.');
      return;
    }
    if (background) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      setData(await api.adminAgentWorkspace(id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [id, validId]);

  useEffect(() => {
    void load();
  }, [load]);

  const totalQueue = useMemo(
    () => (data ? data.queue.counts.activeClaims + data.queue.counts.assignedItems : 0),
    [data],
  );

  if (!isAdmin) {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-6xl space-y-4" aria-busy="true">
        <div className="h-10 w-72 animate-pulse rounded bg-muted" />
        <div className="h-40 animate-pulse rounded-lg bg-muted" />
        <div className="h-64 animate-pulse rounded-lg bg-muted" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="mx-auto max-w-3xl space-y-4 py-10">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertCircle className="h-5 w-5 text-destructive" aria-hidden="true" />
              Vue agent indisponible
            </CardTitle>
            <CardDescription>{error ?? 'Erreur inattendue.'}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" /> Réessayer
            </Button>
            <Button asChild variant="ghost">
              <Link to="/admin/live">
                <ArrowLeft className="h-4 w-4" /> Retour à la supervision
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const { agent, training } = data;

  return (
    <div className="mx-auto max-w-6xl space-y-6" data-testid="admin-agent-view">
      {/* Bandeau explicite : c'est le contrat de la page, pas une décoration. */}
      <div
        role="status"
        data-testid="readonly-banner"
        className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning"
      >
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        <strong className="font-semibold">Lecture seule — aucune action</strong>
        <span className="text-warning/90">
          Consultation auditée. Aucune prise de fiche, aucun appel, aucun compte rendu et
          aucune modification ne peut être faite depuis cette vue.
        </span>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3 px-1">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-2xl font-bold">{agent.name}</h1>
            <Badge variant="secondary">{agent.role === 'admin' ? 'Admin' : 'Agent'}</Badge>
            {agent.disabled && <Badge variant="destructive">Compte désactivé</Badge>}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {agent.email}
            {agent.teamName ? ` · ${agent.teamName}` : ' · Aucune équipe'}
            {agent.createdAt ? ` · compte créé le ${formatDate(agent.createdAt)}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={refreshing}>
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            {refreshing ? 'Actualisation…' : 'Actualiser'}
          </Button>
          <Button asChild variant="ghost" size="sm">
            <Link to="/admin/live">
              <ArrowLeft className="h-4 w-4" /> Supervision
            </Link>
          </Button>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <UserRound className="h-4 w-4 text-primary" aria-hidden="true" />
              Profil & présence
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5 text-sm">
            <p className="flex justify-between gap-3">
              <span className="text-muted-foreground">Présence</span>
              <span className="font-medium capitalize">{agent.presence.status}</span>
            </p>
            <p className="flex justify-between gap-3">
              <span className="text-muted-foreground">Depuis</span>
              <span className="font-medium tabular-nums">{formatDateTime(agent.presence.since)}</span>
            </p>
            <p className="flex justify-between gap-3">
              <span className="text-muted-foreground">Dernière présence</span>
              <span className="font-medium tabular-nums">{formatDateTime(agent.presence.updatedAt)}</span>
            </p>
            {agent.presence.note && (
              <p className="border-t border-border pt-2 text-xs italic text-muted-foreground">
                « {agent.presence.note} »
              </p>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <CalendarClock className="h-4 w-4 text-primary" aria-hidden="true" />
              KPI personnels
            </CardTitle>
            <CardDescription>Mêmes définitions que `/me/summary`, jamais recalculées ici.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-3">
            <KpiCard label="Aujourd'hui" kpis={data.kpis.today} />
            <KpiCard label="Semaine" kpis={data.kpis.week} />
            <KpiCard label="Mois" kpis={data.kpis.month} />
          </CardContent>
        </Card>

        {/*
          LA FORMATION RÉELLE — à côté des KPI, pas dans les revues d'appels.

          Avant, cette page ne parlait que de coaching : un rep sans N1
          pouvait y sembler « formé ». `data.n1` vient du service de formation
          (même source que le gate) : ce qui est affiché est ce qui est vrai.
        */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
              Formation N1
            </CardTitle>
            <CardDescription>Parcours de formation et certification : l&apos;état réel.</CardDescription>
          </CardHeader>
          <CardContent>
            <N1StatusCard n1={data.n1} />
          </CardContent>
        </Card>
      </div>

      {data.currentCall && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <PhoneCall className="h-4 w-4 text-success" aria-hidden="true" />
              Appel en cours
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            <p className="font-medium">
              {data.currentCall.contactName ?? `Prospect #${data.currentCall.contactId}`}
              {data.currentCall.campaignName ? ` · ${data.currentCall.campaignName}` : ''}
            </p>
            <p className="text-xs text-muted-foreground">
              État {data.currentCall.state} · démarré {formatDateTime(data.currentCall.startedAt)}
              {data.currentCall.connectedAt ? ` · connecté ${formatDateTime(data.currentCall.connectedAt)}` : ''}
            </p>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
              Claims actifs ({data.queue.counts.activeClaims})
            </CardTitle>
            <CardDescription>Fiches réservées par l'agent, en lecture seule.</CardDescription>
          </CardHeader>
          <CardContent>
            <QueueRows rows={data.queue.activeClaims} empty="Aucun claim actif." />
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
              File assignée ({data.queue.counts.assignedItems})
            </CardTitle>
            <CardDescription>{totalQueue} fiche{totalQueue > 1 ? 's' : ''} en cours au total.</CardDescription>
          </CardHeader>
          <CardContent>
            <QueueRows rows={data.queue.assignedItems} empty="Aucune fiche de campagne assignée." />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <PhoneCall className="h-4 w-4 text-primary" aria-hidden="true" />
            Appels récents
          </CardTitle>
          <CardDescription>20 derniers appels, du plus récent au plus ancien.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {data.recentCalls.length === 0 ? (
            <p className="px-6 pb-6 text-sm text-muted-foreground">Aucun appel enregistré.</p>
          ) : (
            <Table
              caption="Vingt derniers appels de l’agent, avec campagne, résultat, durée et suite donnée."
              density="compact"
              className="text-sm"
            >
              <TableHeader className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <TableRow>
                  <TableHead className="px-6 py-2 font-medium">Date</TableHead>
                  <TableHead className="px-3 py-2 font-medium">Prospect</TableHead>
                  <TableHead className="px-3 py-2 font-medium">Campagne</TableHead>
                  <TableHead className="px-3 py-2 font-medium">Résultat</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">Durée</TableHead>
                  <TableHead className="px-6 py-2 font-medium">Suite</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="divide-y">
                {data.recentCalls.map((call) => (
                  <TableRow key={call.id}>
                    <TableCell className="px-6 py-2.5 tabular-nums text-muted-foreground">{formatDateTime(call.date)}</TableCell>
                    <TableCell className="px-3 py-2.5">{call.contactName ?? '—'}</TableCell>
                    <TableCell className="px-3 py-2.5 text-muted-foreground">{call.campaignName ?? '—'}</TableCell>
                    <TableCell className="px-3 py-2.5">{call.result}</TableCell>
                    <TableCell className="px-3 py-2.5 text-right tabular-nums">
                      {call.duration == null ? '—' : `${call.duration} s`}
                    </TableCell>
                    <TableCell className="px-6 py-2.5 text-muted-foreground">
                      {call.nextStep
                        ? `${call.nextStep}${call.nextStepAt ? ` · ${formatDateTime(call.nextStepAt)}` : ''}`
                        : '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <GraduationCap className="h-4 w-4 text-primary" aria-hidden="true" />
            Revues d&apos;appels (coaching)
          </CardTitle>
          <CardDescription>
            Source : revues d&apos;appels publiées. Ce bloc ne parle PAS de la formation N1 — elle est
            plus haut, avec l&apos;état réel de la certification.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div>
            <p className="text-xs text-muted-foreground">Revues publiées</p>
            <p className="text-lg font-semibold tabular-nums">{training.publishedReviews}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Note moyenne</p>
            <p className="text-lg font-semibold tabular-nums">
              {training.averageScore == null ? '—' : `${training.averageScore} / 5`}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Dernière note</p>
            <p className="text-lg font-semibold tabular-nums">
              {training.latestScore == null ? '—' : `${training.latestScore} / 5`}
            </p>
            <p className="text-xs text-muted-foreground">{formatDate(training.latestPublishedAt)}</p>
          </div>
          {(training.latestStrengths || training.latestImprovements) && (
            <div className="sm:col-span-3 grid gap-3 border-t border-border pt-3 sm:grid-cols-2">
              {training.latestStrengths && (
                <div>
                  <p className="text-xs font-medium text-muted-foreground">Points forts</p>
                  <p className="text-sm">{training.latestStrengths}</p>
                </div>
              )}
              {training.latestImprovements && (
                <div>
                  <p className="text-xs font-medium text-muted-foreground">Axes d'amélioration</p>
                  <p className="text-sm">{training.latestImprovements}</p>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <p className="px-1 text-xs text-muted-foreground">
        Consultation enregistrée dans le journal d'audit. Sortie le {formatDateTime(data.generatedAt)}.
      </p>
    </div>
  );
}
