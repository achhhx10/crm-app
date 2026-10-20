import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3, Database, Download, Merge, Shield, Target, Trash2, TrendingUp, Undo2,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { useToast } from '../components/ui/toast';
import { api, type AdminCampaignConversion, type AdminConversionReport } from '../lib/api';
import { STAGES } from '../lib/utils';

/**
 * Pilotage & qualité (cahier des charges §4 A-P0-5/A-P1-7/8/9, P4).
 * Onglets : Qualité (doublons + fusion) · Objectifs · Prévisionnel · Conformité.
 */

type Tab = 'qualite' | 'objectifs' | 'previsionnel' | 'conversion' | 'conformite';

const TABS: Array<{ id: Tab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'qualite', label: 'Qualité des données', icon: Database },
  { id: 'objectifs', label: 'Objectifs', icon: Target },
  { id: 'previsionnel', label: 'Prévisionnel', icon: TrendingUp },
  { id: 'conversion', label: 'Conversion', icon: TrendingUp },
  { id: 'conformite', label: 'Conformité', icon: Shield },
];

export function AdminPilotagePage() {
  const user = JSON.parse(localStorage.getItem('crm_user') || '{}');
  const [tab, setTab] = useState<Tab>('qualite');

  if (user.role !== 'admin') {
    return (
      <div className="flex h-64 items-center justify-center">
        <p className="text-muted-foreground">Accès réservé aux administrateurs.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="px-1">
        <h1 className="text-2xl font-bold">Pilotage & qualité</h1>
        <p className="text-sm text-muted-foreground">
          Propreté de la base, objectifs, prévisionnel et preuves de conformité.
        </p>
      </div>

      <div role="tablist" aria-label="Sections de pilotage" className="flex flex-wrap gap-2">
        {TABS.map((t) => (
          <Button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            variant={tab === t.id ? 'default' : 'outline'}
            size="sm"
            onClick={() => setTab(t.id)}
          >
            <t.icon className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t.label}
          </Button>
        ))}
      </div>

      {tab === 'qualite' && <QualityTab />}
      {tab === 'objectifs' && <TargetsTab />}
      {tab === 'previsionnel' && <ForecastTab />}
      {tab === 'conversion' && <ConversionTab />}
      {tab === 'conformite' && <ComplianceTab />}
    </div>
  );
}

type Quality = Awaited<ReturnType<typeof api.dataQuality>>;

function QualityTab() {
  const [data, setData] = useState<Quality | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setData(await api.dataQuality()); } catch { /* on garde l'état */ }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const merge = async (contactId: number, survivorId: number) => {
    setBusy(true);
    try { await api.mergeContact(contactId, survivorId); await load(); } finally { setBusy(false); }
  };

  if (!data) return <p className="text-sm text-muted-foreground">Analyse en cours…</p>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Groupes de doublons" value={data.duplicates.total} icon={Database} />
        <Stat label="Sans téléphone" value={data.missing.phone} />
        <Stat label="Sans langue déterminée" value={data.undeterminedLanguage} />
        <Stat label="Notes de +30 jours" value={data.staleNotes} />
      </div>
      <p className="text-xs text-muted-foreground">
        Doublons par téléphone {data.duplicates.byKind.phone} · email {data.duplicates.byKind.email} ·
        {' '}placeId {data.duplicates.byKind.placeId} · nom+ville {data.duplicates.byKind.name} ·
        {' '}non assignés {data.missing.unassigned}
      </p>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Merge className="h-4 w-4 text-primary" aria-hidden="true" />
            Doublons détectés
          </CardTitle>
          <CardDescription>
            La fusion garde le survivant (id conservé : deals, appels et notes restent rattachés) et archive le doublon — rien n&apos;est détruit.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.duplicates.groups.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucun doublon détecté. La base est propre.</p>
          ) : (
            <ul className="divide-y">
              {data.duplicates.groups.map((g) => (
                <li key={`${g.key}-${g.ids.join('-')}`} className="flex flex-wrap items-center gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{g.sample}</p>
                    <p className="truncate text-xs text-muted-foreground">{g.key} · {g.count} occurrences · ids {g.ids.join(', ')}</p>
                  </div>
                  <Select
                    className="w-auto"
                    aria-label={`Survivant pour ${g.sample}`}
                    defaultValue={String(g.ids[0])}
                    onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
                      const survivor = Number(e.target.value);
                      const others = g.ids.filter((id) => id !== survivor);
                      // Une fusion à la fois : l'admin choisit le suivant après.
                      if (others.length > 0) void merge(others[0], survivor);
                    }}
                  >
                    {g.ids.map((id) => <option key={id} value={id}>Garder #{id}</option>)}
                  </Select>
                </li>
              ))}
            </ul>
          )}
          <Button variant="ghost" size="sm" className="mt-3" onClick={() => void load()} disabled={busy}>
            {busy ? 'Fusion…' : 'Ré-analyser'}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

