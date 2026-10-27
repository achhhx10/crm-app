import React, { useEffect, useState } from 'react';
import { api, userFacingErrorMessage } from '../../lib/api';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { BrandLogo } from '../brand/BrandLogo';

const EMPTY_FORM = {
  name: '',
  email: '',
  phone: '',
  city: '',
  message: '',
  consent: false,
  website: '',
};

type FormState = typeof EMPTY_FORM;

/**
 * Demande d'accès publique.
 *
 * Le visiteur ne crée aucun compte : il dépose une candidature que l'admin
 * approuve ou refuse. Le formulaire n'annonce jamais si l'email ou le
 * téléphone existe déjà (le serveur répond de façon générique pour l'email) ;
 * il ne fait donc pas office d'oracle d'énumération.
 */
export function AccessRequestDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(EMPTY_FORM);
    setError('');
    setSent(false);
    setBusy(false);
  }, [open]);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    if (error) setError('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (form.name.trim().length < 2) return setError('Indiquez votre nom.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) {
      return setError('Indiquez un email valide.');
    }
    if (form.phone.replace(/\D/g, '').length < 6) {
      return setError('Indiquez un téléphone valide.');
    }
    if (form.city.trim().length < 2) return setError('Indiquez votre ville.');
    if (!form.consent) return setError('Le consentement est requis pour envoyer la demande.');

    setBusy(true);
    setError('');
    try {
      await api.recruitment.requestAccess({
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        city: form.city.trim(),
        message: form.message.trim() || undefined,
        consent: form.consent,
      });
      setSent(true);
    } catch (err) {
      setError(userFacingErrorMessage(err, 'La demande n’a pas pu être envoyée.'));
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (busy) return;
    onClose();
  };

  return (
    <Dialog open={open} onClose={close} className="max-w-xl">
      <form onSubmit={submit} noValidate>
        <DialogHeader>
          <BrandLogo variant="full" className="mb-2 h-7 self-start" />
          <DialogTitle>Demander un accès</DialogTitle>
          <p className="text-sm text-muted-foreground">
            Présentez-vous en quelques lignes. Un administrateur étudiera votre demande.
          </p>
        </DialogHeader>

        {sent ? (
          <div className="mt-5 rounded-md border border-success/30 bg-success/10 p-4">
            <p className="text-sm font-medium text-success">Demande envoyée</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Merci. Si votre profil correspond, un administrateur vous contactera avec un lien
              sécurisé pour créer votre compte.
            </p>
          </div>
        ) : (
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="access-name" className="text-sm font-medium">Nom complet</label>
              <Input
                id="access-name"
                value={form.name}
                onChange={(e) => update('name', e.target.value)}
                placeholder="Prénom Nom"
                autoComplete="name"
                required
                className="mt-1"
              />
            </div>
            <div>
              <label htmlFor="access-email" className="text-sm font-medium">Email</label>
              <Input
                id="access-email"
                type="email"
                value={form.email}
                onChange={(e) => update('email', e.target.value)}
                placeholder="vous@entreprise.ch"
                autoComplete="email"
                required
                className="mt-1"
              />
            </div>
            <div>
              <label htmlFor="access-phone" className="text-sm font-medium">Téléphone</label>
              <Input
                id="access-phone"
                type="tel"
                value={form.phone}
                onChange={(e) => update('phone', e.target.value)}
                placeholder="+41 79 000 00 00"
                autoComplete="tel"
                required
                className="mt-1"
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="access-city" className="text-sm font-medium">Ville</label>
              <Input
                id="access-city"
                value={form.city}
                onChange={(e) => update('city', e.target.value)}
                placeholder="Genève"
                autoComplete="address-level2"
                required
                className="mt-1"
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="access-message" className="text-sm font-medium">
                Message <span className="font-normal text-muted-foreground">(facultatif)</span>
              </label>
              <Textarea
                id="access-message"
                value={form.message}
                onChange={(e) => update('message', e.target.value)}
                placeholder="Votre expérience, votre motivation…"
                rows={3}
                maxLength={1000}
                className="mt-1"
              />
            </div>

            {/* Honeypot invisible : un bot remplit ce champ, un humain non. */}
            <div className="absolute -left-[10000px] top-auto h-px w-px overflow-hidden" aria-hidden="true">
              <label htmlFor="access-website">Site</label>
              <input
                id="access-website"
                tabIndex={-1}
                autoComplete="off"
                value={form.website}
                onChange={(e) => update('website', e.target.value)}
              />
            </div>

            <label className="flex items-start gap-2 text-sm sm:col-span-2" htmlFor="access-consent">
              <input
                id="access-consent"
                type="checkbox"
                checked={form.consent}
                onChange={(e) => update('consent', e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
                required
              />
              <span className="leading-snug text-muted-foreground">
                J’accepte que mes données soient utilisées pour traiter ma demande. Elles sont
                conservées au maximum 12 mois.
              </span>
            </label>

            {error && (
              <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive sm:col-span-2">
                {error}
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          {sent ? (
            <Button type="button" onClick={close}>Fermer</Button>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={close} disabled={busy}>
                Annuler
              </Button>
              <Button type="submit" loading={busy}>Envoyer la demande</Button>
            </>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
