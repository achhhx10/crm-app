import React, { useCallback, useEffect, useState } from 'react';
import { Mail, Send, UserPlus, X } from 'lucide-react';
import {
  api,
  userFacingErrorMessage,
  type RecruitmentAgentOverview,
  type RecruitmentCandidateView,
} from '../../lib/api';
import { formatDate } from '../../lib/utils';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { useToast } from '../ui/toast';
import { RecruitmentStatusBadge } from './RecruitmentStatusBadge';

/**
 * Carte agent « Mes invitations ».
 *
 * L'agent N1 ne saisit QUE l'email : la recrue complète elle-même son nom,
 * son téléphone et sa ville. Le serveur applique le quota de 5 invitations
 * par jour et l'unicité de l'email ; l'interface ne fait que refléter son
 * compteur, jamais un total recalculé côté navigateur.
 */
export function AgentInvitationsCard({ canInvite }: { canInvite: boolean }) {
  const { toast } = useToast();
  const [overview, setOverview] = useState<RecruitmentAgentOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [email, setEmail] = useState('');
  const [inviting, setInviting] = useState(false);
  const [formError, setFormError] = useState('');
  const [cancelTarget, setCancelTarget] = useState<RecruitmentCandidateView | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setOverview(await api.recruitment.mine());
    } catch (error) {
      setLoadError(userFacingErrorMessage(error, 'Les invitations sont indisponibles.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canInvite) void load();
  }, [canInvite, load]);

  if (!canInvite) return null;

  const quota = overview?.quota ?? { limit: 5, usedToday: 0 };
  const quotaReached = quota.usedToday >= quota.limit;

  const invite = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inviting) return;
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setFormError('Indiquez un email valide.');
      return;
    }
    setInviting(true);
    setFormError('');
    try {
      const result = await api.recruitment.invite(value);
      setEmail('');
      toast(
        result.replayed
          ? 'Cette invitation est déjà en cours.'
          : 'Invitation envoyée. La recrue va recevoir un lien.',
        result.replayed ? 'info' : 'success',
      );
      await load();
    } catch (error) {
      setFormError(userFacingErrorMessage(error, 'L’invitation n’a pas pu être envoyée.'));
    } finally {
      setInviting(false);
    }
  };

  const cancel = async () => {
    if (!cancelTarget) return;
    try {
      await api.recruitment.cancel(cancelTarget.id);
      toast('Invitation annulée.', 'success');
      await load();
    } catch (error) {
      toast(userFacingErrorMessage(error, 'Annulation impossible.'), 'error');
      throw error;
    }
  };

  const invitations = overview?.invitations ?? [];

  return (
    <>
      <Card data-testid="agent-invitations" className="border-border">
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center gap-2">
            <UserPlus className="h-4 w-4 text-primary" aria-hidden="true" />
            Mes invitations
            <span className="ml-auto text-xs font-normal text-muted-foreground">
              {quota.usedToday}/{quota.limit} aujourd’hui
            </span>
          </CardTitle>
          <CardDescription>
            Invitez un futur prospecteur en saisissant uniquement son email. Il complétera son
            profil et un administrateur validera la demande.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={invite} className="flex flex-col gap-2 sm:flex-row" noValidate>
            <div className="min-w-0 flex-1">
              <label htmlFor="invite-email" className="sr-only">Email de la recrue</label>
              <Input
                id="invite-email"
                type="email"
                value={email}
                onChange={(e) => { setEmail(e.target.value); if (formError) setFormError(''); }}
                placeholder="prenom.nom@exemple.ch"
                autoComplete="off"
                disabled={quotaReached || inviting}
                required
              />
            </div>
            <Button type="submit" loading={inviting} disabled={quotaReached}>
              <Send className="mr-2 h-4 w-4" aria-hidden="true" />
              Inviter
            </Button>
          </form>

          {quotaReached && (
            <p className="text-xs text-muted-foreground">
              Quota atteint : {quota.limit} invitations par jour. Vous pourrez inviter à nouveau
              demain.
            </p>
          )}
          {formError && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </p>
          )}

          {loadError && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {loadError}{' '}
              <button type="button" className="font-medium underline" onClick={() => void load()}>
                Réessayer
              </button>
            </div>
          )}

          {loading && !overview ? (
            <p className="py-3 text-sm text-muted-foreground">Chargement des invitations…</p>
          ) : invitations.length === 0 ? (
            <EmptyState
              variant="inline"
              icon={Mail}
              title="Aucune invitation"
              description="La première invitation apparaîtra ici avec son statut. Les 20 plus récentes sont affichées."
              className="border border-dashed"
            />
          ) : (
            <ul className="divide-y divide-border rounded-md border border-border">
              {invitations.map((invitation) => (
                <li key={invitation.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {invitation.name || invitation.email}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {invitation.name ? invitation.email : 'En attente de ses informations'}
                      {invitation.city ? ` · ${invitation.city}` : ''}
                      {' · '}
                      {formatDate(invitation.createdAt)}
                    </p>
                  </div>
                  <RecruitmentStatusBadge status={invitation.status} />
                  {invitation.status === 'invited' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      onClick={() => setCancelTarget(invitation)}
                    >
                      <X className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                      Annuler
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={cancelTarget !== null}
        title="Annuler cette invitation ?"
        description={
          cancelTarget
            ? `Le lien envoyé à ${cancelTarget.email} ne fonctionnera plus. La recrue pourra être réinvitée plus tard.`
            : undefined
        }
        confirmLabel="Annuler l’invitation"
        destructive
        onConfirm={cancel}
        onClose={() => setCancelTarget(null)}
      />
    </>
  );
}
