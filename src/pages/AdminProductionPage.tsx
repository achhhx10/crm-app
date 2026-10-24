import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  Banknote,
  CheckCircle2,
  Factory,
  History,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Wallet,
  XCircle,
} from 'lucide-react';
import {
  api,
  type ModuleReadiness,
  type ProductionCaseDetail,
  type ProductionCaseSummary,
  type ProductionStatus,
  type EligibleProductionDeal,
  type PaymentView,
  type PayableDeal,
} from '../lib/api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { useToast } from '../components/ui/toast';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../lib/tabParams';
import { formatDateTime } from '../lib/utils';

/**
 * PRODUCTION & COMMISSIONS.
 *
 * - Production (D20/P07) : workflow validé a_faire → en_cours → livre →
 *   maintenance. Chaque transition est une validation admin auditée.
 * - Commissions (D21) : module laissé DÉSACTIVÉ à la demande ; aucun taux,
 *   aucun montant, aucune formule.
 */
const PRODUCTION_LABELS: Record<ProductionStatus, string> = {
  a_faire: 'À faire',
  en_cours: 'En cours',
  livre: 'Livré',
  maintenance: 'Maintenance',
};

const NEXT_PRODUCTION_STATUS: Record<ProductionStatus, ProductionStatus | null> = {
  a_faire: 'en_cours',
  en_cours: 'livre',
  livre: 'maintenance',
  maintenance: null,
};

const STATUS_BADGE: Record<ProductionStatus, 'secondary' | 'info' | 'success' | 'warning'> = {
  a_faire: 'warning',
  en_cours: 'info',
  livre: 'success',
  maintenance: 'secondary',
};

export type Tab = TabOf<'production'>;

/** Onglets exposés tels quels au contrat d'URL (`?tab=`). */
export const PRODUCTION_TABS = PAGE_TABS.production;

export function AdminProductionPage() {
  // L'onglet vit dans l'URL : F5, Retour et partage conservent la même vue.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('production', searchParams);
  const selectTab = (next: Tab) =>
    setSearchParams((prev) => withTab('production', prev, next));
  return (
    <div className="space-y-5" data-testid="admin-production-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Production &amp; commissions</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Après-vente/production avec workflow validé. Les commissions restent volontairement
            désactivées : aucun taux ni montant n&apos;est publié sur ce CRM.
          </p>
        </div>
      </div>

      <div role="tablist" aria-label="Sections production et commissions" className="flex flex-wrap gap-2">
        <Button
          role="tab"
          aria-selected={tab === 'production'}
          variant={tab === 'production' ? 'default' : 'outline'}
          size="sm"
          onClick={() => selectTab('production')}
        >
          <Factory className="mr-1.5 h-3.5 w-3.5" /> Production
        </Button>
        <Button
          role="tab"
          aria-selected={tab === 'payments'}
          variant={tab === 'payments' ? 'default' : 'outline'}
          size="sm"
          onClick={() => selectTab('payments')}
        >
          <Banknote className="mr-1.5 h-3.5 w-3.5" /> Encaissements
        </Button>
        <Button
          role="tab"
          aria-selected={tab === 'commissions'}
          variant={tab === 'commissions' ? 'default' : 'outline'}
          size="sm"
          onClick={() => selectTab('commissions')}
        >
          <Wallet className="mr-1.5 h-3.5 w-3.5" /> Commissions
        </Button>
      </div>

      {tab === 'production' && <ProductionTab />}
      {tab === 'payments' && <PaymentsTab />}
      {tab === 'commissions' && <CommissionsTab />}
    </div>
  );
}

