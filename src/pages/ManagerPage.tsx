import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  BookOpenCheck,
  CheckCircle2,
  GraduationCap,
  Loader2,
  Minus,
  PhoneCall,
  RefreshCw,
  Search,
  UserCog,
  Users,
  XCircle,
} from 'lucide-react';
import {
  api,
  CERTIFICATION_CAPABILITIES,
  CERTIFICATION_CAPABILITY_LABELS,
  type CertificationCapability,
  type ManagerAgentView,
  type ManagerCallView,
  type ManagerContactView,
  type ManagerOverview,
  type OnboardingOverviewRowView,
  type TrainingV2ManagerAgent,
} from '../lib/api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { ScreenTabs, TabPanel } from '../components/ui/screen-tabs';
import { ManagerPortfolioCard } from '../components/portfolio/ManagerPortfolioCard';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useToast } from '../components/ui/toast';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../lib/tabParams';
import { formatDateTime } from '../lib/utils';

export type Tab = TabOf<'manager'>;

/** Onglets exposés tels quels au contrat d'URL (`?tab=`). */
export const MANAGER_TABS = PAGE_TABS.manager;

const MANAGER_TAB_ITEMS: Array<{
  id: Tab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'equipe', label: 'Équipe', icon: Users },
  { id: 'prospects', label: 'Prospects', icon: UserCog },
  { id: 'coaching', label: 'Coaching', icon: BookOpenCheck },
];

const STAGE_LABELS: Record<string, string> = {
  identifie: 'Identifié',
  contacte: 'Contacté',
  interesse: 'Intéressé',
  rdv_programme: 'RDV programmé',
  proposition_envoyee: 'Proposition envoyée',
  signe: 'Signé',
  perdu: 'Perdu',
};

/**
 * Le serveur expose déjà `scopeMode`/`scopeWarning` et les capacités ; le
 * contrat client de `src/lib/api.ts` (hors périmètre de ce lot) ne les déclare
 * pas encore. On prolonge localement sans modifier le type partagé.
 */
type ManagerScopeView = ManagerOverview['scope'] & {
  scopeMode: 'department' | 'country';
  scopeWarning: string | null;
};

export type ManagerAgentRow = ManagerAgentView & {
  capabilities: CertificationCapability[];
};

export type ManagerCallRow = ManagerCallView & {
  reviewScore: number | null;
  reviewStrengths: string | null;
  reviewImprovements: string | null;
  reviewTags: string[];
};

interface ManagerOverviewView extends Omit<ManagerOverview, 'scope' | 'agents'> {
  scope: ManagerScopeView;
  agents: ManagerAgentRow[];
}

export type CertificationState = 'complete' | 'partial' | 'blocked';

/**
 * Une certification limitée à `call` est PARTIELLE, jamais « Bloquée ».
 * `certified` signifie « certification complète » : il ne peut donc pas servir
 * à distinguer partiel de bloqué.
 */
export function certificationBadgeState(
  agent: Pick<ManagerAgentRow, 'fullyCertified' | 'capabilities'>,
): CertificationState {
  if (agent.fullyCertified) return 'complete';
  if (agent.capabilities.length > 0) return 'partial';
  return 'blocked';
}

/** Libellé du périmètre réel, sans masquer « pays entier » ni « tous les pays ». */
export function scopeLabel(scope: Pick<ManagerScopeView, 'scopeMode' | 'departmentName' | 'country'>): string {
  if (scope.scopeMode === 'country') {
    return scope.country
      ? `Pays entier — ${scope.country} (tous départements)`
      : 'Tous les pays (tous départements)';
  }
  if (scope.country === null) {
    return `Tous les pays — ${scope.departmentName ?? 'Département non renseigné'}`;
  }
  return `${scope.departmentName ?? 'Département non renseigné'} · ${scope.country}`;
}

export function formatCallDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes > 0 ? `${minutes} min ${String(rest).padStart(2, '0')} s` : `${rest} s`;
}

export interface ReviewDraft {
  score: string;
  strengths: string;
  improvements: string;
  tags: string;
  publish: boolean;
}

/**
 * Pré-remplit l'éditeur depuis la revue existante : une édition ne doit pas
 * repartir de valeurs par défaut qui écraseraient la note et les notes.
 */
