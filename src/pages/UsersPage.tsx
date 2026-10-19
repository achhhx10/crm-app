import React, { useEffect, useMemo, useState } from 'react';
import { api, type TeamUser } from '../lib/api';
import { formatDate, formatDateTime } from '../lib/utils';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { Card, CardContent } from '../components/ui/card';
import { Dialog, DialogHeader, DialogTitle, DialogFooter } from '../components/ui/dialog';
import { RoleBadge } from '../components/ui/status-badges';
import { Badge } from '../components/ui/badge';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { useToast } from '../components/ui/toast';
import { Plus, Pencil, UserX, RotateCcw, CircleCheck, Trash2, AlertTriangle } from 'lucide-react';

/**
 * Largeur de la colonne « État ». Volontairement fixe : avec une largeur
 * automatique, une ligne affichant une date ferait s'étirer la colonne et
 * décaler tous les noms en dessous. Le même bloc est posé sur le <th> ET sur
 * une <div> dans la cellule : la première donne l'intention, la seconde
 * impose la largeur minimale réelle (seul un contenu non-réductible la fixe
 * vraiment en layout auto).
 */
const ETAT_COL = 'w-[13rem]';

/**
 * Badge d'état du compte.
 *
 * Deux badges de couleur pleine et non interchangeables : Actif en vert,
 * Désactivé en rouge avec la date de coupure. Un texte gris sur fond gris
 * obligeait à lire chaque ligne ; ici c'est la couleur qui répond à la
 * question « ce compte travaille-t-il encore ? », et la date répond à « depuis
 * quand ? » — les deux informations que la colonne doit porter.
 */
function AccountStateBadge({ disabledAt }: { disabledAt: string | null | undefined }) {
  if (!disabledAt) {
    return (
      <Badge variant="success" className="whitespace-nowrap">
        <span className="flex items-center gap-1">
          <CircleCheck className="h-3 w-3" /> Actif
        </span>
      </Badge>
    );
  }
  return (
    <Badge
      variant="destructive"
      className="whitespace-nowrap"
      title={`Compte désactivé le ${formatDateTime(disabledAt)}`}
    >
      <span className="flex items-center gap-1">
        <UserX className="h-3 w-3" /> Désactivé · {formatDate(disabledAt)}
      </span>
    </Badge>
  );
}

