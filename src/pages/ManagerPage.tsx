import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  BookOpenCheck,
  CheckCircle2,
  GraduationCap,
  Loader2,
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
  type ManagerCallView,
  type ManagerContactView,
  type ManagerOverview,
} from '../lib/api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { useToast } from '../components/ui/toast';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../lib/tabParams';
import { formatDateTime } from '../lib/utils';

export type Tab = TabOf<'manager'>;

/** Onglets exposés tels quels au contrat d'URL (`?tab=`). */
export const MANAGER_TABS = PAGE_TABS.manager;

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
  const [overview, setOverview] = useState<ManagerOverview | null>(null);
  const [contacts, setContacts] = useState<ManagerContactView[]>([]);
  const [calls, setCalls] = useState<ManagerCallView[]>([]);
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

  const [reviewCall, setReviewCall] = useState<ManagerCallView | null>(null);
  const [score, setScore] = useState('3');
  const [strengths, setStrengths] = useState('');
  const [improvements, setImprovements] = useState('');
  const [tags, setTags] = useState('');
  const [publish, setPublish] = useState(true);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [overviewResult, contactResult, callResult] = await Promise.all([
        api.manager.overview(),
        api.manager.contacts({ limit: 100 }),
        api.manager.calls({ limit: 50 }),
      ]);
      setOverview(overviewResult);
      setContacts(contactResult.contacts ?? []);
      setCalls(callResult.calls ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement de l’espace manager impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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

  const openReview = (call: ManagerCallView) => {
    setReviewCall(call);
    setScore('3');
    setStrengths('');
    setImprovements('');
    setTags('');
    setPublish(true);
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
    try {
      await api.manager.review({
        callId: reviewCall.id,
        score: parsedScore,
        strengths: strengths.trim() || null,
        improvements: improvements.trim() || null,
        tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 10),
        publish,
      });
      await load();
      setReviewCall(null);
      toast(publish ? 'Revue publiée.' : 'Revue enregistrée en brouillon.', 'success');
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
          <h1 className="text-2xl font-bold">Mon équipe</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Périmètre :{' '}
            <strong>{overview?.scope.departmentName ?? 'tous départements'}</strong>
            {' · '}
            <strong>{overview?.scope.country}</strong>
            {' · '}
            {overview?.scope.agentCount ?? 0} agent(s).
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

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Metric label="Agents" value={overview?.counts ? overview.agents.length : 0} />
        <Metric label="Prospects" value={overview?.counts.contacts ?? 0} />
        <Metric label="Appels 7 j" value={overview?.counts.calls7d ?? 0} />
        <Metric label="Certifiés" value={overview?.counts.certified ?? 0} />
        <Metric label="Bloqués" value={overview?.counts.blocked ?? 0} />
      </div>

      <div role="tablist" aria-label="Sections manager" className="flex flex-wrap gap-2">
        <Button role="tab" aria-selected={tab === 'equipe'} variant={tab === 'equipe' ? 'default' : 'outline'} size="sm" onClick={() => selectTab('equipe')}>
          <Users className="mr-1.5 h-3.5 w-3.5" /> Équipe
        </Button>
        <Button role="tab" aria-selected={tab === 'prospects'} variant={tab === 'prospects' ? 'default' : 'outline'} size="sm" onClick={() => selectTab('prospects')}>
          <UserCog className="mr-1.5 h-3.5 w-3.5" /> Prospects
        </Button>
        <Button role="tab" aria-selected={tab === 'coaching'} variant={tab === 'coaching' ? 'default' : 'outline'} size="sm" onClick={() => selectTab('coaching')}>
          <BookOpenCheck className="mr-1.5 h-3.5 w-3.5" /> Coaching
        </Button>
      </div>

      {tab === 'equipe' && (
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
          <CardContent className="p-0 overflow-x-auto">
            {scopedAgents.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">Aucun agent dans votre périmètre.</p>
            ) : (
              <table className="w-full min-w-[760px] text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-2.5 font-medium">Agent</th>
                    <th className="px-4 py-2.5 font-medium">Pays</th>
                    <th className="px-4 py-2.5 font-medium">Certification</th>
                    <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {scopedAgents.map((agent) => (
                    <tr key={agent.id} className="hover:bg-muted/40">
                      <td className="px-4 py-3">
                        <p className="font-medium">{agent.name}</p>
                        <p className="text-xs text-muted-foreground">{agent.email}</p>
                      </td>
                      <td className="px-4 py-3">{agent.country}</td>
                      <td className="px-4 py-3">
                        {agent.fullyCertified ? (
                          <Badge variant="success"><CheckCircle2 className="mr-1 h-3 w-3" /> Complète</Badge>
                        ) : agent.certified ? (
                          <Badge variant="warning">Partielle</Badge>
                        ) : (
                          <Badge variant="destructive"><XCircle className="mr-1 h-3 w-3" /> Bloquée</Badge>
                        )}
                        {agent.missing.length > 0 && (
                          <p className="mt-1 text-[11px] text-muted-foreground">
                            {agent.missing.length} point(s) manquant(s)
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1.5">
                          <Button size="sm" onClick={() => openCertification(agent.id, agent.name, 'grant')}>
                            <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Certifier
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => openCertification(agent.id, agent.name, 'revoke')}>
                            <XCircle className="mr-1 h-3.5 w-3.5" /> Révoquer
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      )}

      {tab === 'prospects' && (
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
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full min-w-[760px] text-sm">
                  <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Prospect</th>
                      <th className="px-3 py-2 font-medium">Ville</th>
                      <th className="px-3 py-2 font-medium">Étape</th>
                      <th className="px-3 py-2 font-medium">Agent</th>
                      <th className="px-3 py-2 font-medium">Réassigner</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {contactList.map((contact) => (
                      <tr key={contact.id}>
                        <td className="px-3 py-2">
                          <p className="font-medium">{contact.businessName}</p>
                          <p className="text-xs text-muted-foreground">{contact.phone ?? 'Sans téléphone'}</p>
                        </td>
                        <td className="px-3 py-2">{contact.city ?? '—'} · {contact.country}</td>
                        <td className="px-3 py-2">{STAGE_LABELS[contact.stage ?? ''] ?? contact.stage ?? '—'}</td>
                        <td className="px-3 py-2">{contact.agentName ?? '—'}</td>
                        <td className="px-3 py-2">
                          <Select
                            className="w-auto"
                            value={contact.assignedTo === null ? '' : String(contact.assignedTo)}
                            onChange={(event) => void reassign(contact, event.target.value)}
                            aria-label={`Réassigner ${contact.businessName}`}
                          >
                            <option value="">File partagée</option>
                            {scopedAgents.map((agent) => (
                              <option key={agent.id} value={agent.id}>{agent.name}</option>
                            ))}
                          </Select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {tab === 'coaching' && (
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
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full min-w-[820px] text-sm">
                  <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Date</th>
                      <th className="px-3 py-2 font-medium">Agent</th>
                      <th className="px-3 py-2 font-medium">Prospect</th>
                      <th className="px-3 py-2 font-medium">Résultat</th>
                      <th className="px-3 py-2 font-medium">Revue</th>
                      <th className="px-3 py-2 text-right font-medium">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {callList.map((call) => (
                      <tr key={call.id}>
                        <td className="px-3 py-2 text-xs text-muted-foreground">{formatDateTime(call.date)}</td>
                        <td className="px-3 py-2">{call.agentName ?? '—'}</td>
                        <td className="px-3 py-2">{call.contactName ?? '—'}</td>
                        <td className="px-3 py-2">{call.result}</td>
                        <td className="px-3 py-2">
                          {call.reviewId == null ? (
                            <span className="text-xs text-muted-foreground">Aucune</span>
                          ) : (
                            <Badge variant={call.reviewStatus === 'published' ? 'success' : 'secondary'}>
                              {call.reviewStatus === 'published' ? 'Publiée' : 'Brouillon'}
                            </Badge>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button size="sm" variant="outline" onClick={() => openReview(call)}>
                            <BookOpenCheck className="mr-1 h-3.5 w-3.5" />
                            {call.reviewId == null ? 'Créer' : 'Modifier'}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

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
          <DialogTitle>Revue de coaching</DialogTitle>
        </DialogHeader>
        {reviewCall && (
          <form onSubmit={(event) => void submitReview(event)} className="space-y-4">
            <p className="text-sm">
              <strong>{reviewCall.agentName ?? 'Agent'}</strong> · {reviewCall.contactName ?? 'Prospect'} ·{' '}
              {formatDateTime(reviewCall.date)}
            </p>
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

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}
