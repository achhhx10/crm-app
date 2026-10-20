import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Megaphone,
  Phone,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  ShieldAlert,
  TimerReset,
  WifiOff,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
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
  type QueueNextResult,
} from '../../lib/api';
import { useCallSession, type CallPhase } from '../../hooks/useCallSession';
import { KpiStrip } from './KpiStrip';
import { TargetProgressCard } from './TargetProgressCard';
import { LeadCard, Kbd, type CockpitLead } from './LeadCard';
import { DispositionPanel } from './DispositionPanel';
import { ScriptPanel } from './ScriptPanel';
import {
  EMPTY_DRAFT,
  defaultNextStepFor,
  localDateInput,
  requiresNextStep,
  requiresNextStepAt,
  toEndPayload,
  validateDispositionDraft,
  type DispositionDraft,
  type DraftErrors,
} from './dispositions';
import { formatElapsed, timerLabel } from './timer';
import { resolveShortcut, type CockpitPhase, type KeyTargetLike } from './keyboard';

type LeadStatus = 'loading' | 'ready' | 'empty' | 'error' | 'forbidden';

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
  };
}

/** Contact minimal pour reprendre une session sans claim (cas rare). */
function toAgentContact(raw: any): AgentCallContact {
  return {
    id: Number(raw.id),
    businessName: String(raw.businessName ?? `Prospect #${raw.id}`),
    phone: raw.phone ?? null,
    email: raw.email ?? null,
    city: raw.city ?? null,
    activity: raw.activity ?? null,
    googleRating: raw.googleRating ?? null,
    googleReviews: raw.googleReviews ?? null,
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
  if ('nextStep' in patch) cleared.push('nextStep');
  if ('nextStepAt' in patch) cleared.push('nextStepAt');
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
  const [mine, setMine] = useState<AgentClaim[]>([]);
  const [pendingAction, setPendingAction] = useState<'skip' | 'release' | null>(null);

  const [kpis, setKpis] = useState<Record<KpiPeriod, PersonalKpis> | null>(null);
  const [kpiLoading, setKpiLoading] = useState(true);
  const [kpiError, setKpiError] = useState<string | null>(null);
  // Incrémenté après chaque compte rendu : la carte « Objectif du mois » se
  // recharge sans attendre son intervalle de 60 s.
  const [targetRefreshKey, setTargetRefreshKey] = useState(0);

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
    } catch (error) {
      setKpiError(errorMessage(error));
    } finally {
      setKpiLoading(false);
    }
  }, []);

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

  const loadNext = useCallback(async () => {
    if (isAdmin) {
      setLeadStatus('forbidden');
      setLeadError("Le poste d'appel est réservé aux commerciaux.");
      setLead(null);
      return;
    }
    setLeadStatus('loading');
    setLeadError(null);
    setNotice(null);
    setLead(null);
    try {
      const result = await api.queue.next();
      if (!result) {
        setLeadStatus('empty');
        void loadMine();
        return;
      }
      setLead(toLead(result));
      setLeadStatus('ready');
      setMine([]);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setLeadStatus('forbidden');
      } else {
        setLeadStatus('error');
      }
      setLeadError(errorMessage(error));
    }
  }, [isAdmin, loadMine]);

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
        setLead(toLead(match));
        setLeadStatus('ready');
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
      setLead({
        item: {
          id: active.queueItemId ?? 0,
          campaignId: active.campaignId ?? 0,
          contactId: active.contactId,
          attempts: 0,
          lastOutcome: null,
        },
        contact: toAgentContact(raw),
        campaign: { id: active.campaignId ?? 0, name: 'Appel en cours' },
      });
      setLeadStatus('ready');
      return true;
    } catch {
      return false;
    }
  }, [restoreCall]);

  const bootstrap = useCallback(async () => {
    if (isAdmin) {
      setLeadStatus('forbidden');
      setLeadError("Le poste d'appel est réservé aux commerciaux.");
      setKpiLoading(false);
      return;
    }
    void loadKpis();
    const resumed = await resumeActiveSession();
    if (resumed) return;
    await loadNext();
  }, [isAdmin, loadKpis, resumeActiveSession, loadNext]);

  useEffect(() => {
    // StrictMode rejoue les effets en développement. Sans ce verrou, deux
    // `GET /queue/next` partaient et réservaient DEUX fiches au même agent.
    if (bootstrapped.current) return;
    bootstrapped.current = true;
    void bootstrap();
  }, [bootstrap]);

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

  useEffect(() => {
    setDraft(EMPTY_DRAFT);
    setDraftErrors({});
    setScriptOpen(false);
  }, [lead?.item.id]);

  /* ------------------------------------------------------------------ *
   * Actions appel
   * ------------------------------------------------------------------ */

  const handleStart = useCallback(async () => {
    if (!lead) return;
    if (!online) {
      toast('Hors ligne : impossible de démarrer un appel.', 'error');
      return;
    }
    clearCallError();
    setDraft(EMPTY_DRAFT);
    setDraftErrors({});
    const result = await startCall({
      contactId: lead.contact.id,
      queueItemId: lead.item.id > 0 ? lead.item.id : null,
      campaignId: lead.campaign.id > 0 ? lead.campaign.id : null,
    });
    if (!result.ok) toast(result.error ?? 'Démarrage impossible.', 'error');
  }, [lead, online, clearCallError, startCall, toast]);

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
    setTargetRefreshKey((key) => key + 1);
    await Promise.allSettled([loadNext(), loadKpis()]);
  }, [loadNext, loadKpis]);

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

  const skipLead = useCallback(async () => {
    if (!lead || interactionBusy || callPhase !== 'idle') return;
    if (!online) {
      toast('Hors ligne : action désactivée.', 'error');
      return;
    }
    setPendingAction('skip');
    try {
      await api.queue.skip(lead.item.id);
      toast('Fiche passée.', 'info');
      await loadNext();
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setPendingAction(null);
    }
  }, [lead, interactionBusy, callPhase, online, toast, loadNext]);

  const releaseLead = useCallback(async () => {
    if (!lead || interactionBusy || callPhase !== 'idle') return;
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
      setNotice('Fiche libérée. Elle est de nouveau disponible pour la file.');
      void loadMine();
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setPendingAction(null);
    }
  }, [lead, interactionBusy, callPhase, online, toast, loadMine]);

  const loadClaim = useCallback((claim: AgentClaim) => {
    setLead(toLead(claim));
    setLeadStatus('ready');
    setLeadError(null);
    setNotice(null);
  }, []);

  /* ------------------------------------------------------------------ *
   * Panneau de compte rendu
   * ------------------------------------------------------------------ */

  const selectDisposition = useCallback((disposition: CallDisposition) => {
    setDraft((previous) => {
      const needsStep = requiresNextStep(disposition);
      const needsDate = requiresNextStepAt(disposition);
      return {
        ...previous,
        disposition,
        nextStep: needsStep ? previous.nextStep || defaultNextStepFor(disposition) : '',
        nextStepAt: needsDate
          ? previous.nextStepAt || localDateInput(1)
          : needsStep
            ? previous.nextStepAt
            : '',
      };
    });
    setDraftErrors((previous) => {
      const next = { ...previous };
      delete next.disposition;
      delete next.nextStep;
      delete next.nextStepAt;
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
    if (leadStatus === 'loading' || leadStatus === 'forbidden' || leadStatus === 'error') return 'loading';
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
      if (cancelConfirmOpen) return;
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
      if (action.type === 'skip') {
        event.preventDefault();
        void skipLead();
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
  }, [cancelConfirmOpen, cockpitPhase, selectDisposition, skipLead, releaseLead, closeOverlays]);

  /* ------------------------------------------------------------------ *
   * Rendu
   * ------------------------------------------------------------------ */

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
        <div className="ml-auto flex items-center gap-2">
          {!callActive && (leadStatus === 'empty' || leadStatus === 'error') && (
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

      {leadStatus !== 'forbidden' && (
        <KpiStrip kpis={kpis} loading={kpiLoading} error={kpiError} onRetry={() => void loadKpis()} />
      )}

      {!isAdmin && leadStatus !== 'forbidden' && (
        <TargetProgressCard refreshKey={targetRefreshKey} />
      )}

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

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="min-w-0 space-y-4">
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
              mine={mine}
              online={online}
              onRetry={() => void loadNext()}
              onLoadClaim={loadClaim}
            />
          )}

          {lead && leadStatus === 'ready' && (
            <LeadCard
              lead={lead}
              callPhase={callPhase}
              busy={interactionBusy}
              online={online}
              onStart={() => void handleStart()}
              onSkip={() => void skipLead()}
              onRelease={() => void releaseLead()}
            />
          )}

          {/* Mobile : le compte rendu suit la fiche, jamais une modale qui
              masquerait le prospect. */}
          {wrapUpVisible && lead && (
            <div className="xl:hidden">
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
            </div>
          )}
        </div>

        <aside className="hidden xl:block">
          <div className="sticky top-24 space-y-4">
            {wrapUpVisible && lead ? (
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
            ) : lead ? (
              <ScriptPanel lead={lead} draft={draft} />
            ) : null}
            <ShortcutCard />
          </div>
        </aside>
      </div>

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
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Sous-composants d'écran
 * ------------------------------------------------------------------ */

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

function EmptyQueue({
  notice,
  mine,
  online,
  onRetry,
  onLoadClaim,
}: {
  notice: string | null;
  mine: AgentClaim[];
  online: boolean;
  onRetry: () => void;
  onLoadClaim: (claim: AgentClaim) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CheckCircle2 className="h-4 w-4 text-success" />
          Aucun lead à appeler pour le moment
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {notice ??
            "La file est vide, votre quota du jour est atteint, ou la campagne est en distribution manuelle. Rien n'a été écrit localement."}
        </p>

        <Button type="button" onClick={onRetry} disabled={!online}>
          <RefreshCw className="h-4 w-4" /> Recharger la file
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

function ShortcutCard() {
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">Raccourcis</CardTitle>
      </CardHeader>
      <CardContent className="space-y-1.5 p-4 pt-0 text-xs text-muted-foreground">
        <p className="flex items-center justify-between gap-2">
          <span>Disposition (compte rendu)</span>
          <span>
            <Kbd>1</Kbd>–<Kbd>8</Kbd>
          </span>
        </p>
        <p className="flex items-center justify-between gap-2">
          <span>Passer la fiche</span>
          <Kbd>S</Kbd>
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
