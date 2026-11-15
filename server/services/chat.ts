import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  chatAttachments,
  chatChannelMembers,
  chatChannelPins,
  chatChannelPrefs,
  chatChannels,
  chatLeaveRequests,
  chatMessageBookmarks,
  chatMessageReactions,
  chatMessageReports,
  chatMessages,
  chatReads,
  chatThreadReads,
  teamMembers,
  teams,
  users,
} from '../db/schema.js';
import { emitEphemeral, emitEvent, notify } from '../utils/events.js';
import { audit } from '../utils/audit.js';
import { deleteDraftForSend } from './chatDrafts.js';
import {
  ChatStorageConfigurationError,
  ChatStorageUnavailableError,
  computeChatAttachmentSha256,
  getChatStorage,
  isChatStorageDriver,
  type ChatStorage,
  type ChatStorageDriver,
  type StoredChatAttachment,
} from './chatStorage.js';
import {
  buildChatS3ObjectUrl,
  createChatS3Client,
  readChatS3Config,
  type ChatS3FetchClient,
} from './chatStorageS3.js';

/**
 * CHAT INTERNE (P2.1, étendu V2 Lot 4) — service.
 *
 * RÈGLE D'ACCÈS, appliquée AVANT toute lecture de message :
 *   - `general` : tout utilisateur authentifié ;
 *   - `team`    : membres de l'équipe (`users.team_id` OU `team_members`) + admins ;
 *   - `admin`   : administrateurs uniquement ;
 *   - `custom`  : membres explicites + admins ;
 *   - `direct`  : les DEUX membres explicites, PERSONNE d'autre — y compris un
 *                 admin non participant, qui reçoit 403 sur les messages et ne
 *                 voit que les métadonnées via `/api/admin/chat/directs`.
 *
 * Un agent ne peut donc jamais atteindre le canal d'une autre équipe ni le
 * message direct d'un collègue : le prédicat est porté par `canAccessChannel`,
 * appelé par `getChannelForUser` avant la requête de messages. Une route
 * oubliée ne peut pas élargir l'accès, car elle n'a pas d'autre porte d'entrée
 * que ce service.
 *
 * ARCHIVAGE : `is_archived = TRUE` retire le canal de la liste et refuse les
 * nouvelles écritures (409), mais ne supprime rien. L'historique reste lisible
 * par les membres via un lien profond (`GET /channels/:id/messages` ne filtre
 * pas les archives) et l'archivage est réversible.
 */

export type ChatChannelKind = 'general' | 'team' | 'admin' | 'custom' | 'direct';

export interface ChatActor {
  userId: number;
  role: string;
  /** Équipe principale chargée par `authMiddleware` (jamais lue dans le JWT). */
  teamId?: number | null;
}

export interface ChatMember {
  id: number;
  name: string;
  role: string;
}

/**
 * Niveau de notification personnel d'un canal (migration 0039).
 *
 *   - `all`      : chaque message peut notifier (défaut historique) ;
 *   - `mentions` : seules les mentions explicites notifient ;
 *   - `none`     : aucune notification (même effet que la sourdine legacy).
 *
 * Aujourd'hui, le produit n'émet QUE des notifications de mention : `all` et
 * `mentions` sont donc équivalents côté cloche. La distinction est conservée
 * dans le contrat pour que l'ajout futur des notifications de message ne
 * change pas les préférences déjà enregistrées.
 */
export const CHAT_NOTIFY_LEVELS = ['all', 'mentions', 'none'] as const;
export type ChatNotifyLevel = (typeof CHAT_NOTIFY_LEVELS)[number];

function isNotifyLevel(value: unknown): value is ChatNotifyLevel {
  return typeof value === 'string' && (CHAT_NOTIFY_LEVELS as readonly string[]).includes(value);
}

/** Préférences personnelles d'un utilisateur sur un canal. */
export interface ChatChannelPrefs {
  pinned: boolean;
  muted: boolean;
  archived: boolean;
  /** Niveau demandé ; `muted` reste le reflet legacy de `notifyLevel === 'none'`. */
  notifyLevel: ChatNotifyLevel;
  pinnedAt: string | null;
  mutedAt: string | null;
  archivedAt: string | null;
}

/** Préférences au repos : tout est désactivé (aucune ligne en base). */
const EMPTY_PREFS: ChatChannelPrefs = {
  pinned: false,
  muted: false,
  archived: false,
  notifyLevel: 'all',
  pinnedAt: null,
  mutedAt: null,
  archivedAt: null,
};

export interface ChatChannelRow {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  teamId: number | null;
  createdBy: number | null;
  isArchived: boolean;
  directKey: string | null;
  createdAt: string;
  unread: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  members: ChatMember[];
  /** Réglages personnels (épinglé / sourdine / masqué) de l'utilisateur courant. */
  prefs: ChatChannelPrefs;
}

export interface ListChannelsOptions {
  /** Inclure les canaux masqués ou archivés (par défaut : non). */
  includeArchived?: boolean;
}

/** Référence minimale renvoyée après une création/modification. */
export interface ChatChannelRef {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  isArchived: boolean;
}

/**
 * Réactions (Lot 2). Le contrat expose des CODES STABLES, jamais l'emoji :
 * l'interface décide de la représentation, la base et les événements restent
 * lisibles et filtrables sans Unicode arbitraire. L'ordre ci-dessous est aussi
 * l'ordre d'affichage des chips.
 */
export const CHAT_REACTION_CODES = [
  'thumbs_up',
  'heart',
  'laugh',
  'tada',
  'eyes',
  'check',
] as const;

export type ChatReactionCode = (typeof CHAT_REACTION_CODES)[number];

/** Agrégat d'une réaction sur un message, pour UN appelant. */
export interface ChatReactionSummary {
  reaction: ChatReactionCode;
  count: number;
  /** L'appelant a-t-il lui-même posé cette réaction ? */
  reactedByMe: boolean;
}

export interface ToggleReactionResult {
  messageId: number;
  reaction: ChatReactionCode;
  /** `true` = réaction ajoutée, `false` = réaction retirée. */
  added: boolean;
  reactions: ChatReactionSummary[];
}

/**
 * Pièces jointes (Lot 2, étendues Lot 4d). Le contrat réseau ne transporte QUE
 * ces métadonnées : les octets restent en base ou dans un bucket privé et
 * sortent par la route authentifiée `GET /api/chat/attachments/:id`, jamais
 * dans un DTO.
 *
 * Trois types métier décident de la borne :
 *   - `image` : 2 Mio, JPEG/PNG/WebP ;
 *   - `audio` : 2 Mio, WebM/MP4/OGG ;
 *   - `file`  : 10 Mio, PDF ou ZIP (docx/xlsx sont des ZIP).
 */
export const CHAT_ATTACHMENT_MAX = 3;
/** Borne historique des images et notes vocales. */
export const CHAT_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
/** Borne des pièces jointes documentaires. */
export const CHAT_ATTACHMENT_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Plafond dur de multer : aucun octet au-delà n'entre en mémoire. */
export const CHAT_ATTACHMENT_UPLOAD_MAX_BYTES = CHAT_ATTACHMENT_FILE_MAX_BYTES;
/** Quota glissant par uploader (tous types confondus). */
export const CHAT_ATTACHMENT_QUOTA_BYTES_DEFAULT = 50 * 1024 * 1024;
export const CHAT_ATTACHMENT_QUOTA_WINDOW_HOURS_DEFAULT = 24;
/** Délai maximal pour obtenir les en-têtes d'un objet S3. */
export const CHAT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 15_000;

/** Formats images reconnus par signature binaire (Lot 2). */
export const CHAT_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** Notes vocales (Lot 4c) : conteneurs produits par MediaRecorder. */
export const CHAT_AUDIO_MIME_TYPES = ['audio/webm', 'audio/mp4', 'audio/ogg'] as const;
/** Documents (Lot 4d) : PDF et archives ZIP (dont docx/xlsx). */
export const CHAT_FILE_MIME_TYPES = ['application/pdf', 'application/zip'] as const;
/** Contrat complet accepté par l'upload (images + audio + documents). */
export const CHAT_ATTACHMENT_MIME_TYPES = [
  ...CHAT_IMAGE_MIME_TYPES,
  ...CHAT_AUDIO_MIME_TYPES,
  ...CHAT_FILE_MIME_TYPES,
] as const;
export const CHAT_ATTACHMENT_KINDS = ['image', 'audio', 'file'] as const;
export type ChatImageMime = (typeof CHAT_IMAGE_MIME_TYPES)[number];
export type ChatAudioMime = (typeof CHAT_AUDIO_MIME_TYPES)[number];
export type ChatFileMime = (typeof CHAT_FILE_MIME_TYPES)[number];
export type ChatAttachmentMime = ChatImageMime | ChatAudioMime | ChatFileMime;
export type ChatAttachmentKind = (typeof CHAT_ATTACHMENT_KINDS)[number];

export interface ChatAttachmentMeta {
  id: number;
  filename: string;
  mime: ChatAttachmentMime;
  size: number;
  kind: ChatAttachmentKind;
}

/** Fichier reçu par multer (memoryStorage) avant validation/normalisation. */
export interface ChatAttachmentUpload {
  buffer: Buffer;
  originalname?: string;
  /** Taille annoncée par le client ; la taille réelle du buffer fait foi. */
  size?: number;
}

/** Dépendances injectables des opérations de pièces jointes (tests, workers). */
export interface ChatAttachmentServiceDeps {
  storage?: ChatStorage;
  env?: NodeJS.ProcessEnv;
}

/**
 * Contenu servi par `GET /api/chat/attachments/:id`.
 *
 * `data` n'est renseigné que pour le driver base ; une ligne S3 expose un
 * `stream` (le routeur le PIPE vers la réponse, sans URL présignée). Les deux
 * ne sont jamais simultanément non nuls.
 */
export interface ChatAttachmentContent extends ChatAttachmentMeta {
  channelId: number;
  messageId: number | null;
  storageDriver: ChatStorageDriver;
  storageKey: string | null;
  data: Buffer | null;
  stream: Readable | null;
}

export interface ChatMessageRow {
  id: number;
  channelId: number;
  authorId: number | null;
  authorName: string | null;
  body: string;
  mentions: number[];
  createdAt: string;
  /** Dernière modification par l'auteur, null si jamais modifié. */
  editedAt: string | null;
  /** Tombstone : le corps n'est plus exposé, la ligne reste. */
  deletedAt: string | null;
  deletedBy: number | null;
  /** Message racine du fil, null pour un message racine (Lot 2). */
  parentMessageId: number | null;
  /** Nombre de réponses du fil ; toujours 0 sur une réponse. */
  replyCount: number;
  /** Date de la dernière réponse du fil ; null si aucune réponse. */
  lastReplyAt: string | null;
  /**
   * Réponses non lues de CE fil pour l'appelant (Lot 4a). Toujours 0 sur une
   * réponse ; calculé en une requête pour toute la page de racines.
   */
  threadUnread: number;
  /** Réactions agrégées ; vide pour un message supprimé. */
  reactions: ChatReactionSummary[];
  /** Métadonnées des pièces jointes ; jamais les octets. */
  attachments: ChatAttachmentMeta[];
  /**
   * Message d'origine d'un transfert (Lot 4c). NULL = message saisi ici.
   * Les pièces jointes de la source ne sont jamais copiées : seul le corps
   * circule, et l'interface affiche « Transféré » avec l'auteur d'origine.
   */
  forwardedFromMessageId: number | null;
  /** Auteur du message d'origine ; NULL = compte purgé ou message local. */
  forwardedFromAuthorId: number | null;
  /** Nom de l'auteur d'origine, résolu par lot (jamais d'exposition d'email). */
  forwardedFromAuthorName: string | null;
  /**
   * L'appelant a-t-il posé un signet personnel sur ce message (Lot 4a) ?
   * Donnée strictement personnelle : elle est calculée pour l'utilisateur de
   * la requête, jamais agrégée ni exposée aux autres membres.
   */
  bookmarked: boolean;
}

/** Personne proposée dans le sélecteur « Nouveau message ». */
export interface ChatPerson {
  id: number;
  name: string;
  role: string;
}

/** Métadonnées admin d'un fil direct — JAMAIS le corps d'un message. */
export interface AdminDirectMetadata {
  channelId: number;
  slug: string;
  createdAt: string;
  isArchived: boolean;
  participants: ChatMember[];
  messageCount: number;
  lastMessageAt: string | null;
}

/** Erreur métier : le routeur la traduit en statut + code stable. */
export class ChatError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** Renseigné pour les refus qui demandent un `Retry-After` (quota). */
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ChatError';
  }
}

const BODY_MAX = 2000;
const PREVIEW_MAX = 140;
const MENTIONS_MAX = 50;
const MESSAGE_LIMIT_DEFAULT = 50;
const MESSAGE_LIMIT_MAX = 100;
const NAME_MAX = 80;
const MEMBERS_MAX = 200;
/** Un transfert cible au plus 5 canaux, dédupliqués (Lot 4c). */
const FORWARD_TARGETS_MAX = 5;

export const CHAT_BODY_MAX = BODY_MAX;
export const CHAT_FORWARD_MAX_TARGETS = FORWARD_TARGETS_MAX;

/** Le canal général est semé par la migration ; on le recrée au besoin. */
const GENERAL_SLUG = 'general';
const ADMIN_SLUG = 'admin';

const isAdmin = (user: ChatActor): boolean => user.role === 'admin';

function normalizeTeamId(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Toutes les équipes dont l'utilisateur est membre.
 *
 * `users.team_id` est l'appartenance principale, `team_members` l'historique
 * complet : les deux doivent compter, sinon un agent rattaché à une équipe via
 * la console admin verrait le canal d'équipe mais pas celui de son équipe
 * secondaire (ou l'inverse, selon l'ordre de migration des données).
 */
async function teamIdsOf(user: ChatActor): Promise<number[]> {
  const ids = new Set<number>();
  const primary = normalizeTeamId(user.teamId);
  if (primary) ids.add(primary);

  const rows = await db
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .where(eq(teamMembers.userId, user.userId));
  for (const row of rows) ids.add(row.teamId);

  return [...ids];
}

/** Canaux custom/direct dont l'utilisateur est membre EXPLICITE. */
async function explicitChannelIdsOf(user: ChatActor): Promise<Set<number>> {
  const rows = await db
    .select({ channelId: chatChannelMembers.channelId })
    .from(chatChannelMembers)
    .where(eq(chatChannelMembers.userId, user.userId));
  return new Set(rows.map((row) => row.channelId));
}

interface ChatScope {
  admin: boolean;
  teamIds: number[];
  explicitChannelIds: Set<number>;
}

async function scopeOf(user: ChatActor): Promise<ChatScope> {
  return {
    admin: isAdmin(user),
    teamIds: await teamIdsOf(user),
    explicitChannelIds: await explicitChannelIdsOf(user),
  };
}

/**
 * Création PARESSEUSE des canaux d'équipe.
 *
 * Une migration ne peut pas connaître les équipes créées après elle. On crée
 * donc le canal au premier chargement de la liste, pour les équipes de
 * l'utilisateur (toutes les équipes pour un admin). Le slug `team-<id>` rend
 * l'opération idempotente : deux appels concurrents retombent sur la même
 * ligne via `ON CONFLICT (slug) DO NOTHING`.
 */
export async function ensureChannelsFor(user: ChatActor): Promise<void> {
  const admin = isAdmin(user);
  const teamIds = admin
    ? (await db.select({ id: teams.id }).from(teams)).map((row) => row.id)
    : await teamIdsOf(user);

  const teamRows = teamIds.length
    ? await db
        .select({ id: teams.id, name: teams.name })
        .from(teams)
        .where(inArray(teams.id, teamIds))
    : [];

  const wantedSlugs = [GENERAL_SLUG, ...teamRows.map((team) => `team-${team.id}`)];
  if (admin) wantedSlugs.push(ADMIN_SLUG);

  const existing = wantedSlugs.length
    ? await db
        .select({ id: chatChannels.id, slug: chatChannels.slug, name: chatChannels.name })
        .from(chatChannels)
        .where(inArray(chatChannels.slug, wantedSlugs))
    : [];
  const bySlug = new Map(existing.map((row) => [row.slug, row]));

  const toInsert: Array<{ slug: string; name: string; kind: ChatChannelKind; teamId: number | null }> = [];
  if (!bySlug.has(GENERAL_SLUG)) {
    toInsert.push({ slug: GENERAL_SLUG, name: 'Général', kind: 'general', teamId: null });
  }
  if (admin && !bySlug.has(ADMIN_SLUG)) {
    toInsert.push({ slug: ADMIN_SLUG, name: 'Administration', kind: 'admin', teamId: null });
  }
  for (const team of teamRows) {
    const slug = `team-${team.id}`;
    if (!bySlug.has(slug)) {
      toInsert.push({ slug, name: team.name, kind: 'team', teamId: team.id });
    }
  }

  if (toInsert.length > 0) {
    await db.insert(chatChannels).values(toInsert).onConflictDoNothing({ target: chatChannels.slug });
  }

  // Une équipe renommée garde son slug (l'URL des liens profonds ne change pas)
  // mais son nom affiché doit suivre : sinon le canal porte l'ancien nom pour
  // toujours, sans qu'aucun écran ne permette de le corriger.
  for (const team of teamRows) {
    const row = bySlug.get(`team-${team.id}`);
    if (row && row.name !== team.name) {
      await db.update(chatChannels).set({ name: team.name }).where(eq(chatChannels.id, row.id));
    }
  }
}

/**
 * Un canal est-il dans le périmètre de l'utilisateur ?
 *
 * `direct` est volontairement testé AVANT la branche admin : un admin non
 * participant n'a aucun accès au contenu d'une conversation privée. Il ne voit
 * que les métadonnées du fil (participants, volume, dernière activité).
 */
export function canAccessChannel(
  channel: { id: number; kind: string; teamId: number | null },
  scope: ChatScope,
): boolean {
  if (channel.kind === 'direct') return scope.explicitChannelIds.has(channel.id);
  if (scope.admin) return true;
  if (channel.kind === 'general') return true;
  if (channel.kind === 'admin') return false;
  if (channel.kind === 'team') {
    return channel.teamId !== null && scope.teamIds.includes(channel.teamId);
  }
  if (channel.kind === 'custom') return scope.explicitChannelIds.has(channel.id);
  // Type inconnu : refus par défaut. Une valeur ajoutée demain en base ne doit
  // pas devenir accessible parce que le code ne la connaît pas.
  return false;
}

/**
 * Charge un canal ET vérifie l'accès. À appeler avant toute lecture/écriture.
 * 404 si le canal n'existe pas, 403 s'il existe mais sort du périmètre : le
 * message d'erreur ne révèle jamais le contenu, seulement l'existence.
 *
 * Les canaux archivés restent accessibles ici : c'est ce qui permet à un
 * membre de relire l'historique via un lien profond. L'écriture est refusée
 * séparément par `sendMessage`.
 */
export async function getChannelForUser(user: ChatActor, channelId: number) {
  const [channel] = await db
    .select()
    .from(chatChannels)
    .where(eq(chatChannels.id, channelId))
    .limit(1);
  if (!channel) {
    throw new ChatError(404, 'channel_not_found', 'Canal introuvable');
  }
  const scope = await scopeOf(user);
  if (!canAccessChannel(channel, scope)) {
    throw new ChatError(403, 'channel_forbidden', 'Accès à ce canal refusé');
  }
  return channel;
}

/** Utilisateurs actifs d'un canal — sert aussi de liste blanche des mentions. */
export async function channelMembers(channel: {
  id: number;
  kind: string;
  teamId: number | null;
}): Promise<ChatMember[]> {
  if (channel.kind === 'general') {
    return db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(isNull(users.disabledAt))
      .orderBy(asc(users.name));
  }

  if (channel.kind === 'admin') {
    return db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(and(isNull(users.disabledAt), eq(users.role, 'admin')))
      .orderBy(asc(users.name));
  }

  if (channel.kind === 'team') {
    if (channel.teamId === null) return [];

    // Deux sources d'appartenance, plus les admins qui accèdent à tout canal.
    const direct = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(
        and(
          isNull(users.disabledAt),
          or(eq(users.role, 'admin'), eq(users.teamId, channel.teamId)),
        ),
      );

    const viaMembership = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(teamMembers)
      .innerJoin(users, eq(teamMembers.userId, users.id))
      .where(and(eq(teamMembers.teamId, channel.teamId), isNull(users.disabledAt)));

    const byId = new Map<number, ChatMember>();
    for (const row of [...direct, ...viaMembership]) byId.set(row.id, row);
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  if (channel.kind === 'custom' || channel.kind === 'direct') {
    const explicit = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(chatChannelMembers)
      .innerJoin(users, eq(chatChannelMembers.userId, users.id))
      .where(and(eq(chatChannelMembers.channelId, channel.id), isNull(users.disabledAt)))
      .orderBy(asc(users.name));

    // Un canal custom est administrable par tout admin, même non listé : il
    // doit donc pouvoir lire ET être mentionné. Un direct, lui, reste STRICTEMENT
    // limité à ses deux membres : aucun admin n'est ajouté ici.
    if (channel.kind === 'custom') {
      const admins = await db
        .select({ id: users.id, name: users.name, role: users.role })
        .from(users)
        .where(and(isNull(users.disabledAt), eq(users.role, 'admin')));
      const byId = new Map<number, ChatMember>();
      for (const row of [...explicit, ...admins]) byId.set(row.id, row);
      return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    }

    return explicit;
  }

  return [];
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Aperçu d'un message : une ligne, bornée, jamais de HTML. */
export function messagePreview(body: string): string {
  const singleLine = body.replace(/\s+/g, ' ').trim();
  // Un message peut être une simple pièce jointe (Lot 2) : l'aperçu du canal
  // et les notifications ne doivent pas afficher une ligne vide.
  if (singleLine.length === 0) return 'Pièce jointe';
  return singleLine.length > PREVIEW_MAX ? `${singleLine.slice(0, PREVIEW_MAX - 1)}…` : singleLine;
}

/**
 * Corps normalisé : espaces de bord retirés, bornes 1..2000.
 *
 * `allowEmpty` n'est ouvert QUE pour un message porteur d'au moins une pièce
 * jointe : le service vérifie d'abord la liste d'ids, puis appelle ce
 * normaliseur. Un corps vide sans pièce jointe reste refusé (`body_required`).
 */
export function normalizeMessageBody(
  raw: unknown,
  options: { allowEmpty?: boolean } = {},
): string {
  if (typeof raw !== 'string') {
    if (options.allowEmpty && (raw === undefined || raw === null)) return '';
    throw new ChatError(400, 'invalid_body', 'Le message est obligatoire');
  }
  const body = raw.trim();
  if (body.length === 0) {
    if (options.allowEmpty) return '';
    throw new ChatError(400, 'body_required', 'Le message ne peut pas être vide');
  }
  if (body.length > BODY_MAX) {
    throw new ChatError(400, 'invalid_body', `Le message dépasse ${BODY_MAX} caractères`);
  }
  return body;
}

/** Code de réaction fermé : refus explicite de tout autre texte. */
export function normalizeReaction(raw: unknown): ChatReactionCode {
  if (typeof raw !== 'string' || !(CHAT_REACTION_CODES as readonly string[]).includes(raw)) {
    throw new ChatError(400, 'invalid_reaction', 'Réaction invalide');
  }
  return raw as ChatReactionCode;
}

/** Ids de mentions uniques, entiers positifs, bornés. */
export function normalizeMentions(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ChatError(400, 'invalid_mentions', 'Les mentions doivent être une liste d’identifiants');
  }
  if (raw.length > MENTIONS_MAX) {
    throw new ChatError(400, 'invalid_mentions', `Trop de mentions (${MENTIONS_MAX} maximum)`);
  }
  const ids = new Set<number>();
  for (const value of raw) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ChatError(400, 'invalid_mentions', 'Identifiant de mention invalide');
    }
    ids.add(n);
  }
  return [...ids];
}

