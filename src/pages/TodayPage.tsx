import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowRight, CalendarClock, CheckCircle2, CircleSlash, Coffee, Phone, Target, UserCheck, XCircle,
  Megaphone, GraduationCap, Headphones, PhoneCall, ListChecks, ClipboardList, TrendingUp, Users, MapPin,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { ErrorState } from '../components/ui/error-state';
import { PageHeader } from '../components/ui/page-header';
import { Select } from '../components/ui/select';
import { BriefCardView } from '../components/collab/BriefCard';
import {
  api,
  type AgentBriefCard,
  type PersonalKpiSummary,
  type PersonalKpis,
  type ProspectingSessionCurrent,
  type TrainingCatalog,
  type TrainingCatalogModule,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  ÉTAPE,
  FORMATION_INITIALE,
  MES_PROSPECTS,
  MISE_EN_SITUATION,
  POSTE_APPEL,
  PROSPECT,
  meetingModeLabel,
  meetingStatusLabel,
  reasonLabel,
  requestStatusLabel,
} from '../lib/vocabulary';
import { AGENT_ACADEMY_PATH, AGENT_COACHING_PATH, AGENT_PHONING_PATH, ADMIN_HOME_PATH as ADMIN_HOME_CANONICAL_PATH } from '../lib/permissions';
import { AdminTodayPage } from './AdminTodayPage';
import { ProspectingHistoryCard } from './phoning/ProspectingHistoryCard';
import { AgentInvitationsCard } from '../components/recruitment/AgentInvitationsCard';

/**
 * « Aujourd'hui » — LE SEUL accueil de l'agent (E1.1).
 *
 * L'agent ne voit QUE ses propres chiffres : ils viennent du serveur
 * (`GET /api/me/summary` pour les KPI personnels, `GET /api/me/briefs` pour les
 * briefs, `GET /api/metrics/contacts` pour le portefeuille). Le navigateur ne
 * recalcule aucun total : il affiche ce que le serveur a compté.
 *
 * Ordre de lecture (V3) : MA SESSION (prochaine action — formation ou
 * prospection selon la certification) → mes 3 actions prioritaires → mes
 * chiffres (repliés) → briefs, file complète et raccourcis. Les KPI ne
 * précèdent plus l'action : le premier CTA est visible sans scroll sur un
 * écran 1280 × 900.
 */

type Item = Awaited<ReturnType<typeof api.today>>['items'][number];

const KIND_META: Record<string, { label: string; icon: React.ComponentType<{ className?: string }>; badge: 'default' | 'secondary' | 'outline' | 'destructive' }> = {
  rdv: { label: 'Rendez-vous', icon: CalendarClock, badge: 'default' },
  relance: { label: 'Relance', icon: Phone, badge: 'destructive' },
  devis: { label: 'Devis', icon: Target, badge: 'secondary' },
  lead: { label: PROSPECT, icon: UserCheck, badge: 'outline' },
};

const PRESENCE_OPTIONS = [
  { value: 'online', label: 'En poste' },
  { value: 'pause', label: 'En pause' },
  { value: 'off', label: 'Hors ligne' },
];

/** Lien profond d'un brief : `/today?brief=<id>`. */
export const BRIEF_LINK_PARAM = 'brief';

/**
 * Destination d'un ADMIN qui ouvre l'espace agent « Aujourd'hui ».
 *
 * « Aujourd'hui » est l'espace AGENT : un admin n'y a rien à faire. Il est
 * renvoyé vers son propre accueil (Pilotage) — jamais vers une page qui
 * promettrait de lui montrer la file de ses collègues.
 *
 * La constante vit dans `lib/permissions.ts` : c'est la source unique des
 * chemins partagés par la navigation, les gardes et les écrans. Elle est
 * ré-exportée ici parce que les tests la connaissent déjà sous ce nom.
 */
export const ADMIN_HOME_PATH = ADMIN_HOME_CANONICAL_PATH;

/**
 * `/today` a deux audiences, deux contenus, une seule route.
 *
 * - agent : sa journée de travail (file, briefs, KPI personnels) ;
 * - admin : sa journée personnelle (actions dues, prospects non assignés,
 *   certifications à traiter), distincte du Pilotage (l'accueil admin).
 *
 * Le choix est fait AVANT de charger les données agent : un admin ne déclenche
 * donc pas les appels de la file agent pour rien.
 */
export function TodayPage() {
  const { isAdmin, status } = useAuth();
  if (status === 'authenticated' && isAdmin) return <AdminTodayPage />;
  return <AgentTodayPage />;
}