export function UsersPage() {
  const { toast } = useToast();
  const currentUser = JSON.parse(localStorage.getItem('crm_user') || '{}');
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [disableTarget, setDisableTarget] = useState<TeamUser | null>(null);
  /**
   * Suppression DÉFINITIVE. Le nom saisi est la garde : il doit correspondre
   * exactement à celui du compte, pour qu'un clic réflexe ne suffise pas.
   */
  const [purgeTarget, setPurgeTarget] = useState<TeamUser | null>(null);
  const [purgeName, setPurgeName] = useState('');
  const [purging, setPurging] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'demarcheur' });
  const [formError, setFormError] = useState('');
  const [editingUser, setEditingUser] = useState<TeamUser | null>(null);
  const [editForm, setEditForm] = useState({ name: '', email: '', role: 'demarcheur', password: '' });
  const [editError, setEditError] = useState('');
  const [enabling, setEnabling] = useState(false);
  const [actingId, setActingId] = useState<number | null>(null);

  useEffect(() => {
    loadUsers();
  }, []);

  const fetchUsers = async () => {
    const data = await api.auth.users();
    setUsers(Array.isArray(data) ? data : []);
  };

  const loadUsers = async () => {
    setLoading(true);
    try {
      await fetchUsers();
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Recharge la liste SANS repasser par l'état `loading`.
   *
   * `loading` remplace toute la page par « Chargement… ». L'utiliser après une
   * action en ligne (réactiver un seul compte) ferait clignoter l'écran entier
   * et fermer le dialogue d'édition en cours — pour un changement d'une ligne.
   */
  const refreshUsers = async () => {
    try {
      await fetchUsers();
    } catch (err) {
      console.error(err);
    }
  };

  const disabledCount = useMemo(
    () => users.filter((u) => !u.disabledAt).length,
    [users],
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    try {
      await api.auth.createUser(form);
      setShowForm(false);
      setForm({ name: '', email: '', password: '', role: 'demarcheur' });
      refreshUsers();
      toast('Utilisateur créé', 'success');
    } catch (err: any) {
      toast("Erreur lors de la création de l'utilisateur", 'error');
      setFormError(err?.message || "Erreur lors de la création");
    }
  };

  const openEdit = (u: TeamUser) => {
    setEditingUser(u);
    setEditForm({ name: u.name, email: u.email, role: u.role || 'demarcheur', password: '' });
    setEditError('');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setEditError('');
    const payload: { name: string; email: string; role: string; password?: string } = {
      name: editForm.name,
      email: editForm.email,
      role: editForm.role,
    };
    if (editForm.password) payload.password = editForm.password;
    try {
      await api.auth.updateUser(editingUser.id, payload);
      setEditingUser(null);
      refreshUsers();
      toast('Utilisateur modifié', 'success');
    } catch (err: any) {
      setEditError(err?.message || 'Erreur lors de la modification');
    }
  };

  /**
   * Désactivation — et NON une suppression.
   *
   * Le nom de la fonction dit ce que fait le bouton : c'était le défaut de
   * l'écran, qui annonçait une disparition que le serveur ne produisait plus.
   * Le message de confirmation passe par le ConfirmDialog, qui dit en clair ce
   * qui est conservé et que l'opération est réversible.
   */
  const doDisableUser = async () => {
    if (!disableTarget) return;
    try {
      await api.auth.disableUser(disableTarget.id);
      await refreshUsers();
      toast('Compte désactivé — portefeuille et historique conservés', 'success');
    } catch (err: any) {
      toast(err?.message || 'Erreur lors de la désactivation', 'error');
      throw err;
    }
  };

  /** Réactivation : pas de confirmation, c'est l'annulation de la désactivation. */
  const doEnableUser = async (u: TeamUser) => {
    setActingId(u.id);
    try {
      await api.auth.enableUser(u.id);
      // On relit la roster plutôt que de deviner l'état localement : l'écran
      // doit refléter la base, pas notre hypothèse.
      await refreshUsers();
      toast('Compte réactivé — il peut de nouveau se connecter et recevoir des prospects', 'success');
    } catch (err: any) {
      toast(err?.message || 'Erreur lors de la réactivation', 'error');
    } finally {
      setActingId(null);
    }
  };

  /**
   * Suppression DÉFINITIVE. Irréversible — d'où le nom exact à saisir.
   *
   * Le message de succès annonce ce qui a été CONSERVÉ : c'est la réponse à la
   * seule question qui compte après un effacement (« est-ce que j'ai perdu
   * l'historique ? »). Le serveur renvoie les comptes réels, on ne les invente
   * pas ici.
   */
  const doPurgeUser = async () => {
    if (!purgeTarget) return;
    setPurging(true);
    setPurgeError(null);
    try {
      const res = await api.auth.purgeUser(purgeTarget.id, purgeName.trim());
      setPurgeTarget(null);
      setPurgeName('');
      await refreshUsers();
      toast(
        `${res.nom} supprimé définitivement — ${res.preserved.notes} note(s) et ${res.preserved.auditLines} ligne(s) de journal restent signées à son nom`,
        'success',
      );
    } catch (err: any) {
      setPurgeError(err?.message || 'Suppression impossible');
    } finally {
      setPurging(false);
    }
  };

  /** Réactivation depuis le dialogue d'édition : la boîte bascule sur place. */  const handleEnableFromDialog = async () => {
    if (!editingUser) return;
    setEnabling(true);
    setEditError('');
    try {
      await api.auth.enableUser(editingUser.id);
      await refreshUsers();
      setEditingUser({ ...editingUser, disabledAt: null });
      toast('Compte réactivé — son portefeuille historique redevient actif', 'success');
    } catch (err: any) {
      setEditError(err?.message || 'Erreur lors de la réactivation');
    } finally {
      setEnabling(false);
    }
  };

  if (loading) {
    return <div className="flex items-center justify-center h-64"><div className="animate-pulse text-muted-foreground">Chargement...</div></div>;
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-muted-foreground">
          {users.length} compte(s)
          {disabledCount > 0 && (
            <> — dont <span className="font-medium text-destructive">{disabledCount} désactivé(s)</span>, toujours listés et réactivables</>
          )}
        </span>
        <Button onClick={() => { setFormError(''); setShowForm(true); }}>
          <Plus className="h-4 w-4 mr-1" /> Ajouter un utilisateur
        </Button>
      </div>

      <Card>
        <CardContent className="p-0 overflow-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Nom</th>
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Email</th>
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Rôle</th>
                <th className={`h-10 px-4 text-left font-medium text-muted-foreground ${ETAT_COL}`}>État</th>
                <th className="h-10 px-4 text-right font-medium text-muted-foreground">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const active = !u.disabledAt;
                const isSelf = u.id === currentUser.id;
                return (
                  <tr key={u.id} className="border-b transition-colors hover:bg-muted/50">
                    <td className="px-4 py-3 font-medium">{u.name}</td>
                    <td className="px-4 py-3 text-muted-foreground">{u.email}</td>
                    <td className="px-4 py-3">
                      <RoleBadge role={u.role} />
                    </td>
                    <td className="px-4 py-3">
                      <div className={ETAT_COL}>
                        <AccountStateBadge disabledAt={u.disabledAt} />
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7" title={`Modifier ${u.name}`}
                          onClick={() => openEdit(u)}>
                          <Pencil className="h-3 w-3" />
                        </Button>
                        {/* Le serveur refuse l'auto-désactivation comme l'auto-réactivation :
                            on n'affiche donc pas de bouton sur sa propre ligne plutôt que d'en
                            afficher un qui échouerait. */}
                        {!isSelf && (
                          <>
                            {active ? (
                              <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7"
                                title={`Désactiver le compte de ${u.name}`}
                                onClick={() => setDisableTarget(u)}>
                                <UserX className="h-3 w-3 text-destructive" />
                              </Button>
                            ) : (
                              <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7"
                                disabled={actingId === u.id}
                                title={`Réactiver le compte de ${u.name}`}
                                onClick={() => doEnableUser(u)}>
                                <RotateCcw className="h-3 w-3 text-success" />
                              </Button>
                            )}
                            {/* Suppression DÉFINITIVE : réservée aux démarcheurs.
                                Le serveur refuse aussi les admins et les comptes
                                qui détiennent encore des prospects actifs — le
                                bouton n'annonce donc jamais un refus certain. */}
                            {u.role !== 'admin' && (
                              <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7"
                                title={`Supprimer définitivement le compte de ${u.name}`}
                                onClick={() => { setPurgeTarget(u); setPurgeName(''); setPurgeError(null); }}>
                                <Trash2 className="h-3 w-3 text-destructive" />
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {users.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-center py-8 text-muted-foreground">Aucun utilisateur</td>
                </tr>
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Dialog open={showForm} onClose={() => { setShowForm(false); setFormError(''); }}>
        <DialogHeader>
          <DialogTitle>Ajouter un utilisateur</DialogTitle>
        </DialogHeader>
        {formError && (
          <div className="mt-3 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {formError}
          </div>
        )}
        <form onSubmit={handleCreate} className="space-y-4 mt-4">
          <div>
            <label className="text-sm font-medium">Nom *</label>
            <Input value={form.name} onChange={e => setForm({...form, name: e.target.value})} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Email *</label>
            <Input type="email" value={form.email} onChange={e => setForm({...form, email: e.target.value})} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Mot de passe *</label>
            <Input type="password" value={form.password} onChange={e => setForm({...form, password: e.target.value})} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Rôle</label>
            <Select value={form.role} onChange={e => setForm({...form, role: e.target.value})} className="mt-1">
              <option value="demarcheur">Démarcheur</option>
              <option value="admin">Admin</option>
            </Select>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => { setShowForm(false); setFormError(''); }}>Annuler</Button>
            <Button type="submit">Créer</Button>
          </DialogFooter>
        </form>
      </Dialog>

      <Dialog open={!!editingUser} onClose={() => setEditingUser(null)}>
        <DialogHeader>
          <DialogTitle>Modifier l'utilisateur</DialogTitle>
        </DialogHeader>
        {editError && (
          <div className="mt-3 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {editError}
          </div>
        )}
        <form onSubmit={handleSaveEdit} className="space-y-4 mt-4">
          {/* L'état du compte est dans le dialogue, pas seulement dans la liste :
              c'est ici qu'on vient chercher « ce rep est-il encore actif ? », et
              c'est ici qu'on le réactive. */}
          {editingUser && (
            !editingUser.disabledAt ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm">
                <span className="flex items-center gap-2 font-medium text-success">
                  <CircleCheck className="h-4 w-4" /> Compte actif
                </span>
                <span className="text-xs text-muted-foreground">
                  il peut se connecter et recevoir des prospects
                </span>
              </div>
            ) : (
              <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-2 font-medium text-destructive">
                    <UserX className="h-4 w-4" /> Compte désactivé
                  </span>
                  <span className="text-xs text-muted-foreground">
                    depuis le {formatDateTime(editingUser.disabledAt)}
                  </span>
                </div>
                <p className="mt-2 text-muted-foreground">
                  Ce compte ne peut plus se connecter — sa session a été coupée dès la
                  désactivation — et il ne peut plus recevoir de prospects. Ses appels, ses notes,
                  ses rendez-vous et son portefeuille restent conservés et rattachés à lui.
                </p>
                <Button type="button" variant="outline" className="mt-3" disabled={enabling}
                  onClick={handleEnableFromDialog}>
                  <RotateCcw className="h-4 w-4 mr-1" />
                  {enabling ? 'Réactivation…' : 'Réactiver ce compte'}
                </Button>
                <p className="mt-2 text-xs text-muted-foreground">
                  La réactivation rend son portefeuille historique à l'identique : mêmes prospects,
                  mêmes comptes, il recommence simplement à les traiter.
                </p>
              </div>
            )
          )}
          <div>
            <label className="text-sm font-medium">Nom *</label>
            <Input value={editForm.name} onChange={e => setEditForm({...editForm, name: e.target.value})} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Email *</label>
            <Input type="email" value={editForm.email} onChange={e => setEditForm({...editForm, email: e.target.value})} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Mot de passe</label>
            <Input
              type="password"
              value={editForm.password}
              onChange={e => setEditForm({...editForm, password: e.target.value})}
              placeholder="Laisser vide pour conserver le mot de passe actuel"
              className="mt-1"
            />
          </div>
          <div>
            <label className="text-sm font-medium">Rôle</label>
            <Select
              value={editForm.role}
              onChange={e => setEditForm({...editForm, role: e.target.value})}
              disabled={editingUser?.id === currentUser.id}
              className="mt-1"
            >
              <option value="demarcheur">Démarcheur</option>
              <option value="admin">Admin</option>
            </Select>
            {editingUser?.id === currentUser.id && (
              <p className="text-xs text-muted-foreground mt-1">Vous ne pouvez pas modifier votre propre rôle.</p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditingUser(null)}>Annuler</Button>
            <Button type="submit">Enregistrer</Button>
          </DialogFooter>
        </form>
      </Dialog>

      <ConfirmDialog
        open={disableTarget !== null}
        title={`Désactiver le compte de "${disableTarget?.name}" ?`}
        description={
          "Le compte n'est pas supprimé : il reste dans l'historique.\n\n" +
          "• Son portefeuille de prospects, ses appels, ses notes et ses rendez-vous sont conservés et restent rattachés à lui.\n" +
          "• Il ne peut plus se connecter, et sa session en cours est coupée immédiatement.\n" +
          "• Il ne peut plus recevoir de prospects tant qu'il est désactivé.\n\n" +
          "L'opération est réversible : « Réactiver » dans la colonne État lui rend son portefeuille à l'identique."
        }
        confirmLabel="Désactiver le compte"
        destructive
        onConfirm={doDisableUser}
        onClose={() => setDisableTarget(null)}
      />

      {/* --- Suppression DÉFINITIVE -------------------------------------------
          Le nom exact à recopier est la seule garde qui distingue un geste
          réfléchi d'un clic réflexe. L'écran dit aussi ce qui SURVIT : c'est la
          question que se pose l'administrateur au moment d'effacer, et la
          réponse est « tout l'historique, signé ». */}
      <Dialog open={purgeTarget !== null} onClose={() => { if (!purging) { setPurgeTarget(null); setPurgeName(''); setPurgeError(null); } }}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            Supprimer définitivement "{purgeTarget?.name}" ?
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Cette action est <strong>irréversible</strong> : le compte disparaît de la base et ne peut pas être réactivé.
          </p>

          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3">
            <p className="font-medium">Ce qui est conservé</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
              <li>ses <strong>notes</strong>, toujours signées à son nom ;</li>
              <li>ses <strong>modifications de fiche</strong> dans le journal, avec son nom ;</li>
              <li>ses <strong>appels, rendez-vous et changements d'étape</strong>, toujours nominatifs.</li>
            </ul>
          </div>

          {(purgeTarget?.prospectsActifs ?? 0) > 0 && (
            <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
              Ce compte détient encore <strong>{purgeTarget?.prospectsActifs}</strong> prospect(s) actif(s) :
              la suppression sera refusée. Réattribuez-les d'abord depuis « Prospects ».
            </p>
          )}

          <div>
            <label htmlFor="purge-name" className="text-sm font-medium">
              Recopiez le nom exact pour confirmer
            </label>
            <Input
              id="purge-name"
              value={purgeName}
              onChange={(e) => setPurgeName(e.target.value)}
              placeholder={purgeTarget?.name ?? ''}
              autoComplete="off"
              className="mt-1"
            />
          </div>

          {purgeError && <p className="text-sm text-destructive">{purgeError}</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={purging}
            onClick={() => { setPurgeTarget(null); setPurgeName(''); setPurgeError(null); }}>
            Annuler
          </Button>
          <Button type="button" variant="destructive" disabled={purging || purgeName.trim() !== (purgeTarget?.name ?? '')}
            onClick={doPurgeUser}>
            {purging ? 'Suppression…' : 'Supprimer définitivement'}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
