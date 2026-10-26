import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Save, StickyNote, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { Contact } from '../../types';
import { Button } from '../../components/ui/button';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Textarea } from '../../components/ui/textarea';
import { useToast } from '../../components/ui/toast';

interface QuickEditValues {
  contactName: string;
  email: string;
  phone: string;
  city: string;
  activity: string;
  hasSite: string;
  siteUrl: string;
  notes: string;
}

const EMPTY: QuickEditValues = {
  contactName: '',
  email: '',
  phone: '',
  city: '',
  activity: '',
  hasSite: '',
  siteUrl: '',
  notes: '',
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ContactQuickEditDrawerProps {
  open: boolean;
  contactId: number | null;
  /** Ouvre le panneau en mettant le focus sur le champ utile. */
  initialFocus?: 'email' | 'note' | null;
  onClose: () => void;
  /** Appelé après sauvegarde pour rafraîchir la carte lead sans reset de file. */
  onSaved: (contact: Contact) => void;
  /** Signale les modifications non enregistrées pour que le cockpit les protège. */
  onDirtyChange?: (dirty: boolean) => void;
}

/**
 * CAPTURE RAPIDE DANS LE COCKPIT.
 *
 * Le prospecteur entend souvent l'email, le nom du contact ou une préférence
 * pendant l'appel. Naviguer vers la fiche complète lui ferait perdre le timer
 * et le script : ce panneau NON MODAL (aucun voile, aucune prise de focus
 * bloquante) permet de capturer sans quitter le poste.
 *
 * Les champs sont ceux qui existent déjà dans le modèle `contacts` ; aucune
 * migration. La note est la note durable de la fiche, distincte de la note
 * d'appel de la disposition.
 */
export function ContactQuickEditDrawer({
  open,
  contactId,
  initialFocus = null,
  onClose,
  onSaved,
  onDirtyChange,
}: ContactQuickEditDrawerProps) {
  const { toast } = useToast();
  const [values, setValues] = useState<QuickEditValues>(EMPTY);
  const [initial, setInitial] = useState<QuickEditValues>(EMPTY);
  const [tags, setTags] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);

  const dirty = useMemo(
    () => JSON.stringify(values) !== JSON.stringify(initial) || tags.trim().length > 0,
    [values, initial, tags],
  );

  useEffect(() => {
    onDirtyChange?.(open ? dirty : false);
  }, [open, dirty, onDirtyChange]);

  const requestClose = useCallback(() => {
    if (dirty) {
      setDiscardOpen(true);
      return;
    }
    onClose();
  }, [dirty, onClose]);

  useEffect(() => {
    if (!open || !contactId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSavedAt(null);
    setDiscardOpen(false);
    setTags('');
    // Éviter d'afficher brièvement la fiche précédente si le chargement échoue.
    setValues(EMPTY);
    setInitial(EMPTY);
    api.contacts.get(contactId)
      .then((contact: Contact) => {
        if (cancelled) return;
        const next: QuickEditValues = {
          contactName: contact.contactName ?? '',
          email: contact.email ?? '',
          phone: contact.phone ?? '',
          city: contact.city ?? '',
          activity: contact.activity ?? '',
          hasSite: contact.hasSite ?? '',
          siteUrl: contact.siteUrl ?? '',
          notes: contact.notes ?? '',
        };
        setValues(next);
        setInitial(next);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Impossible de charger la fiche.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, contactId]);

  useEffect(() => {
    if (!open || loading) return;
    const target = document.getElementById(
      initialFocus === 'note' ? 'quick-note' : 'quick-email',
    ) as HTMLElement | null;
    if (target) {
      const timer = window.setTimeout(() => target.focus(), 60);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [open, loading, initialFocus]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      requestClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, requestClose]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!contactId || saving) return;
    setError(null);

    if (values.email.trim() && !EMAIL_RE.test(values.email.trim())) {
      setError('L’adresse email n’est pas valide.');
      document.getElementById('quick-email')?.focus();
      return;
    }
    if (values.siteUrl.trim() && values.hasSite !== 'pas_de_site') {
      try {
        new URL(values.siteUrl.trim());
      } catch {
        setError('L’URL du site n’est pas valide (ex. https://exemple.ch).');
        return;
      }
    }

    setSaving(true);
    try {
      // Ne pas effacer une URL existante simplement parce que la fiche n'a pas
      // encore de statut « site » : on ne la remet à null que si l'agent vient
      // explicitement de choisir « Pas de site ».
      const nextSiteUrl =
        values.hasSite && values.hasSite !== 'pas_de_site'
          ? values.siteUrl.trim() || null
          : values.hasSite !== initial.hasSite
            ? null
            : initial.siteUrl.trim() || null;
      const payload = {
        contactName: values.contactName.trim() || null,
        email: values.email.trim() || null,
        phone: values.phone.trim() || null,
        city: values.city.trim() || null,
        activity: values.activity.trim() || null,
        hasSite: values.hasSite || '',
        siteUrl: nextSiteUrl,
        notes: values.notes.trim() || null,
      };
      const saved = await api.contacts.update(contactId, payload) as Contact;

      const cleanTags = tags
        .split(/[\s,]+/)
        .map((tag) => tag.replace(/^#/, '').trim())
        .filter(Boolean)
        .slice(0, 5);
      // Les tags sont une note séparée : un échec de cette écriture ne doit pas
      // faire croire que la fiche n'a pas été enregistrée.
      let tagsFailed = false;
      if (cleanTags.length > 0) {
        try {
          await api.addContactNote(contactId, 'Mise à jour de la fiche', cleanTags);
          setTags('');
        } catch {
          tagsFailed = true;
        }
      }

      const nextValues: QuickEditValues = {
        contactName: saved.contactName ?? '',
        email: saved.email ?? '',
        phone: saved.phone ?? '',
        city: saved.city ?? '',
        activity: saved.activity ?? '',
        hasSite: saved.hasSite ?? '',
        siteUrl: saved.siteUrl ?? '',
        notes: saved.notes ?? '',
      };
      setValues(nextValues);
      setInitial(nextValues);
      setSavedAt(new Date());
      onSaved(saved);
      if (tagsFailed) {
        setError('La fiche est enregistrée, mais les tags n’ont pas pu être ajoutés.');
        toast('Fiche enregistrée. Les tags n’ont pas pu être ajoutés.', 'error');
      } else {
        setError(null);
        toast('Fiche mise à jour.', 'success');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enregistrement impossible.');
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <>
      <aside
        role="dialog"
        aria-labelledby="quick-edit-title"
        className="fixed inset-x-0 bottom-0 z-50 flex max-h-[78vh] flex-col overflow-hidden rounded-t-xl border-t border-border bg-card shadow-xl sm:inset-y-0 sm:left-auto sm:right-0 sm:h-full sm:max-h-none sm:w-[420px] sm:rounded-none sm:border-l sm:border-t-0"
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 id="quick-edit-title" className="font-display text-lg font-semibold tracking-[-0.02em]">
              Compléter la fiche
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Capture pendant l’appel — le timer et le script restent actifs.
            </p>
          </div>
          <button
            type="button"
            onClick={requestClose}
            className="flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Fermer le panneau"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <form onSubmit={(event) => void save(event)} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {loading ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Chargement de la fiche…
              </p>
            ) : error && !values.email && !values.contactName ? (
              <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {error}
              </div>
            ) : (
              <>
                <section className="space-y-3">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                    Coordonnées
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="quick-contact-name" className="text-sm font-medium">Nom du contact</label>
                      <Input
                        id="quick-contact-name"
                        className="mt-1"
                        value={values.contactName}
                        onChange={(event) => setValues({ ...values, contactName: event.target.value })}
                        maxLength={200}
                        placeholder="Claire Morel"
                      />
                    </div>
                    <div>
                      <label htmlFor="quick-phone" className="text-sm font-medium">Téléphone</label>
                      <Input
                        id="quick-phone"
                        className="mt-1"
                        value={values.phone}
                        onChange={(event) => setValues({ ...values, phone: event.target.value })}
                        maxLength={50}
                        placeholder="+41 22 555 18 40"
                      />
                    </div>
                  </div>
                  <div>
                    <label htmlFor="quick-email" className="text-sm font-medium">Email</label>
                    <Input
                      id="quick-email"
                      type="email"
                      className="mt-1"
                      value={values.email}
                      onChange={(event) => setValues({ ...values, email: event.target.value })}
                      maxLength={200}
                      placeholder="claire@atelier.ch"
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="quick-city" className="text-sm font-medium">Ville</label>
                      <Input
                        id="quick-city"
                        className="mt-1"
                        value={values.city}
                        onChange={(event) => setValues({ ...values, city: event.target.value })}
                        maxLength={120}
                        placeholder="Lausanne"
                      />
                    </div>
                    <div>
                      <label htmlFor="quick-activity" className="text-sm font-medium">Activité</label>
                      <Input
                        id="quick-activity"
                        className="mt-1"
                        value={values.activity}
                        onChange={(event) => setValues({ ...values, activity: event.target.value })}
                        maxLength={120}
                        placeholder="Architecture"
                      />
                    </div>
                  </div>
                  <div>
                    <label htmlFor="quick-site" className="text-sm font-medium">Site</label>
                    <Select
                      id="quick-site"
                      className="mt-1"
                      value={values.hasSite}
                      onChange={(event) => setValues({ ...values, hasSite: event.target.value })}
                    >
                      <option value="">Non renseigné</option>
                      <option value="pas_de_site">Pas de site</option>
                      <option value="site_vetuste">Site vétuste</option>
                      <option value="site_fonctionnel">Site fonctionnel</option>
                    </Select>
                  </div>
                  {values.hasSite && values.hasSite !== 'pas_de_site' && (
                    <div>
                      <label htmlFor="quick-site-url" className="text-sm font-medium">URL du site</label>
                      <Input
                        id="quick-site-url"
                        type="url"
                        className="mt-1"
                        value={values.siteUrl}
                        onChange={(event) => setValues({ ...values, siteUrl: event.target.value })}
                        maxLength={300}
                        placeholder="https://atelier-lumen.ch"
                      />
                    </div>
                  )}
                </section>

                <section className="space-y-3">
                  <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                    <StickyNote className="h-3.5 w-3.5" /> Contexte durable
                  </p>
                  <div>
                    <label htmlFor="quick-note" className="text-sm font-medium">Note de fiche</label>
                    <Textarea
                      id="quick-note"
                      className="mt-1"
                      value={values.notes}
                      onChange={(event) => setValues({ ...values, notes: event.target.value })}
                      rows={4}
                      maxLength={4000}
                      placeholder="Préfère être appelée après 15 h. Site WordPress. Décideuse."
                    />
                    <p className="mt-1 text-xs text-muted-foreground">{values.notes.length}/4000</p>
                  </div>
                  <div>
                    <label htmlFor="quick-tags" className="text-sm font-medium">Tags</label>
                    <Input
                      id="quick-tags"
                      className="mt-1"
                      value={tags}
                      onChange={(event) => setTags(event.target.value)}
                      maxLength={200}
                      placeholder="décideur, matin, wordpress"
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      Ajoutés à l’historique de la fiche, pas à la note d’appel.
                    </p>
                  </div>
                </section>

                {error && (
                  <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {error}
                  </div>
                )}
              </>
            )}
          </div>

          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
            <p className="text-xs text-muted-foreground">
              {savedAt
                ? `Enregistré à ${savedAt.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' })}`
                : dirty
                  ? 'Modifications non enregistrées'
                  : 'Aucune modification'}
            </p>
            <div className="flex gap-2">
              <Button type="button" variant="ghost" onClick={requestClose} disabled={saving}>
                Fermer
              </Button>
              <Button type="submit" loading={saving} disabled={loading || !dirty}>
                <Save className="mr-1.5 h-4 w-4" /> Enregistrer
              </Button>
            </div>
          </footer>
        </form>
      </aside>

      <ConfirmDialog
        open={discardOpen}
        title="Abandonner les modifications ?"
        description="Les informations saisies dans ce panneau ne seront pas enregistrées."
        confirmLabel="Abandonner"
        cancelLabel="Continuer l’édition"
        destructive
        onConfirm={() => {
          setDiscardOpen(false);
          onClose();
        }}
        onClose={() => setDiscardOpen(false)}
      />
    </>
  );
}
