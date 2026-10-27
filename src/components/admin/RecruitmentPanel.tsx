import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  Link2,
  Mail,
  Search,
  UserPlus,
  X,
} from 'lucide-react';
import {
  api,
  userFacingErrorMessage,
  type RecruitmentCandidateView,
  type RecruitmentStatus,
} from '../../lib/api';
import { formatDate, formatDateTime } from '../../lib/utils';
import { Button } from '../ui/button';
import { Card, CardContent } from '../ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { useToast } from '../ui/toast';
import { RecruitmentStatusBadge } from '../recruitment/RecruitmentStatusBadge';

type StatusFilter = RecruitmentStatus | 'all';

const FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'pending_admin', label: 'À valider' },
  { value: 'invited', label: 'Invitations envoyées' },
  { value: 'approved', label: 'Approuvées' },
  { value: 'account_created', label: 'Comptes créés' },
  { value: 'rejected', label: 'Refusées' },
  { value: 'expired', label: 'Expirées' },
  { value: 'all', label: 'Toutes' },
];

/** Lien d'action à transmettre à la main quand le SMTP n'est pas branché. */
interface LinkState {
  link: string;
  purpose: 'confirm_email' | 'set_password';
  email: string;
}

interface DecisionState {
  candidate: RecruitmentCandidateView;
  approve: boolean;
}

/**
 * Espace admin « Nouvelles recrues ».
 *
 * L'admin voit les invitations d'agents et les demandes publiques, approuve
 * ou refuse, puis récupère le lien de définition du mot de passe. Tant que le
 * SMTP n'est pas configuré, ce lien est le seul chemin fiable : il est donc
 * toujours copiable depuis cet écran.
 */