/**
 * Identifiants de pièces jointes à rattacher à un message. Liste unique,
 * entiers positifs, 3 maximum. Un dépassement a son propre code stable
 * (`too_many_attachments`) pour que l'interface l'explique sans parser le texte.
 */
export function normalizeAttachmentIds(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ChatError(400, 'invalid_attachments', 'Les pièces jointes doivent être une liste d’identifiants');
  }
  if (raw.length > CHAT_ATTACHMENT_MAX) {
    throw new ChatError(
      400,
      'too_many_attachments',
      `Trop de pièces jointes (${CHAT_ATTACHMENT_MAX} maximum par message)`,
    );
  }
  const ids = new Set<number>();
  for (const value of raw) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ChatError(400, 'invalid_attachments', 'Identifiant de pièce jointe invalide');
    }
    ids.add(n);
  }
  return [...ids];
}

/**
 * Détection du format par SIGNATURE BINAIRE, jamais par le `Content-Type` ni
 * l'extension fournis par le client (tous deux falsifiables). GIF, SVG, HTML
 * et tout autre format tombent donc en 415 même s'ils se déclarent PNG.
 */
export function sniffImageMime(data: Buffer): ChatImageMime | null {
  if (!Buffer.isBuffer(data)) return null;
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Détection d'une NOTE VOCALE par signature binaire (Lot 4c), jamais par le
 * `Content-Type` ni l'extension :
 *   - WebM / Matroska : en-tête EBML `1A 45 DF A3` ;
 *   - MP4 (M4A/AAC) : boîte `ftyp` aux octets 4..8 ;
 *   - OGG / Opus : magic `OggS` aux octets 0..4.
 *
 * Le conteneur ne dit pas si la piste est audio ou vidéo ; le produit
 * n'accepte que les enregistrements produits par le composeur (60 s max côté
 * client, 2 Mio côté serveur). Un MP4 vidéo renommé reste borné par la taille.
 */
export function sniffAudioMime(data: Buffer): ChatAudioMime | null {
  if (!Buffer.isBuffer(data)) return null;
  if (
    data.length >= 4 &&
    data[0] === 0x1a &&
    data[1] === 0x45 &&
    data[2] === 0xdf &&
    data[3] === 0xa3
  ) {
    return 'audio/webm';
  }
  if (data.length >= 8 && data.toString('ascii', 4, 8) === 'ftyp') {
    return 'audio/mp4';
  }
  if (data.length >= 4 && data.toString('ascii', 0, 4) === 'OggS') {
    return 'audio/ogg';
  }
  return null;
}

/**
 * Détection d'un DOCUMENT par signature binaire (Lot 4d) :
 *   - PDF : le fichier commence par `%PDF-` ;
 *   - ZIP : `PK\x03\x04` (archive standard, y compris docx/xlsx),
 *     `PK\x05\x06` (archive vide) ou `PK\x07\x08` (archive fragmentée).
 *
 * Les signatures sont testées au DÉBUT du fichier. Un HTML/SVG/XML, un
 * exécutable `MZ`/ELF ou un PDF précédé d'un préambule ne correspondent à
 * aucune signature et sont refusés en 415.
 */
export function sniffFileMime(data: Buffer): ChatFileMime | null {
  if (!Buffer.isBuffer(data)) return null;
  if (data.length >= 5 && data.toString('ascii', 0, 5) === '%PDF-') {
    return 'application/pdf';
  }
  if (
    data.length >= 4 &&
    data[0] === 0x50 &&
    data[1] === 0x4b &&
    ((data[2] === 0x03 && data[3] === 0x04) ||
      (data[2] === 0x05 && data[3] === 0x06) ||
      (data[2] === 0x07 && data[3] === 0x08))
  ) {
    return 'application/zip';
  }
  return null;
}

/** Signature combinée de l'upload : image, puis audio, puis document. */
export function sniffAttachmentMime(data: Buffer): ChatAttachmentMime | null {
  return sniffImageMime(data) ?? sniffAudioMime(data) ?? sniffFileMime(data);
}

/** Type métier d'un MIME déjà validé par signature. */
export function attachmentKindForMime(mime: ChatAttachmentMime): ChatAttachmentKind {
  if ((CHAT_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return 'image';
  if ((CHAT_AUDIO_MIME_TYPES as readonly string[]).includes(mime)) return 'audio';
  return 'file';
}

/** Borne de taille associée au type métier. */
export function attachmentMaxBytesForKind(kind: ChatAttachmentKind): number {
  return kind === 'file' ? CHAT_ATTACHMENT_FILE_MAX_BYTES : CHAT_ATTACHMENT_MAX_BYTES;
}

const ATTACHMENT_EXTENSION: Record<ChatAttachmentMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
};

/**
 * Nom de fichier sûr pour un en-tête `Content-Disposition` et l'affichage :
 * basename seul (aucun séparateur de chemin), caractères de contrôle retirés,
 * 120 caractères maximum, repli `image.<ext>`/`audio.<ext>`/`file.pdf|zip` si
 * le nom est vide ou ambigu. Les notes vocales reçoivent un repli `audio.*`.
 */
export function sanitizeAttachmentFilename(raw: unknown, mime: ChatAttachmentMime): string {
  const prefix = mime.startsWith('audio/')
    ? 'audio'
    : mime.startsWith('image/')
      ? 'image'
      : 'file';
  const fallback = `${prefix}.${ATTACHMENT_EXTENSION[mime]}`;
  if (typeof raw !== 'string') return fallback;
  const basename = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = basename
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/["\\]/g, '')
    .trim();
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') return fallback;
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const extension = dot > 0 && cleaned.length - dot <= 8 ? cleaned.slice(dot) : '';
  return `${cleaned.slice(0, Math.max(1, 120 - extension.length))}${extension}`;
}

/**
 * QUOTA D'UPLOAD (Lot 4d) — 50 Mio glissants sur 24 h par uploader, tous types
 * et tous canaux confondus. `created_at` est comparé à `NOW()` côté PostgreSQL
 * pour ne pas dépendre de l'horloge du process Node.
 *
 * Le comptage inclut les pièces rattachées ET les orphelins : un upload
 * abandonné consomme le quota jusqu'à sa purge, sinon un script pourrait
 * remplir le bucket en n'envoyant jamais de message.
 */
export interface ChatAttachmentQuotaConfig {
  quotaBytes: number;
  windowHours: number;
}

function positiveIntegerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function readChatAttachmentQuotaConfig(
  env: NodeJS.ProcessEnv = process.env,
): ChatAttachmentQuotaConfig {
  return {
    quotaBytes: positiveIntegerEnv(
      env,
      'CHAT_ATTACHMENT_QUOTA_BYTES',
      CHAT_ATTACHMENT_QUOTA_BYTES_DEFAULT,
    ),
    windowHours: positiveIntegerEnv(
      env,
      'CHAT_ATTACHMENT_QUOTA_WINDOW_HOURS',
      CHAT_ATTACHMENT_QUOTA_WINDOW_HOURS_DEFAULT,
    ),
  };
}

/** Secondes avant qu'un octet du plus ancien upload ne sorte de la fenêtre. */
function quotaRetryAfterSeconds(
  oldest: Date | string | null,
  windowHours: number,
): number {
  const fallback = Math.max(1, Math.ceil(windowHours * 3600));
  if (oldest === null) return fallback;
  const startedAt = oldest instanceof Date ? oldest.getTime() : Date.parse(oldest);
  if (!Number.isFinite(startedAt)) return fallback;
  const expiresAt = startedAt + windowHours * 3_600_000;
  return Math.max(1, Math.ceil((expiresAt - Date.now()) / 1_000));
}

function attachmentQuotaError(
  config: ChatAttachmentQuotaConfig,
  oldest: Date | string | null,
): ChatError {
  const quotaMio = Math.max(1, Math.round(config.quotaBytes / (1024 * 1024)));
  return new ChatError(
    429,
    'attachment_quota_exceeded',
    `Quota de pièces jointes atteint (${quotaMio} Mio sur ${config.windowHours} h)`,
    quotaRetryAfterSeconds(oldest, config.windowHours),
  );
}

async function attachmentQuotaUsage(
  executor: Pick<typeof db, 'select'>,
  userId: number,
  windowHours: number,
): Promise<{ used: number; oldest: Date | string | null }> {
  const [row] = await executor
    .select({
      used: sql<string>`COALESCE(SUM(${chatAttachments.size}), 0)::bigint`,
      oldest: sql<Date | string | null>`MIN(${chatAttachments.createdAt})`,
    })
    .from(chatAttachments)
    .where(
      and(
        eq(chatAttachments.uploaderId, userId),
        gte(
          chatAttachments.createdAt,
          sql`NOW() - make_interval(hours => ${windowHours})`,
        ),
      ),
    );
  return {
    used: Math.max(0, Number(row?.used ?? 0) || 0),
    oldest: row?.oldest ?? null,
  };
}

/**
 * PRÉ-CONTRÔLE appelé par la route AVANT multer : si le quota est déjà épuisé,
 * aucun octet multipart n'est parsé. La vérification exacte (taille du fichier
 * comprise) est refaite sous verrou dans `createAttachment`.
 */
export async function assertAttachmentUploadQuota(
  user: ChatActor,
  incomingBytes = 0,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const config = readChatAttachmentQuotaConfig(options.env ?? process.env);
  const usage = await attachmentQuotaUsage(db, user.userId, config.windowHours);
  const requested = Number.isFinite(incomingBytes) && incomingBytes > 0 ? incomingBytes : 0;
  if (
    usage.used >= config.quotaBytes ||
    (requested > 0 && usage.used + requested > config.quotaBytes)
  ) {
    throw attachmentQuotaError(config, usage.oldest);
  }
}

/** Ligne minimale nécessaire pour supprimer un objet externe. */
export interface ChatAttachmentObjectRow {
  storageDriver: string | null;
  storageKey: string | null;
  data?: Buffer | Uint8Array | null;
}

export interface ChatAttachmentCleanupOptions {
  storage?: ChatStorage;
  logger?: (message: string, detail?: unknown) => void;
}

export interface ChatAttachmentObjectCleanupResult {
  /** Objets S3 réellement supprimés (les lignes db ne comptent pas). */
  objectsDeleted: number;
  /** Objets dont la suppression a échoué (la ligne reste supprimée). */
  objectErrors: number;
}

/**
 * Supprime les objets EXTERNES après le commit de la suppression des lignes.
 * Best-effort : une panne S3 est loggée et comptée, jamais propagée, car la
 * ligne est déjà supprimée et rejouer la suppression la retrouve absente.
 */
export async function deleteChatAttachmentObjects(
  rows: ChatAttachmentObjectRow[],
  options: ChatAttachmentCleanupOptions = {},
): Promise<ChatAttachmentObjectCleanupResult> {
  const result: ChatAttachmentObjectCleanupResult = {
    objectsDeleted: 0,
    objectErrors: 0,
  };
  const targets = rows.filter((row) => row.storageDriver === 's3');
  if (targets.length === 0) return result;

  const logger = options.logger ?? ((message, detail) => console.error(message, detail));
  const storage = options.storage ?? getChatStorage();

  for (const row of targets) {
    try {
      await storage.delete({
        storageDriver: row.storageDriver,
        storageKey: row.storageKey,
        data: row.data ?? null,
      });
      result.objectsDeleted += 1;
    } catch (error) {
      result.objectErrors += 1;
      logger(
        `[chat] suppression de l’objet S3 impossible (${row.storageKey ?? 'sans clé'})`,
        error,
      );
    }
  }
  return result;
}

function toAttachmentStorageError(error: unknown): ChatError {
  if (error instanceof ChatError) return error;
  if (
    error instanceof ChatStorageUnavailableError ||
    error instanceof ChatStorageConfigurationError
  ) {
    return new ChatError(
      503,
      'attachment_storage_unavailable',
      'Stockage des pièces jointes indisponible',
    );
  }
  console.error('[chat] erreur de stockage inattendue:', error);
  return new ChatError(
    503,
    'attachment_storage_unavailable',
    'Stockage des pièces jointes indisponible',
  );
}

/**
 * Message parent d'une réponse. `null` explicite = message racine.
 * Tout identifiant non entier positif est un 400 `invalid_parent` : le fil ne
 * doit jamais accepter un parent deviné ou tronqué.
 */
export function normalizeParentMessageId(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ChatError(400, 'invalid_parent', 'Message parent invalide');
  }
  return n;
}

/**
 * Canaux cibles d'un TRANSFERT (Lot 4c) : 1 à 5 identifiants, dédupliqués.
 *
 * Une liste vide est un 400 explicite (`invalid_forward_targets`) et un
 * dépassement a son propre code (`too_many_forward_targets`) pour que
 * l'interface l'explique sans parser le message. Les doublons sont fusionnés
 * AVANT la validation d'accès : transférer deux fois vers le même canal ne
 * crée jamais deux copies.
 */
export function normalizeForwardTargets(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new ChatError(
      400,
      'invalid_forward_targets',
      'Les canaux cibles doivent être une liste d’identifiants',
    );
  }
  const ids = new Set<number>();
  for (const value of raw) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ChatError(400, 'invalid_forward_targets', 'Identifiant de canal invalide');
    }
    ids.add(n);
  }
  if (ids.size === 0) {
    throw new ChatError(400, 'invalid_forward_targets', 'Choisissez au moins un canal cible');
  }
  if (ids.size > FORWARD_TARGETS_MAX) {
    throw new ChatError(
      400,
      'too_many_forward_targets',
      `Trop de canaux cibles (${FORWARD_TARGETS_MAX} maximum par transfert)`,
    );
  }
  return [...ids];
}

/** Nom d'un canal custom : une ligne, bornée, jamais vide. */
export function normalizeChannelName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatError(400, 'invalid_name', 'Le nom du canal est obligatoire');
  }
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length === 0) {
    throw new ChatError(400, 'invalid_name', 'Le nom du canal ne peut pas être vide');
  }
  if (name.length > NAME_MAX) {
    throw new ChatError(400, 'invalid_name', `Le nom du canal dépasse ${NAME_MAX} caractères`);
  }
  return name;
}

/** Liste d'identifiants de membres : unique, entiers positifs, bornée. */
export function normalizeMemberIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new ChatError(400, 'invalid_members', 'Les membres doivent être une liste d’identifiants');
  }
  if (raw.length > MEMBERS_MAX) {
    throw new ChatError(400, 'invalid_members', `Trop de membres (${MEMBERS_MAX} maximum)`);
  }
  const ids = new Set<number>();
  for (const value of raw) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ChatError(400, 'invalid_members', 'Identifiant de membre invalide');
    }
    ids.add(n);
  }
  return [...ids];
}

/** Vérifie que tous les ids existent et sont actifs ; renvoie les lignes. */
async function activeUsersByIds(ids: number[]): Promise<Map<number, ChatPerson>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, name: users.name, role: users.role })
    .from(users)
    .where(and(inArray(users.id, ids), isNull(users.disabledAt)));
  return new Map(rows.map((row) => [row.id, row]));
}