function ProductionTab() {
  const { toast } = useToast();
  const [cases, setCases] = useState<ProductionCaseSummary[]>([]);
  const [eligible, setEligible] = useState<EligibleProductionDeal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [dealId, setDealId] = useState('');
  const [createNote, setCreateNote] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [transitionTarget, setTransitionTarget] = useState<ProductionCaseSummary | null>(null);
  const [transitionNote, setTransitionNote] = useState('');
  const [transitionError, setTransitionError] = useState<string | null>(null);
  const [transitionBusy, setTransitionBusy] = useState(false);

  const [detail, setDetail] = useState<ProductionCaseDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [caseResult, dealResult] = await Promise.all([
        api.production.cases(),
        api.production.eligibleDeals(),
      ]);
      setCases(caseResult.cases ?? []);
      setEligible(dealResult.deals ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement de la production impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => {
    const base: Record<ProductionStatus, number> = {
      a_faire: 0,
      en_cours: 0,
      livre: 0,
      maintenance: 0,
    };
    for (const item of cases) base[item.status] += 1;
    return base;
  }, [cases]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const id = Number(dealId);
    if (!Number.isInteger(id) || id <= 0) {
      setCreateError('Choisissez une affaire signée.');
      return;
    }
    setBusy(true);
    setCreateError(null);
    try {
      await api.production.create({ dealId: id, note: createNote.trim() || undefined });
      await load();
      setCreateOpen(false);
      setDealId('');
      setCreateNote('');
      toast('Dossier de production créé.', 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Création impossible';
      setCreateError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const openTransition = (item: ProductionCaseSummary) => {
    const next = NEXT_PRODUCTION_STATUS[item.status];
    if (!next) return;
    setTransitionTarget(item);
    setTransitionNote('');
    setTransitionError(null);
  };

  const confirmTransition = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!transitionTarget || transitionBusy) return;
    const next = NEXT_PRODUCTION_STATUS[transitionTarget.status];
    if (!next) return;
    setTransitionBusy(true);
    setTransitionError(null);
    try {
      const result = await api.production.transition(transitionTarget.id, {
        toStatus: next,
        note: transitionNote.trim() || undefined,
      });
      await load();
      setTransitionTarget(null);
      toast(
        `Dossier « ${result.case.dealLabel} » passé à « ${PRODUCTION_LABELS[result.case.status]} ».`,
        'success',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Transition impossible';
      setTransitionError(message);
      toast(message, 'error');
    } finally {
      setTransitionBusy(false);
    }
  };

  const openDetail = async (item: ProductionCaseSummary) => {
    setDetailLoading(true);
    setDetail(null);
    try {
      const result = await api.production.detail(item.id);
      setDetail(result.case);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Historique indisponible', 'error');
    } finally {
      setDetailLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          <span>À faire : <strong>{counts.a_faire}</strong></span>
          <span>En cours : <strong>{counts.en_cours}</strong></span>
          <span>Livré : <strong>{counts.livre}</strong></span>
          <span>Maintenance : <strong>{counts.maintenance}</strong></span>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setCreateError(null);
              setCreateOpen(true);
            }}
            disabled={eligible.length === 0}
            title={eligible.length === 0 ? 'Aucune affaire signée sans dossier' : undefined}
          >
            <Plus className="mr-1 h-3.5 w-3.5" /> Nouveau dossier
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <Card>
        <CardContent className="p-0 overflow-x-auto">
          {loading && cases.length === 0 ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement des dossiers…
            </div>
          ) : cases.length === 0 ? (
            <div className="p-6 text-sm text-muted-foreground">
              Aucun dossier de production. Créez-en un depuis une affaire signée.
            </div>
          ) : (
            <table className="w-full min-w-[820px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">Dossier</th>
                  <th className="px-4 py-2.5 font-medium">Montant</th>
                  <th className="px-4 py-2.5 font-medium">Statut</th>
                  <th className="px-4 py-2.5 font-medium">Dernière validation</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {cases.map((item) => {
                  const next = NEXT_PRODUCTION_STATUS[item.status];
                  return (
                    <tr key={item.id} className="hover:bg-muted/40">
                      <td className="px-4 py-3">
                        <p className="font-medium">{item.dealLabel}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.contactName ?? 'Prospect supprimé'}
                          {item.siteType ? ` · ${item.siteType}` : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 tabular-nums">
                        {item.dealAmount == null
                          ? <span className="text-muted-foreground">—</span>
                          : `${item.dealAmount.toLocaleString('fr-CH')} EUR`}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={STATUS_BADGE[item.status]}>{PRODUCTION_LABELS[item.status]}</Badge>
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        {formatDateTime(item.statusChangedAt)}
                        {item.statusChangedByName ? ` · ${item.statusChangedByName}` : ''}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1.5">
                          <Button variant="outline" size="sm" onClick={() => void openDetail(item)}>
                            <History className="mr-1 h-3.5 w-3.5" /> Historique
                          </Button>
                          {next && (
                            <Button size="sm" onClick={() => openTransition(item)}>
                              <ArrowRight className="mr-1 h-3.5 w-3.5" /> {PRODUCTION_LABELS[next]}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)}>
        <DialogHeader>
          <DialogTitle>Nouveau dossier de production</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void create(event)} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Seule une affaire <strong>signée</strong> peut entrer en production. Le dossier démarre
            au statut « À faire » ; chaque transition sera validée et auditée.
          </p>
          {createError && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {createError}
            </p>
          )}
          <div>
            <label htmlFor="production-deal" className="text-sm font-medium">Affaire signée</label>
            <Select
              id="production-deal"
              className="mt-1 w-full"
              value={dealId}
              onChange={(event) => setDealId(event.target.value)}
              disabled={busy}
              required
            >
              <option value="">Choisir une affaire…</option>
              {eligible.map((deal) => (
                <option key={deal.id} value={deal.id}>
                  {deal.businessName}{deal.amount != null ? ` — ${deal.amount.toLocaleString('fr-CH')} EUR` : ''}
                </option>
              ))}
            </Select>
            {eligible.length === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                Aucune affaire signée sans dossier. Marquez d&apos;abord une affaire comme signée.
              </p>
            )}
          </div>
          <div>
            <label htmlFor="production-note" className="text-sm font-medium">
              Note de création <span className="font-normal text-muted-foreground">(facultative)</span>
            </label>
            <textarea
              id="production-note"
              value={createNote}
              onChange={(event) => setCreateNote(event.target.value)}
              maxLength={4000}
              rows={3}
              disabled={busy}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              placeholder="Contraintes, délai, informations de production…"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={busy}>
              Annuler
            </Button>
            <Button type="submit" disabled={busy || eligible.length === 0}>
              {busy ? 'Création…' : 'Créer le dossier'}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      <Dialog open={transitionTarget !== null} onClose={() => setTransitionTarget(null)}>
        <DialogHeader>
          <DialogTitle>Valider la transition</DialogTitle>
        </DialogHeader>
        {transitionTarget && (
          <form onSubmit={(event) => void confirmTransition(event)} className="space-y-4">
            <p className="text-sm">
              <strong>{transitionTarget.dealLabel}</strong> :{' '}
              {PRODUCTION_LABELS[transitionTarget.status]} →{' '}
              <strong>{PRODUCTION_LABELS[NEXT_PRODUCTION_STATUS[transitionTarget.status]!]}</strong>
            </p>
            <p className="text-xs text-muted-foreground">
              Cette validation est enregistrée dans l&apos;historique du dossier. Aucune transition
              inverse n&apos;est possible.
            </p>
            <div>
              <label htmlFor="production-transition-note" className="text-sm font-medium">
                Note de validation <span className="font-normal text-muted-foreground">(facultative)</span>
              </label>
              <textarea
                id="production-transition-note"
                value={transitionNote}
                onChange={(event) => setTransitionNote(event.target.value)}
                maxLength={4000}
                rows={3}
                disabled={transitionBusy}
                className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                placeholder="Contrôle effectué, réserve, date de livraison…"
              />
            </div>
            {transitionError && (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {transitionError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setTransitionTarget(null)} disabled={transitionBusy}>
                Annuler
              </Button>
              <Button type="submit" disabled={transitionBusy}>
                {transitionBusy ? 'Validation…' : 'Valider la transition'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </Dialog>

      <Dialog open={detail !== null} onClose={() => setDetail(null)}>
        <DialogHeader>
          <DialogTitle>Historique du dossier</DialogTitle>
        </DialogHeader>
        {detailLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
          </div>
        ) : detail ? (
          <div className="space-y-4">
            <div>
              <p className="text-sm font-medium">{detail.dealLabel}</p>
              <p className="text-xs text-muted-foreground">
                {detail.dealAmount == null ? 'Montant non renseigné' : `${detail.dealAmount.toLocaleString('fr-CH')} EUR`}
                {' · '}Statut actuel : {PRODUCTION_LABELS[detail.status]}
              </p>
            </div>
            <ol className="space-y-2">
              {detail.transitions.map((transition) => (
                <li key={transition.id} className="rounded-md border px-3 py-2 text-sm">
                  <p className="font-medium">
                    {transition.fromStatus ? `${PRODUCTION_LABELS[transition.fromStatus]} → ` : ''}
                    {PRODUCTION_LABELS[transition.toStatus]}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTime(transition.createdAt)}
                    {transition.actorName ? ` · ${transition.actorName}` : ''}
                  </p>
                  {transition.note && <p className="mt-1 whitespace-pre-wrap text-xs">{transition.note}</p>}
                </li>
              ))}
            </ol>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}

function PaymentsTab() {
  const { toast } = useToast();
  const [payments, setPayments] = useState<PaymentView[]>([]);
  const [deals, setDeals] = useState<PayableDeal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [dealId, setDealId] = useState('');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('virement');
  const [reference, setReference] = useState('');
  const [receivedAt, setReceivedAt] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<{ payment: PaymentView; action: 'verify' | 'reject' } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [paymentResult, dealResult] = await Promise.all([
        api.payments.list(),
        api.payments.deals(),
      ]);
      setPayments(paymentResult.payments ?? []);
      setDeals(dealResult.deals ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des encaissements impossible');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const verifiedTotal = payments
    .filter((payment) => payment.status === 'verified')
    .reduce((sum, payment) => sum + payment.amount, 0);
  const pending = payments.filter((payment) => payment.status === 'pending').length;

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const deal = deals.find((item) => String(item.id) === dealId);
    const parsedAmount = Number(amount);
    if (!deal) {
      setError('Choisissez une affaire signée.');
      return;
    }
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setError('Le montant doit être supérieur à 0.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.payments.create({
        dealId: deal.id,
        amount: parsedAmount,
        method,
        reference: reference.trim() || undefined,
        receivedAt: receivedAt ? new Date(`${receivedAt}T12:00:00`).toISOString() : undefined,
        notes: notes.trim() || undefined,
      });
      await load();
      setCreateOpen(false);
      setDealId('');
      setAmount('');
      setReference('');
      setReceivedAt('');
      setNotes('');
      toast('Encaissement saisi. Vérification admin requise.', 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Saisie impossible';
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const decide = async () => {
    if (!decision) return;
    try {
      const result = decision.action === 'verify'
        ? await api.payments.verify(decision.payment.id)
        : await api.payments.reject(decision.payment.id);
      await load();
      setDecision(null);
      toast(
        decision.action === 'verify'
          ? `Encaissement de ${result.payment.amount.toLocaleString('fr-CH')} EUR vérifié.`
          : 'Encaissement rejeté ; la ligne reste dans l’historique.',
        decision.action === 'verify' ? 'success' : 'info',
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Décision impossible', 'error');
      throw err;
    }
  };

  const selectedDeal = deals.find((item) => String(item.id) === dealId) ?? null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          <span>En attente : <strong>{pending}</strong></span>
          <span>Vérifié : <strong>{verifiedTotal.toLocaleString('fr-CH')} EUR HT</strong></span>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </Button>
          <Button size="sm" onClick={() => { setCreateOpen(true); setError(null); }} disabled={deals.length === 0}>
            <Plus className="mr-1 h-3.5 w-3.5" /> Saisir un encaissement
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <Card>
        <CardContent className="p-0 overflow-x-auto">
          {loading && payments.length === 0 ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
            </div>
          ) : payments.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">
              Aucun encaissement. Saisissez un paiement reçu puis vérifiez-le.
            </p>
          ) : (
            <table className="w-full min-w-[900px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">Date</th>
                  <th className="px-4 py-2.5 font-medium">Affaire</th>
                  <th className="px-4 py-2.5 font-medium">Montant</th>
                  <th className="px-4 py-2.5 font-medium">Moyen / référence</th>
                  <th className="px-4 py-2.5 font-medium">État</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {payments.map((payment) => (
                  <tr key={payment.id} className="hover:bg-muted/40">
                    <td className="px-4 py-3 text-xs text-muted-foreground">{formatDateTime(payment.receivedAt)}</td>
                    <td className="px-4 py-3">
                      <p className="font-medium">{payment.contactName ?? 'Prospect supprimé'}</p>
                      <p className="text-xs text-muted-foreground">Affaire #{payment.dealId ?? '—'}</p>
                    </td>
                    <td className="px-4 py-3 tabular-nums font-medium">{payment.amount.toLocaleString('fr-CH')} EUR HT</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {payment.method}{payment.reference ? ` · ${payment.reference}` : ''}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={payment.status === 'verified' ? 'success' : payment.status === 'rejected' ? 'destructive' : 'warning'}>
                        {payment.status === 'verified' ? 'Vérifié' : payment.status === 'rejected' ? 'Rejeté' : 'En attente'}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        {payment.status === 'pending' ? (
                          <>
                            <Button size="sm" onClick={() => setDecision({ payment, action: 'verify' })}>
                              <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Vérifier
                            </Button>
                            <Button size="sm" variant="outline" onClick={() => setDecision({ payment, action: 'reject' })}>
                              <XCircle className="mr-1 h-3.5 w-3.5" /> Rejeter
                            </Button>
                          </>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            {payment.verifiedAt ? `Décidé le ${formatDateTime(payment.verifiedAt)}` : '—'}
                            {payment.verifiedByName ? ` · ${payment.verifiedByName}` : ''}
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)}>
        <DialogHeader>
          <DialogTitle>Saisir un encaissement</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void create(event)} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Saisie manuelle : l&apos;encaissement reste <strong>en attente</strong> jusqu&apos;à la
            vérification d&apos;un admin. Aucune commission n&apos;est calculée.
          </p>
          <div>
            <label htmlFor="payment-deal" className="text-sm font-medium">Affaire signée</label>
            <Select
              id="payment-deal"
              className="mt-1 w-full"
              value={dealId}
              onChange={(event) => {
                setDealId(event.target.value);
                const next = deals.find((item) => String(item.id) === event.target.value);
                if (next?.amount != null) setAmount(String(next.amount));
              }}
              disabled={busy}
              required
            >
              <option value="">Choisir une affaire…</option>
              {deals.map((deal) => (
                <option key={deal.id} value={deal.id}>
                  {deal.businessName}{deal.amount != null ? ` — ${deal.amount.toLocaleString('fr-CH')} EUR` : ''}
                </option>
              ))}
            </Select>
            {selectedDeal?.amount != null && (
              <p className="mt-1 text-xs text-muted-foreground">
                Montant signé : {selectedDeal.amount.toLocaleString('fr-CH')} EUR HT. Un encaissement
                partiel est autorisé.
              </p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="payment-amount" className="text-sm font-medium">Montant reçu EUR HT *</label>
              <Input
                id="payment-amount"
                type="number"
                min="0.01"
                step="0.01"
                className="mt-1"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                disabled={busy}
                required
              />
            </div>
            <div>
              <label htmlFor="payment-date" className="text-sm font-medium">Date de réception</label>
              <Input
                id="payment-date"
                type="date"
                className="mt-1"
                value={receivedAt}
                onChange={(event) => setReceivedAt(event.target.value)}
                disabled={busy}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="payment-method" className="text-sm font-medium">Moyen</label>
              <Select
                id="payment-method"
                className="mt-1 w-full"
                value={method}
                onChange={(event) => setMethod(event.target.value)}
                disabled={busy}
              >
                <option value="virement">Virement</option>
                <option value="carte">Carte</option>
                <option value="especes">Espèces</option>
                <option value="autre">Autre</option>
              </Select>
            </div>
            <div>
              <label htmlFor="payment-reference" className="text-sm font-medium">Référence</label>
              <Input
                id="payment-reference"
                className="mt-1"
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                maxLength={200}
                disabled={busy}
                placeholder="N° de virement, reçu…"
              />
            </div>
          </div>
          <div>
            <label htmlFor="payment-notes" className="text-sm font-medium">Note</label>
            <textarea
              id="payment-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              maxLength={2000}
              rows={2}
              disabled={busy}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={busy}>Annuler</Button>
            <Button type="submit" disabled={busy || deals.length === 0}>{busy ? 'Saisie…' : 'Saisir'}</Button>
          </DialogFooter>
        </form>
      </Dialog>

      <ConfirmDialog
        open={decision !== null}
        title={decision?.action === 'verify' ? 'Vérifier cet encaissement ?' : 'Rejeter cet encaissement ?'}
        description={decision
          ? `${decision.payment.amount.toLocaleString('fr-CH')} EUR HT — ${decision.payment.contactName ?? 'prospect supprimé'}. ${decision.action === 'verify' ? 'Il comptera comme CA encaissé vérifié. Aucune commission n’est calculée.' : 'La ligne restera dans l’historique avec le statut rejeté.'}`
          : undefined}
        confirmLabel={decision?.action === 'verify' ? 'Vérifier' : 'Rejeter'}
        destructive={decision?.action === 'reject'}
        onClose={() => setDecision(null)}
        onConfirm={decide}
      />
    </div>
  );
}

function CommissionsTab() {
  const [module, setModule] = useState<ModuleReadiness | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.moduleReadiness()
      .then((result) => setModule(result.modules.commissions))
      .catch((err) => setError(err instanceof Error ? err.message : 'État indisponible'));
  }, []);

  if (error) {
    return <p role="alert" className="text-sm text-destructive">{error}</p>;
  }
  if (!module) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
      </div>
    );
  }

  return (
    <Card data-testid="module-commissions">
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-primary" aria-hidden="true" />
            Commissions
          </CardTitle>
          <Badge variant={module.status === 'disabled' ? 'destructive' : 'warning'}>
            {module.status === 'disabled' ? 'Désactivé' : 'Non configuré'}
          </Badge>
        </div>
        <CardDescription>{module.confirmedRule}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="rounded-md border border-dashed border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
          Module laissé désactivé : aucun taux de commission, aucun split et aucun montant ne sont
          publiés sur ce CRM.
        </div>
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Décisions encore ouvertes
          </p>
          {module.pending.length === 0 ? (
            <p className="mt-2 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
              Aucune décision requise : le module reste désactivé à la demande.
            </p>
          ) : (
            <ul className="mt-2 space-y-2">
              {module.pending.map((decision) => (
                <li key={decision.id} className="rounded-md border px-3 py-2">
                  <p className="text-sm font-medium">
                    <span className="mr-1.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                      {decision.id}
                    </span>
                    {decision.label}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">{decision.impact}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Lock className="h-3.5 w-3.5" /> Aucune activation possible depuis cette page.
        </p>
      </CardContent>
    </Card>
  );
}