function Stat({ label, value, icon: Icon }: { label: string; value: number; icon?: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
        {label}
      </div>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function TargetsTab() {
  const [board, setBoard] = useState<Awaited<ReturnType<typeof api.targetsBoard>> | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState({ calls: 0, rdv: 0, deals: 0, revenue: 0 });

  const load = useCallback(async () => { try { setBoard(await api.targetsBoard()); } catch { /* ignore */ } }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async (userId: number) => {
    try {
      await api.setTarget(userId, board!.periodStart, draft);
      setEditing(null);
      await load();
    } catch { /* ignore */ }
  };

  if (!board) return <p className="text-sm text-muted-foreground">Chargement…</p>;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Target className="h-4 w-4 text-primary" aria-hidden="true" />
          Objectifs du mois ({board.periodStart})
        </CardTitle>
        <CardDescription>Écart calculé en direct ; sous 70 % en fin de mois = alerte à J-7.</CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-6 py-2 font-medium">Commercial</th>
                <th className="px-3 py-2 text-right font-medium">Appels</th>
                <th className="px-3 py-2 text-right font-medium">RDV</th>
                <th className="px-3 py-2 text-right font-medium">Contrats</th>
                <th className="px-3 py-2 text-right font-medium">CA</th>
                <th className="px-6 py-2 text-right font-medium">Écart</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {board.rows.map((r) => (
                <tr key={r.userId}>
                  <td className="px-6 py-2.5 font-medium">{r.name}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.calls} / {r.target?.calls ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.rdv} / {r.target?.rdv ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.deals} / {r.target?.deals ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{r.progress.revenue.toLocaleString('fr-CH')} / {r.target?.revenue ?? '—'}</td>
                  <td className="px-6 py-2.5 text-right">
                    {editing === r.userId ? (
                      <div className="flex items-center justify-end gap-1">
                        {(['calls', 'rdv', 'deals', 'revenue'] as const).map((k) => (
                          <Input
                            key={k}
                            className="h-8 w-16 text-right"
                            type="number"
                            aria-label={`${k} pour ${r.name}`}
                            value={draft[k]}
                            onChange={(e) => setDraft((d) => ({ ...d, [k]: Number(e.target.value) }))}
                          />
                        ))}
                        <Button size="sm" onClick={() => void save(r.userId)}>OK</Button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="inline-flex items-center gap-2 underline-offset-2 hover:underline"
                        onClick={() => {
                          setEditing(r.userId);
                          setDraft({
                            calls: r.target?.calls ?? 0,
                            rdv: r.target?.rdv ?? 0,
                            deals: r.target?.deals ?? 0,
                            revenue: r.target?.revenue ?? 0,
                          });
                        }}
                      >
                        {r.gapPercent == null ? <Badge variant="outline">définir</Badge> : (
                          <Badge variant={r.gapPercent >= 70 ? 'default' : 'secondary'}>{r.gapPercent} %</Badge>
                        )}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

function ForecastTab() {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.forecast>> | null>(null);

  const load = useCallback(async () => { try { setData(await api.forecast()); } catch { /* ignore */ } }, []);
  useEffect(() => { void load(); }, [load]);

  const updateProb = async (stage: string, probability: number) => {
    try { await api.setProbabilities([{ stage, probability }]); await load(); } catch { /* ignore */ }
  };

  if (!data) return <p className="text-sm text-muted-foreground">Calcul en cours…</p>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Stat label="Scénario bas (60 %)" value={data.totals.scenarios.low} />
        <Stat label="Scénario central" value={data.totals.scenarios.central} />
        <Stat label="Scénario haut (140 %)" value={data.totals.scenarios.high} />
      </div>
      <p className="text-xs text-muted-foreground">
        {data.totals.openDeals} devis en cours, {data.totals.openAmount.toLocaleString('fr-CH')} CHF pondérés par la probabilité du stage.
      </p>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BarChart3 className="h-4 w-4 text-primary" aria-hidden="true" />
              Par étape
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <table className="w-full text-sm">
              <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-6 py-2 font-medium">Étape</th>
                  <th className="px-3 py-2 text-right font-medium">Devis</th>
                  <th className="px-3 py-2 text-right font-medium">Montant</th>
                  <th className="px-6 py-2 text-right font-medium">Pondéré</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.byStage.map((s) => (
                  <tr key={s.stage}>
                    <td className="px-6 py-2">{STAGES[s.stage]?.label ?? s.stage}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{s.count}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{s.amount.toLocaleString('fr-CH')}</td>
                    <td className="px-6 py-2 text-right tabular-nums">{s.weighted.toLocaleString('fr-CH')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Probabilités par étape</CardTitle>
            <CardDescription>Ajustables : le prévisionnel suit vos estimations.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.probabilities.map((p) => (
              <div key={p.stage} className="flex items-center gap-3">
                <span className="w-40 text-sm">{STAGES[p.stage]?.label ?? p.stage}</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(p.probability * 100)}
                  className="flex-1 accent-primary"
                  aria-label={`Probabilité ${p.stage}`}
                  onChange={(e) => void updateProb(p.stage, Number(e.target.value) / 100)}
                />
                <span className="w-12 text-right text-sm tabular-nums">{Math.round(p.probability * 100)} %</span>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Par commercial</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-6 py-2 font-medium">Commercial</th>
                <th className="px-3 py-2 text-right font-medium">Devis</th>
                <th className="px-3 py-2 text-right font-medium">Montant</th>
                <th className="px-6 py-2 text-right font-medium">Pondéré</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {data.byRep.map((r) => (
                <tr key={r.userId}>
                  <td className="px-6 py-2">{r.name}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.deals}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.amount.toLocaleString('fr-CH')}</td>
                  <td className="px-6 py-2 text-right tabular-nums font-medium">{r.weighted.toLocaleString('fr-CH')}</td>
                </tr>
              ))}
              {data.byRep.length === 0 && (
                <tr><td colSpan={4} className="px-6 py-6 text-center text-muted-foreground">Aucun devis en cours.</td></tr>
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Conversion par campagne (P3.1)
 * ------------------------------------------------------------------ */

export type ConversionPreset = 'month' | '30d' | 'quarter';

export const CONVERSION_PRESETS: Array<{ id: ConversionPreset; label: string }> = [
  { id: 'month', label: 'Mois courant' },
  { id: '30d', label: '30 derniers jours' },
  { id: 'quarter', label: 'Trimestre' },
];

function isoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Bornes envoyées à l'API pour chaque preset. Calculées en dates LOCALES
 * (`yyyy-mm-dd`) : le serveur interprète un jour, jamais un instant UTC, donc
 * « mois courant » ne commence pas le 30 du mois précédent en Suisse.
 */
export function conversionRange(preset: ConversionPreset, now = new Date()): { from: string; to: string } {
  if (preset === '30d') {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    return { from: isoDate(from), to: isoDate(now) };
  }
  if (preset === 'quarter') {
    const quarterStartMonth = Math.floor(now.getMonth() / 3) * 3;
    return {
      from: isoDate(new Date(now.getFullYear(), quarterStartMonth, 1)),
      to: isoDate(now),
    };
  }
  return {
    from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)),
    to: isoDate(now),
  };
}

const RATE_FORMAT = new Intl.NumberFormat('fr-CH', {
  style: 'percent',
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

export function formatConversionRate(rate: number): string {
  return RATE_FORMAT.format(Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0);
}

export function formatChf(amount: number): string {
  return `${Math.round(Number.isFinite(amount) ? amount : 0).toLocaleString('fr-CH')} CHF`;
}

/**
 * Meilleure campagne et goulot — uniquement parmi les campagnes qui ont reçu
 * des appels. Une campagne sans appel n'a pas « 0 % de conversion » : elle n'a
 * simplement pas encore de mesure, et la désigner goulot serait faux.
 */
export function conversionHighlights(campaigns: AdminCampaignConversion[]): {
  best: AdminCampaignConversion | null;
  bottleneck: AdminCampaignConversion | null;
} {
  const measured = campaigns.filter((campaign) => campaign.calls > 0);
  if (measured.length === 0) return { best: null, bottleneck: null };
  const best = measured.reduce((a, b) => (b.conversion > a.conversion ? b : a));
  const bottleneck = measured.reduce((a, b) => (b.callToRdv < a.callToRdv ? b : a));
  return { best, bottleneck };
}

function periodCaption(period: { from: string; to: string }): string {
  // Le serveur renvoie des dates calendaires `YYYY-MM-DD`. On les formate sans
  // `new Date` : une date seule y serait interprétée en UTC et pourrait
  // reculer d'un jour à l'ouest de Greenwich.
  const day = (value: string) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
  };
  return `${day(period.from)} → ${day(period.to)}`;
}

export function ConversionReportView({
  report,
  preset,
  onPresetChange,
}: {
  report: AdminConversionReport;
  preset: ConversionPreset;
  onPresetChange: (preset: ConversionPreset) => void;
}) {
  const { totals, campaigns } = report;
  const highlights = conversionHighlights(campaigns);

  return (
    <div className="space-y-4" data-testid="conversion-tab">
      <div className="flex flex-wrap items-center gap-2">
        {CONVERSION_PRESETS.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={preset === option.id ? 'default' : 'outline'}
            aria-pressed={preset === option.id}
            onClick={() => onPresetChange(option.id)}
          >
            {option.label}
          </Button>
        ))}
        <span className="text-xs text-muted-foreground">{periodCaption(report.period)}</span>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
        <SummaryCard label="Leads" value={totals.leads.toLocaleString('fr-CH')} />
        <SummaryCard label="Appels" value={totals.calls.toLocaleString('fr-CH')} />
        <SummaryCard label="RDV" value={totals.rdv.toLocaleString('fr-CH')} />
        <SummaryCard label="Contrats" value={totals.deals.toLocaleString('fr-CH')} />
        <SummaryCard label="CA signé" value={formatChf(totals.revenue)} />
        <SummaryCard label="Appel → RDV" value={formatConversionRate(totals.callToRdv)} />
        <SummaryCard label="RDV → contrat" value={formatConversionRate(totals.rdvToDeal)} />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">Meilleure conversion (contrats / appels)</p>
          {highlights.best ? (
            <p className="mt-1 text-sm font-medium">
              {highlights.best.name}
              <span className="ml-2 text-success">{formatConversionRate(highlights.best.conversion)}</span>
            </p>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">Aucune campagne avec appels sur la période.</p>
          )}
        </div>
        <div className="rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">Goulot (appel → RDV le plus faible)</p>
          {highlights.bottleneck ? (
            <p className="mt-1 text-sm font-medium">
              {highlights.bottleneck.name}
              <span className="ml-2 text-destructive">{formatConversionRate(highlights.bottleneck.callToRdv)}</span>
            </p>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">Aucune campagne avec appels sur la période.</p>
          )}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
            Performance par campagne
          </CardTitle>
          <CardDescription>
            Leads = fiches de la campagne · Décrochés = appels hors non-réponse, messagerie et numéro invalide.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Campagne</th>
                  <th className="px-2 py-2 text-right font-medium">Leads</th>
                  <th className="px-2 py-2 text-right font-medium">Appels</th>
                  <th className="px-2 py-2 text-right font-medium">Décrochés</th>
                  <th className="px-2 py-2 text-right font-medium">RDV</th>
                  <th className="px-2 py-2 text-right font-medium">Contrats</th>
                  <th className="px-2 py-2 text-right font-medium">CA</th>
                  <th className="px-2 py-2 text-right font-medium">Durée moy.</th>
                  <th className="px-2 py-2 text-right font-medium">Appel→RDV</th>
                  <th className="px-2 py-2 text-right font-medium">RDV→deal</th>
                  <th className="px-4 py-2 text-right font-medium">Conversion</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {campaigns.map((campaign) => (
                  <tr key={campaign.id}>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{campaign.name}</span>
                        <Badge variant="outline">{campaign.status}</Badge>
                      </div>
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.leads}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.calls}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.connected}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.rdv}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{campaign.deals}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{formatChf(campaign.revenue)}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">
                      {campaign.avgDurationSeconds > 0 ? `${Math.round(campaign.avgDurationSeconds / 60)} min` : '—'}
                    </td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{formatConversionRate(campaign.callToRdv)}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{formatConversionRate(campaign.rdvToDeal)}</td>
                    <td className="px-4 py-2.5 text-right font-medium tabular-nums">{formatConversionRate(campaign.conversion)}</td>
                  </tr>
                ))}
                {campaigns.length === 0 && (
                  <tr>
                    <td colSpan={11} className="px-4 py-6 text-center text-muted-foreground">
                      Aucune campagne pour l&apos;instant.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function ConversionTab() {
  const [preset, setPreset] = useState<ConversionPreset>('month');
  const [report, setReport] = useState<AdminConversionReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await api.adminConversionCampaigns(conversionRange(preset)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur inconnue');
    } finally {
      setLoading(false);
    }
  }, [preset]);

  useEffect(() => { void load(); }, [load]);

  if (loading && !report) return <p className="text-sm text-muted-foreground">Calcul de la conversion…</p>;
  if (error && !report) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!report) return null;

  return <ConversionReportView report={report} preset={preset} onPresetChange={setPreset} />;
}

function ComplianceTab() {
  const [preview, setPreview] = useState<{ events: number; audit: number; eventsDays: number; auditDays: number } | null>(null);
  const [auditRows, setAuditRows] = useState<Awaited<ReturnType<typeof api.auditLog>>['audit']>([]);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const [exporting, setExporting] = useState<'optouts' | 'audit' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [pv, au] = await Promise.all([api.retentionPreview(), api.auditLog()]);
      setPreview(pv);
      setAuditRows(au.audit || []);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const purge = async () => {
    if (!window.confirm('Supprimer définitivement les enregistrements au-delà de la politique de rétention ?')) return;
    setBusy(true);
    try { await api.retentionPurge({ confirm: true }); await load(); } finally { setBusy(false); }
  };

  // window.open() n'envoie pas l'en-tête Authorization : on passe par le client API (jeton + VITE_API_URL).
  const runExport = async (kind: 'optouts' | 'audit') => {
    const label = kind === 'optouts' ? 'Export des opt-outs' : 'Export de l\'audit';
    setExporting(kind);
    setExportError(null);
    try {
      const { filename } = kind === 'optouts'
        ? await api.exportOptoutsCsv()
        : await api.exportAuditCsv();
      toast(`${label} téléchargé (${filename})`, 'success');
    } catch (err) {
      const msg = err instanceof TypeError
        ? 'Connexion à l\'API impossible. Vérifiez votre accès réseau.'
        : `${label} impossible : ${err instanceof Error ? err.message : 'erreur inconnue'}`;
      setExportError(msg);
      toast(msg, 'error');
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Download className="h-4 w-4 text-primary" aria-hidden="true" />
              Preuves d&apos;opt-out (LOPD)
            </CardTitle>
            <CardDescription>Export CSV : motif et date pour chaque prospect ayant refusé le contact.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => void runExport('optouts')}
              disabled={exporting !== null}
              aria-busy={exporting === 'optouts'}
            >
              <Download className="mr-2 h-4 w-4" aria-hidden="true" />
              {exporting === 'optouts' ? 'Export…' : 'Opt-outs.csv'}
            </Button>
            <Button
              variant="outline"
              onClick={() => void runExport('audit')}
              disabled={exporting !== null}
              aria-busy={exporting === 'audit'}
            >
              <Download className="mr-2 h-4 w-4" aria-hidden="true" />
              {exporting === 'audit' ? 'Export…' : 'Audit.csv'}
            </Button>
            {exportError && (
              <p role="alert" className="w-full text-sm text-destructive">{exportError}</p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Trash2 className="h-4 w-4 text-primary" aria-hidden="true" />
              Politique de rétention
            </CardTitle>
            <CardDescription>Événements {preview?.eventsDays ?? 90} j · audit {preview?.auditDays ?? 365} j.</CardDescription>
          </CardHeader>
          <CardContent>
            {preview && (
              <p className="mb-3 text-sm text-muted-foreground">
                {preview.events} événements et {preview.audit} entrées d&apos;audit dépasseraient la période.
              </p>
            )}
            <Button variant="outline" onClick={() => void purge()} disabled={busy || !preview || (preview.events + preview.audit === 0)}>
              {busy ? 'Purge…' : 'Purger maintenant'}
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Journal d&apos;audit (100 dernières entrées)</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {auditRows.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">Aucune entrée pour l&apos;instant.</p>
          ) : (
            <ul className="max-h-96 divide-y overflow-y-auto text-sm">
              {auditRows.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-2 px-6 py-2">
                  <span className="tabular-nums text-xs text-muted-foreground">
                    {new Date(a.createdAt).toLocaleString('fr-CH')}
                  </span>
                  <Badge variant="secondary">{a.action}</Badge>
                  <span className="text-muted-foreground">{a.entity}{a.entityId ? ` #${a.entityId}` : ''}</span>
                  {a.actorName && <span className="ml-auto text-xs text-muted-foreground">par {a.actorName}</span>}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export { Merge, Undo2 };