async function assertActiveUserIds(ids: number[]): Promise<void> {
  const found = await activeUsersByIds(ids);
  const unknown = ids.filter((id) => !found.has(id));
  if (unknown.length > 0) {
    throw new ChatError(400, 'invalid_members', 'Un ou plusieurs membres sont inconnus ou désactivés');
  }
}

/**
 * Agrégats de réactions pour un LOT de messages.
 *
 * Deux requêtes bornées par la page remplacent une sous-requête corrélée par
 * message (N+1) : un GROUP BY sur `message_id,reaction` pour les compteurs,
 * puis les réactions de l'appelant pour `reactedByMe`. L'ordre de sortie suit
 * `CHAT_REACTION_CODES`, pas l'ordre d'insertion : deux écrans qui reçoivent
 * les mêmes compteurs affichent les chips dans le même ordre.
 */
async function reactionsForMessages(
  userId: number,
  messageIds: number[],
): Promise<Map<number, ChatReactionSummary[]>> {
  const byMessage = new Map<number, ChatReactionSummary[]>();
  if (messageIds.length === 0) return byMessage;

  const [counts, mine] = await Promise.all([
    db
      .select({
        messageId: chatMessageReactions.messageId,
        reaction: chatMessageReactions.reaction,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(chatMessageReactions)
      .where(inArray(chatMessageReactions.messageId, messageIds))
      .groupBy(chatMessageReactions.messageId, chatMessageReactions.reaction),
    db
      .select({
        messageId: chatMessageReactions.messageId,
        reaction: chatMessageReactions.reaction,
      })
      .from(chatMessageReactions)
      .where(
        and(
          inArray(chatMessageReactions.messageId, messageIds),
          eq(chatMessageReactions.userId, userId),
        ),
      ),
  ]);

  const countsByMessage = new Map<number, Map<string, number>>();
  for (const row of counts) {
    const reactions = countsByMessage.get(row.messageId) ?? new Map<string, number>();
    reactions.set(row.reaction, Number(row.count) || 0);
    countsByMessage.set(row.messageId, reactions);
  }

  const mineByMessage = new Map<number, Set<string>>();
  for (const row of mine) {
    const reactions = mineByMessage.get(row.messageId) ?? new Set<string>();
    reactions.add(row.reaction);
    mineByMessage.set(row.messageId, reactions);
  }

  for (const [messageId, reactions] of countsByMessage) {
    const mineForMessage = mineByMessage.get(messageId) ?? new Set<string>();
    byMessage.set(
      messageId,
      CHAT_REACTION_CODES.filter((code) => reactions.has(code)).map((code) => ({
        reaction: code,
        count: reactions.get(code) ?? 0,
        reactedByMe: mineForMessage.has(code),
      })),
    );
  }

  return byMessage;
}

/**
 * Métadonnées des pièces jointes d'un LOT de messages.
 *
 * Une seule requête bornée par la page (pas de N+1). La colonne `data` n'est
 * JAMAIS sélectionnée : la liste ne doit transporter que id/filename/mime/size.
 */
async function attachmentsForMessages(
  messageIds: number[],
): Promise<Map<number, ChatAttachmentMeta[]>> {
  const byMessage = new Map<number, ChatAttachmentMeta[]>();
  if (messageIds.length === 0) return byMessage;

  const rows = await db
    .select({
      id: chatAttachments.id,
      messageId: chatAttachments.messageId,
      filename: chatAttachments.filename,
      mime: chatAttachments.mime,
      size: chatAttachments.size,
      kind: chatAttachments.kind,
    })
    .from(chatAttachments)
    .where(inArray(chatAttachments.messageId, messageIds))
    .orderBy(asc(chatAttachments.id));

  for (const row of rows) {
    if (row.messageId === null) continue;
    const list = byMessage.get(row.messageId) ?? [];
    list.push({
      id: row.id,
      filename: row.filename,
      mime: row.mime as ChatAttachmentMime,
      size: row.size,
      kind: row.kind as ChatAttachmentKind,
    });
    byMessage.set(row.messageId, list);
  }
  return byMessage;
}

/**
 * Signets personnels de l'appelant pour un LOT de messages.
 *
 * Une seule requête bornée par la page : le drapeau `bookmarked` ne peut pas
 * créer de N+1 sur une page de 50 messages. Il n'est jamais calculé pour un
 * autre utilisateur — c'est une préférence personnelle, pas un compteur public.
 */
async function bookmarkedMessageIds(
  userId: number,
  messageIds: number[],
): Promise<Set<number>> {
  if (messageIds.length === 0) return new Set<number>();
  const rows = await db
    .select({ messageId: chatMessageBookmarks.messageId })
    .from(chatMessageBookmarks)
    .where(
      and(
        eq(chatMessageBookmarks.userId, userId),
        inArray(chatMessageBookmarks.messageId, messageIds),
      ),
    );
  return new Set(rows.map((row) => row.messageId));
}

/**
 * Noms des auteurs d'origine des messages TRANSFÉRÉS d'une page (Lot 4c).
 *
 * Une seule requête `users` pour toute la page : le DTO expose
 * `forwardedFromAuthorName` sans créer de N+1. La colonne ne transporte que le
 * nom, jamais l'email ni le mot de passe.
 */
async function forwardedAuthorNames(
  rows: Array<{ forwardedFromAuthorId?: number | null }>,
): Promise<Map<number, string>> {
  const ids = [
    ...new Set(
      rows
        .map((row) => row.forwardedFromAuthorId)
        .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0),
    ),
  ];
  if (ids.length === 0) return new Map();

  const authors = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, ids));
  return new Map(authors.map((author) => [author.id, author.name]));
}

function messageRow(
  row: {
    id: number;
    channelId: number;
    authorId: number | null;
    authorName: string | null;
    body: string;
    mentions: number[] | null;
    createdAt: Date | string | null;
    editedAt?: Date | string | null;
    deletedAt?: Date | string | null;
    deletedBy?: number | null;
    parentMessageId?: number | null;
    forwardedFromMessageId?: number | null;
    forwardedFromAuthorId?: number | null;
    forwardedFromAuthorName?: string | null;
  },
  reactions: ChatReactionSummary[] = [],
  thread: {
    replyCount?: number;
    lastReplyAt?: Date | string | null;
    threadUnread?: number;
  } = {},
  attachments: ChatAttachmentMeta[] = [],
  bookmarked = false,
): ChatMessageRow {
  const deletedAt = iso(row.deletedAt);
  return {
    id: row.id,
    channelId: row.channelId,
    authorId: row.authorId,
    authorName: row.authorName,
    // Le corps d'un message supprimé ne sort JAMAIS de l'API. La ligne et
    // l'auteur restent pour que le fil garde son contexte.
    body: deletedAt ? '' : row.body,
    mentions: deletedAt ? [] : (row.mentions ?? []),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    editedAt: iso(row.editedAt),
    deletedAt,
    deletedBy: row.deletedBy ?? null,
    parentMessageId: row.parentMessageId ?? null,
    replyCount: Math.max(0, Number(thread.replyCount) || 0),
    lastReplyAt: iso(thread.lastReplyAt),
    threadUnread: Math.max(0, Number(thread.threadUnread) || 0),
    // Les réactions d'un tombstone sont masquées comme le corps.
    reactions: deletedAt ? [] : reactions,
    attachments: deletedAt ? [] : attachments,
    // La provenance survit au tombstone (ce n'est pas le corps), mais l'UI
    // masque le contenu d'un message supprimé comme aujourd'hui.
    forwardedFromMessageId: row.forwardedFromMessageId ?? null,
    forwardedFromAuthorId: row.forwardedFromAuthorId ?? null,
    forwardedFromAuthorName: row.forwardedFromAuthorName ?? null,
    bookmarked,
  };
}

function channelRef(row: {
  id: number;
  slug: string;
  name: string;
  kind: string;
  isArchived: boolean;
}): ChatChannelRef {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind as ChatChannelKind,
    isArchived: row.isArchived,
  };
}

/**
 * Plancher de lecture d'un canal exprimé en ID de message.
 *
 * `chat_reads` reste volontairement horodaté (voir `schema/chat.ts`), alors
 * qu'un curseur de fil est un id. Pour comparer les deux sans changer le
 * schéma, on convertit le curseur de canal en « plus grand id créé au plus
 * tard à `last_read_at` ». Un fil ne fait donc jamais reculer le canal, et
 * `GREATEST(plancher canal, curseur fil)` est le seul floor utilisé par les
 * deux calculs de non-lu (canal et fil).
 *
 * L'argument peut être un id littéral ou `sql`chat_channels.id`` : la même
 * expression sert ainsi dans une sous-requête corrélée de `listChannels` et
 * dans la requête groupée de `listMessages`, sans divergence de sémantique.
 */
function channelReadFloorSql(channelRef: SQL | number, userId: number): SQL<number> {
  const ref = typeof channelRef === 'number' ? sql`${channelRef}` : channelRef;
  return sql<number>`COALESCE((
    SELECT MAX(floor_message.id) FROM chat_messages floor_message
     WHERE floor_message.channel_id = ${ref}
       AND floor_message.created_at <= COALESCE((
         SELECT floor_read.last_read_at FROM chat_reads floor_read
          WHERE floor_read.channel_id = ${ref} AND floor_read.user_id = ${userId}
       ), TIMESTAMP 'epoch')
  ), 0)`;
}

/**
 * Canaux accessibles + non-lu + dernier message + membres.
 *
 * Les sous-requêtes corrélées valent mieux qu'un agrégat global : chaque canal
 * a son propre curseur de lecture, et la liste reste bornée par le nombre de
 * canaux de l'utilisateur, jamais par le nombre de messages.
 *
 * `direct` n'apparaît QUE pour ses deux membres. Un admin non participant ne
 * reçoit donc ni le fil ni son aperçu : il passe par la route de métadonnées.
 */
export async function listChannels(
  user: ChatActor,
  options: ListChannelsOptions = {},
): Promise<ChatChannelRow[]> {
  await ensureChannelsFor(user);
  const scope = await scopeOf(user);

  const isExplicitMember = sql`EXISTS (
    SELECT 1 FROM chat_channel_members ccm
     WHERE ccm.channel_id = chat_channels.id AND ccm.user_id = ${user.userId}
  )`;

  const kindAccess = scope.admin
    ? or(ne(chatChannels.kind, 'direct'), isExplicitMember)
    : or(
        eq(chatChannels.kind, 'general'),
        scope.teamIds.length > 0
          ? and(eq(chatChannels.kind, 'team'), inArray(chatChannels.teamId, scope.teamIds))
          : sql`false`,
        // Couvre custom ET direct : dans les deux cas, l'appartenance est la
        // liste explicite. Un agent ne voit jamais le direct d'un collègue.
        isExplicitMember,
      );

  const conditions = [kindAccess];
  // `includeArchived` sert aux vues « archivés » explicites. Par défaut, un
  // canal globalement archivé OU masqué par l'utilisateur disparaît.
  if (!options.includeArchived) {
    conditions.push(eq(chatChannels.isArchived, false));
    conditions.push(isNull(chatChannelPrefs.archivedAt));
  }

  // La référence à la table extérieure est écrite en dur (`chat_channels.id`),
  // pas interpolée : Drizzle rendrait `${chatChannels.id}` en `"id"` et la
  // sous-requête résoudrait ce nom contre `chat_messages.id`. Le non-lu ne
  // compterait alors que les messages dont l'id coïncide avec celui du canal.
  //
  // Deux populations distinctes (Lot 4a) :
  //   - les RACINES suivent le curseur horodaté du canal ;
  //   - les RÉPONSES suivent `GREATEST(plancher canal, curseur de leur fil)`.
  // Une réponse lue dans son fil n'est donc plus comptée par le canal, sans
  // jamais avancer `chat_reads` (lire un fil ne marque pas le canal lu).
  const unread = sql<number>`(
    SELECT COUNT(*)::int FROM chat_messages unread_message
     WHERE unread_message.channel_id = chat_channels.id
       AND (unread_message.author_id IS NULL OR unread_message.author_id <> ${user.userId})
       AND (
         (
           unread_message.parent_message_id IS NULL
           AND unread_message.created_at > COALESCE(
             (SELECT channel_read.last_read_at FROM chat_reads channel_read
               WHERE channel_read.channel_id = chat_channels.id
                 AND channel_read.user_id = ${user.userId}),
             TIMESTAMP 'epoch'
           )
         )
         OR (
           unread_message.parent_message_id IS NOT NULL
           AND unread_message.id > GREATEST(
             ${channelReadFloorSql(sql`chat_channels.id`, user.userId)},
             COALESCE((
               SELECT thread_read.last_read_message_id FROM chat_thread_reads thread_read
                WHERE thread_read.user_id = ${user.userId}
                  AND thread_read.root_message_id = unread_message.parent_message_id
             ), 0)
           )
         )
       )
  )`;

  const lastMessageAt = sql<Date | null>`(
    SELECT m.created_at FROM chat_messages m
     WHERE m.channel_id = chat_channels.id
     ORDER BY m.id DESC LIMIT 1
  )`;

  const lastMessagePreview = sql<string | null>`(
    SELECT CASE
             WHEN m.deleted_at IS NOT NULL THEN 'Message supprimé'
             WHEN btrim(m.body) = '' AND EXISTS (
               SELECT 1 FROM chat_attachments a WHERE a.message_id = m.id
             ) THEN 'Pièce jointe'
             ELSE left(replace(m.body, E'\n', ' '), ${PREVIEW_MAX})
           END
      FROM chat_messages m
     WHERE m.channel_id = chat_channels.id
     ORDER BY m.id DESC LIMIT 1
  )`;

  const query = db
    .select({
      id: chatChannels.id,
      slug: chatChannels.slug,
      name: chatChannels.name,
      kind: chatChannels.kind,
      teamId: chatChannels.teamId,
      createdBy: chatChannels.createdBy,
      isArchived: chatChannels.isArchived,
      directKey: chatChannels.directKey,
      createdAt: chatChannels.createdAt,
      pinnedAt: chatChannelPrefs.pinnedAt,
      mutedAt: chatChannelPrefs.mutedAt,
      archivedAt: chatChannelPrefs.archivedAt,
      notifyLevel: chatChannelPrefs.notifyLevel,
      notifyLevelExplicit: chatChannelPrefs.notifyLevelExplicit,
      // Défaut global du compte : sert de repli quand la ligne de préférences
      // n'existe pas encore ou n'a jamais été personnalisée (0041).
      chatNotifyDefault: users.chatNotifyDefault,
      unread,
      lastMessageAt,
      lastMessagePreview,
    })
    .from(chatChannels)
    // Jointure sur les préférences de l'utilisateur COURANT uniquement : les
    // réglages d'un collègue ne fuient jamais dans cette liste.
    .leftJoin(
      chatChannelPrefs,
      and(
        eq(chatChannelPrefs.channelId, chatChannels.id),
        eq(chatChannelPrefs.userId, user.userId),
      ),
    )
    // Le défaut de notification est celui de l'appelant, jamais d'un pair :
    // la jointure porte sur `users.id = user.userId`.
    .leftJoin(users, eq(users.id, user.userId))
    .where(and(...conditions))
    .orderBy(
      // Épinglés d'abord, quel que soit leur type (décision produit Lot 1).
      sql`${chatChannelPrefs.pinnedAt} DESC NULLS LAST`,
      // Général d'abord (point d'entrée), puis les équipes, les canaux de
      // travail, l'admin, et enfin les messages directs (rendus dans leur
      // propre section par l'interface).
      sql`CASE ${chatChannels.kind}
            WHEN 'general' THEN 0
            WHEN 'team' THEN 1
            WHEN 'custom' THEN 2
            WHEN 'admin' THEN 3
            ELSE 4
          END`,
      asc(chatChannels.name),
    );

  const rows = await query;

  const membersById = await membersForChannels(rows);
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind as ChatChannelKind,
    teamId: row.teamId,
    createdBy: row.createdBy,
    isArchived: row.isArchived,
    directKey: row.directKey,
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    unread: Number(row.unread ?? 0),
    lastMessageAt: iso(row.lastMessageAt),
    lastMessagePreview: row.lastMessagePreview ?? null,
    members: membersById.get(row.id) ?? [],
    prefs: prefsFromRow(row, row.chatNotifyDefault),
  }));
}

/**
 * Projection préférences à partir d'une ligne (jointure ou SELECT direct).
 *
 * NIVEAU EFFECTIF (Lot 4b, migration 0041) :
 *   - `notify_level_explicit = TRUE` → le niveau de la ligne fait foi ;
 *   - sinon → `users.chat_notify_default` (défaut historique `all`).
 * Une jointure `LEFT JOIN` renvoie `notify_level = NULL` quand l'utilisateur
 * n'a encore aucune ligne : la préférence globale du compte s'applique alors.
 *
 * `muted` reste l'alias legacy de `notifyLevel === 'none'` : il est vrai aussi
 * quand le défaut global est `none`, même sans `muted_at` (aucun horodatage à
 * exposer, mais le client doit voir le canal comme muet).
 */
function prefsFromRow(
  row: {
    pinnedAt?: Date | string | null;
    mutedAt?: Date | string | null;
    archivedAt?: Date | string | null;
    notifyLevel?: string | null;
    notifyLevelExplicit?: boolean | null;
    chatNotifyDefault?: string | null;
  },
  defaultLevel: unknown = 'all',
): ChatChannelPrefs {
  const fallback = isNotifyLevel(defaultLevel) ? defaultLevel : 'all';
  const notifyLevel =
    row.notifyLevelExplicit === true && isNotifyLevel(row.notifyLevel)
      ? row.notifyLevel
      : fallback;
  return {
    pinned: Boolean(row.pinnedAt),
    muted: Boolean(row.mutedAt) || notifyLevel === 'none',
    archived: Boolean(row.archivedAt),
    notifyLevel,
    pinnedAt: iso(row.pinnedAt),
    mutedAt: iso(row.mutedAt),
    archivedAt: iso(row.archivedAt),
  };
}

/**
 * Variante explicite de `listChannels` pour les appelants qui veulent les
 * canaux masqués dans une section « Archivés ». Conserve l'ordre « épinglés
 * d'abord » et joint toujours les préférences de l'utilisateur courant.
 */
export async function listChannelsWithPrefs(
  user: ChatActor,
  options: ListChannelsOptions = {},
): Promise<ChatChannelRow[]> {
  return listChannels(user, options);
}

/**
 * Charge les membres par canal sans N+1 : une requête pour `general`, une pour
 * `admin`, une paire par équipe distincte, une requête groupée pour les
 * canaux custom/direct. Le résultat est indexé par identifiant de canal.
 */
