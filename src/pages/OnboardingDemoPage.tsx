import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Clock3, PhoneCall, Play, ShieldCheck } from 'lucide-react';
import { api, type OnboardingDemoLeadView } from '../lib/api';
import { useOnboarding } from '../components/onboarding/context';
import { onboardingStep } from '../lib/onboardingSteps';

/**
 * POSTE D'APPRENTISSAGE — bac à sable de la prise en main.
 *
 * Mêmes zones que le poste réel (fiche, script, compte rendu), mais aucun
 * appel, aucune session, aucune statistique. Le compte rendu est enregistré
 * côté serveur dans le journal de prise en main, jamais sur un contact réel.
 *
 * C'est cette page que les étapes 4 et 5 de la visite utilisent pour faire
 * pratiquer le geste complet sans attendre une attribution de prospects.
 */

const DISPOSITIONS = [
  { key: 'interesse', label: 'Intéressé' },
  { key: 'rdv', label: 'RDV obtenu' },
  { key: 'rappeler', label: 'À rappeler' },
  { key: 'pas_interesse', label: 'Pas intéressé' },
] as const;

type Phase = 'idle' | 'calling' | 'wrapup' | 'saved';

export function OnboardingDemoPage() {
  const { state, refresh } = useOnboarding();
  const [leads, setLeads] = useState<OnboardingDemoLeadView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [seconds, setSeconds] = useState(0);
  const [disposition, setDisposition] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [nextStepAt, setNextStepAt] = useState(() => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return tomorrow.toISOString().slice(0, 10);
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.onboarding
      .demoLeads()
      .then(({ leads: rows }) => {
        if (cancelled) return;
        setLeads(rows);
        setSelectedId((current) => current ?? rows[0]?.id ?? null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Démonstration indisponible');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (phase !== 'calling') return;
    const timer = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [phase]);

  const selected = useMemo(
    () => leads.find((lead) => lead.id === selectedId) ?? null,
    [leads, selectedId],
  );

  const startCall = useCallback(() => {
    setSeconds(0);
    setPhase('calling');
  }, []);

  const endCall = useCallback(() => setPhase('wrapup'), []);

  const save = useCallback(async () => {
    if (!selected || !disposition || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.onboarding.demoReport({
        leadId: selected.id,
        disposition,
        note: note.trim() || undefined,
        nextStepAt: nextStepAt || undefined,
      });
      await refresh();
      setPhase('saved');
      window.dispatchEvent(new CustomEvent('onboarding:event', { detail: { key: 'demo-report-saved' } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Compte rendu non enregistré');
    } finally {
      setSaving(false);
    }
  }, [selected, disposition, saving, note, nextStepAt, refresh]);

  const nextStep = state ? onboardingStep(state.currentStep) : null;
  const completed = state?.status === 'completed';

  return (
    <div className="mx-auto max-w-7xl space-y-4 pb-24 md:pb-0">
      <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-primary">
            Mode démonstration
          </p>
          <span className="rounded-full border border-primary/30 bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
            Aucun appel réel · aucune statistique · aucune fiche réelle modifiée
          </span>
        </div>
        <h1 className="mt-2 font-display text-xl font-semibold tracking-[-0.02em]">
          Le poste d’appel, sans risque
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Même disposition que le poste réel : la fiche à gauche, le script au centre, le compte
          rendu à droite. Faites l’appel de démonstration, terminez-le, puis enregistrez le compte
          rendu.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_24rem]" data-tour="demo-workspace">
        {/* FICHE */}
        <section className="space-y-3" aria-labelledby="demo-lead-title" data-tour="demo-lead">
          <div className="rounded-lg border border-border bg-card p-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              1 · Fiche
            </p>
            <h2 id="demo-lead-title" className="mt-1 text-base font-semibold">
              {selected?.businessName ?? 'Chargement…'}
            </h2>
            {selected && (
              <div className="mt-2 space-y-1 text-sm text-muted-foreground">
                <p>{selected.contactName}</p>
                <p className="text-primary">{selected.phone}</p>
                <p>{selected.city} · Étape : identifié</p>
              </div>
            )}

            <div className="mt-4 flex flex-wrap gap-2">
              {leads.map((lead) => (
                <button
                  key={lead.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(lead.id);
                    setPhase('idle');
                    setSeconds(0);
                  }}
                  disabled={phase === 'calling'}
                  className={`inline-flex min-h-8 items-center rounded-md border px-2.5 text-xs ${
                    lead.id === selectedId
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border text-muted-foreground hover:bg-accent'
                  }`}
                >
                  {lead.businessName}
                </button>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {phase === 'idle' && (
                <button
                  type="button"
                  data-tour="demo-start"
                  onClick={startCall}
                  disabled={!selected}
                  className="inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  <PhoneCall className="h-4 w-4" aria-hidden="true" />
                  Démarrer l’appel de démonstration
                </button>
              )}
              {phase === 'calling' && (
                <>
                  <span className="inline-flex min-h-10 items-center gap-2 rounded-md border border-primary/40 bg-primary/10 px-3 text-sm font-semibold tabular-nums">
                    <Clock3 className="h-4 w-4 text-primary" aria-hidden="true" />
                    {String(Math.floor(seconds / 60)).padStart(2, '0')}:
                    {String(seconds % 60).padStart(2, '0')}
                  </span>
                  <button
                    type="button"
                    onClick={endCall}
                    className="inline-flex min-h-10 items-center gap-2 rounded-md bg-foreground px-4 text-sm font-semibold text-background hover:opacity-90"
                  >
                    Terminer l’appel
                  </button>
                </>
              )}
              {phase === 'wrapup' && (
                <button
                  type="button"
                  onClick={() => {
                    setPhase('idle');
                    setSeconds(0);
                  }}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs hover:bg-accent"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Refaire l’appel
                </button>
              )}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Le chrono est simulé. Aucun numéro n’est composé, aucune session n’est créée.
            </p>
          </div>
        </section>

        {/* SCRIPT */}
        <section className="space-y-3" aria-labelledby="demo-script-title" data-tour="demo-script">
          <div className="rounded-lg border border-border bg-card p-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              2 · Script & objections
            </p>
            <h2 id="demo-script-title" className="mt-1 text-sm font-semibold">
              Ouverture
            </h2>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">
              « Bonjour, je suis [prénom] d’Aigency. Je vous appelle au sujet de votre présence en
              ligne. Avez-vous deux minutes ? »
            </p>
            <h3 className="mt-3 text-sm font-semibold">Objections courantes</h3>
            <ul className="mt-1 space-y-1.5 text-sm text-muted-foreground">
              <li>« Je n’ai pas le temps » → « Je comprends, deux minutes suffisent. »</li>
              <li>« On a déjà un site » → « Parfait, je regarde justement ce qui pourrait être amélioré. »</li>
              <li>« Envoyez un e-mail » → « Je note votre adresse, et je vous rappelle pour en parler. »</li>
            </ul>
            <h3 className="mt-3 text-sm font-semibold">Relance</h3>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">
              « Je vous rappelle [date] pour faire le point. C’est bien noté de votre côté ? »
            </p>
          </div>
        </section>

        {/* COMPTE RENDU */}
        <section className="space-y-3" aria-labelledby="demo-result-title" data-tour="demo-disposition">
          <div className="rounded-lg border border-border bg-card p-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              3 · Résultat & suite
            </p>
            <h2 id="demo-result-title" className="mt-1 text-sm font-semibold">
              Compte rendu
            </h2>

            {phase === 'saved' ? (
              <div className="mt-3 rounded-md border border-success/30 bg-success/5 p-3">
                <p className="flex items-center gap-2 text-sm font-semibold text-success">
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  Compte rendu de démonstration enregistré
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Aucune fiche réelle, aucune statistique, aucune commission n’a été touchée.
                </p>
                <Link
                  to={completed ? '/contacts' : nextStep?.href ?? '/contacts'}
                  className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
                >
                  Continuer la visite
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>
            ) : phase !== 'wrapup' ? (
              <div className="mt-3 space-y-2">
                <p className="text-sm text-muted-foreground">
                  Le compte rendu s’ouvre quand vous terminez l’appel de démonstration.
                </p>
                {phase === 'idle' && (
                  <button
                    type="button"
                    onClick={startCall}
                    className="inline-flex min-h-9 w-full items-center justify-center gap-2 rounded-md border border-primary/40 bg-primary/10 px-3 text-sm font-medium text-foreground hover:bg-primary/15"
                  >
                    <PhoneCall className="h-4 w-4 text-primary" aria-hidden="true" />
                    Démarrer l’appel de démonstration
                  </button>
                )}
                {phase === 'calling' && (
                  <button
                    type="button"
                    onClick={endCall}
                    className="inline-flex min-h-9 w-full items-center justify-center gap-2 rounded-md bg-foreground px-3 text-sm font-semibold text-background hover:opacity-90"
                  >
                    Terminer l’appel
                  </button>
                )}
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                <div>
                  <p className="text-xs font-medium text-foreground">Résultat</p>
                  <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                    {DISPOSITIONS.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => setDisposition(item.key)}
                        aria-pressed={disposition === item.key}
                        className={`inline-flex min-h-9 items-center justify-center rounded-md border px-2 text-xs ${
                          disposition === item.key
                            ? 'border-primary bg-primary/10 text-foreground'
                            : 'border-border text-muted-foreground hover:bg-accent'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="block text-xs font-medium text-foreground">
                  Note
                  <textarea
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    rows={3}
                    placeholder="Ce qui a été dit, la prochaine étape…"
                    className="mt-1 w-full rounded-md border border-input bg-background px-2.5 py-2 text-sm"
                  />
                </label>

                <label className="block text-xs font-medium text-foreground">
                  Prochaine action
                  <input
                    type="date"
                    value={nextStepAt}
                    onChange={(event) => setNextStepAt(event.target.value)}
                    className="mt-1 w-full rounded-md border border-input bg-background px-2.5 py-2 text-sm"
                  />
                </label>

                <button
                  type="button"
                  data-tour="demo-save"
                  onClick={() => void save()}
                  disabled={!disposition || saving}
                  className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {saving ? 'Enregistrement…' : 'Enregistrer le compte rendu'}
                </button>
              </div>
            )}

            {error && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
