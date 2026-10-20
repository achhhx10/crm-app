import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { briefAcks, briefs, notifications, teamMembers, teams, users } from '../db/schema.js';
import { notify } from '../utils/events.js';

/**
 * Briefs 2.0 — ciblage équipe / agents + accusés de lecture.
 *
 * Le routage des destinataires est isolé ici (et non dans la route) pour deux
 * raisons :
 *   1. la règle « jamais un admin, jamais un compte désactivé » doit être
 *      appliquée à TOUS les chemins (ciblage explicite, équipe, toute l'équipe) ;
 *   2. les tests peuvent figer la résolution des cibles sans monter Express.
 *
 * Rappel du modèle : `briefs.target_user_ids` est la source de vérité des
 * destinataires au moment de la publication. `brief_acks` porte la clé
 * composite (brief_id, user_id) : l'acquittement est donc idempotent par
 * construction, aucune migration n'est nécessaire.
 */

/** Rôles « agent » côté base : `agent` est canonique, `demarcheur` est l'alias historique. */
export const AGENT_ROLES = ['agent', 'demarcheur'] as const;

export interface BriefTargetsInput {
  /** Destinataires explicites. */
  userIds?: number[] | null;
  /** Équipes dont on cible tous les membres ACTIFS. */
  teamIds?: number[] | null;
}

export interface ResolvedTargets {
  /** Identifiants triés et dédupliqués. */
  targets: number[];
  /** true quand aucun sélecteur n'était fourni : le brief vise toute l'équipe. */
  allAgents: boolean;
}

/** Erreur métier de ciblage : la route la traduit en 400. */
export class BriefTargetError extends Error {
  readonly status = 400;
}

/** Erreur de brief inconnu : la route la traduit en 404. */
export class BriefNotFoundError extends Error {
  readonly status = 404;
}

/** Erreur d'acquittement d'un brief non destiné à l'utilisateur : 403. */
export class BriefForbiddenError extends Error {
  readonly status = 403;
}

/** Nettoie une liste d'identifiants : entiers > 0, sans doublon, ordre stable. */
function cleanIds(ids: number[] | null | undefined): number[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<number>();
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) seen.add(id);
  }
  return [...seen].sort((a, b) => a - b);
}

/** Identifiants des agents actifs (tous rôles « agent », désactivés exclus). */
export async function activeAgentIds(): Promise<number[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.role, [...AGENT_ROLES]), isNull(users.disabledAt)))
    .orderBy(users.id);
  return rows.map((row) => row.id);
}

/**
 * Résout les destinataires d'un brief.
 *
 * Règles :
 *  - aucun sélecteur (ou tableaux vides) → tous les agents actifs ;
 *  - équipes → union de l'équipe principale (`users.team_id`) et des
 *    appartenances historiques (`team_members`), comme le fait le chat ;
 *  - les admins et les comptes désactivés sont TOUJOURS exclus, même s'ils
 *    sont nommés explicitement ;
 *  - un identifiant inconnu est une erreur 400 (pas un silence) ;
 *  - un ciblage qui ne résout plus personne est une erreur 400 : publier un
 *    brief que personne ne recevra est une perte de temps pour l'admin.
 */
export async function resolveBriefTargets(input: BriefTargetsInput): Promise<ResolvedTargets> {
  const userIds = cleanIds(input.userIds);
  const teamIds = cleanIds(input.teamIds);
  const explicit = userIds.length > 0 || teamIds.length > 0;

  if (!explicit) {
    return { targets: await activeAgentIds(), allAgents: true };
  }

  const targets = new Set<number>();

  if (userIds.length > 0) {
    const rows = await db
      .select({ id: users.id, role: users.role, disabledAt: users.disabledAt })
      .from(users)
      .where(inArray(users.id, userIds));
    const found = new Set(rows.map((row) => row.id));
    const unknown = userIds.filter((id) => !found.has(id));
    if (unknown.length > 0) {
      throw new BriefTargetError(`Destinataire(s) inconnu(s) : ${unknown.join(', ')}`);
    }
    for (const row of rows) {
      // Un admin ou un compte désactivé nommé explicitement est ignoré :
      // la règle « jamais un admin » ne dépend pas de la saisie du client.
      if (row.disabledAt) continue;
      if (row.role === 'admin') continue;
      targets.add(row.id);
    }
  }

  if (teamIds.length > 0) {
    const knownTeams = await db
      .select({ id: teams.id })
      .from(teams)
      .where(inArray(teams.id, teamIds));
    const known = new Set(knownTeams.map((row) => row.id));
    const unknown = teamIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new BriefTargetError(`Équipe(s) inconnue(s) : ${unknown.join(', ')}`);
    }

    const candidates = new Set<number>();
    // Équipe principale (dénormalisée, lue par la supervision et le chat).
    const primary = await db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.teamId, teamIds));
    for (const row of primary) candidates.add(row.id);

    // Appartenances multiples / historiques.
    const memberships = await db
      .select({ userId: teamMembers.userId })
      .from(teamMembers)
      .where(inArray(teamMembers.teamId, teamIds));
    for (const row of memberships) candidates.add(row.userId);

    if (candidates.size > 0) {
      const rows = await db
        .select({ id: users.id, role: users.role, disabledAt: users.disabledAt })
        .from(users)
        .where(inArray(users.id, [...candidates]));
      for (const row of rows) {
        if (row.disabledAt) continue;
        if (row.role === 'admin') continue;
        targets.add(row.id);
      }
    }
  }

  if (targets.size === 0) {
    throw new BriefTargetError('Aucun destinataire actif pour ce brief');
  }

  return { targets: [...targets].sort((a, b) => a - b), allAgents: false };
}

