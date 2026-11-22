import React, { useEffect, useState } from 'react';
import { api, userFacingErrorMessage } from '../../lib/api';
import { Button } from '../ui/button';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';

/**
 * CRÉATION D'UN LOT DEPUIS UNE SÉLECTION.
 *
 * Le pont entre la grille Prospects (où l'admin coche des lignes) et le
 * portefeuille daté : la sélection devient un lot avec une échéance, ce qui
 * active R3 et la couverture. Sans ce dialogue, une affectation classique
 * restait un mouvement d'ownership sans date — donc sans règle.
 */
export function CreateLotDialog({
  open,
  contactIds,
  onClose,
  onCreated,
}: {
  open: boolean;
  contactIds: number[];
  onClose: () => void;
  onCreated: (result: { matched: number; dueAt: string }) => void;
}) {
  const [agents, setAgents] = useState<Array<{ id: number; name: string; active?: number }>>([]);
  const [target, setTarget] = useState('');
  const [dueInDays, setDueInDays] = useState('30');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    setBusy(false);
    setTarget('');
    setDueInDays('30');
    setNote('');
    api.portfolio
      .agents()
      .then((payload) => setAgents(payload.agents))
      .catch(() => setAgents([]));
  }, [open]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!target) {
      setError('Choisissez un commercial.');
      return;
    }
    if (contactIds.length === 0) {
      setError('Aucun prospect sélectionné.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.portfolio.createBatch({
        targetUserId: Number(target),
        contactIds,
        dueInDays: Number(dueInDays) || 30,
        note: note.trim() || undefined,
      });
      onCreated({ matched: result.matched, dueAt: result.dueAt });
      onClose();
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Le lot n’a pas pu être créé.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} className="max-w-lg">
      <form onSubmit={submit} noValidate>
        <DialogHeader>
          <DialogTitle>Créer un lot daté</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {contactIds.length} prospect{contactIds.length > 1 ? 's' : ''} sélectionné
            {contactIds.length > 1 ? 's' : ''}. Le lot reçoit une échéance ; à cette date, les fiches
            non travaillées reviennent à la file et celles qui ont été appelées restent au commercial.
          </p>
        </DialogHeader>

        <div className="mt-5 space-y-3">
          <label className="block text-sm">
            <span className="font-medium">Commercial</span>
            <Select value={target} onChange={(e) => setTarget(e.target.value)} className="mt-1" required>
              <option value="">Choisir…</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </Select>
          </label>

          <label className="block text-sm">
            <span className="font-medium">Échéance (jours)</span>
            <Input
              type="number"
              min={1}
              max={180}
              value={dueInDays}
              onChange={(e) => setDueInDays(e.target.value)}
              className="mt-1"
            />
            <span className="mt-1 block text-xs text-muted-foreground">
              30 jours par défaut. Échéance :{' '}
              {new Date(Date.now() + (Number(dueInDays) || 30) * 86_400_000).toLocaleDateString('fr-CH')}.
              L’échéance est repoussée si un congé est validé.
            </span>
          </label>

          <label className="block text-sm">
            <span className="font-medium">Note <span className="font-normal text-muted-foreground">(facultatif)</span></span>
            <Input value={note} onChange={(e) => setNote(e.target.value)} className="mt-1" maxLength={200} />
          </label>

          {error && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Annuler
          </Button>
          <Button type="submit" loading={busy} disabled={!target || contactIds.length === 0}>
            Créer le lot
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
