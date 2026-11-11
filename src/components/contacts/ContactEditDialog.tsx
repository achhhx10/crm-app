import React, { useEffect, useMemo, useState } from 'react';
import { api, assignableReps, isRepActive, repLabel } from '../../lib/api';
import { STAGES } from '../../lib/utils';
import {
  contactStageErrorMessage,
  isTerminalContactStage,
  manualStageOptions,
  normalizeContactStage,
} from '../../lib/contactMachine';
import type { Contact } from '../../types';
import { Button } from '../ui/button';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Textarea } from '../ui/textarea';

/**
 * Roster d'un commercial vue par le dialogue d'édition.
 *
 * `disabledAt` n'est pas décoratif : c'est le seul champ qui permet de
 * REFUSER un compte désactivé comme destinataire. Le type était
 * `{ id, name }`, qui ne satisfait pas `RepLike` : le filtre `assignableReps()`
 * était alors parfaitement correct et n'écartait rien. Le champ est donc
 * déclaré ici, et les deux appelants (`ContactDetailPage`, `ContactsPage`)
 * doivent conserver une roster complète — le tri se fait au moment du CHOIX,
 * pas sur la source.
 */
export interface ContactTeamMember {
  id: number;
  name: string;
  /** ISO string, ou null/absent si le compte est actif. */
  disabledAt?: string | null;
}

export interface ContactEditValues {
  businessName: string;
  contactName: string;
  phone: string;
  email: string;
  activity: string;
  city: string;
  country: string;
  hasSite: string;
  siteUrl: string;
  siteStatus: string;
  source: string;
  stage: string;
  notes: string;
  dnc: 0 | 1;
  dncReason: string;
  assignedTo: string;
}

interface ContactEditDialogProps {
  open: boolean;
  contact: Contact | null;
  isAdmin: boolean;
  team?: ContactTeamMember[];
  sources?: string[];
  onClose: () => void;
  onSaved: (contact: Contact) => void;
}

export const CONTACT_SOURCES = ['appel', 'internet', 'bouche_a_oreille', 'linkedin', 'autre'];

function valuesFromContact(contact: Contact | null): ContactEditValues {
  return {
    businessName: contact?.businessName || '',
    contactName: contact?.contactName || '',
    phone: contact?.phone || '',
    email: contact?.email || '',
    activity: contact?.activity || '',
    city: contact?.city || '',
    country: contact?.country || 'CH',
    hasSite: contact?.hasSite || '',
    siteUrl: contact?.siteUrl || '',
    siteStatus: contact?.siteStatus || '',
    source: contact?.source || '',
    stage: contact?.stage || 'identifie',
    notes: contact?.notes || '',
    dnc: contact?.dnc ? 1 : 0,
    dncReason: contact?.dncReason || '',
    assignedTo: contact?.assignedTo ? String(contact.assignedTo) : '',
  };
}