async function membersForChannels(
  rows: Array<{ id: number; kind: string; teamId: number | null }>,
): Promise<Map<number, ChatMember[]>> {
  const result = new Map<number, ChatMember[]>();
  const needsGeneral = rows.some((row) => row.kind === 'general');
  const needsAdmin = rows.some((row) => row.kind === 'admin');
  const teamIds = [
    ...new Set(
      rows
        .filter((row) => row.kind === 'team' && row.teamId !== null)
        .map((row) => row.teamId as number),
    ),
  ];
  const explicitRows = rows.filter((row) => row.kind === 'custom' || row.kind === 'direct');

  if (needsGeneral) {
    const all = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(isNull(users.disabledAt))
      .orderBy(asc(users.name));
    for (const row of rows.filter((entry) => entry.kind === 'general')) {
      result.set(row.id, all);
    }
  }

  if (needsAdmin) {
    const admins = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(and(isNull(users.disabledAt), eq(users.role, 'admin')))
      .orderBy(asc(users.name));
    for (const row of rows.filter((entry) => entry.kind === 'admin')) {
      result.set(row.id, admins);
    }
  }

  for (const teamId of teamIds) {
    const members = await channelMembers({ id: 0, kind: 'team', teamId });
    for (const row of rows.filter((entry) => entry.kind === 'team' && entry.teamId === teamId)) {
      result.set(row.id, members);
    }
  }

  if (explicitRows.length > 0) {
    const channelIds = explicitRows.map((row) => row.id);
    const explicit = await db
      .select({
        channelId: chatChannelMembers.channelId,
        id: users.id,
        name: users.name,
        role: users.role,
      })
      .from(chatChannelMembers)
      .innerJoin(users, eq(chatChannelMembers.userId, users.id))
      .where(and(inArray(chatChannelMembers.channelId, channelIds), isNull(users.disabledAt)))
      .orderBy(asc(users.name));

    const customRows = explicitRows.filter((row) => row.kind === 'custom');
    const admins = customRows.length > 0
      ? await db
          .select({ id: users.id, name: users.name, role: users.role })
          .from(users)
          .where(and(isNull(users.disabledAt), eq(users.role, 'admin')))
      : [];

    for (const row of explicitRows) {
      const byId = new Map<number, ChatMember>();
      for (const member of explicit) {
        if (member.channelId === row.id) byId.set(member.id, member);
      }
      // Les admins sont administrateurs de tout canal custom, jamais d'un
      // message direct dont ils ne sont pas participants.
      if (row.kind === 'custom') {
        for (const admin of admins) byId.set(admin.id, admin);
      }
      result.set(
        row.id,
        [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr')),
      );
    }
  }

  return result;
}

export interface ListMessagesOptions {
  before?: number | null;
  limit?: number | null;
}

interface ThreadSummary {
  replyCount: number;
  lastReplyAt: Date | string | null;
}

/**
 * Agrégats de fils pour un LOT de messages racines.
 *
 * Une seule requête GROUP BY (pas une sous-requête corrélée par message) :
 * `COUNT(*)` et `MAX(created_at)` sont calculés pour les racines de la page
 * uniquement. Les réponses supprimées comptent : leur ligne reste dans le fil
 * et doit rester visible comme contexte.
 */
async function threadSummariesForRoots(rootIds: number[]): Promise<Map<number, ThreadSummary>> {
  const byRoot = new Map<number, ThreadSummary>();
  if (rootIds.length === 0) return byRoot;

  const rows = await db
    .select({
      rootId: chatMessages.parentMessageId,
      replyCount: sql<number>`COUNT(*)::int`,
      lastReplyAt: sql<Date | null>`MAX(${chatMessages.createdAt})`,
    })
    .from(chatMessages)
    .where(inArray(chatMessages.parentMessageId, rootIds))
    .groupBy(chatMessages.parentMessageId);

  for (const row of rows) {
    if (row.rootId === null) continue;
    byRoot.set(row.rootId, {
      replyCount: Number(row.replyCount) || 0,
      lastReplyAt: row.lastReplyAt,
    });
  }
  return byRoot;
}

/**
 * Réponses non lues par racine pour UN LOT de racines (Lot 4a).
 *
 * Une seule requête `GROUP BY` avec jointure sur `chat_thread_reads` : pas de
 * sous-requête par message, donc pas de N+1 quand la page contient 50 racines.
 * Le floor est exactement celui du non-lu de canal :
 * `GREATEST(plancher du curseur canal, curseur du fil)`. L'auteur n'est jamais
 * compté comme non-lu par sa propre réponse.
 */
async function threadUnreadForRoots(
  userId: number,
  channelId: number,
  rootIds: number[],
): Promise<Map<number, number>> {
  const byRoot = new Map<number, number>();
  if (rootIds.length === 0) return byRoot;

  const rows = await db
    .select({
      rootId: chatMessages.parentMessageId,
      unread: sql<number>`COUNT(*)::int`,
    })
    .from(chatMessages)
    .leftJoin(
      chatThreadReads,
      and(
        eq(chatThreadReads.userId, userId),
        eq(chatThreadReads.rootMessageId, chatMessages.parentMessageId),
      ),
    )
    .where(
      and(
        inArray(chatMessages.parentMessageId, rootIds),
        sql`(${chatMessages.authorId} IS NULL OR ${chatMessages.authorId} <> ${userId})`,
        sql`${chatMessages.id} > GREATEST(
          ${channelReadFloorSql(channelId, userId)},
          COALESCE(chat_thread_reads.last_read_message_id, 0)
        )`,
      ),
    )
    .groupBy(chatMessages.parentMessageId);

  for (const row of rows) {
    if (row.rootId === null) continue;
    byRoot.set(row.rootId, Number(row.unread) || 0);
  }
  return byRoot;
}

/**
 * Messages d'un canal, ordre chronologique croissant.
 *
 * Depuis le Lot 2, la liste principale ne contient QUE les messages racines :
 * une réponse vit dans son fil et n'est jamais insérée dans le flux du canal
 * (sinon elle apparaîtrait deux fois). Chaque racine porte `replyCount` et
 * `lastReplyAt`, agrégés en une requête bornée par la page.
 *
 * `before` est un curseur d'identifiant (pas un OFFSET) : la pagination reste
 * stable même si un message arrive entre deux pages. On lit `limit + 1` pour
 * savoir s'il reste des messages sans requête COUNT supplémentaire.
 */
export async function listMessages(
  user: ChatActor,
  channelId: number,
  options: ListMessagesOptions = {},
): Promise<{ messages: ChatMessageRow[]; hasMore: boolean }> {
  // ACCÈS AVANT LECTURE — invariant de sécurité.
  await getChannelForUser(user, channelId);

  const rawLimit = Number(options.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0
    ? Math.min(rawLimit, MESSAGE_LIMIT_MAX)
    : MESSAGE_LIMIT_DEFAULT;

  const conditions = [
    eq(chatMessages.channelId, channelId),
    isNull(chatMessages.parentMessageId),
  ];
  if (typeof options.before === 'number' && Number.isInteger(options.before) && options.before > 0) {
    conditions.push(lt(chatMessages.id, options.before));
  }

  const rows = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      authorId: chatMessages.authorId,
      authorName: users.name,
      body: chatMessages.body,
      mentions: chatMessages.mentions,
      createdAt: chatMessages.createdAt,
      editedAt: chatMessages.editedAt,
      deletedAt: chatMessages.deletedAt,
      deletedBy: chatMessages.deletedBy,
      parentMessageId: chatMessages.parentMessageId,
      forwardedFromMessageId: chatMessages.forwardedFromMessageId,
      forwardedFromAuthorId: chatMessages.forwardedFromAuthorId,
    })
    .from(chatMessages)
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(and(...conditions))
    .orderBy(desc(chatMessages.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit).reverse();
  const page = pageRows.map((row) => messageRow(row));
  // Les tombstones ne portent pas de réactions visibles : on ne les interroge
  // même pas. Une seule paire de requêtes pour toute la page (pas de N+1).
  const reactionIds = page.filter((message) => message.deletedAt === null).map((message) => message.id);
  const [
    reactionsByMessage,
    threadSummaries,
    attachmentsByMessage,
    threadUnreadByRoot,
    bookmarkedIds,
    forwardedNames,
  ] = await Promise.all([
    reactionsForMessages(user.userId, reactionIds),
    threadSummariesForRoots(page.map((message) => message.id)),
    attachmentsForMessages(page.map((message) => message.id)),
    threadUnreadForRoots(user.userId, channelId, page.map((message) => message.id)),
    bookmarkedMessageIds(user.userId, page.map((message) => message.id)),
    forwardedAuthorNames(pageRows),
  ]);
  for (const message of page) {
    const thread = threadSummaries.get(message.id);
    if (thread) {
      message.replyCount = thread.replyCount;
      message.lastReplyAt = iso(thread.lastReplyAt);
    }
    message.threadUnread = threadUnreadByRoot.get(message.id) ?? 0;
    message.reactions = message.deletedAt ? [] : (reactionsByMessage.get(message.id) ?? []);
    message.attachments = message.deletedAt ? [] : (attachmentsByMessage.get(message.id) ?? []);
    message.bookmarked = bookmarkedIds.has(message.id);
    message.forwardedFromAuthorName = message.forwardedFromAuthorId
      ? (forwardedNames.get(message.forwardedFromAuthorId) ?? null)
      : null;
  }
  return { messages: page, hasMore };
}

export interface ListRepliesOptions {
  before?: number | null;
  limit?: number | null;
}

/**
 * Réponses d'un message racine, ordre chronologique croissant.
 *
 * La première page est la QUEUE du fil (les `limit` réponses les plus
 * récentes, remises dans l'ordre ascendant) ; `before` charge les plus
 * anciennes. `hasMore` indique qu'il reste des réponses avant la première de
 * la page. L'accès est vérifié sur le canal de la racine AVANT de renvoyer le
 * moindre contenu.
 */
export async function listReplies(
  user: ChatActor,
  rootMessageId: number,
  options: ListRepliesOptions = {},
): Promise<{ root: ChatMessageRow; replies: ChatMessageRow[]; hasMore: boolean }> {
  const [rootRow] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      authorId: chatMessages.authorId,
      authorName: users.name,
      body: chatMessages.body,
      mentions: chatMessages.mentions,
      createdAt: chatMessages.createdAt,
      editedAt: chatMessages.editedAt,
      deletedAt: chatMessages.deletedAt,
      deletedBy: chatMessages.deletedBy,
      parentMessageId: chatMessages.parentMessageId,
      forwardedFromMessageId: chatMessages.forwardedFromMessageId,
      forwardedFromAuthorId: chatMessages.forwardedFromAuthorId,
    })
    .from(chatMessages)
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(eq(chatMessages.id, rootMessageId))
    .limit(1);

  if (!rootRow) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }

  // 403/404 du canal avant toute lecture du fil : un non-membre n'apprend rien.
  await getChannelForUser(user, rootRow.channelId);

  if (rootRow.parentMessageId !== null) {
    throw new ChatError(
      400,
      'invalid_parent_level',
      'Un fil ne peut être ouvert que depuis un message racine',
    );
  }

  const rawLimit = Number(options.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0
    ? Math.min(rawLimit, MESSAGE_LIMIT_MAX)
    : MESSAGE_LIMIT_DEFAULT;

  const conditions = [
    eq(chatMessages.parentMessageId, rootMessageId),
    eq(chatMessages.channelId, rootRow.channelId),
  ];
  if (typeof options.before === 'number' && Number.isInteger(options.before) && options.before > 0) {
    conditions.push(lt(chatMessages.id, options.before));
  }

  const rows = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      authorId: chatMessages.authorId,
      authorName: users.name,
      body: chatMessages.body,
      mentions: chatMessages.mentions,
      createdAt: chatMessages.createdAt,
      editedAt: chatMessages.editedAt,
      deletedAt: chatMessages.deletedAt,
      deletedBy: chatMessages.deletedBy,
      parentMessageId: chatMessages.parentMessageId,
      forwardedFromMessageId: chatMessages.forwardedFromMessageId,
      forwardedFromAuthorId: chatMessages.forwardedFromAuthorId,
    })
    .from(chatMessages)
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(and(...conditions))
    .orderBy(desc(chatMessages.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).reverse().map((row) => messageRow(row));
  const rootDeleted = rootRow.deletedAt !== null;
  const reactionIds = [
    ...page.filter((message) => message.deletedAt === null).map((message) => message.id),
    ...(rootDeleted ? [] : [rootRow.id]),
  ];
  const [
    reactionsByMessage,
    thread,
    attachmentsByMessage,
    threadUnreadByRoot,
    bookmarkedIds,
    forwardedNames,
  ] = await Promise.all([
    reactionsForMessages(user.userId, reactionIds),
    threadSummariesForRoots([rootMessageId]),
    attachmentsForMessages([...page.map((message) => message.id), rootRow.id]),
    threadUnreadForRoots(user.userId, rootRow.channelId, [rootMessageId]),
    bookmarkedMessageIds(user.userId, [...page.map((message) => message.id), rootRow.id]),
    forwardedAuthorNames([rootRow, ...rows]),
  ]);
  for (const message of page) {
    message.reactions = message.deletedAt ? [] : (reactionsByMessage.get(message.id) ?? []);
    message.attachments = message.deletedAt ? [] : (attachmentsByMessage.get(message.id) ?? []);
    message.bookmarked = bookmarkedIds.has(message.id);
    message.forwardedFromAuthorName = message.forwardedFromAuthorId
      ? (forwardedNames.get(message.forwardedFromAuthorId) ?? null)
      : null;
  }

  const summary = thread.get(rootMessageId);
  const root = messageRow(
    {
      ...rootRow,
      forwardedFromAuthorName: rootRow.forwardedFromAuthorId
        ? (forwardedNames.get(rootRow.forwardedFromAuthorId) ?? null)
        : null,
    },
    rootDeleted ? [] : (reactionsByMessage.get(rootRow.id) ?? []),
    {
      replyCount: summary?.replyCount,
      lastReplyAt: summary?.lastReplyAt,
      threadUnread: threadUnreadByRoot.get(rootMessageId) ?? 0,
    },
    rootDeleted ? [] : (attachmentsByMessage.get(rootRow.id) ?? []),
    bookmarkedIds.has(rootRow.id),
  );

  return { root, replies: page, hasMore };
}

/**
 * UPLOAD D'UNE PIÈCE JOINTE — accès et archivage AVANT toute lecture d'octets.
 *
 * Le fichier arrive en mémoire (multer memoryStorage) : on vérifie d'abord le
 * canal, puis le plafond dur, puis la SIGNATURE BINAIRE, puis la borne du type
 * métier. Ni le `Content-Type` ni l'extension du client ne décident du format.
 *
 * Les octets sont écrits dans le driver AVANT la transaction. Si le quota ou
 * l'insertion échoue, l'objet S3 déjà écrit est supprimé : une panne de base
 * ne laisse jamais d'objet orphelin dans le bucket. Inversement, une panne de
 * stockage ne crée aucune ligne.
 *
 * La ligne est insérée avec `message_id = NULL` ; elle ne devient lisible que
 * par son uploader jusqu'à son rattachement transactionnel à un message.
 */
export async function createAttachment(
  user: ChatActor,
  channelId: number,
  file: ChatAttachmentUpload | undefined,
  deps: ChatAttachmentServiceDeps = {},
): Promise<ChatAttachmentMeta> {
  const channel = await getChannelForUser(user, channelId);
  if (channel.isArchived) {
    throw new ChatError(409, 'channel_archived', 'Ce canal est archivé : upload refusé');
  }

  const buffer = file?.buffer;
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ChatError(400, 'invalid_attachment', 'Fichier vide ou invalide');
  }
  if (buffer.length > CHAT_ATTACHMENT_UPLOAD_MAX_BYTES) {
    throw new ChatError(
      413,
      'attachment_too_large',
      `Pièce jointe trop volumineuse (${CHAT_ATTACHMENT_UPLOAD_MAX_BYTES / (1024 * 1024)} Mio maximum)`,
    );
  }

  const mime = sniffAttachmentMime(buffer);
  if (!mime) {
    throw new ChatError(
      415,
      'unsupported_attachment_type',
      'Format non supporté : JPEG, PNG, WebP, WebM, MP4, OGG, PDF ou ZIP uniquement',
    );
  }

  const kind = attachmentKindForMime(mime);
  const maxBytes = attachmentMaxBytesForKind(kind);
  if (buffer.length > maxBytes) {
    throw new ChatError(
      413,
      'attachment_too_large',
      `Pièce jointe trop volumineuse (${maxBytes / (1024 * 1024)} Mio maximum pour ce format)`,
    );
  }

  const filename = sanitizeAttachmentFilename(file?.originalname, mime);
  const sha256 = computeChatAttachmentSha256(buffer);
  const storage = deps.storage ?? getChatStorage();

  let stored: StoredChatAttachment;
  try {
    stored = await storage.put(buffer, mime, channelId, sha256);
  } catch (error) {
    throw toAttachmentStorageError(error);
  }

  const quota = readChatAttachmentQuotaConfig(deps.env ?? process.env);
  try {
    const [row] = await db.transaction(async (tx) => {
      // Verrou utilisateur : sérialise le comptage et l'insertion de TOUS les
      // uploads de cet utilisateur, y compris deux onglets simultanés. Sans ce
      // verrou, deux transactions pourraient lire le même usage et dépasser le
      // quota ensemble.
      const [locked] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, user.userId))
        .for('update');
      if (!locked) {
        throw new ChatError(403, 'user_unavailable', 'Compte utilisateur indisponible');
      }

      const usage = await attachmentQuotaUsage(tx, user.userId, quota.windowHours);
      if (usage.used + buffer.length > quota.quotaBytes) {
        throw attachmentQuotaError(quota, usage.oldest);
      }

      return tx
        .insert(chatAttachments)
        .values({
          channelId,
          messageId: null,
          uploaderId: user.userId,
          filename,
          mime,
          kind,
          size: buffer.length,
          data: stored.data,
          storageDriver: stored.storageDriver,
          storageKey: stored.storageKey,
          sha256: stored.sha256,
        })
        .returning({
          id: chatAttachments.id,
          filename: chatAttachments.filename,
          mime: chatAttachments.mime,
          size: chatAttachments.size,
          kind: chatAttachments.kind,
        });
    });

    return {
      id: row.id,
      filename: row.filename,
      mime: row.mime as ChatAttachmentMime,
      size: row.size,
      kind: row.kind as ChatAttachmentKind,
    };
  } catch (error) {
    // Quota refusé ou insertion échouée : l'objet S3 déjà écrit n'a plus de
    // ligne qui le référence. La suppression est best-effort ; l'erreur
    // d'origine (429/409/500) reste celle rendue au client.
    await deleteChatAttachmentObjects(
      [
        {
          storageDriver: stored.storageDriver,
          storageKey: stored.storageKey,
          data: stored.data,
        },
      ],
      { storage },
    );
    throw error;
  }
}

export interface ChatAttachmentReadDeps {
  env?: NodeJS.ProcessEnv;
  /** Client S3 injectable (tests, futur proxy) ; jamais une URL présignée. */
  s3Client?: ChatS3FetchClient;
}

/**
 * Ouvre un flux de lecture S3 signé côté serveur. Aucune URL présignée n'est
 * générée : la réponse S3 reste privée et le routeur la PIPE vers le client
 * authentifié. Le timeout ne couvre que l'obtention des en-têtes ; une fois le
 * corps ouvert, un téléchargement lent n'est pas coupé arbitrairement.
 */
