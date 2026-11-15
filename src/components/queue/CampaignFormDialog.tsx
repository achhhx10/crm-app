import React, { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { api, type AssignmentStrategy, type CampaignInput, type CampaignStatus, type QueueCampaign, type QueueCampaignBase, type Team } from '../../lib/api';
import { CAMPAIGN_INITIAL_STATES, allowedCampaignTargets } from '../../lib/campaignMachine';
import { cn } from '../../lib/utils';
import { CAMPAIGN_STATUS_LABELS, STRATEGY_LABELS } from './queue-ui';

/** Convertit un ISO serveur en valeur `datetime-local` dans le fuseau du navigateur. */
function toLocalInput(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `datetime-local` → ISO, ou null pour un champ vidé (pas une date invalide). */
function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function Field({
  label,
  hint,
  children,
  className = '',
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={cn('block space-y-1.5', className)}>
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

interface CampaignFormDialogProps {
  open: boolean;
  /** null = création. */
  initial: QueueCampaign | null;
  teams: Team[];
  onClose: () => void;
  onSaved: (campaign: QueueCampaignBase) => void | Promise<void>;
}

/**
 * Création / édition d'une campagne.
 *
 * La stratégie n'est pas dans le PATCH de campagne : le serveur la porte dans
 * `assignment_rules`. L'écran enchaîne donc PATCH puis PUT /rules quand elle a
 * changé — sinon le formulaire afficherait une stratégie que la base ignore.
 */
export function CampaignFormDialog({ open, initial, teams, onClose, onSaved }: CampaignFormDialogProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<CampaignStatus>('draft');
  const [startAt, setStartAt] = useState('');
  const [endAt, setEndAt] = useState('');
  const [priority, setPriority] = useState('0');
  const [teamId, setTeamId] = useState('');
  const [strategy, setStrategy] = useState<AssignmentStrategy>('round_robin');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /**
   * Le serveur refuse toute transition absente de la matrice. Le menu ne
   * propose donc que : les états initiaux à la création, puis l'état courant
   * et ses cibles légales à l'édition. `closed` n'expose aucune réouverture.
   */
  const statusOptions: CampaignStatus[] = initial
    ? Array.from(new Set<CampaignStatus>([initial.status, ...allowedCampaignTargets(initial.status)]))
    : [...CAMPAIGN_INITIAL_STATES];

  useEffect(() => {
    if (!open) return;
    setName(initial?.name ?? '');
    setDescription(initial?.description ?? '');
    setStatus(initial?.status ?? 'draft');
    setStartAt(toLocalInput(initial?.startAt));
    setEndAt(toLocalInput(initial?.endAt));
    setPriority(String(initial?.priority ?? 0));
    setTeamId(initial?.teamId === null || initial?.teamId === undefined ? '' : String(initial.teamId));
    setStrategy(initial?.strategy ?? 'round_robin');
    setError(null);
    setBusy(false);
  }, [open, initial]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Le nom de la campagne est requis.');
      return;
    }

    const startIso = fromLocalInput(startAt);
    const endIso = fromLocalInput(endAt);
    if (startIso && endIso && new Date(endIso) < new Date(startIso)) {
      setError('La date de fin doit être postérieure à la date de début.');
      return;
    }

    const parsedPriority = Number(priority);
    if (!Number.isFinite(parsedPriority)) {
      setError('La priorité doit être un nombre.');
      return;
    }

    const payload: CampaignInput = {
      name: trimmedName,
      description: description.trim() ? description.trim() : null,
      status,
      startAt: startIso,
      endAt: endIso,
      priority: Math.trunc(parsedPriority),
      teamId: teamId ? Number(teamId) : null,
    };

    setBusy(true);
    try {
      let saved: QueueCampaignBase;
      if (initial) {
        const result = await api.queue.updateCampaign(initial.id, payload);
        saved = result.campaign;
        if (initial.strategy !== strategy) {
          await api.queue.setStrategy(initial.id, strategy, initial.ruleEnabled);
        }
      } else {
        const result = await api.queue.createCampaign({ ...payload, strategy });
        saved = result.campaign;
      }
      await onSaved(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enregistrement impossible.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} className="max-w-2xl">
      <DialogHeader>
        <DialogTitle>{initial ? 'Modifier la campagne' : 'Nouvelle campagne'}</DialogTitle>
      </DialogHeader>

      <form onSubmit={submit} className="mt-4 space-y-4">
        <Field label="Nom">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Ex. Menuisiers Neuchâtel — octobre"
            autoFocus
            required
          />
        </Field>

        <Field label="Description" hint="Visible uniquement par les administrateurs.">
          <Textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
            placeholder="Objectif, source des prospects, consignes d’appel…"
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Statut"
            hint={
              initial
                ? 'Seules les transitions autorisées par le cycle sont proposées.'
                : 'Une campagne démarre en brouillon ou active.'
            }
          >
            <Select value={status} onChange={(e) => setStatus(e.target.value as CampaignStatus)}>
              {statusOptions.map((value) => (
                <option key={value} value={value}>{CAMPAIGN_STATUS_LABELS[value]}</option>
              ))}
            </Select>
          </Field>

          <Field label="Priorité" hint="Une priorité haute passe avant les autres campagnes dans la file.">
            <Input
              type="number"
              inputMode="numeric"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          </Field>

          <Field label="Début">
            <Input type="datetime-local" value={startAt} onChange={(e) => setStartAt(e.target.value)} />
          </Field>

          <Field label="Fin">
            <Input type="datetime-local" value={endAt} onChange={(e) => setEndAt(e.target.value)} />
          </Field>

          <Field label="Équipe" hint="Vide = toutes les équipes.">
            <Select value={teamId} onChange={(e) => setTeamId(e.target.value)}>
              <option value="">Toutes les équipes</option>
              {teams.map((team) => (
                <option key={team.id} value={team.id}>{team.name}</option>
              ))}
            </Select>
          </Field>

          <Field
            label="Répartition des fiches"
            hint={
              strategy === 'manual'
                ? 'Aucun agent ne peut tirer un prospect non réservé : l’admin affecte à la main.'
                : strategy === 'scoring'
                  ? 'Les meilleurs scores passent devant, puis rotation entre agents.'
                  : 'Ordre manuel de la file, puis rotation entre agents.'
            }
          >
            <Select value={strategy} onChange={(e) => setStrategy(e.target.value as AssignmentStrategy)}>
              {(Object.keys(STRATEGY_LABELS) as AssignmentStrategy[]).map((value) => (
                <option key={value} value={value}>{STRATEGY_LABELS[value]}</option>
              ))}
            </Select>
          </Field>
        </div>

        {error && (
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button type="submit" loading={busy}>
            <Save className="mr-1.5 h-4 w-4" aria-hidden="true" />
            {busy ? 'Enregistrement…' : initial ? 'Enregistrer' : 'Créer la campagne'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
