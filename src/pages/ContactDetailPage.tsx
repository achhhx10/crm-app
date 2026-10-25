import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { api, ApiError, isTimeoutError, type TeamUser } from '../lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { ErrorState } from '../components/ui/error-state';
import { Select } from '../components/ui/select';
import { Dialog, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { useToast } from '../components/ui/toast';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { ArrowLeft, Phone, Mail, MapPin, Star, ExternalLink, Gift, Pencil, PhoneCall, Wallet, Ban, MessageCircleQuestion, ShieldCheck, ShieldOff, Download, Plus } from 'lucide-react';
import { formatDate, formatDateTime, formatDuration, formatCurrency, OBJECTIONS } from '../lib/utils';
import { StageBadge, CallResultBadge, ReferralStatusBadge, DealStatusBadge } from '../components/ui/status-badges';
import { CallFormDialog } from '../components/ui/call-form-dialog';
import { ContactEditDialog } from '../components/contacts/ContactEditDialog';
import type { Contact, Call } from '../types';

interface ReferralItem {
  id: number;
  referredName: string | null;
  referredPhone: string | null;
  status: string | null;
}

interface DealRow {
  id: number;
  contactId: number;
  amount: number | null;
  siteType: string | null;
  status: string | null;
  createdAt?: string;
}

const SITE_TYPES: Record<string, string> = {
  vitrine_simple: 'Vitrine Simple',
  vitrine_complete: 'Vitrine Complète',
  ecommerce: 'E-commerce',
  sur_mesure: 'Sur Mesure',
};

/* ------------------------------------------------------------------ *
 * Conformité — contrats purs, testables sans DOM
 * ------------------------------------------------------------------ */

/** Destination après une anonymisation réussie (le prospect n'existe plus). */
export const COMPLIANCE_REDIRECT_PATH = '/contacts';

/**
 * La confirmation est EXACTEMENT le mot `ANONYMISER`, aux espaces de bord près.
 * Volontairement pas insensible à la casse : une action irréversible mérite une
 * saisie délibérée, pas un `anonymiser` recopié machinalement.
 */
export function isAnonymizationConfirmed(value: string): boolean {
  return String(value ?? '').trim() === 'ANONYMISER';
}

/** Un prospect déjà anonymisé, ou absent, ne peut plus être anonymisé. */
export function canAnonymize(
  contact: Pick<Contact, 'anonymizedAt'> | null | undefined,
): boolean {
  return Boolean(contact) && !contact!.anonymizedAt;
}

/** Le bouton destructif reste désactivé tant que motif + confirmation manquent. */
export function isAnonymizeFormValid(reason: string, confirmation: string): boolean {
  const trimmed = String(reason ?? '').trim();
  return trimmed.length >= 5 && trimmed.length <= 300 && isAnonymizationConfirmed(confirmation);
}

/** Message + destination, calculés une seule fois et réutilisés par l'écran. */
export function anonymizeSuccessPlan(contactId: number): { message: string; redirectTo: string } {
  return {
    message: `Prospect #${contactId} anonymisé. Les appels et deals sont conservés ; coordonnées et notes sont effacés.`,
    redirectTo: COMPLIANCE_REDIRECT_PATH,
  };
}

export interface ComplianceCardProps {
  /** Seul un admin voit la carte ; un agent ne reçoit AUCUN contrôle. */
  isAdmin: boolean;
  contact: Pick<Contact, 'id' | 'businessName' | 'anonymizedAt'> | null;
  onExport?: () => void;
  onOpenAnonymize?: () => void;
  exportLoading?: boolean;
  exportError?: string | null;
  successMessage?: string | null;
}

/**
 * Carte « Conformité » du dossier prospect.
 *
 * Composant de présentation pur : il ne lit ni `localStorage` ni l'API, ce qui
 * permet de le rendre en SSR dans les tests E2E et de figer exactement ce que
 * voit un admin, un agent, ou un dossier déjà anonymisé.
 */
export function ComplianceCard({
  isAdmin,
  contact,
  onExport,
  onOpenAnonymize,
  exportLoading = false,
  exportError = null,
  successMessage = null,
}: ComplianceCardProps) {
  if (!isAdmin || !contact) return null;

  const anonymized = !canAnonymize(contact);

  return (
    <Card data-testid="compliance-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5" />
          Conformité
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {anonymized ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">Anonymisé</Badge>
            <span className="text-muted-foreground">
              {contact.anonymizedAt ? `le ${formatDateTime(contact.anonymizedAt)}` : 'prospect anonymisé'}
            </span>
            <span className="text-muted-foreground">
              Coordonnées et notes effacées ; historique agrégé conservé.
            </span>
          </div>
        ) : (
          <>
            <p className="text-muted-foreground">
              Exportez le dossier complet (RGPD) ou anonymisez définitivement ce prospect.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onExport}
                disabled={exportLoading}
                aria-label="Exporter le prospect en JSON"
              >
                <Download className="h-3.5 w-3.5 mr-1" />
                {exportLoading ? 'Export en cours…' : 'Exporter en JSON'}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={onOpenAnonymize}
                aria-label="Anonymiser ce prospect"
              >
                <ShieldOff className="h-3.5 w-3.5 mr-1" />
                Anonymiser ce prospect
              </Button>
            </div>
          </>
        )}

        {exportError && (
          <p role="alert" className="rounded-md bg-destructive/10 p-2 text-destructive">
            {exportError}
          </p>
        )}
        {successMessage && (
          <p role="status" className="rounded-md bg-success/15 p-2 text-success">
            {successMessage}
          </p>
        )}
      </CardContent>
    </Card>
  );
}


