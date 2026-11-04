import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, userFacingErrorMessage, type Team, type TeamUser } from '../lib/api';
import { useAuth } from '../lib/auth';
import { normalizeRole } from '../lib/permissions';
import { formatDate, formatDateTime } from '../lib/utils';
import { PAGE_TABS, readTab, withTab, type TabOf } from '../lib/tabParams';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { Card, CardContent } from '../components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Dialog, DialogHeader, DialogTitle, DialogFooter } from '../components/ui/dialog';
import { Badge } from '../components/ui/badge';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { EmptyState } from '../components/ui/empty-state';
import { ErrorState } from '../components/ui/error-state';
import { PageHeader } from '../components/ui/page-header';
import { useToast } from '../components/ui/toast';
import { RecruitmentPanel } from '../components/admin/RecruitmentPanel';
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
  ShieldX,
  User,
  UsersRound,
  X,
  UserCog,
  FlaskConical,
  Search,
  ChevronLeft,
  ChevronRight,
  ArrowUpDown,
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
 * Avant, le chargement avalait l'échec (`console.error`) et l'écran affichait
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

/* ------------------------------------------------------------------ *
 * Onglets Comptes / Tests candidats — deep links `?tab=`
 * ------------------------------------------------------------------ */

export type UsersTab = TabOf<'users'>;

/**
 * Catalogue des onglets, exposé tel quel au contrat d'URL (`?tab=`).
 *
 * Les tests candidats ne sont plus mélangés à la liste des comptes : ils ont
 * leur propre onglet. Le fonctionnement du panneau (API, décisions, lots) est
 * inchangé — seule sa place dans l'écran change.
 */
export const USERS_TABS = PAGE_TABS.users;

const USERS_TAB_LABELS: Record<UsersTab, string> = {
  comptes: 'Comptes',
  candidats: 'Tests candidats',
  recrutement: 'Recrutement',
};

