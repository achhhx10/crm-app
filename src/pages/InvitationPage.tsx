import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CheckCircle2, ShieldCheck } from 'lucide-react';
import {
  api,
  userFacingErrorMessage,
  type RecruitmentInvitationInfo,
} from '../lib/api';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import {
  PublicRecruitmentError,
  PublicRecruitmentLoading,
  PublicRecruitmentShell,
} from '../components/recruitment/PublicRecruitmentShell';

/**
 * Page PUBLIQUE ouverte par le lien d'invitation.
 *
 * La recrue saisit elle-même son nom, son téléphone, sa ville et son
 * consentement : l'agent qui a invité ne connaît que l'email. Le token est à
 * usage unique ; après confirmation, le même lien ne peut plus être rejoué.
 */
export function InvitationPage() {
  const { token = '' } = useParams<{ token: string }>();
  const [info, setInfo] = useState<RecruitmentInvitationInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [form, setForm] = useState({
    name: '',
    phone: '',
    city: '',
    consent: false,
  });

  useEffect(() => {
    let cancelled = false;
    if (!token) {
      setLoadError('Lien invalide ou expiré.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError('');
    api.recruitment.invitation(token)
      .then((data) => {
        if (cancelled) return;
        setInfo(data);
        setForm((current) => ({
          ...current,
          name: data.name ?? current.name,
          phone: data.phone ?? current.phone,
          city: data.city ?? current.city,
        }));
      })
      .catch((error) => {
        if (!cancelled) setLoadError(userFacingErrorMessage(error, 'Lien invalide ou expiré.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [token]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (form.name.trim().length < 2) return setFormError('Indiquez votre nom complet.');
    if (form.phone.replace(/\D/g, '').length < 6) return setFormError('Indiquez un téléphone valide.');
    if (form.city.trim().length < 2) return setFormError('Indiquez votre ville.');
    if (!form.consent) return setFormError('Le consentement est requis pour continuer.');

    setBusy(true);
    setFormError('');
    try {
      await api.recruitment.confirmInvitation(token, {
        name: form.name.trim(),
        phone: form.phone.trim(),
        city: form.city.trim(),
        consent: form.consent,
      });
      setSubmitted(true);
    } catch (error) {
      setFormError(userFacingErrorMessage(error, 'La confirmation a échoué. Réessayez.'));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <PublicRecruitmentLoading />;

  if (loadError) {
    return (
      <PublicRecruitmentShell>
        <PublicRecruitmentError
          title="Invitation indisponible"
          message={loadError}
        />
      </PublicRecruitmentShell>
    );
  }

  if (submitted || info?.status !== 'invited') {
    return (
      <PublicRecruitmentShell>
        <div className="space-y-4 text-center">
          <CheckCircle2 className="mx-auto h-10 w-10 text-success" aria-hidden="true" />
          <h1 className="font-display text-xl font-semibold tracking-[-0.03em]">
            {submitted ? 'Demande confirmée' : 'Invitation déjà traitée'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {submitted
              ? 'Merci. Votre dossier est transmis à un administrateur. Vous recevrez un email dès qu’il aura été étudié.'
              : 'Cette invitation a déjà été utilisée ou n’est plus active. Contactez votre administrateur si vous pensez qu’il s’agit d’une erreur.'}
          </p>
          <Link
            to="/login"
            className="inline-flex text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            Aller à la connexion
          </Link>
        </div>
      </PublicRecruitmentShell>
    );
  }

  return (
    <PublicRecruitmentShell>
      <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
        Invitation
      </span>
      <h1 className="mt-2 font-display text-2xl font-semibold tracking-[-0.03em]">
        Rejoindre l’équipe
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Confirmez vos informations pour que l’administrateur puisse étudier votre profil.
      </p>

      <div className="mt-4 flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
        <ShieldCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 truncate">
          Invitation pour <span className="font-medium">{info?.emailMasked}</span>
        </span>
      </div>

      <form onSubmit={submit} className="mt-5 space-y-3" noValidate>
        <div>
          <label htmlFor="invite-name" className="text-sm font-medium">Nom complet</label>
          <Input
            id="invite-name"
            value={form.name}
            onChange={(e) => { setForm((f) => ({ ...f, name: e.target.value })); setFormError(''); }}
            placeholder="Prénom Nom"
            autoComplete="name"
            required
            className="mt-1"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="invite-phone" className="text-sm font-medium">Téléphone</label>
            <Input
              id="invite-phone"
              type="tel"
              value={form.phone}
              onChange={(e) => { setForm((f) => ({ ...f, phone: e.target.value })); setFormError(''); }}
              placeholder="+41 79 000 00 00"
              autoComplete="tel"
              required
              className="mt-1"
            />
          </div>
          <div>
            <label htmlFor="invite-city" className="text-sm font-medium">Ville</label>
            <Input
              id="invite-city"
              value={form.city}
              onChange={(e) => { setForm((f) => ({ ...f, city: e.target.value })); setFormError(''); }}
              placeholder="Genève"
              autoComplete="address-level2"
              required
              className="mt-1"
            />
          </div>
        </div>

        <label className="flex items-start gap-2 text-sm" htmlFor="invite-consent">
          <input
            id="invite-consent"
            type="checkbox"
            checked={form.consent}
            onChange={(e) => { setForm((f) => ({ ...f, consent: e.target.checked })); setFormError(''); }}
            className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
            required
          />
          <span className="leading-snug text-muted-foreground">
            J’accepte que mes données soient utilisées pour traiter ma candidature. Elles sont
            conservées au maximum 12 mois.
          </span>
        </label>

        {formError && (
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {formError}
          </p>
        )}

        <Button type="submit" className="w-full" loading={busy}>
          Confirmer ma demande
        </Button>
      </form>
    </PublicRecruitmentShell>
  );
}
