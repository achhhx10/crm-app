import { describe, expect, it } from 'vitest';
import { getTableColumns, getTableName, isTable } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as legacySchema from '../../server/db/schema.js';
import * as modularSchema from '../../server/db/schema/index.js';
import * as usersModule from '../../server/db/schema/users.js';
import * as authSecurityModule from '../../server/db/schema/authSecurity.js';
import * as contactsModule from '../../server/db/schema/contacts.js';
import * as callsModule from '../../server/db/schema/calls.js';
import * as dealsModule from '../../server/db/schema/deals.js';
import * as opsModule from '../../server/db/schema/ops.js';
import * as collabModule from '../../server/db/schema/collab.js';
import * as queueModule from '../../server/db/schema/queue.js';
import * as scriptsModule from '../../server/db/schema/scripts.js';
import * as qaModule from '../../server/db/schema/qa.js';
import * as chatModule from '../../server/db/schema/chat.js';
import * as importsModule from '../../server/db/schema/imports.js';
import * as trainingModule from '../../server/db/schema/training.js';
import * as candidatesModule from '../../server/db/schema/candidates.js';
import * as modulesModule from '../../server/db/schema/modules.js';
import * as productionModule from '../../server/db/schema/production.js';
import * as prospectingModule from '../../server/db/schema/prospecting.js';
import * as channelsModule from '../../server/db/schema/channels.js';
import * as recruitmentModule from '../../server/db/schema/recruitment.js';
import * as portfolioModule from '../../server/db/schema/portfolio.js';
import * as onboardingModule from '../../server/db/schema/onboarding.js';

const MODULES = {
  users: usersModule,
  authSecurity: authSecurityModule,
  contacts: contactsModule,
  calls: callsModule,
  deals: dealsModule,
  ops: opsModule,
  collab: collabModule,
  queue: queueModule,
  scripts: scriptsModule,
  qa: qaModule,
  chat: chatModule,
  imports: importsModule,
  training: trainingModule,
  candidates: candidatesModule,
  modules: modulesModule,
  production: productionModule,
  prospecting: prospectingModule,
  channels: channelsModule,
  recruitment: recruitmentModule,
  portfolio: portfolioModule,
  onboarding: onboardingModule,
} as const;

function tablesOf(module: Record<string, unknown>): string[] {
  return Object.values(module)
    .filter((value) => isTable(value))
    .map((table) => getTableName(table as never));
}