function AgentTodayPage() {
  const [searchParams] = useSearchParams();

  const [data, setData] = useState<Awaited<ReturnType<typeof api.today>> | null>(null);
  const [summary, setSummary] = useState<Awaited<ReturnType<typeof api.me.summary>> | null>(null);
  const [briefs, setBriefs] = useState<AgentBriefCard[]>([]);
  /** Nombre de briefs non lus — fourni par le serveur, jamais recompté ici. */
  const [pendingBriefs, setPendingBriefs] = useState<number | null>(null);
  const [presence, setPresence] = useState<'online' | 'pause' | 'off'>('off');
  /**
   * Parcours N1 — lu au MÊME chargement que les actions. C'est la seule façon
   * pour le CTA « Reprendre ma formation » de pointer la prochaine leçon/quiz
   * sans un second aller-retour au clic.
   */
  const [training, setTraining] = useState<TrainingCatalog | null>(null);
  /** V2 fait foi quand un programme existe ; le legacy reste le repli. */
  const [v2Certified, setV2Certified] = useState<boolean | null>(null);
  const [prospectingSession, setProspectingSession] = useState<ProspectingSessionCurrent | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    // Chaque appel est protégé : un écran qui ne doit rien cacher ne peut pas
    // non plus tout effacer parce qu'un compteur a échoué.
    const [sum, todayItems, briefRows, catalog, v2, prospecting] = await Promise.all([
      api.me.summary().catch(() => null),
      api.today().catch(() => null),
      api.me.briefs().catch(() => ({ briefs: [] as AgentBriefCard[], pending: 0 })),
      api.training.catalog().catch(() => null),
      api.trainingV2.me().catch(() => null),
      api.prospectingSessions.current().catch(() => null),
    ]);

    // La présence fait partie du résumé : si le résumé a échoué, on la
    // demande seule plutôt que d'afficher « hors ligne » en mensonge.
    const presenceFallback = sum ? null : await api.presence().catch(() => null);

    setSummary(sum);
    setData(todayItems);
    setBriefs(briefRows.briefs || []);
    setPendingBriefs(briefRows.pending);
    setPresence(((sum?.presence.status ?? presenceFallback?.status) as 'online' | 'pause' | 'off') || 'off');
    setTraining(catalog);
    setV2Certified(v2?.certified ?? null);
    setProspectingSession(prospecting);
    setError(sum || todayItems ? null : 'Chargement impossible');
  }, []);

  useEffect(() => {
    void load();
    // Rafraîchissement discret : la file évolue avec les autres écrans du rep.
    const t = setInterval(() => void load(), 120_000);
    return () => clearInterval(t);
  }, [load]);

  const changePresence = async (value: string) => {
    const next = value as 'online' | 'pause' | 'off';
    setPresence(next); // optimiste : le statut est l'action la plus fréquente
    try {
      await api.setPresence(next);
    } catch {
      setPresence((p) => (p === next ? 'off' : p));
    }
  };

  const ackBrief = async (id: number) => {
    try {
      await api.ackBrief(id);
      const refreshed = await api.me.briefs();
      setBriefs(refreshed.briefs || []);
      setPendingBriefs(refreshed.pending);
    } catch {
      /* l'état se resynchronisera au prochain rafraîchissement */
    }
  };

  /**
   * Relance le MÊME chargement (aucune logique de données nouvelle) après un
   * échec. On efface l'erreur d'abord pour que l'écran repasse en chargement
   * au lieu de garder l'alerte pendant la requête.
   */
  const retry = useCallback(() => {
    setError(null);
    void load();
  }, [load]);

  const deepLinkId = searchParams.get(BRIEF_LINK_PARAM);

  // Lien profond : une notification de brief mène à `/today?brief=<id>`. Le
  // brief visé doit donc être devant l'agent, pas au milieu de la liste.
  useEffect(() => {
    if (!deepLinkId) return;
    const target = document.getElementById(`brief-${deepLinkId}`);
    if (target) target.scrollIntoView({ block: 'center' });
  }, [deepLinkId, briefs]);

  return (
    <AgentTodayView
      data={data}
      summary={summary}
      briefs={briefs}
      pendingBriefs={pendingBriefs}
      training={training}
      v2Certified={v2Certified}
      prospectingSession={prospectingSession}
      presence={presence}
      error={error}
      deepLinkId={deepLinkId}
      onRetry={retry}
      onChangePresence={(value) => void changePresence(value)}
      onAckBrief={ackBrief}
    />
  );
}

/* ------------------------------------------------------------------ *
 * VUE « AUJOURD'HUI » — composition pure, testable en SSR
 * ------------------------------------------------------------------ */

export interface AgentTodayViewProps {
  data: Awaited<ReturnType<typeof api.today>> | null;
  summary: PersonalKpiSummary | null;
  briefs: AgentBriefCard[];
  pendingBriefs: number | null;
  training: TrainingCatalog | null;
  v2Certified: boolean | null;
  /** Session de prospection ouverte, pour le bandeau « Reprendre ». */
  prospectingSession?: ProspectingSessionCurrent | null;
  presence: 'online' | 'pause' | 'off';
  error: string | null;
  deepLinkId: string | null;
  /** Relance le chargement après une erreur. Optionnel : les tests de rendu
   *  peuvent figer l'état d'échec sans brancher de réseau. */
  onRetry?: () => void;
  onChangePresence: (value: string) => void;
  onAckBrief: (id: number) => void | Promise<void>;
}

/**
 * L'accueil agent, dans l'ordre de la journée :
 *   1. MA SESSION (2 CTA, contexte, progression N1) ;
 *   2. AU PLUS 3 actions prioritaires ;
 *   3. les chiffres, repliés — ils ne poussent plus le premier CTA sous la ligne
 *      de flottaison ;
 *   4. briefs, file complète et raccourcis, également repliés quand ils ne
 *      sont pas l'action du moment.
 *
 * Les KPI restent rendus par `PersonalKpiTiles` (même contrat serveur), mais
 * ils ne sont plus le premier contenu de l'écran.
 */
