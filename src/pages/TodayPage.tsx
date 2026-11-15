import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowRight, CalendarClock, CheckCircle2, CircleSlash, Phone, Target, UserCheck, XCircle,
  Megaphone, GraduationCap, Headphones, PhoneCall, ListChecks, ClipboardList, TrendingUp, Users, MapPin, Sun,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { ErrorState } from '../components/ui/error-state';
import { PageHeader } from '../components/ui/page-header';
import { Select } from '../components/ui/select';
import { BriefCardView } from '../components/collab/BriefCard';
import { OnboardingChecklist } from '../components/onboarding/OnboardingChecklist';
import { PresenceIndicator } from '../components/presence/PresenceIndicator';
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
 * Ordre de lecture : UNE priorité (« Appeler maintenant ») → la formation si
 * elle bloque encore les appels → les 3 fiches à rappeler (le reste derrière
 * « Voir les N ») → les rendez-vous du jour et du lendemain → les chiffres
 * (repliés) → briefs, demandes et raccourcis (repliés). Les KPI ne précèdent
 * plus l'action : le premier CTA est visible sans scroll sur un écran
 * 1280 × 900, et le CTA mobile reste collé au-dessus de la barre d'onglets.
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
 *   1. UNE priorité : le nombre de rappels dus, un seul bouton « Appeler
 *      maintenant » (et son alternative « Voir ma liste ») ;
 *   2. la formation, uniquement tant qu'elle bloque les appels ;
 *   3. au plus 3 fiches à rappeler, puis « Voir les N » pour la file complète ;
 *   4. les rendez-vous du jour et du lendemain, compacts ;
 *   5. les chiffres, repliés — ils ne poussent plus le premier CTA sous la ligne
 *      de flottaison ;
 *   6. briefs, demandes, invitations et raccourcis dans un second rideau.
 *
 * Sur téléphone, le CTA de la priorité reste collé au-dessus de la barre
 * d'onglets : l'action principale ne dépend jamais du défilement.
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
  const certified = v2Certified ?? training?.status.canCall ?? null;
  // La carte formation ne s'affiche que si elle bloque encore les appels : une
  // fois validée, elle disparaît au lieu de voler la place à la priorité.
  const trainingIncomplete = training !== null && certified === false;
  const firstName = summary?.user?.name?.trim().split(/\s+/)[0] ?? null;
  const dateLabel = new Date().toLocaleDateString('fr-CH', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  return (
    <div className="space-y-5 pb-24 md:pb-0">
      <PageHeader
        title={firstName ? `Bonjour ${firstName}` : 'Bonjour'}
        icon={Sun}
        subtitle={dateLabel}
        actions={
          <div className="flex items-center gap-2">
            <PresenceIndicator status={presence} />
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

          {/* 1. LA priorité : un chiffre, un bouton. */}
          <TodayPriorityCard
            dueTotal={data?.followUps.total ?? today?.dueFollowUps ?? null}
            dueOverdue={data?.followUps.overdue ?? null}
          />

          {/* 1 bis. Premiers pas : la checklist reste DERRIÈRE l'action
              principale. Elle est montée ici et nulle part ailleurs, donc
              uniquement pour les agents — un admin rend `AdminTodayPage`
              avant d'atteindre cette vue. La visite guidée est livrée avec
              la checklist (DS-5). */}
          <OnboardingChecklist />

          {/* 2. La formation revient tant qu'elle bloque les appels. */}
          {trainingIncomplete && <TrainingNudge training={training} />}

          {/* 3. Trois fiches maximum, puis « Voir les N ». */}
          <PriorityActions items={data?.items ?? []} loading={!data} data={data} />

          {/* 4. Les rendez-vous du jour et du lendemain, compacts. */}
          <MyMeetings />

          {/* 5. Les chiffres ne précèdent plus l'action : ils sont repliés. */}
          <details
            data-testid="today-kpis-details"
            className="group rounded-lg bg-card shadow-card"
          >
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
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

          {/* 6. Briefs, demandes, invitations et raccourcis : second rideau. */}
          <details
            data-testid="today-divers-details"
            open={deepLinkId ? true : undefined}
            className="group rounded-lg bg-card shadow-card"
          >
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
              <Megaphone className="h-4 w-4 text-primary" aria-hidden="true" />
              Briefs, demandes et raccourcis
              <Badge variant="outline" className="ml-auto">
                {pendingBriefs ?? 0} brief{(pendingBriefs ?? 0) > 1 ? 's' : ''} à lire
              </Badge>
              <ArrowRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
            </summary>
            <div className="space-y-4 border-t p-3">
              <BriefsSection
                briefs={briefs}
                highlightedId={deepLinkId ? Number(deepLinkId) : null}
                onAck={onAckBrief}
              />
              <AgentInvitationsCard canInvite={canInvite} />
              <ProspectingHistoryCard />
              <MyRequests />
              <details data-testid="today-shortcuts-details" className="group rounded-md border border-border">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
                  Raccourcis
                  <ArrowRight className="ml-auto h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
                </summary>
                <div className="border-t p-2">
                  <ShortcutsRow />
                </div>
              </details>
            </div>
          </details>

          {/* 7. Mobile : le CTA de la priorité reste à portée de pouce. */}
          <div
            data-testid="today-priority-sticky"
            className="fixed inset-x-0 z-30 md:hidden"
            style={{ bottom: 'calc(52px + env(safe-area-inset-bottom))' }}
          >
            <div className="mx-auto max-w-lg px-3 pb-2">
              <Button asChild size="lg" className="min-h-11 w-full gap-2 shadow-card-hover">
                <Link to={AGENT_PHONING_PATH}>
                  <PhoneCall className="h-5 w-5" aria-hidden="true" />
                  Appeler maintenant
                </Link>
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * LA priorité du jour — une carte, un bouton
 * ------------------------------------------------------------------ */

export interface TodayPriorityCardProps {
  /** Rappels dus (même définition que le KPI `dueFollowUps`). */
  dueTotal: number | null;
  /** Part en retard du total. */
  dueOverdue: number | null;
}

/**
 * La carte dominante de l'écran.
 *
 * Elle ne montre qu'UNE chose : combien de rappels attendent l'agent, et le
 * bouton qui l'emmène les traiter. Pas de tuiles, pas de raccourcis, pas de
 * second CTA primaire. « Voir ma liste » reste secondaire : il ouvre les fiches
 * filtrées sur « à appeler aujourd'hui », sans rivaliser avec l'appel.
 */
export function TodayPriorityCard({ dueTotal, dueOverdue }: TodayPriorityCardProps) {
  const loading = dueTotal === null;
  const total = dueTotal ?? 0;
  const overdue = dueOverdue ?? 0;

  const headline = loading
    ? 'On prépare ta priorité…'
    : total === 0
      ? 'Aucun rappel en retard'
      : `${total} rappel${total > 1 ? 's' : ''} ${total > 1 ? 'dus' : 'dû'} aujourd’hui`;

  const detail = loading
    ? 'Ta file arrive dans un instant.'
    : total === 0
      ? 'Ta file est à jour. Le bon moment pour lancer une session.'
      : overdue > 0
        ? `Dont ${overdue} en retard. Un appel suffit pour repartir.`
        : 'Aucun rappel en retard. Garde le rythme.';

  return (
    <section aria-labelledby="today-priority-title" data-testid="today-session">
      <Card className="overflow-hidden border-primary/30 bg-primary/5">
        <CardContent>
          <p className="text-meta font-semibold uppercase tracking-[0.14em] text-primary">
            Ta priorité aujourd’hui
          </p>
          <h2
            id="today-priority-title"
            className="mt-1 text-balance font-display text-2xl font-semibold leading-tight tracking-[-0.02em] sm:text-3xl"
          >
            {headline}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground" data-testid="today-session-context">
            {detail}
          </p>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <Button asChild size="lg" className="gap-2 sm:min-w-[16rem]">
              <Link to={AGENT_PHONING_PATH} data-testid="today-priority-call">
                <PhoneCall className="h-5 w-5" aria-hidden="true" />
                Appeler maintenant
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="gap-2">
              <Link to="/contacts?assignedTo=me&dueToday=today" data-testid="today-priority-list">
                Voir ma liste
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * La formation — seulement tant qu'elle bloque les appels
 * ------------------------------------------------------------------ */

export interface TrainingNudgeProps {
  training: TrainingCatalog;
}

/**
 * Carte de formation initiale.
 *
 * Elle n'existe que si le parcours n'est pas validé (`canCall` faux) : montrer
 * une barre de progression à un agent certifié serait un rappel inutile.
 * Le bouton pointe la prochaine étape calculée à partir du catalogue serveur.
 */
export function TrainingNudge({ training }: TrainingNudgeProps) {
  const step = nextTrainingStep(training);
  const percent = trainingPercent(training);
  const done = training.status.modules.completed;
  const total = training.status.modules.total;

  return (
    <section aria-labelledby="today-training-title" data-testid="today-training">
      <Card className="border-warning/40 bg-warning/5">
        <CardContent className="flex flex-col gap-4 p-card sm:flex-row sm:items-center">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-warning/10 text-warning">
            <GraduationCap className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="today-training-title" className="text-base font-semibold">
              Termine ta formation initiale
            </h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {done}/{total} module{total > 1 ? 's' : ''} terminé{total > 1 ? 's' : ''} — elle débloque les appels.
            </p>
            <div className="mt-2 flex items-center gap-2">
              <div
                role="progressbar"
                aria-label={`Progression de la ${FORMATION_INITIALE.toLowerCase()}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                data-testid="n1-progress"
                className="h-2 flex-1 overflow-hidden rounded-full bg-muted"
              >
                <div className="h-full rounded-full bg-warning transition-all" style={{ width: `${percent}%` }} />
              </div>
              <span className="text-xs tabular-nums font-medium">{percent} %</span>
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground" data-testid="today-next-training">
              Prochaine {ÉTAPE.toLowerCase()} : {step.detail}
            </p>
          </div>
          <Button asChild size="lg" className="min-h-11 gap-2 sm:shrink-0">
            <Link to={AGENT_ACADEMY_PATH} data-testid="session-training-cta">
              Continuer
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </Button>
        </CardContent>
      </Card>
    </section>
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
        <Button asChild className="min-h-11 gap-2">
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
        <CardContent className="space-y-4 p-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-meta font-semibold uppercase tracking-wider text-primary">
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
                <Button asChild size="lg" className="min-h-11 gap-2 sm:min-w-[17rem]">
                  <Link to={prospectingHref} data-testid="session-prospecting-cta">
                    <PhoneCall className="h-5 w-5" aria-hidden="true" />
                    {prospectingLabel}
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild size="lg" variant="outline" className="min-h-11 gap-2 sm:min-w-[15rem]">
                  <Link to={step.href} data-testid="session-training-cta">
                    <GraduationCap className="h-5 w-5" aria-hidden="true" />
                    Voir mon parcours
                  </Link>
                </Button>
              </>
            ) : (
              <>
                <Button asChild size="lg" className="min-h-11 gap-2 sm:min-w-[17rem]">
                  <Link to={step.href} data-testid="session-training-cta">
                    <GraduationCap className="h-5 w-5" aria-hidden="true" />
                    Reprendre ma formation
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild size="lg" variant="outline" className="min-h-11 gap-2 sm:min-w-[15rem]">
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

/* ------------------------------------------------------------------ *
 * « À rappeler aujourd'hui » — trois fiches, puis la file complète
 * ------------------------------------------------------------------ */

const PRIORITY_LABELS: Record<Item['kind'], string> = {
  rdv: 'RDV à préparer',
  relance: 'Rappel dû',
  devis: 'Devis à relancer',
  lead: 'Fiche chaude',
};

export interface PriorityActionsProps {
  items: Item[];
  loading: boolean;
  /** Réponse complète de `/me/today`, pour « Voir les N ». */
  data?: Awaited<ReturnType<typeof api.today>> | null;
}

/**
 * Les trois prochaines fiches de l'agent, dans l'ordre décidé par le serveur.
 *
 * La liste visible s'arrête à trois lignes : au-delà, c'est du volume, pas une
 * priorité. « Voir les N » ouvre la file complète dans un `<details>` natif —
 * aucun état JavaScript, donc le même comportement au clavier et au doigt.
 */
export function PriorityActions({ items, loading, data = null }: PriorityActionsProps) {
  const top = items.slice(0, 3);
  const hasMore = items.length > top.length;

  return (
    <section aria-labelledby="today-priorities-title" data-testid="today-priorities">
      <Card className="overflow-hidden">
        <CardHeader className="pb-3">
          <CardTitle id="today-priorities-title" className="flex items-center gap-2">
            <ListChecks className="h-4 w-4 text-primary" aria-hidden="true" />
            À rappeler aujourd’hui
            {items.length > 0 && (
              <Badge variant="outline" className="ml-auto">{items.length}</Badge>
            )}
          </CardTitle>
          <CardDescription>Tes trois prochaines fiches, dans l’ordre prioritaire.</CardDescription>
        </CardHeader>
        <CardContent>
          {loading && <p className="text-sm text-muted-foreground">Chargement de tes fiches…</p>}
          {!loading && top.length === 0 && (
            <div
              data-testid="today-priorities-empty"
              className="flex flex-col items-start gap-3 rounded-md border border-dashed border-border p-4"
            >
              <p className="text-sm text-muted-foreground">
                Rien à rappeler pour l’instant : ta file est vide.
              </p>
              <Button asChild variant="outline" size="sm" className="min-h-11 gap-2">
                <Link to={AGENT_PHONING_PATH}>
                  <PhoneCall className="h-4 w-4" aria-hidden="true" />
                  Lancer une session
                </Link>
              </Button>
            </div>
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
                  <Button asChild size="default" className="min-h-11">
                    <Link
                      to={`${AGENT_PHONING_PATH}?contact=${item.contactId}`}
                      data-testid={`priority-call-${item.contactId}`}
                    >
                      <Phone className="mr-1 h-4 w-4" aria-hidden="true" /> Appeler
                    </Link>
                  </Button>
                </li>
              );
            })}
          </ul>

          {!loading && hasMore && data && (
            <details
              data-testid="today-queue-details"
              className="group mt-3 border-t pt-2"
            >
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-1 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
                Voir les {items.length}
                <span className="ml-auto text-xs font-normal text-muted-foreground">file complète</span>
                <ArrowRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
              </summary>
              <div className="pt-2">
                <QueueCard data={data} error={null} />
              </div>
            </details>
          )}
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
    <Card id="file" className="overflow-hidden border-0 shadow-none">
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
                  <Button asChild size="default" variant="outline" className="min-h-11">
                    <Link to={`${AGENT_PHONING_PATH}?contact=${item.contactId}`}>
                      <Phone className="mr-1 h-4 w-4" aria-hidden="true" /> Appeler
                    </Link>
                  </Button>
                  <Button asChild size="default" variant="ghost" className="min-h-11">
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
    {
      key: 'calls',
      label: 'Appels',
      value: kpis ? String(kpis.calls) : '—',
      hint: 'aujourd’hui',
      icon: PhoneCall,
      card: 'border-primary/25 bg-primary/5',
      iconClass: 'bg-primary/10 text-primary',
      valueClass: 'text-primary-text',
    },
    {
      key: 'connected',
      label: 'Décrochés',
      value: kpis ? String(kpis.connected) : '—',
      hint: 'ont décroché',
      icon: Phone,
      card: 'border-info/25 bg-info/5',
      iconClass: 'bg-info/10 text-info',
      valueClass: 'text-info',
    },
    {
      key: 'rdv',
      label: 'RDV',
      value: kpis ? String(kpis.rdv) : '—',
      hint: 'obtenus',
      icon: CalendarClock,
      card: 'border-stage-4/30 bg-stage-4/[0.15]',
      iconClass: 'bg-stage-4/20 text-stage-4-foreground',
      valueClass: 'text-stage-4-foreground',
    },
    {
      key: 'conversion',
      label: 'Conversion',
      value: kpis ? `${Math.round(kpis.conversionRate * 100)} %` : '—',
      hint: 'RDV / appels',
      icon: TrendingUp,
      card: 'border-success/25 bg-success/5',
      iconClass: 'bg-success/10 text-success',
      valueClass: 'text-success',
    },
    {
      key: 'dueFollowUps',
      label: 'Relances dues',
      value: kpis ? String(kpis.dueFollowUps) : '—',
      hint: 'à faire',
      icon: ListChecks,
      card: 'border-warning/30 bg-warning/5',
      iconClass: 'bg-warning/10 text-warning',
      valueClass: 'text-warning',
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
            {tiles.map((tile) => {
              const Icon = tile.icon;
              return (
                <div
                  key={tile.key}
                  data-testid={`kpi-${tile.key}`}
                  className={`rounded-xl border p-3 ${tile.card}`}
                >
                  <dt className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                    <span className={`flex h-6 w-6 items-center justify-center rounded-md ${tile.iconClass}`}>
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    {tile.label}
                  </dt>
                  <dd className={`mt-2 font-mono text-kpi font-semibold tabular-nums ${tile.valueClass}`}>
                    {tile.value}
                  </dd>
                  <p className="text-xs text-muted-foreground">{tile.hint}</p>
                </div>
              );
            })}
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

type Meeting = Awaited<ReturnType<typeof api.myMeetings>>['meetings'][number];

/**
 * RENDEZ-VOUS — aujourd'hui et demain d'abord, le reste sur demande.
 *
 * La carte ne montre que la fenêtre utile (aujourd'hui + demain) : un
 * rendez-vous de la semaine prochaine n'aide pas à décider de l'appel du jour.
 * Le reste (plus tard, mais aussi les rendez-vous passés à corriger) vit dans
 * un `<details>` : aucune ligne n'est supprimée, seule la lecture change.
 */
export function MyMeetings() {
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

  const startToday = new Date();
  startToday.setHours(0, 0, 0, 0);
  const endTomorrow = new Date(startToday);
  endTomorrow.setDate(endTomorrow.getDate() + 2);
  const isSoon = (meeting: Meeting) => {
    const at = new Date(meeting.at).getTime();
    return at >= startToday.getTime() && at < endTomorrow.getTime();
  };

  const ordered = [...meetings].sort(
    (a, b) => new Date(a.at).getTime() - new Date(b.at).getTime(),
  );
  const soon = ordered.filter(isSoon);
  const others = ordered.filter((meeting) => !isSoon(meeting));

  return (
    <Card data-testid="today-meetings">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2">
          <CalendarClock className="h-4 w-4 text-primary" aria-hidden="true" />
          Rendez-vous
        </CardTitle>
        <CardDescription>Aujourd’hui et demain.</CardDescription>
      </CardHeader>
      <CardContent>
        {soon.length === 0 ? (
          <p data-testid="today-meetings-empty" className="text-sm text-muted-foreground">
            Aucun rendez-vous aujourd’hui ni demain.
          </p>
        ) : (
          <ul className="divide-y">
            {soon.map((meeting) => (
              <MeetingRow key={meeting.id} meeting={meeting} onStatus={setStatus} />
            ))}
          </ul>
        )}
        {others.length > 0 && (
          <details data-testid="today-meetings-others" className="group mt-3 border-t pt-2">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-1 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
              Tous mes rendez-vous
              <span className="ml-auto text-xs font-normal text-muted-foreground">{ordered.length}</span>
              <ArrowRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
            </summary>
            <ul className="divide-y">
              {others.map((meeting) => (
                <MeetingRow key={meeting.id} meeting={meeting} onStatus={setStatus} />
              ))}
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

function MeetingRow({ meeting: m, onStatus }: { meeting: Meeting; onStatus: (id: number, status: string) => void }) {
  const at = new Date(m.at);
  const today = new Date();
  const isToday = at.toDateString() === today.toDateString();
  const dayLabel = isToday ? 'Aujourd’hui' : 'Demain';
  const timeLabel = at.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 text-sm">
      <span className="min-w-[6.5rem] tabular-nums text-muted-foreground">
        {dayLabel} · {timeLabel}
      </span>
      <span className="min-w-0 flex-1">
        {m.businessName && m.contactId != null ? (
          <Link to={`/contacts/${m.contactId}`} className="font-medium underline-offset-2 hover:underline">
            {m.businessName}
          </Link>
        ) : (
          <span className="font-medium">{m.businessName ?? 'Rendez-vous'}</span>
        )}{' '}
        <span className="text-muted-foreground">
          · {meetingModeLabel(m.mode)}{m.city ? ` · ${m.city}` : m.address ? ` · ${m.address}` : ''}
        </span>
      </span>
      {m.status === 'planifie' ? (
        <span className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" className="min-h-11" onClick={() => onStatus(m.id, 'honore')}>
            <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Honoré
          </Button>
          <Button size="sm" variant="ghost" className="min-h-11" onClick={() => onStatus(m.id, 'annule')}>
            <XCircle className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Annulé
          </Button>
          <Button size="sm" variant="ghost" className="min-h-11" onClick={() => onStatus(m.id, 'manque')}>
            <CircleSlash className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Raté
          </Button>
        </span>
      ) : (
        <Badge variant="secondary">{meetingStatusLabel(m.status)}</Badge>
      )}
    </li>
  );
}
