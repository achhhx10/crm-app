import { and, count, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  activityEvents,
  adminRequests,
  alerts,
  auditLog,
  callSessions,
  calls,
  contactAssignments,
  contactNotes,
  contactStageHistory,
  contacts,
  deals,
  meetings,
  queueClaims,
  queueItems,
  quoteLinks,
  referrals,
} from '../db/schema.js';
import { db } from '../db/index.js';
import { audit } from '../utils/audit.js';
import { skipQueueItemInTx } from './queue.js';
import { acquireContactAggregateLocksInTx } from './aggregateLock.js';

/**
 * CONFORMITÉ AU NIVEAU DU PROSPECT (RGPD / revDSG).
 *
 * Deux opérations, réservées à l'admin par le routeur :
 *   1. `buildContactExport` — export JSON complet et audité d'UNE fiche ;
 *   2. `anonymizeContact` — effacement irréversible des données personnelles,
 *      en conservant l'historique agrégé (appels, deals, audit).
 *
 * INVARIANTS DE SÉCURITÉ
 * - L'export ne joint JAMAIS `users.password` ni la liste d'autres prospects.
 *   Les seuls utilisateurs représentés le sont par un identifiant déjà porté
 *   par la ligne (assigned_to, user_id) ou par un nom figé (user_name,
 *   author_name, changed_by_name, actor_name).
 * - L'audit de l'anonymisation ne contient AUCUNE donnée d'origine : ni nom,
 *   ni téléphone, ni e-mail, ni note. Un journal d'audit est lisible par les
 *   admins et exportable en CSV ; y recopier le PII effacé annulerait
 *   l'anonymisation.
 * - L'anonymisation est UNE transaction. Une coupure au milieu laisse le
 *   prospect intact, jamais à moitié effacé.
 */

export const CONTACT_EXPORT_FORMAT_VERSION = 1;

export const ANONYMIZED_BUSINESS_PREFIX = 'Prospect anonymisé #';
export const ANONYMIZED_NOTE_BODY = '[contenu supprimé — anonymisation]';
export const ANONYMIZED_ACTIVITY_SUMMARY = '[événement anonymisé]';
export const ANONYMIZED_ALERT_SUMMARY = '[alerte anonymisée]';
export const ANONYMIZED_DNC_REASON = 'anonymisation';
export const ANONYMIZED_SOURCE = 'anonymized';

/** Sections de l'export, dans l'ordre du contrat. */
export const CONTACT_EXPORT_SECTIONS = [
  'calls',
  'callSessions',
  'deals',
  'quoteLinks',
  'notes',
  'assignments',
  'stageHistory',
  'meetings',
  'referrals',
  'queueItems',
  'activityEvents',
  'alerts',
  'adminRequests',
  'auditLog',
] as const;

/** Champs du prospect remis à NULL/valeur neutre par l'anonymisation. */
export const ANONYMIZE_CLEARED_FIELDS = [
  'contactName',
  'phone',
  'email',
  'activity',
  'city',
  'siteUrl',
  'detailUrl',
  'placeId',
  'latitude',
  'longitude',
  'notes',
  'objection',
  'googleRating',
  'googleReviews',
  'language',
  'languageSource',
  'assignedTo',
] as const;

export class ComplianceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ComplianceError';
  }
}

export interface ComplianceActor {
  userId: number;
}

/** Transforme les Date en ISO et laisse le reste intact : sortie JSON pure. */
function jsonSafe<T>(value: T): T {
  if (value instanceof Date) return value.toISOString() as unknown as T;
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = jsonSafe(item);
    }
    return out as T;
  }
  return value;
}

export interface ContactExport {
  formatVersion: number;
  exportedAt: string;
  contactId: number;
  contact: Record<string, unknown>;
  calls: unknown[];
  callSessions: unknown[];
  deals: unknown[];
  quoteLinks: unknown[];
  notes: unknown[];
  assignments: unknown[];
  stageHistory: unknown[];
  meetings: unknown[];
  referrals: unknown[];
  queueItems: unknown[];
  activityEvents: unknown[];
  alerts: unknown[];
  adminRequests: unknown[];
  auditLog: unknown[];
  counts: Record<(typeof CONTACT_EXPORT_SECTIONS)[number], number>;
}

