import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  Banknote,
  CheckCircle2,
  Download,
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
  type PaymentBalances,
  type PaymentTotals,
  type ProductionCaseDetail,
  type ProductionCaseSummary,
  type ProductionStatus,
  type EligibleProductionDeal,
  type PaymentView,
  type PayableDeal,
} from '../lib/api';
import {
  buildPaymentsCsv,
  computePaymentPeriod,
  paymentsCsvFilename,
  type PaymentPeriodMode,
} from '../lib/payments';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { EmptyState } from '../components/ui/empty-state';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { ScreenTabs, TabPanel } from '../components/ui/screen-tabs';
import { Textarea } from '../components/ui/textarea';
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

const PRODUCTION_TAB_ITEMS: Array<{
  id: Tab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'production', label: 'Production', icon: Factory },
  { id: 'payments', label: 'Encaissements', icon: Banknote },
  { id: 'commissions', label: 'Commissions', icon: Wallet },
];

export function AdminProductionPage() {
  // L'onglet vit dans l'URL : F5, Retour et partage conservent la même vue.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('production', searchParams);
  const selectTab = (next: Tab) =>
    setSearchParams((prev) => withTab('production', prev, next));
  return (
    <div className="space-y-5" data-testid="admin-production-page">
      <PageHeader
        title="Production & commissions"
        subtitleClassName="max-w-3xl"
        subtitle="Après-vente/production avec workflow validé. Les commissions restent volontairement désactivées : aucun taux ni montant n'est publié sur ce CRM."
      />

      <ScreenTabs
        idPrefix="production"
        ariaLabel="Sections production et commissions"
        tabs={PRODUCTION_TAB_ITEMS}
        value={tab}
        onChange={selectTab}
      />

      <TabPanel idPrefix="production" tab="production" active={tab === 'production'}>
        <ProductionTab />
      </TabPanel>
      <TabPanel idPrefix="production" tab="payments" active={tab === 'payments'}>
        <PaymentsTab />
      </TabPanel>
      <TabPanel idPrefix="production" tab="commissions" active={tab === 'commissions'}>
        <CommissionsTab />
      </TabPanel>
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
            <EmptyState
              variant="inline"
              title="Aucun dossier de production. Créez-en un depuis une affaire signée."
            />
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
            <Textarea
              id="production-note"
              value={createNote}
              onChange={(event) => setCreateNote(event.target.value)}
              maxLength={4000}
              rows={3}
              disabled={busy}
              className="mt-1"
              placeholder="Contraintes, délai, informations de production…"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={busy}>
              Annuler
            </Button>
            <Button type="submit" loading={busy} disabled={eligible.length === 0}>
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
              <Textarea
                id="production-transition-note"
                value={transitionNote}
                onChange={(event) => setTransitionNote(event.target.value)}
                maxLength={4000}
                rows={3}
                disabled={transitionBusy}
                className="mt-1"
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
              <Button type="submit" loading={transitionBusy}>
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
            <dl className="grid grid-cols-1 gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs sm:grid-cols-2">
              <div>
                <dt className="font-medium text-muted-foreground">Responsable</dt>
                <dd>{detail.assignedToName ?? 'Non affecté'}</dd>
              </div>
              <div>
                <dt className="font-medium text-muted-foreground">Échéance</dt>
                <dd>
                  Non disponible — aucune colonne d&apos;échéance n&apos;est stockée pour un dossier
                  de production. Aucune date n&apos;est inventée.
                </dd>
              </div>
            </dl>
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
  const referenceDate = useMemo(() => new Date(), []);
  const [periodMode, setPeriodMode] = useState<PaymentPeriodMode>('month');
  const [periodMonth, setPeriodMonth] = useState(
    () => `${referenceDate.getFullYear()}-${String(referenceDate.getMonth() + 1).padStart(2, '0')}`,
  );
  const [periodYear, setPeriodYear] = useState(() => String(referenceDate.getFullYear()));
  const [periodQuarter, setPeriodQuarter] = useState(
    () => String(Math.floor(referenceDate.getMonth() / 3) + 1),
  );
  const [periodCustomFrom, setPeriodCustomFrom] = useState(
    () => `${referenceDate.getFullYear()}-${String(referenceDate.getMonth() + 1).padStart(2, '0')}-01`,
  );
  const [periodCustomTo, setPeriodCustomTo] = useState(() => {
    const current = new Date(referenceDate.getFullYear(), referenceDate.getMonth() + 1, 0);
    return `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`;
  });
  const period = useMemo(
    () => computePaymentPeriod({
      mode: periodMode,
      month: periodMonth,
      year: periodYear,
      quarter: periodQuarter,
      from: periodCustomFrom,
      to: periodCustomTo,
    }),
    [periodMode, periodMonth, periodYear, periodQuarter, periodCustomFrom, periodCustomTo],
  );

  const [payments, setPayments] = useState<PaymentView[]>([]);
  const [deals, setDeals] = useState<PayableDeal[]>([]);
  const [totals, setTotals] = useState<PaymentTotals | null>(null);
  const [balances, setBalances] = useState<PaymentBalances | null>(null);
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
  const [decision, setDecision] = useState<{ payment: PaymentView; action: 'verify' | 'reject' | 'reverse' } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);
  /** Numéro de la dernière requête de liste : ignore les réponses obsolètes
   *  quand l'admin enchaîne deux périodes. */
  const listRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = listRequest.current + 1;
    listRequest.current = requestId;
    setLoading(true);
    setError(null);
    try {
      const [paymentResult, dealResult, balanceResult] = await Promise.all([
        api.payments.list({ from: period.from, to: period.to }),
        api.payments.deals(),
        api.payments.balances(),
      ]);
      if (requestId !== listRequest.current) return;
      setPayments(paymentResult.payments ?? []);
      setTotals(paymentResult.totals ?? null);
      setBalances(balanceResult.balances ?? null);
      setDeals(dealResult.deals ?? []);
    } catch (err) {
      if (requestId !== listRequest.current) return;
      setError(err instanceof Error ? err.message : 'Chargement des encaissements impossible');
    } finally {
      if (requestId === listRequest.current) setLoading(false);
    }
  }, [period.from, period.to]);

  useEffect(() => { void load(); }, [load]);

  const money = (value: number | null): string => (
    value === null
      ? '—'
      : `${value.toLocaleString('fr-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} EUR HT`
  );
  const verifiedTotal = totals?.verifiedAmount ?? 0;
  const pending = totals?.pendingCount ?? 0;
  const rejected = totals?.rejectedCount ?? 0;
  const reversing = decision?.action === 'reverse';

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
    if (decision.action !== 'verify' && !rejectReason.trim()) {
      setRejectError(
        decision.action === 'reverse'
          ? 'Le motif de contre-passation est obligatoire.'
          : 'Le motif de rejet est obligatoire.',
      );
      return;
    }
    try {
      const result = decision.action === 'verify'
        ? await api.payments.verify(decision.payment.id)
        : decision.action === 'reject'
          ? await api.payments.reject(decision.payment.id, rejectReason.trim())
          : await api.payments.reverse(decision.payment.id, rejectReason.trim());
      await load();
      setDecision(null);
      setRejectReason('');
      setRejectError(null);
      toast(
        decision.action === 'verify'
          ? `Encaissement de ${result.payment.amount.toLocaleString('fr-CH')} EUR vérifié.`
          : decision.action === 'reject'
            ? 'Encaissement rejeté avec son motif ; la ligne reste dans l’historique.'
            : `Contre-passation de ${Math.abs(result.payment.amount).toLocaleString('fr-CH')} EUR enregistrée.`,
        decision.action === 'verify' || decision.action === 'reverse' ? 'success' : 'info',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Décision impossible';
      if (decision.action === 'verify') {
        toast(message, 'error');
        throw err;
      }
      setRejectError(message);
      toast(message, 'error');
    }
  };

  const exportCsv = () => {
    if (loading || payments.length === 0) return;
    const content = buildPaymentsCsv(payments);
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = paymentsCsvFilename(period);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(`${payments.length} encaissement(s) exporté(s) sur la période.`, 'success');
  };

  const selectedDeal = deals.find((item) => String(item.id) === dealId) ?? null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="payment-period-mode" className="text-xs font-medium text-muted-foreground">
              Période comptable
            </label>
            <Select
              id="payment-period-mode"
              className="mt-1 h-9"
              value={periodMode}
              onChange={(event) => setPeriodMode(event.target.value as PaymentPeriodMode)}
            >
              <option value="month">Mois</option>
              <option value="quarter">Trimestre</option>
              <option value="year">Année</option>
              <option value="custom">Personnalisé</option>
            </Select>
          </div>
          {periodMode === 'month' && (
            <div>
              <label htmlFor="payment-period-month" className="text-xs font-medium text-muted-foreground">Mois</label>
              <Input
                id="payment-period-month"
                type="month"
                className="mt-1 h-9"
                value={periodMonth}
                onChange={(event) => setPeriodMonth(event.target.value)}
              />
            </div>
          )}
          {periodMode === 'quarter' && (
            <>
              <div>
                <label htmlFor="payment-period-quarter" className="text-xs font-medium text-muted-foreground">Trimestre</label>
                <Select
                  id="payment-period-quarter"
                  className="mt-1 h-9"
                  value={periodQuarter}
                  onChange={(event) => setPeriodQuarter(event.target.value)}
                >
                  <option value="1">T1</option>
                  <option value="2">T2</option>
                  <option value="3">T3</option>
                  <option value="4">T4</option>
                </Select>
              </div>
              <div>
                <label htmlFor="payment-period-quarter-year" className="text-xs font-medium text-muted-foreground">Année</label>
                <Input
                  id="payment-period-quarter-year"
                  type="number"
                  min="1970"
                  max="9999"
                  className="mt-1 h-9 w-28"
                  value={periodYear}
                  onChange={(event) => setPeriodYear(event.target.value)}
                />
              </div>
            </>
          )}
          {periodMode === 'year' && (
            <div>
              <label htmlFor="payment-period-year" className="text-xs font-medium text-muted-foreground">Année</label>
              <Input
                id="payment-period-year"
                type="number"
                min="1970"
                max="9999"
                className="mt-1 h-9 w-28"
                value={periodYear}
                onChange={(event) => setPeriodYear(event.target.value)}
              />
            </div>
          )}
          {periodMode === 'custom' && (
            <>
              <div>
                <label htmlFor="payment-period-from" className="text-xs font-medium text-muted-foreground">Du</label>
                <Input
                  id="payment-period-from"
                  type="date"
                  className="mt-1 h-9"
                  value={periodCustomFrom}
                  onChange={(event) => setPeriodCustomFrom(event.target.value)}
                />
              </div>
              <div>
                <label htmlFor="payment-period-to" className="text-xs font-medium text-muted-foreground">Au</label>
                <Input
                  id="payment-period-to"
                  type="date"
                  className="mt-1 h-9"
                  value={periodCustomTo}
                  onChange={(event) => setPeriodCustomTo(event.target.value)}
                />
              </div>
            </>
          )}
          <p className="pb-2 text-xs text-muted-foreground">
            Période affichée : <strong className="text-foreground">{period.label}</strong>
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </Button>
          <Button variant="outline" size="sm" onClick={exportCsv} disabled={loading || payments.length === 0}>
            <Download className="mr-1 h-3.5 w-3.5" /> CSV
          </Button>
          <Button size="sm" onClick={() => { setCreateOpen(true); setError(null); }} disabled={deals.length === 0}>
            <Plus className="mr-1 h-3.5 w-3.5" /> Saisir un encaissement
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
        <span>Vérifié sur la période : <strong className="text-foreground">{money(verifiedTotal)}</strong></span>
        <span>En attente : <strong className="text-foreground">{pending}</strong></span>
        <span>Rejeté : <strong className="text-foreground">{rejected}</strong></span>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <Card data-testid="payments-balances">
        <CardHeader>
          <CardTitle>Reste à encaisser</CardTitle>
          <CardDescription>
            Montant signé − encaissements vérifiés, toutes périodes confondues. Les encaissements
            en attente ou rejetés ne réduisent jamais le solde.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          {!balances ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Calcul des soldes…
            </div>
          ) : balances.deals.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">
              Aucune affaire signée. Le reste à encaisser apparaîtra dès qu&apos;une affaire sera signée.
            </p>
          ) : (
            <>
              <table className="w-full min-w-[760px] text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-2.5 font-medium">Affaire</th>
                    <th className="px-4 py-2.5 font-medium">Montant signé</th>
                    <th className="px-4 py-2.5 font-medium">Vérifié</th>
                    <th className="px-4 py-2.5 font-medium">Solde</th>
                    <th className="px-4 py-2.5 font-medium">Trop-perçu</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {balances.deals.map((line) => (
                    <tr key={line.dealId} className="hover:bg-muted/40">
                      <td className="px-4 py-3">
                        <p className="font-medium">Affaire #{line.dealId}</p>
                        <p className="text-xs text-muted-foreground">
                          {line.contactName ?? 'Prospect supprimé'}
                          {line.dealStatus !== 'signe' ? ` · ${line.dealStatus ?? 'affaire supprimée'}` : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 tabular-nums">{money(line.signedAmount)}</td>
                      <td className="px-4 py-3 tabular-nums">{money(line.verifiedAmount)}</td>
                      <td className={`px-4 py-3 tabular-nums ${line.balance !== null && line.balance < 0 ? 'font-medium text-destructive' : ''}`}>
                        {money(line.balance)}
                      </td>
                      <td className="px-4 py-3 tabular-nums">
                        {line.overpaid > 0 ? money(line.overpaid) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t bg-muted/30 font-medium">
                    <td className="px-4 py-3">Total global ({balances.totals.dealCount} affaires)</td>
                    <td className="px-4 py-3 tabular-nums">{money(balances.totals.signedAmount)}</td>
                    <td className="px-4 py-3 tabular-nums">{money(balances.totals.attributedVerifiedAmount)}</td>
                    <td className={`px-4 py-3 tabular-nums ${balances.totals.balance < 0 ? 'text-destructive' : ''}`}>
                      {money(balances.totals.balance)}
                    </td>
                    <td className="px-4 py-3 tabular-nums">{money(balances.totals.overpaid)}</td>
                  </tr>
                </tfoot>
              </table>
              <div className="flex flex-wrap gap-x-6 gap-y-1 border-t bg-muted/20 px-4 py-2 text-xs">
                <span>
                  Reste à encaisser (soldes positifs) :{' '}
                  <strong className="tabular-nums text-foreground">{money(balances.totals.remaining)}</strong>
                </span>
                <span>
                  Trop-perçu cumulé :{' '}
                  <strong className="tabular-nums text-foreground">{money(balances.totals.overpaid)}</strong>
                </span>
                <span className="text-muted-foreground">Solde net : {money(balances.totals.balance)}</span>
              </div>
            </>
          )}
          {(balances?.unattributed.verifiedAmount ?? 0) > 0 && (
            <p className="border-t px-4 py-2 text-xs text-muted-foreground">
              {balances!.unattributed.paymentCount} encaissement(s) vérifié(s) sans affaire
              (affaire supprimée) : {money(balances!.unattributed.verifiedAmount)} — non affectés
              d&apos;office à une autre affaire.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0 overflow-x-auto">
          {loading && payments.length === 0 ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Chargement…
            </div>
          ) : payments.length === 0 ? (
            <EmptyState
              variant="inline"
              title={<>Aucun encaissement sur la période « {period.label} ».</>}
            />
          ) : (
            <table className="w-full min-w-[1080px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">Date</th>
                  <th className="px-4 py-2.5 font-medium">Affaire</th>
                  <th className="px-4 py-2.5 font-medium">Montant</th>
                  <th className="px-4 py-2.5 font-medium">Moyen / référence</th>
                  <th className="px-4 py-2.5 font-medium">État</th>
                  <th className="px-4 py-2.5 font-medium">Motif de rejet</th>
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
                    <td className="px-4 py-3 tabular-nums font-medium">{money(payment.amount)}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {payment.method}{payment.reference ? ` · ${payment.reference}` : ''}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={payment.status === 'verified' ? 'success' : payment.status === 'rejected' ? 'destructive' : 'warning'}>
                        {payment.status === 'verified' ? 'Vérifié' : payment.status === 'rejected' ? 'Rejeté' : 'En attente'}
                      </Badge>
                    </td>
                    <td className="max-w-[220px] px-4 py-3 text-xs">
                      {payment.status === 'rejected'
                        ? (payment.rejectionReason ?? <span className="text-muted-foreground">Non renseigné (historique)</span>)
                        : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        {payment.status === 'pending' ? (
                          <>
                            <Button size="sm" onClick={() => setDecision({ payment, action: 'verify' })}>
                              <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Vérifier
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setRejectReason('');
                                setRejectError(null);
                                setDecision({ payment, action: 'reject' });
                              }}
                            >
                              <XCircle className="mr-1 h-3.5 w-3.5" /> Rejeter
                            </Button>
                          </>
                        ) : (
                          <div className="flex items-center justify-end gap-2">
                            {payment.status === 'verified' && payment.amount > 0 && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setRejectReason('');
                                  setRejectError(null);
                                  setDecision({ payment, action: 'reverse' });
                                }}
                              >
                                <RefreshCw className="mr-1 h-3.5 w-3.5" /> Corriger
                              </Button>
                            )}
                            <span className="text-xs text-muted-foreground">
                              {payment.verifiedAt ? `Décidé le ${formatDateTime(payment.verifiedAt)}` : '—'}
                              {payment.verifiedByName ? ` · ${payment.verifiedByName}` : ''}
                            </span>
                          </div>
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
            <Textarea
              id="payment-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              maxLength={2000}
              rows={2}
              disabled={busy}
              className="mt-1"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={busy}>Annuler</Button>
            <Button type="submit" loading={busy} disabled={deals.length === 0}>{busy ? 'Saisie…' : 'Saisir'}</Button>
          </DialogFooter>
        </form>
      </Dialog>

      <ConfirmDialog
        open={decision?.action === 'verify'}
        title="Vérifier cet encaissement ?"
        description={decision
          ? `${money(decision.payment.amount)} — ${decision.payment.contactName ?? 'prospect supprimé'}. Il comptera comme CA encaissé vérifié. Aucune commission n’est calculée.`
          : undefined}
        confirmLabel="Vérifier"
        onClose={() => setDecision(null)}
        onConfirm={decide}
      />

      <Dialog
        open={decision?.action === 'reject' || decision?.action === 'reverse'}
        onClose={() => {
          setDecision(null);
          setRejectReason('');
          setRejectError(null);
        }}
      >
        <DialogHeader>
          <DialogTitle>{reversing ? 'Contre-passer cet encaissement' : 'Rejeter cet encaissement'}</DialogTitle>
        </DialogHeader>
        {(decision?.action === 'reject' || decision?.action === 'reverse') && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void decide();
            }}
            className="space-y-4"
          >
            <p className="text-sm text-muted-foreground">
              {money(decision.payment.amount)} — {decision.payment.contactName ?? 'prospect supprimé'}.
              {reversing
                ? ' Une ligne négative vérifiée sera créée ; la ligne d’origine reste intacte et auditée.'
                : ' La ligne restera dans l’historique ; le motif est conservé et audité.'}
            </p>
            <div>
              <label htmlFor="payment-decision-reason" className="text-sm font-medium">
                {reversing ? 'Motif de la contre-passation *' : 'Motif du rejet *'}
              </label>
              <Textarea
                id="payment-decision-reason"
                value={rejectReason}
                onChange={(event) => {
                  setRejectReason(event.target.value);
                  if (rejectError) setRejectError(null);
                }}
                maxLength={500}
                rows={3}
                required
                autoFocus
                className="mt-1"
                placeholder={
                  reversing
                    ? 'Ex. : montant saisi deux fois, virement annulé, erreur de référence…'
                    : 'Ex. : référence introuvable, montant erroné, doublon…'
                }
              />
              <p className="mt-1 text-xs text-muted-foreground">{rejectReason.length}/500</p>
              {rejectError && (
                <p role="alert" className="mt-1 text-sm text-destructive">
                  {rejectError}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDecision(null);
                  setRejectReason('');
                  setRejectError(null);
                }}
              >
                Annuler
              </Button>
              <Button
                type="submit"
                variant={reversing ? 'default' : 'destructive'}
                disabled={!rejectReason.trim()}
              >
                {reversing ? 'Contre-passer' : 'Rejeter'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </Dialog>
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