/* ------------------------------------------------------------------ *
 * Échec de chargement — 404 métier vs panne réseau
 * ------------------------------------------------------------------ */

/** Blocs secondaires de la fiche : chacun garde ses données en cas d'échec. */
export type ContactSectionKey = 'calls' | 'referrals' | 'history' | 'meetings' | 'notes';

export const SECTION_LABELS: Record<ContactSectionKey, string> = {
  calls: 'appels',
  referrals: 'recommandations',
  history: 'historique des étapes',
  meetings: 'rendez-vous',
  notes: 'notes internes',
};

/**
 * Un `catch(() => null)` confondait deux situations que l'utilisateur ne peut
 * pas traiter de la même façon :
 *
 *  - `404` : le prospect n'existe pas (ou plus) — message métier, retour liste ;
 *  - réseau / serveur : la fiche existe probablement encore, il faut réessayer
 *    et surtout NE PAS afficher « Prospect introuvable ».
 */
export type ContactLoadFailure =
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

export function contactLoadFailure(error: unknown): ContactLoadFailure {
  if (error instanceof ApiError) {
    if (error.status === 404) return { kind: 'not_found' };
    if (error.status === 403) {
      return { kind: 'error', message: "Vous n’avez pas accès à ce prospect." };
    }
    if (error.status === 429) {
      return {
        kind: 'error',
        message: 'Trop de requêtes : patientez quelques secondes avant de réessayer.',
      };
    }
    if (error.status >= 500) {
      return {
        kind: 'error',
        message: 'Le serveur a rencontré une erreur. La fiche n’a pas été modifiée.',
      };
    }
    const serverMessage = typeof error.payload?.error === 'string' ? error.payload.error : '';
    return {
      kind: 'error',
      message: serverMessage || `Le chargement de la fiche a échoué (HTTP ${error.status}).`,
    };
  }
  if (isTimeoutError(error)) {
    return {
      kind: 'error',
      message: 'Le serveur n’a pas répondu à temps. Vérifiez votre connexion puis réessayez.',
    };
  }
  if (error instanceof TypeError) {
    return {
      kind: 'error',
      message: 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.',
    };
  }
  return {
    kind: 'error',
    message: error instanceof Error && error.message
      ? error.message
      : 'Le chargement de la fiche a échoué.',
  };
}

export type ContactDetailViewState = 'loading' | 'not_found' | 'error' | 'content';

/**
 * Priorité d'affichage de la FICHE :
 *
 * 1. un 404 est autoritaire → page « introuvable » ;
 * 2. une fiche déjà chargée reste affichée, même si le rafraîchissement a
 *    échoué (le bandeau daté explique l'échec) ;
 * 3. sans fiche : chargement, puis erreur avec reprise — jamais « introuvable ».
 */
export function contactDetailState(
  loading: boolean,
  hasContact: boolean,
  failure: ContactLoadFailure | null,
): ContactDetailViewState {
  if (failure?.kind === 'not_found') return 'not_found';
  if (hasContact) return 'content';
  if (loading) return 'loading';
  if (failure?.kind === 'error') return 'error';
  return 'loading';
}

/** Heure du dernier chargement réussi, pour dater un bandeau d'échec. */
export function detailUpdatedLabel(timestamp: number | null): string | null {
  if (!timestamp) return null;
  try {
    return new Date(timestamp).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return null;
  }
}

/**
 * Bandeau d'échec de rafraîchissement. `inline` : la fiche déjà affichée reste
 * lisible sous le bandeau, contrairement à une page d'erreur qui la masquerait.
 */
export function ContactDetailRefreshBanner({
  title = 'Impossible d’actualiser la fiche',
  message,
  updatedAt,
  onRetry,
}: {
  title?: string;
  message: string;
  updatedAt: number | null;
  onRetry: () => void;
}) {
  const at = detailUpdatedLabel(updatedAt);
  return (
    <ErrorState
      variant="inline"
      title={title}
      description={`${message}${
        at
          ? ` Dernière mise à jour réussie à ${at}.`
          : ' Les informations affichées datent du dernier chargement réussi.'
      }`}
      onRetry={onRetry}
    />
  );
}