export function reviewDraftFromCall(
  call: Pick<
    ManagerCallRow,
    'reviewId' | 'reviewStatus' | 'reviewScore' | 'reviewStrengths' | 'reviewImprovements' | 'reviewTags'
  >,
): ReviewDraft {
  const exists = call.reviewId !== null;
  return {
    score: String(call.reviewScore ?? 3),
    strengths: call.reviewStrengths ?? '',
    improvements: call.reviewImprovements ?? '',
    tags: (call.reviewTags ?? []).join(', '),
    publish: exists ? call.reviewStatus === 'published' : true,
  };
}

/** Un appel déjà revu se modifie (PUT) ; sinon on crée (POST). */
export function reviewSaveMode(call: Pick<ManagerCallRow, 'reviewId'>): 'update' | 'create' {
  return call.reviewId === null ? 'create' : 'update';
}

/**
 * ESPACE MANAGER (D15/P10).
 *
 * Trois capacités, strictement scopées département + pays :
 *   - voir les agents et leur certification ;
 *   - voir/réassigner leurs prospects ;
 *   - coacher à partir des appels récents.
 *
 * Aucune route de paiement, paramètre global, production ou administration
 * globale n'est appelée ici.
 */
export function ManagerPage() {
  const { toast } = useToast();
  // L'onglet vit dans l'URL : F5, Retour et partage conservent la même vue.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('manager', searchParams);
  const selectTab = (next: Tab) =>
    setSearchParams((prev) => withTab('manager', prev, next));
  const [overview, setOverview] = useState<ManagerOverviewView | null>(null);
  const [onboardingByUser, setOnboardingByUser] = useState<Map<number, OnboardingOverviewRowView>>(
    new Map(),
  );
  const [contacts, setContacts] = useState<ManagerContactView[]>([]);
  const [calls, setCalls] = useState<ManagerCallRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [contactSearch, setContactSearch] = useState('');
  const [contactAgent, setContactAgent] = useState('');
  const [callAgent, setCallAgent] = useState('');

  const [certTarget, setCertTarget] = useState<{ agentId: number; name: string; action: 'grant' | 'revoke' } | null>(null);
  const [capabilities, setCapabilities] = useState<CertificationCapability[]>([...CERTIFICATION_CAPABILITIES]);
  const [certReason, setCertReason] = useState('');
  const [certError, setCertError] = useState<string | null>(null);
  const [certBusy, setCertBusy] = useState(false);

  const [reviewCall, setReviewCall] = useState<ManagerCallRow | null>(null);
  const [score, setScore] = useState('3');
  const [strengths, setStrengths] = useState('');
  const [improvements, setImprovements] = useState('');
  const [tags, setTags] = useState('');
  const [publish, setPublish] = useState(true);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);

  /**
   * P0 — approbations de formation V2. Sans ces deux gestes, la publication
   * d'un programme V2 laisse le phoning fermé : `agent_approval` et
   * `language_qualified` n'avaient aucun écran.
   */
  const [v2Agents, setV2Agents] = useState<TrainingV2ManagerAgent[]>([]);
  const [v2Loading, setV2Loading] = useState(true);
  const [v2Error, setV2Error] = useState<string | null>(null);
  const [v2Busy, setV2Busy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.onboarding
      .overview()
      .then(({ users: rows }) => {
        if (!cancelled) setOnboardingByUser(new Map(rows.map((row) => [row.userId, row])));
      })
      .catch(() => {
        /* colonne informative : son absence ne bloque pas la page */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [overviewResult, contactResult, callResult] = await Promise.all([
        api.manager.overview(),
        api.manager.contacts({ limit: 200 }),
        api.manager.calls({ limit: 100 }),
      ]);
      setOverview(overviewResult as ManagerOverviewView);
      setContacts(contactResult.contacts ?? []);
      setCalls((callResult.calls ?? []) as ManagerCallRow[]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement de l’espace manager impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const loadTrainingV2 = useCallback(async () => {
    setV2Loading(true);
    setV2Error(null);
    try {
      const result = await api.managerTraining.agents();
      setV2Agents(result.agents ?? []);
    } catch (err) {
      setV2Error(err instanceof Error ? err.message : 'Approbations formation indisponibles.');
    } finally {
      setV2Loading(false);
    }
  }, []);

  useEffect(() => {
    void loadTrainingV2();
  }, [loadTrainingV2]);

  const scopedAgents = overview?.agents ?? [];

  const contactList = useMemo(() => {
    const needle = contactSearch.trim().toLowerCase();
    return contacts.filter((contact) => {
      if (contactAgent && contact.assignedTo !== Number(contactAgent)) return false;
      if (!needle) return true;
      return (
        contact.businessName.toLowerCase().includes(needle)
        || (contact.city ?? '').toLowerCase().includes(needle)
        || (contact.phone ?? '').toLowerCase().includes(needle)
      );
    });
  }, [contacts, contactSearch, contactAgent]);

  const callList = useMemo(
    () => calls.filter((call) => !callAgent || call.agentId === Number(callAgent)),
    [calls, callAgent],
  );

  const reassign = async (contact: ManagerContactView, raw: string) => {
    const toUserId = raw === '' ? null : Number(raw);
    try {
      await api.manager.assignContact(contact.id, toUserId);
      await load();
      toast(
        toUserId === null
          ? `« ${contact.businessName} » remis à la file partagée.`
          : `« ${contact.businessName} » réassigné.`,
        'success',
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Réassignation impossible', 'error');
    }
  };

  const openCertification = (agentId: number, name: string, action: 'grant' | 'revoke') => {
    setCertTarget({ agentId, name, action });
    setCapabilities([...CERTIFICATION_CAPABILITIES]);
    setCertReason('');
    setCertError(null);
  };

  const submitCertification = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!certTarget || certBusy) return;
    if (certTarget.action === 'revoke' && certReason.trim().length < 3) {
      setCertError('Un motif de révocation est obligatoire (3 caractères minimum).');
      return;
    }
    setCertBusy(true);
    setCertError(null);
    try {
      await api.manager.certify(certTarget.agentId, {
        action: certTarget.action,
        capabilities: certTarget.action === 'grant' ? capabilities : undefined,
        reason: certTarget.action === 'revoke' ? certReason.trim() : undefined,
      });
      await load();
      setCertTarget(null);
      toast(
        certTarget.action === 'grant'
          ? `Certification accordée à ${certTarget.name}.`
          : `Certification révoquée pour ${certTarget.name}.`,
        'success',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Décision impossible';
      setCertError(message);
      toast(message, 'error');
    } finally {
      setCertBusy(false);
    }
  };

  const approveV2 = async (agent: TrainingV2ManagerAgent) => {
    if (!agent.program || v2Busy) return;
    setV2Busy(`approve-${agent.id}`);
    try {
      await api.managerTraining.approveAgent(agent.id, agent.program.id);
      toast(`Formation V2 approuvée pour ${agent.name}.`, 'success');
      await loadTrainingV2();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Approbation impossible', 'error');
    } finally {
      setV2Busy(null);
    }
  };

  const qualifyV2 = async (
    agent: TrainingV2ManagerAgent,
    status: 'qualified' | 'revoked',
  ) => {
    if (v2Busy) return;
    setV2Busy(`language-${agent.id}`);
    try {
      await api.managerTraining.qualifyLanguage(agent.id, agent.locale, status);
      toast(
        status === 'qualified'
          ? `Langue ${agent.locale} qualifiée pour ${agent.name}.`
          : `Qualification ${agent.locale} révoquée pour ${agent.name}.`,
        'success',
      );
      await loadTrainingV2();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Qualification impossible', 'error');
    } finally {
      setV2Busy(null);
    }
  };

  const openReview = (call: ManagerCallRow) => {
    const draft = reviewDraftFromCall(call);
    setReviewCall(call);
    setScore(draft.score);
    setStrengths(draft.strengths);
    setImprovements(draft.improvements);
    setTags(draft.tags);
    setPublish(draft.publish);
    setReviewError(null);
  };

  const submitReview = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reviewCall || reviewBusy) return;
    const parsedScore = Number(score);
    if (!Number.isInteger(parsedScore) || parsedScore < 1 || parsedScore > 5) {
      setReviewError('La note doit être un entier de 1 à 5.');
      return;
    }
    setReviewBusy(true);
    setReviewError(null);
    const mode = reviewSaveMode(reviewCall);
    try {
      const payload = {
        score: parsedScore,
        strengths: strengths.trim() || null,
        improvements: improvements.trim() || null,
        tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 10),
        publish,
      };
      if (mode === 'update' && reviewCall.reviewId !== null) {
        await api.manager.updateReview(reviewCall.reviewId, payload);
      } else {
        await api.manager.review({ callId: reviewCall.id, ...payload });
      }
      await load();
      setReviewCall(null);
      toast(
        mode === 'update'
          ? 'Revue mise à jour.'
          : publish
            ? 'Revue publiée.'
            : 'Revue enregistrée en brouillon.',
        'success',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Revue impossible';
      setReviewError(message);
      toast(message, 'error');
    } finally {
      setReviewBusy(false);
    }
  };

  if (loading && !overview) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Chargement de votre périmètre…
      </div>
    );
  }

  if (error && !overview) {
    return <p role="alert" className="text-sm text-destructive">{error}</p>;
  }

  return (
    <div className="space-y-5" data-testid="manager-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-[28px] font-semibold tracking-[-0.03em]">Mon équipe</h1>
          <p className="mt-1 text-sm text-muted-foreground" data-testid="manager-scope-header">
            Périmètre réel :{' '}
            <strong>{overview ? scopeLabel(overview.scope) : 'chargement…'}</strong>
            {overview && <> · {overview.scope.agentCount} agent(s).</>}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`mr-1 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> Actualiser
        </Button>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      {overview && <ManagerScopeBanner scope={overview.scope} />}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Metric label="Agents" value={overview?.counts ? overview.agents.length : 0} />
        <Metric label="Prospects" value={overview?.counts.contacts ?? 0} />
        <Metric label="Appels 7 j" value={overview?.counts.calls7d ?? 0} />
        <Metric label="Certifiés" value={overview?.counts.certified ?? 0} />
        <Metric label="Bloqués" value={overview?.counts.blocked ?? 0} />
      </div>

      <ScreenTabs
        idPrefix="manager"
        ariaLabel="Sections manager"
        tabs={MANAGER_TAB_ITEMS}
        value={tab}
        onChange={selectTab}
      />

      <TabPanel idPrefix="manager" tab="equipe" active={tab === 'equipe'}>
        <div className="space-y-4">
        <ManagerPortfolioCard />
        <Card data-testid="manager-active-sessions">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <PhoneCall className="h-4 w-4 text-primary" /> Sessions de prospection en cours
            </CardTitle>
            <CardDescription>
              Sessions ouvertes par les agents de votre périmètre, avec leurs compteurs serveur.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {(overview?.activeSessions ?? []).length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">
                Aucune session de prospection ouverte dans votre périmètre.
              </p>
            ) : (
              <ul className="divide-y" data-testid="manager-active-session-list">
                {(overview?.activeSessions ?? []).map((session) => (
                  <li key={session.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{session.agentName}</p>
                      <p className="text-xs text-muted-foreground">
                        Depuis {formatDateTime(session.startedAt)} · {session.calls} / {session.objectiveCalls} appels ·{' '}
                        {session.rdv} / {session.objectiveRdv} RDV
                      </p>
                    </div>
                    <Badge
                      variant={session.status === 'paused' ? 'outline' : 'secondary'}
                      className={session.status === 'paused' ? 'border-warning/40 text-warning' : 'border-success/40 bg-success/10 text-success'}
                    >
                      {session.status === 'paused' ? 'En pause' : 'En cours'}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GraduationCap className="h-4 w-4 text-primary" /> Agents de votre périmètre
            </CardTitle>
            <CardDescription>
              La certification est accordée ou révoquée par dérogation tracée. Un manager ne peut
              agir que sur les agents listés ici.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {scopedAgents.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">Aucun agent dans votre périmètre.</p>
            ) : (
              <ManagerAgentTable
                agents={scopedAgents}
                onboardingByUser={onboardingByUser}
                onCertify={(agent) => openCertification(agent.id, agent.name, 'grant')}
                onRevoke={(agent) => openCertification(agent.id, agent.name, 'revoke')}
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-primary" /> Approbations formation V2
            </CardTitle>
            <CardDescription>
              Deux barrières doivent être levées pour que le phoning V2 s’ouvre : l’approbation du
              parcours et la qualification de la langue. Chaque décision est tracée.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {v2Loading ? (
              <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Chargement des approbations…
              </p>
            ) : v2Error ? (
              <p role="alert" className="p-6 text-sm text-destructive">{v2Error}</p>
            ) : v2Agents.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">
                Aucun agent dans votre périmètre.
              </p>
            ) : (
              <Table
                caption="Approbations de formation V2 par agent : parcours, langue et décisions."
                density="compact"
                className="min-w-[760px]"
              >
                <TableHeader>
                  <TableRow>
                    <TableHead>Agent</TableHead>
                    <TableHead>Programme</TableHead>
                    <TableHead>Approbation</TableHead>
                    <TableHead>Langue</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {v2Agents.map((agent) => {
                    const language = agent.languages.find((entry) => entry.locale === agent.locale);
                    const qualified = language?.status === 'qualified';
                    return (
                      <TableRow key={agent.id}>
                        <TableCell>
                          <span className="block font-medium">{agent.name}</span>
                          <span className="block text-[11px] text-muted-foreground">{agent.email}</span>
                        </TableCell>
                        <TableCell>
                          {agent.program ? (
                            <span>
                              {agent.program.locale} · {agent.program.version}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">Aucun programme publié</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge variant={agent.approved ? 'success' : 'warning'}>
                            {agent.approved ? 'Approuvé' : 'En attente'}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={qualified ? 'success' : 'outline'}>
                            {agent.locale} · {qualified ? 'qualifiée' : 'à qualifier'}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap justify-end gap-2">
                            {agent.program && !agent.approved && (
                              <Button
                                size="sm"
                                loading={v2Busy === `approve-${agent.id}`}
                                onClick={() => void approveV2(agent)}
                              >
                                Approuver
                              </Button>
                            )}
                            {agent.program && !qualified && (
                              <Button
                                size="sm"
                                variant="outline"
                                loading={v2Busy === `language-${agent.id}`}
                                onClick={() => void qualifyV2(agent, 'qualified')}
                              >
                                Qualifier {agent.locale}
                              </Button>
                            )}
                            {agent.program && qualified && (
                              <Button
                                size="sm"
                                variant="ghost"
                                loading={v2Busy === `language-${agent.id}`}
                                onClick={() => void qualifyV2(agent, 'revoked')}
                              >
                                Révoquer {agent.locale}
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
        </div>
      </TabPanel>

      <TabPanel idPrefix="manager" tab="prospects" active={tab === 'prospects'}>
        <Card>
          <CardHeader>
            <CardTitle>Prospects de votre périmètre</CardTitle>
            <CardDescription>
              Seuls les prospects actuellement attribués à un agent de votre périmètre sont visibles.
              La réassignation reste dans ce périmètre, ou renvoie à la file partagée.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <div className="relative min-w-[240px] flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="pl-9"
                  placeholder="Rechercher un nom, une ville, un téléphone…"
                  value={contactSearch}
                  onChange={(event) => setContactSearch(event.target.value)}
                />
              </div>
              <Select className="w-auto" value={contactAgent} onChange={(event) => setContactAgent(event.target.value)}>
                <option value="">Tous mes agents</option>
                {scopedAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>{agent.name}</option>
                ))}
              </Select>
            </div>

            {contactList.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucun prospect dans ce périmètre.</p>
            ) : (
              <ManagerContactTable
                contacts={contactList}
                agents={scopedAgents}
                onReassign={(contact, raw) => void reassign(contact, raw)}
              />
            )}
            {contacts.length >= 200 && (
              <p className="text-xs text-muted-foreground">
                Fenêtre limitée aux 200 prospects les plus récents. Affinez par agent ou par recherche
                pour retrouver une fiche plus ancienne.
              </p>
            )}
          </CardContent>
        </Card>
      </TabPanel>

      <TabPanel idPrefix="manager" tab="coaching" active={tab === 'coaching'}>
        <Card>
          <CardHeader>
            <CardTitle>Appels récents de votre périmètre</CardTitle>
            <CardDescription>
              Créez ou mettez à jour une revue. Publier la rend visible à l'agent ; un brouillon
              reste interne.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Select className="w-auto" value={callAgent} onChange={(event) => setCallAgent(event.target.value)}>
              <option value="">Tous mes agents</option>
              {scopedAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </Select>

            {callList.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucun appel récent dans ce périmètre.</p>
            ) : (
              <Table
                caption="Appels récents du périmètre, avec résultat et revue de coaching associée."
                density="compact"
                containerClassName="rounded-lg border"
                className="min-w-[820px] text-sm"
              >
                <TableHeader className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <TableRow>
                    <TableHead className="px-3 py-2 font-medium">Date</TableHead>
                    <TableHead className="px-3 py-2 font-medium">Agent</TableHead>
                    <TableHead className="px-3 py-2 font-medium">Prospect</TableHead>
                    <TableHead className="px-3 py-2 font-medium">Résultat</TableHead>
                    <TableHead className="px-3 py-2 font-medium">Revue</TableHead>
                    <TableHead className="px-3 py-2 text-right font-medium">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y">
                  {callList.map((call) => (
                    <TableRow key={call.id}>
                      <TableCell className="px-3 py-2 text-xs text-muted-foreground">{formatDateTime(call.date)}</TableCell>
                      <TableCell className="px-3 py-2">{call.agentName ?? '—'}</TableCell>
                      <TableCell className="px-3 py-2">{call.contactName ?? '—'}</TableCell>
                      <TableCell className="px-3 py-2">{call.result}</TableCell>
                      <TableCell className="px-3 py-2">
                        {call.reviewId == null ? (
                          <span className="text-xs text-muted-foreground">Aucune</span>
                        ) : (
                          <Badge variant={call.reviewStatus === 'published' ? 'success' : 'secondary'}>
                            {call.reviewStatus === 'published' ? 'Publiée' : 'Brouillon'}
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="px-3 py-2 text-right">
                        <Button size="sm" variant="outline" onClick={() => openReview(call)}>
                          <BookOpenCheck className="mr-1 h-3.5 w-3.5" />
                          {call.reviewId == null ? 'Créer' : 'Modifier'}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {calls.length >= 100 && (
              <p className="text-xs text-muted-foreground">
                Fenêtre limitée aux 100 appels les plus récents. Filtrez par agent pour affiner.
              </p>
            )}
          </CardContent>
        </Card>
      </TabPanel>

      <Dialog open={certTarget !== null} onClose={() => setCertTarget(null)}>
        <DialogHeader>
          <DialogTitle>
            {certTarget?.action === 'grant' ? 'Certifier un agent' : 'Révoquer la certification'}
          </DialogTitle>
        </DialogHeader>
        {certTarget && (
          <form onSubmit={(event) => void submitCertification(event)} className="space-y-4">
            <p className="text-sm"><strong>{certTarget.name}</strong></p>
            {certTarget.action === 'grant' ? (
              <fieldset>
                <legend className="text-sm font-medium">Capacités accordées</legend>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {CERTIFICATION_CAPABILITIES.map((capability) => (
                    <label key={capability} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={capabilities.includes(capability)}
                        onChange={(event) => {
                          setCapabilities((prev) => event.target.checked
                            ? [...prev, capability]
                            : prev.filter((item) => item !== capability));
                        }}
                        className="h-4 w-4 rounded border-input"
                      />
                      {CERTIFICATION_CAPABILITY_LABELS[capability]}
                    </label>
                  ))}
                </div>
                {capabilities.length === 0 && (
                  <p className="mt-1 text-xs text-destructive">Au moins une capacité est requise.</p>
                )}
              </fieldset>
            ) : (
              <div>
                <label htmlFor="manager-cert-reason" className="text-sm font-medium">Motif *</label>
                <textarea
                  id="manager-cert-reason"
                  value={certReason}
                  onChange={(event) => setCertReason(event.target.value)}
                  maxLength={2000}
                  rows={3}
                  className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  required
                />
              </div>
            )}
            {certError && <p role="alert" className="text-sm text-destructive">{certError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCertTarget(null)} disabled={certBusy}>Annuler</Button>
              <Button
                type="submit"
                variant={certTarget.action === 'revoke' ? 'destructive' : 'default'}
                disabled={certBusy || (certTarget.action === 'grant' && capabilities.length === 0)}
              >
                {certBusy ? 'Enregistrement…' : certTarget.action === 'grant' ? 'Certifier' : 'Révoquer'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </Dialog>

      <Dialog open={reviewCall !== null} onClose={() => setReviewCall(null)}>
        <DialogHeader>
          <DialogTitle>
            {reviewCall?.reviewId != null ? 'Modifier la revue de coaching' : 'Créer la revue de coaching'}
          </DialogTitle>
        </DialogHeader>
        {reviewCall && (
          <form onSubmit={(event) => void submitReview(event)} className="space-y-4">
            <ManagerReviewCallSummary call={reviewCall} />
            {reviewCall.reviewId !== null && (
              <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
                Cette revue existe déjà : l’enregistrement la met à jour, sans créer de doublon.
              </p>
            )}
            <div>
              <label htmlFor="manager-score" className="text-sm font-medium">Note (1 à 5)</label>
              <Input
                id="manager-score"
                type="number"
                min={1}
                max={5}
                value={score}
                onChange={(event) => setScore(event.target.value)}
                className="mt-1 w-24"
                required
              />
            </div>
            <div>
              <label htmlFor="manager-strengths" className="text-sm font-medium">Points forts</label>
              <textarea
                id="manager-strengths"
                value={strengths}
                onChange={(event) => setStrengths(event.target.value)}
                maxLength={2000}
                rows={2}
                className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
            <div>
              <label htmlFor="manager-improvements" className="text-sm font-medium">Axes d’amélioration</label>
              <textarea
                id="manager-improvements"
                value={improvements}
                onChange={(event) => setImprovements(event.target.value)}
                maxLength={2000}
                rows={2}
                className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
            <div>
              <label htmlFor="manager-tags" className="text-sm font-medium">Tags (séparés par des virgules)</label>
              <Input
                id="manager-tags"
                value={tags}
                onChange={(event) => setTags(event.target.value)}
                className="mt-1"
                placeholder="écoute, objection, closing"
              />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={publish}
                onChange={(event) => setPublish(event.target.checked)}
                className="h-4 w-4 rounded border-input"
              />
              Publier la revue à l&apos;agent
            </label>
            {reviewError && <p role="alert" className="text-sm text-destructive">{reviewError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setReviewCall(null)} disabled={reviewBusy}>Annuler</Button>
              <Button type="submit" disabled={reviewBusy}>{reviewBusy ? 'Enregistrement…' : 'Enregistrer'}</Button>
            </DialogFooter>
          </form>
        )}
      </Dialog>
    </div>
  );
}

export function ManagerScopeBanner({
  scope,
}: {
  scope: Pick<ManagerScopeView, 'scopeMode' | 'scopeWarning' | 'country'>;
}) {
  if (!scope.scopeWarning) return null;
  return (
    <div
      role="status"
      data-testid="manager-scope-warning"
      className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div>
        <p className="font-medium">
          {scope.scopeMode === 'country' ? 'Périmètre : pays entier' : 'Périmètre : tous les pays'}
        </p>
        <p>{scope.scopeWarning}</p>
      </div>
    </div>
  );
}

export function ManagerAgentTable({
  agents,
  onboardingByUser,
  onCertify,
  onRevoke,
}: {
  agents: ManagerAgentRow[];
  onboardingByUser?: Map<number, OnboardingOverviewRowView>;
  onCertify: (agent: ManagerAgentRow) => void;
  onRevoke: (agent: ManagerAgentRow) => void;
}) {
  return (
    <Table
      caption="Agents du périmètre, avec pays, droits de certification détenus et actions."
      density="compact"
      className="min-w-[760px] text-sm"
    >
      <TableHeader>
        <TableRow className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
          <TableHead className="px-4 py-2.5 font-medium">Agent</TableHead>
          <TableHead className="px-4 py-2.5 font-medium">Pays</TableHead>
          <TableHead className="px-4 py-2.5 font-medium">Droits détenus</TableHead>
          {onboardingByUser && (
            <TableHead className="px-4 py-2.5 font-medium">Prise en main</TableHead>
          )}
          <TableHead className="px-4 py-2.5 text-right font-medium">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="divide-y">
        {agents.map((agent) => {
          const state = certificationBadgeState(agent);
          return (
            <TableRow key={agent.id} className="hover:bg-muted/40">
              <TableCell className="px-4 py-3">
                <span className="font-medium" title="Vue agent réservée à l’administration">
                  {agent.name}
                </span>
                <p className="text-xs text-muted-foreground">{agent.email}</p>
              </TableCell>
              <TableCell className="px-4 py-3">{agent.country}</TableCell>
              <TableCell className="px-4 py-3">
                <div className="flex flex-wrap gap-1" aria-label={`Droits de ${agent.name}`}>
                  {CERTIFICATION_CAPABILITIES.map((capability) => {
                    const held = agent.capabilities.includes(capability);
                    return (
                      <span
                        key={capability}
                        data-capability={capability}
                        data-held={held ? 'true' : 'false'}
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${
                          held
                            ? 'bg-success/10 text-success'
                            : 'bg-muted text-muted-foreground line-through'
                        }`}
                      >
                        {held
                          ? <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          : <Minus className="h-3 w-3" aria-hidden="true" />}
                        {CERTIFICATION_CAPABILITY_LABELS[capability]}
                      </span>
                    );
                  })}
                </div>
                <div className="mt-1.5" data-certification-state={state}>
                  {state === 'complete' ? (
                    <Badge variant="success"><CheckCircle2 className="mr-1 h-3 w-3" /> Complète</Badge>
                  ) : state === 'partial' ? (
                    <Badge variant="warning">Partielle</Badge>
                  ) : (
                    <Badge variant="destructive"><XCircle className="mr-1 h-3 w-3" /> Bloquée</Badge>
                  )}
                </div>
                {agent.missing.length > 0 && (
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {agent.missing.length} point(s) manquant(s)
                  </p>
                )}
              </TableCell>
              {onboardingByUser && (
                <TableCell className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                  {(() => {
                    const progress = onboardingByUser.get(agent.id);
                    if (!progress) return <span className="text-muted-foreground/60">Pas commencée</span>;
                    return (
                      <span data-testid={`manager-onboarding-${agent.id}`}>
                        {progress.completed}/{progress.total} · {progress.percent}%
                      </span>
                    );
                  })()}
                </TableCell>
              )}
              <TableCell className="px-4 py-3">
                <div className="flex justify-end gap-1.5">
                  <Button size="sm" onClick={() => onCertify(agent)}>
                    <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Certifier
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => onRevoke(agent)}>
                    <XCircle className="mr-1 h-3.5 w-3.5" /> Révoquer
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export function ManagerContactTable({
  contacts,
  agents,
  onReassign,
}: {
  contacts: ManagerContactView[];
  agents: ManagerAgentRow[];
  onReassign: (contact: ManagerContactView, raw: string) => void;
}) {
  return (
    <Table
      caption="Prospects du périmètre, avec ville, étape et réaffectation éventuelle."
      density="compact"
      containerClassName="rounded-lg border"
      className="min-w-[760px] text-sm"
    >
      <TableHeader className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
        <TableRow>
          <TableHead className="px-3 py-2 font-medium">Prospect</TableHead>
          <TableHead className="px-3 py-2 font-medium">Ville</TableHead>
          <TableHead className="px-3 py-2 font-medium">Étape</TableHead>
          <TableHead className="px-3 py-2 font-medium">Agent</TableHead>
          <TableHead className="px-3 py-2 font-medium">Réassigner</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="divide-y">
        {contacts.map((contact) => (
          <TableRow key={contact.id}>
            <TableCell className="px-3 py-2">
              <span className="font-medium" title="Fiche prospect non ouverte aux managers">
                {contact.businessName}
              </span>
              <p className="text-xs text-muted-foreground">{contact.phone ?? 'Sans téléphone'}</p>
            </TableCell>
            <TableCell className="px-3 py-2">{contact.city ?? '—'} · {contact.country}</TableCell>
            <TableCell className="px-3 py-2">{STAGE_LABELS[contact.stage ?? ''] ?? contact.stage ?? '—'}</TableCell>
            <TableCell className="px-3 py-2">{contact.agentName ?? '—'}</TableCell>
            <TableCell className="px-3 py-2">
              <Select
                className="w-auto"
                value={contact.assignedTo === null ? '' : String(contact.assignedTo)}
                onChange={(event) => onReassign(contact, event.target.value)}
                aria-label={`Réassigner ${contact.businessName}`}
              >
                <option value="">File partagée</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>{agent.name}</option>
                ))}
              </Select>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function ManagerReviewCallSummary({
  call,
}: {
  call: Pick<ManagerCallRow, 'agentName' | 'contactName' | 'date' | 'duration' | 'notes'>;
}) {
  return (
    <div className="space-y-1 text-sm" data-testid="manager-review-call-summary">
      <p>
        <strong>{call.agentName ?? 'Agent'}</strong> · {call.contactName ?? 'Prospect'} ·{' '}
        {formatDateTime(call.date)}
      </p>
      <p data-testid="manager-review-duration">Durée : {formatCallDuration(call.duration)}</p>
      <p data-testid="manager-review-notes" className="whitespace-pre-wrap">
        Notes d’appel : {call.notes?.trim() ? call.notes : '—'}
      </p>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}