export function ContactEditDialog({
  open,
  contact,
  isAdmin,
  team,
  sources = CONTACT_SOURCES,
  onClose,
  onSaved,
}: ContactEditDialogProps) {
  const [values, setValues] = useState<ContactEditValues>(() => valuesFromContact(contact));
  const [teamMembers, setTeamMembers] = useState<ContactTeamMember[]>(team || []);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setValues(valuesFromContact(contact));
    setError('');
    setSaving(false);
  }, [open, contact]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    if (team) {
      setTeamMembers(team);
      return;
    }
    let cancelled = false;
    api.auth.users()
      .then((res) => {
        if (cancelled) return;
        // Roster COMPLÈTE, `disabledAt` compris, et typée : c'est ce champ qui
        // permet de refuser un destinataire désactivé. Le filtrage se fait plus
        // bas, au moment du choix.
        setTeamMembers(Array.isArray(res) ? res : []);
      })
      .catch(() => {
        if (!cancelled) setTeamMembers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, isAdmin, team]);

  const sourceOptions = contact?.source && !sources.includes(contact.source)
    ? [...sources, contact.source]
    : sources;

  /**
   * L'étape ne propose QUE les cibles autorisées par le manifeste. Fusionné,
   * anonymisé et terminal sont verrouillés avec une explication : désactiver
   * sans dire pourquoi laisserait l'utilisateur devant un champ mort.
   */
  const stageLockReason = useMemo(() => {
    if (contact?.anonymizedAt) {
      return 'Ce prospect a été anonymisé (RGPD) : son étape ne peut plus être modifiée.';
    }
    if (contact?.mergedInto !== null && contact?.mergedInto !== undefined) {
      return 'Ce prospect a été fusionné avec un autre : son étape ne peut plus être modifiée.';
    }
    if (isTerminalContactStage(contact?.stage)) {
      return 'Étape finale : rouvrir n’est pas possible. Seule une nouvelle vente peut faire évoluer cette fiche.';
    }
    if (contact && normalizeContactStage(contact.stage) === null) {
      return 'Étape héritée inconnue : faites corriger la fiche avant de la déplacer dans le pipeline.';
    }
    return null;
  }, [contact?.anonymizedAt, contact?.mergedInto, contact?.stage]);

  const stageOptions = useMemo(
    () => manualStageOptions(contact?.stage ?? values.stage),
    [contact?.stage, values.stage],
  );

  /**
   * Destinataires calculés À LA LECTURE DU SÉLECTEUR, jamais sur la source.
   * `api.auth.users()` reste une roster complète côté appelant (un rep parti
   * doit rester lisible et réactivable) ; c'est ici, à l'endroit où l'on
   * choisit un destinataire, que les comptes désactivés tombent.
   */
  const assignable = useMemo(() => assignableReps(teamMembers), [teamMembers]);
  const disabledMembers = useMemo(() => teamMembers.filter(m => !isRepActive(m)), [teamMembers]);

  /**
   * Destinataire DÉJÀ enregistré sur le prospect, lorsqu'il est désactivé.
   * Sans cette option verrouillée, le `<select>` afficherait un champ vide et
   * personne ne verrait que ce prospect n'a plus de propriétaire capable de
   * le travailler.
   */
  const strandedAssignee = useMemo(() => {
    const id = Number(values.assignedTo);
    if (!Number.isInteger(id) || id <= 0) return null;
    const member = teamMembers.find(m => m.id === id);
    return member && !isRepActive(member) ? member : null;
  }, [values.assignedTo, teamMembers]);

  /** Ce que l'admin lit sous le sélecteur : jamais un vide sans explication. */
  const assigneeHint = useMemo(() => {
    if (strandedAssignee) {
      return `Ce prospect est actuellement confié à ${repLabel(strandedAssignee)} : il ne sera jamais travaillé tant que le compte reste désactivé.`;
    }
    if (assignable.length === 0) {
      const n = teamMembers.length;
      if (n === 0) {
        return "Roster indisponible : aucun commercial à proposer. Enregistrez sans commercial, le prospect restera dans la file partagée.";
      }
      return n === 1
        ? "Aucun compte actif : le seul commercial de la roster est désactivé. Réactivez un compte pour lui affecter ce prospect."
        : `Aucun compte actif : les ${n} commerciaux de la roster sont désactivés. Réactivez un compte pour lui affecter ce prospect.`;
    }
    const n = disabledMembers.length;
    return n > 0
      ? `${n} compte${n > 1 ? 's' : ''} désactivé${n > 1 ? 's' : ''} masqué${n > 1 ? 's' : ''} : un compte désactivé ne peut plus recevoir de prospects.`
      : 'Les comptes désactivés sont automatiquement exclus de cette liste.';
  }, [strandedAssignee, assignable.length, disabledMembers.length, teamMembers.length]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setError('');
    const assignedTo = values.assignedTo.trim();

    // Dernier rempart, avant l'écriture : `PUT /contacts/:id` accepte aujourd'hui
    // n'importe quel `assignedTo` sans vérifier l'état du compte. Un portefeuille
    // mort en silence coûte plus cher qu'un enregistrement refusé.
    if (isAdmin && /^\d+$/.test(assignedTo) && Number(assignedTo) > 0) {
      const connu = teamMembers.find(m => String(m.id) === assignedTo);
      if (connu && !isRepActive(connu)) {
        setError(`${repLabel(connu)} ne peut pas recevoir de prospect : un compte désactivé ne se connecte plus et son portefeuille ne serait jamais travaillé. Choisissez un compte actif, ou « Personne » pour remettre le prospect dans la file partagée.`);
        return;
      }
      // Roster chargée mais destinataire inconnu : liste périmée, on refuse
      // plutôt que d'écrire une affectation vers un compte qui n'existe pas.
      if (!connu && teamMembers.length > 0) {
        setError('Destinataire absent de la roster : la liste des commerciaux est peut-être périmée. Rechargez la page, ou choisissez « Personne ».');
        return;
      }
      // Roster indisponible (`teamMembers` vide) : la valeur est celle du
      // prospect, la saisie ne change donc rien à son portefeuille. On laisse
      // passer plutôt que de bloquer une correction sans rapport — et l'écran
      // le dit sous le sélecteur.
    }

    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        ...values,
        dnc: values.dnc,
      };
      // Étape inchangée : on ne l'envoie pas. C'est ce qui permet de corriger
      // une note sur une fiche fusionnée/anonymisée sans heurter le refus de
      // transition (le serveur refuse tout changement d'étape, pas l'édition).
      if (contact && normalizeContactStage(contact.stage) === normalizeContactStage(values.stage)) {
        delete payload.stage;
      }
      if (isAdmin) {
        // « Personne (file partagée) » doit ÊTRE ENVOYÉ comme `null` : supprimer
        // le champ faisait croire au serveur que l'admin ne touchait pas au
        // propriétaire, donc le choix restait sans effet (no-op silencieux).
        payload.assignedTo = /^\d+$/.test(assignedTo) && Number(assignedTo) > 0
          ? Number(assignedTo)
          : null;
      } else {
        // Un agent ne peut pas réaffecter : le champ n'est même pas dans le
        // payload (le serveur répondrait 403 s'il y figurait).
        delete payload.assignedTo;
      }
      const saved = contact
        ? await api.contacts.update(contact.id, payload)
        : await api.contacts.create(payload);
      onSaved(saved as Contact);
    } catch (err: any) {
      // État périmé : l'écran doit se resynchroniser, pas rester sur une
      // représentation fausse. On rafraîchit la fiche du parent puis on laisse
      // le message expliquer ce qui s'est passé.
      if (err?.code === 'stale_state' && contact) {
        try {
          const fresh = await api.contacts.get(contact.id);
          onSaved(fresh as Contact);
        } catch {
          // Le message d'erreur reste affiché même si le rafraîchissement échoue.
        }
      }
      setError(contactStageErrorMessage(err, contact?.businessName || values.businessName) || "Erreur lors de l'enregistrement");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose}>
      <DialogHeader>
        <DialogTitle>{contact ? 'Modifier le prospect' : 'Ajouter un prospect'}</DialogTitle>
      </DialogHeader>
      {error && (
        <div className="mt-3 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      <form onSubmit={handleSubmit} className="space-y-4 mt-4 max-h-[60vh] overflow-y-auto pr-2">
        <div>
          <label htmlFor="contact-businessName" className="text-sm font-medium">Nom de l'entreprise *</label>
          <Input id="contact-businessName" value={values.businessName} onChange={e => setValues({ ...values, businessName: e.target.value })} required className="mt-1" />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="contact-contactName" className="text-sm font-medium">Nom du contact</label>
            <Input id="contact-contactName" value={values.contactName} onChange={e => setValues({ ...values, contactName: e.target.value })} className="mt-1" />
          </div>
          <div>
            <label htmlFor="contact-phone" className="text-sm font-medium">Téléphone</label>
            <Input id="contact-phone" value={values.phone} onChange={e => setValues({ ...values, phone: e.target.value })} className="mt-1" />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="contact-email" className="text-sm font-medium">Email</label>
            <Input id="contact-email" value={values.email} onChange={e => setValues({ ...values, email: e.target.value })} className="mt-1" />
          </div>
          <div>
            <label htmlFor="contact-activity" className="text-sm font-medium">Activité</label>
            <Input id="contact-activity" value={values.activity} onChange={e => setValues({ ...values, activity: e.target.value })} className="mt-1" />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label htmlFor="contact-city" className="text-sm font-medium">Ville</label>
            <Input id="contact-city" value={values.city} onChange={e => setValues({ ...values, city: e.target.value })} className="mt-1" />
          </div>
          <div>
            <label htmlFor="contact-country" className="text-sm font-medium">Pays</label>
            <Select id="contact-country" value={values.country} onChange={e => setValues({ ...values, country: e.target.value })} className="mt-1">
              <option value="CH">Suisse</option>
              <option value="FR">France</option>
              <option value="DE">Allemagne</option>
            </Select>
          </div>
          <div>
            <label htmlFor="contact-source" className="text-sm font-medium">Source</label>
            <Select id="contact-source" value={values.source} onChange={e => setValues({ ...values, source: e.target.value })} className="mt-1">
              <option value="">Sélectionner...</option>
              {sourceOptions.map(s => <option key={s} value={s}>{s}</option>)}
            </Select>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="contact-hasSite" className="text-sm font-medium">A un site ?</label>
            <Select id="contact-hasSite" value={values.hasSite} onChange={e => setValues({ ...values, hasSite: e.target.value })} className="mt-1">
              <option value="">Sélectionner...</option>
              <option value="pas_de_site">Pas de site</option>
              <option value="site_vetuste">Site vétuste</option>
              <option value="site_fonctionnel">Site fonctionnel</option>
            </Select>
          </div>
          <div>
            <label htmlFor="contact-stage" className="text-sm font-medium">Stage</label>
            <Select
              id="contact-stage"
              value={values.stage}
              onChange={e => setValues({ ...values, stage: e.target.value })}
              className="mt-1"
              disabled={Boolean(stageLockReason)}
              title={stageLockReason ?? undefined}
            >
              {stageOptions.map((key) => (
                <option key={key} value={key}>{STAGES[key]?.label ?? key}</option>
              ))}
            </Select>
            {stageLockReason && (
              <p className="mt-1 text-xs text-muted-foreground">{stageLockReason}</p>
            )}
          </div>
        </div>
        {values.hasSite && values.hasSite !== 'pas_de_site' && (
          <div>
            <label htmlFor="contact-siteUrl" className="text-sm font-medium">URL du site</label>
            <Input id="contact-siteUrl" value={values.siteUrl} onChange={e => setValues({ ...values, siteUrl: e.target.value })} className="mt-1" />
          </div>
        )}
        <div>
          <label htmlFor="contact-notes" className="text-sm font-medium">Notes</label>
          <Textarea id="contact-notes" value={values.notes} onChange={e => setValues({ ...values, notes: e.target.value })}
            className="mt-1 min-h-[80px]" />
        </div>
        {isAdmin && (
          <div>
            <label htmlFor="contact-assigned" className="text-sm font-medium">Commercial assigné</label>
            <Select id="contact-assigned" value={values.assignedTo} onChange={e => setValues({ ...values, assignedTo: e.target.value })}
              className="mt-1">
              <option value="">Personne (file partagée)</option>
              {/* Valeur DÉJÀ enregistrée sur le prospect, si elle est désactivée :
                  affichée pour être lisible, `disabled` pour être impossible à
                  resélectionner. Les désactivés restent donc visibles ici, mais
                  jamais proposés comme destinataire. */}
              {strandedAssignee && (
                <option value={String(strandedAssignee.id)} disabled>
                  {repLabel(strandedAssignee)}
                </option>
              )}
              {assignable.map(u => <option key={u.id} value={String(u.id)}>{u.name}</option>)}
            </Select>
            <p className="text-xs text-muted-foreground mt-1">{assigneeHint}</p>
            {strandedAssignee && (
              <div className="mt-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                <p>
                  Prospect sans propriétaire actif : personne ne le travaillera. Réaffectez-le
                  à un compte actif, ou remettez-le dans la file partagée.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => setValues({ ...values, assignedTo: '' })}
                >
                  Remettre dans la file partagée
                </Button>
              </div>
            )}
          </div>
        )}
        <div className="rounded-lg border border-border p-3">
          <label className="flex min-h-[44px] items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={values.dnc === 1}
              onChange={(e) => setValues({ ...values, dnc: e.target.checked ? 1 : 0 })}
              className="h-4 w-4 rounded border-input"
            />
            Ne plus appeler (opt-out)
          </label>
          <p className="text-xs text-muted-foreground mt-1">
            Masqué de la file de phoning et des listes pour toute l'équipe, sur tous les appareils.
          </p>
          {values.dnc === 1 && (
            <Input
              aria-label="Motif du refus d'appel"
              value={values.dncReason}
              onChange={e => setValues({ ...values, dncReason: e.target.value })}
              className="mt-2"
              placeholder="Motif (ex. : a demandé de ne plus être appelé)"
            />
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Annuler</Button>
          <Button type="submit" loading={saving}>{contact ? 'Modifier' : 'Ajouter'}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