async function openChatAttachmentStream(
  storageKey: string,
  deps: ChatAttachmentReadDeps,
): Promise<Readable> {
  const { config, missing } = readChatS3Config(deps.env ?? process.env);
  if (!config) {
    throw new ChatError(
      503,
      'attachment_storage_unavailable',
      `Stockage des pièces jointes indisponible (${missing.join(', ') || 'configuration S3 absente'})`,
    );
  }

  let client: ChatS3FetchClient;
  try {
    client = deps.s3Client ?? createChatS3Client(config);
  } catch {
    throw new ChatError(
      503,
      'attachment_storage_unavailable',
      'Stockage des pièces jointes indisponible',
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    CHAT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  );
  let response: Response;
  try {
    response = await client.fetch(buildChatS3ObjectUrl(config, storageKey), {
      method: 'GET',
      signal: controller.signal,
    });
  } catch {
    throw new ChatError(
      503,
      'attachment_storage_unavailable',
      'Stockage des pièces jointes injoignable',
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    throw new ChatError(404, 'attachment_not_found', 'Pièce jointe introuvable');
  }
  if (!response.ok || !response.body) {
    throw new ChatError(
      503,
      'attachment_storage_unavailable',
      'Stockage des pièces jointes indisponible',
    );
  }

  return Readable.fromWeb(response.body as never);
}

/**
 * Lecture authentifiée des octets.
 *
 * - upload non rattaché : SEUL son uploader peut le lire (404 pour les autres,
 *   afin de ne pas révéler son existence) ;
 * - pièce jointe rattachée : `getChannelForUser` applique le périmètre du canal ;
 * - message supprimé entre-temps : 404, les octets sont déjà purgés par le
 *   tombstone mais le contrôle couvre la course ;
 * - ligne `db` : les octets sont lus APRÈS l'autorisation et rendus en Buffer ;
 * - ligne `s3` : un flux signé est ouvert, jamais une URL présignée.
 */
export async function getAttachmentForUser(
  user: ChatActor,
  attachmentId: number,
  deps: ChatAttachmentReadDeps = {},
): Promise<ChatAttachmentContent> {
  const [row] = await db
    .select({
      id: chatAttachments.id,
      channelId: chatAttachments.channelId,
      messageId: chatAttachments.messageId,
      uploaderId: chatAttachments.uploaderId,
      filename: chatAttachments.filename,
      mime: chatAttachments.mime,
      size: chatAttachments.size,
      kind: chatAttachments.kind,
      storageDriver: chatAttachments.storageDriver,
      storageKey: chatAttachments.storageKey,
    })
    .from(chatAttachments)
    .where(eq(chatAttachments.id, attachmentId))
    .limit(1);

  if (!row) {
    throw new ChatError(404, 'attachment_not_found', 'Pièce jointe introuvable');
  }

  if (row.messageId === null) {
    if (row.uploaderId !== user.userId) {
      throw new ChatError(404, 'attachment_not_found', 'Pièce jointe introuvable');
    }
  } else {
    await getChannelForUser(user, row.channelId);
    const [message] = await db
      .select({ id: chatMessages.id, deletedAt: chatMessages.deletedAt })
      .from(chatMessages)
      .where(eq(chatMessages.id, row.messageId))
      .limit(1);
    if (!message || message.deletedAt) {
      throw new ChatError(404, 'attachment_not_found', 'Pièce jointe introuvable');
    }
  }

  const storageDriverRaw = row.storageDriver ?? 'db';
  if (!isChatStorageDriver(storageDriverRaw)) {
    throw new ChatError(
      503,
      'attachment_storage_unavailable',
      'Support de stockage de la pièce jointe inconnu',
    );
  }

  const base = {
    id: row.id,
    channelId: row.channelId,
    messageId: row.messageId,
    filename: row.filename,
    mime: row.mime as ChatAttachmentMime,
    size: row.size,
    kind: row.kind as ChatAttachmentKind,
    storageDriver: storageDriverRaw as ChatStorageDriver,
  };

  if (storageDriverRaw === 's3') {
    const storageKey = row.storageKey?.trim();
    if (!storageKey) {
      throw new ChatError(
        503,
        'attachment_storage_unavailable',
        'Pièce jointe S3 sans clé de stockage',
      );
    }
    const stream = await openChatAttachmentStream(storageKey, deps);
    return { ...base, storageKey, data: null, stream };
  }

  // Les octets ne sont lus qu'APRÈS la vérification d'accès : une requête
  // refusée ne fait jamais remonter le BYTEA depuis PostgreSQL.
  const [content] = await db
    .select({ data: chatAttachments.data })
    .from(chatAttachments)
    .where(eq(chatAttachments.id, attachmentId))
    .limit(1);
  if (!content?.data) {
    // Une ligne `db` sans octets est incohérente : jamais un Buffer vide.
    throw new ChatError(404, 'attachment_not_found', 'Pièce jointe introuvable');
  }

  return {
    ...base,
    storageKey: null,
    data: Buffer.isBuffer(content.data) ? content.data : Buffer.from(content.data),
    stream: null,
  };
}

export interface SendMessageInput {
  /** Optionnel IFF `attachmentIds` non vide. */
  body?: string;
  mentions?: number[];
  /** Message racine du fil (Lot 2). Absent/null = message racine. */
  parentMessageId?: number | null;
  /** Pièces jointes déjà uploadées à rattacher (3 maximum). */
  attachmentIds?: number[];
}

/**
 * Valide le parent d'une réponse avant insertion.
 *
 * UN SEUL NIVEAU : le parent doit être une racine du MÊME canal, non supprimée.
 * Les codes sont stables et distincts pour que l'interface puisse expliquer le
 * refus (fil fermé, message supprimé, parent d'un autre canal).
 */
export async function assertReplyParent(channelId: number, parentMessageId: number): Promise<void> {
  const [parent] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      parentMessageId: chatMessages.parentMessageId,
      deletedAt: chatMessages.deletedAt,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, parentMessageId))
    .limit(1);

  if (!parent) {
    throw new ChatError(404, 'parent_not_found', 'Le message parent est introuvable');
  }
  if (parent.channelId !== channelId) {
    // Le parent n'appartient pas à la conversation ciblée : identifiant
    // inutilisable ici. Aucun contenu de l'autre canal n'est renvoyé.
    throw new ChatError(400, 'invalid_parent', 'Le message parent appartient à un autre canal');
  }
  if (parent.deletedAt) {
    throw new ChatError(409, 'parent_deleted', 'Impossible de répondre à un message supprimé');
  }
  if (parent.parentMessageId !== null) {
    throw new ChatError(
      409,
      'invalid_parent_level',
      'Les réponses ne peuvent pas être imbriquées : répondez au message racine',
    );
  }
}

/**
 * Écrit un message, avance le curseur de SON auteur, puis diffuse.
 *
 * L'ordre est délibéré :
 *   1. accès (403/404) et archivage (409) ;
 *   2. parent de fil validé (racine, même canal, non supprimée) ;
 *   3. mentions validées contre les membres RÉELS du canal — une mention vers
 *      un agent d'une autre équipe est un 400, pas une notification ;
 *   4. insertion ;
 *   5. curseur de l'auteur (sinon son propre message compterait comme non lu) ;
 *   6. événement `chat.message` visible des seuls membres, avec
 *      `parentMessageId` pour que chaque client sache s'il s'agit d'une racine
 *      ou d'une réponse de fil ;
 *   7. notifications de mention, après l'événement, pour que le badge et la
 *      cloche ne se contredisent pas si l'un des deux échoue.
 *
 * Pour un direct, `channelMembers` ne renvoie QUE les deux participants :
 * l'événement et les notifications ne fuient donc jamais vers un admin.
 */
export async function sendMessage(
  user: ChatActor,
  channelId: number,
  input: SendMessageInput,
): Promise<ChatMessageRow> {
  const channel = await getChannelForUser(user, channelId);
  if (channel.isArchived) {
    throw new ChatError(409, 'channel_archived', 'Ce canal est archivé et ne reçoit plus de messages');
  }
  const attachmentIds = normalizeAttachmentIds(input.attachmentIds);
  // Un corps vide n'est accepté QUE si au moins une pièce jointe est rattachée.
  const body = normalizeMessageBody(input.body, { allowEmpty: attachmentIds.length > 0 });
  const mentions = normalizeMentions(input.mentions);
  const parentMessageId = normalizeParentMessageId(input.parentMessageId);
  if (parentMessageId !== null) {
    await assertReplyParent(channelId, parentMessageId);
  }

  const members = await channelMembers(channel);
  const allowed = new Set(members.map((member) => member.id));
  const unknown = mentions.filter((id) => !allowed.has(id));
  if (unknown.length > 0) {
    throw new ChatError(
      400,
      'mention_not_member',
      'Chaque personne mentionnée doit être membre du canal',
    );
  }

  // Lien pièces jointes + insertion du message dans UNE transaction : soit
  // toutes les pièces jointes sont rattachées, soit aucune (rollback).
  const { inserted, attachments } = await db.transaction(async (tx) => {
    const [message] = await tx
      .insert(chatMessages)
      .values({ channelId, authorId: user.userId, body, mentions, parentMessageId })
      .returning();

    // Le brouillon du contexte disparaît DANS la même transaction que le
    // message : si la suite échoue (pièce jointe invalide, contrainte,
    // rollback), le brouillon est restauré pour que l'utilisateur réessaie.
    await deleteDraftForSend(tx, user, channelId, parentMessageId);

    const meta: ChatAttachmentMeta[] = [];
    if (attachmentIds.length > 0) {
      const rows = await tx
        .select({
          id: chatAttachments.id,
          channelId: chatAttachments.channelId,
          uploaderId: chatAttachments.uploaderId,
          messageId: chatAttachments.messageId,
          filename: chatAttachments.filename,
          mime: chatAttachments.mime,
          size: chatAttachments.size,
          kind: chatAttachments.kind,
        })
        .from(chatAttachments)
        .where(inArray(chatAttachments.id, attachmentIds));

      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const attachmentId of attachmentIds) {
        const row = byId.get(attachmentId);
        if (!row) {
          throw new ChatError(404, 'attachment_not_found', 'Pièce jointe introuvable');
        }
        if (row.uploaderId !== user.userId) {
          throw new ChatError(403, 'attachment_forbidden', 'Cette pièce jointe appartient à un autre utilisateur');
        }
        if (row.channelId !== channelId) {
          throw new ChatError(400, 'invalid_attachment', 'La pièce jointe appartient à un autre canal');
        }
        if (row.messageId !== null) {
          throw new ChatError(400, 'invalid_attachment', 'Cette pièce jointe est déjà rattachée à un message');
        }
        meta.push({
          id: row.id,
          filename: row.filename,
          mime: row.mime as ChatAttachmentMime,
          size: row.size,
          kind: row.kind as ChatAttachmentKind,
        });
      }

      // Mise à jour conditionnelle : une requête concurrente qui aurait déjà
      // lié la ligne fait échouer TOUT le lot, jamais un rattachement partiel.
      const linked = await tx
        .update(chatAttachments)
        .set({ messageId: message.id })
        .where(
          and(
            inArray(chatAttachments.id, attachmentIds),
            isNull(chatAttachments.messageId),
            eq(chatAttachments.uploaderId, user.userId),
            eq(chatAttachments.channelId, channelId),
          ),
        )
        .returning({ id: chatAttachments.id });
      if (linked.length !== attachmentIds.length) {
        throw new ChatError(409, 'attachment_unavailable', 'Une pièce jointe vient d’être utilisée ailleurs');
      }
    }

    return { inserted: message, attachments: meta };
  });

  // `NOW()` côté base, jamais `new Date()` : `created_at` est posé par le même
  // horloge SQL, donc le curseur et les messages sont comparables même si le
  // fuseau du process Node diffère de celui de PostgreSQL (cas réel quand l'API
  // et la base ne sont pas sur la même machine).
  await db
    .insert(chatReads)
    .values({ channelId, userId: user.userId, lastReadAt: sql`NOW()` })
    .onConflictDoUpdate({
      target: [chatReads.channelId, chatReads.userId],
      set: { lastReadAt: sql`NOW()` },
    });

  // POLITIQUE DE RÉAPPARITION DES MESSAGES DIRECTS : masquer un DM (`leave`)
  // pose `chat_channel_prefs.archived_at` sans supprimer la membership. Un
  // NOUVEAU message dans le fil le fait réapparaître pour TOUS ses membres —
  // la conversation redevient active, la masquer à nouveau reste possible.
  // Le même effet est obtenu en rouvrant explicitement le fil via
  // `getOrCreateDirect` (voir plus bas).
  if (channel.kind === 'direct') {
    await db
      .update(chatChannelPrefs)
      .set({ archivedAt: null, updatedAt: sql`NOW()` })
      .where(
        and(
          eq(chatChannelPrefs.channelId, channelId),
          sql`${chatChannelPrefs.archivedAt} IS NOT NULL`,
        ),
      );
  }

  const [author] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, user.userId))
    .limit(1);
  const authorName = author?.name ?? null;

  // `members` est exactement la liste de visibilité : tous les actifs pour
  // `general`, équipe+admins pour `team`, admins pour `admin`, explicites+admins
  // pour `custom`, et STRICTEMENT les deux participants pour `direct`.
  const visibleUserIds = members.map((member) => member.id);
  await emitEvent({
    kind: 'chat.message',
    actor: { userId: user.userId, role: user.role },
    summary: `${authorName ?? 'Un collègue'} dans #${channel.slug} : ${messagePreview(body)}`,
    payload: {
      channelId,
      messageId: inserted.id,
      authorId: user.userId,
      mentions,
      // Une réponse de fil est un `chat.message` normal : le parent permet aux
      // clients de router l'événement vers le fil concerné sans seconde route.
      parentMessageId: inserted.parentMessageId ?? null,
    },
    visibleUserIds,
    dedupeKey: `chat-message:${inserted.id}`,
  });

  const preview = messagePreview(body);
  // Les destinataires en sourdine (`muted_at`) ou au niveau `none` ne reçoivent
  // AUCUNE notification de mention : le réglage couvre le badge ET la cloche.
  //
  // `all` et `mentions` sont volontairement traités à l'identique ici : le
  // produit ne crée aujourd'hui que des notifications de mention. Quand des
  // notifications de message seront ajoutées, elles devront lire `notify_level`
  // (all) et cette boucle restera réservée aux mentions.
  const muted = await mutedUserIds(channelId, mentions);
  for (const mentionedId of mentions) {
    if (muted.has(mentionedId)) continue;
    await notify({
      userId: mentionedId,
      kind: 'chat.mention',
      title: `${authorName ?? 'Un collègue'} vous a mentionné dans #${channel.name}`,
      body: preview,
      link: `/chat?channel=${channelId}`,
      dedupeKey: `chat-mention:${inserted.id}:${mentionedId}`,
    });
  }

  return messageRow(
    {
      id: inserted.id,
      channelId: inserted.channelId,
      authorId: inserted.authorId,
      authorName,
      body: inserted.body,
      mentions: inserted.mentions,
      createdAt: inserted.createdAt,
      parentMessageId: inserted.parentMessageId,
    },
    [],
    {},
    attachments,
  );
}

/** Entrée du transfert : les canaux cibles, 1 à 5, dédupliqués. */
export interface ForwardMessageInput {
  channelIds?: number[];
}

/**
 * TRANSFÉRER UN MESSAGE (Lot 4c) — corps seul, un à cinq canaux.
 *
 * Le contrat est volontairement restrictif :
 *   - SEUL le corps circule : ni pièces jointes, ni mentions, ni fil parent,
 *     ni réactions. La copie est un message racine (`parent_message_id = NULL`)
 *     avec `mentions = []` ;
 *   - la provenance (`forwarded_from_*`) est posée sur CHAQUE copie, jamais
 *     le canal source (un message direct ne doit pas révéler son canal) ;
 *   - un message supprimé ne se transfère pas (409 `message_deleted`) et un
 *     corps vide (message image/audio seul) est refusé (400
 *     `forward_empty_body`) : il n'y a rien à copier ;
 *   - l'accès au canal SOURCE est vérifié AVANT la lecture du corps ; les
 *     canaux cibles sont TOUS validés (accès + non archivés) avant la moindre
 *     écriture, sinon un transfert partiel serait possible ;
 *   - les copies sont insérées dans UNE transaction : soit tous les canaux
 *     reçoivent le message, soit aucun ;
 *   - re-transférer une copie est autorisé : la provenance pointe alors vers
 *     la copie source, pas vers le message d'origine lointain.
 *
 * Aucune notification n'est créée : un transfert est une action de l'acteur,
 * pas une mention. Chaque canal reçoit un `chat.message` visible des SEULS
 * membres réels (deux participants pour un direct), sans le corps.
 */
export async function forwardMessage(
  user: ChatActor,
  sourceMessageId: number,
  input: ForwardMessageInput = {},
): Promise<ChatMessageRow[]> {
  const sourceId = Number(sourceMessageId);
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }

  // 1. Métadonnées seulement : le corps n'est PAS sélectionné avant l'accès.
  const [source] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      authorId: chatMessages.authorId,
      deletedAt: chatMessages.deletedAt,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, sourceId))
    .limit(1);

  if (!source) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }

  // 2. ACCÈS AU CANAL SOURCE AVANT TOUTE LECTURE DE CORPS — invariant.
  await getChannelForUser(user, source.channelId);

  if (source.deletedAt) {
    throw new ChatError(409, 'message_deleted', 'Ce message a été supprimé');
  }

  // 3. Corps seul, après autorisation. Un message sans texte (pièce jointe
  //    uniquement) n'a rien à transférer dans ce contrat.
  const [sourceBody] = await db
    .select({ body: chatMessages.body, deletedAt: chatMessages.deletedAt })
    .from(chatMessages)
    .where(eq(chatMessages.id, sourceId))
    .limit(1);
  if (!sourceBody) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }
  // Course avec une suppression entre les deux lectures : le tombstone gagne.
  if (sourceBody.deletedAt) {
    throw new ChatError(409, 'message_deleted', 'Ce message a été supprimé');
  }
  const body = sourceBody.body.trim();
  if (body.length === 0) {
    throw new ChatError(
      400,
      'forward_empty_body',
      'Ce message ne contient pas de texte à transférer',
    );
  }

  // 4. Cibles normalisées et TOUTES validées avant la transaction.
  const targetIds = normalizeForwardTargets(input.channelIds);
  const targetChannels = await Promise.all(
    targetIds.map((channelId) => getChannelForUser(user, channelId)),
  );
  const archived = targetChannels.find((channel) => channel.isArchived);
  if (archived) {
    throw new ChatError(409, 'channel_archived', 'Un canal cible est archivé et ne reçoit plus de messages');
  }

  // 5. Insertion atomique de toutes les copies. `mentions = []` et parent NULL
  //    sont explicites : un transfert ne mentionne personne et n'ouvre pas de
  //    fil. Aucune pièce jointe n'est copiée.
  const inserted = await db.transaction(async (tx) =>
    tx
      .insert(chatMessages)
      .values(
        targetChannels.map((channel) => ({
          channelId: channel.id,
          authorId: user.userId,
          body,
          mentions: [] as number[],
          parentMessageId: null,
          forwardedFromMessageId: sourceId,
          forwardedFromAuthorId: source.authorId,
        })),
      )
      .returning(),
  );

  const byChannel = new Map(inserted.map((message) => [message.channelId, message]));

  // 6. Curseur de l'auteur avancé sur CHAQUE cible, comme après un envoi.
  await db
    .insert(chatReads)
    .values(
      targetChannels.map((channel) => ({
        channelId: channel.id,
        userId: user.userId,
        lastReadAt: sql`NOW()`,
      })),
    )
    .onConflictDoUpdate({
      target: [chatReads.channelId, chatReads.userId],
      set: { lastReadAt: sql`NOW()` },
    });

  // 7. Un direct masqué réapparaît pour ses deux membres (même politique que
  //    `sendMessage`), sans recréer la membership.
  const directTargetIds = targetChannels
    .filter((channel) => channel.kind === 'direct')
    .map((channel) => channel.id);
  if (directTargetIds.length > 0) {
    await db
      .update(chatChannelPrefs)
      .set({ archivedAt: null, updatedAt: sql`NOW()` })
      .where(
        and(
          inArray(chatChannelPrefs.channelId, directTargetIds),
          sql`${chatChannelPrefs.archivedAt} IS NOT NULL`,
        ),
      );
  }

  const [actor] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, user.userId))
    .limit(1);
  const actorName = actor?.name ?? null;
  const sourceAuthorName = await authorNameOf(source.authorId);

  const results: ChatMessageRow[] = [];
  for (const channel of targetChannels) {
    const copy = byChannel.get(channel.id);
    if (!copy) {
      // La transaction a réussi mais une ligne manque : incohérence impossible
      // à ignorer. On refuse plutôt que de renvoyer un DTO partiel.
      throw new ChatError(500, 'forward_failed', 'Le transfert n’a pas pu être finalisé');
    }

    // Audit PAR CIBLE, sans corps : uniquement ids et provenance.
    await audit({
      entity: 'chat_message',
      entityId: copy.id,
      action: 'forward',
      actorUserId: user.userId,
      before: { sourceMessageId: sourceId },
      after: {
        channelId: channel.id,
        forwardedFromMessageId: sourceId,
        forwardedFromAuthorId: source.authorId,
      },
    });

    const members = await channelMembers(channel);
    await emitEvent({
      kind: 'chat.message',
      actor: { userId: user.userId, role: user.role },
      summary: `${actorName ?? 'Un collègue'} a transféré un message dans #${channel.slug}`,
      payload: {
        channelId: channel.id,
        messageId: copy.id,
        authorId: user.userId,
        mentions: [],
        parentMessageId: null,
        forwardedFromMessageId: sourceId,
        forwardedFromAuthorId: source.authorId,
      },
      visibleUserIds: members.map((member) => member.id),
      dedupeKey: `chat-message:${copy.id}`,
    });

    results.push(
      messageRow({
        ...copy,
        authorName: actorName,
        forwardedFromAuthorName: sourceAuthorName,
      }),
    );
  }

  return results;
}

