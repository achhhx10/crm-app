import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, userFacingErrorMessage, type Team, type TeamUser } from '../lib/api';
import { useAuth } from '../lib/auth';
import { normalizeRole } from '../lib/permissions';
import { formatDate, formatDateTime } from '../lib/utils';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { Card, CardContent } from '../components/ui/card';
import { Dialog, DialogHeader, DialogTitle, DialogFooter } from '../components/ui/dialog';
import { Badge } from '../components/ui/badge';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ErrorState } from '../components/ui/error-state';
import { useToast } from '../components/ui/toast';
import { CandidateTestsPanel } from '../components/admin/CandidateTestsPanel';
import {
  Plus,
  Pencil,
  UserX,
  RotateCcw,
  CircleCheck,
  Trash2,
  AlertTriangle,
  KeyRound,
  ShieldOff,
  Eye,
  Copy,
  Check,
  Shield,
  User,
  UsersRound,
  X,
  UserCog,
} from 'lucide-react';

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
 * V1 — L'ERREUR N'EST PAS « 0 COMPTE ».
 *
 * Avant, `loadPage` avalait l'échec (`console.error`) et l'écran affichait
 * « 0 compte(s) » avec un tableau vide. Un admin pouvait croire que son
 * organisation n'avait plus aucun compte alors que l'API était simplement
 * injoignable.
 */
export type UsersViewState = 'loading' | 'error' | 'empty' | 'table';

export function usersViewState(
  loading: boolean,
  count: number,
  error: string | null,
): UsersViewState {
  if (loading) return 'loading';
  if (error && count === 0) return 'error';
  return count === 0 ? 'empty' : 'table';
}

export function usersLoadErrorMessage(error: unknown): string {
  return userFacingErrorMessage(error, 'Impossible de charger les comptes. Réessayez.');
}

/** État d'échec plein page — jamais de compteur ni de tableau vide. */
export function UsersLoadFailure({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <ErrorState
      title="Impossible de charger les comptes"
      description={message}
      onRetry={onRetry}
    />
  );
}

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

/**
 * Rôle canonique, affiché Admin/Agent.
 *
 * On ne réutilise pas `RoleBadge` de `status-badges.tsx` : ce composant
 * affiche encore « Démarcheur » pour tout rôle non-admin, un libellé que le
 * serveur ne renvoie plus depuis F0.2. Le corriger là-bas toucherait d'autres
 * écrans hors périmètre ; ici, la colonne est la source de vérité.
 */