export function ContactDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { toast } = useToast();
  const currentUser = JSON.parse(localStorage.getItem('crm_user') || '{}');
  const isAdmin = currentUser?.role === 'admin';
  const [contact, setContact] = useState<Contact | null>(null);
  const [calls, setCalls] = useState<Call[]>([]);
  const [referralsData, setReferralsData] = useState<{ referrals: ReferralItem[]; total: number; signed: number }>({ referrals: [], total: 0, signed: 0 });
  const [deals, setDeals] = useState<DealRow[]>([]);
  const [loading, setLoading] = useState(true);
  /** Échec de la fiche elle-même : `null` = dernier chargement réussi. */
  const [loadFailure, setLoadFailure] = useState<ContactLoadFailure | null>(null);
  /** Échec d'un bloc secondaire : le bloc garde ses dernières données. */
  const [sectionErrors, setSectionErrors] = useState<Partial<Record<ContactSectionKey, string | null>>>({});
  const [dealsError, setDealsError] = useState<string | null>(null);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  /** Incrémenté pour rejouer le chargement complet depuis une reprise. */
  const [reloadKey, setReloadKey] = useState(0);
  /** Dernier identifiant chargé : changer de fiche ne montre pas l'ancienne. */
  const loadedIdRef = useRef<number | null>(null);
  const [showEdit, setShowEdit] = useState(false);
  const [showCall, setShowCall] = useState(false);
  // Roster COMPLÈTE, comptes désactivés compris, et typée `TeamUser` : le type
  // précédent `{ id, name }[]` perdait `disabledAt`, et le dialogue d'édition —
  // seul endroit qui décide d'un destinataire — n'avait alors aucun moyen de
  // distinguer un rep actif d'un rep parti.
  const [team, setTeam] = useState<TeamUser[]>([]);
  const [meetings, setMeetings] = useState<Array<{ id: number; at: string; mode: string; address: string | null; status: string; userName: string | null }>>([]);
  const [notes, setNotes] = useState<Array<{ id: number; body: string; tags: string[]; createdAt: string; authorName: string | null }>>([]);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteTags, setNoteTags] = useState('');
  const [meetingAt, setMeetingAt] = useState('');
  const [meetingMode, setMeetingMode] = useState('visite');
  const [showDnc, setShowDnc] = useState(false);
  const [showRequest, setShowRequest] = useState(false);
  const [requestReason, setRequestReason] = useState('recherche_technique');
  const [requestMessage, setRequestMessage] = useState('');
  const [requestSent, setRequestSent] = useState(false);
  const [dncReason, setDncReason] = useState('refus_appel');
  const [dncBusy, setDncBusy] = useState(false);
  const [dncError, setDncError] = useState<string | null>(null);
  // --- Conformité (admin) -------------------------------------------------
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [complianceMessage, setComplianceMessage] = useState<string | null>(null);
  const [showAnonymize, setShowAnonymize] = useState(false);
  const [anonymizeReason, setAnonymizeReason] = useState('');
  const [anonymizeConfirm, setAnonymizeConfirm] = useState('');
  const [anonymizeError, setAnonymizeError] = useState<string | null>(null);
  const [anonymizing, setAnonymizing] = useState(false);
  const [stageHistory, setStageHistory] = useState<Array<{
    id: number;
    fromStage: string | null;
    toStage: string;
    changedBy: number | null;
    changedByName: string | null;
    createdAt: string;
  }>>([]);

  useEffect(() => {
    if (!id) return;
    const contactId = Number(id);
    let cancelled = false;
    // Nouvelle fiche : on repart d'un écran propre. Sans ça, la fiche
    // précédente resterait affichée pendant le chargement (et son éventuel
    // bandeau « introuvable » suivrait la navigation).
    if (loadedIdRef.current !== contactId) {
      loadedIdRef.current = contactId;
      setContact(null);
      setLoadFailure(null);
      setSectionErrors({});
      setDeals([]);
      setDealsError(null);
      setLastLoadedAt(null);
    }
    setLoading(true);
    // On ne vide PAS `loadFailure` avant le résultat : pendant un rafraîchissement
    // d'une fiche déjà affichée, le bandeau précédent reste lisible plutôt que
    // de clignoter. Il est remplacé par le résultat, succès ou échec.
    void (async () => {
      const [contactRes, callsRes, referralsRes, historyRes, meetingsRes, notesRes] =
        await Promise.allSettled([
          api.contacts.get(contactId),
          api.calls.byContact(contactId),
          api.referrals.byContact(contactId),
          api.contacts.history(contactId),
          api.contactMeetings(contactId),
          api.contactNotes(contactId),
        ]);
      if (cancelled) return;

      // --- Fiche : 404 métier vs panne -------------------------------
      if (contactRes.status === 'rejected') {
        setLoadFailure(contactLoadFailure(contactRes.reason));
      } else if (contactRes.value) {
        setContact(contactRes.value);
        setLoadFailure(null);
        setLastLoadedAt(Date.now());
      } else {
        // Une réponse vide n'est pas un 404 : c'est un contrat serveur cassé.
        setLoadFailure({
          kind: 'error',
          message: 'Le serveur a répondu sans contenu pour ce prospect. Réessayez.',
        });
      }

      // --- Blocs secondaires : conservés si l'appel échoue ------------
      const nextErrors: Partial<Record<ContactSectionKey, string | null>> = {
        calls: null, referrals: null, history: null, meetings: null, notes: null,
      };
      if (callsRes.status === 'fulfilled') setCalls(callsRes.value || []);
      else nextErrors.calls = 'Impossible de charger les appels.';
      if (referralsRes.status === 'fulfilled') {
        setReferralsData(referralsRes.value || { referrals: [], total: 0, signed: 0 });
      } else nextErrors.referrals = 'Impossible de charger les recommandations.';
      if (historyRes.status === 'fulfilled') setStageHistory(historyRes.value || []);
      else nextErrors.history = 'Impossible de charger l’historique des étapes.';
      if (meetingsRes.status === 'fulfilled') setMeetings((meetingsRes.value as any)?.meetings || []);
      else nextErrors.meetings = 'Impossible de charger les rendez-vous.';
      if (notesRes.status === 'fulfilled') setNotes((notesRes.value as any)?.notes || []);
      else nextErrors.notes = 'Impossible de charger les notes internes.';

      // Une panne de la fiche explique déjà l'échec des blocs : pas de doublon.
      setSectionErrors(contactRes.status === 'rejected' ? {} : nextErrors);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [id, reloadKey]);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    // On NE filtre PAS ici : cette roster n'alimente que le sélecteur
    // d'affectation, qui écarte les désactivés au moment du choix
    // (`assignableReps`, dans ContactEditDialog). Un rep parti reste lisible.
    api.auth.users()
      .then((res) => {
        if (!cancelled) setTeam(Array.isArray(res) ? res : []);
      })
      .catch(() => {
        if (!cancelled) setTeam([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const reloadContact = async () => {
    if (!id) return;
    try {
      const next = await api.contacts.get(Number(id));
      if (!next) {
        setLoadFailure({
          kind: 'error',
          message: 'Le serveur a répondu sans contenu pour ce prospect. Réessayez.',
        });
        return;
      }
      setContact(next);
      setLoadFailure(null);
      setLastLoadedAt(Date.now());
    } catch (error) {
      // Un rafraîchissement raté ne détruit pas la fiche affichée : on garde
      // les dernières données et on date l'échec. Un 404 reste autoritaire.
      setLoadFailure(contactLoadFailure(error));
    }
  };

  const reloadCalls = async () => {
    if (!id) return;
    try {
      setCalls((await api.calls.byContact(Number(id))) || []);
      setSectionErrors((prev) => ({ ...prev, calls: null }));
    } catch {
      setSectionErrors((prev) => ({ ...prev, calls: 'Impossible de charger les appels.' }));
    }
  };

  const scheduleMeeting = async () => {
    if (!id || !meetingAt) return;
    try {
      await api.scheduleMeeting(Number(id), { at: meetingAt, mode: meetingMode });
      setMeetingAt('');
      setMeetings((await api.contactMeetings(Number(id))).meetings || []);
    } catch { /* le formulaire reste rempli pour réessayer */ }
  };

  const addNote = async () => {
    if (!id || !noteDraft.trim()) return;
    try {
      await api.addContactNote(
        Number(id),
        noteDraft.trim(),
        noteTags.split(/[\s,]+/).map((t) => t.replace(/^#/, '')).filter(Boolean),
      );
      setNoteDraft('');
      setNoteTags('');
      setNotes((await api.contactNotes(Number(id))).notes || []);
    } catch { /* idem */ }
  };

  const sendRequest = async () => {
    if (!id) return;
    try {
      await api.openRequest({ contactId: Number(id), reasonCode: requestReason, message: requestMessage || null });
      setShowRequest(false);
      setRequestSent(true);
      setRequestMessage('');
    } catch { /* le formulaire reste ouvert pour réessayer */ }
  };

  const applyDnc = async () => {
    if (!id || dncBusy) return;
    setDncBusy(true);
    setDncError(null);
    try {
      await api.contacts.update(Number(id), { dnc: 1, dncReason });
      setShowDnc(false);
      await reloadContact();
    } catch (error) {
      setDncError(error instanceof Error ? error.message : "L'opt-out a échoué.");
    } finally {
      setDncBusy(false);
    }
  };

  const exportContactJson = async () => {
    if (!contact) return;
    setExporting(true);
    setExportError(null);
    setComplianceMessage(null);
    try {
      const { filename } = await api.compliance.exportContact(contact.id);
      setComplianceMessage(`Export JSON téléchargé : ${filename}`);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "L'export a échoué.");
    } finally {
      setExporting(false);
    }
  };

  const submitAnonymization = async () => {
    if (!contact || !isAnonymizeFormValid(anonymizeReason, anonymizeConfirm) || anonymizing) return;
    setAnonymizing(true);
    setAnonymizeError(null);
    try {
      await api.compliance.anonymizeContact(contact.id, {
        confirm: true,
        reason: anonymizeReason.trim(),
      });
      const plan = anonymizeSuccessPlan(contact.id);
      setComplianceMessage(plan.message);
      setShowAnonymize(false);
      // Le toast global survit à la navigation : l'admin voit la confirmation
      // sur la liste des prospects, pas seulement pendant les 900 ms passées
      // sur une fiche désormais vide de coordonnées.
      toast(plan.message, 'success');
      navigate(plan.redirectTo);
    } catch (error) {
      setAnonymizeError(error instanceof Error ? error.message : "L'anonymisation a échoué.");
    } finally {
      setAnonymizing(false);
    }
  };

  const reloadHistory = async () => {
    if (!id) return;
    try {
      setStageHistory((await api.contacts.history(Number(id))) || []);
      setSectionErrors((prev) => ({ ...prev, history: null }));
    } catch {
      setSectionErrors((prev) => ({ ...prev, history: 'Impossible de charger l’historique des étapes.' }));
    }
  };

  /**
   * Deals du prospect (admin). Un échec laissait la section afficher « Aucun
   * deal pour ce prospect » : on distingue désormais l'erreur du vide et on
   * conserve la liste précédente.
   */
  const loadDeals = useCallback(async (contactId: number) => {
    try {
      const res = await api.deals.list({ contactId: String(contactId), limit: '50' });
      setDeals(res.deals || []);
      setDealsError(null);
    } catch (error) {
      setDealsError(
        error instanceof TypeError
          ? 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.'
          : 'Impossible de charger les deals de ce prospect.',
      );
    }
  }, []);

  // L'agent propriétaire voit les affaires de son prospect en lecture seule ;
  // l'admin voit tout. Les autres rôles n'ont pas cette section.
  const canSeeDeals = isAdmin || (contact ? Number(contact.assignedTo) === Number(currentUser?.id) : false);

  useEffect(() => {
    if (!canSeeDeals || !id) return;
    void loadDeals(Number(id));
  }, [canSeeDeals, id, loadDeals]);

  const retryAll = useCallback(() => setReloadKey((key) => key + 1), []);

  const viewState = contactDetailState(loading, Boolean(contact), loadFailure);

  if (viewState === 'loading') {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-muted-foreground">Chargement...</p>
      </div>
    );
  }

  // 404 réel : un message métier, pas une panne. Un 403 ou un 5xx passent par
  // `ErrorState` ci-dessous, avec une reprise — l'utilisateur ne doit jamais
  // lire « introuvable » quand le serveur est simplement muet.
  if (viewState === 'not_found') {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-4">
        <p className="text-muted-foreground">Prospect introuvable</p>
        <Button asChild variant="outline">
          <Link to="/contacts"><ArrowLeft className="h-4 w-4 mr-2" /> Retour aux prospects</Link>
        </Button>
      </div>
    );
  }

  if (viewState === 'error' || !contact) {
    return (
      <ErrorState
        title="Impossible de charger ce prospect"
        description={loadFailure?.kind === 'error'
          ? loadFailure.message
          : 'La fiche n’a pas pu être chargée. Réessayez.'}
        onRetry={retryAll}
      >
        <Button asChild variant="ghost" size="sm">
          <Link to="/contacts"><ArrowLeft className="h-3.5 w-3.5 mr-1.5" /> Retour aux prospects</Link>
        </Button>
      </ErrorState>
    );
  }

  const failedSections = (Object.keys(SECTION_LABELS) as ContactSectionKey[])
    .filter((key) => Boolean(sectionErrors[key]))
    .map((key) => SECTION_LABELS[key]);
  const refreshMessage = [
    loadFailure?.kind === 'error' ? loadFailure.message : null,
    failedSections.length > 0
      ? `Certaines informations n’ont pas pu être chargées (${failedSections.join(', ')}).`
      : null,
  ].filter(Boolean).join(' ');
  const sectionFailed = (key: ContactSectionKey) => Boolean(sectionErrors[key]);

  return (
    <div className="space-y-6">
      {refreshMessage && (
        <ContactDetailRefreshBanner
          title={loadFailure?.kind === 'error' ? 'Impossible d’actualiser la fiche' : 'Chargement partiel'}
          message={refreshMessage}
          updatedAt={lastLoadedAt}
          onRetry={retryAll}
        />
      )}
      {/* Header */}
      <div className="flex flex-wrap items-center gap-4">
        <Button variant="ghost" size="icon" asChild>
          <Link to="/contacts"><ArrowLeft className="h-5 w-5" /></Link>
        </Button>
        <div className="flex-1 min-w-[200px]">
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">{contact.businessName}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <StageBadge stage={contact.stage} />
            {contact.phone && !contact.dnc ? (
              <Button size="sm" asChild>
                <a href={`tel:${contact.phone}`}>
                  <PhoneCall className="h-3.5 w-3.5 mr-1" /> Appeler
                </a>
              </Button>
            ) : (
              <Button size="sm" onClick={() => setShowCall(true)}>
                <PhoneCall className="h-3.5 w-3.5 mr-1" /> Enregistrer un appel
              </Button>
            )}
            {(isAdmin || Number(contact.assignedTo) === Number(currentUser?.id)) && (
              <Button size="sm" variant="outline" onClick={() => setShowEdit(true)}>
                <Pencil className="h-3.5 w-3.5 mr-1" /> Modifier
              </Button>
            )}
            {contact.phone && !contact.dnc && (
              <Button size="sm" variant="secondary" onClick={() => setShowCall(true)}>
                <PhoneCall className="h-3.5 w-3.5 mr-1" /> Enregistrer un appel
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setShowRequest(true)}>
              <MessageCircleQuestion className="h-3.5 w-3.5 mr-1" /> Demander à l&apos;admin
            </Button>
            {!contact.dnc && (
              <Button size="sm" variant="ghost" onClick={() => setShowDnc(true)}>
                <Ban className="h-3.5 w-3.5 mr-1" /> Ne plus appeler
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Contact Info */}
      <Card>
        <CardHeader>
          <CardTitle>Informations</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-sm">
            {contact.contactName && (
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">Contact:</span>
                <span className="font-medium">{contact.contactName}</span>
              </div>
            )}
            {contact.phone && (
              <div className="flex items-center gap-2">
                <Phone className="h-4 w-4 text-muted-foreground" />
                <a href={`tel:${contact.phone}`} className="hover:underline">{contact.phone}</a>
              </div>
            )}
            {contact.email && (
              <div className="flex items-center gap-2">
                <Mail className="h-4 w-4 text-muted-foreground" />
                <a href={`mailto:${contact.email}`} className="hover:underline">{contact.email}</a>
              </div>
            )}
            {contact.activity && (
              <div>
                <span className="text-muted-foreground">Activité:</span>{' '}
                <span>{contact.activity}</span>
              </div>
            )}
            {contact.city && (
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-muted-foreground" />
                <span>{contact.city}</span>
              </div>
            )}
            {contact.googleRating && (
              <div className="flex items-center gap-2">
                <Star className="h-4 w-4 text-warning" />
                <span>{contact.googleRating}</span>
                {contact.googleReviews && <span className="text-muted-foreground">({contact.googleReviews} avis)</span>}
              </div>
            )}
            {contact.hasSite && (
              <div>
                <span className="text-muted-foreground">Site:</span>{' '}
                {contact.hasSite === 'pas_de_site' && <span className="text-destructive">Pas de site</span>}
                {contact.hasSite === 'site_vetuste' && <span className="text-warning">Site vétuste</span>}
                {contact.hasSite === 'site_fonctionnel' && <span className="text-success">Site fonctionnel</span>}
                {contact.siteUrl && (
                  <a href={contact.siteUrl} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline ml-1">
                    <ExternalLink className="h-3 w-3 inline" />
                  </a>
                )}
              </div>
            )}
            {contact.source && (
              <div>
                <span className="text-muted-foreground">Source:</span>{' '}
                <span>{contact.source}</span>
              </div>
            )}
            {contact.objection && (
              <div>
                <span className="text-muted-foreground">Objection:</span>{' '}
                <span>{OBJECTIONS[contact.objection] || contact.objection}</span>
              </div>
            )}
            {contact.createdAt && (
              <div>
                <span className="text-muted-foreground">Créé le:</span>{' '}
                <span>{formatDate(contact.createdAt)}</span>
              </div>
            )}
          </div>
          {contact.notes && (
            <div className="mt-4 p-3 rounded-lg bg-muted text-sm">
              <span className="text-muted-foreground">Notes:</span> {contact.notes}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Deals (admin only — callers do not need per-contact revenue) */}
      {canSeeDeals && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <Wallet className="h-5 w-5" />
              Devis & Deals
            </CardTitle>
            <div className="flex items-center gap-2">
              <Badge variant="secondary">{deals.length}</Badge>
              <Button asChild size="sm" variant="outline">
                <Link
                  to="/affaires"
                  state={{
                    createForContact: {
                      id: contact.id,
                      businessName: contact.businessName,
                      phone: contact.phone,
                    },
                  }}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" /> Nouvelle affaire
                </Link>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {dealsError && (
              <div className="p-4">
                <ErrorState
                  variant="inline"
                  title="Impossible de charger les deals"
                  description={`${dealsError}${
                    detailUpdatedLabel(lastLoadedAt)
                      ? ` Dernière mise à jour réussie à ${detailUpdatedLabel(lastLoadedAt)}.`
                      : ''
                  }`}
                  onRetry={() => { if (id) void loadDeals(Number(id)); }}
                />
              </div>
            )}
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Montant</TableHead>
                  <TableHead>Type de site</TableHead>
                  <TableHead>Statut</TableHead>
                  <TableHead>Créé le</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deals.map((deal) => (
                  <TableRow key={deal.id}>
                    <TableCell className="font-medium">{formatCurrency(deal.amount)}</TableCell>
                    <TableCell>{deal.siteType ? SITE_TYPES[deal.siteType] || deal.siteType : '-'}</TableCell>
                    <TableCell><DealStatusBadge status={deal.status} /></TableCell>
                    <TableCell>{deal.createdAt ? formatDate(deal.createdAt) : '-'}</TableCell>
                  </TableRow>
                ))}
                {deals.length === 0 && !dealsError && (
                  <TableRow>
                    <TableCell colSpan={4} className="text-center py-8 text-muted-foreground">
                      Aucun deal pour ce prospect
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Conformité (admin) — export JSON et anonymisation irréversible */}
      <ComplianceCard
        isAdmin={isAdmin}
        contact={contact}
        onExport={() => void exportContactJson()}
        onOpenAnonymize={() => {
          setAnonymizeError(null);
          setAnonymizeReason('');
          setAnonymizeConfirm('');
          setShowAnonymize(true);
        }}
        exportLoading={exporting}
        exportError={exportError}
        successMessage={complianceMessage}
      />

      {/* Stage History */}
      <Card>
        <CardHeader>
          <CardTitle>Historique des stages</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {stageHistory.length === 0 ? (
            sectionFailed('history') ? (
              <p className="flex flex-wrap items-center gap-2 p-6 text-sm text-destructive">
                {sectionErrors.history}
                <Button size="sm" variant="outline" onClick={retryAll}>Réessayer</Button>
              </p>
            ) : (
              <p className="p-6 text-sm text-muted-foreground">Aucun changement de stage enregistré.</p>
            )
          ) : (
            <ol className="divide-y">
              {stageHistory.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-6 py-3 text-sm">
                  <span className="w-[152px] shrink-0 text-muted-foreground">{formatDateTime(h.createdAt)}</span>
                  <span className="flex items-center gap-2">
                    {h.fromStage ? <StageBadge stage={h.fromStage} /> : <span className="text-muted-foreground">Création</span>}
                    <span aria-hidden="true" className="text-muted-foreground">→</span>
                    <StageBadge stage={h.toStage} />
                  </span>
                  {h.changedByName && <span className="ml-auto text-xs text-muted-foreground">par {h.changedByName}</span>}
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>

      {/* Rendez-vous */}
      <Card>
        <CardHeader>
          <CardTitle>Rendez-vous</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              className="h-9 rounded-md border border-input bg-background px-2 text-sm"
              value={meetingAt}
              onChange={(e) => setMeetingAt(e.target.value)}
              aria-label="Date du rendez-vous"
            />
            <Select className="w-auto" value={meetingMode} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setMeetingMode(e.target.value)} aria-label="Mode">
              <option value="visite">Visite</option>
              <option value="visio">Visio</option>
              <option value="telephone">Téléphone</option>
            </Select>
            <Button size="sm" variant="outline" onClick={() => void scheduleMeeting()} disabled={!meetingAt}>
              Planifier
            </Button>
          </div>
          {meetings.length === 0 ? (
            sectionFailed('meetings') ? (
              <p className="flex flex-wrap items-center gap-2 text-sm text-destructive">
                {sectionErrors.meetings}
                <Button size="sm" variant="outline" onClick={retryAll}>Réessayer</Button>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Aucun rendez-vous planifié.</p>
            )
          ) : (
            <ul className="divide-y text-sm">
              {meetings.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="tabular-nums text-muted-foreground">
                    {formatDateTime(m.at)}
                  </span>
                  <span className="text-muted-foreground">· {m.mode}{m.address ? ` · ${m.address}` : ''}</span>
                  {m.userName && <span className="ml-auto text-xs text-muted-foreground">{m.userName}</span>}
                  <Badge variant={m.status === 'planifie' ? 'default' : 'secondary'}>{m.status}</Badge>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Notes internes */}
      <Card>
        <CardHeader>
          <CardTitle>Notes internes</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row">
            <textarea
              className="min-h-[70px] flex-1 rounded-md border border-input bg-background p-2 text-sm"
              placeholder="Contexte, argument qui a marché, promesse faite…"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              aria-label="Nouvelle note interne"
            />
            <div className="flex flex-col gap-2">
              <input
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm sm:w-44"
                placeholder="#devis #a-suivre"
                value={noteTags}
                onChange={(e) => setNoteTags(e.target.value)}
                aria-label="Tags (séparés par des espaces)"
              />
              <Button size="sm" onClick={() => void addNote()} disabled={!noteDraft.trim()}>
                Ajouter
              </Button>
            </div>
          </div>
          {notes.length === 0 ? (
            sectionFailed('notes') ? (
              <p className="flex flex-wrap items-center gap-2 text-sm text-destructive">
                {sectionErrors.notes}
                <Button size="sm" variant="outline" onClick={retryAll}>Réessayer</Button>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Aucune note interne pour l'instant.</p>
            )
          ) : (
            <ul className="divide-y text-sm">
              {notes.map((n) => (
                <li key={n.id} className="py-2">
                  <p className="whitespace-pre-wrap">{n.body}</p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>{n.authorName ?? '—'} · {formatDateTime(n.createdAt)}</span>
                    {n.tags.map((t) => (
                      <span key={t} className="rounded-full bg-muted px-2 py-0.5">#{t}</span>
                    ))}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Dialogue demande à l'admin */}
      {showRequest && (
        <Dialog open={showRequest} onClose={() => setShowRequest(false)} className="max-w-md">
          <DialogHeader>
            <DialogTitle>Demander à l&apos;admin</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            {requestSent && (
              <p className="rounded-md bg-success/15 p-2 text-sm text-success">Demande envoyée — l&apos;admin est notifié.</p>
            )}
            <Select className="w-full" value={requestReason} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setRequestReason(e.target.value)} aria-label="Motif de la demande">
              <option value="recherche_technique">Recherche technique</option>
              <option value="lead_fraude">Lead douteux / fraude</option>
              <option value="refus_appel">Refus d&apos;être appelé</option>
              <option value="autre">Autre</option>
            </Select>
            <textarea
              className="min-h-[80px] w-full rounded-md border border-input bg-background p-2 text-sm"
              placeholder="Contexte, ce que tu as tenté, ce qu'il te faut…"
              value={requestMessage}
              onChange={(e) => setRequestMessage(e.target.value)}
              aria-label="Message à l'admin"
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setShowRequest(false)}>Fermer</Button>
              <Button onClick={() => void sendRequest()}>Envoyer la demande</Button>
            </div>
          </div>
        </Dialog>
      )}

      {/* Dialogue opt-out */}
      {showDnc && (
        <Dialog
          open={showDnc}
          onClose={() => {
            if (dncBusy) return;
            setShowDnc(false);
            setDncError(null);
          }}
          className="max-w-md"
        >
          <DialogHeader>
            <DialogTitle>Ne plus appeler ce prospect</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              L&apos;opt-out est immédiat et visible de toute l&apos;équipe : le prospect disparaît des files d&apos;appel.
            </p>
            <Select className="w-full" value={dncReason} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setDncReason(e.target.value)} aria-label="Motif">
              <option value="refus_appel">Refus d&apos;être rappelé</option>
              <option value="interesse">Intéressé mais pas maintenant</option>
              <option value="mauvais_numero">Mauvais numéro</option>
              <option value="autre">Autre</option>
            </Select>
            {dncError && (
              <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {dncError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setShowDnc(false)} disabled={dncBusy}>Annuler</Button>
              <Button variant="destructive" onClick={() => void applyDnc()} loading={dncBusy}>Confirmer l&apos;opt-out</Button>
            </div>
          </div>
        </Dialog>
      )}

      {/* Dialogue anonymisation — irréversible, confirmation textuelle */}
      {showAnonymize && (
        <Dialog
          open={showAnonymize}
          onClose={() => { if (!anonymizing) setShowAnonymize(false); }}
          className="max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>Anonymiser définitivement ce prospect</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Cette action est <strong>irréversible</strong>. Les coordonnées (nom du contact,
              téléphone, e-mail, adresse, site) et toutes les notes libres seront supprimées.
              Les appels et les deals sont conservés de façon agrégée pour l&apos;historique.
              Le prospect passe en opposition au démarchage (DNC) et sera archivé.
            </p>

            <div className="space-y-1">
              <label htmlFor="anonymize-reason" className="text-sm font-medium">
                Motif (obligatoire, 5 caractères minimum)
              </label>
              <textarea
                id="anonymize-reason"
                className="min-h-[70px] w-full rounded-md border border-input bg-background p-2 text-sm"
                value={anonymizeReason}
                onChange={(event) => setAnonymizeReason(event.target.value)}
                maxLength={300}
                aria-label="Motif de l'anonymisation"
              />
              <p className="text-xs text-muted-foreground">{anonymizeReason.trim().length}/300</p>
            </div>

            <div className="space-y-1">
              <label htmlFor="anonymize-confirm" className="text-sm font-medium">
                Tapez <code>ANONYMISER</code> pour confirmer
              </label>
              <input
                id="anonymize-confirm"
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                value={anonymizeConfirm}
                onChange={(event) => setAnonymizeConfirm(event.target.value)}
                autoComplete="off"
                aria-label="Confirmation de l'anonymisation"
              />
            </div>

            {anonymizeError && (
              <p role="alert" className="rounded-md bg-destructive/10 p-2 text-sm text-destructive">
                {anonymizeError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setShowAnonymize(false)}
                disabled={anonymizing}
              >
                Annuler
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => void submitAnonymization()}
                disabled={!isAnonymizeFormValid(anonymizeReason, anonymizeConfirm) || anonymizing}
                aria-label="Confirmer l'anonymisation"
              >
                {anonymizing ? 'Anonymisation…' : "Confirmer l'anonymisation"}
              </Button>
            </div>
          </div>
        </Dialog>
      )}

      {/* Calls History */}
      <Card>
        <CardHeader>
          <CardTitle>Historique des appels</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Résultat</TableHead>
                <TableHead>Durée</TableHead>
                <TableHead>Objection</TableHead>
                <TableHead>Notes</TableHead>
                <TableHead>Relance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {calls.map((call) => (
                <TableRow key={call.id}>
                  <TableCell>{formatDateTime(call.date)}</TableCell>
                  <TableCell>
                    <CallResultBadge result={call.result} />
                  </TableCell>
                  <TableCell>{formatDuration(call.duration)}</TableCell>
                  <TableCell>{call.objection ? OBJECTIONS[call.objection] || call.objection : '-'}</TableCell>
                  <TableCell className="max-w-[200px] truncate">{call.notes || '-'}</TableCell>
                  <TableCell>
                    {call.nextStep ? (
                      <div className="flex flex-col gap-0.5">
                        {call.nextStepAt && (
                          <span className="text-xs font-medium">
                            {formatDate(call.nextStepAt)}
                            {new Date(call.nextStepAt).getTime() < Date.now() && (
                              <span className="text-destructive"> · en retard</span>
                            )}
                          </span>
                        )}
                        <span className="text-xs text-muted-foreground">{call.nextStep}</span>
                      </div>
                    ) : '-'}
                  </TableCell>
                </TableRow>
              ))}
              {calls.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center py-8 text-muted-foreground">
                    {sectionFailed('calls') ? (
                      <span className="inline-flex flex-wrap items-center justify-center gap-2 text-destructive">
                        {sectionErrors.calls}
                        <Button size="sm" variant="outline" onClick={reloadCalls}>Réessayer</Button>
                      </span>
                    ) : 'Aucun appel enregistré'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Referrals */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Gift className="h-5 w-5" />
            Recommandations
            <Badge variant="secondary" className="ml-2">{referralsData.total}</Badge>
            {referralsData.signed > 0 && (
              <Badge className="bg-success/15 text-success ml-1">{referralsData.signed} signée(s)</Badge>
            )}
            {/* Le carnet complet a son écran dédié : porte de sortie
                contextuelle depuis la fiche, sans entrée de menu. */}
            <Button asChild variant="ghost" size="sm" className="ml-auto">
              <Link to="/referrals">
                <ExternalLink className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                Toutes les recommandations
              </Link>
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Nom</TableHead>
                <TableHead>Téléphone</TableHead>
                <TableHead>Statut</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {referralsData.referrals.map((ref) => (
                <TableRow key={ref.id}>
                  <TableCell className="font-medium">{ref.referredName || '-'}</TableCell>
                  <TableCell>{ref.referredPhone || '-'}</TableCell>
                  <TableCell>
                    <ReferralStatusBadge status={ref.status} />
                  </TableCell>
                </TableRow>
              ))}
              {referralsData.referrals.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center py-8 text-muted-foreground">
                    {sectionFailed('referrals') ? (
                      <span className="inline-flex flex-wrap items-center justify-center gap-2 text-destructive">
                        {sectionErrors.referrals}
                        <Button size="sm" variant="outline" onClick={retryAll}>Réessayer</Button>
                      </span>
                    ) : 'Aucune recommandation'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Roster entière, désactivés compris : c'est le dialogue qui refuse un
          destinataire désactivé, pas cette page qui tronque la liste. */}
      <ContactEditDialog
        open={showEdit}
        contact={contact}
        isAdmin={isAdmin}
        team={team}
        onClose={() => setShowEdit(false)}
        onSaved={() => { setShowEdit(false); reloadContact(); reloadHistory(); }}
      />

      {/* Log a call */}
      <CallFormDialog
        open={showCall}
        contact={contact}
        onClose={() => setShowCall(false)}
        onSaved={() => { reloadCalls(); reloadContact(); }}
      />
    </div>
  );
}