async function loadMessageForUser(user: ChatActor, messageId: number) {
  const [message] = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId))
    .limit(1);
  if (!message) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }
  const channel = await getChannelForUser(user, message.channelId);
  return { message, channel };
}

async function authorNameOf(userId: number | null): Promise<string | null> {
  if (userId === null) return null;
  const [row] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.name ?? null;
}

/**
 * MODIFIER UN MESSAGE — auteur uniquement, tant qu'il n'est pas supprimé.
 *
 * La fenêtre d'édition est PENDING : aucune borne arbitraire n'est posée ici.
 * Un admin ne réécrit jamais les mots d'un agent ; il peut en revanche
 * supprimer un message (modération), ce qui est une action distincte et
 * auditée. Le corps est normalisé comme à l'envoi (1..2000 caractères).
 */
export async function editMessage(
  user: ChatActor,
  messageId: number,
  rawBody: unknown,
): Promise<ChatMessageRow> {
  const { message, channel } = await loadMessageForUser(user, messageId);
  if (message.authorId !== user.userId) {
    throw new ChatError(403, 'not_message_author', 'Seul l’auteur peut modifier ce message');
  }
  if (message.deletedAt) {
    throw new ChatError(409, 'message_deleted', 'Ce message a été supprimé');
  }
  if (channel.isArchived) {
    throw new ChatError(409, 'channel_archived', 'Ce canal est archivé');
  }
  const body = normalizeMessageBody(rawBody);

  const [updated] = await db
    .update(chatMessages)
    .set({ body, editedAt: sql`NOW()` })
    .where(eq(chatMessages.id, messageId))
    .returning();

  await audit({
    entity: 'chat_message',
    entityId: messageId,
    action: 'edit',
    actorUserId: user.userId,
    before: { body: message.body },
    after: { body },
  });

  const members = await channelMembers(channel);
  await emitEvent({
    kind: 'chat.message.updated',
    actor: { userId: user.userId, role: user.role },
    summary: `Message modifié dans #${channel.slug}`,
    payload: {
      channelId: channel.id,
      messageId,
      authorId: message.authorId,
      editedAt: iso(updated.editedAt),
    },
    visibleUserIds: members.map((member) => member.id),
    dedupeKey: `chat-message-edit:${messageId}:${updated.editedAt?.getTime?.() ?? Date.now()}`,
  });

  const attachmentsByMessage = await attachmentsForMessages([messageId]);
  const bookmarkedIds = await bookmarkedMessageIds(user.userId, [messageId]);
  const forwardedNames = await forwardedAuthorNames([updated]);
  return messageRow(
    {
      ...updated,
      authorName: await authorNameOf(updated.authorId),
      forwardedFromAuthorName: updated.forwardedFromAuthorId
        ? (forwardedNames.get(updated.forwardedFromAuthorId) ?? null)
        : null,
    },
    [],
    {},
    attachmentsByMessage.get(messageId) ?? [],
    bookmarkedIds.has(messageId),
  );
}

/**
 * Clôt TOUS les signalements pending d'un message supprimé, dans la
 * transaction du tombstone. Le statut distingue la modération de l'auteur :
 *   • admin (non auteur) → `resolved` : la suppression est la décision ;
 *   • auteur              → `dismissed` : le retrait n'est pas un arbitrage.
 *
 * Sans cette clôture, des lignes `pending` survivaient à `deleted_at` et la
 * console admin affichait éternellement des signalements d'un message dont le
 * corps n'existe plus. Les audits sont écrits APRÈS le commit par
 * `auditClosedReports`, comme les autres audits chat.
 */
async function closePendingReportsForMessageInTx(
  tx: any,
  input: { messageId: number; actor: ChatActor; moderation: boolean },
): Promise<Array<{ id: number; status: string }>> {
  const status = input.moderation ? 'resolved' : 'dismissed';
  const resolutionNote = input.moderation
    ? 'Message supprimé par un administrateur'
    : 'Message supprimé par son auteur';
  return tx
    .update(chatMessageReports)
    .set({
      status,
      resolvedAt: sql`NOW()`,
      resolvedBy: input.actor.userId,
      resolutionNote,
    })
    .where(and(
      eq(chatMessageReports.messageId, input.messageId),
      eq(chatMessageReports.status, 'pending'),
    ))
    .returning({ id: chatMessageReports.id, status: chatMessageReports.status });
}

async function auditClosedReports(
  reports: Array<{ id: number; status: string }>,
  input: { messageId: number; actor: ChatActor },
): Promise<void> {
  for (const report of reports) {
    await audit({
      entity: 'chat_message_report',
      entityId: report.id,
      action: report.status === 'resolved' ? 'resolve' : 'dismiss',
      actorUserId: input.actor.userId,
      before: { status: 'pending' },
      after: {
        status: report.status,
        resolvedBy: input.actor.userId,
        messageId: input.messageId,
        source: 'message_delete',
      },
    });
  }
}

/**
 * SUPPRIMER UN MESSAGE — tombstone, jamais de DELETE physique.
 *
 * L'auteur peut retirer son propre message ; un admin peut modérer n'importe
 * quel message. Le corps et les mentions sont effacés, `deleted_at` et
 * `deleted_by` restent : le fil garde la place du message, l'audit garde la
 * trace de l'action. Rejouer la suppression est idempotent.
 */
export interface DeleteMessageOptions extends ChatAttachmentCleanupOptions {}

export async function deleteMessage(
  user: ChatActor,
  messageId: number,
  options: DeleteMessageOptions = {},
): Promise<ChatMessageRow> {
  const { message, channel } = await loadMessageForUser(user, messageId);
  const isAuthor = message.authorId === user.userId;
  if (!isAuthor && !isAdmin(user)) {
    throw new ChatError(403, 'not_message_author', 'Seul l’auteur ou un administrateur peut supprimer ce message');
  }

  if (!message.deletedAt) {
    // Tombstone = la ligne message reste, mais les OCTETS des pièces jointes
    // et les réactions disparaissent physiquement : aucun octet orphelin ne
    // survit à la suppression. Les DELETE et l'UPDATE sont atomiques ; les
    // objets S3 sont supprimés APRÈS le commit, en best-effort.
    const { updated, removedAttachments, closedReports } = await db.transaction(async (tx) => {
      const removedAttachments = await tx
        .select({
          storageDriver: chatAttachments.storageDriver,
          storageKey: chatAttachments.storageKey,
          data: chatAttachments.data,
        })
        .from(chatAttachments)
        .where(eq(chatAttachments.messageId, messageId));
      await tx.delete(chatAttachments).where(eq(chatAttachments.messageId, messageId));
      await tx.delete(chatMessageReactions).where(eq(chatMessageReactions.messageId, messageId));
      // Une épingle pointe vers un message visible : elle disparaît avec le
      // tombstone. Les SIGNETS, eux, survivent (préférence personnelle).
      await tx.delete(chatChannelPins).where(eq(chatChannelPins.messageId, messageId));
      const [updated] = await tx
        .update(chatMessages)
        .set({
          body: '',
          mentions: sql`'{}'::integer[]`,
          deletedAt: sql`NOW()`,
          deletedBy: user.userId,
        })
        .where(eq(chatMessages.id, messageId))
        .returning();
      // Le message disparaît : tous ses signalements pending sont clos dans la
      // même transaction (resolve si modération admin, dismiss si auteur).
      const closedReports = await closePendingReportsForMessageInTx(tx, {
        messageId,
        actor: user,
        moderation: !isAuthor,
      });
      return { updated, removedAttachments, closedReports };
    });

    await deleteChatAttachmentObjects(removedAttachments, options);

    await auditClosedReports(closedReports, { messageId, actor: user });

    await audit({
      entity: 'chat_message',
      entityId: messageId,
      action: 'delete',
      actorUserId: user.userId,
      before: {
        channelId: message.channelId,
        authorId: message.authorId,
        body: message.body,
        mentions: message.mentions ?? [],
      },
      after: { deletedAt: iso(updated.deletedAt), deletedBy: user.userId },
    });

    const members = await channelMembers(channel);
    await emitEvent({
      kind: 'chat.message.deleted',
      actor: { userId: user.userId, role: user.role },
      summary: `Message supprimé dans #${channel.slug}`,
      payload: {
        channelId: channel.id,
        messageId,
        authorId: message.authorId,
        deletedBy: user.userId,
      },
      visibleUserIds: members.map((member) => member.id),
      dedupeKey: `chat-message-delete:${messageId}`,
    });

    const bookmarkedIds = await bookmarkedMessageIds(user.userId, [messageId]);
    const forwardedNames = await forwardedAuthorNames([updated]);
    return messageRow(
      {
        ...updated,
        authorName: await authorNameOf(updated.authorId),
        forwardedFromAuthorName: updated.forwardedFromAuthorId
          ? (forwardedNames.get(updated.forwardedFromAuthorId) ?? null)
          : null,
      },
      [],
      {},
      [],
      bookmarkedIds.has(messageId),
    );
  }

  // Rejouer la suppression reste idempotent : on nettoie aussi les octets,
  // réactions et épingles d'un tombstone créé par une version antérieure, sans
  // nouvel audit ni nouvel événement.
  const { removedAttachments: replayedAttachments, closedReports: replayedClosedReports } = await db.transaction(async (tx) => {
    const removedAttachments = await tx
      .select({
        storageDriver: chatAttachments.storageDriver,
        storageKey: chatAttachments.storageKey,
        data: chatAttachments.data,
      })
      .from(chatAttachments)
      .where(eq(chatAttachments.messageId, messageId));
    await tx.delete(chatAttachments).where(eq(chatAttachments.messageId, messageId));
    await tx.delete(chatMessageReactions).where(eq(chatMessageReactions.messageId, messageId));
    await tx.delete(chatChannelPins).where(eq(chatChannelPins.messageId, messageId));
    // Guérison des tombstones antérieurs : un signalement encore pending sur
    // un message déjà supprimé est clos ici, sans nouvel audit de message.
    const closedReports = await closePendingReportsForMessageInTx(tx, {
      messageId,
      actor: user,
      moderation: !isAuthor,
    });
    return { removedAttachments, closedReports };
  });
  await deleteChatAttachmentObjects(replayedAttachments, options);
  await auditClosedReports(replayedClosedReports, { messageId, actor: user });

  const bookmarkedIds = await bookmarkedMessageIds(user.userId, [messageId]);
  const forwardedNames = await forwardedAuthorNames([message]);
  return messageRow(
    {
      ...message,
      authorName: await authorNameOf(message.authorId),
      forwardedFromAuthorName: message.forwardedFromAuthorId
        ? (forwardedNames.get(message.forwardedFromAuthorId) ?? null)
        : null,
    },
    [],
    {},
    [],
    bookmarkedIds.has(messageId),
  );
}

/**
 * TOGGLE D'UNE RÉACTION — idempotent par construction.
 *
 * Le triplet (message, utilisateur, réaction) est la clé primaire. Dans une
 * transaction : INSERT ... ON CONFLICT DO NOTHING ; si aucune ligne n'est
 * insérée, la réaction existait déjà et le même appel la retire. Deux clics
 * rapides ne peuvent donc ni créer de doublon ni laisser un demi-état.
 *
 * Refus explicites : message supprimé (409 `message_deleted`) et canal archivé
 * (409 `channel_archived`). L'archivage reste lisible, mais n'accepte aucune
 * écriture — une réaction en est une.
 *
 * L'événement SSE ne transporte que des identifiants et le code stable : jamais
 * le corps du message, jamais d'octets de pièce jointe. `visibleUserIds` est la
 * liste des membres réels du canal (deux participants pour un direct).
 */
export async function toggleReaction(
  user: ChatActor,
  messageId: number,
  rawReaction: unknown,
): Promise<ToggleReactionResult> {
  const reaction = normalizeReaction(rawReaction);
  const { message, channel } = await loadMessageForUser(user, messageId);

  if (message.deletedAt) {
    throw new ChatError(409, 'message_deleted', 'Ce message a été supprimé');
  }
  if (channel.isArchived) {
    throw new ChatError(409, 'channel_archived', 'Ce canal est archivé');
  }

  const added = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(chatMessageReactions)
      .values({ messageId, userId: user.userId, reaction })
      .onConflictDoNothing({
        target: [
          chatMessageReactions.messageId,
          chatMessageReactions.userId,
          chatMessageReactions.reaction,
        ],
      })
      .returning({ messageId: chatMessageReactions.messageId });

    if (inserted.length > 0) return true;

    await tx
      .delete(chatMessageReactions)
      .where(
        and(
          eq(chatMessageReactions.messageId, messageId),
          eq(chatMessageReactions.userId, user.userId),
          eq(chatMessageReactions.reaction, reaction),
        ),
      );
    return false;
  });

  const [reactionsByMessage, members] = await Promise.all([
    reactionsForMessages(user.userId, [messageId]),
    channelMembers(channel),
  ]);

  await emitEvent({
    kind: 'chat.message.reaction',
    actor: { userId: user.userId, role: user.role },
    summary: `Réaction sur un message dans #${channel.slug}`,
    payload: {
      channelId: channel.id,
      messageId,
      userId: user.userId,
      reaction,
      added,
    },
    visibleUserIds: members.map((member) => member.id),
    // Chaque toggle est un fait distinct (ajout puis retrait) : la clé doit
    // rester unique sous peine de perdre le second événement.
    dedupeKey: `chat-reaction:${messageId}:${user.userId}:${reaction}:${randomUUID()}`,
  });

  return {
    messageId,
    reaction,
    added,
    reactions: reactionsByMessage.get(messageId) ?? [],
  };
}

/**
 * Avance le curseur de lecture, puis signale l'accusé aux autres participants.
 *
 * L'UPSERT est la seule source de vérité (`chat_reads.last_read_at`) ; l'émission
 * éphémère vient APRÈS, pour qu'un client ne puisse jamais afficher « Lu » sur
 * un curseur que la base n'a pas encore accepté. On ne diffuse que les canaux à
 * fanout borné (`direct`, `custom`, `team`) : `general` et `admin` peuvent
 * compter des centaines de membres et n'affichent pas d'accusé nominatif — les
 * inonder d'un événement par lecture serait du bruit sans valeur produit.
 */
export async function markChannelRead(
  user: ChatActor,
  channelId: number,
): Promise<{ channelId: number; lastReadAt: string; unread: number }> {
  const channel = await getChannelForUser(user, channelId);
  const [row] = await db
    .insert(chatReads)
    .values({ channelId, userId: user.userId, lastReadAt: sql`NOW()` })
    .onConflictDoUpdate({
      target: [chatReads.channelId, chatReads.userId],
      set: { lastReadAt: sql`NOW()` },
    })
    .returning({ lastReadAt: chatReads.lastReadAt });

  // Lire le canal efface les badges de fil : toutes les réponses présentes
  // sont désormais couvertes par le curseur horodaté. On supprime les curseurs
  // de fil de CE canal (et de lui seul) pour que le prochain non-lu reparte
  // d'une base propre. Cette suppression ne touche jamais `chat_reads`.
  await db.delete(chatThreadReads).where(
    sql`chat_thread_reads.root_message_id IN (
      SELECT root.id FROM chat_messages root
       WHERE root.channel_id = ${channelId} AND root.parent_message_id IS NULL
    )`,
  );

  const lastReadAt = iso(row?.lastReadAt) ?? new Date().toISOString();
  const receiptKind = channel.kind === 'direct' || channel.kind === 'custom' || channel.kind === 'team';
  if (receiptKind) {
    const members = await channelMembers(channel);
    emitEphemeral({
      kind: 'chat.read',
      actorUserId: user.userId,
      payload: { channelId, userId: user.userId, lastReadAt },
      // `channelMembers` est déjà la liste exacte : deux participants pour un
      // direct, membres + admins pour un custom/équipe. Aucun bypass admin.
      visibleUserIds: members.map((member) => member.id),
    });
  }

  return {
    channelId,
    lastReadAt,
    unread: 0,
  };
}

export interface ThreadReadResult {
  rootMessageId: number;
  /** Dernier id de réponse couvert par le curseur (0 si le fil est vide). */
  lastReadMessageId: number;
  /** Après un marquage réussi, le fil n'a plus de réponse non lue. */
  threadUnread: number;
}

/**
 * Marque un FIL comme lu pour l'appelant (Lot 4a).
 *
 * Le serveur calcule lui-même `MAX(reply.id)` : le client ne peut ni inventer
 * un curseur, ni marquer « lu » une réponse qu'il n'a jamais reçue. L'UPSERT
 * utilise `GREATEST(existant, nouveau)` : deux onglets qui lisent le même fil
 * ne peuvent pas faire reculer le curseur.
 *
 * L'accès au canal de la racine est vérifié AVANT le niveau d'imbrication,
 * comme `listReplies` : un non-membre n'apprend rien de l'existence du fil.
 * Une réponse (et non une racine) est refusée en 400 `invalid_parent_level`.
 */
