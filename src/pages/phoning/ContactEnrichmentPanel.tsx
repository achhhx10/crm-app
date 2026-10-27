import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Loader2,
  Mail,
  Phone,
  Plus,
  Star,
  StickyNote,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { useToast } from '../../components/ui/toast';
import { api, type AgentCallContact, type ContactChannel } from '../../lib/api';

export interface ContactEnrichmentPanelProps {
  contact: AgentCallContact;
  /** Les saisies ne s'ouvrent qu'après le décroché. */
  enabled: boolean;
  /** Remonte la nouvelle valeur principale pour mettre à jour `tel:` / la fiche. */
  onPrimaryChange: (kind: 'phone' | 'email', value: string) => void;
}

interface NoteRow {
  id: number;
  body: string;
  tags: string[];
  createdAt: string;
  authorId: number | null;
  authorName: string | null;
}

function tel(value: string): string {
  return `tel:${value.replace(/[^\d+]/g, '')}`;
}

function formatNoteDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('fr-CH', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * ENRICHISSEMENT INLINE — pas de panneau latéral.
 *
 * Les données existantes restent visibles. Les numéros/emails secondaires
 * s'ajoutent sans écraser le principal ; une promotion ÉCHANGE le principal
 * avec le canal choisi, l'ancien restant en base. Les nouvelles notes vont dans
 * la timeline, la note historique reste en lecture seule.
 */
export function ContactEnrichmentPanel({
  contact,
  enabled,
  onPrimaryChange,
}: ContactEnrichmentPanelProps) {
  const { toast } = useToast();
  const [channels, setChannels] = useState<ContactChannel[]>([]);
  const [notes, setNotes] = useState<NoteRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [phone, setPhone] = useState('');
  const [phoneLabel, setPhoneLabel] = useState('');
  const [email, setEmail] = useState('');
  const [emailLabel, setEmailLabel] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [channelResult, noteResult] = await Promise.all([
        api.contacts.channels(contact.id),
        api.contactNotes(contact.id),
      ]);
      setChannels(channelResult.channels ?? []);
      setNotes(noteResult.notes ?? []);
    } catch {
      // La fiche reste utilisable : l'enrichissement est une aide, pas un péage.
      setChannels([]);
      setNotes([]);
    } finally {
      setLoading(false);
    }
  }, [contact.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const addChannel = async (kind: 'phone' | 'email') => {
    const value = kind === 'phone' ? phone : email;
    const label = kind === 'phone' ? phoneLabel : emailLabel;
    if (!value.trim() || busy) return;
    setBusy(`add-${kind}`);
    try {
      const result = await api.contacts.addChannel(contact.id, {
        kind,
        value: value.trim(),
        label: label.trim() || null,
      });
      setChannels(result.channels ?? []);
      if (kind === 'phone') { setPhone(''); setPhoneLabel(''); } else { setEmail(''); setEmailLabel(''); }
      toast(kind === 'phone' ? 'Numéro secondaire ajouté.' : 'Email secondaire ajouté.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Ajout impossible.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const promote = async (channel: ContactChannel) => {
    if (busy) return;
    setBusy(`promote-${channel.id}`);
    try {
      const result = await api.contacts.promoteChannel(contact.id, channel.id);
      setChannels(result.channels ?? []);
      onPrimaryChange(result.kind, result.primary);
      toast(
        result.kind === 'phone'
          ? 'Numéro principal mis à jour. L’ancien reste en secondaire.'
          : 'Email principal mis à jour. L’ancien reste en secondaire.',
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Promotion impossible.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const addNote = async () => {
    if (!note.trim() || busy) return;
    setBusy('note');
    try {
      await api.addContactNote(contact.id, note.trim());
      setNote('');
      const refreshed = await api.contactNotes(contact.id);
      setNotes(refreshed.notes ?? []);
      toast('Note ajoutée à l’historique.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Note non enregistrée.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const phones = channels.filter((channel) => channel.kind === 'phone');
  const emails = channels.filter((channel) => channel.kind === 'email');

  return (
    <section className="space-y-4 rounded-lg border bg-muted/20 p-3" data-testid="contact-enrichment">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Enrichir la fiche
        </p>
        {!enabled && <Badge variant="outline">Disponible au décroché</Badge>}
      </div>

      {loading ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Chargement de l’historique…
        </p>
      ) : (
        <>
          <div className="space-y-2">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <Phone className="h-4 w-4 text-primary" /> Téléphone principal
            </p>
            <p className="text-sm tabular-nums">{contact.phone || 'Non renseigné'}</p>
            {phones.length > 0 && (
              <ul className="space-y-1.5">
                {phones.map((channel) => (
                  <li key={channel.id} className="flex flex-wrap items-center gap-2 rounded-md border bg-card px-2 py-1.5 text-sm">
                    <span className="tabular-nums">{channel.value}</span>
                    {channel.label && <span className="text-xs text-muted-foreground">{channel.label}</span>}
                    <a href={tel(channel.value)} className="ml-auto text-xs font-medium text-primary hover:underline">
                      Appeler
                    </a>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => void promote(channel)}
                      disabled={!enabled || busy !== null}
                      title="Définir ce numéro comme principal"
                    >
                      <Star className="mr-1 h-3 w-3" /> Principal
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {enabled && (
              <div className="flex flex-wrap items-end gap-2">
                <Input
                  aria-label="Nouveau numéro de téléphone"
                  placeholder="Nouveau numéro"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  maxLength={50}
                  className="min-w-[10rem] flex-1"
                />
                <Input
                  aria-label="Libellé du nouveau numéro"
                  placeholder="Responsable, accueil…"
                  value={phoneLabel}
                  onChange={(event) => setPhoneLabel(event.target.value)}
                  maxLength={80}
                  className="w-[10rem]"
                />
                <Button type="button" size="sm" variant="outline" onClick={() => void addChannel('phone')} disabled={!phone.trim() || busy !== null}>
                  {busy === 'add-phone' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  Ajouter
                </Button>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <Mail className="h-4 w-4 text-primary" /> Email principal
            </p>
            <p className="break-all text-sm">{contact.email || 'Non renseigné'}</p>
            {emails.length > 0 && (
              <ul className="space-y-1.5">
                {emails.map((channel) => (
                  <li key={channel.id} className="flex flex-wrap items-center gap-2 rounded-md border bg-card px-2 py-1.5 text-sm">
                    <span className="break-all">{channel.value}</span>
                    {channel.label && <span className="text-xs text-muted-foreground">{channel.label}</span>}
                    <a href={`mailto:${channel.value}`} className="ml-auto text-xs font-medium text-primary hover:underline">
                      Écrire
                    </a>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => void promote(channel)}
                      disabled={!enabled || busy !== null}
                      title="Définir cet email comme principal"
                    >
                      <Star className="mr-1 h-3 w-3" /> Principal
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {enabled && (
              <div className="flex flex-wrap items-end gap-2">
                <Input
                  aria-label="Nouvel email"
                  type="email"
                  placeholder="Nouvel email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  maxLength={200}
                  className="min-w-[12rem] flex-1"
                />
                <Input
                  aria-label="Libellé du nouvel email"
                  placeholder="Direction, comptabilité…"
                  value={emailLabel}
                  onChange={(event) => setEmailLabel(event.target.value)}
                  maxLength={80}
                  className="w-[10rem]"
                />
                <Button type="button" size="sm" variant="outline" onClick={() => void addChannel('email')} disabled={!email.trim() || busy !== null}>
                  {busy === 'add-email' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  Ajouter
                </Button>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t pt-3">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <StickyNote className="h-4 w-4 text-primary" /> Note de fiche historique
            </p>
            <p className="whitespace-pre-line rounded-md border bg-card px-2 py-1.5 text-sm text-muted-foreground">
              {contact.notes?.trim() || 'Aucune note historique.'}
            </p>
            {enabled && (
              <div className="space-y-2">
                <Textarea
                  aria-label="Nouvelle note de fiche"
                  placeholder="Information collectée pendant l’appel…"
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  rows={2}
                  maxLength={2000}
                />
                <Button type="button" size="sm" onClick={() => void addNote()} disabled={!note.trim() || busy !== null}>
                  {busy === 'note' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  Ajouter la note
                </Button>
              </div>
            )}
            {notes.length > 0 && (
              <ul className="space-y-1.5" data-testid="contact-notes-timeline">
                {notes.slice(0, 4).map((row) => (
                  <li key={row.id} className="rounded-md border bg-card px-2 py-1.5 text-sm">
                    <p className="whitespace-pre-line">{row.body}</p>
                    <p className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <ArrowUpRight className="h-3 w-3" />
                      {formatNoteDate(row.createdAt)}
                      {row.authorName ? ` · ${row.authorName}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