/**
 * Construit l'export JSON d'un prospect et journalise l'export.
 *
 * Les lectures ne sont pas dans une transaction : l'export est une photographie
 * best-effort d'un dossier, pas une preuve transactionnelle. Les COUNT sont
 * dérivés des tableaux réellement renvoyés, jamais d'un second comptage qui
 * pourrait diverger du payload.
 */
export async function buildContactExport(
  contactId: number,
  actor?: ComplianceActor,
): Promise<ContactExport> {
  const [contact] = await db.select().from(contacts).where(eq(contacts.id, contactId)).limit(1);
  if (!contact) {
    throw new ComplianceError(404, 'contact_not_found', 'Prospect non trouvé');
  }

  const queueRows = await db
    .select()
    .from(queueItems)
    .where(eq(queueItems.contactId, contactId))
    .orderBy(queueItems.id);

  const queueItemIds = queueRows.map((row) => row.id);

  const [
    callRows,
    callSessionRows,
    dealRows,
    quoteLinkRows,
    noteRows,
    assignmentRows,
    stageHistoryRows,
    meetingRows,
    referralRows,
    activityRows,
    alertRows,
    requestRows,
    auditRows,
    claimRows,
  ] = await Promise.all([
    db.select().from(calls).where(eq(calls.contactId, contactId)).orderBy(calls.id),
    db.select().from(callSessions).where(eq(callSessions.contactId, contactId)).orderBy(callSessions.id),
    db.select().from(deals).where(eq(deals.contactId, contactId)).orderBy(deals.id),
    db.select().from(quoteLinks).where(eq(quoteLinks.contactId, contactId)).orderBy(quoteLinks.id),
    db.select().from(contactNotes).where(eq(contactNotes.contactId, contactId)).orderBy(contactNotes.id),
    db.select().from(contactAssignments).where(eq(contactAssignments.contactId, contactId)).orderBy(contactAssignments.id),
    db.select().from(contactStageHistory).where(eq(contactStageHistory.contactId, contactId)).orderBy(contactStageHistory.id),
    db.select().from(meetings).where(eq(meetings.contactId, contactId)).orderBy(meetings.id),
    db
      .select()
      .from(referrals)
      .where(or(eq(referrals.sourceContactId, contactId), eq(referrals.referredContactId, contactId)))
      .orderBy(referrals.id),
    db.select().from(activityEvents).where(eq(activityEvents.contactId, contactId)).orderBy(activityEvents.id),
    db.select().from(alerts).where(eq(alerts.contactId, contactId)).orderBy(alerts.id),
    db.select().from(adminRequests).where(eq(adminRequests.contactId, contactId)).orderBy(adminRequests.id),
    db
      .select()
      .from(auditLog)
      .where(and(inArray(auditLog.entity, ['contact', 'contacts']), eq(auditLog.entityId, contactId)))
      .orderBy(auditLog.id),
    queueItemIds.length > 0
      ? db.select().from(queueClaims).where(inArray(queueClaims.queueItemId, queueItemIds)).orderBy(queueClaims.id)
      : Promise.resolve([]),
  ]);

  // Les claims sont rattachés à leur fiche de file : un export « dossier
  // complet » qui les omettrait perdrait la trace des prises en charge.
  const claimsByItem = new Map<number, unknown[]>();
  for (const claim of claimRows) {
    const list = claimsByItem.get(claim.queueItemId) ?? [];
    list.push(claim);
    claimsByItem.set(claim.queueItemId, list);
  }

  const sections = {
    calls: callRows,
    callSessions: callSessionRows,
    deals: dealRows,
    quoteLinks: quoteLinkRows,
    notes: noteRows,
    assignments: assignmentRows,
    stageHistory: stageHistoryRows,
    meetings: meetingRows,
    referrals: referralRows,
    queueItems: queueRows.map((row) => ({
      ...row,
      claims: claimsByItem.get(row.id) ?? [],
    })),
    activityEvents: activityRows,
    alerts: alertRows,
    adminRequests: requestRows,
    auditLog: auditRows,
  } as const;

  const counts = Object.fromEntries(
    CONTACT_EXPORT_SECTIONS.map((key) => [key, sections[key].length]),
  ) as ContactExport['counts'];

  // L'audit est écrit APRÈS la lecture : l'événement d'export n'apparaît donc
  // pas dans l'export qu'il décrit (sinon chaque export serait auto-référent).
  await audit({
    entity: 'contacts',
    entityId: contactId,
    action: 'export_contact',
    actorUserId: actor?.userId ?? null,
    after: {
      format: 'json',
      sections: [...CONTACT_EXPORT_SECTIONS],
      counts,
    },
  });

  const payload = jsonSafe({
    formatVersion: CONTACT_EXPORT_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    contactId,
    contact,
    ...sections,
    counts,
  }) as ContactExport;

  return payload;
}

