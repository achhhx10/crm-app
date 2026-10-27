import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Coffee,
  GraduationCap,
  Loader2,
  Lock,
  Megaphone,
  Phone,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  ShieldAlert,
  Target,
  TimerReset,
  WifiOff,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { useToast } from '../../components/ui/toast';
import { useAuth } from '../../lib/auth';
import {
  ApiError,
  api,
  type AgentCallContact,
  type AgentClaim,
  type CallDisposition,
  type CallSessionRow,
  type KpiPeriod,
  type PersonalKpis,
  type ProspectingSessionDebrief,
  type ProspectingSessionRow,
  type ProspectingSessionStats,
  type QueueNextResult,
  type QueueReason,
} from '../../lib/api';
import { useCallSession, type CallPhase } from '../../hooks/useCallSession';
import { KpiStrip } from './KpiStrip';
import { TargetProgressCard } from './TargetProgressCard';
import { LeadCard, Kbd, telHref, type CockpitLead } from './LeadCard';
import { autoSkipReason } from './autoSkip';
import { SessionBar, type SessionObjectives } from './SessionBar';
import { SessionStartCard, type SessionStartValues } from './SessionStartCard';
import { SessionDebriefDialog } from './SessionDebriefDialog';
import { CoachingTipsCard } from './CoachingTipsCard';
import { DaySummaryCard } from './DaySummaryCard';
import { DispositionPanel } from './DispositionPanel';
import { ScriptPanel } from './ScriptPanel';
import {
  classifyLeadError,
  trainingMissingLines,
  type QueuePreview,
  type TrainingGatePayload,
} from './trainingGate';
import {
  EMPTY_DRAFT,
  defaultFollowUpFor,
  localDateInput,
  toEndPayload,
  validateDispositionDraft,
  type DispositionDraft,
  type DraftErrors,
} from './dispositions';
import { formatElapsed, timerLabel } from './timer';
import { resolveShortcut, type CockpitPhase, type KeyTargetLike } from './keyboard';

/**
 * États de la fiche affichée au centre du poste.
 *
 * `training` est un état à part entière : le gate a refusé l'accès au
 * phoning faute de certification N1. Ce n'est ni une erreur (l'agent n'a rien
 * mal fait), ni un écran vide (il y a des fiches à voir, en lecture seule),
 * ni une panne : c'est un parcours à reprendre.
 */
type LeadStatus = 'loading' | 'ready' | 'empty' | 'error' | 'forbidden' | 'training';

const ACTIVE_STATES = new Set(['dialing', 'in_call', 'wrap_up']);

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Le poste d'appel est réservé aux commerciaux.";
    return error.message;
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez le réseau puis réessayez.';
  }
  return error instanceof Error ? error.message : 'Erreur inattendue.';
}

function toLead(source: QueueNextResult | AgentClaim): CockpitLead {
  return {
    item: source.item,
    contact: source.contact,
    campaign: source.campaign,
    origin: 'source' in source && source.source === 'portfolio' ? 'portfolio' : undefined,
    reasoning: source.reasoning,
  };
}

/** Message et prochaine action associés au motif d'un 204. */
function queueReasonCopy(reason: QueueReason | null): {
  title: string;
  description: string;
  action: string;
} {
  switch (reason) {
    case 'paused':
      return {
        title: 'Prospection en pause',
        description:
          'Votre présence est réglée sur « En pause » : le serveur ne vous distribue aucune nouvelle fiche.',
        action:
          'Repassez en ligne dans le sélecteur de présence, puis rechargez la file.',
      };
    case 'manual':
      return {
        title: 'Distribution manuelle en attente',
        description:
          'Des fiches sont prêtes, mais cette campagne est en distribution manuelle : un administrateur doit vous les affecter.',
        action:
          'Demandez à un administrateur d’affecter les fiches depuis Campagnes → Affectation, puis rechargez la file.',
      };
    case 'quota_concurrent':
      return {
        title: 'Nombre maximum de fiches en cours atteint',
        description:
          'Vous avez atteint votre plafond de fiches simultanées. Terminez ou libérez une fiche pour en recevoir une autre.',
        action:
          'Traitez une fiche de « Vos fiches déjà réservées » ci-dessous, puis rechargez la file.',
      };
    case 'quota_daily_calls':
      return {
        title: 'Quota d’appels du jour atteint',
        description:
          'Votre quota quotidien d’appels est épuisé. La file se rouvrira demain, ou après ajustement de votre quota par un administrateur.',
        action:
          'Reprenez la prospection demain, ou demandez à un administrateur d’augmenter votre quota du jour.',
      };
    case 'quota_daily_rdv':
      return {
        title: 'Quota de rendez-vous du jour atteint',
        description:
          'Votre quota quotidien de rendez-vous obtenus est épuisé : le serveur ne vous sert plus de nouvelle fiche aujourd’hui.',
        action:
          'Reprenez la prospection demain, ou demandez à un administrateur d’ajuster votre quota.',
      };
    case 'disabled':
      return {
        title: 'Compte désactivé',
        description: 'Votre compte commercial est désactivé : la file est inaccessible.',
        action: 'Contactez un administrateur pour réactiver votre compte.',
      };
    case 'not_available':
      return {
        title: 'Cette fiche vient d’être prise',
        description:
          'Un autre agent a réclamé cette fiche entre-temps. Aucun doublon n’a été créé.',
        action: 'Cliquez sur Recharger la file pour obtenir le prochain prospect disponible.',
      };
    case 'no_items':
    default:
      return {
        title: 'Aucun lead à appeler pour le moment',
        description:
          'Votre file et votre portefeuille sont vides pour l’instant : aucun prospect ne vous est assigné et aucune campagne active ne vous en destine.',
        action:
          'Attendez qu’un administrateur vous affecte des prospects, puis cliquez sur Recharger la file.',
      };
  }
}

/** Contact minimal pour reprendre une session sans claim (cas rare). */
function toAgentContact(raw: any): AgentCallContact {
  return {
    id: Number(raw.id),
    businessName: String(raw.businessName ?? `Prospect #${raw.id}`),
    contactName: raw.contactName ?? null,
    phone: raw.phone ?? null,
    email: raw.email ?? null,
    city: raw.city ?? null,
    activity: raw.activity ?? null,
    googleRating: raw.googleRating ?? null,
    googleReviews: raw.googleReviews ?? null,
    hasSite: raw.hasSite ?? null,
    siteUrl: raw.siteUrl ?? null,
    siteStatus: raw.siteStatus ?? null,
    stage: raw.stage ?? null,
    language: raw.language ?? null,
    notes: raw.notes ?? null,
    assignedTo: raw.assignedTo ?? null,
    lastCallAt: raw.lastCallAt ?? null,
    nextStepAt: raw.nextStepAt ?? null,
    dnc: raw.dnc ?? null,
  };
}

function draftPatchClearsErrors(patch: Partial<DispositionDraft>): Array<keyof DraftErrors> {
  const cleared: Array<keyof DraftErrors> = [];
  if ('disposition' in patch) cleared.push('disposition');
  if ('nextStepMode' in patch) cleared.push('nextStepMode');
  if ('nextStep' in patch) cleared.push('nextStep');
  if ('nextStepAt' in patch) cleared.push('nextStepAt');
  if ('nextStepReason' in patch) cleared.push('nextStepReason');
  return cleared;
}

/**
 * POSTE D'APPEL AGENT — écran unique (P1.3).
 *
 * Structure : KPI personnels en haut, fiche minimale + chrono au centre, script
 * contextuel à droite, compte rendu en panneau latéral. La page ne fait AUCUNE
 * écriture hors ligne : sans réseau, les actions sont désactivées et la file
 * n'est jamais simulée localement.
 */