export async function markThreadRead(
  user: ChatActor,
  rootMessageId: number,
): Promise<ThreadReadResult> {
  const [root] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      parentMessageId: chatMessages.parentMessageId,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, rootMessageId))
    .limit(1);

  if (!root) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }

  await getChannelForUser(user, root.channelId);

  if (root.parentMessageId !== null) {
    throw new ChatError(
      400,
      'invalid_parent_level',
      'Un fil ne peut être marqué lu que depuis un message racine',
    );
  }

  const [latest] = await db
    .select({ lastReadMessageId: sql<number>`COALESCE(MAX(${chatMessages.id}), 0)::int` })
    .from(chatMessages)
    .where(eq(chatMessages.parentMessageId, rootMessageId));

  const maxReplyId = Number(latest?.lastReadMessageId ?? 0);

  const [row] = await db
    .insert(chatThreadReads)
    .values({
      userId: user.userId,
      rootMessageId,
      lastReadMessageId: maxReplyId,
      updatedAt: sql`NOW()`,
    })
    .onConflictDoUpdate({
      target: [chatThreadReads.userId, chatThreadReads.rootMessageId],
      set: {
        // Référence de table écrite en dur : dans `DO UPDATE`, Drizzle rendrait
        // la colonne sans qualification et l'expression pourrait être ambiguë.
        lastReadMessageId: sql`GREATEST(chat_thread_reads.last_read_message_id, ${maxReplyId})`,
        updatedAt: sql`NOW()`,
      },
    })
    .returning({ lastReadMessageId: chatThreadReads.lastReadMessageId });

  return {
    rootMessageId,
    lastReadMessageId: Number(row?.lastReadMessageId ?? maxReplyId),
    threadUnread: 0,
  };
}

export interface UnreadSummary {
  total: number;
  channels: Array<{ channelId: number; slug: string; name: string; unread: number }>;
}

/** Total et détail par canal — contrat du badge de navigation. */
export async function unreadSummary(user: ChatActor): Promise<UnreadSummary> {
  const channels = await listChannels(user);
  // Un canal en sourdine (`muted`) ou au niveau `none` ne nourrit JAMAIS le
  // badge : c'est le sens même du réglage. Il reste visible dans la liste (avec
  // ses messages non lus) pour que l'utilisateur puisse le consulter à la
  // demande. `mentions` conserve le badge : seules les notifications sont
  // restreintes, pas le suivi de lecture.
  const scoped = channels
    .filter((channel) => !channel.prefs.muted && channel.prefs.notifyLevel !== 'none')
    .map((channel) => ({
      channelId: channel.id,
      slug: channel.slug,
      name: channel.name,
      unread: channel.unread,
    }));
  return {
    total: scoped.reduce((sum, channel) => sum + channel.unread, 0),
    channels: scoped,
  };
}

// ---------------------------------------------------------------------------
// V2 Lot 4 — messages directs
// ---------------------------------------------------------------------------

/**
 * Ouvre (ou retrouve) le fil direct entre l'utilisateur et `targetUserId`.
 *
 * IDEMPOTENT DANS LES DEUX SENS : la clé est la paire ORDONNÉE
 * `min:max`, donc A→B et B→A retombent sur la même ligne. L'insertion utilise
 * `ON CONFLICT (direct_key) DO NOTHING` — deux requêtes concurrentes ne créent
 * jamais deux fils. Les deux lignes de `chat_channel_members` sont posées avec
 * `ON CONFLICT DO NOTHING`, ce qui répare aussi un fil créé sans ses membres.
 */
export async function getOrCreateDirect(
  user: ChatActor,
  targetUserId: number,
): Promise<ChatChannelRef> {
  if (targetUserId === user.userId) {
    throw new ChatError(400, 'self_direct_forbidden', 'Vous ne pouvez pas vous écrire à vous-même');
  }

  const rows = await db
    .select({ id: users.id, name: users.name, disabledAt: users.disabledAt })
    .from(users)
    .where(inArray(users.id, [user.userId, targetUserId]));
  const self = rows.find((row) => row.id === user.userId);
  const target = rows.find((row) => row.id === targetUserId);
  if (!self) throw new ChatError(403, 'actor_not_found', 'Compte introuvable');
  if (!target || target.disabledAt) {
    // Même refus pour « inconnu » et « désactivé » : inutile de distinguer.
    throw new ChatError(400, 'invalid_user', 'Ce destinataire est inconnu ou désactivé');
  }

  const low = Math.min(user.userId, targetUserId);
  const high = Math.max(user.userId, targetUserId);
  const directKey = `${low}:${high}`;
  const slug = `dm-${low}-${high}`;
  const name = `${self.name} et ${target.name}`;

  const [inserted] = await db
    .insert(chatChannels)
    .values({
      slug,
      name,
      kind: 'direct',
      teamId: null,
      createdBy: user.userId,
      isArchived: false,
      directKey,
    })
    .onConflictDoNothing({ target: chatChannels.directKey })
    .returning();

  let channel = inserted;
  if (!channel) {
    const [existing] = await db
      .select()
      .from(chatChannels)
      .where(eq(chatChannels.directKey, directKey))
      .limit(1);
    channel = existing;
  }
  if (!channel) {
    throw new ChatError(500, 'direct_unavailable', 'Impossible d’ouvrir la conversation');
  }

  await db
    .insert(chatChannelMembers)
    .values([
      { channelId: channel.id, userId: low },
      { channelId: channel.id, userId: high },
    ])
    .onConflictDoNothing();

  // Réouverture explicite : si l'appelant avait masqué ce fil via « quitter »,
  // le geste de rouvrir la conversation le fait revenir immédiatement.
  await db
    .update(chatChannelPrefs)
    .set({ archivedAt: null, updatedAt: sql`NOW()` })
    .where(
      and(
        eq(chatChannelPrefs.channelId, channel.id),
        eq(chatChannelPrefs.userId, user.userId),
        sql`${chatChannelPrefs.archivedAt} IS NOT NULL`,
      ),
    );

  return channelRef(channel);
}

/** Personnes actives avec qui l'utilisateur peut ouvrir un message direct. */
export async function listPeople(user: ChatActor): Promise<ChatPerson[]> {
  return db
    .select({ id: users.id, name: users.name, role: users.role })
    .from(users)
    .where(and(isNull(users.disabledAt), ne(users.id, user.userId)))
    .orderBy(asc(users.name));
}

// ---------------------------------------------------------------------------
// V2 Lot 4 — administration des canaux de travail
// ---------------------------------------------------------------------------

async function requireAdmin(user: ChatActor): Promise<void> {
  if (!isAdmin(user)) {
    throw new ChatError(403, 'admin_required', 'Réservé aux administrateurs');
  }
}

async function loadChannel(channelId: number) {
  const [channel] = await db
    .select()
    .from(chatChannels)
    .where(eq(chatChannels.id, channelId))
    .limit(1);
  if (!channel) throw new ChatError(404, 'channel_not_found', 'Canal introuvable');
  return channel;
}

/**
 * Crée un canal de travail `custom`.
 *
 * Les admins sont administrateurs de tout canal custom même s'ils ne figurent
 * pas dans `memberIds` (règle d'accès), mais ils ne sont pas stockés dans la
 * liste explicite : celle-ci représente les personnes ajoutées par l'admin.
 */
export async function createCustomChannel(
  user: ChatActor,
  input: { name: string; memberIds: number[] },
): Promise<ChatChannelRef> {
  await requireAdmin(user);
  const name = normalizeChannelName(input.name);
  const memberIds = normalizeMemberIds(input.memberIds);
  await assertActiveUserIds(memberIds);

  const [channel] = await db
    .insert(chatChannels)
    .values({
      slug: `custom-${randomUUID()}`,
      name,
      kind: 'custom',
      teamId: null,
      createdBy: user.userId,
      isArchived: false,
      directKey: null,
    })
    .returning();

  if (memberIds.length > 0) {
    await db
      .insert(chatChannelMembers)
      .values(memberIds.map((userId) => ({ channelId: channel.id, userId })))
      .onConflictDoNothing();
  }

  await audit({
    entity: 'chat_channel',
    entityId: channel.id,
    action: 'create',
    actorUserId: user.userId,
    after: { name, kind: 'custom', memberIds },
  });

  return channelRef(channel);
}

/**
 * Canaux custom archivés, pour que l'admin puisse les restaurer.
 *
 * Ils sont volontairement absents de `listChannels` (un canal archivé ne doit
 * pas réapparaître dans la navigation). Cette vue admin est la seule porte de
 * retour ; elle ne renvoie que les métadonnées du canal, jamais les messages.
 */
export async function listArchivedCustomChannels(user: ChatActor): Promise<ChatChannelRef[]> {
  await requireAdmin(user);
  const rows = await db
    .select({
      id: chatChannels.id,
      slug: chatChannels.slug,
      name: chatChannels.name,
      kind: chatChannels.kind,
      isArchived: chatChannels.isArchived,
    })
    .from(chatChannels)
    .where(and(eq(chatChannels.kind, 'custom'), eq(chatChannels.isArchived, true)))
    .orderBy(asc(chatChannels.name));
  return rows.map(channelRef);
}

/**
 * Renomme et/ou archive un canal `custom`.
 *
 * Seuls les canaux custom sont gérés ici : `general`, `team` et `admin` ont un
 * nom dérivé (équipe, rôle) qu'une écriture manuelle rendrait incohérent, et un
 * direct est privé — un admin n'a pas à le renommer ni l'archiver.
 */
export async function updateCustomChannel(
  user: ChatActor,
  channelId: number,
  patch: { name?: string; archived?: boolean },
): Promise<ChatChannelRef> {
  await requireAdmin(user);
  const channel = await loadChannel(channelId);
  if (channel.kind !== 'custom') {
    throw new ChatError(400, 'channel_not_manageable', 'Seuls les canaux personnalisés sont modifiables');
  }

  const values: { name?: string; isArchived?: boolean } = {};
  if (patch.name !== undefined) values.name = normalizeChannelName(patch.name);
  if (patch.archived !== undefined) values.isArchived = patch.archived;
  if (values.name === undefined && values.isArchived === undefined) {
    throw new ChatError(400, 'empty_patch', 'Aucune modification demandée');
  }

  const [updated] = await db
    .update(chatChannels)
    .set(values)
    .where(eq(chatChannels.id, channelId))
    .returning();

  await audit({
    entity: 'chat_channel',
    entityId: channelId,
    action: values.isArchived !== undefined
      ? (values.isArchived ? 'archive' : 'restore')
      : 'rename',
    actorUserId: user.userId,
    before: { name: channel.name, isArchived: channel.isArchived },
    after: { name: updated.name, isArchived: updated.isArchived },
  });

  return channelRef(updated);
}

/**
 * Remplace la liste explicite des membres d'un canal `custom`.
 *
 * Remplacement total (PUT) : l'admin envoie l'état voulu, pas un delta. Les
 * admins restent implicitement administrateurs et ne sont pas ajoutés à la
 * table. Un membre retiré perd immédiatement l'accès (le prochain
 * `getChannelForUser` le refuse), mais ses messages passés restent dans le fil.
 */
export async function replaceCustomChannelMembers(
  user: ChatActor,
  channelId: number,
  memberIdsRaw: number[],
): Promise<ChatMember[]> {
  await requireAdmin(user);
  const channel = await loadChannel(channelId);
  if (channel.kind !== 'custom') {
    throw new ChatError(400, 'channel_not_manageable', 'Seuls les canaux personnalisés ont des membres explicites');
  }
  const memberIds = normalizeMemberIds(memberIdsRaw);
  await assertActiveUserIds(memberIds);

  const previous = await db
    .select({ userId: chatChannelMembers.userId })
    .from(chatChannelMembers)
    .where(eq(chatChannelMembers.channelId, channelId));

  await db.transaction(async (tx) => {
    await tx.delete(chatChannelMembers).where(eq(chatChannelMembers.channelId, channelId));
    if (memberIds.length > 0) {
      await tx
        .insert(chatChannelMembers)
        .values(memberIds.map((userId) => ({ channelId, userId })));
    }
  });

  await audit({
    entity: 'chat_channel',
    entityId: channelId,
    action: 'members',
    actorUserId: user.userId,
    before: { memberIds: previous.map((row) => row.userId).sort((a, b) => a - b) },
    after: { memberIds: [...memberIds].sort((a, b) => a - b) },
  });

  return channelMembers(channel);
}

/**
 * Métadonnées des fils directs, pour l'admin.
 *
 * CONTRAT DE CONFIDENTIALITÉ : cette fonction ne sélectionne JAMAIS
 * `chat_messages.body` ni un aperçu. Elle expose uniquement les participants,
 * le nombre de messages et la dernière activité. Un admin non participant peut
 * donc superviser l'USAGE du chat privé sans en lire le CONTENU.
 */
export async function listDirectMetadata(): Promise<AdminDirectMetadata[]> {
  const channels = await db
    .select({
      id: chatChannels.id,
      slug: chatChannels.slug,
      createdAt: chatChannels.createdAt,
      isArchived: chatChannels.isArchived,
    })
    .from(chatChannels)
    .where(eq(chatChannels.kind, 'direct'))
    .orderBy(desc(chatChannels.id));

  if (channels.length === 0) return [];

  const channelIds = channels.map((channel) => channel.id);
  const participants = await db
    .select({
      channelId: chatChannelMembers.channelId,
      id: users.id,
      name: users.name,
      role: users.role,
    })
    .from(chatChannelMembers)
    .innerJoin(users, eq(chatChannelMembers.userId, users.id))
    .where(inArray(chatChannelMembers.channelId, channelIds))
    .orderBy(asc(users.name));

  // Agrégat volontairement limité à COUNT et MAX(created_at). Aucune colonne
  // de contenu n'entre dans cette requête.
  const aggregates = await db
    .select({
      channelId: chatMessages.channelId,
      messageCount: sql<number>`COUNT(*)::int`,
      lastMessageAt: sql<Date | null>`MAX(chat_messages.created_at)`,
    })
    .from(chatMessages)
    .innerJoin(chatChannels, eq(chatMessages.channelId, chatChannels.id))
    .where(eq(chatChannels.kind, 'direct'))
    .groupBy(chatMessages.channelId);

  const byChannel = new Map(aggregates.map((row) => [row.channelId, row]));

  return channels.map((channel) => {
    const aggregate = byChannel.get(channel.id);
    return {
      channelId: channel.id,
      slug: channel.slug,
      createdAt: iso(channel.createdAt) ?? new Date().toISOString(),
      isArchived: channel.isArchived,
      participants: participants
        .filter((participant) => participant.channelId === channel.id)
        .map(({ id, name, role }) => ({ id, name, role })),
      messageCount: Number(aggregate?.messageCount ?? 0),
      lastMessageAt: iso(aggregate?.lastMessageAt ?? null),
    };
  });
}


// ---------------------------------------------------------------------------
// V2 Lot 1 — préférences par utilisateur, retrait, non-lu manuel
// ---------------------------------------------------------------------------

/**
 * Défaut global de notification chat d'un compte.
 *
 * Une valeur absente ou hors enum (base ancienne, ligne purgée) retombe sur
 * `all`, le défaut historique : le chat ne doit jamais devenir silencieux à
 * cause d'une valeur inattendue.
 */
async function chatNotifyDefaultOf(userId: number): Promise<ChatNotifyLevel> {
  const [row] = await db
    .select({ chatNotifyDefault: users.chatNotifyDefault })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return isNotifyLevel(row?.chatNotifyDefault) ? row.chatNotifyDefault : 'all';
}

/**
 * Ids, parmi `userIds`, qui ne doivent recevoir AUCUNE notification de ce canal.
 *
 * Le niveau EFFECTIF est calculé par utilisateur (Lot 4b) :
 *   - ligne avec `notify_level_explicit = TRUE` → son niveau prime ;
 *   - sinon, y compris sans ligne → `users.chat_notify_default`.
 *
 * `muted_at` reste lu comme sourdine explicite pour les lignes historiques et
 * pour les clients qui utilisent encore l'alias `muted`. Les écritures gardent
 * `notify_level` et `muted_at` synchronisés.
 */
async function mutedUserIds(channelId: number, userIds: number[]): Promise<Set<number>> {
  if (userIds.length === 0) return new Set();

  const prefRows = await db
    .select({
      userId: chatChannelPrefs.userId,
      notifyLevel: chatChannelPrefs.notifyLevel,
      notifyLevelExplicit: chatChannelPrefs.notifyLevelExplicit,
      mutedAt: chatChannelPrefs.mutedAt,
    })
    .from(chatChannelPrefs)
    .where(
      and(
        eq(chatChannelPrefs.channelId, channelId),
        inArray(chatChannelPrefs.userId, userIds),
        // Seules les lignes qui peuvent influencer le résultat sont lues :
        // `none` historique, choix explicite (quel que soit son niveau) ou
        // sourdine legacy. Une ligne non explicite à `all`/`mentions` suit le
        // défaut global et n'a donc rien à décider ici.
        or(
          eq(chatChannelPrefs.notifyLevel, 'none'),
          eq(chatChannelPrefs.notifyLevelExplicit, true),
          sql`${chatChannelPrefs.mutedAt} IS NOT NULL`,
        ),
      ),
    );

  const defaultRows = await db
    .select({ id: users.id, chatNotifyDefault: users.chatNotifyDefault })
    .from(users)
    .where(inArray(users.id, userIds));

  const prefByUser = new Map(prefRows.map((row) => [row.userId, row]));
  const defaultByUser = new Map(defaultRows.map((row) => [row.id, row.chatNotifyDefault]));

  const muted = new Set<number>();
  for (const userId of userIds) {
    const pref = prefByUser.get(userId);
    if (pref?.mutedAt) {
      muted.add(userId);
      continue;
    }
    const globalDefault = defaultByUser.get(userId);
    const effective =
      pref?.notifyLevelExplicit === true && isNotifyLevel(pref.notifyLevel)
        ? pref.notifyLevel
        : isNotifyLevel(globalDefault)
          ? globalDefault
          : 'all';
    if (effective === 'none') muted.add(userId);
  }
  return muted;
}

/** Préférences d'un utilisateur sur un canal (défauts si aucune ligne). */
export async function getChannelPrefs(
  userId: number,
  channelId: number,
): Promise<ChatChannelPrefs> {
  const [row] = await db
    .select({
      pinnedAt: chatChannelPrefs.pinnedAt,
      mutedAt: chatChannelPrefs.mutedAt,
      archivedAt: chatChannelPrefs.archivedAt,
      notifyLevel: chatChannelPrefs.notifyLevel,
      notifyLevelExplicit: chatChannelPrefs.notifyLevelExplicit,
    })
    .from(chatChannelPrefs)
    .where(
      and(
        eq(chatChannelPrefs.channelId, channelId),
        eq(chatChannelPrefs.userId, userId),
      ),
    )
    .limit(1);

  if (!row) {
    const notifyLevel = await chatNotifyDefaultOf(userId);
    return {
      ...EMPTY_PREFS,
      notifyLevel,
      muted: notifyLevel === 'none',
    };
  }
  return prefsFromRow(row, await chatNotifyDefaultOf(userId));
}

export interface ChannelPrefsPatch {
  pinned?: boolean;
  muted?: boolean;
  archived?: boolean;
  /** Niveau explicite. Mutuellement exclusif avec l'alias legacy `muted`. */
  notifyLevel?: ChatNotifyLevel;
}

interface NormalizedPrefsPatch {
  pinned?: boolean;
  archived?: boolean;
  notifyLevel?: ChatNotifyLevel;
  /** Conservé uniquement pour refléter l'alias dans l'événement. */
  legacyMuted?: boolean;
}

/**
 * Valide un patch de préférences : booléens stricts, niveau fermé, au moins une
 * clé. L'envoi simultané de `notifyLevel` et de l'alias `muted` est refusé :
 * accepter les deux rendrait la précédence ambiguë.
 */