export interface SafeAnonymizedContact {
  id: number;
  businessName: string;
  stage: string | null;
  source: string | null;
  hasSite: string | null;
  siteStatus: string | null;
  dnc: number | null;
  dncReason: string | null;
  archivedAt: string | Date | null;
  archivedBy: number | null;
  anonymizedAt: string | Date | null;
  createdAt: string | Date | null;
  updatedAt: string | Date | null;
}

export interface AnonymizeContactResult {
  alreadyAnonymized: boolean;
  contact: SafeAnonymizedContact;
  counts: AnonymizeCounts;
}

export interface AnonymizeCounts {
  calls: number;
  callSessions: number;
  notes: number;
  meetings: number;
  referrals: number;
  quoteLinks: number;
  activityEvents: number;
  alerts: number;
  adminRequests: number;
  queueItems: number;
  queueClaims: number;
}

/**
 * Projection SANS PII du prospect. Volontairement construite champ par champ :
 * une projection `...contact` recopierait un jour une colonne ajoutée par
 * erreur, et un retour d'API est plus difficile à rattraper qu'une omission.
 */
export function toSafeAnonymizedContact(row: typeof contacts.$inferSelect): SafeAnonymizedContact {
  return {
    id: row.id,
    businessName: row.businessName,
    stage: row.stage,
    source: row.source,
    hasSite: row.hasSite,
    siteStatus: row.siteStatus,
    dnc: row.dnc,
    dncReason: row.dncReason,
    archivedAt: row.archivedAt,
    archivedBy: row.archivedBy,
    anonymizedAt: row.anonymizedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Comptage courant d'un dossier déjà anonymisé (réponse idempotente). */
async function currentCounts(contactId: number): Promise<AnonymizeCounts> {
  const queueRows = await db
    .select({ id: queueItems.id })
    .from(queueItems)
    .where(eq(queueItems.contactId, contactId));
  const queueItemIds = queueRows.map((row) => row.id);

  const [
    callCount,
    sessionCount,
    noteCount,
    meetingCount,
    referralCount,
    quoteCount,
    activityCount,
    alertCount,
    requestCount,
    claimCount,
  ] = await Promise.all([
    db.select({ value: count() }).from(calls).where(eq(calls.contactId, contactId)),
    db.select({ value: count() }).from(callSessions).where(eq(callSessions.contactId, contactId)),
    db.select({ value: count() }).from(contactNotes).where(eq(contactNotes.contactId, contactId)),
    db.select({ value: count() }).from(meetings).where(eq(meetings.contactId, contactId)),
    db
      .select({ value: count() })
      .from(referrals)
      .where(or(eq(referrals.sourceContactId, contactId), eq(referrals.referredContactId, contactId))),
    db.select({ value: count() }).from(quoteLinks).where(eq(quoteLinks.contactId, contactId)),
    db.select({ value: count() }).from(activityEvents).where(eq(activityEvents.contactId, contactId)),
    db.select({ value: count() }).from(alerts).where(eq(alerts.contactId, contactId)),
    db.select({ value: count() }).from(adminRequests).where(eq(adminRequests.contactId, contactId)),
    queueItemIds.length > 0
      ? db.select({ value: count() }).from(queueClaims).where(inArray(queueClaims.queueItemId, queueItemIds))
      : Promise.resolve([{ value: 0 }]),
  ]);

  return {
    calls: callCount[0]?.value ?? 0,
    callSessions: sessionCount[0]?.value ?? 0,
    notes: noteCount[0]?.value ?? 0,
    meetings: meetingCount[0]?.value ?? 0,
    referrals: referralCount[0]?.value ?? 0,
    quoteLinks: quoteCount[0]?.value ?? 0,
    activityEvents: activityCount[0]?.value ?? 0,
    alerts: alertCount[0]?.value ?? 0,
    adminRequests: requestCount[0]?.value ?? 0,
    queueItems: queueRows.length,
    queueClaims: claimCount[0]?.value ?? 0,
  };
}

/**
 * Anonymise un prospect.
 *
 * - 404 inconnu ;
 * - 409 si la fiche est un doublon fusionné (il faut anonymiser le survivant) ;
 * - 200 idempotent si `anonymized_at` est déjà posé, sans réécriture ni
 *   second événement d'audit.
 *
 * L'audit est écrit APRÈS le COMMIT, avec des NOMS DE CHAMPS et des compteurs —
 * jamais les valeurs effacées. C'est le seul moyen que le journal reste une
 * preuve du traitement sans redevenir un fichier de prospects.
 */
export async function anonymizeContact(
  contactId: number,
  actor: ComplianceActor,
  reason: string,
): Promise<AnonymizeContactResult> {
  const [existing] = await db.select().from(contacts).where(eq(contacts.id, contactId)).limit(1);
  if (!existing) {
    throw new ComplianceError(404, 'contact_not_found', 'Prospect non trouvé');
  }
  if (existing.mergedInto !== null && existing.mergedInto !== undefined) {
    throw new ComplianceError(
      409,
      'contact_merged',
      'Ce prospect a été fusionné dans un autre. Anonymisez le prospect survivant.',
    );
  }
  if (existing.anonymizedAt !== null && existing.anonymizedAt !== undefined) {
    return {
      alreadyAnonymized: true,
      contact: toSafeAnonymizedContact(existing),
      counts: await currentCounts(contactId),
    };
  }

  const { updated, counts } = await db.transaction(async (tx) => {
    // VERROU D'AGRÉGAT EN PREMIER : la fiche est le point de convergence de
    // la file, des sessions et des claims. Sans lui, l'ordre contact -> claims
    // -> items pouvait croiser le claim item -> contact -> claim.
    await acquireContactAggregateLocksInTx(tx, contactId);

    const queueRows = await tx
      .select({ id: queueItems.id })
      .from(queueItems)
      .where(eq(queueItems.contactId, contactId));
    const queueItemIds = queueRows.map((row) => row.id);

    const [row] = await tx
      .update(contacts)
      .set({
        businessName: `${ANONYMIZED_BUSINESS_PREFIX}${contactId}`,
        contactName: null,
        phone: null,
        email: null,
        activity: null,
        city: null,
        googleRating: null,
        googleReviews: null,
        hasSite: 'non',
        siteStatus: 'pas_de_site',
        source: ANONYMIZED_SOURCE,
        placeId: null,
        latitude: null,
        longitude: null,
        detailUrl: null,
        siteUrl: null,
        objection: null,
        notes: null,
        dnc: 1,
        dncReason: ANONYMIZED_DNC_REASON,
        assignedTo: null,
        language: null,
        languageSource: null,
        // COALESCE : une fiche déjà archivée garde sa date d'archive d'origine
        // (la preuve de l'archivage précède l'anonymisation).
        archivedAt: sql`COALESCE(${contacts.archivedAt}, now())`,
        // Ne pas réécrire l'auteur d'une archive antérieure : l'anonymisation
        // est tracée séparément dans audit_log.
        archivedBy: sql`COALESCE(${contacts.archivedBy}, ${actor.userId})`,
        anonymizedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(contacts.id, contactId))
      .returning();

    if (!row) {
      throw new ComplianceError(404, 'contact_not_found', 'Prospect non trouvé');
    }

    // Libérer les claims AVANT de marquer les fiches skipped : la contrainte
    // d'unicité « un seul claim actif par fiche » reste vraie à tout instant.
    const releasedClaims = queueItemIds.length > 0
      ? await tx
        .update(queueClaims)
        .set({ releasedAt: sql`now()`, releaseReason: 'anonymized' })
        .where(and(inArray(queueClaims.queueItemId, queueItemIds), isNull(queueClaims.releasedAt)))
        .returning({ id: queueClaims.id })
      : [];

    const scrubbedCalls = await tx
      .update(calls)
      .set({ notes: null, nextStep: null, nextStepAt: null })
      .where(eq(calls.contactId, contactId))
      .returning({ id: calls.id });

    const scrubbedSessions = await tx
      .update(callSessions)
      .set({ notes: null, nextStep: null, nextStepAt: null, anonymizedAt: sql`now()` })
      .where(eq(callSessions.contactId, contactId))
      .returning({ id: callSessions.id });

    const scrubbedNotes = await tx
      .update(contactNotes)
      .set({ body: ANONYMIZED_NOTE_BODY, tags: [] })
      .where(eq(contactNotes.contactId, contactId))
      .returning({ id: contactNotes.id });

    const scrubbedMeetings = await tx
      .update(meetings)
      .set({ address: null, notes: null })
      .where(eq(meetings.contactId, contactId))
      .returning({ id: meetings.id });

    const scrubbedReferrals = await tx
      .update(referrals)
      .set({ referredName: null, referredPhone: null, referredEmail: null })
      .where(or(eq(referrals.sourceContactId, contactId), eq(referrals.referredContactId, contactId)))
      .returning({ id: referrals.id });

    const scrubbedQuotes = await tx
      .update(quoteLinks)
      .set({ label: null })
      .where(eq(quoteLinks.contactId, contactId))
      .returning({ id: quoteLinks.id });

    const scrubbedActivity = await tx
      .update(activityEvents)
      .set({ summary: ANONYMIZED_ACTIVITY_SUMMARY, payload: {} })
      .where(eq(activityEvents.contactId, contactId))
      .returning({ id: activityEvents.id });

    const scrubbedAlerts = await tx
      .update(alerts)
      .set({ summary: ANONYMIZED_ALERT_SUMMARY, status: 'closed' })
      .where(eq(alerts.contactId, contactId))
      .returning({ id: alerts.id });

    const scrubbedRequests = await tx
      .update(adminRequests)
      .set({ message: null, answer: null })
      .where(eq(adminRequests.contactId, contactId))
      .returning({ id: adminRequests.id });

    // Les fiches encore actionnables sortent par l'EXÉCUTEUR de la machine :
    // transition `skip` réelle (journal + audit), libération du claim et
    // clôture d'une session active. Les lignes done/skipped restent de
    // l'historique et ne sont pas réécrites.
    const activeQueueRows = await tx
      .select({ id: queueItems.id })
      .from(queueItems)
      .where(and(
        eq(queueItems.contactId, contactId),
        inArray(queueItems.status, ['pending', 'claimed', 'in_progress']),
      ));
    const skippedQueueItems: Array<{ id: number }> = [];
    for (const row of activeQueueRows) {
      const skipped = await skipQueueItemInTx(tx, {
        itemId: row.id,
        userId: actor.userId,
        system: true,
        force: true,
        reason: 'anonymized',
        outcome: 'anonymized',
      });
      if (skipped.ok) skippedQueueItems.push({ id: row.id });
    }

    return {
      updated: row,
      counts: {
        calls: scrubbedCalls.length,
        callSessions: scrubbedSessions.length,
        notes: scrubbedNotes.length,
        meetings: scrubbedMeetings.length,
        referrals: scrubbedReferrals.length,
        quoteLinks: scrubbedQuotes.length,
        activityEvents: scrubbedActivity.length,
        alerts: scrubbedAlerts.length,
        adminRequests: scrubbedRequests.length,
        queueItems: skippedQueueItems.length,
        queueClaims: releasedClaims.length,
      } satisfies AnonymizeCounts,
    };
  });

  const anonymizedAt = updated.anonymizedAt instanceof Date
    ? updated.anonymizedAt.toISOString()
    : new Date().toISOString();

  await audit({
    entity: 'contacts',
    entityId: contactId,
    action: 'anonymize',
    actorUserId: actor.userId,
    before: { anonymizedAt: null },
    after: {
      anonymizedAt,
      reason,
      fields: [...ANONYMIZE_CLEARED_FIELDS],
      counts,
    },
  });

  return {
    alreadyAnonymized: false,
    contact: toSafeAnonymizedContact(updated),
    counts,
  };
}

/**
 * Alias explicite : les consommateurs (tests, scripts) peuvent vérifier qu'un
 * prospect anonymisé n'a plus de coordonnées sans relire toute la ligne.
 */
export function isAnonymizedContact(
  contact: Pick<typeof contacts.$inferSelect, 'anonymizedAt'>,
): boolean {
  return contact.anonymizedAt !== null && contact.anonymizedAt !== undefined;
}
