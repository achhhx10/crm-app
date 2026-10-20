import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatChannels, chatMessages, chatReads, teamMembers, teams, users } from '../db/schema.js';
import { emitEvent, notify } from '../utils/events.js';

/**
 * CHAT INTERNE (P2.1) — service.
 *
 * RÈGLE D'ACCÈS, appliquée AVANT toute lecture de message :
 *   - `general` : tout utilisateur authentifié ;
 *   - `team`    : membres de l'équipe (`users.team_id` OU `team_members`) + admins ;
 *   - `admin`   : administrateurs uniquement ;
 *   - un admin voit tous les canaux.
 *
 * Un agent ne peut donc jamais atteindre le canal d'une autre équipe : le
 * prédicat est porté par `canAccessChannel`, appelé par `getChannelForUser`
 * avant la requête de messages. Une route oubliée ne peut pas élargir l'accès,
 * car elle n'a pas d'autre porte d'entrée que ce service.
 */

export type ChatChannelKind = 'general' | 'team' | 'admin';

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

export interface ChatChannelRow {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  teamId: number | null;
  createdAt: string;
  unread: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  members: ChatMember[];
}

export interface ChatMessageRow {
  id: number;
  channelId: number;
  authorId: number | null;
  authorName: string | null;
  body: string;
  mentions: number[];
  createdAt: string;
}

/** Erreur métier : le routeur la traduit en statut + code stable. */
export class ChatError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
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

export const CHAT_BODY_MAX = BODY_MAX;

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