describe('schéma modulaire', () => {
  it('conserve les 95 tables (historiques + V2.3 + Formation V2 + sessions + recrutement + chat Lots 2–4d + auth forte + exploitation + attribution par filtres + journaux SM3) via schema.ts', () => {
    const names = Object.values(modularSchema)
      .filter((value) => isTable(value))
      .map((table) => getTableName(table as never))
      .sort();

    expect(names).toEqual(
      [
        'activity_events',
        'admin_requests',
        'agent_quotas',
        'alert_rules',
        'alerts',
        'assignment_rules',
        'audit_log',
        'brief_acks',
        'briefs',
        'call_sessions',
        'call_session_transitions',
        'call_reviews',
        'calls',
        'candidate_tests',
        'campaigns',
        'chat_attachments',
        'chat_channels',
        'chat_channel_members',
        'chat_channel_pins',
        'chat_channel_prefs',
        'chat_drafts',
        'chat_leave_requests',
        'chat_message_bookmarks',
        'chat_message_reactions',
        'chat_message_reports',
        'chat_messages',
        'chat_reads',
        'chat_thread_reads',
        'city_aliases',
        'contact_assignment_batches',
        'contact_assignments',
        'contact_channels',
        'contact_cooldowns',
        'contact_notes',
        'contact_preferences',
        'contact_saved_views',
        'contact_stage_history',
        'contacts',
        'deal_line_items',
        'deals',
        'demo_requests',
        'departments',
        'email_outbox',
        'import_jobs',
        'leave_requests',
        'meetings',
        'module_configurations',
        'notifications',
        'offers',
        'onboarding_progress',
        'onboarding_runs',
        'ops_backup_runs',
        'password_reset_tokens',
        'payments',
        'production_cases',
        'production_transitions',
        'prospecting_sessions',
        'queue_claims',
        'queue_item_transitions',
        'recruitment_candidates',
        'recruitment_tokens',
        'queue_items',
        'quote_links',
        'quote_views',
        'referrals',
        'rep_presence',
        'rep_targets',
        'scripts',
        'stage_probabilities',
        'team_members',
        'teams',
        'training_attempts',
        'training_agent_approvals',
        'training_certifications',
        'training_competency_map',
        'training_decision_cases',
        'training_exam_variants',
        'training_language_qualifications',
        'training_lesson_progress',
        'training_lessons',
        'training_market_approvals',
        'training_module_progress',
        'training_modules',
        'training_open_answers',
        'training_programs',
        'training_publications',
        'training_questions',
        'training_quizzes',
        'training_review_queue',
        'training_roleplays',
        'training_scoring_keys',
        'training_simulations',
        'user_recovery_codes',
        'user_totp',
        'users',
      ].sort(),
    );
  });

  it('réexporte exactement le barrel via l’ancien point d’entrée', () => {
    expect(Object.keys(legacySchema).sort()).toEqual(Object.keys(modularSchema).sort());
    expect(legacySchema.contacts).toBe(modularSchema.contacts);
    expect(legacySchema.emailOutbox).toBe(modularSchema.emailOutbox);
    expect(legacySchema.scripts).toBe(modularSchema.scripts);
  });

  it('expose le contexte Scripts 2.0 (stage, objection, active booléen)', () => {
    const columns = getTableColumns(scriptsModule.scripts);
    expect(Object.keys(columns).sort()).toEqual(
      expect.arrayContaining(['stage', 'objection', 'active', 'kind', 'position']),
    );
    // `active` est un BOOLEAN PostgreSQL depuis la baseline : le type Drizzle
    // doit le refléter, sinon `RETURNING` contredit le contrat TypeScript.
    expect(columns.active.columnType).toBe('PgBoolean');
    expect(columns.stage.columnType).toBe('PgText');
    expect(columns.objection.columnType).toBe('PgText');
  });

  it('expose le cycle de vie d’un job d’import (compteurs, erreurs, reprise)', () => {
    const columns = getTableColumns(importsModule.importJobs);
    expect(Object.keys(columns).sort()).toEqual(
      expect.arrayContaining([
        'status',
        'filePath',
        'mapping',
        'totalRows',
        'processedRows',
        'imported',
        'skipped',
        'errorCount',
        'errors',
        'errorsTruncated',
        'attempts',
        'startedAt',
        'finishedAt',
      ]),
    );
    expect(columns.status.columnType).toBe('PgText');
    expect(columns.mapping.columnType).toBe('PgJsonb');
    expect(columns.errors.columnType).toBe('PgJsonb');
    expect(columns.errorsTruncated.columnType).toBe('PgBoolean');
    expect(columns.processedRows.columnType).toBe('PgInteger');
  });

  it('expose la date d’anonymisation RGPD sur les prospects', () => {
    const columns = getTableColumns(contactsModule.contacts);
    expect(columns.anonymizedAt).toBeDefined();
    expect(columns.anonymizedAt.columnType).toBe('PgTimestamp');
    // Additif : la colonne est nullable, une base existante n'a rien à migrer
    // de plus que l'ALTER de 0012.
    expect(columns.anonymizedAt.notNull).toBe(false);
  });

  it('expose les préférences de vue Lot 3 (masquage personnel et vues serveur)', () => {
    const prefColumns = getTableColumns(contactsModule.contactPreferences);
    expect(Object.keys(prefColumns).sort()).toEqual(['contactId', 'hiddenAt', 'id', 'userId']);
    expect(prefColumns.userId.notNull).toBe(true);
    expect(prefColumns.contactId.notNull).toBe(true);
    expect(prefColumns.hiddenAt.notNull).toBe(true);

    const viewColumns = getTableColumns(contactsModule.contactSavedViews);
    expect(Object.keys(viewColumns).sort()).toEqual([
      'createdAt',
      'filters',
      'id',
      'isDefault',
      'name',
      'updatedAt',
      'userId',
    ]);
    expect(viewColumns.filters.columnType).toBe('PgJsonb');
    expect(viewColumns.isDefault.columnType).toBe('PgBoolean');
    expect(viewColumns.isDefault.default).toBe(false);
  });

  it('expose le référentiel des villes et ses alias (D14)', () => {
    const columns = getTableColumns(contactsModule.cityAliases);
    expect(Object.keys(columns).sort()).toEqual([
      'alias',
      'aliasKey',
      'canonical',
      'createdAt',
      'createdBy',
    ]);
    expect(columns.aliasKey.primary).toBe(true);
    expect(columns.alias.notNull).toBe(true);
    expect(columns.canonical.notNull).toBe(true);
    expect(columns.createdAt.notNull).toBe(true);
    // Aucun lien automatique ville → agent n'est encodé ici : la couverture
    // reste une décision humaine (D14).
    expect(Object.keys(columns)).not.toContain('assignedTo');
  });

  it('expose le journal des lots d’attribution et le lien batch_id (0047)', () => {
    // Une ligne par opération d'attribution par filtres, UUID applicatif.
    const batchColumns = getTableColumns(contactsModule.contactAssignmentBatches);
    expect(Object.keys(batchColumns).sort()).toEqual([
      'changed',
      'closedAt',
      'closedReason',
      'createdAt',
      'createdBy',
      'dueAt',
      'filters',
      'id',
      'kind',
      'matched',
      'note',
      'targetUserId',
      'undoneAt',
      'undoneBy',
    ]);
    expect(batchColumns.id.columnType).toBe('PgUUID');
    expect(batchColumns.id.primary).toBe(true);
    expect(batchColumns.filters.columnType).toBe('PgJsonb');
    expect(batchColumns.filters.notNull).toBe(true);
    expect(batchColumns.matched.columnType).toBe('PgInteger');
    expect(batchColumns.matched.notNull).toBe(true);
    expect(batchColumns.changed.columnType).toBe('PgInteger');
    expect(batchColumns.changed.notNull).toBe(true);
    expect(batchColumns.createdAt.notNull).toBe(true);
    // Annulation : renseignée seulement quand le lot est annulé.
    expect(batchColumns.undoneAt.notNull).toBe(false);
    expect(batchColumns.undoneBy.notNull).toBe(false);

    // Les trois références utilisateur survivent à la suppression d'un compte.
    const batchConfig = getTableConfig(contactsModule.contactAssignmentBatches);
    expect(batchConfig.foreignKeys).toHaveLength(3);
    for (const foreignKey of batchConfig.foreignKeys) {
      expect(foreignKey.reference().foreignTable).toBe(usersModule.users);
      expect(foreignKey.onDelete).toBe('set null');
    }
    expect(batchConfig.indexes.map((entry) => entry.config.name).sort()).toEqual([
      'idx_contact_assignment_batches_created',
      'idx_contact_assignment_batches_due',
      'idx_contact_assignment_batches_target',
    ]);

    // `batch_id` rattache chaque mouvement d'ownership à son lot, nullable et
    // indexé pour que l'annulation ne scanne pas tout l'historique.
    const assignmentColumns = getTableColumns(contactsModule.contactAssignments);
    expect(assignmentColumns.batchId.columnType).toBe('PgUUID');
    expect(assignmentColumns.batchId.notNull).toBe(false);
    const assignmentConfig = getTableConfig(contactsModule.contactAssignments);
    const batchForeignKey = assignmentConfig.foreignKeys.find((foreignKey) => {
      const reference = foreignKey.reference();
      return reference.foreignTable === contactsModule.contactAssignmentBatches;
    });
    expect(batchForeignKey).toBeDefined();
    expect(batchForeignKey?.onDelete).toBe('set null');
    expect(batchForeignKey?.reference().columns.map((column) => column.name)).toEqual(['batch_id']);
    expect(assignmentConfig.indexes.map((entry) => entry.config.name)).toContain(
      'idx_contact_assignments_batch',
    );
  });

  it('expose les tests candidats et les cooldowns (D16/D17)', () => {
    const testColumns = getTableColumns(candidatesModule.candidateTests);
    expect(Object.keys(testColumns).sort()).toEqual([
      'campaignId',
      'candidateUserId',
      'createdAt',
      'createdBy',
      'decidedAt',
      'decidedBy',
      'decisionNote',
      'id',
      'prospectsTotal',
      'status',
      'targetProspects',
    ]);
    expect(testColumns.targetProspects.default).toBe(100);
    expect(testColumns.status.default).toBe('active');
    expect(testColumns.candidateUserId.notNull).toBe(true);
    expect(testColumns.campaignId.notNull).toBe(true);

    const cooldownColumns = getTableColumns(candidatesModule.contactCooldowns);
    expect(Object.keys(cooldownColumns).sort()).toEqual([
      'candidateTestId',
      'contactId',
      'createdAt',
      'id',
      'reason',
      'releasedAt',
      'releasedBy',
      'startedAt',
      'until',
      'userId',
    ]);
    expect(cooldownColumns.reason.default).toBe('candidate_rejected');
    // Durée non configurée (P12) : la colonne est nullable.
    expect(cooldownColumns.until.notNull).toBe(false);
  });

  it('expose l’état des modules D20/D21 sans règle métier embarquée', () => {
    const columns = getTableColumns(modulesModule.moduleConfigurations);
    expect(Object.keys(columns).sort()).toEqual([
      'config',
      'module',
      'status',
      'updatedAt',
      'updatedBy',
    ]);
    expect(columns.module.primary).toBe(true);
    expect(columns.status.default).toBe('unconfigured');
    expect(columns.config.columnType).toBe('PgJsonb');
    // Aucun taux, devise, montant ou workflow n'est encodé dans le schéma.
    expect(Object.keys(columns)).not.toEqual(
      expect.arrayContaining(['rate', 'currency', 'amount', 'workflow']),
    );
  });

  it('répartit chaque table dans un seul module de domaine', () => {
    const seen = new Map<string, string>();
    for (const [moduleName, module] of Object.entries(MODULES)) {
      for (const table of tablesOf(module)) {
        expect(seen.has(table), `${table} est défini deux fois (${seen.get(table)} et ${moduleName})`).toBe(false);
        seen.set(table, moduleName);
      }
    }

    expect(seen.size).toBe(95);
    expect([...seen.entries()].filter(([, mod]) => mod === 'qa')).toHaveLength(1);
    expect(seen.get('call_reviews')).toBe('qa');
    // Lot 3 : les préférences de vue vivent avec les prospects, pas dans un
    // module séparé — mais elles sont bien réparties une seule fois.
    expect(seen.get('contact_preferences')).toBe('contacts');
    expect(seen.get('contact_saved_views')).toBe('contacts');
    expect(seen.get('city_aliases')).toBe('contacts');
    // A1 : le journal des lots d'attribution appartient au domaine contacts,
    // comme l'historique d'assignation qu'il relie via `batch_id`.
    expect(seen.get('contact_assignment_batches')).toBe('contacts');
    expect(seen.get('candidate_tests')).toBe('candidates');
    expect(seen.get('contact_cooldowns')).toBe('candidates');
    expect(seen.get('module_configurations')).toBe('modules');
    expect(seen.get('production_cases')).toBe('production');
    expect(seen.get('production_transitions')).toBe('production');
    expect(seen.get('prospecting_sessions')).toBe('prospecting');
    expect(seen.get('recruitment_candidates')).toBe('recruitment');
    expect(seen.get('recruitment_tokens')).toBe('recruitment');
    expect(seen.get('contact_channels')).toBe('channels');
    expect(seen.get('chat_leave_requests')).toBe('chat');
    expect(seen.get('offers')).toBe('deals');
    expect(seen.get('deal_line_items')).toBe('deals');
    expect(seen.get('payments')).toBe('deals');
    expect(seen.get('departments')).toBe('users');
    expect(seen.get('import_jobs')).toBe('imports');
    expect(seen.get('teams')).toBe('users');
    expect(seen.get('team_members')).toBe('users');
    expect(seen.get('chat_channels')).toBe('chat');
    expect(seen.get('chat_channel_members')).toBe('chat');
    expect(seen.get('chat_channel_prefs')).toBe('chat');
    expect(seen.get('chat_drafts')).toBe('chat');
    expect(seen.get('chat_messages')).toBe('chat');
    expect(seen.get('chat_reads')).toBe('chat');
    // Lot 4a : curseurs de fil, signets et épingles restent dans le module chat.
    expect(seen.get('chat_thread_reads')).toBe('chat');
    expect(seen.get('chat_message_bookmarks')).toBe('chat');
    expect(seen.get('chat_channel_pins')).toBe('chat');
    // Lot 4b : les signalements restent dans le module chat.
    expect(seen.get('chat_message_reports')).toBe('chat');
    // Lot 2 : réactions et pièces jointes restent dans le module chat.
    expect(seen.get('chat_message_reactions')).toBe('chat');
    expect(seen.get('chat_attachments')).toBe('chat');
    expect(seen.get('training_modules')).toBe('training');
    expect(seen.get('training_certifications')).toBe('training');
    // Auth forte : les secrets et jetons vivent dans leur propre domaine,
    // jamais dans `users` ni dans le module ops.
    expect(seen.get('user_totp')).toBe('authSecurity');
    expect(seen.get('user_recovery_codes')).toBe('authSecurity');
    expect(seen.get('password_reset_tokens')).toBe('authSecurity');
    // Exploitation : le journal des sauvegardes reste dans le module ops.
    expect(seen.get('ops_backup_runs')).toBe('ops');
  });

  it('expose le chat Lot 4 (archivage, paire directe, membres explicites)', () => {
    const channels = getTableColumns(chatModule.chatChannels);
    expect(Object.keys(channels).sort()).toEqual(
      expect.arrayContaining(['createdBy', 'isArchived', 'directKey', 'kind', 'teamId']),
    );
    expect(channels.isArchived.columnType).toBe('PgBoolean');
    expect(channels.isArchived.notNull).toBe(true);
    expect(channels.directKey.columnType).toBe('PgText');
    // La clé de paire est nullable : les canaux dérivés/custom n'en portent pas.
    expect(channels.directKey.notNull).toBe(false);
    expect(channels.createdBy.notNull).toBe(false);

    const members = getTableColumns(chatModule.chatChannelMembers);
    expect(Object.keys(members).sort()).toEqual(['addedAt', 'channelId', 'userId']);
    expect(members.channelId.notNull).toBe(true);
    expect(members.userId.notNull).toBe(true);
    expect(members.addedAt.notNull).toBe(true);

    // V2.3 — tombstone et édition : le corps n'est plus immuable.
    const messages = getTableColumns(chatModule.chatMessages);
    expect(Object.keys(messages).sort()).toEqual(
      expect.arrayContaining(['editedAt', 'deletedAt', 'deletedBy', 'parentMessageId']),
    );
    expect(messages.editedAt.notNull).toBe(false);
    expect(messages.deletedAt.notNull).toBe(false);
    expect(messages.deletedBy.notNull).toBe(false);
    // Lot 2 — fil de discussion : racine NULL, réponse non NULL. Le service
    // garantit un seul niveau ; la base interdit seulement l'auto-réponse.
    expect(messages.parentMessageId.notNull).toBe(false);

    // Lot 2 — réactions : clé primaire (message, utilisateur, code stable).
    const reactions = getTableColumns(chatModule.chatMessageReactions);
    expect(Object.keys(reactions).sort()).toEqual([
      'createdAt',
      'messageId',
      'reaction',
      'userId',
    ]);
    expect(reactions.messageId.notNull).toBe(true);
    expect(reactions.userId.notNull).toBe(true);
    expect(reactions.reaction.columnType).toBe('PgText');
    expect(reactions.createdAt.notNull).toBe(true);

    // Lot 2 — pièces jointes : méta typées, octets en `bytea` (jamais listés).
    const attachments = getTableColumns(chatModule.chatAttachments);
    expect(Object.keys(attachments).sort()).toEqual([
      'channelId',
      'createdAt',
      'data',
      'filename',
      'id',
      'kind',
      'messageId',
      'mime',
      'sha256',
      'size',
      'storageDriver',
      'storageKey',
      'uploaderId',
    ]);
    // NULL = upload effectué mais pas encore rattaché à un message.
    expect(attachments.messageId.notNull).toBe(false);
    expect(attachments.data.columnType).toBe('PgCustomColumn');
    // Lot 4d : en mode s3, les octets ne sont PAS en base.
    expect(attachments.data.notNull).toBe(false);
    expect(attachments.storageDriver.columnType).toBe('PgText');
    expect(attachments.storageDriver.notNull).toBe(true);
    expect(attachments.storageDriver.default).toBe('db');
    expect(attachments.storageKey.notNull).toBe(false);
    expect(attachments.sha256.notNull).toBe(false);
    expect(attachments.kind.columnType).toBe('PgText');
    expect(attachments.kind.notNull).toBe(true);
    expect(attachments.kind.default).toBe('image');
    expect(attachments.size.columnType).toBe('PgInteger');
    expect(attachments.channelId.notNull).toBe(true);
    expect(attachments.uploaderId.notNull).toBe(true);
  });

  it('expose les brouillons et le niveau de notification du chat (Lot 3)', () => {
    // Brouillons : un contexte canal (parent NULL) et un contexte fil.
    const drafts = getTableColumns(chatModule.chatDrafts);
    expect(Object.keys(drafts).sort()).toEqual([
      'body',
      'channelId',
      'createdAt',
      'id',
      'parentMessageId',
      'updatedAt',
      'userId',
    ]);
    expect(drafts.id.primary).toBe(true);
    expect(drafts.userId.notNull).toBe(true);
    expect(drafts.channelId.notNull).toBe(true);
    expect(drafts.parentMessageId.notNull).toBe(false);
    expect(drafts.body.columnType).toBe('PgText');
    expect(drafts.body.notNull).toBe(true);
    expect(drafts.createdAt.notNull).toBe(true);
    expect(drafts.updatedAt.notNull).toBe(true);

    // Préférences : `notify_level` est NOT NULL avec défaut 'all', pour que
    // toutes les lignes historiques restent valides après 0039.
    const prefs = getTableColumns(chatModule.chatChannelPrefs);
    expect(prefs.notifyLevel).toBeDefined();
    expect(prefs.notifyLevel.columnType).toBe('PgText');
    expect(prefs.notifyLevel.notNull).toBe(true);
    expect(prefs.notifyLevel.default).toBe('all');
  });

  it('expose les curseurs de fil, signets et épingles du chat (Lot 4a)', () => {
    // Curseur de fil : clé composite (utilisateur, racine), compteur d'ids.
    const threadReads = getTableColumns(chatModule.chatThreadReads);
    expect(Object.keys(threadReads).sort()).toEqual([
      'lastReadMessageId',
      'rootMessageId',
      'updatedAt',
      'userId',
    ]);
    expect(threadReads.userId.notNull).toBe(true);
    expect(threadReads.rootMessageId.notNull).toBe(true);
    expect(
      getTableConfig(chatModule.chatThreadReads).primaryKeys[0].columns.map(
        (column) => column.name,
      ),
    ).toEqual(['user_id', 'root_message_id']);
    // 0 = aucun message lu : le défaut rend l'upsert immédiatement valide.
    expect(threadReads.lastReadMessageId.columnType).toBe('PgInteger');
    expect(threadReads.lastReadMessageId.notNull).toBe(true);
    expect(threadReads.lastReadMessageId.default).toBe(0);
    expect(threadReads.updatedAt.notNull).toBe(true);

    // Signets : la PK (utilisateur, message) porte l'unicité du toggle.
    const bookmarks = getTableColumns(chatModule.chatMessageBookmarks);
    expect(Object.keys(bookmarks).sort()).toEqual(['createdAt', 'messageId', 'userId']);
    expect(
      getTableConfig(chatModule.chatMessageBookmarks).primaryKeys[0].columns.map(
        (column) => column.name,
      ),
    ).toEqual(['user_id', 'message_id']);
    expect(bookmarks.userId.notNull).toBe(true);
    expect(bookmarks.messageId.notNull).toBe(true);
    expect(bookmarks.createdAt.notNull).toBe(true);

    // Épingles : auteur nullable (compte purgé → SET NULL), pk canal+message.
    const pins = getTableColumns(chatModule.chatChannelPins);
    expect(Object.keys(pins).sort()).toEqual([
      'channelId',
      'messageId',
      'pinnedAt',
      'pinnedBy',
    ]);
    expect(
      getTableConfig(chatModule.chatChannelPins).primaryKeys[0].columns.map(
        (column) => column.name,
      ),
    ).toEqual(['channel_id', 'message_id']);
    expect(pins.channelId.notNull).toBe(true);
    expect(pins.messageId.notNull).toBe(true);
    expect(pins.pinnedBy.notNull).toBe(false);
    expect(pins.pinnedAt.notNull).toBe(true);
  });

  it('expose les signalements et les préférences de notification du chat (Lot 4b)', () => {
    // Signalements : id technique, motif fermé, statut de modération.
    const reports = getTableColumns(chatModule.chatMessageReports);
    expect(Object.keys(reports).sort()).toEqual([
      'createdAt',
      'id',
      'messageId',
      'note',
      'reason',
      'reporterId',
      'resolutionNote',
      'resolvedAt',
      'resolvedBy',
      'status',
    ]);
    expect(reports.id.primary).toBe(true);
    expect(reports.messageId.notNull).toBe(true);
    expect(reports.messageId.columnType).toBe('PgInteger');
    // Un compte purgé ne doit ni effacer le signalement ni la décision.
    expect(reports.reporterId.notNull).toBe(false);
    expect(reports.resolvedBy.notNull).toBe(false);
    expect(reports.reason.columnType).toBe('PgText');
    expect(reports.reason.notNull).toBe(true);
    expect(reports.note.notNull).toBe(false);
    expect(reports.status.columnType).toBe('PgText');
    expect(reports.status.notNull).toBe(true);
    expect(reports.status.default).toBe('pending');
    expect(reports.resolvedAt.notNull).toBe(false);
    expect(reports.resolutionNote.notNull).toBe(false);
    expect(reports.createdAt.notNull).toBe(true);

    // L'unicité « un seul pending par (signalant, message) » est partielle.
    const config = getTableConfig(chatModule.chatMessageReports);
    const indexNames = config.indexes.map((entry) => entry.config.name);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        'chat_message_reports_one_pending_uq',
        'idx_chat_message_reports_status_created',
        'idx_chat_message_reports_message',
      ]),
    );
    const onePending = config.indexes.find(
      (entry) => entry.config.name === 'chat_message_reports_one_pending_uq',
    );
    expect(onePending?.config.unique).toBe(true);

    // Préférence globale du compte : NOT NULL DEFAULT 'all'.
    const userColumns = getTableColumns(usersModule.users);
    expect(userColumns.chatNotifyDefault.columnType).toBe('PgText');
    expect(userColumns.chatNotifyDefault.notNull).toBe(true);
    expect(userColumns.chatNotifyDefault.default).toBe('all');

    // Marqueur explicite par canal : FALSE par défaut (héritage global).
    const prefs = getTableColumns(chatModule.chatChannelPrefs);
    expect(prefs.notifyLevelExplicit.columnType).toBe('PgBoolean');
    expect(prefs.notifyLevelExplicit.notNull).toBe(true);
    expect(prefs.notifyLevelExplicit.default).toBe(false);
  });

  it('expose la provenance de transfert et les notes vocales du chat (Lot 4c)', () => {
    // Provenance : deux colonnes nullables (source supprimée → SET NULL).
    const messages = getTableColumns(chatModule.chatMessages);
    expect(Object.keys(messages).sort()).toEqual(
      expect.arrayContaining(['forwardedFromMessageId', 'forwardedFromAuthorId']),
    );
    expect(messages.forwardedFromMessageId.columnType).toBe('PgInteger');
    expect(messages.forwardedFromMessageId.notNull).toBe(false);
    expect(messages.forwardedFromAuthorId.columnType).toBe('PgInteger');
    expect(messages.forwardedFromAuthorId.notNull).toBe(false);

    // Index partiel de traçabilité : présent et bien partiel.
    const messageIndexes = getTableConfig(chatModule.chatMessages).indexes;
    const forwardedIndex = messageIndexes.find(
      (entry) => entry.config.name === 'idx_chat_messages_forwarded_from_message',
    );
    expect(forwardedIndex).toBeDefined();
    expect(forwardedIndex?.config.where).toBeDefined();

    // Contrainte MIME : le schéma Drizzle doit refléter l'audio de 0042,
    // sinon `drizzle-kit` proposerait de retirer la contrainte migrée.
    const attachmentChecks = getTableConfig(chatModule.chatAttachments).checks.map(
      (entry) => entry.name,
    );
    expect(attachmentChecks).toContain('chat_attachments_mime_check');

    // Rétention des signalements traités : index partiel déclaré.
    const reportIndexes = getTableConfig(chatModule.chatMessageReports).indexes;
    const retentionIndex = reportIndexes.find(
      (entry) => entry.config.name === 'idx_chat_message_reports_status_resolved',
    );
    expect(retentionIndex).toBeDefined();
    expect(retentionIndex?.config.where).toBeDefined();

    // Le Lot 4c ne crée AUCUNE table : le total courant reste celui des
    // migrations antérieures (95 depuis 0060).
    const names = Object.values(modularSchema)
      .filter((value) => isTable(value))
      .map((table) => getTableName(table as never));
    expect(names).toHaveLength(95);
  });

  it('expose le stockage db/s3, le type et le sha256 des pièces jointes (Lot 4d)', () => {
    const columns = getTableColumns(chatModule.chatAttachments);

    // Les quatre colonnes du Lot 4d. `data` devient nullable : une ligne s3
    // ne porte pas ses octets en base.
    expect(Object.keys(columns).sort()).toEqual(
      expect.arrayContaining(['storageDriver', 'storageKey', 'sha256', 'kind']),
    );
    expect(columns.data.notNull).toBe(false);

    const config = getTableConfig(chatModule.chatAttachments);
    const checkNames = config.checks.map((entry) => entry.name);
    expect(checkNames).toEqual(
      expect.arrayContaining([
        'chat_attachments_storage_driver_check',
        'chat_attachments_kind_check',
        'chat_attachments_storage_check',
        'chat_attachments_sha256_check',
        'chat_attachments_size_check',
        'chat_attachments_mime_check',
      ]),
    );

    const indexNames = config.indexes.map((entry) => entry.config.name);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        'idx_chat_attachments_uploader_created',
        'chat_attachments_storage_key_uq',
      ]),
    );
    const storageKeyIndex = config.indexes.find(
      (entry) => entry.config.name === 'chat_attachments_storage_key_uq',
    );
    expect(storageKeyIndex?.config.unique).toBe(true);
    expect(storageKeyIndex?.config.where).toBeDefined();

    // Le Lot 4d ne crée AUCUNE table : le total courant reste celui des
    // migrations antérieures (95 depuis 0060).
    const names = Object.values(modularSchema)
      .filter((value) => isTable(value))
      .map((table) => getTableName(table as never));
    expect(names).toHaveLength(95);
  });

  it('expose l’authentification forte et le journal des sauvegardes (0044–0046)', () => {
    // TOTP : une seule ligne par compte, la PK est aussi la FK de cascade.
    const totp = getTableColumns(authSecurityModule.userTotp);
    expect(Object.keys(totp).sort()).toEqual([
      'createdAt',
      'enabledAt',
      'failedAttempts',
      'lastUsedStep',
      'lockedUntil',
      'pendingSecretEncrypted',
      'pendingTicketId',
      'secretEncrypted',
      'updatedAt',
      'userId',
    ]);
    expect(totp.userId.primary).toBe(true);
    expect(totp.lastUsedStep.columnType).toBe('PgBigInt53');
    expect(totp.lastUsedStep.notNull).toBe(true);
    expect(totp.lastUsedStep.default).toBe(0);
    expect(totp.failedAttempts.notNull).toBe(true);
    expect(totp.failedAttempts.default).toBe(0);
    expect(totp.secretEncrypted.notNull).toBe(false);
    expect(totp.enabledAt.notNull).toBe(false);
    expect(totp.lockedUntil.notNull).toBe(false);
    expect(totp.createdAt.notNull).toBe(true);
    expect(totp.updatedAt.notNull).toBe(true);

    const totpConfig = getTableConfig(authSecurityModule.userTotp);
    expect(totpConfig.foreignKeys).toHaveLength(1);
    expect(totpConfig.foreignKeys[0].onDelete).toBe('cascade');

    // Codes de secours : hachés, à usage unique, index partiel des non utilisés.
    const recovery = getTableColumns(authSecurityModule.userRecoveryCodes);
    expect(Object.keys(recovery).sort()).toEqual([
      'codeHash',
      'createdAt',
      'id',
      'usedAt',
      'userId',
    ]);
    expect(recovery.id.primary).toBe(true);
    expect(recovery.userId.notNull).toBe(true);
    expect(recovery.codeHash.notNull).toBe(true);
    expect(recovery.usedAt.notNull).toBe(false);
    expect(recovery.createdAt.notNull).toBe(true);

    const recoveryConfig = getTableConfig(authSecurityModule.userRecoveryCodes);
    expect(recoveryConfig.foreignKeys[0]?.onDelete).toBe('cascade');
    const unusedCodesIndex = recoveryConfig.indexes.find(
      (entry) => entry.config.name === 'idx_user_recovery_codes_unused',
    );
    expect(unusedCodesIndex).toBeDefined();
    expect(unusedCodesIndex?.config.where).toBeDefined();

    // Jetons de réinitialisation : empreinte unique, expiration obligatoire.
    const resetColumns = getTableColumns(authSecurityModule.passwordResetTokens);
    expect(Object.keys(resetColumns).sort()).toEqual([
      'createdAt',
      'expiresAt',
      'id',
      'requestedIpHash',
      'tokenHash',
      'usedAt',
      'userId',
    ]);
    expect(resetColumns.tokenHash.notNull).toBe(true);
    expect(resetColumns.tokenHash.isUnique).toBe(true);
    expect(resetColumns.expiresAt.notNull).toBe(true);
    expect(resetColumns.usedAt.notNull).toBe(false);
    expect(resetColumns.requestedIpHash.notNull).toBe(false);
    expect(resetColumns.createdAt.notNull).toBe(true);

    const resetConfig = getTableConfig(authSecurityModule.passwordResetTokens);
    expect(resetConfig.foreignKeys[0]?.onDelete).toBe('cascade');
    expect(resetConfig.indexes.map((entry) => entry.config.name)).toContain(
      'idx_password_reset_tokens_user_expires',
    );

    // Journal des sauvegardes : vocabulaires fermés + dernier run par type.
    const runs = getTableColumns(opsModule.opsBackupRuns);
    expect(Object.keys(runs).sort()).toEqual([
      'createdAt',
      'error',
      'finishedAt',
      'id',
      'kind',
      'objectPrefix',
      'sha256',
      'sizeBytes',
      'startedAt',
      'status',
    ]);
    expect(runs.kind.notNull).toBe(true);
    expect(runs.status.notNull).toBe(true);
    expect(runs.startedAt.notNull).toBe(true);
    expect(runs.finishedAt.notNull).toBe(false);
    expect(runs.sizeBytes.columnType).toBe('PgBigInt53');
    expect(runs.sizeBytes.notNull).toBe(false);
    expect(runs.createdAt.notNull).toBe(true);

    const runsConfig = getTableConfig(opsModule.opsBackupRuns);
    expect(runsConfig.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        'ops_backup_runs_kind_check',
        'ops_backup_runs_status_check',
      ]),
    );
    expect(runsConfig.indexes.map((entry) => entry.config.name)).toContain(
      'idx_ops_backup_runs_kind_started',
    );
  });

  it('expose le domaine formation (contenu, parcours, certification)', () => {
    const names = Object.values(trainingModule)
      .filter((value) => isTable(value))
      .map((table) => getTableName(table as never))
      .sort();

    expect(names).toEqual([
      'training_agent_approvals',
      'training_attempts',
      'training_certifications',
      'training_competency_map',
      'training_decision_cases',
      'training_exam_variants',
      'training_language_qualifications',
      'training_lesson_progress',
      'training_lessons',
      'training_market_approvals',
      'training_module_progress',
      'training_modules',
      'training_open_answers',
      'training_programs',
      'training_publications',
      'training_questions',
      'training_quizzes',
      'training_review_queue',
      'training_roleplays',
      'training_scoring_keys',
      'training_simulations',
    ]);

    // Le contenu est versionné et la clé métier est l'upsert du contenu.
    const modules = getTableColumns(trainingModule.trainingModules);
    expect(modules.key.columnType).toBe('PgText');
    expect(modules.key.notNull).toBe(true);
    expect(modules.contentVersion.columnType).toBe('PgText');
    expect(modules.isRequired.columnType).toBe('PgBoolean');
    expect(modules.isPublished.columnType).toBe('PgBoolean');

    // Les questions portent leurs propositions en JSONB et la bonne réponse
    // hors JSON (contrôlable par une contrainte SQL).
    const questions = getTableColumns(trainingModule.trainingQuestions);
    expect(questions.options.columnType).toBe('PgJsonb');
    expect(questions.correctIndex.columnType).toBe('PgInteger');
    expect(questions.explanation.notNull).toBe(true);

    // La certification distingue bien la source (legacy / assessment /
    // admin_override) et la révocation est datée.
    const certifications = getTableColumns(trainingModule.trainingCertifications);
    expect(certifications.source.notNull).toBe(true);
    expect(certifications.status.notNull).toBe(true);
    expect(certifications.revokedAt.notNull).toBe(false);
    expect(certifications.contentVersion.notNull).toBe(false);
    // V2.3 — capacités partielles, tableau JSON non nul.
    expect(certifications.capabilities.columnType).toBe('PgJsonb');
    expect(certifications.capabilities.notNull).toBe(true);
  });

  it('expose le flag administratif can_close', () => {
    const columns = getTableColumns(usersModule.users);
    expect(columns.canClose.columnType).toBe('PgBoolean');
    expect(columns.canClose.notNull).toBe(true);
    expect(columns.canClose.default).toBe(false);
  });
});
