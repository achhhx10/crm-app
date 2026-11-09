import {
  AnyPgColumn,
  boolean,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

/**
 * ÉQUIPES (F0.2).
 *
 * Une équipe regroupe des commerciaux pour le pilotage (console admin, futurs
 * objectifs d'équipe). `users.team_id` est dénormalisé : c'est l'appartenance
 * principale, lue à chaque requête authentifiée. `team_members` conserve
 * l'historique complet des appartenances et le rôle DANS l'équipe (un admin
 * peut être simple membre d'une équipe, et inversement).
 *
 * Les deux tables sont additives : aucun compte existant n'est déplacé par la
 * migration, `users.team_id` reste NULL tant qu'un admin n'a pas affecté la
 * personne.
 */
export const teams = pgTable('teams', {
  id: serial('id').primaryKey(),
  name: text('name').unique().notNull(),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

/**
 * Comptes utilisateurs (admin, agent).
 *
 * Domaine racine : presque toutes les tables d'historique référencent `users`.
 * La désactivation (`disabled_at`) remplace la suppression physique, voir le
 * commentaire historique de la colonne.
 *
 * RÔLES (F0.2) : la valeur canonique est désormais `admin` ou `agent`. La
 * migration 0003 convertit les lignes historiques `demarcheur` en `agent` ;
 * les jetons déjà émis qui portent encore `demarcheur` restent acceptés par
 * `middleware/policy.ts` (alias de lecture), et les clients qui envoient
 * encore ce mot à la création/édition d'un compte sont normalisés.
 */
/**
 * DÉPARTEMENTS (P10/D15).
 *
 * Référentiel administrable, distinct des équipes. Un manager et un agent
 * peuvent être rattachés à un département ; le manager est en plus scopé par
 * pays. Aucun département n'est seedé : l'admin les crée.
 */
export const departments = pgTable('departments', {
  id: serial('id').primaryKey(),
  name: text('name').unique().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').unique().notNull(),
  password: text('password').notNull(),
  role: text('role').default('agent').notNull(),
  // Équipe principale (F0.2). NULL = non affecté, comportement historique.
  teamId: integer('team_id').references((): AnyPgColumn => teams.id, { onDelete: 'set null' }),
  /** Département (P10) : scope manager et rattachement agent. */
  departmentId: integer('department_id').references((): AnyPgColumn => departments.id, { onDelete: 'set null' }),
  /**
   * Pays du compte : CH, FR ou DE (P01).
   *
   * NULL est réservé aux managers « tous les pays » (décision propriétaire) :
   * leur périmètre reste borné par `department_id`, jamais par le pays. Un
   * agent conserve toujours un pays explicite (défaut CH) — la validation
   * applicative ne lui permet pas NULL.
   */
  country: text('country').default('CH'),
  // DÉACTIVATION, jamais de suppression physique.
  //
  // `users` est la racine de presque tout l'historique du CRM : la supprimer
  // déclenchait des CASCADE (brief_acks, notifications, rep_presence,
  // rep_targets, alerts) et laissait en SET NULL tous les auteurs
  // (calls.user_id, contact_notes.author_id, meetings.user_id,
  // contact_stage_history.changed_by, audit_log.actor_user_id,
  // activity_events.actor_user_id) — l'historique d'un commercial devenait
  // illisible juste au moment où l'admin voulait le consulter (litige,
  // contrôle interne, audit). On garde donc la ligne : `disabled_at` non nul
  // signifie « ne peut plus se connecter », et toutes ses données restent
  // rattachées à LUI (contacts.assigned_to, deals.assigned_to, calls.user_id…).
  //
  // `disabled_at` est aussi l'horloge de révocation : un jeton émis AVANT
  // cette date est considéré périmé (comparaison avec le claim `iat` du JWT,
  // cf. middleware/auth.ts) — c'est ce qui permet de couper une session déjà
  // ouverte sans attendre l'expiration du jeton.
  disabledAt: timestamp('disabled_at'),
  // Référence croisée sur la table qui se déclare : Drizzle exige le type de
  // retour explicite (`AnyPgColumn`) pour casser le cycle d'inférence du TS.
  disabledBy: integer('disabled_by').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
  /**
   * COMPTEUR DE RÉVOCATION (F0.2).
   *
   * Incrémenté par la désactivation, la réinitialisation admin d'un mot de
   * passe, le changement de mot de passe et la révocation explicite de
   * sessions. Le JWT porte `ver` ; `authMiddleware` le compare à cette colonne
   * et refuse tout jeton émis avec une version antérieure. Sans ce compteur,
   * réactiver un compte rendrait valides les jetons émis avant la coupure
   * (`disabled_at <= iat`), ce qui annulerait la révocation.
   */
  tokenVersion: integer('token_version').default(0).notNull(),
  /**
   * DROIT DE CONCLURE — flag administratif.
   *
   * Il ne suffit pas : la conclusion exige AUSSI une certification complète
   * ou un scope `close_deal` (cf. services/training.ts::canCloseDeal). Le flag
   * permet à l'admin de retirer ce droit sans révoquer toute la certification,
   * et il est audité comme les autres décisions de compte.
   */
  canClose: boolean('can_close').default(false).notNull(),
  /**
   * NOTIFICATION CHAT GLOBALE (Lot 4b, migration 0041).
   *
   * `all` (défaut) | `mentions` | `none`, contrôlé aussi par la contrainte SQL.
   * S'applique aux canaux sans préférence explicite ;
   * `chat_channel_prefs.notify_level_explicit` marque les choix personnels qui
   * ne doivent jamais être écrasés par ce défaut.
   */
  chatNotifyDefault: text('chat_notify_default').default('all').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

/**
 * Appartenance à une ou plusieurs équipes (F0.2).
 *
 * Clé primaire composite : un utilisateur ne peut figurer qu'une fois dans une
 * équipe. `role_in_team` décrit son rôle DANS l'équipe (`admin` ou `agent`) et
 * ne remplace jamais `users.role`, qui reste l'autorité globale.
 */
export const teamMembers = pgTable(
  'team_members',
  {
    teamId: integer('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleInTeam: text('role_in_team').default('agent').notNull(),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.userId] }),
  }),
);