function normalizePrefsPatch(raw: ChannelPrefsPatch): NormalizedPrefsPatch {
  if (raw?.notifyLevel !== undefined && raw?.muted !== undefined) {
    throw new ChatError(
      400,
      'invalid_prefs',
      'notifyLevel et muted ne peuvent pas être envoyés dans la même requête',
    );
  }

  const patch: NormalizedPrefsPatch = {};
  for (const key of ['pinned', 'muted', 'archived'] as const) {
    const value = raw?.[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ChatError(400, 'invalid_prefs', 'Chaque préférence doit être un booléen');
    }
    if (key === 'muted') patch.legacyMuted = value;
    else patch[key] = value;
  }

  if (raw?.notifyLevel !== undefined) {
    if (!isNotifyLevel(raw.notifyLevel)) {
      throw new ChatError(
        400,
        'invalid_prefs',
        'notifyLevel doit valoir all, mentions ou none',
      );
    }
    patch.notifyLevel = raw.notifyLevel;
  } else if (patch.legacyMuted !== undefined) {
    // Alias legacy : `muted=true` vaut `none`, `muted=false` vaut `all`. On ne
    // peut pas envoyer `notifyLevel` en même temps, donc aucun choix explicite
    // n'est écrasé par cette conversion.
    patch.notifyLevel = patch.legacyMuted ? 'none' : 'all';
  }

  if (
    patch.pinned === undefined &&
    patch.archived === undefined &&
    patch.notifyLevel === undefined
  ) {
    throw new ChatError(400, 'empty_patch', 'Aucune préférence demandée');
  }
  return patch;
}

/**
 * Écrit les préférences personnelles sur un canal.
 *
 * `true` pose l'horodatage courant, `false` le remet à NULL. On ne peut régler
 * que des canaux auxquels on a accès : `getChannelForUser` applique 403/404
 * avant toute écriture. Réglages strictement personnels : aucune ligne n'est
 * partagée entre utilisateurs.
 *
 * `notify_level` et `muted_at` restent synchronisés : `none` pose `muted_at`,
 * `all`/`mentions` le remettent à NULL. Les anciens clients qui lisent encore
 * `muted` voient donc toujours l'état correct.
 *
 * Tout PATCH qui touche `notifyLevel` (directement ou via l'alias `muted`) pose
 * `notify_level_explicit = TRUE` : le choix du canal cesse alors de suivre
 * `users.chat_notify_default`. Les PATCH purement `pinned`/`archived` laissent
 * le marqueur à FALSE et n'écrasent pas le défaut global.
 */
export async function upsertChannelPrefs(
  user: ChatActor,
  channelId: number,
  raw: ChannelPrefsPatch,
): Promise<ChatChannelPrefs> {
  const channel = await getChannelForUser(user, channelId);
  const patch = normalizePrefsPatch(raw);

  const set: Record<string, unknown> = { updatedAt: sql`NOW()` };
  const insert: Record<string, unknown> = { channelId, userId: user.userId };
  if (patch.pinned !== undefined) insert.pinnedAt = patch.pinned ? sql`NOW()` : null;
  if (patch.archived !== undefined) insert.archivedAt = patch.archived ? sql`NOW()` : null;
  if (patch.notifyLevel !== undefined) {
    insert.notifyLevel = patch.notifyLevel;
    insert.notifyLevelExplicit = true;
    insert.mutedAt = patch.notifyLevel === 'none' ? sql`NOW()` : null;
  }
  Object.assign(set, {
    ...(patch.pinned !== undefined ? { pinnedAt: insert.pinnedAt } : {}),
    ...(patch.archived !== undefined ? { archivedAt: insert.archivedAt } : {}),
    ...(patch.notifyLevel !== undefined
      ? {
          notifyLevel: patch.notifyLevel,
          notifyLevelExplicit: true,
          mutedAt: insert.mutedAt,
        }
      : {}),
  });

  await db
    .insert(chatChannelPrefs)
    .values(insert as typeof chatChannelPrefs.$inferInsert)
    .onConflictDoUpdate({
      target: [chatChannelPrefs.channelId, chatChannelPrefs.userId],
      set,
    });

  await emitChannelUpdated(user, channel, {
    prefs: {
      pinned: patch.pinned ?? null,
      muted:
        patch.notifyLevel === undefined ? null : patch.notifyLevel === 'none',
      notifyLevel: patch.notifyLevel ?? null,
      archived: patch.archived ?? null,
    },
  });

  return getChannelPrefs(user.userId, channelId);
}

/** Diffuse un rafraîchissement de canal aux SEULES personnes qui le voient. */
async function emitChannelUpdated(
  user: ChatActor,
  channel: { id: number; slug: string; name: string; kind: string; teamId: number | null },
  payload: Record<string, unknown>,
  dedupeSuffix = '',
): Promise<void> {
  const members = await channelMembers(channel);
  const visibleUserIds = members.map((member) => member.id);
  // Sécurité : pour un direct, `channelMembers` ne renvoie que les deux
  // participants ; aucun admin non participant ne reçoit cet événement.
  await emitEvent({
    kind: 'chat.channel.updated',
    actor: { userId: user.userId, role: user.role },
    summary: `Canal #${channel.slug} mis à jour`,
    payload: { channelId: channel.id, kind: channel.kind, ...payload },
    visibleUserIds,
    dedupeKey: `chat-channel:${channel.id}:${Date.now()}:${dedupeSuffix}`,
  });
}

export interface LeaveChannelResult {
  channelId: number;
  kind: ChatChannelKind;
  left: boolean;
  /** Message direct : `true` si le fil a été masqué pour cet utilisateur. */
  hidden?: boolean;
  /**
   * Message direct : le fil réapparaît à la prochaine activité (nouveau
   * message) ou lors d'une réouverture explicite (`POST /api/chat/direct`).
   */
  resurfacePolicy?: 'new_message_or_reopen';
  /** Canal custom : `true` si ce départ a archivé le canal (dernier membre). */
  channelArchived?: boolean;
}

/**
 * Quitter un canal — sémantique par type.
 *
 *   - `custom` : la membership explicite est supprimée immédiatement. Si elle
 *     était la dernière, le canal est archivé, audité et les admins sont
 *     notifiés (l'historique reste conservé) ;
 *   - `direct` : on ne supprime JAMAIS la membership (`getOrCreateDirect` la
 *     recréerait au prochain envoi). On masque le fil pour soi via
 *     `archived_at` ; un nouveau message ou une réouverture le fait revenir ;
 *   - `general` / `team` / `admin` : non quittables. Code stable
 *     `CHANNEL_NOT_LEAVABLE`, avec la suggestion de mettre en sourdine ou de
 *     masquer le canal à la place.
 */
export async function leaveChannel(
  user: ChatActor,
  channelId: number,
): Promise<LeaveChannelResult> {
  const channel = await getChannelForUser(user, channelId);

  if (channel.kind === 'general' || channel.kind === 'team' || channel.kind === 'admin') {
    throw new ChatError(
      400,
      'CHANNEL_NOT_LEAVABLE',
      'Ce canal est obligatoire. Utilisez « Mettre en sourdine » ou « Masquer » pour ne plus le suivre.',
    );
  }

  if (channel.kind === 'direct') {
    const [prefs] = await db
      .insert(chatChannelPrefs)
      .values({
        channelId,
        userId: user.userId,
        archivedAt: sql`NOW()`,
      })
      .onConflictDoUpdate({
        target: [chatChannelPrefs.channelId, chatChannelPrefs.userId],
        set: { archivedAt: sql`NOW()`, updatedAt: sql`NOW()` },
      })
      .returning({
        pinnedAt: chatChannelPrefs.pinnedAt,
        mutedAt: chatChannelPrefs.mutedAt,
        archivedAt: chatChannelPrefs.archivedAt,
      });

    await audit({
      entity: 'chat_channel',
      entityId: channelId,
      action: 'hide',
      actorUserId: user.userId,
      after: { archivedAt: iso(prefs?.archivedAt) },
    });

    await emitChannelUpdated(user, channel, { left: true, hidden: true }, `leave:${user.userId}`);

    return {
      channelId,
      kind: 'direct',
      left: true,
      hidden: true,
      resurfacePolicy: 'new_message_or_reopen',
    };
  }

  // custom : retrait de la membership explicite, puis archivage si dernier.
  const outcome = await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(chatChannelMembers)
      .where(
        and(
          eq(chatChannelMembers.channelId, channelId),
          eq(chatChannelMembers.userId, user.userId),
        ),
      )
      .returning({ userId: chatChannelMembers.userId });

    if (deleted.length === 0) {
      throw new ChatError(409, 'not_member', 'Vous n’êtes pas membre explicite de ce canal');
    }

    const remaining = await tx
      .select({ userId: chatChannelMembers.userId })
      .from(chatChannelMembers)
      .where(eq(chatChannelMembers.channelId, channelId));

    let archived = false;
    if (remaining.length === 0) {
      await tx
        .update(chatChannels)
        .set({ isArchived: true })
        .where(eq(chatChannels.id, channelId));
      archived = true;
    }
    return { archived };
  });

  await audit({
    entity: 'chat_channel',
    entityId: channelId,
    action: outcome.archived ? 'leave_last_member' : 'leave',
    actorUserId: user.userId,
    after: { left: true, channelArchived: outcome.archived },
  });

  if (outcome.archived) {
    const admins = await db
      .select({ id: users.id })
      .from(users)
      .where(and(isNull(users.disabledAt), eq(users.role, 'admin')));
    for (const admin of admins) {
      await notify({
        userId: admin.id,
        kind: 'chat.channel_archived',
        title: `Canal archivé — #${channel.name}`,
        body: 'Le dernier membre a quitté ce canal personnalisé : il a été archivé et reste restaurable.',
        link: '/chat',
        dedupeKey: `chat-channel-archived:${channelId}`,
      });
    }
  }

  await emitChannelUpdated(
    user,
    channel,
    { left: true, channelArchived: outcome.archived },
    `leave:${user.userId}`,
  );

  return {
    channelId,
    kind: 'custom',
    left: true,
    channelArchived: outcome.archived,
  };
}

/**
 * Marque un canal comme non lu pour l'utilisateur.
 *
 * On recule `chat_reads.last_read_at` à 1 ms AVANT le dernier message : le
 * calcul habituel (`created_at > last_read_at`) renvoie alors au moins ce
 * dernier message. Aucun compteur stocké, aucune divergence possible avec le
 * badge calculé par `listChannels`.
 */
export async function markChannelUnread(
  user: ChatActor,
  channelId: number,
): Promise<{ channelId: number; lastReadAt: string; unread: number }> {
  await getChannelForUser(user, channelId);

  const [latest] = await db
    .select({ createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(eq(chatMessages.channelId, channelId))
    .orderBy(desc(chatMessages.id))
    .limit(1);
  if (!latest) {
    throw new ChatError(409, 'no_messages', 'Ce canal ne contient aucun message');
  }

  // Horloge de la BASE, jamais une date JS : le curseur et les messages restent
  // comparables même si le fuseau du process diffère de celui de PostgreSQL.
  const beforeLatest = sql`(
    SELECT m.created_at - INTERVAL '1 millisecond'
      FROM chat_messages m
     WHERE m.channel_id = ${channelId}
     ORDER BY m.id DESC
     LIMIT 1
  )`;

  const [row] = await db
    .insert(chatReads)
    .values({
      channelId,
      userId: user.userId,
      lastReadAt: beforeLatest,
    })
    .onConflictDoUpdate({
      target: [chatReads.channelId, chatReads.userId],
      set: { lastReadAt: beforeLatest },
    })
    .returning({ lastReadAt: chatReads.lastReadAt });

  // Marquer le canal non lu doit aussi rendre les fils à nouveau éligibles :
  // sans cette purge, un curseur de fil plus récent que le curseur reculé
  // masquerait des réponses que l'utilisateur vient de redemander à voir.
  await db.delete(chatThreadReads).where(
    sql`chat_thread_reads.root_message_id IN (
      SELECT root.id FROM chat_messages root
       WHERE root.channel_id = ${channelId} AND root.parent_message_id IS NULL
    )`,
  );

  const lastReadAt = iso(row?.lastReadAt) ?? new Date().toISOString();
  const [count] = await db
    .select({ unread: sql<number>`COUNT(*)::int` })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.channelId, channelId),
        sql`(${chatMessages.authorId} IS NULL OR ${chatMessages.authorId} <> ${user.userId})`,
        sql`${chatMessages.createdAt} > ${beforeLatest}`,
      ),
    );

  return { channelId, lastReadAt, unread: Number(count?.unread ?? 0) };
}

/**
 * Annule SA propre demande de retrait legacy encore pending (0035).
 *
 * La demande n'a jamais été décidée : on la supprime au lieu d'inventer un
 * statut `cancelled` (la contrainte CHECK n'autorise que pending/approved/
 * rejected). Les demandes déjà décidées ne sont pas concernées.
 */
export async function cancelLeaveRequest(
  user: ChatActor,
  channelId: number,
): Promise<{ channelId: number; cancelled: boolean }> {
  await getChannelForUser(user, channelId);
  const deleted = await db
    .delete(chatLeaveRequests)
    .where(
      and(
        eq(chatLeaveRequests.channelId, channelId),
        eq(chatLeaveRequests.userId, user.userId),
        eq(chatLeaveRequests.status, 'pending'),
      ),
    )
    .returning({ id: chatLeaveRequests.id });
  if (deleted.length === 0) {
    throw new ChatError(404, 'leave_request_not_found', 'Aucune demande de retrait en attente');
  }
  await audit({
    entity: 'chat_channel',
    entityId: channelId,
    action: 'leave_request_cancelled',
    actorUserId: user.userId,
    after: { requestId: deleted[0].id },
  });
  return { channelId, cancelled: true };
}

/* ------------------------------------------------------------------ *
 * Demandes de retrait d'un fil custom (legacy, 0035)
 * ------------------------------------------------------------------ */

export interface ChatLeaveRequestView {
  id: number;
  channelId: number;
  channelName: string;
  userId: number;
  userName: string;
  createdAt: string;
}

export async function requestChannelLeave(
  user: ChatActor,
  channelId: number,
): Promise<{ id: number; channelId: number; status: string }> {
  const channel = await loadChannel(channelId);
  if (channel.kind !== 'custom') {
    throw new ChatError(400, 'channel_not_manageable', 'Seuls les canaux personnalisés ont des demandes de retrait');
  }
  if (user.role === 'admin') {
    throw new ChatError(400, 'admin_member', 'Un administrateur gère les membres directement');
  }
  const [membership] = await db
    .select({ userId: chatChannelMembers.userId })
    .from(chatChannelMembers)
    .where(
      and(
        eq(chatChannelMembers.channelId, channelId),
        eq(chatChannelMembers.userId, user.userId),
      ),
    )
    .limit(1);
  if (!membership) {
    throw new ChatError(409, 'not_member', 'Vous n’êtes pas membre explicite de ce fil');
  }
  const [agent] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, user.userId))
    .limit(1);
  const agentName = agent?.name ?? `Agent #${user.userId}`;

  let request: typeof chatLeaveRequests.$inferSelect | undefined;
  try {
    [request] = await db
      .insert(chatLeaveRequests)
      .values({ channelId, userId: user.userId })
      .returning();
  } catch (error) {
    if ((error as { code?: string })?.code !== '23505') throw error;
    [request] = await db
      .select()
      .from(chatLeaveRequests)
      .where(
        and(
          eq(chatLeaveRequests.channelId, channelId),
          eq(chatLeaveRequests.userId, user.userId),
          eq(chatLeaveRequests.status, 'pending'),
        ),
      )
      .limit(1);
  }
  if (!request) throw new ChatError(500, 'leave_request_failed', 'Demande impossible');

  if (channel.createdBy !== null) {
    await notify({
      userId: channel.createdBy,
      kind: 'chat.leave_request',
      title: `Demande de retrait — #${channel.name}`,
      body: `${agentName} demande à quitter ce fil. Il reste membre jusqu’à votre décision.`,
      link: '/chat',
      dedupeKey: `chat-leave:${request.id}`,
    });
  }
  await audit({
    entity: 'chat_channel',
    entityId: channelId,
    action: 'leave_request',
    actorUserId: user.userId,
    after: { requestId: request.id, memberId: user.userId },
  });
  return { id: request.id, channelId, status: request.status };
}

export async function listLeaveRequests(adminId: number): Promise<ChatLeaveRequestView[]> {
  const rows = await db
    .select({
      id: chatLeaveRequests.id,
      channelId: chatLeaveRequests.channelId,
      channelName: chatChannels.name,
      userId: chatLeaveRequests.userId,
      userName: users.name,
      createdAt: chatLeaveRequests.createdAt,
    })
    .from(chatLeaveRequests)
    .innerJoin(chatChannels, eq(chatChannels.id, chatLeaveRequests.channelId))
    .innerJoin(users, eq(users.id, chatLeaveRequests.userId))
    .where(
      and(
        eq(chatLeaveRequests.status, 'pending'),
        eq(chatChannels.createdBy, adminId),
      ),
    )
    .orderBy(asc(chatLeaveRequests.createdAt));
  return rows.map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function decideLeaveRequest(
  admin: ChatActor,
  requestId: number,
  approve: boolean,
): Promise<{ id: number; status: 'approved' | 'rejected' }> {
  await requireAdmin(admin);
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ request: chatLeaveRequests, channel: chatChannels })
      .from(chatLeaveRequests)
      .innerJoin(chatChannels, eq(chatChannels.id, chatLeaveRequests.channelId))
      .where(eq(chatLeaveRequests.id, requestId))
      .for('update');
    if (!row) throw new ChatError(404, 'leave_request_not_found', 'Demande introuvable');
    if (row.channel.createdBy !== admin.userId) {
      throw new ChatError(403, 'not_channel_owner', 'Seul l’admin créateur du fil peut décider');
    }
    if (row.request.status !== 'pending') {
      throw new ChatError(409, 'already_decided', 'Cette demande a déjà été traitée');
    }
    const status = approve ? 'approved' : 'rejected';
    if (approve) {
      await tx
        .delete(chatChannelMembers)
        .where(
          and(
            eq(chatChannelMembers.channelId, row.request.channelId),
            eq(chatChannelMembers.userId, row.request.userId),
          ),
        );
    }
    const [updated] = await tx
      .update(chatLeaveRequests)
      .set({ status, decidedAt: new Date(), decidedBy: admin.userId })
      .where(eq(chatLeaveRequests.id, requestId))
      .returning();
    return {
      id: updated.id,
      status,
      requesterId: row.request.userId,
      channelId: row.request.channelId,
      channelName: row.channel.name,
    } as const;
  });

  // Notifications et audit HORS transaction : sur PGlite (une seule connexion),
  // une requête `db` depuis l'intérieur d'une transaction se bloquerait.
  await notify({
    userId: outcome.requesterId,
    kind: 'chat.leave_decision',
    title: approve ? `Retrait accepté — #${outcome.channelName}` : `Retrait refusé — #${outcome.channelName}`,
    body: approve
      ? 'Vous ne faites plus partie de ce fil. L’historique reste conservé.'
      : 'Votre demande de retrait a été refusée. Vous restez membre du fil.',
    link: '/chat',
    dedupeKey: `chat-leave-decision:${outcome.id}`,
  });
  await audit({
    entity: 'chat_channel',
    entityId: outcome.channelId,
    action: approve ? 'leave_approved' : 'leave_rejected',
    actorUserId: admin.userId,
    after: { requestId, userId: outcome.requesterId },
  });
  return { id: outcome.id, status: outcome.status };
}