export function UsersTabs({
  tab,
  onChange,
}: {
  tab: UsersTab;
  onChange: (tab: UsersTab) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Comptes, tests candidats et recrutement"
      data-testid="users-tabs"
      className="flex flex-wrap gap-2"
    >
      {USERS_TABS.map((id) => (
        <Button
          key={id}
          type="button"
          role="tab"
          aria-selected={tab === id}
          variant={tab === id ? 'default' : 'outline'}
          size="sm"
          onClick={() => onChange(id)}
        >
          {id === 'comptes' ? (
            <UsersRound className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <FlaskConical className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          )}
          {USERS_TAB_LABELS[id]}
        </Button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Recherche, filtres, pagination — composants PRÉSENTATIONNELS
 * ------------------------------------------------------------------ */

export interface UsersFilterValues {
  q: string;
  role: string;
  status: string;
  departmentId: string;
  country: string;
}

export const EMPTY_USERS_FILTERS: UsersFilterValues = {
  q: '',
  role: '',
  status: '',
  departmentId: '',
  country: '',
};

export function hasUsersFilters(values: UsersFilterValues): boolean {
  return Boolean(
    values.q.trim() || values.role || values.status || values.departmentId || values.country,
  );
}

/** Message de vide : ne jamais laisser croire que la base est vide après un filtre. */
export function usersEmptyMessage(hasFilters: boolean): string {
  return hasFilters
    ? 'Aucun compte ne correspond à ces critères.'
    : 'Aucun utilisateur';
}

export function UsersFilters({
  values,
  departments,
  onChange,
  onReset,
  busy = false,
}: {
  values: UsersFilterValues;
  departments: Array<{ id: number; name: string }>;
  onChange: (patch: Partial<UsersFilterValues>) => void;
  onReset: () => void;
  busy?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="users-filters">
      <div className="relative min-w-[14rem] flex-1">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          aria-label="Rechercher un compte"
          placeholder="Rechercher par nom ou email…"
          value={values.q}
          onChange={(event) => onChange({ q: event.target.value })}
          className="pl-9"
        />
      </div>
      <Select
        aria-label="Filtrer par rôle"
        value={values.role}
        onChange={(event) => onChange({ role: event.target.value })}
        className="w-auto"
      >
        <option value="">Tous les rôles</option>
        <option value="admin">Admin</option>
        <option value="manager">Manager</option>
        <option value="agent">Agent</option>
      </Select>
      <Select
        aria-label="Filtrer par statut"
        value={values.status}
        onChange={(event) => onChange({ status: event.target.value })}
        className="w-auto"
      >
        <option value="">Tous les statuts</option>
        <option value="active">Actif</option>
        <option value="disabled">Désactivé</option>
      </Select>
      <Select
        aria-label="Filtrer par département"
        value={values.departmentId}
        onChange={(event) => onChange({ departmentId: event.target.value })}
        className="w-auto"
      >
        <option value="">Tous les départements</option>
        <option value="none">Aucun département</option>
        {departments.map((department) => (
          <option key={department.id} value={department.id}>{department.name}</option>
        ))}
      </Select>
      <Select
        aria-label="Filtrer par pays"
        value={values.country}
        onChange={(event) => onChange({ country: event.target.value })}
        className="w-auto"
      >
        <option value="">Tous les pays</option>
        <option value="CH">Suisse</option>
        <option value="FR">France</option>
        <option value="DE">Allemagne</option>
      </Select>
      <Button
        type="button"
        variant="outline"
        onClick={onReset}
        disabled={!hasUsersFilters(values)}
      >
        Réinitialiser
      </Button>
      {busy && (
        <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
          Recherche…
        </span>
      )}
    </div>
  );
}

export function UsersPagination({
  page,
  totalPages,
  total,
  limit,
  onPageChange,
  onLimitChange,
  disabled = false,
}: {
  page: number;
  totalPages: number;
  total: number;
  limit: number;
  onPageChange: (page: number) => void;
  onLimitChange: (limit: number) => void;
  disabled?: boolean;
}) {
  const first = total === 0 ? 0 : (page - 1) * limit + 1;
  const last = Math.min(total, page * limit);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="text-muted-foreground" aria-live="polite">
        {first}–{last} sur {total} compte(s)
      </span>
      <div className="flex items-center gap-2">
        <Select
          aria-label="Comptes par page"
          value={String(limit)}
          onChange={(event) => onLimitChange(Number(event.target.value))}
          disabled={disabled}
          className="w-auto"
        >
          <option value="25">25 par page</option>
          <option value="50">50 par page</option>
          <option value="100">100 par page</option>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Page précédente"
          disabled={disabled || page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </Button>
        <span className="whitespace-nowrap text-muted-foreground">
          Page {page} sur {totalPages}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Page suivante"
          disabled={disabled || page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export type UsersSortField = 'name' | 'role' | 'lastAccess';

/** En-tête de colonne triable : le tri est serveur, pas un tri local de page. */
export function UsersSortHeader({
  label,
  field,
  sort,
  dir,
  onSort,
  className,
}: {
  label: string;
  field: UsersSortField;
  sort: UsersSortField;
  dir: 'asc' | 'desc';
  onSort: (field: UsersSortField) => void;
  className?: string;
}) {
  const active = sort === field;
  return (
    <TableHead
      className={`h-10 px-4 text-left font-medium text-muted-foreground ${className ?? ''}`}
      sortDirection={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        className="inline-flex items-center gap-1 hover:text-foreground"
        onClick={() => onSort(field)}
        title={`Trier par ${label.toLowerCase()}`}
      >
        {label}
        <ArrowUpDown className="h-3 w-3" aria-hidden="true" />
        <span className="sr-only">
          {active ? `tri ${dir === 'asc' ? 'croissant' : 'décroissant'}` : 'non trié'}
        </span>
      </button>
    </TableHead>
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
      className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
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

  const [searchParams, setSearchParams] = useSearchParams();
  const tab = readTab('users', searchParams);
  const selectTab = (next: UsersTab) =>
    setSearchParams((prev) => withTab('users', prev, next));

  const [users, setUsers] = useState<TeamUser[]>([]);
  /** Roster complète, uniquement pour le sélecteur de candidats (jamais paginée). */
  const [candidateUsers, setCandidateUsers] = useState<TeamUser[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Array<{ id: number; name: string }>>([]);

  const [total, setTotal] = useState(0);
  const [activeTotal, setActiveTotal] = useState(0);
  const [disabledTotal, setDisabledTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState<25 | 50 | 100>(25);
  const [filters, setFilters] = useState<UsersFilterValues>(EMPTY_USERS_FILTERS);
  const [debouncedQ, setDebouncedQ] = useState('');
  const [sort, setSort] = useState<UsersSortField>('name');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');

  const [loading, setLoading] = useState(true);
  /** Rechargement d'une liste déjà affichée : jamais « aucun compte » pendant ce temps. */
  const [refreshing, setRefreshing] = useState(false);
  /** Échec du chargement initial ou d'un rafraîchissement (liste conservée). */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Échec des données de support (équipes/départements/roster candidats). */
  const [supportError, setSupportError] = useState<string | null>(null);
  const hasLoadedRef = useRef(false);
  /** Numéro de la dernière requête : une réponse lente ne doit pas écraser la suivante. */
  const requestSeqRef = useRef(0);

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
  /** Réinitialisation MFA : supprime secret + codes et coupe les sessions. */
  const [mfaResetTarget, setMfaResetTarget] = useState<TeamUser | null>(null);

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

  /**
   * La recherche est débouncée : taper « ali » ne doit pas envoyer une requête
   * par frappe. Toute nouvelle saisie ramène en page 1 (une page 4 de l'ancien
   * filtre n'a aucun sens sur le nouveau).
   */
  useEffect(() => {
    const next = filters.q.trim();
    if (next === debouncedQ) return;
    const timer = setTimeout(() => {
      setDebouncedQ(next);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [filters.q, debouncedQ]);

  const fetchCandidateUsers = async () => {
    // Appel SANS paramètre : contrat historique, tableau complet. Le sélecteur
    // de candidats doit voir tous les agents, pas seulement la page courante.
    const data = await api.auth.users();
    setCandidateUsers(Array.isArray(data) ? data : []);
  };

  const fetchTeams = async () => {
    const data = await api.auth.teams();
    setTeams(Array.isArray(data) ? data : []);
  };

  const fetchDepartments = async () => {
    const data = await api.auth.departments();
    setDepartments(Array.isArray(data) ? data : []);
  };

  /** Données de support : une panne ici ne doit pas masquer la liste des comptes. */
  const loadSupport = useCallback(async () => {
    setSupportError(null);
    try {
      await Promise.all([fetchCandidateUsers(), fetchTeams(), fetchDepartments()]);
    } catch (err) {
      setSupportError(
        userFacingErrorMessage(err, 'Impossible de charger les équipes et départements.'),
      );
    }
  }, []);

  /**
   * Charge UNIQUEMENT la page courante, avec recherche/filtres/tri serveur.
   *
   * `loading` n'est posé qu'au premier chargement : filtrer ou paginer ne doit
   * pas remplacer l'écran par « Chargement… » ni afficher « aucun compte »
   * entre deux requêtes. Les réponses obsolètes sont ignorées (`requestSeqRef`).
   */
  const loadUsers = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    if (hasLoadedRef.current) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);

    try {
      const data = await api.auth.users({
        q: debouncedQ || undefined,
        role: filters.role || undefined,
        status: filters.status === 'active' || filters.status === 'disabled'
          ? filters.status
          : undefined,
        departmentId: filters.departmentId || undefined,
        country: filters.country || undefined,
        page,
        limit,
        sort,
        dir,
      });
      if (seq !== requestSeqRef.current) return;

      setUsers(data.users);
      setTotal(data.total);
      setActiveTotal(data.activeTotal);
      setDisabledTotal(data.disabledTotal);
      if (data.page !== page) setPage(data.page);
      hasLoadedRef.current = true;
    } catch (err) {
      if (seq === requestSeqRef.current) setLoadError(usersLoadErrorMessage(err));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [debouncedQ, filters.role, filters.status, filters.departmentId, filters.country, page, limit, sort, dir]);

  useEffect(() => {
    void loadSupport();
  }, [loadSupport]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  /**
   * Recharge la page courante + les données de support, SANS repasser par
   * l'état `loading` plein écran. Utilisé après une action en ligne et par le
   * panneau de tests candidats (`onChanged`).
   */
  const refreshUsers = async () => {
    await Promise.all([loadUsers(), loadSupport()]);
  };

  const reloadAll = async () => {
    await Promise.all([loadUsers(), loadSupport()]);
  };

  const refreshTeams = async () => {
    try {
      await fetchTeams();
    } catch (err) {
      console.error(err);
    }
  };

  const updateFilters = (patch: Partial<UsersFilterValues>) => {
    setFilters((previous) => ({ ...previous, ...patch }));
    setPage(1);
  };

  const resetFilters = () => {
    setFilters(EMPTY_USERS_FILTERS);
    setDebouncedQ('');
    setPage(1);
  };

  const toggleSort = (field: UsersSortField) => {
    if (sort === field) {
      setDir((previous) => (previous === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(field);
      // « Dernier accès » : le plus récent d'abord est la lecture utile.
      setDir(field === 'lastAccess' ? 'desc' : 'asc');
    }
    setPage(1);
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
      // Le filtre peut encore pointer sur le département supprimé : on le
      // remet à « tous », sinon la liste resterait filtrée sur un id mort.
      if (filters.departmentId === String(id)) {
        updateFilters({ departmentId: '' });
      } else {
        await refreshUsers();
      }
      toast(`Département « ${name} » supprimé`, 'success');
    } catch (err: any) {
      toast(err?.message || 'Suppression impossible', 'error');
      throw err;
    }
  };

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
      // Un compte désactivé ne peut plus travailler : ses prospects actifs
      // resteraient invisibles pour l'équipe. On exige la réaffectation AVANT
      // la coupure, au lieu de la découvrir après.
      const portfolio = await api.contacts.list({
        assignedTo: String(disableTarget.id),
        limit: '1',
      });
      if ((portfolio.total ?? 0) > 0) {
        const message = `Réaffectez d’abord les ${portfolio.total} prospect(s) actif(s) de ${disableTarget.name}.`;
        toast(message, 'error');
        throw new Error(message);
      }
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

  // --- Réinitialisation MFA (admin) -------------------------------------
  /**
   * Débloque une personne qui a perdu son téléphone ET ses codes.
   *
   * Le serveur supprime le secret et les codes, puis incrémente `token_version`
   * : toutes les sessions de la cible tombent. Aucun secret n'est renvoyé à
   * l'admin — la personne devra ré-enrôler son application à la prochaine
   * connexion. L'action est donc réservée aux autres comptes (jamais soi-même).
   */
  const doResetUserMfa = async () => {
    if (!mfaResetTarget) return;
    try {
      const result = await api.auth.resetUserMfa(mfaResetTarget.id);
      toast(
        result.wasEnabled
          ? `MFA de ${mfaResetTarget.name} réinitialisée — ses sessions sont révoquées, elle devra ré-enrôler son application`
          : `Aucune MFA active sur le compte de ${mfaResetTarget.name} — ses sessions ont été révoquées`,
        'success',
      );
    } catch (err: any) {
      toast(err?.message || 'Réinitialisation MFA impossible', 'error');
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

  const viewState = usersViewState(loading, users.length, loadError);
  /** Frappe en cours (debounce) : on ne peut pas encore conclure « aucun compte ». */
  const searchPending = filters.q.trim() !== debouncedQ;

  return (
    <div className="space-y-4">
      <PageHeader title={tab === 'recrutement' ? 'Recrutement' : 'Équipe'} />
      {/* Les tests candidats et le recrutement ont leur propre onglet : deep
          link `?tab=comptes|candidats|recrutement`, premier onglet par défaut. */}
      <UsersTabs tab={tab} onChange={selectTab} />

      {tab === 'recrutement' ? (
        <RecruitmentPanel />
      ) : tab === 'candidats' ? (
        <>
          {supportError && (
            <ErrorState
              variant="inline"
              title="Roster des candidats incomplète"
              description={supportError}
              onRetry={() => void loadSupport()}
            />
          )}
          <CandidateTestsPanel
            users={candidateUsers.length > 0 ? candidateUsers : users}
            onChanged={refreshUsers}
          />
        </>
      ) : (
        <>
          {loadError && users.length > 0 && (
            <ErrorState
              variant="inline"
              title="Mise à jour des comptes impossible — liste conservée"
              description={loadError}
              onRetry={() => void reloadAll()}
            />
          )}
          {supportError && viewState !== 'error' && (
            <ErrorState
              variant="inline"
              title="Données annexes indisponibles"
              description={supportError}
              onRetry={() => void loadSupport()}
            />
          )}

          {viewState === 'error' ? (
            // Aucune donnée lisible : l'erreur remplace la page, pas un « 0 compte(s) ».
            <UsersLoadFailure message={loadError!} onRetry={() => void reloadAll()} />
          ) : viewState === 'loading' ? (
            <div className="flex items-center justify-center h-64">
              <div className="animate-pulse text-muted-foreground">Chargement...</div>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm text-muted-foreground" aria-live="polite">
                  {hasUsersFilters(filters) ? `${total} compte(s) correspondant(s)` : `${total} compte(s)`}
                  {disabledTotal > 0 && (
                    <> — dont <span className="font-medium text-destructive">{disabledTotal} désactivé(s)</span>, toujours listés et réactivables</>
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

              <UsersFilters
                values={filters}
                departments={departments}
                onChange={updateFilters}
                onReset={resetFilters}
                busy={refreshing || searchPending}
              />

              <Card aria-busy={refreshing}>
                <CardContent className="p-0">
                  <Table
                    caption="Comptes utilisateurs, avec rôle, équipe, dernier accès et état du compte."
                    density="compact"
                    className="text-sm"
                  >
                    <TableHeader>
                      <TableRow className="border-b">
                        <UsersSortHeader label="Nom" field="name" sort={sort} dir={dir} onSort={toggleSort} />
                        <TableHead className="h-10 px-4 text-left font-medium text-muted-foreground">Email</TableHead>
                        <UsersSortHeader label="Rôle" field="role" sort={sort} dir={dir} onSort={toggleSort} />
                        <TableHead className="h-10 px-4 text-left font-medium text-muted-foreground">Équipe</TableHead>
                        <UsersSortHeader label="Dernier accès" field="lastAccess" sort={sort} dir={dir} onSort={toggleSort} />
                        <TableHead className={`h-10 px-4 text-left font-medium text-muted-foreground ${ETAT_COL}`}>État</TableHead>
                        <TableHead className="h-10 px-4 text-right font-medium text-muted-foreground">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {users.map((u) => {
                        const active = !u.disabledAt;
                        const isSelf = u.id === currentUserId;
                        const teamName = u.teamId ? teamNames.get(u.teamId) : null;
                        return (
                          <TableRow key={u.id} className="border-b transition-colors hover:bg-muted/50">
                            <TableCell className="px-4 py-3 font-medium">{u.name}</TableCell>
                            <TableCell className="px-4 py-3 text-muted-foreground">{u.email}</TableCell>
                            <TableCell className="px-4 py-3">
                              <CanonicalRoleBadge role={u.role} />
                              {u.canClose && (
                                <Badge variant="outline" className="ml-1 text-[11px] font-normal">
                                  Droit de conclure
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell className="px-4 py-3 text-muted-foreground">
                              {teamName ?? <span className="text-muted-foreground/60">Aucune</span>}
                            </TableCell>
                            <TableCell className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                              {u.lastAccessAt
                                ? formatDateTime(u.lastAccessAt)
                                : <span className="text-muted-foreground/60">—</span>}
                            </TableCell>
                            <TableCell className="px-4 py-3">
                              <div className={ETAT_COL}>
                                <AccountStateBadge disabledAt={u.disabledAt} />
                              </div>
                            </TableCell>
                            <TableCell className="px-4 py-3 text-right">
                              <div className="flex items-center justify-end gap-1">
                                {normalizeRole(u.role) === 'agent' && (
                                  <Button asChild variant="ghost" size="icon" className="min-h-11 min-w-11"
                                    title={`Voir ${u.name} en lecture seule`}>
                                    <Link to={`/admin/agents/${u.id}`}>
                                      <Eye className="h-3 w-3" />
                                    </Link>
                                  </Button>
                                )}
                                <Button variant="ghost" size="icon" className="min-h-11 min-w-11" title={`Modifier ${u.name}`}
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
                                      <Button variant="ghost" size="icon" className="min-h-11 min-w-11"
                                        title={`Désactiver le compte de ${u.name}`}
                                        onClick={() => setDisableTarget(u)}>
                                        <UserX className="h-3 w-3 text-destructive" />
                                      </Button>
                                    ) : (
                                      <Button variant="ghost" size="icon" className="min-h-11 min-w-11"
                                        disabled={actingId === u.id}
                                        title={`Réactiver le compte de ${u.name}`}
                                        onClick={() => doEnableUser(u)}>
                                        <RotateCcw className="h-3 w-3 text-success" />
                                      </Button>
                                    )}
                                    <Button variant="ghost" size="icon" className="min-h-11 min-w-11"
                                      title={`Réinitialiser le mot de passe de ${u.name}`}
                                      onClick={() => openReset(u)}>
                                      <KeyRound className="h-3 w-3" />
                                    </Button>
                                    <Button variant="ghost" size="icon" className="min-h-11 min-w-11"
                                      title={`Révoquer toutes les sessions de ${u.name}`}
                                      onClick={() => setRevokeTarget(u)}>
                                      <ShieldOff className="h-3 w-3" />
                                    </Button>
                                    <Button variant="ghost" size="icon" className="min-h-11 min-w-11"
                                      title={`Réinitialiser la double authentification de ${u.name}`}
                                      onClick={() => setMfaResetTarget(u)}>
                                      <ShieldX className="h-3 w-3" />
                                    </Button>
                                    {/* Suppression DÉFINITIVE : réservée aux agents.
                                        Le serveur refuse aussi les admins et les comptes
                                        qui détiennent encore des prospects actifs — le
                                        bouton n'annonce donc jamais un refus certain. */}
                                    {normalizeRole(u.role) !== 'admin' && (
                                      <Button variant="ghost" size="icon" className="min-h-11 min-w-11"
                                        title={`Supprimer définitivement le compte de ${u.name}`}
                                        onClick={() => { setPurgeTarget(u); setPurgeName(''); setPurgeError(null); }}>
                                        <Trash2 className="h-3 w-3 text-destructive" />
                                      </Button>
                                    )}
                                  </>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                      {users.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={7}>
                            {refreshing || loading || searchPending ? (
                              <p className="py-8 text-center text-muted-foreground">Recherche…</p>
                            ) : (
                              <EmptyState
                                variant="inline"
                                title={usersEmptyMessage(hasUsersFilters(filters))}
                              />
                            )}
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              {total > 0 && (
                <UsersPagination
                  page={page}
                  totalPages={Math.max(1, Math.ceil(total / limit))}
                  total={total}
                  limit={limit}
                  onPageChange={setPage}
                  onLimitChange={(nextLimit) => {
                    setLimit(nextLimit === 50 || nextLimit === 100 ? nextLimit : 25);
                    setPage(1);
                  }}
                  disabled={refreshing}
                />
              )}
            </>
          )}
        </>
      )}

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
            <Button type="submit" loading={departmentBusy} disabled={!departmentName.trim()}>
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
                <Button type="button" variant="outline" className="mt-3" loading={enabling}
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
          "• Il ne peut plus recevoir de prospects tant qu'il est désactivé.\n" +
          "• Avant de le désactiver, réaffectez ses prospects actifs : sinon ils restent attachés à un compte qui ne peut plus travailler.\n\n" +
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
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3">
            Transmettez-le par un canal sûr. Il ne sera plus jamais affiché : s'il est perdu,
            il faudra refaire une réinitialisation.
          </p>
          {resetError && <p className="text-sm text-destructive">{resetError}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={resetBusy} onClick={() => { setResetTarget(null); setResetError(null); }}>
            Annuler
          </Button>
          <Button type="button" loading={resetBusy} onClick={doResetPassword}>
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

      {/* --- Réinitialisation MFA (admin) ---------------------------------- */}
      <ConfirmDialog
        open={mfaResetTarget !== null}
        title={`Réinitialiser la double authentification de "${mfaResetTarget?.name}" ?`}
        description={
          "À utiliser quand la personne a perdu son téléphone ET ses codes de récupération.\n\n" +
          "• Le secret TOTP et tous les codes de récupération seront supprimés.\n" +
          "• Toutes ses sessions seront immédiatement révoquées.\n" +
          "• Aucun nouveau secret n'est affiché ici : à sa prochaine connexion, elle devra ré-enrôler son application d'authentification (obligatoire pour un administrateur).\n\n" +
          "Cette action ne change pas son mot de passe. Si la MFA n'était pas active, elle coupe simplement ses sessions."
        }
        confirmLabel="Réinitialiser la MFA"
        destructive
        onConfirm={doResetUserMfa}
        onClose={() => setMfaResetTarget(null)}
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
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3">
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
          <Button type="button" variant="destructive" loading={purging} disabled={purgeName.trim() !== (purgeTarget?.name ?? '')}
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
          <Button type="submit" loading={teamBusy} disabled={!newTeamName.trim()}>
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
