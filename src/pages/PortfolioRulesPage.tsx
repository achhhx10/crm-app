import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarOff, CheckCircle2, ClipboardList, Info, ShieldCheck, XCircle } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { PageHeader } from '../components/ui/page-header';
import { Textarea } from '../components/ui/textarea';
import { PortfolioCard } from '../components/portfolio/PortfolioCard';
import { useAuth } from '../lib/auth';
import { api, userFacingErrorMessage, type LeaveRequestView } from '../lib/api';
import { RulesQuiz } from '../components/onboarding/RulesQuiz';

const STATUS_LABELS: Record<LeaveRequestView['status'], string> = {
  pending: 'En attente',
  approved: 'Validé',
  refused: 'Refusé',
  cancelled: 'Annulé',
};

function formatDate(value: string): string {
  return new Date(`${value}T00:00:00`).toLocaleDateString('fr-CH', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
}

/**
 * RÈGLES DE PORTEFEUILLE — écran de référence, accessible à tous les rôles.
 *
 * L'agent y lit le contrat qui s'applique à son lot et gère ses congés. Le
 * manager et l'admin y tranchent les demandes de leur périmètre. La page est
 * volontairement statique côté règles : ce qui change (lot, compteurs) est
 * déjà sur « Ma journée ».
 */
export function PortfolioRulesPage() {
  const { user } = useAuth();
  const role = user?.role ?? 'agent';
  const isManager = role === 'manager';
  const isAdmin = role === 'admin';

  const [leaves, setLeaves] = useState<LeaveRequestView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const payload = await api.portfolio.leaves.list();
      setLeaves(payload.leaves);
      setError('');
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Impossible de charger les congés.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const submitLeave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!startDate || !endDate) {
      setError('Indiquez les deux dates.');
      return;
    }
    if (endDate < startDate) {
      setError('La date de fin doit suivre la date de début.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.portfolio.leaves.create({ startDate, endDate, reason: reason.trim() || undefined });
      setStartDate('');
      setEndDate('');
      setReason('');
      setNotice('Demande envoyée. Ton manager ou l’admin la validera.');
      await load();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'La demande n’a pas pu être envoyée.'));
    } finally {
      setBusy(false);
    }
  };

  const decide = async (id: number, decision: 'approved' | 'refused') => {
    try {
      await api.portfolio.leaves.decide(id, decision);
      await load();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'La décision n’a pas pu être enregistrée.'));
    }
  };

  const cancel = async (id: number) => {
    try {
      await api.portfolio.leaves.cancel(id);
      await load();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'L’annulation a échoué.'));
    }
  };

  const pending = leaves.filter((leave) => leave.status === 'pending');
  const mine = leaves.filter((leave) => leave.userId === user?.id);
  const others = pending.filter((leave) => leave.userId !== user?.id);

  return (
    <div className="space-y-6 pb-24 md:pb-0">
      <PageHeader
        title="Règles de portefeuille"
        icon={ShieldCheck}
        subtitle="Ce qui s’applique à ton lot : échéance, couverture, rythme et congés."
      />

      {error && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success">
          {notice}
        </p>
      )}

      {!isAdmin && <PortfolioCard />}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <ClipboardList className="h-4 w-4 text-primary" aria-hidden="true" />
            Les six règles
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Un lot est un ensemble de fiches daté. Pas de plafond : c’est l’échéance qui protège la file.
            Une fiche est <strong>travaillée</strong> dès qu’un appel est enregistré avec un résultat, ou
            qu’elle est signée ou perdue. Les numéros invalides ne comptent pas contre toi.
          </p>
          <ul className="space-y-2">
            <li><strong>R1 · Activation.</strong> 100 appels dans les 7 jours suivant ta certification. Sinon, le lot retourne à la file.</li>
            <li><strong>R2 · Rythme.</strong> 100 appels par semaine minimum (300 conseillés), et pas plus de 5 jours ouvrés sans session. Seules les fiches non travaillées reviennent à la file.</li>
            <li><strong>R3 · Échéance.</strong> À 30 jours, il faut 80 % de couverture. Le reliquat non travaillé retourne à la file ; ce que tu as appelé reste à toi.</li>
            <li><strong>R4 · Absence.</strong> Sans connexion pendant 7 jours hors congé validé : gel à 5 jours, retour des fiches non travaillées à 7 jours.</li>
            <li><strong>R5 · Départ.</strong> Un compte désactivé rend tout son portefeuille à la file. L’historique reste.</li>
            <li><strong>R6 · Qualité.</strong> Un taux de RDV faible déclenche du coaching, jamais un retrait de portefeuille.</li>
          </ul>
          <p className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            Rien n’est repris sans préavis : un avertissement part 2 jours avant toute désassignation.
            Les fiches déjà appelées restent dans ton portefeuille.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <CalendarOff className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes congés
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={submitLeave} className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">
              <span className="font-medium">Du</span>
              <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="mt-1" required />
            </label>
            <label className="text-sm">
              <span className="font-medium">Au</span>
              <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="mt-1" required />
            </label>
            <label className="text-sm sm:col-span-2">
              <span className="font-medium">Motif <span className="font-normal text-muted-foreground">(facultatif)</span></span>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} className="mt-1" />
            </label>
            <div className="sm:col-span-2">
              <Button type="submit" loading={busy}>Demander un congé</Button>
              <p className="mt-2 text-xs text-muted-foreground">
                Pendant un congé validé, tes compteurs sont gelés et l’échéance de ton lot est repoussée d’autant.
              </p>
            </div>
          </form>

          {loading ? (
            <p className="text-sm text-muted-foreground">Chargement…</p>
          ) : mine.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucune demande pour le moment.</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {mine.map((leave) => (
                <li key={leave.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                  <span className="font-medium">{formatDate(leave.startDate)} → {formatDate(leave.endDate)}</span>
                  <Badge
                    variant={
                      leave.status === 'approved'
                        ? 'success'
                        : leave.status === 'refused'
                          ? 'destructive'
                          : leave.status === 'cancelled'
                            ? 'outline'
                            : 'warning'
                    }
                  >
                    {STATUS_LABELS[leave.status]}
                  </Badge>
                  {leave.reason && <span className="text-muted-foreground">{leave.reason}</span>}
                  {leave.status === 'pending' && (
                    <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void cancel(leave.id)}>
                      Annuler
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {(isManager || isAdmin) && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              Demandes à traiter {pending.length > 0 && <Badge variant="warning" className="ml-2">{pending.length}</Badge>}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {others.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucune demande en attente dans ton périmètre.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {others.map((leave) => (
                  <li key={leave.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                    <div className="min-w-[180px]">
                      <p className="font-medium">{leave.userName ?? `Utilisateur #${leave.userId}`}</p>
                      <p className="text-xs text-muted-foreground">
                        {formatDate(leave.startDate)} → {formatDate(leave.endDate)}
                        {leave.reason ? ` · ${leave.reason}` : ''}
                      </p>
                    </div>
                    <div className="ml-auto flex gap-2">
                      <Button size="sm" onClick={() => void decide(leave.id, 'approved')}>
                        <CheckCircle2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Valider
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => void decide(leave.id, 'refused')}>
                        <XCircle className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Refuser
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      <RulesQuiz />

      <p className="text-xs text-muted-foreground">
        Besoin de revoir ton lot ou tes chiffres ? <Link to="/today" className="underline">Retour à Ma journée</Link>.
      </p>
    </div>
  );
}