export function RecruitmentPanel() {
  const { toast } = useToast();
  const [candidates, setCandidates] = useState<RecruitmentCandidateView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('pending_admin');
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<RecruitmentCandidateView | null>(null);
  const [decision, setDecision] = useState<DecisionState | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [decisionError, setDecisionError] = useState('');
  const [linkState, setLinkState] = useState<LinkState | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api.recruitment.adminList('all');
      setCandidates(data.candidates);
    } catch (error) {
      setLoadError(userFacingErrorMessage(error, 'Les demandes sont indisponibles.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const counts = useMemo(() => {
    const map = new Map<StatusFilter, number>();
    for (const candidate of candidates) {
      map.set(candidate.status, (map.get(candidate.status) ?? 0) + 1);
    }
    map.set('all', candidates.length);
    return map;
  }, [candidates]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return candidates.filter((candidate) => {
      if (filter !== 'all' && candidate.status !== filter) return false;
      if (!needle) return true;
      return [candidate.name, candidate.email, candidate.phone, candidate.city, candidate.invitedByName]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle));
    });
  }, [candidates, filter, query]);

  const openDecision = (candidate: RecruitmentCandidateView, approve: boolean) => {
    // Une seule modale à la fois : le détail peut déclencher la décision.
    setDetail(null);
    setDecision({ candidate, approve });
    setNote('');
    setDecisionError('');
  };

  const submitDecision = async () => {
    if (!decision || busy) return;
    setBusy(true);
    setDecisionError('');
    try {
      const result = decision.approve
        ? await api.recruitment.approve(decision.candidate.id, note || null)
        : await api.recruitment.reject(decision.candidate.id, note || null);
      setDecision(null);
      setDetail(null);
      if (decision.approve && result.setPasswordLink) {
        setLinkState({
          link: result.setPasswordLink,
          purpose: 'set_password',
          email: decision.candidate.email,
        });
        toast('Demande approuvée. Le lien de mot de passe est prêt.', 'success');
      } else if (decision.approve) {
        toast('Demande approuvée.', 'success');
      } else {
        toast('Demande refusée.', 'success');
      }
      await load();
    } catch (error) {
      setDecisionError(userFacingErrorMessage(error, 'La décision n’a pas pu être enregistrée.'));
    } finally {
      setBusy(false);
    }
  };

  const openLink = async (candidate: RecruitmentCandidateView) => {
    setLinkBusy(true);
    setCopied(false);
    try {
      const result = await api.recruitment.link(candidate.id);
      setLinkState({ link: result.link, purpose: result.purpose, email: candidate.email });
    } catch (error) {
      toast(userFacingErrorMessage(error, 'Aucun lien actif pour cette demande.'), 'error');
    } finally {
      setLinkBusy(false);
    }
  };

  const copyLink = async () => {
    if (!linkState) return;
    try {
      await navigator.clipboard.writeText(linkState.link);
      setCopied(true);
      toast('Lien copié.', 'success');
    } catch {
      // Repli pour les navigateurs sans Clipboard API (ou contexte non sûr).
      const field = document.getElementById('recruitment-link') as HTMLInputElement | null;
      field?.select();
      const ok = field ? document.execCommand('copy') : false;
      setCopied(ok);
      toast(ok ? 'Lien copié.' : 'Copie impossible : sélectionnez le lien à la main.', ok ? 'success' : 'error');
    }
  };

  return (
    <div className="space-y-4" data-testid="admin-recruitment">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-semibold tracking-[-0.02em]">Nouvelles recrues</h2>
          <p className="text-sm text-muted-foreground">
            Invitations d’agents et demandes publiques. Un compte n’est créé qu’après validation
            et définition du mot de passe.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Rechercher…"
              aria-label="Rechercher une recrue"
              className="w-56 pl-8"
            />
          </div>
          <Select
            value={filter}
            onChange={(e) => setFilter(e.target.value as StatusFilter)}
            aria-label="Filtrer par statut"
            className="w-56"
          >
            {FILTERS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label} ({counts.get(item.value) ?? 0})
              </option>
            ))}
          </Select>
          <Button variant="outline" onClick={() => void load()} disabled={loading}>
            Actualiser
          </Button>
        </div>
      </div>

      {loadError && (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {loadError}{' '}
          <button type="button" className="font-medium underline" onClick={() => void load()}>
            Réessayer
          </button>
        </div>
      )}

      <Card>
        <CardContent className="p-0">
          {loading && candidates.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">Chargement des demandes…</p>
          ) : visible.length === 0 ? (
            <EmptyState
              variant="inline"
              icon={UserPlus}
              title={query ? 'Aucune recrue ne correspond' : 'Aucune demande dans ce filtre'}
              description={
                query
                  ? 'Essayez une autre recherche.'
                  : 'Les nouvelles invitations et demandes publiques apparaîtront ici.'
              }
              className="py-10"
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[880px] text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3 font-medium">Recrue</th>
                    <th className="px-4 py-3 font-medium">Contact</th>
                    <th className="px-4 py-3 font-medium">Origine</th>
                    <th className="px-4 py-3 font-medium">Statut</th>
                    <th className="px-4 py-3 font-medium">Reçue</th>
                    <th className="px-4 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((candidate) => (
                    <tr key={candidate.id} className="border-b last:border-0 hover:bg-muted/40">
                      <td className="px-4 py-3">
                        <p className="font-medium">{candidate.name || candidate.email}</p>
                        {candidate.name && (
                          <p className="text-xs text-muted-foreground">{candidate.email}</p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        <p>{candidate.phone || '—'}</p>
                        <p className="text-xs">{candidate.city || '—'}</p>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {candidate.source === 'public'
                          ? 'Formulaire public'
                          : candidate.invitedByName
                            ? `Agent · ${candidate.invitedByName}`
                            : 'Agent'}
                      </td>
                      <td className="px-4 py-3">
                        <RecruitmentStatusBadge status={candidate.status} />
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                        {formatDate(candidate.createdAt)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="min-h-11 min-w-11"
                            title="Voir le détail"
                            onClick={() => setDetail(candidate)}
                          >
                            <Eye className="h-4 w-4" />
                          </Button>
                          {candidate.status === 'pending_admin' && (
                            <>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="min-h-11 min-w-11 text-success"
                                title="Approuver"
                                onClick={() => openDecision(candidate, true)}
                              >
                                <Check className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="min-h-11 min-w-11 text-destructive"
                                title="Refuser"
                                onClick={() => openDecision(candidate, false)}
                              >
                                <X className="h-4 w-4" />
                              </Button>
                            </>
                          )}
                          {(candidate.status === 'invited' || candidate.status === 'approved') && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="min-h-11 min-w-11"
                              title={candidate.status === 'invited' ? 'Copier le lien d’invitation' : 'Copier le lien de mot de passe'}
                              onClick={() => void openLink(candidate)}
                              disabled={linkBusy}
                            >
                              <Link2 className="h-4 w-4" />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Détail — la décision exige de lire la demande, pas seulement une ligne. */}
      <Dialog open={detail !== null} onClose={() => setDetail(null)}>
        <DialogHeader>
          <DialogTitle>{detail?.name || detail?.email}</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {detail?.source === 'public' ? 'Demande publique' : 'Invitation d’un agent'}
            {detail?.invitedByName ? ` · ${detail.invitedByName}` : ''}
          </p>
        </DialogHeader>
        {detail && (
          <div className="mt-4 space-y-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <RecruitmentStatusBadge status={detail.status} />
              <span className="text-xs text-muted-foreground">
                Reçue le {formatDateTime(detail.createdAt)}
              </span>
            </div>
            <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2">
              <dt className="text-muted-foreground">Email</dt>
              <dd className="break-all">{detail.email}</dd>
              <dt className="text-muted-foreground">Téléphone</dt>
              <dd>{detail.phone || '—'}</dd>
              <dt className="text-muted-foreground">Ville</dt>
              <dd>{detail.city || '—'}</dd>
              {detail.confirmedAt && (
                <>
                  <dt className="text-muted-foreground">Confirmée</dt>
                  <dd>{formatDateTime(detail.confirmedAt)}</dd>
                </>
              )}
              {detail.decidedAt && (
                <>
                  <dt className="text-muted-foreground">Décidée</dt>
                  <dd>{formatDateTime(detail.decidedAt)}</dd>
                </>
              )}
              {detail.adminNote && (
                <>
                  <dt className="text-muted-foreground">Note</dt>
                  <dd className="whitespace-pre-line">{detail.adminNote}</dd>
                </>
              )}
            </dl>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => setDetail(null)}>Fermer</Button>
          {detail?.status === 'pending_admin' && (
            <>
              <Button variant="destructive" onClick={() => openDecision(detail, false)}>
                Refuser
              </Button>
              <Button onClick={() => openDecision(detail, true)}>Approuver</Button>
            </>
          )}
        </DialogFooter>
      </Dialog>

      {/* Décision — note facultative, jamais un motif obligatoire inventé. */}
      <Dialog open={decision !== null} onClose={() => { if (!busy) setDecision(null); }}>
        <DialogHeader>
          <DialogTitle>{decision?.approve ? 'Approuver cette demande ?' : 'Refuser cette demande ?'}</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {decision?.approve
              ? 'Un lien de définition du mot de passe sera généré. Le compte ne sera créé qu’à son utilisation.'
              : 'La recrue ne pourra plus définir de mot de passe avec cette demande.'}
          </p>
        </DialogHeader>
        <div className="mt-4 space-y-2">
          <label htmlFor="recruitment-note" className="text-sm font-medium">
            Note interne <span className="font-normal text-muted-foreground">(facultatif)</span>
          </label>
          <Textarea
            id="recruitment-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            maxLength={1000}
            placeholder="Contexte, motif, prochaine étape…"
          />
          {decisionError && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {decisionError}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDecision(null)} disabled={busy}>
            Annuler
          </Button>
          <Button
            variant={decision?.approve ? 'default' : 'destructive'}
            loading={busy}
            onClick={() => void submitDecision()}
          >
            {decision?.approve ? 'Approuver' : 'Refuser'}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Lien copiable : indispensable tant que le SMTP n'est pas configuré. */}
      <Dialog open={linkState !== null} onClose={() => setLinkState(null)}>
        <DialogHeader>
          <DialogTitle>Lien sécurisé</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {linkState?.purpose === 'set_password'
              ? `À transmettre à ${linkState.email} pour définir le mot de passe.`
              : `À transmettre à ${linkState?.email} pour confirmer l’invitation.`}
          </p>
        </DialogHeader>
        <div className="mt-4 space-y-2">
          <label htmlFor="recruitment-link" className="text-sm font-medium">Lien</label>
          <Input
            id="recruitment-link"
            readOnly
            value={linkState?.link ?? ''}
            onFocus={(e) => e.currentTarget.select()}
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">
            {linkState?.purpose === 'set_password'
              ? 'Usage unique, expiration 24 h.'
              : 'Usage unique, expiration 7 jours.'}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setLinkState(null)}>Fermer</Button>
          <Button onClick={() => void copyLink()}>
            <Copy className="mr-2 h-4 w-4" aria-hidden="true" />
            {copied ? 'Copié' : 'Copier le lien'}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Rappel visuel discret : les emails restent dans l'outbox. */}
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Mail className="h-3.5 w-3.5" aria-hidden="true" />
        Les emails sont mis en file d’attente. Tant que le SMTP n’est pas configuré, utilisez les
        liens ci-dessus.
      </p>
    </div>
  );
}