export function AgentWorkspacePage() {
  const { isAdmin } = useAuth();
  const { toast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const call = useCallSession();
  const {
    phase: callPhase,
    elapsedSeconds,
    anomaly,
    busy: callBusy,
    error: callError,
    errorStatus: callErrorStatus,
    start: startCall,
    connect,
    beginWrapUp,
    closeWrapUp,
    end: endCall,
    cancel: cancelCall,
    reset: resetCall,
    restore: restoreCall,
    clearError: clearCallError,
  } = call;

  const [lead, setLead] = useState<CockpitLead | null>(null);
  const [leadStatus, setLeadStatus] = useState<LeadStatus>('loading');
  const [leadError, setLeadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * Auto-skip : une fiche sans numéro composable ou en opposition ne doit pas
   * immobiliser la session. On la sort de la distribution et on garde la trace
   * du motif, sans masquer ce qui s'est passé.
   */
  const autoSkippedIds = useRef<Set<number>>(new Set());
  const [autoSkipped, setAutoSkipped] = useState({ missingPhone: 0, dnc: 0 });
  // Gate de formation : payload 403 `training_required` (ce qui manque) et
  // aperçu en lecture seule de la file. Tant qu'ils sont là, le poste est
  // fermé : aucune prise de fiche, aucun appel.
  const [trainingBlock, setTrainingBlock] = useState<TrainingGatePayload | null>(null);
  const [preview, setPreview] = useState<QueuePreview | null>(null);
  // Motif du dernier 204 : distingue « file vide » d'un quota ou d'une
  // distribution manuelle. `null` = pas de 204 récent.
  const [queueReason, setQueueReason] = useState<QueueReason | null>(null);
  // Rechargement en arrière-plan : l'état vide reste affiché avec un spinner,
  // au lieu de clignoter vers le squelette.
  const [nextLoading, setNextLoading] = useState(false);
  const [mine, setMine] = useState<AgentClaim[]>([]);
  const [pendingAction, setPendingAction] = useState<'skip' | 'release' | null>(null);
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false);
  const [undoSkip, setUndoSkip] = useState<{ lead: CockpitLead; itemId: number } | null>(null);
  const undoSkipTimer = useRef<number | null>(null);
  const leadHistory = useRef<CockpitLead[]>([]);
  const currentLeadRef = useRef<CockpitLead | null>(null);
  /** Compteur de fiches encore disponibles, pour la barre « file ». */
  const [queueRemaining, setQueueRemaining] = useState<number | null>(null);

  const [kpis, setKpis] = useState<Record<KpiPeriod, PersonalKpis> | null>(null);
  const [kpiLoading, setKpiLoading] = useState(true);
  const [kpiError, setKpiError] = useState<string | null>(null);
  /**
   * Présence du cockpit — même contrat que `/today`. Elle est affichée ici
   * pour que l'agent n'ait pas à revenir sur la rampe pour se remettre en ligne.
   */
  const [presence, setPresence] = useState<'online' | 'pause' | 'off'>('off');
  /**
   * SESSION DE PROSPECTION — persistance serveur (Lot 2).
   *
   * `prospectingSession` est la session ouverte ; `sessionStats` est recalculé
   * par le serveur depuis les call_sessions terminées. Aucun compteur n'est
   * incrémenté dans le navigateur.
   */
  const [prospectingSession, setProspectingSession] = useState<ProspectingSessionRow | null>(null);
  const [sessionStats, setSessionStats] = useState<ProspectingSessionStats | null>(null);
  const [sessionCoaching, setSessionCoaching] = useState<string[]>([]);
  const [lastObjectives, setLastObjectives] = useState({ objectiveCalls: 15, objectiveRdv: 2 });
  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [debrief, setDebrief] = useState<ProspectingSessionDebrief | null>(null);
  const [endSessionConfirmOpen, setEndSessionConfirmOpen] = useState(false);
  const sessionActive = prospectingSession?.status === 'active';

  const [draft, setDraft] = useState<DispositionDraft>(EMPTY_DRAFT);
  const [draftErrors, setDraftErrors] = useState<DraftErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [scriptOpen, setScriptOpen] = useState(false);

  const [online, setOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );

  const bootstrapped = useRef(false);

  /* ------------------------------------------------------------------ *
   * Chargements
   * ------------------------------------------------------------------ */

  const loadKpis = useCallback(async () => {
    setKpiLoading(true);
    setKpiError(null);
    try {
      // Un seul appel pour les trois périodes : le serveur les calcule dans la
      // même transaction logique, donc « aujourd'hui » ne peut pas désigner
      // deux instants différents entre deux cartes.
      const summary = await api.me.summary();
      setKpis(summary.kpis);
      const status = summary.presence?.status;
      if (status === 'online' || status === 'pause' || status === 'off') {
        setPresence(status);
      }
    } catch (error) {
      setKpiError(errorMessage(error));
    } finally {
      setKpiLoading(false);
    }
  }, []);

  const changePresence = useCallback(async (value: string) => {
    const next = value as 'online' | 'pause' | 'off';
    if (next === presence) return;
    const previous = presence;
    setPresence(next); // optimiste : geste fréquent, rollback si le serveur refuse
    try {
      await api.setPresence(next);
      if (next === 'pause') {
        toast('En pause : la distribution est suspendue.', 'info');
      }
    } catch (error) {
      setPresence(previous);
      toast(errorMessage(error), 'error');
    }
  }, [presence, toast]);

  const loadMine = useCallback(async () => {
    try {
      const result = await api.queue.mine();
      setMine(result.claims ?? []);
    } catch {
      // La liste des fiches réservées n'est qu'une aide à la reprise : son échec
      // ne doit pas transformer un état vide en erreur bloquante.
      setMine([]);
    }
  }, []);

  /**
   * Charge l'aperçu en LECTURE SEULE de la file.
   *
   * C'est ce qui permet à un agent en formation de VOIR ce qui l'attend sans
   * le prendre : l'endpoint ne crée aucun claim, ne réserve aucune fiche et
   * n'écrit rien. Son échec est sans conséquence : l'écran affiche alors
   * simplement « file non consultable », pas une erreur.
   *
   * L'appel passe par le CLIENT D'API (`api.queue.preview()`) : le poste
   * d'appel ne parle plus au serveur en dehors du contrat partagé.
   */
  const loadPreview = useCallback(async () => {
    try {
      const result = await api.queue.preview({ limit: 100 });
      setPreview(result);
      setQueueRemaining(result.counts.queue + result.counts.portfolio);
    } catch {
      setPreview(null);
      setQueueRemaining(null);
    }
  }, []);

  /** Deep link `/phoning?contact=<id>` (navigation depuis « Aujourd'hui »). */
  const requestedContactId = useMemo(() => {
    const raw = searchParams.get('contact');
    if (!raw) return null;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  }, [searchParams]);

  /**
   * Charge le prochain lead.
   *
   * `contactId` = deep link : le serveur renvoie le claim actif sur ce prospect,
   * le claime, ou le sert depuis le portefeuille. Si la route ne peut rien
   * renvoyer (déjà appelé aujourd'hui, quota, claim expiré non encore purgé…),
   * on retombe sur `GET /contacts/:id`, qui applique lui-même le contrôle
   * d'accès : un prospect d'un pair reste un 404, jamais une fuite.
   *
   * `background` conserve l'état vide affiché pendant un « Recharger la file ».
   */
  const commitLead = useCallback((next: CockpitLead, skipHistory = false) => {
    const previous = currentLeadRef.current;
    if (!skipHistory && previous && previous.contact.id !== next.contact.id) {
      leadHistory.current = [...leadHistory.current.slice(-9), previous];
    }
    currentLeadRef.current = next;
    setLead(next);
  }, []);

  const loadNext = useCallback(
    async (options: { contactId?: number; background?: boolean; skipHistory?: boolean } = {}) => {
      if (isAdmin) {
        setLeadStatus('forbidden');
        setLeadError("Le poste d'appel est réservé aux commerciaux.");
        setLead(null);
        return;
      }
      if (!options.background) {
        setLeadStatus('loading');
        setLead(null);
      }
      setLeadError(null);
      setNotice(null);
      setQueueReason(null);
      setNextLoading(true);
      try {
        const { result, reason } = await api.queue.nextDetailed({
          contactId: options.contactId,
          excludeContactIds: Array.from(autoSkippedIds.current),
        });
        if (!result) {
          if (options.contactId) {
            try {
              const raw = await api.contacts.get(options.contactId);
              commitLead({
                item: {
                  id: 0,
                  campaignId: 0,
                  contactId: options.contactId,
                  attempts: 0,
                  lastOutcome: null,
                },
                contact: toAgentContact(raw),
                campaign: { id: 0, name: 'Mon portefeuille' },
                origin: 'portfolio',
              }, options.skipHistory);
              setLeadStatus('ready');
              setMine([]);
              void loadPreview();
              return;
            } catch (error) {
              setLeadStatus('error');
              setLeadError(
                error instanceof ApiError && error.status === 404
                  ? "Ce prospect n'existe pas ou ne vous est pas attribué."
                  : errorMessage(error),
              );
              return;
            }
          }
          setQueueReason(reason);
          setLeadStatus('empty');
          void loadMine();
          void loadPreview();
          return;
        }
        commitLead(toLead(result), options.skipHistory);
        setLeadStatus('ready');
        setLeadError(null);
        setTrainingBlock(null);
        setMine([]);
        void loadPreview();
      } catch (error) {
        // GATE DE FORMATION — cas le plus important du poste d'appel.
        //
        // Le serveur a refusé `/queue/next` faute de certification N1. Ce
        // n'est PAS une panne : le cockpit affiche donc « Formation requise »,
        // la liste de ce qui manque, un lien vers le parcours, et l'aperçu en
        // lecture seule de la file. Jamais un écran rouge, jamais une erreur
        // générique : l'agent doit comprendre ce qu'il a à faire.
        const decision = classifyLeadError(error);
        if (decision.outcome === 'training' && decision.payload) {
          setTrainingBlock(decision.payload);
          setLead(null);
          setLeadStatus('training');
          setLeadError(null);
          setQueueReason(null);
          setNotice(null);
          void loadPreview();
          return;
        }
        if (decision.outcome === 'forbidden') {
          setLeadStatus('forbidden');
        } else {
          setLeadStatus('error');
        }
        setLeadError(errorMessage(error));
      } finally {
        setNextLoading(false);
      }
    },
    [isAdmin, loadMine, loadPreview, commitLead],
  );

  /**
   * Charge la session de prospection ouverte. Source unique : le serveur.
   * Un échec n'empêche pas de voir la file, mais la carte de démarrage reste
   * visible avec l'erreur — on ne fabrique jamais une session locale.
   */
  const loadProspectingSession = useCallback(async (): Promise<ProspectingSessionRow | null> => {
    setSessionLoading(true);
    setSessionError(null);
    try {
      const result = await api.prospectingSessions.current();
      setProspectingSession(result.session);
      setSessionStats(result.stats);
      setSessionCoaching(result.coaching ?? []);
      if (result.lastObjectives) setLastObjectives(result.lastObjectives);
      const skips = result.session?.skippedContacts ?? [];
      autoSkippedIds.current = new Set(skips.map((skip) => skip.contactId));
      setAutoSkipped({
        missingPhone: skips.filter((skip) => skip.reason === 'missing_phone').length,
        dnc: skips.filter((skip) => skip.reason === 'dnc').length,
      });
      return result.session;
    } catch (error) {
      setProspectingSession(null);
      setSessionStats(null);
      setSessionCoaching([]);
      autoSkippedIds.current = new Set();
      setAutoSkipped({ missingPhone: 0, dnc: 0 });
      setSessionError(errorMessage(error));
      return null;
    } finally {
      setSessionLoading(false);
    }
  }, []);

  /** Rafraîchit les compteurs sans vider la barre pendant un appel. */
  const refreshProspectingSession = useCallback(async () => {
    try {
      const result = await api.prospectingSessions.current();
      setProspectingSession(result.session);
      setSessionStats(result.stats);
      setSessionCoaching(result.coaching ?? []);
    } catch {
      // Un rafraîchissement raté ne doit pas effacer l'objectif affiché.
    }
  }, []);

  /**
   * Ouvre une session avec les objectifs choisis. Le serveur est idempotent :
   * si une session existe déjà, il la renvoie au lieu d'en créer une seconde.
   */
  const startSession = useCallback(
    async (values: SessionStartValues): Promise<ProspectingSessionRow | null> => {
      setSessionBusy(true);
      setSessionError(null);
      try {
        const result = await api.prospectingSessions.start({
          objectiveCalls: values.objectiveCalls,
          objectiveRdv: values.objectiveRdv,
          queueSource: 'queue',
        });
        setProspectingSession(result.session);
        setSessionStats(result.stats);
        setSessionCoaching(result.coaching ?? []);
        setPresence('online');
        void api.setPresence('online').catch(() => undefined);
        toast(
          result.replayed ? 'Session existante reprise.' : 'Session de prospection démarrée.',
          'success',
        );
        return result.session;
      } catch (error) {
        setSessionError(errorMessage(error));
        toast(errorMessage(error), 'error');
        return null;
      } finally {
        setSessionBusy(false);
      }
    },
    [toast],
  );

  const handleStartSession = useCallback(
    async (values: SessionStartValues) => {
      if (trainingBlock) {
        toast('Formation requise : terminez la N1 avant d’ouvrir une session.', 'error');
        return;
      }
      if (!online) {
        toast('Hors ligne : impossible de démarrer une session.', 'error');
        return;
      }
      const started = await startSession(values);
      if (!started) return;
      setLastObjectives(values);
      // Nouvelle session = nouvelle distribution : les fiches écartées de la
      // session précédente redeviennent éligibles.
      autoSkippedIds.current.clear();
      setAutoSkipped({ missingPhone: 0, dnc: 0 });
      leadHistory.current = [];
      // Une fiche déjà affichée (deep link, portefeuille) est conservée : on ne
      // remplace pas le prospect choisi par le prochain de la file.
      await Promise.allSettled([
        ...(lead ? [] : [loadNext()]),
        loadMine(),
        loadKpis(),
      ]);
    },
    [trainingBlock, online, startSession, lead, loadNext, loadMine, loadKpis, toast],
  );

  const handlePauseSession = useCallback(async () => {
    if (!prospectingSession || prospectingSession.status !== 'active' || sessionBusy) return;
    setSessionBusy(true);
    try {
      const result = await api.prospectingSessions.pause(prospectingSession.id);
      setProspectingSession(result.session);
      setSessionStats(result.stats);
      setSessionCoaching(result.coaching ?? []);
      setPresence('pause');
      try {
        await api.setPresence('pause');
      } catch {
        toast('Session en pause, mais la présence n’a pas pu être mise à jour : vérifiez-la avant de reprendre.', 'error');
      }
      toast('Session en pause. Vous ne recevez plus de nouvelle fiche.', 'info');
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setSessionBusy(false);
    }
  }, [prospectingSession, sessionBusy, toast]);

  const handleResumeSession = useCallback(async () => {
    if (!prospectingSession || prospectingSession.status !== 'paused' || sessionBusy) return;
    setSessionBusy(true);
    try {
      const result = await api.prospectingSessions.resume(prospectingSession.id);
      setProspectingSession(result.session);
      setSessionStats(result.stats);
      setSessionCoaching(result.coaching ?? []);
      setPresence('online');
      try {
        await api.setPresence('online');
      } catch {
        toast('Session reprise, mais la présence n’a pas pu être mise à jour.', 'error');
      }
      toast('Session reprise.', 'success');
      if (!lead) await loadNext();
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setSessionBusy(false);
    }
  }, [prospectingSession, sessionBusy, lead, loadNext, toast]);

  const handleUpdateObjectives = useCallback(
    async (values: SessionObjectives): Promise<boolean> => {
      if (!prospectingSession || sessionBusy) return false;
      setSessionBusy(true);
      try {
        const result = await api.prospectingSessions.updateObjectives(prospectingSession.id, values);
        setProspectingSession(result.session);
        setSessionStats(result.stats);
        setSessionCoaching(result.coaching ?? []);
        toast('Objectifs de session mis à jour.', 'success');
        return true;
      } catch (error) {
        toast(errorMessage(error), 'error');
        return false;
      } finally {
        setSessionBusy(false);
      }
    },
    [prospectingSession, sessionBusy, toast],
  );

  const handleEndSession = useCallback(async () => {    if (!prospectingSession || sessionBusy) return;
    setEndSessionConfirmOpen(false);
    setSessionBusy(true);
    try {
      const result = await api.prospectingSessions.end(prospectingSession.id);
      setLastObjectives({
        objectiveCalls: result.session.objectiveCalls,
        objectiveRdv: result.session.objectiveRdv,
      });
      setProspectingSession(null);
      setSessionStats(null);
      setSessionCoaching([]);
      leadHistory.current = [];
      setDebrief(result);
      setLead(null);
      setLeadStatus('empty');
      setNotice('Session terminée. Consultez votre débrief ou démarrez une nouvelle session.');
      toast('Session terminée.', 'success');
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setSessionBusy(false);
    }
  }, [prospectingSession, sessionBusy, toast]);

  /**
   * Reprend une session laissée ouverte par un rechargement.
   *
   * Sans cette reprise, un F5 en pleine conversation créerait une seconde
   * session sur un autre prospect et laisserait la première orpheline.
   */
  const resumeActiveSession = useCallback(async (): Promise<boolean> => {
    try {
      const { sessions } = await api.callSessions.list({ limit: 20 });
      const active = sessions.find((session: CallSessionRow) => ACTIVE_STATES.has(session.state));
      if (!active) return false;

      const { claims } = await api.queue.mine();
      const match = claims.find(
        (claim) => active.queueItemId !== null && claim.item.id === active.queueItemId,
      );

      restoreCall(active);
      if (match) {
        commitLead(toLead(match), true);
        setLeadStatus('ready');
        void loadPreview();
        return true;
      }

      // Claim expiré pendant l'appel : la fiche reste lisible si elle est
      // assignée à l'agent. Sinon on préfère laisser le bandeau d'appel actif
      // (pour pouvoir annuler) plutôt que de claimer une seconde fiche.
      let raw: any = null;
      try {
        raw = await api.contacts.get(active.contactId);
      } catch {
        raw = null;
      }
      if (!raw) {
        setLead(null);
        setLeadStatus('error');
        setLeadError(
          "Une session d'appel est déjà en cours mais sa fiche n'est plus accessible. Annulez l'appel depuis le bandeau avant de recharger un lead.",
        );
        return true;
      }
      commitLead({
        item: {
          id: active.queueItemId ?? 0,
          campaignId: active.campaignId ?? 0,
          contactId: active.contactId,
          attempts: 0,
          lastOutcome: null,
        },
        contact: toAgentContact(raw),
        campaign: { id: active.campaignId ?? 0, name: 'Appel en cours' },
      }, true);
      setLeadStatus('ready');
      return true;
    } catch {
      return false;
    }
  }, [restoreCall, loadPreview, commitLead]);

  const bootstrap = useCallback(async () => {
    if (isAdmin) {
      setLeadStatus('forbidden');
      setLeadError("Le poste d'appel est réservé aux commerciaux.");
      setKpiLoading(false);
      return;
    }
    void loadKpis();
    await loadProspectingSession();
    const resumed = await resumeActiveSession();
    if (!resumed) {
      // Deep link d'abord : c'est une demande explicite d'ouvrir CE prospect.
      await loadNext(requestedContactId ? { contactId: requestedContactId } : {});
    }
    if (requestedContactId) {
      // L'URL redevient propre : un rechargement ne doit pas rejouer le lien.
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.delete('contact');
          return next;
        },
        { replace: true },
      );
    }
  }, [
    isAdmin,
    loadKpis,
    loadProspectingSession,
    resumeActiveSession,
    loadNext,
    requestedContactId,
    setSearchParams,
  ]);

  useEffect(() => {
    // StrictMode rejoue les effets en développement. Sans ce verrou, deux
    // `GET /queue/next` partaient et réservaient DEUX fiches au même agent.
    if (bootstrapped.current) return;
    bootstrapped.current = true;
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    currentLeadRef.current = lead;
  }, [lead]);

  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  /**
   * Mode focus : du décrochage à la fin du compte rendu, la sidebar et
   * l'en-tête global disparaissent. Le retour est automatique dès que l'appel
   * quitte le cycle actif (ou que la page est démontée).
   */
  const focusMode =
    callPhase === 'dialing' ||
    callPhase === 'in_call' ||
    callPhase === 'wrap_up' ||
    callPhase === 'ending';

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('cockpit-focus', focusMode);
    return () => root.classList.remove('cockpit-focus');
  }, [focusMode]);

  /**
   * AUTO-SKIP — pas de cul-de-sac dans la file.
   *
   * Une fiche sans numéro composable ou marquée DNC est écartée AVANT que
   * l'agent ne perde son temps. Pour un item de campagne, on la sort de la
   * distribution (`/queue/:id/skip`) ; pour le portefeuille, on l'ajoute à la
   * liste d'exclusion du prochain `/next`. La liste est bornée : si toute la
   * file est injoignable, on s'arrête et on le dit, au lieu de boucler.
   */
  useEffect(() => {
    if (!lead || leadStatus !== 'ready' || callPhase !== 'idle') return;
    if (!sessionActive) return;
    if (autoSkippedIds.current.has(lead.contact.id)) return;

    const reason = autoSkipReason(lead.contact);
    if (!reason) return;

    if (autoSkippedIds.current.size >= 8) {
      setLead(null);
      setLeadStatus('empty');
      setNotice(
        'Trop de fiches sans numéro ou en opposition dans cette file. Vérifiez la campagne ou complétez les fiches avant de relancer.',
      );
      return;
    }

    autoSkippedIds.current.add(lead.contact.id);
    setAutoSkipped((previous) =>
      reason === 'dnc'
        ? { ...previous, dnc: previous.dnc + 1 }
        : { ...previous, missingPhone: previous.missingPhone + 1 },
    );
    // Persiste l'exclusion pour qu'un F5 ne ressuscite pas la fiche.
    if (prospectingSession) {
      void api.prospectingSessions
        .skip(prospectingSession.id, { contactId: lead.contact.id, reason })
        .then((result) => {
          if (!result.session) return;
          setProspectingSession(result.session);
          setSessionStats(result.stats);
          setSessionCoaching(result.coaching ?? []);
          const skips = result.session.skippedContacts;
          setAutoSkipped({
            missingPhone: skips.filter((skip) => skip.reason === 'missing_phone').length,
            dnc: skips.filter((skip) => skip.reason === 'dnc').length,
          });
        })
        .catch(() => undefined);
    }
    toast(
      reason === 'dnc'
        ? 'Fiche en opposition écartée automatiquement.'
        : 'Fiche sans numéro écartée automatiquement.',
      'info',
    );

    const itemId = lead.item.id;
    setLead(null);
    setLeadStatus('loading');

    if (itemId > 0) {
      setPendingAction('skip');
      void api.queue
        .skip(itemId)
        .catch((error) => toast(errorMessage(error), 'error'))
        .finally(() => {
          setPendingAction(null);
          void loadNext();
        });
      return;
    }
    void loadNext();
  }, [lead, leadStatus, callPhase, sessionActive, prospectingSession?.id, loadNext, toast]);

  useEffect(() => {
    setDraft(EMPTY_DRAFT);
    setDraftErrors({});
    setScriptOpen(false);
  }, [lead?.item.id, lead?.contact.id]);

  /* ------------------------------------------------------------------ *
   * Actions appel
   * ------------------------------------------------------------------ */

  const handleStart = useCallback(async (): Promise<boolean> => {
    if (!lead) return false;
    // Garde locale du gate : le serveur refuse déjà (403 `training_required`),
    // mais le poste ne doit pas proposer une action qu'il sait impossible.
    if (trainingBlock) {
      toast('Formation requise : le poste d’appel est fermé tant que la N1 n’est pas validée.', 'error');
      return false;
    }
    if (!online) {
      toast('Hors ligne : impossible de démarrer un appel.', 'error');
      return false;
    }
    clearCallError();
    setDraft(EMPTY_DRAFT);
    setDraftErrors({});
    const result = await startCall({
      contactId: lead.contact.id,
      queueItemId: lead.item.id > 0 ? lead.item.id : null,
      campaignId: lead.campaign.id > 0 ? lead.campaign.id : null,
    });
    if (!result.ok) {
      toast(result.error ?? 'Démarrage impossible.', 'error');
      // Le gate peut avoir changé entre-temps (certification révoquée,
      // expiration). Le poste bascule alors en LECTURE SEULE « Formation
      // requise » au lieu d'afficher une erreur qui fait croire à une panne.
      const decision = classifyLeadError({ status: result.status, payload: result.payload });
      if (decision.outcome === 'training' && decision.payload) {
        setTrainingBlock(decision.payload);
        setLead(null);
        setLeadStatus('training');
        setLeadError(null);
        setQueueReason(null);
        void loadPreview();
      }
      return false;
    }
    // Démarrer un appel remet l'agent en ligne : une présence « pause » ou
    // « hors ligne » qui resterait affichée pendant l'appel serait un mensonge.
    if (presence !== 'online') {
      setPresence('online');
      void api.setPresence('online').catch(() => undefined);
    }
    return true;
  }, [lead, trainingBlock, online, presence, clearCallError, startCall, toast, loadPreview]);

  /**
   * CTA UNIQUE « Appeler » : il démarre la session côté serveur, PUIS compose
   * le numéro. L'ancien écran avait deux boutons (un `tel:` et « Démarrer ») :
   * l'agent pouvait appeler sans chrono, ou démarrer sans composer. Ici l'ordre
   * est garanti — pas de numéro composé sans session, pas de session sans appel.
   */
  const handleCall = useCallback(async () => {
    if (!lead) return;
    if (!prospectingSession) {
      toast('Démarrez votre session de prospection avant d’appeler.', 'error');
      return;
    }
    if (prospectingSession.status === 'paused') {
      toast('Session en pause : reprenez-la avant d’appeler.', 'info');
      return;
    }
    // Le clavier peut déclencher « Appeler » là où le bouton est désactivé :
    // on applique la même règle (numéro composable, pas d'opposition).
    const skipReason = autoSkipReason(lead.contact);
    if (skipReason) {
      toast(
        skipReason === 'dnc'
          ? 'Ce prospect a demandé à ne plus être appelé.'
          : 'Aucun numéro composable sur cette fiche.',
        'error',
      );
      return;
    }
    const href = telHref(lead.contact.phone);
    const started = await handleStart();
    if (!started || !href) return;
    window.location.href = href;
  }, [lead, prospectingSession, handleStart, toast]);

  const handlePrimaryChange = useCallback((kind: 'phone' | 'email', value: string) => {
    setLead((previous) => {
      if (!previous) return previous;
      return {
        ...previous,
        contact: {
          ...previous.contact,
          [kind]: value,
        },
      };
    });
  }, []);

  const handleConnect = useCallback(async () => {
    if (!online) {
      toast('Hors ligne : action désactivée.', 'error');
      return;
    }
    const result = await connect();
    if (!result.ok) toast(result.error ?? 'Décrochage impossible.', 'error');
  }, [online, connect, toast]);

  const handleWrapUp = useCallback(() => {
    if (!beginWrapUp()) {
      toast('Aucun appel en cours.', 'error');
    }
  }, [beginWrapUp, toast]);

  const handleCancelCall = useCallback(async () => {
    const result = await cancelCall('appel annulé depuis le poste');
    if (!result.ok) {
      toast(result.error ?? 'Annulation impossible.', 'error');
      throw new Error(result.error ?? 'Annulation impossible.');
    }
    toast('Appel annulé — aucun compte rendu enregistré.', 'info');
    setDraft(EMPTY_DRAFT);
    setDraftErrors({});
  }, [cancelCall, toast]);

  const refreshAfterCall = useCallback(async () => {
    // Après le compte rendu : le prospect SUIVANT est chargé automatiquement,
    // les KPI du jour et les compteurs de session sont recalculés par le serveur.
    await Promise.allSettled([loadNext(), loadKpis(), refreshProspectingSession()]);
  }, [loadNext, loadKpis, refreshProspectingSession]);

  const handleSaveDisposition = useCallback(async () => {
    if (!online) {
      toast('Hors ligne : le compte rendu ne peut pas être enregistré.', 'error');
      return;
    }
    const validation = validateDispositionDraft(draft);
    if (!validation.ok) {
      setDraftErrors(validation.errors);
      toast('Complétez le compte rendu avant d’enregistrer.', 'error');
      return;
    }

    setSubmitting(true);
    setDraftErrors({});
    try {
      const payload = toEndPayload(draft);
      const result = await endCall(payload);
      if (!result.ok) {
        toast(result.error ?? 'Enregistrement impossible.', 'error');
        return;
      }
      toast('Appel enregistré. Lead suivant…', 'success');
      setDraft(EMPTY_DRAFT);
      resetCall();
      setLead(null);
      setLeadStatus('loading');
      await refreshAfterCall();
    } finally {
      setSubmitting(false);
    }
  }, [online, draft, endCall, resetCall, refreshAfterCall, toast]);

  /* ------------------------------------------------------------------ *
   * File
   * ------------------------------------------------------------------ */

  const interactionBusy = callBusy || submitting || pendingAction !== null;

  const showUndoSkip = useCallback((snapshot: CockpitLead, itemId: number) => {
    if (undoSkipTimer.current) window.clearTimeout(undoSkipTimer.current);
    setUndoSkip({ lead: snapshot, itemId });
    undoSkipTimer.current = window.setTimeout(() => setUndoSkip(null), 10_000);
  }, []);

  const requestSkip = useCallback(() => {
    if (!lead || interactionBusy || callPhase !== 'idle') return;
    setSkipConfirmOpen(true);
  }, [lead, interactionBusy, callPhase]);

  const skipLead = useCallback(async () => {
    if (!lead || interactionBusy || callPhase !== 'idle') return;
    if (!sessionActive) {
      toast('Démarrez votre session de prospection avant de passer une fiche.', 'info');
      return;
    }
    if (trainingBlock) {
      toast('Formation requise : la prise en charge est fermée.', 'error');
      return;
    }
    if (!online) {
      toast('Hors ligne : action désactivée.', 'error');
      return;
    }
    const snapshot = lead;
    // Une fiche de portefeuille n'a pas d'item de file : on la marque comme
    // écartée pour que `/next` ne renvoie pas la même fiche en boucle.
    if (lead.item.id <= 0) {
      autoSkippedIds.current.add(lead.contact.id);
      showUndoSkip(snapshot, 0);
      setLead(null);
      setLeadStatus('loading');
      await loadNext();
      return;
    }
    setPendingAction('skip');
    try {
      await api.queue.skip(lead.item.id);
      showUndoSkip(snapshot, lead.item.id);
      toast('Fiche passée. Annulation possible pendant 10 s.', 'info');
      await loadNext();
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setPendingAction(null);
    }
  }, [
    lead,
    interactionBusy,
    callPhase,
    sessionActive,
    trainingBlock,
    online,
    toast,
    loadNext,
    showUndoSkip,
  ]);

  const handleUndoSkip = useCallback(async () => {
    if (!undoSkip) return;
    const snapshot = undoSkip;
    if (undoSkipTimer.current) {
      window.clearTimeout(undoSkipTimer.current);
      undoSkipTimer.current = null;
    }
    setUndoSkip(null);
    if (snapshot.itemId > 0) {
      try {
        await api.queue.undoSkip(snapshot.itemId);
      } catch (error) {
        toast(errorMessage(error), 'error');
        return;
      }
      await loadNext({ contactId: snapshot.lead.contact.id, skipHistory: true });
      toast('Fiche restaurée.', 'success');
      return;
    }
    autoSkippedIds.current.delete(snapshot.lead.contact.id);
    commitLead(snapshot.lead, true);
    setLeadStatus('ready');
    toast('Fiche restaurée.', 'success');
  }, [undoSkip, loadNext, commitLead]);

  const goPrevious = useCallback(async () => {
    if (interactionBusy || callPhase !== 'idle') return;
    const previous = leadHistory.current.pop();
    if (!previous) {
      toast('Aucune fiche précédente dans cette session.', 'info');
      return;
    }
    if (previous.item.id > 0) {
      try {
        const claim = await api.queue.claim(previous.item.id);
        commitLead(toLead(claim), true);
        setLeadStatus('ready');
        setLeadError(null);
      } catch {
        toast('La fiche précédente n’est plus disponible.', 'error');
      }
      return;
    }
    await loadNext({ contactId: previous.contact.id, skipHistory: true });
  }, [interactionBusy, callPhase, toast, commitLead, loadNext]);

  useEffect(() => () => {
    if (undoSkipTimer.current) window.clearTimeout(undoSkipTimer.current);
  }, []);

  const releaseLead = useCallback(async () => {
    // Idem : le portefeuille n'est pas une réservation de file.
    if (!lead || lead.item.id <= 0 || interactionBusy || callPhase !== 'idle') return;
    if (!sessionActive) {
      toast('Démarrez votre session de prospection avant de libérer une fiche.', 'info');
      return;
    }
    if (trainingBlock) {
      toast('Formation requise : la prise en charge est fermée.', 'error');
      return;
    }
    if (!online) {
      toast('Hors ligne : action désactivée.', 'error');
      return;
    }
    setPendingAction('release');
    try {
      await api.queue.release(lead.item.id);
      // Ne PAS réclamer immédiatement : une fiche libérée reste prioritaire et
      // reviendrait au même agent, ce qui donnerait l'impression que R ne fait
      // rien. L'agent décide quand recharger.
      setLead(null);
      setLeadStatus('empty');
      setQueueReason(null);
      setNotice('Fiche libérée. Elle est de nouveau disponible pour la file.');
      void loadMine();
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setPendingAction(null);
    }
  }, [lead, interactionBusy, callPhase, sessionActive, trainingBlock, online, toast, loadMine]);

  const loadClaim = useCallback((claim: AgentClaim) => {
    commitLead(toLead(claim));
    setLeadStatus('ready');
    setLeadError(null);
    setNotice(null);
  }, [commitLead]);

  /* ------------------------------------------------------------------ *
   * Panneau de compte rendu
   * ------------------------------------------------------------------ */

  const selectDisposition = useCallback((disposition: CallDisposition) => {
    setDraft((previous) => ({
      ...previous,
      disposition,
      // La SUITE est pré-remplie comme dans le flux « À rappeler » : texte
      // cohérent avec l'issue, date par défaut demain. La DÉCISION (date /
      // plus tard / pas de relance) reste à prendre — elle n'est jamais
      // présélectionnée, et « pas de relance » ne l'est jamais par défaut.
      nextStep: previous.nextStep || defaultFollowUpFor(disposition),
      nextStepAt: previous.nextStepAt || localDateInput(1),
    }));
    setDraftErrors((previous) => {
      const next = { ...previous };
      delete next.disposition;
      delete next.nextStepMode;
      delete next.nextStep;
      delete next.nextStepAt;
      delete next.nextStepReason;
      return next;
    });
  }, []);

  const patchDraft = useCallback((patch: Partial<DispositionDraft>) => {
    setDraft((previous) => ({ ...previous, ...patch }));
    setDraftErrors((previous) => {
      const next = { ...previous };
      for (const key of draftPatchClearsErrors(patch)) delete next[key];
      return next;
    });
  }, []);

  const closeWrapUpPanel = useCallback(() => {
    closeWrapUp();
  }, [closeWrapUp]);

  /* ------------------------------------------------------------------ *
   * Clavier
   * ------------------------------------------------------------------ */

  const cockpitPhase: CockpitPhase = useMemo(() => {
    if (
      leadStatus === 'loading' ||
      leadStatus === 'forbidden' ||
      leadStatus === 'training' ||
      leadStatus === 'error'
    ) {
      return 'loading';
    }
    if (submitting || callPhase === 'ending' || callPhase === 'starting') return 'submitting';
    if (callPhase === 'wrap_up') return 'wrap_up';
    if (callPhase === 'dialing') return 'dialing';
    if (callPhase === 'in_call') return 'in_call';
    return lead ? 'lead' : 'empty';
  }, [leadStatus, submitting, callPhase, lead]);

  const closeOverlays = useCallback(() => {
    if (callPhase === 'wrap_up') {
      closeWrapUpPanel();
      return;
    }
    setScriptOpen(false);
  }, [callPhase, closeWrapUpPanel]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (cancelConfirmOpen || endSessionConfirmOpen || skipConfirmOpen) return;
      // Le panneau de capture a ses propres raccourcis (Échap, Entrée) : les
      // commandes du cockpit ne doivent pas changer de fiche derrière lui.
      const action = resolveShortcut({
        key: event.key,
        target: event.target as KeyTargetLike | null,
        phase: cockpitPhase,
        repeat: event.repeat,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
      });
      if (!action) return;

      if (action.type === 'disposition') {
        event.preventDefault();
        selectDisposition(action.disposition.key);
        return;
      }
      if (action.type === 'call') {
        event.preventDefault();
        void handleCall();
        return;
      }
      if (action.type === 'connect') {
        event.preventDefault();
        void handleConnect();
        return;
      }
      if (action.type === 'wrap_up') {
        event.preventDefault();
        handleWrapUp();
        return;
      }
      if (action.type === 'save') {
        event.preventDefault();
        void handleSaveDisposition();
        return;
      }
      if (action.type === 'skip') {
        event.preventDefault();
        requestSkip();
        return;
      }
      if (action.type === 'previous') {
        event.preventDefault();
        void goPrevious();
        return;
      }
      if (action.type === 'release') {
        event.preventDefault();
        void releaseLead();
        return;
      }
      event.preventDefault();
      closeOverlays();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    cancelConfirmOpen,
    endSessionConfirmOpen,
    cockpitPhase,
    selectDisposition,
    handleCall,
    handleConnect,
    handleWrapUp,
    handleSaveDisposition,
    skipConfirmOpen,
    requestSkip,
    goPrevious,
    releaseLead,
    closeOverlays,
  ]);

  /* ------------------------------------------------------------------ *
   * Rendu
   * ------------------------------------------------------------------ */

  // Garde locale, en plus de `AgentRoute` et des contrôles serveur : si la
  // page est montée directement (test, SSR, futur shell), un admin ne voit
  // jamais les commandes d'appel. Il est orienté vers la supervision en
  // lecture seule, qui est le seul mode autorisé pour lui.
  if (isAdmin) {
    return (
      <div className="mx-auto max-w-3xl py-10">
        <StateCard
          icon={ShieldAlert}
          title="Poste agent — réservé aux commerciaux"
          description="Le cockpit agent est un espace d'action (prise de fiche, appel, compte rendu). Un administrateur ne peut pas l'utiliser, même en lecture. Pour observer un agent sans modifier ses données, ouvrez Supervision puis « Voir en lecture seule »."
          action={
            <Button asChild variant="outline">
              <Link to="/admin/live">
                <ShieldAlert className="h-4 w-4" /> Ouvrir Supervision
              </Link>
            </Button>
          }
        />
      </div>
    );
  }

  const wrapUpVisible = callPhase === 'wrap_up' || callPhase === 'ending';
  const callActive = callPhase !== 'idle' && callPhase !== 'ended';
  const statusLabel =
    callPhase === 'in_call'
      ? 'En ligne'
      : callPhase === 'dialing'
        ? 'Sonnerie'
        : callPhase === 'wrap_up'
          ? 'Compte rendu'
          : leadStatus === 'ready'
            ? 'Prêt'
            : leadStatus === 'loading'
              ? 'Chargement'
              : 'Sans lead';

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span
            className={
              callActive
                ? 'inline-block h-2 w-2 animate-pulse rounded-full bg-success'
                : 'inline-block h-2 w-2 rounded-full bg-muted-foreground/40'
            }
            aria-hidden="true"
          />
          <span aria-live="polite">{statusLabel}</span>
          {lead && <span className="text-muted-foreground/60">·</span>}
          {lead && <span className="truncate">{lead.campaign.name}</span>}
        </div>
        {!online && (
          <Badge variant="destructive" className="gap-1">
            <WifiOff className="h-3 w-3" /> Hors ligne — écritures désactivées
          </Badge>
        )}
        {(autoSkipped.missingPhone > 0 || autoSkipped.dnc > 0) && (
          <Badge
            variant="outline"
            title={`Sans numéro : ${autoSkipped.missingPhone} · Opposition : ${autoSkipped.dnc}`}
          >
            {autoSkipped.missingPhone + autoSkipped.dnc} fiche
            {autoSkipped.missingPhone + autoSkipped.dnc > 1 ? 's' : ''} écartée
            {autoSkipped.missingPhone + autoSkipped.dnc > 1 ? 's' : ''} (auto)
          </Badge>
        )}
        <div className="ml-auto flex items-center gap-2">
          {prospectingSession && (
            <Button asChild variant="ghost" size="sm">
              <Link to="/today">Quitter le cockpit</Link>
            </Button>
          )}
          <div className="flex items-center gap-1.5">
            <Coffee className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Select
              className="w-auto"
              value={presence}
              onChange={(event) => void changePresence(event.target.value)}
              disabled={callActive}
              aria-label="Statut de présence"
              title={callActive ? 'Présence verrouillée pendant l’appel' : 'Votre disponibilité'}
            >
              <option value="online">En ligne</option>
              <option value="pause">En pause</option>
              <option value="off">Hors ligne</option>
            </Select>
          </div>
          {!callActive &&
            (leadStatus === 'empty' || leadStatus === 'error' || leadStatus === 'training') && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadNext()}
                disabled={isAdmin}
                title="Charger le prochain lead"
              >
                <RefreshCw className="h-4 w-4" />
                Prochain lead
              </Button>
            )}
          {lead && !callActive && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="xl:hidden"
              onClick={() => setScriptOpen(true)}
            >
              Script
            </Button>
          )}
        </div>
      </div>

      {callError && (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <p className="flex-1">{callError}</p>
          <button
            type="button"
            className="text-xs font-medium underline-offset-2 hover:underline"
            onClick={clearCallError}
          >
            Fermer
          </button>
        </div>
      )}

      {callErrorStatus === 403 && (
        <p className="text-xs text-muted-foreground">
          Vérifiez que votre compte est bien un compte commercial actif.
        </p>
      )}

      {sessionLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : prospectingSession ? (
        <SessionBar
          session={prospectingSession}
          stats={sessionStats}
          locked={callActive}
          busy={sessionBusy || submitting}
          onPause={() => void handlePauseSession()}
          onResume={() => void handleResumeSession()}
          onEnd={() => setEndSessionConfirmOpen(true)}
          onUpdateObjectives={handleUpdateObjectives}
        />
      ) : (
        <SessionStartCard
          busy={sessionBusy}
          error={sessionError}
          defaultCalls={lastObjectives.objectiveCalls}
          defaultRdv={lastObjectives.objectiveRdv}
          onStart={(values) => void handleStartSession(values)}
        />
      )}
      {sessionError && prospectingSession && (
        <p role="alert" className="text-xs text-destructive">{sessionError}</p>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-4">
          <ZoneLabel
            index={1}
            title="Lead & contexte"
            hint="Qui appeler, pourquoi maintenant"
          />
          {callActive && (
            <CallTimerBar
              phase={callPhase}
              elapsed={elapsedSeconds}
              anomaly={anomaly}
              busy={interactionBusy}
              online={online}
              onConnect={() => void handleConnect()}
              onWrapUp={handleWrapUp}
              onCancel={() => setCancelConfirmOpen(true)}
              onOpenScript={() => setScriptOpen(true)}
            />
          )}

          {leadStatus === 'loading' && <LeadSkeleton />}

          {leadStatus === 'forbidden' && (
            <StateCard
              icon={ShieldAlert}
              title="Poste réservé aux commerciaux"
              description={
                isAdmin
                  ? "L'API de file de travail réserve la prise d'appel au rôle agent. Depuis un compte admin, pilotez les campagnes plutôt que la file."
                  : (leadError ?? "Votre compte n'a pas accès à la file de travail.")
              }
              action={
                isAdmin ? (
                  <Button asChild variant="outline">
                    <Link to="/admin/campaigns">
                      <Megaphone className="h-4 w-4" /> Ouvrir les campagnes
                    </Link>
                  </Button>
                ) : (
                  <Button asChild variant="outline">
                    <Link to="/">Retour au tableau de bord</Link>
                  </Button>
                )
              }
            />
          )}

          {leadStatus === 'training' && (
            <TrainingRequiredCard payload={trainingBlock} preview={preview} />
          )}

          {leadStatus === 'error' && (
            <StateCard
              icon={AlertCircle}
              title={callActive ? 'Session d’appel à clôturer' : 'Impossible de charger un lead'}
              description={leadError ?? 'Erreur réseau. Aucune écriture locale n’a été effectuée.'}
              action={
                callActive ? (
                  <Button type="button" variant="outline" onClick={() => setCancelConfirmOpen(true)}>
                    <PhoneOff /> Annuler l’appel
                  </Button>
                ) : (
                  <Button type="button" onClick={() => void loadNext()}>
                    <RefreshCw className="h-4 w-4" /> Réessayer
                  </Button>
                )
              }
            />
          )}

          {leadStatus === 'empty' && (
            <EmptyQueue
              notice={notice}
              reason={queueReason}
              loading={nextLoading}
              mine={mine}
              online={online}
              onRetry={() => void loadNext({ background: true })}
              onLoadClaim={loadClaim}
            />
          )}

          {lead && leadStatus === 'ready' && (
            <>
              <LeadCard
                lead={lead}
                callPhase={callPhase}
                // Bloqué par le gate : les boutons de prise en charge et d'appel
                // sont désactivés, pas seulement inaccessibles.
                busy={interactionBusy || Boolean(trainingBlock) || !sessionActive}
                online={online}
                onStart={() => void handleCall()}
                onSkip={requestSkip}
                onRelease={() => void releaseLead()}
                onPrimaryChange={handlePrimaryChange}
                queueRemaining={queueRemaining}
              />

              <ZoneLabel index={3} title="Disposition & suite" hint="Issue, prochaine action" />
              {wrapUpVisible ? (
                <DispositionPanel
                  draft={draft}
                  errors={draftErrors}
                  busy={submitting}
                  online={online}
                  elapsed={elapsedSeconds}
                  anomaly={anomaly}
                  onSelect={selectDisposition}
                  onChange={patchDraft}
                  onSubmit={() => void handleSaveDisposition()}
                  onClose={closeWrapUpPanel}
                />
              ) : (
                <Card>
                  <CardContent className="p-4 text-sm text-muted-foreground">
                    La disposition s’ouvre quand vous terminez la conversation. Elle reste
                    ici, sous la fiche, pour enchaîner sans scroller dans une colonne.
                  </CardContent>
                </Card>
              )}
              <TargetProgressCard refreshKey={kpis?.today.calls ?? 0} />
              <DaySummaryCard refreshKey={kpis?.today.calls ?? 0} today={kpis?.today ?? null} />
            </>
          )}
        </div>

        <aside className="hidden xl:block">
          <div className="sticky top-24 space-y-4">
            {lead ? (
              <>
                <ZoneLabel index={2} title="Script & objections" hint="Ouverture, objections, relance" />
                <ScriptPanel lead={lead} draft={draft} />
                <CoachingTipsCard axes={sessionCoaching} />
              </>
            ) : null}
            <ShortcutCard />
          </div>
        </aside>
      </div>

      {/* Les KPI ne sont plus un péage avant la fiche : ils restent disponibles,
          repliés, pour l'agent qui veut lire sa journée ou sa semaine. */}
      {leadStatus !== 'forbidden' && (
        <details data-testid="phoning-kpis" className="group rounded-lg border bg-card">
          <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
            <Target className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes indicateurs (jour · semaine · mois)
            <ArrowRight className="ml-auto h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
          </summary>
          <div className="border-t p-3">
            <KpiStrip kpis={kpis} loading={kpiLoading} error={kpiError} onRetry={() => void loadKpis()} />
          </div>
        </details>
      )}

      {scriptOpen && lead && (
        <div className="fixed inset-0 z-40 xl:hidden">
          <div
            className="absolute inset-0 bg-black/50"
            onClick={() => setScriptOpen(false)}
            aria-hidden="true"
          />
          <div className="absolute right-0 top-0 h-full w-full max-w-md overflow-y-auto bg-background p-4 shadow-2xl">
            <ScriptPanel lead={lead} draft={draft} onClose={() => setScriptOpen(false)} />
          </div>
        </div>
      )}

      {undoSkip && (
        <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-lg border bg-card px-4 py-2 text-sm shadow-lg">
          <span>Fiche passée.</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void handleUndoSkip()}>
            Annuler (10 s)
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={skipConfirmOpen}
        title="Passer à la fiche suivante ?"
        description="La fiche sera passée. Vous aurez 10 secondes pour annuler immédiatement après."
        confirmLabel="Passer"
        cancelLabel="Rester sur la fiche"
        onConfirm={() => {
          setSkipConfirmOpen(false);
          void skipLead();
        }}
        onClose={() => setSkipConfirmOpen(false)}
      />

      <ConfirmDialog
        open={cancelConfirmOpen}
        title="Annuler cet appel ?"
        description="Aucun compte rendu ne sera enregistré et la fiche restera dans votre file. Utilisez cette action en cas de fausse manip ou de mauvais numéro."
        confirmLabel="Annuler l’appel"
        cancelLabel="Revenir à l’appel"
        destructive
        onConfirm={handleCancelCall}
        onClose={() => setCancelConfirmOpen(false)}
      />

      <ConfirmDialog
        open={endSessionConfirmOpen}
        title="Terminer la session ?"
        description="Le débrief sera calculé côté serveur à partir des appels terminés. Vous pourrez démarrer une nouvelle session ensuite."
        confirmLabel="Terminer la session"
        cancelLabel="Continuer la session"
        onConfirm={() => void handleEndSession()}
        onClose={() => setEndSessionConfirmOpen(false)}
      />

      <SessionDebriefDialog
        open={Boolean(debrief)}
        debrief={debrief}
        onClose={() => setDebrief(null)}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Sous-composants d'écran
 * ------------------------------------------------------------------ */

/** Objectifs de session : ce que l'agent peut encore faire MAINTENANT. */
export const SESSION_GOAL_CALLS = 15;
export const SESSION_GOAL_RDV = 2;

/**
 * OBJECTIF DE SESSION — composant autonome conservé pour les tests et les
 * aperçus. Le cockpit utilise désormais `SessionBar` alimenté par la session
 * serveur : les compteurs ne sont plus des deltas calculés dans le navigateur.
 */
export function SessionGoalCard({
  calls,
  rdv,
  goalCalls = SESSION_GOAL_CALLS,
  goalRdv = SESSION_GOAL_RDV,
}: {
  calls: number;
  rdv: number;
  goalCalls?: number;
  goalRdv?: number;
}) {
  const rows = [
    { key: 'calls', label: 'Appels', done: calls, goal: goalCalls },
    { key: 'rdv', label: 'RDV', done: rdv, goal: goalRdv },
  ];

  return (
    <Card data-testid="session-goal" aria-label="Objectif de session">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Target className="h-4 w-4 text-primary" aria-hidden="true" />
          Objectif de session
          <span className="ml-auto text-xs font-normal text-muted-foreground">depuis l’ouverture</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid grid-cols-2 gap-4 p-4 pt-1">
        {rows.map((row) => {
          const percent = row.goal > 0 ? Math.min(100, Math.round((row.done / row.goal) * 100)) : 0;
          return (
            <div key={row.key} data-testid={`session-goal-${row.key}`}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{row.label}</span>
                <span className="text-sm font-semibold tabular-nums">
                  {row.done} / {row.goal}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={`${row.label} de la session`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="mt-1 h-2 overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={percent >= 100 ? 'h-full rounded-full bg-success' : 'h-full rounded-full bg-primary'}
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

function CallTimerBar({
  phase,
  elapsed,
  anomaly,
  busy,
  online,
  onConnect,
  onWrapUp,
  onCancel,
  onOpenScript,
}: {
  phase: CallPhase;
  elapsed: number;
  anomaly: boolean;
  busy: boolean;
  online: boolean;
  onConnect: () => void;
  onWrapUp: () => void;
  onCancel: () => void;
  onOpenScript: () => void;
}) {
  return (
    <Card className="border-primary/30 bg-primary/5">
      <CardContent className="flex flex-wrap items-center gap-4 p-4">
        <div className="flex items-center gap-3">
          <span className="relative flex h-9 w-9 items-center justify-center rounded-full bg-primary/15">
            <Phone className="h-4 w-4 text-primary" />
            <span className="absolute inset-0 animate-ping rounded-full bg-primary/10" />
          </span>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {timerLabel(phase)}
            </p>
            <p className="font-mono text-3xl font-semibold tabular-nums" role="timer">
              {formatElapsed(elapsed)}
            </p>
          </div>
        </div>

        {anomaly && (
          <Badge variant="destructive" className="gap-1">
            <TimerReset className="h-3 w-3" /> Plus de 2 h
          </Badge>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" className="xl:hidden" onClick={onOpenScript}>
            Script
          </Button>
          {phase === 'dialing' && (
            <>
              <Button type="button" variant="success" onClick={onConnect} disabled={busy || !online}>
                <PhoneCall className="h-4 w-4" /> Décroché
              </Button>
              <Button type="button" variant="outline" onClick={onCancel} disabled={busy || !online}>
                Annuler
              </Button>
            </>
          )}
          {phase === 'in_call' && (
            <Button type="button" variant="default" onClick={onWrapUp} disabled={busy || !online}>
              <CheckCircle2 className="h-4 w-4" /> Terminer l’appel
            </Button>
          )}
          {(phase === 'wrap_up' || phase === 'ending') && (
            <Badge variant="secondary" className="gap-1">
              {phase === 'ending' ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <ArrowRight className="h-3 w-3" />
              )}
              {phase === 'ending' ? 'Enregistrement…' : 'Saisissez le compte rendu'}
            </Badge>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function LeadSkeleton() {
  return (
    <Card>
      <CardHeader className="space-y-3">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
        <Skeleton className="h-24" />
        <Skeleton className="h-12 w-64" />
      </CardContent>
    </Card>
  );
}

function StateCard({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col items-start gap-3 p-6 sm:flex-row sm:items-center">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-muted">
          <Icon className="h-5 w-5 text-muted-foreground" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{title}</p>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>
        {action}
      </CardContent>
    </Card>
  );
}

/**
 * ÉTAT « FORMATION REQUISE » — le poste est fermé, la file reste visible.
 *
 * Ce n'est ni une erreur ni un écran vide : c'est un parcours à reprendre.
 * L'agent doit donc voir, sans ambiguïté :
 *   - QU'IL lui manque (les `labels` du serveur, rédigés en français) ;
 *   - OÙ aller (le parcours `/training`) ;
 *   - CE QUI L'ATTEND (l'aperçu de la file, EN LECTURE SEULE).
 *
 * L'aperçu est un simple `GET /api/queue/preview` : aucune fiche n'est
 * réservée, aucun claim n'est créé. Les fiches y sont marquées « lecture
 * seule » pour que l'agent ne croie pas les avoir prises.
 */
export function TrainingRequiredCard({
  payload,
  preview,
}: {
  payload: TrainingGatePayload | null;
  preview: QueuePreview | null;
}) {
  const missing = trainingMissingLines(payload);
  const resumeUrl = payload?.resumeUrl ?? '/training';
  const leads = preview?.queue ?? [];
  const portfolio = preview?.portfolio ?? [];

  return (
    <Card className="border-warning/40">
      <CardHeader className="border-b bg-muted/20">
        <CardTitle className="flex items-center gap-2 text-base">
          <GraduationCap className="h-4 w-4 text-warning" />
          Formation requise — certification {payload?.level ?? 'N1'}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Votre certification {payload?.level ?? 'N1'} n’est pas encore valide : le poste d’appel est
          fermé. Vous pouvez voir ce qui vous attend dans la file, mais aucune fiche ne peut être
          prise en charge et aucun appel ne peut être démarré tant que la formation n’est pas
          validée.
        </p>

        {missing.length > 0 && (
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Ce qui manque
            </p>
            <ul className="space-y-1.5 text-sm">
              {missing.map((line) => (
                <li key={line} className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button asChild>
            <Link to={resumeUrl}>
              <GraduationCap className="h-4 w-4" /> Poursuivre ma formation
            </Link>
          </Button>
          <Badge variant="outline" className="gap-1">
            <Lock className="h-3 w-3" /> Prise en charge désactivée
          </Badge>
        </div>

        {preview && (
          <div className="border-t pt-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Ce qui vous attend ({preview.counts.queue + preview.counts.portfolio} fiches · lecture
              seule)
            </p>
            {leads.length === 0 && portfolio.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                La file est vide pour le moment : vous n’avez rien à regretter de ne pas avoir
                commencé.
              </p>
            ) : (
              <ul className="space-y-2">
                {leads.slice(0, 6).map((lead) => (
                  <li
                    key={`q-${lead.item.id}`}
                    className="flex flex-wrap items-center gap-2 rounded-lg border p-2.5 text-sm"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {lead.contact.businessName ?? `Prospect #${lead.contact.id}`}
                    </span>
                    <span className="text-muted-foreground">{lead.contact.city || '—'}</span>
                    <span className="text-xs text-muted-foreground">{lead.campaign.name}</span>
                    <Badge variant="secondary">Lecture seule</Badge>
                  </li>
                ))}
                {portfolio.slice(0, 4).map((contact) => (
                  <li
                    key={`p-${contact.id}`}
                    className="flex flex-wrap items-center gap-2 rounded-lg border p-2.5 text-sm"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {contact.businessName ?? `Prospect #${contact.id}`}
                    </span>
                    <span className="text-muted-foreground">{contact.city || '—'}</span>
                    <Badge variant="secondary">Mon portefeuille</Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function EmptyQueue({
  notice,
  reason,
  loading,
  mine,
  online,
  onRetry,
  onLoadClaim,
}: {
  notice: string | null;
  reason: QueueReason | null;
  loading: boolean;
  mine: AgentClaim[];
  online: boolean;
  onRetry: () => void;
  onLoadClaim: (claim: AgentClaim) => void;
}) {
  const copy = queueReasonCopy(reason);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {reason && reason !== 'no_items' ? (
            <AlertCircle className="h-4 w-4 text-warning" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-success" />
          )}
          {copy.title}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">{notice ?? copy.description}</p>
        <p className="text-xs text-muted-foreground">{copy.action}</p>

        <Button type="button" onClick={onRetry} disabled={!online || loading}>
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="h-4 w-4" />
          )}
          {loading ? 'Rechargement…' : 'Recharger la file'}
        </Button>

        {mine.length > 0 && (
          <div className="border-t pt-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Vos fiches déjà réservées
            </p>
            <ul className="space-y-2">
              {mine.map((claim) => (
                <li
                  key={claim.claim.id}
                  className="flex flex-wrap items-center gap-2 rounded-lg border p-2.5 text-sm"
                >
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {claim.contact.businessName}
                  </span>
                  <span className="text-muted-foreground">{claim.contact.city || '—'}</span>
                  <Button type="button" size="sm" variant="outline" onClick={() => onLoadClaim(claim)}>
                    Charger
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ZoneLabel({
  index,
  title,
  hint,
}: {
  index: number;
  title: string;
  hint: string;
}) {
  return (
    <div className="flex items-baseline gap-2 px-1">
      <span className="font-mono text-[10px] font-semibold text-primary">
        {String(index).padStart(2, '0')}
      </span>
      <div>
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground">
          {title}
        </h2>
        <p className="text-[11px] text-muted-foreground">{hint}</p>
      </div>
    </div>
  );
}

function ShortcutCard() {
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">Raccourcis</CardTitle>
      </CardHeader>
      <CardContent className="space-y-1.5 p-4 pt-0 text-xs text-muted-foreground">
        <p className="flex items-center justify-between gap-2">
          <span>Appeler la fiche</span>
          <Kbd>A</Kbd>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Décroché</span>
          <Kbd>D</Kbd>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Terminer la conversation</span>
          <Kbd>T</Kbd>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Disposition (compte rendu)</span>
          <span>
            <Kbd>1</Kbd>–<Kbd>8</Kbd>
          </span>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Enregistrer et suivant</span>
          <Kbd>Entrée</Kbd>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Fiche suivante</span>
          <span>
            <Kbd>S</Kbd> ou <Kbd>→</Kbd>
          </span>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Fiche précédente</span>
          <Kbd>←</Kbd>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Libérer la fiche</span>
          <Kbd>R</Kbd>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Fermer le panneau</span>
          <Kbd>Échap</Kbd>
        </p>
        <p className="pt-1 text-[11px] text-muted-foreground/70">
          Les raccourcis sont ignorés pendant une saisie.
        </p>
      </CardContent>
    </Card>
  );
}