async function scopeOf(user: ChatActor): Promise<{ admin: boolean; teamIds: number[] }> {
  return { admin: isAdmin(user), teamIds: await teamIdsOf(user) };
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

/** Un canal est-il dans le périmètre de l'utilisateur ? */
export function canAccessChannel(
  channel: { kind: string; teamId: number | null },
  scope: { admin: boolean; teamIds: number[] },
): boolean {
  if (scope.admin) return true;
  if (channel.kind === 'general') return true;
  if (channel.kind === 'admin') return false;
  if (channel.kind === 'team') {
    return channel.teamId !== null && scope.teamIds.includes(channel.teamId);
  }
  // Type inconnu : refus par défaut. Une valeur ajoutée demain en base ne doit
  // pas devenir accessible parce que le code ne la connaît pas.
  return false;
}

/**
 * Charge un canal ET vérifie l'accès. À appeler avant toute lecture/écriture.
 * 404 si le canal n'existe pas, 403 s'il existe mais sort du périmètre : le
 * message d'erreur ne révèle jamais le contenu, seulement l'existence.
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

  if (channel.kind !== 'team' || channel.teamId === null) return [];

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

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Aperçu d'un message : une ligne, bornée, jamais de HTML. */
export function messagePreview(body: string): string {
  const singleLine = body.replace(/\s+/g, ' ').trim();
  return singleLine.length > PREVIEW_MAX ? `${singleLine.slice(0, PREVIEW_MAX - 1)}…` : singleLine;
}

/** Corps normalisé : espaces de bord retirés, bornes 1..2000. */
export function normalizeMessageBody(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatError(400, 'invalid_body', 'Le message est obligatoire');
  }
  const body = raw.trim();
  if (body.length === 0) {
    throw new ChatError(400, 'invalid_body', 'Le message ne peut pas être vide');
  }
  if (body.length > BODY_MAX) {
    throw new ChatError(400, 'invalid_body', `Le message dépasse ${BODY_MAX} caractères`);
  }
  return body;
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

function messageRow(row: {
  id: number;
  channelId: number;
  authorId: number | null;
  authorName: string | null;
  body: string;
  mentions: number[] | null;
  createdAt: Date | string | null;
}): ChatMessageRow {
  return {
    id: row.id,
    channelId: row.channelId,
    authorId: row.authorId,
    authorName: row.authorName,
    body: row.body,
    mentions: row.mentions ?? [],
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
  };
}

/**
 * Canaux accessibles + non-lu + dernier message + membres.
 *
 * Les sous-requêtes corrélées valent mieux qu'un agrégat global : chaque canal
 * a son propre curseur de lecture, et la liste reste bornée par le nombre de
 * canaux de l'utilisateur (général + ses équipes + admin), jamais par le
 * nombre de messages.
 */
export async function listChannels(user: ChatActor): Promise<ChatChannelRow[]> {
  await ensureChannelsFor(user);
  const scope = await scopeOf(user);

  const access = scope.admin
    ? undefined
    : or(
        eq(chatChannels.kind, 'general'),
        scope.teamIds.length > 0
          ? and(eq(chatChannels.kind, 'team'), inArray(chatChannels.teamId, scope.teamIds))
          : sql`false`,
      );

  // La référence à la table extérieure est écrite en dur (`chat_channels.id`),
  // pas interpolée : Drizzle rendrait `${chatChannels.id}` en `"id"` et la
  // sous-requête résoudrait ce nom contre `chat_messages.id`. Le non-lu ne
  // compterait alors que les messages dont l'id coïncide avec celui du canal.
  const unread = sql<number>`(
    SELECT COUNT(*)::int FROM chat_messages m
     WHERE m.channel_id = chat_channels.id
       AND (m.author_id IS NULL OR m.author_id <> ${user.userId})
       AND m.created_at > COALESCE(
         (SELECT r.last_read_at FROM chat_reads r
           WHERE r.channel_id = chat_channels.id AND r.user_id = ${user.userId}),
         TIMESTAMP 'epoch'
       )
  )`;

  const lastMessageAt = sql<Date | null>`(
    SELECT m.created_at FROM chat_messages m
     WHERE m.channel_id = chat_channels.id
     ORDER BY m.id DESC LIMIT 1
  )`;

  const lastMessagePreview = sql<string | null>`(
    SELECT left(replace(m.body, E'\n', ' '), ${PREVIEW_MAX}) FROM chat_messages m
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
      createdAt: chatChannels.createdAt,
      unread,
      lastMessageAt,
      lastMessagePreview,
    })
    .from(chatChannels)
    .where(access)
    .orderBy(
      // Général d'abord (point d'entrée), puis les équipes, puis l'admin.
      sql`CASE ${chatChannels.kind} WHEN 'general' THEN 0 WHEN 'team' THEN 1 ELSE 2 END`,
      asc(chatChannels.name),
    );

  const rows = await query;

  const membersByKey = await membersForChannels(rows);
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind as ChatChannelKind,
    teamId: row.teamId,
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    unread: Number(row.unread ?? 0),
    lastMessageAt: iso(row.lastMessageAt),
    lastMessagePreview: row.lastMessagePreview ?? null,
    members: membersByKey.get(row.kind === 'team' && row.teamId !== null ? `team-${row.teamId}` : row.kind) ?? [],
  }));
}

/**
 * Charge les membres par canal sans N+1 : une requête pour `general`, une pour
 * `admin`, une paire par équipe distincte. Le résultat est indexé par clé de
 * canal (`general`, `admin`, `team-<id>`).
 */
async function membersForChannels(
  rows: Array<{ kind: string; teamId: number | null }>,
): Promise<Map<string, ChatMember[]>> {
  const result = new Map<string, ChatMember[]>();
  const needsGeneral = rows.some((row) => row.kind === 'general');
  const needsAdmin = rows.some((row) => row.kind === 'admin');
  const teamIds = [
    ...new Set(
      rows
        .filter((row) => row.kind === 'team' && row.teamId !== null)
        .map((row) => row.teamId as number),
    ),
  ];

  if (needsGeneral) {
    const all = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(isNull(users.disabledAt))
      .orderBy(asc(users.name));
    result.set('general', all);
  }

  if (needsAdmin) {
    const admins = await db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(and(isNull(users.disabledAt), eq(users.role, 'admin')))
      .orderBy(asc(users.name));
    result.set('admin', admins);
  }

  for (const teamId of teamIds) {
    const members = await channelMembers({ kind: 'team', teamId });
    result.set(`team-${teamId}`, members);
  }

  return result;
}

export interface ListMessagesOptions {
  before?: number | null;
  limit?: number | null;
}

/**
 * Messages d'un canal, ordre chronologique croissant.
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

  const conditions = [eq(chatMessages.channelId, channelId)];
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
    })
    .from(chatMessages)
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(and(...conditions))
    .orderBy(desc(chatMessages.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).reverse().map(messageRow);
  return { messages: page, hasMore };
}

export interface SendMessageInput {
  body: string;
  mentions?: number[];
}

/**
 * Écrit un message, avance le curseur de SON auteur, puis diffuse.
 *
 * L'ordre est délibéré :
 *   1. accès ;
 *   2. mentions validées contre les membres RÉELS du canal — une mention vers
 *      un agent d'une autre équipe est un 400, pas une notification ;
 *   3. insertion ;
 *   4. curseur de l'auteur (sinon son propre message compterait comme non lu) ;
 *   5. événement `chat.message` visible des membres + admins ;
 *   6. notifications de mention, après l'événement, pour que le badge et la
 *      cloche ne se contredisent pas si l'un des deux échoue.
 */
export async function sendMessage(
  user: ChatActor,
  channelId: number,
  input: SendMessageInput,
): Promise<ChatMessageRow> {
  const channel = await getChannelForUser(user, channelId);
  const body = normalizeMessageBody(input.body);
  const mentions = normalizeMentions(input.mentions);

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

  const [inserted] = await db
    .insert(chatMessages)
    .values({ channelId, authorId: user.userId, body, mentions })
    .returning();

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

  const [author] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, user.userId))
    .limit(1);
  const authorName = author?.name ?? null;

  // `members` inclut déjà les admins (ils accèdent à tout canal) : c'est
  // exactement la liste de visibilité demandée.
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
    },
    visibleUserIds,
    dedupeKey: `chat-message:${inserted.id}`,
  });

  const preview = messagePreview(body);
  for (const mentionedId of mentions) {
    await notify({
      userId: mentionedId,
      kind: 'chat.mention',
      title: `${authorName ?? 'Un collègue'} vous a mentionné dans #${channel.name}`,
      body: preview,
      link: `/chat?channel=${channelId}`,
      dedupeKey: `chat-mention:${inserted.id}:${mentionedId}`,
    });
  }

  return messageRow({
    id: inserted.id,
    channelId: inserted.channelId,
    authorId: inserted.authorId,
    authorName,
    body: inserted.body,
    mentions: inserted.mentions,
    createdAt: inserted.createdAt,
  });
}

/** Avance le curseur de lecture. Upsert : la première lecture crée la ligne. */
export async function markChannelRead(
  user: ChatActor,
  channelId: number,
): Promise<{ channelId: number; lastReadAt: string; unread: number }> {
  await getChannelForUser(user, channelId);
  const [row] = await db
    .insert(chatReads)
    .values({ channelId, userId: user.userId, lastReadAt: sql`NOW()` })
    .onConflictDoUpdate({
      target: [chatReads.channelId, chatReads.userId],
      set: { lastReadAt: sql`NOW()` },
    })
    .returning({ lastReadAt: chatReads.lastReadAt });
  return {
    channelId,
    lastReadAt: iso(row?.lastReadAt) ?? new Date().toISOString(),
    unread: 0,
  };
}

export interface UnreadSummary {
  total: number;
  channels: Array<{ channelId: number; slug: string; name: string; unread: number }>;
}

/** Total et détail par canal — contrat du badge de navigation. */
export async function unreadSummary(user: ChatActor): Promise<UnreadSummary> {
  const channels = await listChannels(user);
  const scoped = channels.map((channel) => ({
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
