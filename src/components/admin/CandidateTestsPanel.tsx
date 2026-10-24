import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Clock, FlaskConical, Loader2, RefreshCw, UserX } from 'lucide-react';
import { api, type CandidateTest, type TeamUser } from '../../lib/api';
import { normalizeRole } from '../../lib/permissions';
import { formatDate, formatDateTime } from '../../lib/utils';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { useToast } from '../ui/toast';

/**
 * TESTS CANDIDATS — panneau admin (D16/D17).
 *
 * Le candidat travaille dans le phoning normal. Ici, l'admin prépare un lot de
 * 100 prospects par défaut, suit la progression, puis accepte ou refuse
 * manuellement. Aucune durée fixe : l'admin décide quand il a assez de données.
 *
 * Le refus est expliqué AVANT confirmation : compte désactivé (jamais
 * supprimé), non-travaillés rendus au pool, travaillés en cooldown 30 jours.
 * Une libération anticipée reste un geste admin explicite.
 */
export function CandidateTestsPanel({
  users,
  onChanged,
}: {
  users: TeamUser[];
  onChanged?: () => Promise<unknown> | unknown;
}) {
  const { toast } = useToast();
  const [tests, setTests] = useState<CandidateTest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [candidateId, setCandidateId] = useState('');
  const [target, setTarget] = useState('100');
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [decisionTarget, setDecisionTarget] = useState<{
    test: CandidateTest;
    decision: 'accepted' | 'rejected';
  } | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);

  const [releaseTarget, setReleaseTarget] = useState<CandidateTest | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.candidateTests.list();
      setTests(result.tests ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des tests impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeCandidateIds = useMemo(
    () => new Set(tests.filter((test) => test.status === 'active').map((test) => test.candidateUserId)),
    [tests],
  );

  const eligibleCandidates = useMemo(
    () =>
      users.filter(
        (user) =>
          normalizeRole(user.role) === 'agent' &&
          !user.disabledAt &&
          !activeCandidateIds.has(user.id),
      ),
    [users, activeCandidateIds],
  );

  const refreshAll = async () => {
    await load();
    await Promise.resolve(onChanged?.()).catch(() => {});
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const userId = Number(candidateId);
    const targetProspects = Number(target);
    if (!Number.isInteger(userId) || userId <= 0) {
      setCreateError('Choisissez un candidat.');
      return;
    }
    if (!Number.isInteger(targetProspects) || targetProspects < 1 || targetProspects > 5_000) {
      setCreateError('Le nombre de prospects doit être un entier entre 1 et 5 000.');
      return;
    }
    setBusy(true);
    setCreateError(null);
    try {
      const result = await api.candidateTests.create({ candidateUserId: userId, targetProspects });
      await refreshAll();
      setCreateOpen(false);
      setCandidateId('');
      setTarget('100');
      toast(
        result.test.prospectsTotal < result.requested
          ? `Test créé avec ${result.test.prospectsTotal} prospect(s) sur ${result.requested} demandé(s).`
          : `Test candidat créé : ${result.test.prospectsTotal} prospect(s).`,
        result.test.prospectsTotal < result.requested ? 'info' : 'success',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Création du test impossible';
      setCreateError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const openDecision = (test: CandidateTest, decision: 'accepted' | 'rejected') => {
    setDecisionTarget({ test, decision });
    setDecisionNote('');
    setDecisionError(null);
  };

  const submitDecision = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!decisionTarget || decisionBusy) return;
    setDecisionBusy(true);
    setDecisionError(null);
    try {
      const result = await api.candidateTests.decide(decisionTarget.test.id, {
        decision: decisionTarget.decision,
        note: decisionNote.trim() || undefined,
      });
      await refreshAll();
      setDecisionTarget(null);
      toast(
        decisionTarget.decision === 'accepted'
          ? `${result.test.candidateName} est accepté. Le test reste dans l'historique.`
          : `Test refusé : ${result.unworkedReturned} prospect(s) rendu(s) au pool, ${result.workedCooled} en cooldown.`,
        decisionTarget.decision === 'accepted' ? 'success' : 'info',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Décision impossible';
      setDecisionError(message);
      toast(message, 'error');
    } finally {
      setDecisionBusy(false);
    }
  };

  const release = async () => {
    if (!releaseTarget) return;
    try {
      const result = await api.candidateTests.releaseCooldowns(releaseTarget.id);
      await refreshAll();
      setReleaseTarget(null);
      toast(
        result.released > 0
          ? `${result.released} prospect(s) libéré(s) du cooldown et rendu(s) au pool.`
          : 'Aucun cooldown actif à libérer.',
        result.released > 0 ? 'success' : 'info',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Libération impossible';
      toast(message, 'error');
      throw err;
    }
  };

  return (
    <>
      <Card data-testid="candidate-tests-panel">
        <CardHeader className="flex flex-row items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <FlaskConical className="h-4 w-4 text-primary" aria-hidden="true" />
              Tests candidats
            </CardTitle>
            <CardDescription>
              Lots de vrais prospects réservés à un candidat. Aucune durée fixe : la décision
              d'acceptation ou de refus est manuelle.
            </CardDescription>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
              aria-label="Actualiser les tests candidats"
              title="Actualiser"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setCreateError(null);
                setCreateOpen(true);
              }}
              disabled={eligibleCandidates.length === 0}
              title={
                eligibleCandidates.length === 0
                  ? 'Aucun agent actif sans test en cours'
                  : undefined
              }
            >
              Nouveau test
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          {loading && tests.length === 0 ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement des tests…
            </div>
          ) : tests.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Aucun test candidat. Créez-en un pour un agent actif : le lot utilisera les premiers
              prospects éligibles de la file partagée.
            </p>
          ) : (
            <ul className="space-y-2">
              {tests.map((test) => {
                const pct = test.prospectsTotal > 0
                  ? Math.min(100, Math.round((test.worked / test.prospectsTotal) * 100))
                  : 0;
                return (
                  <li key={test.id} className="rounded-lg border p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">
                          {test.candidateName}
                          {test.candidateDisabledAt && (
                            <Badge variant="destructive" className="ml-2 text-[11px]">
                              <UserX className="mr-1 h-3 w-3" /> Compte désactivé
                            </Badge>
                          )}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">{test.candidateEmail}</p>
                      </div>
                      <CandidateStatusBadge status={test.status} />
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>{test.campaignName}</span>
                      <span>Créé le {formatDateTime(test.createdAt)}</span>
                      {test.decidedAt && <span>Décidé le {formatDateTime(test.decidedAt)}</span>}
                    </div>

                    <div className="mt-3">
                      <div className="flex items-center justify-between text-xs">
                        <span>
                          Progression : <strong>{test.worked}</strong> / {test.prospectsTotal} travaillé(s)
                        </span>
                        <span>{pct} %</span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                        <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
                        <span>{test.remaining} restant(s)</span>
                        {test.prospectsTotal < test.targetProspects && (
                          <span>{test.targetProspects} demandé(s) au départ</span>
                        )}
                        {test.cooldownActive > 0 && (
                          <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                            <Clock className="h-3 w-3" /> {test.cooldownActive} en cooldown
                          </span>
                        )}
                      </div>
                    </div>

                    {test.decisionNote && (
                      <p className="mt-2 rounded-md bg-muted px-2.5 py-2 text-xs text-muted-foreground">
                        {test.decisionNote}
                      </p>
                    )}

                    <div className="mt-3 flex flex-wrap gap-2">
                      {test.status === 'active' && (
                        <>
                          <Button size="sm" onClick={() => openDecision(test, 'accepted')}>
                            <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Accepter
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => openDecision(test, 'rejected')}
                          >
                            <UserX className="mr-1 h-3.5 w-3.5" /> Refuser
                          </Button>
                        </>
                      )}
                      {test.status === 'rejected' && test.cooldownActive > 0 && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setReleaseTarget(test)}
                        >
                          <Clock className="mr-1 h-3.5 w-3.5" /> Libérer les cooldowns
                        </Button>
                      )}
                      {test.status !== 'active' && (
                        <span className="self-center text-xs text-muted-foreground">
                          Décision enregistrée{test.decidedByName ? ` par ${test.decidedByName}` : ''}
                          {test.decidedAt ? ` le ${formatDate(test.decidedAt)}` : ''}.
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Création */}
      <Dialog open={createOpen} onClose={() => setCreateOpen(false)}>
        <DialogHeader>
          <DialogTitle>Nouveau test candidat</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void create(event)} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Le test prend les premiers prospects éligibles de la file partagée : actifs, non DNC,
            non assignés, hors cooldown et hors campagne active. Aucune durée de fin n'est posée.
          </p>
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            Le gate de phoning reste appliqué : le candidat doit avoir une certification N1 active
            (ou une dérogation admin) pour prendre les fiches. Sinon, le test sera créé mais aucun
            appel ne pourra démarrer.
          </p>
          {createError && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {createError}
            </p>
          )}
          <div>
            <label htmlFor="candidate-test-user" className="text-sm font-medium">Candidat</label>
            <Select
              id="candidate-test-user"
              className="mt-1 w-full"
              value={candidateId}
              onChange={(event) => setCandidateId(event.target.value)}
              disabled={busy}
              required
            >
              <option value="">Choisir un agent actif…</option>
              {eligibleCandidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name} — {candidate.email}
                </option>
              ))}
            </Select>
            {eligibleCandidates.length === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                Aucun agent actif disponible : créez un compte ou terminez le test en cours.
              </p>
            )}
          </div>
          <div>
            <label htmlFor="candidate-test-target" className="text-sm font-medium">
              Nombre de prospects
            </label>
            <Input
              id="candidate-test-target"
              type="number"
              min={1}
              max={5000}
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              disabled={busy}
              className="mt-1"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              100 par défaut. Si la file partagée en contient moins, le test indique le nombre réel.
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={busy}>
              Annuler
            </Button>
            <Button type="submit" disabled={busy || eligibleCandidates.length === 0}>
              {busy ? 'Création…' : 'Créer le test'}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Décision */}
      <Dialog open={decisionTarget !== null} onClose={() => setDecisionTarget(null)}>
        <DialogHeader>
          <DialogTitle>
            {decisionTarget?.decision === 'accepted' ? 'Accepter le candidat' : 'Refuser le candidat'}
          </DialogTitle>
        </DialogHeader>
        {decisionTarget && (
          <form onSubmit={(event) => void submitDecision(event)} className="space-y-4">
            <p className="text-sm">
              <strong>{decisionTarget.test.candidateName}</strong> — {decisionTarget.test.campaignName}
            </p>
            {decisionTarget.decision === 'rejected' ? (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
                Le compte sera <strong>désactivé</strong> (jamais supprimé). Les{' '}
                {decisionTarget.test.remaining} prospect(s) non travaillé(s) retourneront au pool ;
                les {decisionTarget.test.worked} travaillé(s) passeront en cooldown. L'historique
                des appels, notes et deals est conservé.
                <br />
                Le cooldown dure 30 jours ; une libération anticipée reste possible.
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                Le candidat reste actif et conserve son lot. La décision est enregistrée dans
                l'historique du test ; elle ne ferme pas la campagne.
              </p>
            )}
            <div>
              <label htmlFor="candidate-decision-note" className="text-sm font-medium">
                Note de décision <span className="font-normal text-muted-foreground">(facultative)</span>
              </label>
              <textarea
                id="candidate-decision-note"
                value={decisionNote}
                onChange={(event) => setDecisionNote(event.target.value)}
                maxLength={4000}
                rows={3}
                disabled={decisionBusy}
                className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                placeholder="Contexte, points forts, raison du refus…"
              />
            </div>
            {decisionError && (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {decisionError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDecisionTarget(null)} disabled={decisionBusy}>
                Annuler
              </Button>
              <Button
                type="submit"
                variant={decisionTarget.decision === 'rejected' ? 'destructive' : 'default'}
                disabled={decisionBusy}
              >
                {decisionBusy
                  ? 'Enregistrement…'
                  : decisionTarget.decision === 'accepted'
                    ? 'Accepter'
                    : 'Refuser et libérer'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </Dialog>

      <ConfirmDialog
        open={releaseTarget !== null}
        title="Libérer les prospects en cooldown ?"
        description={releaseTarget
          ? `${releaseTarget.cooldownActive} prospect(s) seront retirés du cooldown et rendus à la file partagée. Leur historique reste intact.`
          : undefined}
        confirmLabel="Libérer"
        onClose={() => setReleaseTarget(null)}
        onConfirm={release}
      />
    </>
  );
}

function CandidateStatusBadge({ status }: { status: CandidateTest['status'] }) {
  if (status === 'active') {
    return <Badge><FlaskConical className="mr-1 h-3 w-3" /> En cours</Badge>;
  }
  if (status === 'accepted') {
    return <Badge variant="success"><CheckCircle2 className="mr-1 h-3 w-3" /> Accepté</Badge>;
  }
  return <Badge variant="destructive"><UserX className="mr-1 h-3 w-3" /> Refusé</Badge>;
}