export interface PublishBriefInput {
  title: string;
  body?: string | null;
  userIds?: number[] | null;
  teamIds?: number[] | null;
  createdBy: number;
}

export interface PublishedBrief {
  brief: typeof briefs.$inferSelect;
  targets: number[];
  allAgents: boolean;
}

/**
 * Publie un brief : résout les cibles, insère la ligne, puis notifie chaque
 * destinataire. Le lien de notification porte l'identifiant du brief, ce qui
 * permet à l'acquittement de marquer la BONNE notification comme lue.
 */
export async function publishBrief(input: PublishBriefInput): Promise<PublishedBrief> {
  const { targets, allAgents } = await resolveBriefTargets(input);

  const [brief] = await db
    .insert(briefs)
    .values({
      title: input.title,
      body: input.body || null,
      targetUserIds: targets,
      createdBy: input.createdBy,
    })
    .returning();

  for (const userId of targets) {
    await notify({
      userId,
      kind: 'brief.published',
      severity: 'info',
      title: `Brief : ${input.title}`,
      body: input.body || null,
      link: `/today?brief=${brief.id}`,
      dedupeKey: `brief:${brief.id}:${userId}`,
    });
  }

  return { brief, targets, allAgents };
}

export interface BriefListOptions {
  userId: number;
  role: string;
  /** true → uniquement les briefs non encore acquittés par l'utilisateur. */
  pendingOnly?: boolean;
  limit?: number;
}

export interface BriefListRow {
  id: number;
  title: string;
  body: string | null;
  targetUserIds: number[] | null;
  createdAt: Date | null;
  createdByName: string | null;
  targetCount: number;
  acked: boolean;
  ackedBy: number;
}

/**
 * Un brief est visible par un agent s'il le cible nominativement, ou si le
 * brief vise « toute l'équipe » (tableau absent ou vide, cas historique).
 */
function isTargeted(row: { targetUserIds: number[] | null }, userId: number): boolean {
  if (!row.targetUserIds || row.targetUserIds.length === 0) return true;
  return row.targetUserIds.includes(userId);
}

/**
 * Liste les briefs visibles par l'utilisateur, avec la forme historique
 * (`acked`, `ackedBy`) enrichie de `targetCount` pour le résumé admin.
 */
export async function listBriefsForUser(options: BriefListOptions): Promise<BriefListRow[]> {
  const limit = options.limit ?? 30;
  const rows = await db
    .select({
      id: briefs.id,
      title: briefs.title,
      body: briefs.body,
      targetUserIds: briefs.targetUserIds,
      createdAt: briefs.createdAt,
      createdByName: users.name,
    })
    .from(briefs)
    .leftJoin(users, eq(briefs.createdBy, users.id))
    .orderBy(desc(briefs.createdAt))
    .limit(limit);

  const visible = options.role === 'admin'
    ? rows
    : rows.filter((row) => isTargeted(row, options.userId));

  if (visible.length === 0) return [];

  const briefIds = visible.map((row) => row.id);
  const acks = await db
    .select({ briefId: briefAcks.briefId, userId: briefAcks.userId })
    .from(briefAcks)
    .where(inArray(briefAcks.briefId, briefIds));

  // Compteur de secours pour les briefs historiques dont `target_user_ids`
  // n'a pas été renseigné (ils visaient alors tous les agents de l'époque).
  const fallbackTargetCount = visible.some(
    (row) => !row.targetUserIds || row.targetUserIds.length === 0,
  )
    ? (await activeAgentIds()).length
    : 0;

  const result = visible.map((row) => {
    const rowAcks = acks.filter((ack) => ack.briefId === row.id);
    return {
      ...row,
      targetCount: row.targetUserIds && row.targetUserIds.length > 0
        ? row.targetUserIds.length
        : fallbackTargetCount,
      acked: rowAcks.some((ack) => ack.userId === options.userId),
      ackedBy: rowAcks.length,
    };
  });

  return options.pendingOnly ? result.filter((row) => !row.acked) : result;
}