export function AgentTodayView({
  data,
  summary,
  briefs,
  pendingBriefs,
  training,
  v2Certified,
  prospectingSession = null,
  presence,
  error,
  deepLinkId,
  onRetry,
  onChangePresence,
  onAckBrief,
}: AgentTodayViewProps) {
  const today = summary?.kpis?.today ?? null;
  // N1 : le V2 fait foi quand un programme est publié ; sinon le repli legacy
  // reste la règle (même décision que le gate serveur).
  const canInvite = v2Certified === true
    || (v2Certified === null && training?.status.canCall === true);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Ma journée"
        icon={ListChecks}
        subtitle={
          <>
            {summary?.user?.name ? `Bonjour ${summary.user.name} · ` : ''}
            {new Date().toLocaleDateString('fr-CH', { weekday: 'long', day: 'numeric', month: 'long' })}
          </>
        }
        actions={
          <div className="flex items-center gap-2">
            <Coffee className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Select
              className="w-auto"
              value={presence}
              onChange={(e) => onChangePresence(e.target.value)}
              aria-label="Statut de présence"
            >
              {PRESENCE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </div>
        }
      />

      {error ? (
        <ErrorState
          title="Impossible de charger votre journée"
          description="Votre file, vos chiffres et vos briefs n’ont pas pu être récupérés. Vérifiez votre connexion puis réessayez."
          onRetry={onRetry}
          retryLabel="Réessayer"
        />
      ) : (
        <>
      {prospectingSession?.session && (
        <ActiveProspectingSessionBanner data={prospectingSession} />
      )}

      {/* 1. Le point de départ : formation puis prospection. */}
      <SessionBlock
        summary={summary}
        data={data}
        training={training}
        v2Certified={v2Certified}
        hasActiveSession={Boolean(prospectingSession?.session)}
      />

      {/* 2. Recrutement : réservé aux agents N1, sans voler la place à l'action. */}
      <AgentInvitationsCard canInvite={canInvite} />

      {/* 3. Trois actions maximum, déjà triées par le serveur. */}
      <PriorityActions items={data?.items ?? []} loading={!data && !error} />

      {/* 4. Les chiffres ne précèdent plus l'action : ils sont repliés. */}
      <details
        data-testid="today-kpis-details"
        className="group rounded-lg border bg-card"
      >
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
          <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
          Mes chiffres du jour
          <span className="ml-auto text-xs font-normal text-muted-foreground">
            {today ? `${today.calls} appels · ${today.rdv} RDV` : 'détail'}
          </span>
          <ArrowRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        </summary>
        <div className="border-t p-3">
          <PersonalKpiTiles kpis={today} />
        </div>
      </details>

      <ProspectingHistoryCard />

      {/* Les briefs restent lisibles, sans prendre la place de l'action. */}
      <BriefsSection
        briefs={briefs}
        highlightedId={deepLinkId ? Number(deepLinkId) : null}
        onAck={onAckBrief}
      />

      {/* File complète : repliée, pour ne pas répéter les 3 priorités. */}
      <details data-testid="today-queue-details" className="group rounded-lg border bg-card">
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
          <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
          File de priorité complète
          <span className="ml-auto text-xs font-normal text-muted-foreground">
            {data ? `${data.items.length} fiche${data.items.length > 1 ? 's' : ''}` : 'chargement'}
          </span>
          <ArrowRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        </summary>
        <div className="border-t p-3">
          <QueueCard data={data} error={error} />
        </div>
      </details>

      {/* Raccourcis secondaires, repliés eux aussi. */}
      <details data-testid="today-shortcuts-details" className="group rounded-lg border bg-card">
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
          <Megaphone className="h-4 w-4 text-primary" aria-hidden="true" />
          Raccourcis
          <Badge variant="outline" className="ml-auto">
            {pendingBriefs ?? 0} brief{(pendingBriefs ?? 0) > 1 ? 's' : ''} à lire
          </Badge>
        </summary>
        <div className="border-t p-3">
          <ShortcutsRow />
        </div>
      </details>

      <MyMeetings />
      <MyRequests />
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * VAGUE 3 — « Ma session » : formation ET prospection, avant tout chiffre
 * ------------------------------------------------------------------ */

export interface NextTrainingStep {
  /** Lien profond vers la prochaine leçon ou le prochain quiz. */
  href: string;
  /** Nature de l'étape — pilote l'icône et le libellé de contexte. */
  kind: 'lesson' | 'quiz' | 'roleplay' | 'catalog';
  /** Ce qui attend l'agent, en une phrase. */
  detail: string;
}

/**
 * Calcule la PROCHAINE étape du parcours N1 à partir du catalogue serveur.
 *
 * Le catalogue est déjà ordonné par le serveur ; on ne réinvente ni l'ordre des
 * modules ni celui des leçons. La fonction est pure pour être verrouillée par
 * test : le CTA de « Ma session » ne doit jamais pointer un module terminé.
 */
export function nextTrainingStep(catalog: TrainingCatalog | null): NextTrainingStep {
  if (!catalog || catalog.modules.length === 0) {
    return {
      href: AGENT_ACADEMY_PATH,
      kind: 'catalog',
      detail: `Parcours de ${FORMATION_INITIALE.toLowerCase()}`,
    };
  }

  const modules: TrainingCatalogModule[] = [...catalog.modules].sort(
    (a, b) => a.orderIndex - b.orderIndex || a.id - b.id,
  );
  const module = modules.find((candidate) => candidate.progress.status !== 'completed') ?? modules[0];
  const lesson = [...module.lessons]
    .sort((a, b) => a.orderIndex - b.orderIndex || a.id - b.id)
    .find((candidate) => candidate.progress?.status !== 'completed');

  const href = `${AGENT_ACADEMY_PATH}?view=legacy&module=${encodeURIComponent(module.key)}`;

  if (lesson) {
    return {
      href,
      kind: 'lesson',
      detail: `${module.title} — ${lesson.title}`,
    };
  }
  if (module.quiz && !module.quizResult?.passed) {
    return {
      href,
      kind: 'quiz',
      detail: `${module.title} — ${module.quiz.title}`,
    };
  }
  if (catalog.status.roleplays.published < catalog.status.roleplays.required) {
    return {
      href,
      kind: 'roleplay',
      detail: `${MISE_EN_SITUATION} : ${catalog.status.roleplays.published}/${catalog.status.roleplays.required} publiées`,
    };
  }
  return {
    href: AGENT_ACADEMY_PATH,
    kind: 'catalog',
    detail: 'Parcours terminé — relire un module',
  };
}

/**
 * Progression de la CERTIFICATION N1, bornée [0, 100].
 *
 * `canCall` fait foi : un agent certifié par équivalence (`admin_override`)
 * n'a peut-être terminé aucun module, mais son parcours N1 est validé. La barre
 * ne peut donc pas afficher 0 % à côté d'un badge « N1 validée ». Tant que le
 * gate est fermé, on montre la part de modules réellement terminés.
 */
export function trainingPercent(catalog: TrainingCatalog | null): number {
  if (catalog?.status.canCall) return 100;
  const total = catalog?.status.modules.total ?? 0;
  const completed = catalog?.status.modules.completed ?? 0;
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((completed / total) * 100)));
}

/**
 * BANDEAU DE SESSION ACTIVE — la rampe n'est plus muette après un F5.
 *
 * Il vient de `GET /me/prospecting-sessions/current`, pas d'un état local :
 * les compteurs affichés sont ceux du serveur.
 */
export function ActiveProspectingSessionBanner({ data }: { data: ProspectingSessionCurrent }) {
  const session = data.session;
  if (!session) return null;
  const paused = session.status === 'paused';
  const calls = data.stats?.calls ?? 0;
  const rdv = data.stats?.rdv ?? 0;

  return (
    <Card data-testid="today-active-session" className={paused ? 'border-warning/40' : 'border-primary/30'}>
      <CardContent className="flex flex-wrap items-center gap-3 p-4">
        <span
          className={
            paused
              ? 'inline-block h-2.5 w-2.5 rounded-full bg-warning'
              : 'inline-block h-2.5 w-2.5 animate-pulse rounded-full bg-success'
          }
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            {paused ? 'Session de prospection en pause' : 'Session de prospection en cours'}
            <span className="text-xs font-normal text-muted-foreground">
              {calls} / {session.objectiveCalls} appels · {rdv} / {session.objectiveRdv} RDV
            </span>
          </p>
          <p className="text-xs text-muted-foreground">
            Votre session est enregistrée : reprenez-la sans perdre votre file.
          </p>
        </div>
        <Button asChild className="min-h-[44px] gap-2">
          <Link to={AGENT_PHONING_PATH}>
            {paused ? 'Reprendre la session' : `Retour au ${POSTE_APPEL.toLowerCase()}`}
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}

export interface SessionBlockProps {
  summary: PersonalKpiSummary | null;
  data: Awaited<ReturnType<typeof api.today>> | null;
  training: TrainingCatalog | null;
  /** État V2 : prioritaire sur le `canCall` legacy quand il est connu. */
  v2Certified: boolean | null;
  /** Une session serveur est déjà ouverte : le CTA la reprend au lieu d'en créer une. */
  hasActiveSession?: boolean;
}

/**
 * Le bloc « Ma session » : deux portes, un contexte d'une ligne, une barre N1.
 *
 * - CTA primaire : la PROCHAINE ACTION. Agent non certifié → reprendre la
 *   formation à l'endroit exact où elle s'est arrêtée ; agent certifié →
 *   démarrer la prospection. La formation reste toujours accessible.
 * - CTA secondaire : l'autre porte, en retrait.
 *
 * Les deux boutons font 44 px de haut minimum et gardent un anneau de focus
 * visible. Aucun chiffre « décoratif » ne les précède : la ligne de contexte
 * est celle qui sert à décider, pas un tableau de bord.
 */
export function SessionBlock({
  summary,
  data,
  training,
  v2Certified,
  hasActiveSession = false,
}: SessionBlockProps) {
  const calls = summary?.kpis?.today?.calls ?? null;
  const rdv = summary?.kpis?.today?.rdv ?? null;
  const due = data?.followUps?.total ?? summary?.kpis?.today?.dueFollowUps ?? null;
  const step = nextTrainingStep(training);
  const percent = trainingPercent(training);
  const modulesDone = training?.status.modules.completed ?? null;
  const modulesTotal = training?.status.modules.total ?? null;
  const canCall = v2Certified ?? training?.status.canCall ?? null;
  const certified = canCall === true;
  const prospectingHref = AGENT_PHONING_PATH;
  const prospectingLabel = hasActiveSession
    ? 'Reprendre ma session'
    : 'Démarrer ma prospection';

  const callsLabel = calls === null ? '— appels' : `${calls} appel${calls > 1 ? 's' : ''} aujourd’hui`;
  const rdvLabel = rdv === null ? '— RDV' : `${rdv} RDV`;
  const dueLabel = due === null ? '— relances dues' : `${due} relance${due > 1 ? 's' : ''} due${due > 1 ? 's' : ''}`;

  return (
    <section aria-labelledby="today-session-title" data-testid="today-session">
      <Card className="overflow-hidden border-border border-l-2 border-l-primary bg-card">
        <CardContent className="space-y-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
                Ma session
              </p>
              <h2 id="today-session-title" className="text-xl font-semibold tracking-tight">
                {certified ? 'Ma prochaine action' : 'Formation puis prospection'}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground" data-testid="today-session-context">
                {callsLabel} · {rdvLabel} · {dueLabel} ·{' '}
                {modulesTotal === null
                  ? `${FORMATION_INITIALE} : chargement`
                  : `${FORMATION_INITIALE} : ${modulesDone ?? 0}/${modulesTotal} modules`}
              </p>
            </div>
            <Badge
              variant={canCall === null ? 'outline' : canCall ? 'secondary' : 'outline'}
              data-testid="n1-badge"
              className={
                canCall === null
                  ? undefined
                  : canCall
                    ? 'border-success/40 bg-success/10 text-success'
                    : 'border-warning/40 bg-warning/10 text-warning'
              }
            >
              {canCall === null
                ? FORMATION_INITIALE
                : canCall
                  ? `${FORMATION_INITIALE} validée`
                  : `${FORMATION_INITIALE} à valider`}
            </Badge>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>Parcours de {FORMATION_INITIALE.toLowerCase()}</span>
              <span className="tabular-nums font-medium text-foreground">{percent} %</span>
            </div>
            <div
              role="progressbar"
              aria-label={`Progression de la ${FORMATION_INITIALE.toLowerCase()}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              data-testid="n1-progress"
              className="mt-1 h-2 overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground" data-testid="today-next-training">
              Prochaine {ÉTAPE.toLowerCase()} : {step.detail}
            </p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {certified ? (
              <>
                <Button asChild size="lg" className="min-h-[44px] gap-2 sm:min-w-[17rem]">
                  <Link to={prospectingHref} data-testid="session-prospecting-cta">
                    <PhoneCall className="h-5 w-5" aria-hidden="true" />
                    {prospectingLabel}
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild size="lg" variant="outline" className="min-h-[44px] gap-2 sm:min-w-[15rem]">
                  <Link to={step.href} data-testid="session-training-cta">
                    <GraduationCap className="h-5 w-5" aria-hidden="true" />
                    Voir mon parcours
                  </Link>
                </Button>
              </>
            ) : (
              <>
                <Button asChild size="lg" className="min-h-[44px] gap-2 sm:min-w-[17rem]">
                  <Link to={step.href} data-testid="session-training-cta">
                    <GraduationCap className="h-5 w-5" aria-hidden="true" />
                    Reprendre ma formation
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild size="lg" variant="outline" className="min-h-[44px] gap-2 sm:min-w-[15rem]">
                  <Link to={prospectingHref} data-testid="session-prospecting-cta">
                    <PhoneCall className="h-5 w-5" aria-hidden="true" />
                    {prospectingLabel}
                  </Link>
                </Button>
              </>
            )}
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Les trois actions prioritaires — pas une de plus
 * ------------------------------------------------------------------ */

const PRIORITY_LABELS: Record<Item['kind'], string> = {
  rdv: 'RDV à préparer',
  relance: 'Relance en retard',
  devis: 'Devis à relancer',
  lead: 'Fiche chaude',
};

export function PriorityActions({ items, loading }: { items: Item[]; loading: boolean }) {
  const top = items.slice(0, 3);

  return (
    <section aria-labelledby="today-priorities-title" data-testid="today-priorities">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle id="today-priorities-title" className="flex items-center gap-2">
            <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes 3 priorités
          </CardTitle>
          <CardDescription>Dans l’ordre décidé par le serveur : RDV, relance, fiche chaude.</CardDescription>
        </CardHeader>
        <CardContent>
          {loading && <p className="text-sm text-muted-foreground">Chargement de vos actions…</p>}
          {!loading && top.length === 0 && (
            <p className="text-sm text-muted-foreground" data-testid="today-priorities-empty">
              Aucune action prioritaire : votre file est vide. Le moment idéal pour prospecter.
            </p>
          )}
          <ul className="divide-y">
            {top.map((item) => {
              const meta = KIND_META[item.kind] ?? KIND_META.lead;
              const Icon = meta.icon;
              return (
                <li
                  key={`${item.kind}-${item.contactId}`}
                  data-testid={`priority-${item.kind}-${item.contactId}`}
                  className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <Badge variant={meta.badge} className="flex items-center gap-1">
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {PRIORITY_LABELS[item.kind] ?? meta.label}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <Link to={item.link} className="font-medium underline-offset-2 hover:underline">
                      {item.businessName ?? `Prospect #${item.contactId}`}
                    </Link>
                    <p className="truncate text-sm text-muted-foreground">
                      {item.city ? `${item.city} · ` : ''}{item.label}
                      {item.ageDays != null && item.ageDays > 0 ? ` · ${item.ageDays} j` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button asChild size="default" className="min-h-[44px]">
                      <Link
                        to={`${AGENT_PHONING_PATH}?contact=${item.contactId}`}
                        data-testid={`priority-call-${item.contactId}`}
                      >
                        <Phone className="mr-1 h-4 w-4" aria-hidden="true" /> Appeler
                      </Link>
                    </Button>
                    <Button asChild size="default" variant="ghost" className="min-h-[44px]">
                      <Link to={item.link}>Ouvrir</Link>
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * File complète (repliée dans `AgentTodayView`)
 * ------------------------------------------------------------------ */

export function QueueCard({
  data,
  error,
}: {
  data: Awaited<ReturnType<typeof api.today>> | null;
  error: string | null;
}) {
  return (
    <Card id="file" className="border-0 shadow-none">
      <CardHeader className="px-1 pt-1">
        <CardTitle>File de priorité</CardTitle>
        <CardDescription>RDV à préparer, puis relances échues, devis et {PROSPECT.toLowerCase()}s sans site.</CardDescription>
      </CardHeader>
      <CardContent className="px-1 pb-1">
        {!error && !data && (
          <p className="text-sm text-muted-foreground">Chargement de votre file…</p>
        )}
        {!error && data?.items.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Rien à faire pour l&apos;instant : ni relance échue, ni devis sans réponse. Profitez pour prospecter.
          </p>
        )}
        <ul className="divide-y">
          {data?.items.map((item: Item) => {
            const meta = KIND_META[item.kind] ?? KIND_META.lead;
            const Icon = meta.icon;
            return (
              <li key={`${item.kind}-${item.contactId}`} className="flex flex-wrap items-center gap-3 py-3">
                <Badge variant={meta.badge} className="flex items-center gap-1">
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  {meta.label}
                </Badge>
                <div className="min-w-0 flex-1">
                  <Link to={item.link} className="font-medium underline-offset-2 hover:underline">
                    {item.businessName ?? `Prospect #${item.contactId}`}
                  </Link>
                  <p className="text-sm text-muted-foreground">
                    {item.city ? `${item.city} · ` : ''}{item.label}
                    {item.ageDays != null && item.ageDays > 0 ? ` · ${item.ageDays} j` : ''}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button asChild size="default" variant="outline" className="min-h-[44px]">
                    <Link to={`${AGENT_PHONING_PATH}?contact=${item.contactId}`}>
                      <Phone className="mr-1 h-4 w-4" aria-hidden="true" /> Appeler
                    </Link>
                  </Button>
                  <Button asChild size="default" variant="ghost" className="min-h-[44px]">
                    <Link to={item.link}>Ouvrir</Link>
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ *
 * (a) KPI personnels du jour
 * ------------------------------------------------------------------ */

export interface PersonalKpiTilesProps {
  kpis: PersonalKpis | null;
}

/**
 * Les cinq chiffres de la journée de l'agent.
 *
 * Tous viennent de `GET /api/me/summary` (fenêtre KPI Europe/Zurich calculée
 * par le serveur). Le composant ne fait QUE les afficher : un total calculé
 * dans le navigateur serait un second contrat, et il divergerait.
 */
export function PersonalKpiTiles({ kpis }: PersonalKpiTilesProps) {
  const hasActivity = !!kpis && (kpis.calls > 0 || kpis.connected > 0 || kpis.rdv > 0);

  const tiles = [
    { key: 'calls', label: 'Appels', value: kpis ? String(kpis.calls) : '—', hint: 'aujourd’hui' },
    { key: 'connected', label: 'Décrochés', value: kpis ? String(kpis.connected) : '—', hint: 'ont décroché' },
    { key: 'rdv', label: 'RDV', value: kpis ? String(kpis.rdv) : '—', hint: 'obtenus' },
    {
      key: 'conversion',
      label: 'Conversion',
      value: kpis ? `${Math.round(kpis.conversionRate * 100)} %` : '—',
      hint: 'RDV / appels',
    },
    {
      key: 'dueFollowUps',
      label: 'Relances dues',
      value: kpis ? String(kpis.dueFollowUps) : '—',
      hint: 'à faire',
    },
  ];

  return (
    <section aria-labelledby="today-kpis" data-testid="today-kpis">
      <Card>
        <CardHeader>
          <CardTitle id="today-kpis" className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes chiffres du jour
          </CardTitle>
          <CardDescription>
            Vos chiffres personnels, calculés par le serveur sur la journée (fuseau de Zurich).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!kpis && (
            <p className="mb-3 text-sm text-muted-foreground">Chargement de vos chiffres…</p>
          )}
          {kpis && !hasActivity && (
            <p data-testid="today-kpis-empty" className="mb-3 text-sm text-muted-foreground">
              Pas encore d&apos;appel aujourd&apos;hui : vos chiffres se rempliront dès votre premier appel.
            </p>
          )}
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {tiles.map((tile) => (
              <div key={tile.key} data-testid={`kpi-${tile.key}`} className="rounded-lg border border-border bg-muted/20 p-3">
                <dt className="text-xs font-medium text-muted-foreground">{tile.label}</dt>
                <dd className="mt-1 font-mono text-2xl font-semibold tabular-nums">{tile.value}</dd>
                <p className="text-xs text-muted-foreground">{tile.hint}</p>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * (b) Prochaines actions
 * ------------------------------------------------------------------ */

export interface NextActionsPanelProps {
  dueFollowUps: number | null;
  pendingBriefs: number | null;
  queueCount: number | null;
  portfolio: number | null;
}

/**
 * Ce qu'il reste à faire, et où aller le faire.
 *
 * Tous les compteurs viennent du serveur (KPI personnels, briefs du lecteur,
 * file du jour, contrat de métriques). Aucun n'est recompté ici.
 */
export function NextActionsPanel({
  dueFollowUps,
  pendingBriefs,
  queueCount,
  portfolio,
}: NextActionsPanelProps) {
  // Les trois premières lignes sont des ACTIONS à mener ; la dernière est un
  // CONTEXTE (la taille du portefeuille). Les mélanger ferait dire « rien à
  // faire » à un agent qui a 40 prospects et aucune relance.
  const actions = [
    { key: 'followups', label: 'Relances dues', count: dueFollowUps, to: '/followups', icon: ClipboardList },
    { key: 'briefs', label: 'Briefs à lire', count: pendingBriefs, to: '#briefs', icon: Megaphone },
    { key: 'queue', label: 'Fiches dans la file', count: queueCount, to: '#file', icon: ListChecks },
  ];
  const context = [
    { key: 'portfolio', label: MES_PROSPECTS, count: portfolio, to: '/contacts', icon: Users },
  ];

  const known = actions.filter((a) => a.count !== null);
  const pendingTotal = known.reduce((sum, a) => sum + (a.count ?? 0), 0);

  return (
    <section aria-labelledby="today-next-actions" data-testid="today-next-actions">
      <Card>
        <CardHeader>
          <CardTitle id="today-next-actions" className="flex items-center gap-2">
            <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes prochaines actions
          </CardTitle>
          <CardDescription>Ce qui vous attend, et où cliquer pour traiter.</CardDescription>
        </CardHeader>
        <CardContent>
          {known.length === 0 ? (
            <p className="text-sm text-muted-foreground">Chargement de vos actions…</p>
          ) : pendingTotal === 0 ? (
            <p data-testid="today-next-actions-empty" className="text-sm text-muted-foreground">
              Rien à faire pour l&apos;instant : aucune relance due, aucun brief à lire, votre file est vide.
            </p>
          ) : (
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {[...actions, ...context].map((action) => {
                const Icon = action.icon;
                return (
                  <li key={action.key}>
                    <Link
                      to={action.to}
                      data-testid={`next-action-${action.key}`}
                      className="flex items-center gap-3 rounded-lg border border-border p-3 transition-colors hover:bg-muted/50"
                    >
                      <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
                      <span className="flex-1 text-sm">{action.label}</span>
                      <span className="font-mono text-lg font-semibold tabular-nums">
                        {action.count === null ? '—' : action.count}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * (c) Briefs — cartes lisibles
 * ------------------------------------------------------------------ */

/**
 * La carte de brief vit dans `components/collab/BriefCard` : elle est partagée
 * avec l'aperçu temps réel de l'admin, pour que les deux écrans montrent
 * EXACTEMENT le même rendu. On la ré-exporte ici car les tests et les anciens
 * imports la connaissent sous ce chemin.
 */
export { BriefCardView } from '../components/collab/BriefCard';
export type { BriefCardViewProps } from '../components/collab/BriefCard';

export interface BriefsSectionProps {
  briefs: AgentBriefCard[];
  highlightedId?: number | null;
  onAck?: (id: number) => void | Promise<void>;
}

/**
 * La liste des briefs de l'agent.
 *
 * Les briefs non acquittés passent devant : c'est ce qu'il faut traiter
 * aujourd'hui. Le vide est dit plainly — pas de carte vide.
 */
export function BriefsSection({ briefs, highlightedId = null, onAck }: BriefsSectionProps) {
  const ordered = useMemo(() => {
    return [...briefs].sort((a, b) => {
      // L'historique expiré passe en dernier : il reste lisible et acquittable,
      // mais il ne doit pas voler la vedette aux consignes encore valables.
      if (a.expired !== b.expired) return a.expired ? 1 : -1;
      if (a.acked !== b.acked) return a.acked ? 1 : -1;
      return (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '');
    });
  }, [briefs]);

  return (
    <section id="briefs" aria-labelledby="today-briefs" data-testid="today-briefs">
      <Card>
        <CardHeader>
          <CardTitle id="today-briefs" className="flex items-center gap-2">
            <Megaphone className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes briefs
          </CardTitle>
          <CardDescription>Les consignes de l&apos;équipe, lues comme des fiches.</CardDescription>
        </CardHeader>
        <CardContent>
          {ordered.length === 0 ? (
            <p data-testid="today-briefs-empty" className="text-sm text-muted-foreground">
              Aucun brief pour le moment. Vous serez notifié dès que l&apos;équipe en publiera un.
            </p>
          ) : (
            <div className="space-y-3">
              {ordered.map((brief) => (
                <BriefCardView
                  key={brief.id}
                  brief={brief}
                  onAck={onAck}
                  highlighted={highlightedId === brief.id}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * (d) + (e) Raccourcis phoning / formation
 * ------------------------------------------------------------------ */

/**
 * Les trois portes de sortie de l'écran : appeler, se former, relire ses
 * appels.
 *
 * V2 lot 2 : « Formation » mène à l'ACADÉMIE (`/training`), le parcours de
 * certification N1. Les revues d'appels publiées par l'encadrant ont leur
 * propre raccourci : elles restent accessibles, mais ce n'est plus le point
 * d'entrée de la formation.
 */
export function ShortcutsRow() {
  const shortcuts = [
    {
      key: 'phoning',
      to: AGENT_PHONING_PATH,
      title: `Aller au ${POSTE_APPEL.toLowerCase()}`,
      description: `Composer, appeler et noter le résultat sans quitter le ${POSTE_APPEL.toLowerCase()}.`,
      icon: PhoneCall,
    },
    {
      key: 'training',
      to: AGENT_ACADEMY_PATH,
      title: 'Ma formation',
      description: `Parcours de ${FORMATION_INITIALE.toLowerCase()} : leçons, exercices et mises en situation.`,
      icon: GraduationCap,
    },
    {
      key: 'coaching',
      to: AGENT_COACHING_PATH,
      title: 'Revues d’appels',
      description: 'Les retours de l’encadrant sur vos appels publiés.',
      icon: Headphones,
    },
    {
      key: 'terrain',
      to: '/terrain',
      title: 'Mode terrain',
      description: 'Vos tournées et visites, à emporter sur le téléphone.',
      icon: MapPin,
    },
  ];

  return (
    <section aria-label="Raccourcis" data-testid="today-shortcuts">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {shortcuts.map((shortcut) => {
          const Icon = shortcut.icon;
          return (
            <Link
              key={shortcut.key}
              to={shortcut.to}
              data-testid={`shortcut-${shortcut.key}`}
              className="flex items-center gap-3 rounded-lg border border-border p-4 transition-colors hover:bg-muted/50"
            >
              <span className="flex h-9 w-9 items-center justify-center rounded-md bg-primary/10">
                <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
              </span>
              <span className="min-w-0">
                <span className="block font-medium">{shortcut.title}</span>
                <span className="block text-sm text-muted-foreground">{shortcut.description}</span>
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

function MyRequests() {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof api.requests>>['requests']>([]);
  useEffect(() => { api.requests('all').then((r) => setRows(r.requests || [])).catch(() => setRows([])); }, []);
  if (rows.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Mes demandes à l&apos;admin</CardTitle>
        <CardDescription>Réponses reçues ici (et en notification).</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {rows.map((r) => (
            <li key={r.id} className="py-2">
              <p className="font-medium">{reasonLabel(r.reasonCode)} — {r.contactName ?? 'sans prospect'}</p>
              {r.message && <p className="text-muted-foreground">{r.message}</p>}
              {r.answer && (
                <p className="mt-1 rounded-md bg-primary/5 p-2 text-sm">
                  <span className="font-medium">Réponse : </span>{r.answer}
                </p>
              )}
              <p className="mt-0.5 text-xs text-muted-foreground">{requestStatusLabel(r.status)} · {new Date(r.openedAt).toLocaleString('fr-CH')}</p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function MyMeetings() {
  const [meetings, setMeetings] = useState<Awaited<ReturnType<typeof api.myMeetings>>['meetings']>([]);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    api.myMeetings().then((r) => setMeetings(r.meetings || [])).catch(() => setMeetings([]));
  }, [reload]);

  const setStatus = async (id: number, status: string) => {
    try {
      await api.setMeetingStatus(id, status);
      setReload((n) => n + 1);
    } catch {
      /* l'état se resynchronisera au prochain rafraîchissement */
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CalendarClock className="h-4 w-4 text-primary" aria-hidden="true" />
          Mes rendez-vous
        </CardTitle>
        <CardDescription>Planifiés depuis une fiche prospect.</CardDescription>
      </CardHeader>
      <CardContent>
        {meetings.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun rendez-vous à venir.</p>
        ) : (
          <ul className="divide-y">
            {meetings.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <span className="tabular-nums text-muted-foreground">
                  {new Date(m.at).toLocaleString('fr-CH', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                </span>
                <span className="min-w-0 flex-1">
                  {m.businessName && (
                    <Link to={`/contacts/${m.contactId}`} className="font-medium underline-offset-2 hover:underline">
                      {m.businessName}
                    </Link>
                  )}{' '}
                  <span className="text-muted-foreground">· {meetingModeLabel(m.mode)}{m.address ? ` · ${m.address}` : ''}</span>
                </span>
                {m.status === 'planifie' ? (
                  <span className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => void setStatus(m.id, 'honore')}>
                      <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Honoré
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void setStatus(m.id, 'annule')}>
                      <XCircle className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Annulé
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void setStatus(m.id, 'manque')}>
                      <CircleSlash className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Raté
                    </Button>
                  </span>
                ) : (
                  <Badge variant="secondary">{meetingStatusLabel(m.status)}</Badge>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