function CanonicalRoleBadge({ role }: { role: string | null | undefined }) {
  const canonical = normalizeRole(role);
  if (canonical === 'admin') {
    return (
      <Badge className="whitespace-nowrap">
        <span className="flex items-center gap-1">
          <Shield className="h-3 w-3" /> Admin
        </span>
      </Badge>
    );
  }
  if (canonical === 'manager') {
    return (
      <Badge variant="warning" className="whitespace-nowrap">
        <span className="flex items-center gap-1">
          <UserCog className="h-3 w-3" /> Manager
        </span>
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="whitespace-nowrap">
      <span className="flex items-center gap-1">
        <User className="h-3 w-3" /> Agent
      </span>
    </Badge>
  );
}

/**
 * AVERTISSEMENT DE PÉRIMÈTRE MANAGER — BLOQUANT.
 *
 * Un manager sans département ne « voit rien » : il voit TOUS les agents de son
 * pays (cf. server/services/manager.ts). C'est exactement l'inverse de ce qu'un
 * admin croit accorder en cochant « Manager », donc on ne le laisse pas passer
 * en silence. Le bouton de soumission est désactivé tant qu'aucun département
 * n'est choisi, et le serveur refuse la requête même si l'UI est contournée.
 */
export function ManagerScopeNotice({
  role,
  departmentId,
  country,
  action = 'création',
}: {
  role: string;
  departmentId: string;
  country: string;
  action?: 'création' | 'enregistrement';
}) {
  if (normalizeRole(role) !== 'manager' || departmentId) return null;
  return (
    <div
      role="alert"
      data-testid="manager-scope-warning"
      className="rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm"
    >
      <p className="flex items-center gap-2 font-medium">
        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        Périmètre manager incomplet — {action} bloquée
      </p>
      <p className="mt-1 text-muted-foreground">
        Sans département, ce manager verrait <strong>TOUS les départements de {country || 'son pays'}</strong>,
        pas seulement son équipe. Choisissez un département pour définir son périmètre réel.
      </p>
    </div>
  );
}

/**
 * Conséquences de la suppression d'un département, nommées explicitement.
 * Exporté pour être figé par un test de rendu : le nom du département et les
 * deux conséquences (irréversibilité, refus si encore utilisé) doivent rester
 * visibles avant le clic.
 */
export function departmentDeleteDescription(name: string): string {
  return (
    `Le département "${name}" sera supprimé définitivement et ne pourra plus être choisi pour aucun compte.\n\n` +
    "• Le serveur refuse la suppression tant qu'un compte (agent ou manager) y est rattaché : réaffectez-le d'abord.\n" +
    "• Il ne pourra plus servir de périmètre de manager : un manager devra être rattaché à un autre département.\n\n" +
    "Cette action est irréversible et sera tracée dans le journal d'audit."
  );
}

/** Confirmation de suppression d'un département — jamais un clic direct. */
export function DepartmentDeleteDialog({
  department,
  onConfirm,
  onClose,
}: {
  department: { id: number; name: string } | null;
  onConfirm: () => Promise<unknown> | unknown;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      open={department !== null}
      title={`Supprimer le département "${department?.name ?? ''}" ?`}
      description={departmentDeleteDescription(department?.name ?? '')}
      confirmLabel="Supprimer le département"
      destructive
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}

type FormState = {
  name: string;
  email: string;
  password: string;
  role: 'admin' | 'agent' | 'manager';
  teamId: string;
  departmentId: string;
  country: string;
  /** Droit de conclure (flag administratif, distinct de la certification). */
  canClose: boolean;
};

const EMPTY_FORM: FormState = {
  name: '', email: '', password: '', role: 'agent', teamId: '', departmentId: '', country: 'CH', canClose: false,
};

function formFromUser(user: TeamUser): FormState {
  return {
    name: user.name,
    email: user.email,
    role: normalizeRole(user.role),
    password: '',
    teamId: user.teamId ? String(user.teamId) : '',
    departmentId: user.departmentId ? String(user.departmentId) : '',
    country: user.country ?? 'CH',
    canClose: user.canClose === true,
  };
}

export function UsersPage() {
  const { toast } = useToast();
  const { user: currentUser } = useAuth();
  const currentUserId = currentUser?.id;

  const [users, setUsers] = useState<TeamUser[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Array<{ id: number; name: string }>>([]);
  const [loading, setLoading] = useState(true);
  /** Échec du chargement initial ou d'un rafraîchissement (liste conservée). */
  const [loadError, setLoadError] = useState<string | null>(null);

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
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [formError, setFormError] = useState('');
  const [editingUser, setEditingUser] = useState<TeamUser | null>(null);
  const [editForm, setEditForm] = useState<FormState>(EMPTY_FORM);
  const [editError, setEditError] = useState('');
  const [enabling, setEnabling] = useState(false);
  const [actingId, setActingId] = useState<number | null>(null);

  // --- Réinitialisation de mot de passe ---------------------------------
  const [resetTarget, setResetTarget] = useState<TeamUser | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetResult, setResetResult] = useState<{
    name: string;
    email: string;
    temporaryPassword?: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  // --- Révocation de sessions -------------------------------------------
  const [revokeTarget, setRevokeTarget] = useState<TeamUser | null>(null);

  // --- Équipes -----------------------------------------------------------
  const [teamsOpen, setTeamsOpen] = useState(false);
  const [departmentsOpen, setDepartmentsOpen] = useState(false);
  const [departmentName, setDepartmentName] = useState('');
  const [departmentError, setDepartmentError] = useState<string | null>(null);
  const [departmentBusy, setDepartmentBusy] = useState(false);
  /** Suppression destructive : passe TOUJOURS par une confirmation nommée. */
  const [departmentToDelete, setDepartmentToDelete] = useState<{ id: number; name: string } | null>(null);
  const [newTeamName, setNewTeamName] = useState('');
  const [teamBusy, setTeamBusy] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [renamingTeamId, setRenamingTeamId] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [teamDeleteTarget, setTeamDeleteTarget] = useState<Team | null>(null);

  useEffect(() => {
    void loadPage();
  }, []);

  const fetchUsers = async () => {
    const data = await api.auth.users();
    setUsers(Array.isArray(data) ? data : []);
  };

  const fetchTeams = async () => {
    const data = await api.auth.teams();
    setTeams(Array.isArray(data) ? data : []);
  };

  const fetchDepartments = async () => {
    const data = await api.auth.departments();
    setDepartments(Array.isArray(data) ? data : []);
  };

  const loadPage = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      await Promise.all([fetchUsers(), fetchTeams(), fetchDepartments()]);
    } catch (err) {
      // Une panne doit être DITE. Le render ci-dessous choisit entre l'état
      // plein page (aucune donnée) et le bandeau persistant (liste déjà lue).
      setLoadError(usersLoadErrorMessage(err));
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

  const refreshTeams = async () => {
    try {
      await fetchTeams();
    } catch (err) {
      console.error(err);
    }
  };

  const createDepartment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (departmentBusy) return;
    const name = departmentName.trim();
    if (!name) {
      setDepartmentError('Le nom du département est requis.');
      return;
    }
    setDepartmentBusy(true);
    setDepartmentError(null);
    try {
      await api.auth.createDepartment(name);
      setDepartmentName('');
      await fetchDepartments();
      toast('Département créé.', 'success');
    } catch (err: any) {
      setDepartmentError(err?.message || 'Création impossible');
    } finally {
      setDepartmentBusy(false);
    }
  };

  /**
   * Suppression d'un département — TOUJOURS confirmée par
   * `DepartmentDeleteDialog`. On relance l'erreur après le toast pour que la
   * boîte de confirmation reste ouverte (ConfirmDialog ne se ferme que sur
   * succès) et que l'admin puisse corriger sans avoir perdu son contexte.
   */
  const deleteDepartment = async (id: number, name: string) => {
    try {
      await api.auth.deleteDepartment(id);
      await fetchDepartments();
      toast(`Département « ${name} » supprimé`, 'success');
    } catch (err: any) {
      toast(err?.message || 'Suppression impossible', 'error');
      throw err;
    }
  };

  const activeCount = useMemo(
    () => users.filter((u) => !u.disabledAt).length,
    [users],
  );

  const teamNames = useMemo(
    () => new Map(teams.map((team) => [team.id, team.name])),
    [teams],
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    // Backstop client : le serveur refuse aussi (400), mais autant ne pas
    // envoyer une requête dont on connaît déjà le verdict.
    if (form.role === 'manager' && !form.departmentId) {
      setFormError(
        'Un manager doit avoir un département : sans lui, son périmètre serait tout le pays.',
      );
      return;
    }
    try {
      await api.auth.createUser({
        name: form.name,
        email: form.email,
        password: form.password,
        role: form.role,
        teamId: form.teamId ? Number(form.teamId) : null,
        departmentId: form.departmentId ? Number(form.departmentId) : null,
        country: form.country,
      });
      setShowForm(false);
      setForm(EMPTY_FORM);
      await refreshUsers();
      toast('Utilisateur créé', 'success');
    } catch (err: any) {
      toast("Erreur lors de la création de l'utilisateur", 'error');
      setFormError(err?.message || 'Erreur lors de la création');
    }
  };

  const openEdit = (u: TeamUser) => {
    setEditingUser(u);
    setEditForm(formFromUser(u));
    setEditError('');
  };

  /**
   * Vrai quand CETTE édition ferait basculer le compte en manager « tout le
   * pays » : promotion en manager sans département, ou retrait du département
   * d'un manager qui en avait un. Une fiche de manager historique déjà sans
   * département reste modifiable (nom, mot de passe) sans élargir son accès.
   */
  const editWouldWidenManagerScope = editingUser !== null
    && editForm.role === 'manager'
    && !editForm.departmentId
    && (
      normalizeRole(editingUser.role) !== 'manager'
      || (editingUser.departmentId ?? null) !== null
    );

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setEditError('');
    const payload: {
      name: string;
      email: string;
      role: 'admin' | 'agent' | 'manager';
      password?: string;
      teamId: number | null;
      departmentId: number | null;
      country: string;
      canClose: boolean;
    } = {
      name: editForm.name,
      email: editForm.email,
      role: editForm.role,
      teamId: editForm.teamId ? Number(editForm.teamId) : null,
      departmentId: editForm.departmentId ? Number(editForm.departmentId) : null,
      country: editForm.country,
      canClose: editForm.canClose,
    };
    if (editForm.password) payload.password = editForm.password;
    if (editWouldWidenManagerScope) {
      setEditError(
        'Un manager doit avoir un département : sans lui, son périmètre serait tout le pays.',
      );
      return;
    }
    try {
      await api.auth.updateUser(editingUser.id, payload);
      setEditingUser(null);
      await refreshUsers();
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

  /** Réactivation depuis le dialogue d'édition : la boîte bascule sur place. */
  const handleEnableFromDialog = async () => {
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

  // --- Réinitialisation de mot de passe ---------------------------------
  const openReset = (u: TeamUser) => {
    setResetTarget(u);
    setResetError(null);
  };

  const doResetPassword = async () => {
    if (!resetTarget) return;
    setResetBusy(true);
    setResetError(null);
    try {
      const res = await api.auth.resetUserPassword(resetTarget.id);
      setResetResult({
        name: resetTarget.name,
        email: res.email,
        temporaryPassword: res.temporaryPassword,
      });
      setResetTarget(null);
      setCopied(false);
      toast('Mot de passe réinitialisé — toutes les sessions du compte ont été révoquées', 'success');
    } catch (err: any) {
      setResetError(err?.message || 'Réinitialisation impossible');
    } finally {
      setResetBusy(false);
    }
  };

  const copyTemporaryPassword = async () => {
    const value = resetResult?.temporaryPassword;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast('Mot de passe copié', 'success');
    } catch {
      toast('Copie impossible — sélectionnez le mot de passe à la main', 'error');
    }
  };

  // --- Révocation de sessions -------------------------------------------
  const doRevokeSessions = async () => {
    if (!revokeTarget) return;
    try {
      await api.auth.revokeUserSessions(revokeTarget.id);
      toast(
        `Sessions de ${revokeTarget.name} révoquées — il peut se reconnecter avec le même mot de passe`,
        'success',
      );
    } catch (err: any) {
      toast(err?.message || 'Révocation impossible', 'error');
      throw err;
    }
  };

  // --- Équipes -----------------------------------------------------------
  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newTeamName.trim();
    if (!name) return;
    setTeamBusy(true);
    setTeamError(null);
    try {
      await api.auth.createTeam(name);
      setNewTeamName('');
      await refreshTeams();
      toast(`Équipe « ${name} » créée`, 'success');
    } catch (err: any) {
      setTeamError(err?.message || "Création de l'équipe impossible");
    } finally {
      setTeamBusy(false);
    }
  };

  const saveTeamRename = async (team: Team) => {
    const name = renameValue.trim();
    if (!name || name === team.name) {
      setRenamingTeamId(null);
      return;
    }
    setTeamBusy(true);
    setTeamError(null);
    try {
      await api.auth.updateTeam(team.id, name);
      setRenamingTeamId(null);
      await refreshTeams();
      toast('Équipe renommée', 'success');
    } catch (err: any) {
      setTeamError(err?.message || "Renommage impossible");
    } finally {
      setTeamBusy(false);
    }
  };

  const doDeleteTeam = async () => {
    if (!teamDeleteTarget) return;
    try {
      await api.auth.deleteTeam(teamDeleteTarget.id);
      await Promise.all([refreshTeams(), refreshUsers()]);
      toast(`Équipe « ${teamDeleteTarget.name} » supprimée`, 'success');
    } catch (err: any) {
      toast(err?.message || "Suppression de l'équipe impossible", 'error');
      throw err;
    }
  };

  if (loading) {
    return <div className="flex items-center justify-center h-64"><div className="animate-pulse text-muted-foreground">Chargement...</div></div>;
  }

  // Aucune donnée lisible : l'erreur remplace la page, pas un « 0 compte(s) ».
  if (usersViewState(loading, users.length, loadError) === 'error') {
    return (
      <UsersLoadFailure
        message={loadError!}
        onRetry={() => void loadPage()}
      />
    );
  }

  return (
    <div className="space-y-4">
      {loadError && (
        <ErrorState
          variant="inline"
          title="Mise à jour des comptes impossible — liste conservée"
          description={loadError}
          onRetry={() => void loadPage()}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">
          {users.length} compte(s)
          {users.length - activeCount > 0 && (
            <> — dont <span className="font-medium text-destructive">{users.length - activeCount} désactivé(s)</span>, toujours listés et réactivables</>
          )}
        </span>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => { setTeamsOpen(true); setTeamError(null); }}>
            <UsersRound className="h-4 w-4 mr-1" /> Équipes
          </Button>
          <Button variant="outline" onClick={() => { setDepartmentsOpen(true); setDepartmentError(null); }}>
            <UserCog className="h-4 w-4 mr-1" /> Départements
          </Button>
          <Button onClick={() => { setFormError(''); setShowForm(true); }}>
            <Plus className="h-4 w-4 mr-1" /> Ajouter un utilisateur
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="p-0 overflow-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Nom</th>
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Email</th>
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Rôle</th>
                <th className="h-10 px-4 text-left font-medium text-muted-foreground">Équipe</th>
                <th className={`h-10 px-4 text-left font-medium text-muted-foreground ${ETAT_COL}`}>État</th>
                <th className="h-10 px-4 text-right font-medium text-muted-foreground">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const active = !u.disabledAt;
                const isSelf = u.id === currentUserId;
                const teamName = u.teamId ? teamNames.get(u.teamId) : null;
                return (
                  <tr key={u.id} className="border-b transition-colors hover:bg-muted/50">
                    <td className="px-4 py-3 font-medium">{u.name}</td>
                    <td className="px-4 py-3 text-muted-foreground">{u.email}</td>
                    <td className="px-4 py-3">
                      <CanonicalRoleBadge role={u.role} />
                      {u.canClose && (
                        <Badge variant="outline" className="ml-1 text-[11px] font-normal">
                          Droit de conclure
                        </Badge>
                      )}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {teamName ?? <span className="text-muted-foreground/60">Aucune</span>}
                    </td>
                    <td className="px-4 py-3">
                      <div className={ETAT_COL}>
                        <AccountStateBadge disabledAt={u.disabledAt} />
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-1">
                        {normalizeRole(u.role) === 'agent' && (
                          <Button asChild variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7"
                            title={`Voir ${u.name} en lecture seule`}>
                            <Link to={`/admin/agents/${u.id}`}>
                              <Eye className="h-3 w-3" />
                            </Link>
                          </Button>
                        )}
                        <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7" title={`Modifier ${u.name}`}
                          onClick={() => openEdit(u)}>
                          <Pencil className="h-3 w-3" />
                        </Button>
                        {/* Le serveur refuse l'auto-désactivation comme l'auto-réactivation :
                            on n'affiche donc pas de bouton sur sa propre ligne plutôt que d'en
                            afficher un qui échouerait. Réinitialiser son propre mot de passe ou
                            révoquer sa propre session est possible côté serveur, mais couperait
                            la session de l'admin en pleine opération : ces actions restent dans
                            « Paramètres » pour son propre compte. */}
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
                            <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7"
                              title={`Réinitialiser le mot de passe de ${u.name}`}
                              onClick={() => openReset(u)}>
                              <KeyRound className="h-3 w-3" />
                            </Button>
                            <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] h-7 w-7"
                              title={`Révoquer toutes les sessions de ${u.name}`}
                              onClick={() => setRevokeTarget(u)}>
                              <ShieldOff className="h-3 w-3" />
                            </Button>
                            {/* Suppression DÉFINITIVE : réservée aux agents.
                                Le serveur refuse aussi les admins et les comptes
                                qui détiennent encore des prospects actifs — le
                                bouton n'annonce donc jamais un refus certain. */}
                            {normalizeRole(u.role) !== 'admin' && (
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
                  <td colSpan={6} className="text-center py-8 text-muted-foreground">Aucun utilisateur</td>
                </tr>
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Dialog open={departmentsOpen} onClose={() => { if (!departmentBusy) setDepartmentsOpen(false); }}>
        <DialogHeader>
          <DialogTitle>Départements</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Les départements servent au périmètre des managers. Un département encore utilisé par
            un compte ne peut pas être supprimé.
          </p>
          {departmentError && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {departmentError}
            </p>
          )}
          <ul className="divide-y rounded-lg border">
            {departments.length === 0 ? (
              <li className="px-3 py-3 text-sm text-muted-foreground">Aucun département.</li>
            ) : departments.map((department) => (
              <li key={department.id} className="flex items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-sm">{department.name}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  title={`Supprimer le département ${department.name}`}
                  onClick={() => setDepartmentToDelete({ id: department.id, name: department.name })}
                  disabled={departmentBusy}
                >
                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                </Button>
              </li>
            ))}
          </ul>
          <form onSubmit={(event) => void createDepartment(event)} className="flex gap-2">
            <Input
              value={departmentName}
              onChange={(event) => setDepartmentName(event.target.value)}
              placeholder="Nom du département"
              maxLength={120}
              disabled={departmentBusy}
            />
            <Button type="submit" disabled={departmentBusy || !departmentName.trim()}>
              Ajouter
            </Button>
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDepartmentsOpen(false)} disabled={departmentBusy}>
              Fermer
            </Button>
          </DialogFooter>
        </div>
      </Dialog>

      <DepartmentDeleteDialog
        department={departmentToDelete}
        onConfirm={() => departmentToDelete
          ? deleteDepartment(departmentToDelete.id, departmentToDelete.name)
          : undefined}
        onClose={() => setDepartmentToDelete(null)}
      />

      {/* --- Tests candidats (D16/D17) ------------------------------------- */}
      <CandidateTestsPanel users={users} onChanged={refreshUsers} />

      {/* --- Création ------------------------------------------------------ */}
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
            <Input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Email *</label>
            <Input type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Mot de passe *</label>
            <Input type="password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} required className="mt-1" />
            <p className="mt-1 text-xs text-muted-foreground">Au moins 8 caractères.</p>
          </div>
          <div>
            <label className="text-sm font-medium">Rôle</label>
            <Select value={form.role} onChange={e => setForm({ ...form, role: e.target.value as 'admin' | 'agent' | 'manager' })} className="mt-1">
              <option value="agent">Agent</option>
              <option value="manager">Manager</option>
              <option value="admin">Admin</option>
            </Select>
          </div>
          <div>
            <label className="text-sm font-medium">Équipe</label>
            <Select value={form.teamId} onChange={e => setForm({ ...form, teamId: e.target.value })} className="mt-1">
              <option value="">Aucune équipe</option>
              {teams.map((team) => (
                <option key={team.id} value={team.id}>{team.name}</option>
              ))}
            </Select>
          </div>
          {/* Parité avec l'édition : département et pays sont les deux axes du
              périmètre (manager, filtres, certifications). Les omettre à la
              création obligeait à rouvrir la fiche juste après. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="text-sm font-medium">Département</label>
              <Select
                value={form.departmentId}
                onChange={e => setForm({ ...form, departmentId: e.target.value })}
                className="mt-1"
              >
                <option value="">Aucun département</option>
                {departments.map((department) => (
                  <option key={department.id} value={department.id}>{department.name}</option>
                ))}
              </Select>
            </div>
            <div>
              <label className="text-sm font-medium">Pays</label>
              <Select
                value={form.country}
                onChange={e => setForm({ ...form, country: e.target.value })}
                className="mt-1"
              >
                <option value="CH">Suisse</option>
                <option value="FR">France</option>
                <option value="DE">Allemagne</option>
              </Select>
            </div>
          </div>
          <ManagerScopeNotice role={form.role} departmentId={form.departmentId} country={form.country} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => { setShowForm(false); setFormError(''); }}>Annuler</Button>
            <Button type="submit" disabled={form.role === 'manager' && !form.departmentId}>Créer</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* --- Édition -------------------------------------------------------- */}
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
          {editingUser && normalizeRole(editingUser.role) === 'agent' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
              <span className="text-muted-foreground">
                Réinitialiser son mot de passe ou révoquer ses sessions
              </span>
              <span className="flex items-center gap-1">
                <Button type="button" variant="outline" size="sm" onClick={() => { setEditingUser(null); openReset(editingUser); }}>
                  <KeyRound className="h-3 w-3 mr-1" /> Réinitialiser
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => { setEditingUser(null); setRevokeTarget(editingUser); }}>
                  <ShieldOff className="h-3 w-3 mr-1" /> Révoquer
                </Button>
              </span>
            </div>
          )}
          <div>
            <label className="text-sm font-medium">Nom *</label>
            <Input value={editForm.name} onChange={e => setEditForm({ ...editForm, name: e.target.value })} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Email *</label>
            <Input type="email" value={editForm.email} onChange={e => setEditForm({ ...editForm, email: e.target.value })} required className="mt-1" />
          </div>
          <div>
            <label className="text-sm font-medium">Mot de passe</label>
            <Input
              type="password"
              value={editForm.password}
              onChange={e => setEditForm({ ...editForm, password: e.target.value })}
              placeholder="Laisser vide pour conserver le mot de passe actuel"
              className="mt-1"
            />
          </div>
          <div>
            <label className="text-sm font-medium">Rôle</label>
            <Select
              value={editForm.role}
              onChange={e => setEditForm({ ...editForm, role: e.target.value as 'admin' | 'agent' | 'manager' })}
              disabled={editingUser?.id === currentUserId}
              className="mt-1"
            >
              <option value="agent">Agent</option>
              <option value="manager">Manager</option>
              <option value="admin">Admin</option>
            </Select>
            {editingUser?.id === currentUserId && (
              <p className="text-xs text-muted-foreground mt-1">Vous ne pouvez pas modifier votre propre rôle.</p>
            )}
          </div>
          <div>
            <label className="text-sm font-medium">Équipe</label>
            <Select
              value={editForm.teamId}
              onChange={e => setEditForm({ ...editForm, teamId: e.target.value })}
              className="mt-1"
            >
              <option value="">Aucune équipe</option>
              {teams.map((team) => (
                <option key={team.id} value={team.id}>{team.name}</option>
              ))}
            </Select>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="text-sm font-medium">Département</label>
              <Select value={editForm.departmentId} onChange={e => setEditForm({ ...editForm, departmentId: e.target.value })} className="mt-1">
                <option value="">Aucun département</option>
                {departments.map((department) => (
                  <option key={department.id} value={department.id}>{department.name}</option>
                ))}
              </Select>
            </div>
            <div>
              <label className="text-sm font-medium">Pays</label>
              <Select value={editForm.country} onChange={e => setEditForm({ ...editForm, country: e.target.value })} className="mt-1">
                <option value="CH">Suisse</option>
                <option value="FR">France</option>
                <option value="DE">Allemagne</option>
              </Select>
            </div>
          </div>
          {editWouldWidenManagerScope && (
            <ManagerScopeNotice
              role={editForm.role}
              departmentId={editForm.departmentId}
              country={editForm.country}
              action="enregistrement"
            />
          )}
          <label className="flex items-start gap-2 rounded-md border border-border p-3 text-sm">
            <input
              type="checkbox"
              checked={editForm.canClose}
              onChange={e => setEditForm({ ...editForm, canClose: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-input"
            />
            <span>
              <span className="font-medium">Droit de conclure</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Autorise la conclusion d&apos;un deal si la certification couvre aussi
                « Conclure un deal ». Sans cette case, le serveur refuse la signature.
              </span>
            </span>
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditingUser(null)}>Annuler</Button>
            <Button type="submit" disabled={editWouldWidenManagerScope}>Enregistrer</Button>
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

      {/* --- Réinitialisation : confirmation ------------------------------- */}
      <Dialog open={resetTarget !== null} onClose={() => { if (!resetBusy) { setResetTarget(null); setResetError(null); } }}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" aria-hidden="true" />
            Réinitialiser le mot de passe de "{resetTarget?.name}" ?
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Le serveur génère un <strong>mot de passe temporaire</strong> et l'affiche une seule fois.
            Toutes les sessions de ce compte seront immédiatement révoquées.
          </p>
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
            Transmettez-le par un canal sûr. Il ne sera plus jamais affiché : s'il est perdu,
            il faudra refaire une réinitialisation.
          </p>
          {resetError && <p className="text-sm text-destructive">{resetError}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={resetBusy} onClick={() => { setResetTarget(null); setResetError(null); }}>
            Annuler
          </Button>
          <Button type="button" disabled={resetBusy} onClick={doResetPassword}>
            {resetBusy ? 'Réinitialisation…' : 'Réinitialiser le mot de passe'}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* --- Réinitialisation : mot de passe temporaire (UNE fois) --------- */}
      <Dialog open={resetResult !== null} onClose={() => { setResetResult(null); setCopied(false); }}>
        <DialogHeader>
          <DialogTitle>Mot de passe temporaire</DialogTitle>
        </DialogHeader>
        {resetResult && (
          <div className="mt-4 space-y-3 text-sm">
            <p>
              Compte <strong>{resetResult.name}</strong> ({resetResult.email}).
            </p>
            {resetResult.temporaryPassword ? (
              <>
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    value={resetResult.temporaryPassword}
                    onFocus={(e) => e.currentTarget.select()}
                    className="font-mono"
                    aria-label="Mot de passe temporaire"
                  />
                  <Button type="button" variant="outline" size="icon" className="shrink-0"
                    title="Copier le mot de passe" onClick={copyTemporaryPassword}>
                    {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
                  </Button>
                </div>
                <p className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-destructive">
                  Ce mot de passe ne sera plus jamais affiché après la fermeture de cette fenêtre.
                </p>
              </>
            ) : (
              <p className="text-muted-foreground">
                Le mot de passe a été réinitialisé. Les sessions du compte ont été révoquées.
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" onClick={() => { setResetResult(null); setCopied(false); }}>
            J'ai noté le mot de passe
          </Button>
        </DialogFooter>
      </Dialog>

      {/* --- Révocation de sessions ---------------------------------------- */}
      <ConfirmDialog
        open={revokeTarget !== null}
        title={`Révoquer toutes les sessions de "${revokeTarget?.name}" ?`}
        description={
          "Le mot de passe reste inchangé : la personne peut se reconnecter avec le même secret.\n\n" +
          "Tous les jetons déjà émis cessent immédiatement de valoir — poste perdu, téléphone volé ou session partagée.\n\n" +
          "Utilisez cette action si un appareil doit être déconnecté sans changer le mot de passe."
        }
        confirmLabel="Révoquer les sessions"
        destructive
        onConfirm={doRevokeSessions}
        onClose={() => setRevokeTarget(null)}
      />

      {/* --- Suppression DÉFINITIVE ---------------------------------------- */}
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

      {/* --- Équipes -------------------------------------------------------- */}
      <Dialog open={teamsOpen} onClose={() => { if (!teamBusy) { setTeamsOpen(false); setTeamError(null); setRenamingTeamId(null); } }}>
        <DialogHeader>
          <DialogTitle>Équipes</DialogTitle>
        </DialogHeader>
        <p className="mt-2 text-sm text-muted-foreground">
          Une équipe regroupe des agents. L'affectation principale d'un compte se règle
          dans sa fiche (colonne « Équipe »).
        </p>

        <div className="mt-4 max-h-64 divide-y overflow-auto rounded-md border">
          {teams.map((team) => (
            <div key={team.id} className="flex items-center gap-2 px-3 py-2">
              {renamingTeamId === team.id ? (
                <>
                  <Input
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    className="h-8"
                    aria-label={`Nouveau nom de l'équipe ${team.name}`}
                    autoFocus
                  />
                  <Button type="button" size="icon" className="h-8 w-8 shrink-0" title="Enregistrer"
                    disabled={teamBusy || !renameValue.trim()} onClick={() => saveTeamRename(team)}>
                    <Check className="h-3 w-3" />
                  </Button>
                  <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0" title="Annuler"
                    onClick={() => setRenamingTeamId(null)}>
                    <X className="h-3 w-3" />
                  </Button>
                </>
              ) : (
                <>
                  <span className="flex-1 truncate text-sm font-medium">{team.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {team.members?.length ?? 0} membre(s)
                  </span>
                  <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0"
                    title={`Renommer l'équipe ${team.name}`}
                    onClick={() => { setRenamingTeamId(team.id); setRenameValue(team.name); setTeamError(null); }}>
                    <Pencil className="h-3 w-3" />
                  </Button>
                  <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0"
                    title={`Supprimer l'équipe ${team.name}`}
                    onClick={() => setTeamDeleteTarget(team)}>
                    <Trash2 className="h-3 w-3 text-destructive" />
                  </Button>
                </>
              )}
            </div>
          ))}
          {teams.length === 0 && (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">Aucune équipe</p>
          )}
        </div>

        <form onSubmit={handleCreateTeam} className="mt-4 flex items-end gap-2">
          <div className="flex-1">
            <label className="text-sm font-medium" htmlFor="new-team-name">Nouvelle équipe</label>
            <Input
              id="new-team-name"
              value={newTeamName}
              onChange={(e) => setNewTeamName(e.target.value)}
              placeholder="Ex. Équipe Neuchâtel"
              className="mt-1"
            />
          </div>
          <Button type="submit" disabled={teamBusy || !newTeamName.trim()}>
            <Plus className="h-4 w-4 mr-1" /> Créer
          </Button>
        </form>

        {teamError && <p className="mt-2 text-sm text-destructive">{teamError}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => { setTeamsOpen(false); setTeamError(null); }}>
            Fermer
          </Button>
        </DialogFooter>
      </Dialog>

      <ConfirmDialog
        open={teamDeleteTarget !== null}
        title={`Supprimer l'équipe "${teamDeleteTarget?.name}" ?`}
        description={
          "Les comptes membres restent : seule l'équipe disparaît.\n\n" +
          "Leur affectation principale est remise à « Aucune équipe » (la base applique ON DELETE SET NULL)."
        }
        confirmLabel="Supprimer l'équipe"
        destructive
        onConfirm={doDeleteTeam}
        onClose={() => setTeamDeleteTarget(null)}
      />
    </div>
  );
}