/** Compteur du badge « briefs non lus » (briefs visibles et non acquittés). */
export async function unreadBriefCount(userId: number): Promise<number> {
  const rows = await db
    .select({ id: briefs.id, targetUserIds: briefs.targetUserIds })
    .from(briefs);
  const visible = rows.filter((row) => isTargeted(row, userId));
  if (visible.length === 0) return 0;

  const acks = await db
    .select({ briefId: briefAcks.briefId })
    .from(briefAcks)
    .where(and(
      inArray(briefAcks.briefId, visible.map((row) => row.id)),
      eq(briefAcks.userId, userId),
    ));
  const ackedIds = new Set(acks.map((ack) => ack.briefId));
  return visible.filter((row) => !ackedIds.has(row.id)).length;
}

export interface BriefReceiptTarget {
  userId: number;
  name: string;
  ackedAt: string | null;
}

export interface BriefReceipts {
  brief: { id: number; title: string; targetCount: number };
  targets: BriefReceiptTarget[];
  acked: number;
  pending: number;
}

/**
 * Accusés de lecture d'un brief (admin uniquement à l'appel de la route).
 *
 * Les destinataires supprimés depuis la publication sont retirés des cibles
 * (la FK `brief_acks` est déjà en cascade) : le dénominateur reste donc
 * honnête, on n'affiche pas « en attente » pour un compte qui n'existe plus.
 */
export async function briefReceipts(briefId: number): Promise<BriefReceipts> {
  const brief = (await db
    .select({ id: briefs.id, title: briefs.title, targetUserIds: briefs.targetUserIds })
    .from(briefs)
    .where(eq(briefs.id, briefId)))[0];
  if (!brief) throw new BriefNotFoundError('Brief introuvable');

  const targetIds = brief.targetUserIds && brief.targetUserIds.length > 0
    ? brief.targetUserIds
    : await activeAgentIds();

  const userRows = targetIds.length > 0
    ? await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, targetIds))
    : [];

  // « existed at publish » ne suffit pas : on ne garde que les comptes encore
  // présents, et l'ordre suit celui des cibles publiées (stable).
  const byId = new Map(userRows.map((row) => [row.id, row.name]));
  const acks = await db
    .select({ userId: briefAcks.userId, ackedAt: briefAcks.ackedAt })
    .from(briefAcks)
    .where(eq(briefAcks.briefId, briefId));
  const ackedAtByUser = new Map(acks.map((ack) => [ack.userId, ack.ackedAt]));

  const targets: BriefReceiptTarget[] = targetIds
    .filter((id) => byId.has(id))
    .map((id) => {
      const ackedAt = ackedAtByUser.get(id) ?? null;
      return {
        userId: id,
        name: byId.get(id) as string,
        ackedAt: ackedAt ? new Date(ackedAt).toISOString() : null,
      };
    });

  const acked = targets.filter((target) => target.ackedAt !== null).length;
  return {
    brief: { id: brief.id, title: brief.title, targetCount: targets.length },
    targets,
    acked,
    pending: targets.length - acked,
  };
}

/**
 * Acquitte un brief pour un utilisateur.
 *
 * - idempotent : `INSERT … ON CONFLICT DO NOTHING` sur la PK composite ;
 * - seuls les destinataires peuvent acquitter (403 sinon) ;
 * - la notification `brief.published` correspondante passe en lue, y compris
 *   l'ancien format de lien `/today` (rétrocompatibilité).
 */
export async function acknowledgeBrief(
  briefId: number,
  userId: number,
): Promise<{ briefId: number; acked: true }> {
  const brief = (await db
    .select({ id: briefs.id, targetUserIds: briefs.targetUserIds })
    .from(briefs)
    .where(eq(briefs.id, briefId)))[0];
  if (!brief) throw new BriefNotFoundError('Brief introuvable');

  if (brief.targetUserIds && brief.targetUserIds.length > 0 && !brief.targetUserIds.includes(userId)) {
    throw new BriefForbiddenError('Brief non destiné à cet utilisateur');
  }

  await db
    .insert(briefAcks)
    .values({ briefId, userId })
    .onConflictDoNothing();

  await db
    .update(notifications)
    .set({ readAt: new Date(), actedAt: new Date() })
    .where(and(
      eq(notifications.userId, userId),
      eq(notifications.kind, 'brief.published'),
      inArray(notifications.link, ['/today', `/today?brief=${briefId}`]),
    ));

  return { briefId, acked: true };
}
