import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  contacts,
  deals,
  productionCases,
  productionTransitions,
  users,
} from '../db/schema.js';

/**
 * PRODUCTION / APRÈS-VENTE — SERVICE (D20, P07).
 *
 * Workflow strict : a_faire → en_cours → livre → maintenance.
 * Chaque transition est une validation admin ; aucune transition inverse.
 * Aucun dossier n'est créé pour une affaire non signée.
 */

export const PRODUCTION_STATUSES = ['a_faire', 'en_cours', 'livre', 'maintenance'] as const;
export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];

export const PRODUCTION_STATUS_LABELS: Record<ProductionStatus, string> = {
  a_faire: 'À faire',
  en_cours: 'En cours',
  livre: 'Livré',
  maintenance: 'Maintenance',
};

/** Transition unique autorisée depuis chaque statut. */
export const PRODUCTION_NEXT_STATUS: Record<ProductionStatus, ProductionStatus | null> = {
  a_faire: 'en_cours',
  en_cours: 'livre',
  livre: 'maintenance',
  maintenance: null,
};

export class ProductionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ProductionError';
    this.status = status;
    this.code = code;
  }
}

function iso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export interface ProductionCaseSummary {
  id: number;
  dealId: number | null;
  contactId: number | null;
  dealLabel: string;
  dealAmount: number | null;
  siteType: string | null;
  status: ProductionStatus;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  statusChangedAt: string;
  createdByName: string | null;
  statusChangedByName: string | null;
  contactName: string | null;
  dealStatus: string | null;
  /** Responsable de l'affaire (`deals.assigned_to`) ; null si non affecté. */
  assignedToName: string | null;
}

export interface ProductionTransitionView {
  id: number;
  fromStatus: ProductionStatus | null;
  toStatus: ProductionStatus;
  actorId: number | null;
  actorName: string | null;
  note: string | null;
  createdAt: string;
}

export interface ProductionCaseDetail extends ProductionCaseSummary {
  transitions: ProductionTransitionView[];
}

const SUMMARY_SELECT = {
  id: productionCases.id,
  dealId: productionCases.dealId,
  contactId: productionCases.contactId,
  dealLabel: productionCases.dealLabel,
  dealAmount: productionCases.dealAmount,
  siteType: productionCases.siteType,
  status: productionCases.status,
  notes: productionCases.notes,
  createdAt: productionCases.createdAt,
  updatedAt: productionCases.updatedAt,
  statusChangedAt: productionCases.statusChangedAt,
  createdByName: users.name,
  statusChangedByName: sql<string | null>`(
    SELECT u2.name FROM users u2 WHERE u2.id = ${productionCases.statusChangedBy}
  )`,
  contactName: contacts.businessName,
  dealStatus: deals.status,
  assignedToName: sql<string | null>`(
    SELECT u3.name FROM users u3 WHERE u3.id = ${deals.assignedTo}
  )`,
};

function summary(row: any): ProductionCaseSummary {
  return {
    id: Number(row.id),
    dealId: row.dealId === null || row.dealId === undefined ? null : Number(row.dealId),
    contactId: row.contactId === null || row.contactId === undefined ? null : Number(row.contactId),
    dealLabel: String(row.dealLabel ?? ''),
    dealAmount: row.dealAmount === null || row.dealAmount === undefined ? null : Number(row.dealAmount),
    siteType: row.siteType ?? null,
    status: row.status as ProductionStatus,
    notes: row.notes ?? null,
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
    statusChangedAt: iso(row.statusChangedAt) ?? new Date().toISOString(),
    createdByName: row.createdByName ?? null,
    statusChangedByName: row.statusChangedByName ?? null,
    contactName: row.contactName ?? null,
    dealStatus: row.dealStatus ?? null,
    assignedToName: row.assignedToName ?? null,
  };
}

export async function listProductionCases(): Promise<ProductionCaseSummary[]> {
  const rows = await db
    .select(SUMMARY_SELECT)
    .from(productionCases)
    .leftJoin(users, eq(users.id, productionCases.createdBy))
    .leftJoin(contacts, eq(contacts.id, productionCases.contactId))
    .leftJoin(deals, eq(deals.id, productionCases.dealId))
    .orderBy(
      sql`CASE ${productionCases.status}
            WHEN 'a_faire' THEN 0
            WHEN 'en_cours' THEN 1
            WHEN 'livre' THEN 2
            ELSE 3
          END`,
      desc(productionCases.updatedAt),
      desc(productionCases.id),
    );
  return rows.map(summary);
}

export async function getProductionCase(id: number): Promise<ProductionCaseDetail | null> {
  const [row] = await db
    .select(SUMMARY_SELECT)
    .from(productionCases)
    .leftJoin(users, eq(users.id, productionCases.createdBy))
    .leftJoin(contacts, eq(contacts.id, productionCases.contactId))
    .leftJoin(deals, eq(deals.id, productionCases.dealId))
    .where(eq(productionCases.id, id))
    .limit(1);
  if (!row) return null;

  const transitions = await db
    .select({
      id: productionTransitions.id,
      fromStatus: productionTransitions.fromStatus,
      toStatus: productionTransitions.toStatus,
      actorId: productionTransitions.actorId,
      actorName: users.name,
      note: productionTransitions.note,
      createdAt: productionTransitions.createdAt,
    })
    .from(productionTransitions)
    .leftJoin(users, eq(users.id, productionTransitions.actorId))
    .where(eq(productionTransitions.caseId, id))
    .orderBy(asc(productionTransitions.createdAt), asc(productionTransitions.id));

  return {
    ...summary(row),
    transitions: transitions.map((transition) => ({
      id: Number(transition.id),
      fromStatus: transition.fromStatus as ProductionStatus | null,
      toStatus: transition.toStatus as ProductionStatus,
      actorId: transition.actorId ?? null,
      actorName: transition.actorName ?? null,
      note: transition.note ?? null,
      createdAt: iso(transition.createdAt) ?? new Date().toISOString(),
    })),
  };
}

export interface EligibleDeal {
  id: number;
  contactId: number | null;
  businessName: string;
  amount: number | null;
  siteType: string | null;
  signedAt: string | null;
}

/** Affaires signées qui n'ont pas encore de dossier de production. */
export async function listEligibleSignedDeals(): Promise<EligibleDeal[]> {
  const rows = await db
    .select({
      id: deals.id,
      contactId: deals.contactId,
      businessName: contacts.businessName,
      amount: deals.amount,
      siteType: deals.siteType,
      signedAt: deals.signedAt,
    })
    .from(deals)
    .leftJoin(contacts, eq(contacts.id, deals.contactId))
    .leftJoin(productionCases, eq(productionCases.dealId, deals.id))
    .where(and(eq(deals.status, 'signe'), isNull(productionCases.id)))
    .orderBy(desc(deals.signedAt), desc(deals.id));
  return rows.map((row) => ({
    id: Number(row.id),
    contactId: row.contactId === null ? null : Number(row.contactId),
    businessName: row.businessName ?? `Affaire #${row.id}`,
    amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
    siteType: row.siteType ?? null,
    signedAt: iso(row.signedAt),
  }));
}

export async function createProductionCase(input: {
  dealId: number;
  actorId: number;
  note?: string | null;
}): Promise<ProductionCaseDetail> {
  const note = input.note?.trim() ? input.note.trim().slice(0, 4_000) : null;
  const id = await db.transaction(async (tx) => {
    const [deal] = await tx
      .select({
        id: deals.id,
        contactId: deals.contactId,
        amount: deals.amount,
        siteType: deals.siteType,
        status: deals.status,
        signedAt: deals.signedAt,
      })
      .from(deals)
      .where(eq(deals.id, input.dealId))
      .for('update');
    if (!deal) throw new ProductionError(404, 'deal_not_found', 'Affaire introuvable');
    if (deal.status !== 'signe') {
      throw new ProductionError(
        409,
        'deal_not_signed',
        'Seule une affaire signée peut entrer en production',
      );
    }

    const [existing] = await tx
      .select({ id: productionCases.id })
      .from(productionCases)
      .where(eq(productionCases.dealId, deal.id))
      .limit(1);
    if (existing) {
      throw new ProductionError(409, 'production_case_exists', 'Un dossier existe déjà pour cette affaire');
    }

    let contactName: string | null = null;
    if (deal.contactId !== null) {
      const [contact] = await tx
        .select({ businessName: contacts.businessName })
        .from(contacts)
        .where(eq(contacts.id, deal.contactId))
        .limit(1);
      contactName = contact?.businessName ?? null;
    }

    const [created] = await tx
      .insert(productionCases)
      .values({
        dealId: deal.id,
        contactId: deal.contactId,
        dealLabel: contactName ?? `Affaire #${deal.id}`,
        dealAmount: deal.amount,
        siteType: deal.siteType,
        status: 'a_faire',
        notes: note,
        createdBy: input.actorId,
        statusChangedBy: input.actorId,
        updatedAt: new Date(),
        statusChangedAt: new Date(),
      })
      .returning({ id: productionCases.id });

    await tx.insert(productionTransitions).values({
      caseId: created.id,
      fromStatus: null,
      toStatus: 'a_faire',
      actorId: input.actorId,
      note: note ?? 'Création du dossier depuis l’affaire signée',
    });

    return created.id;
  });

  const view = await getProductionCase(id);
  if (!view) throw new ProductionError(500, 'production_case_missing', 'Dossier introuvable après création');
  return view;
}

export async function transitionProductionCase(input: {
  caseId: number;
  toStatus: ProductionStatus;
  actorId: number;
  note?: string | null;
}): Promise<ProductionCaseDetail> {
  const note = input.note?.trim() ? input.note.trim().slice(0, 4_000) : null;
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(productionCases)
      .where(eq(productionCases.id, input.caseId))
      .for('update');
    if (!current) throw new ProductionError(404, 'production_case_not_found', 'Dossier introuvable');

    const fromStatus = current.status as ProductionStatus;
    const expected = PRODUCTION_NEXT_STATUS[fromStatus];
    if (expected === null) {
      throw new ProductionError(409, 'production_terminal', 'Ce dossier est en maintenance : aucune transition');
    }
    if (input.toStatus !== expected) {
      throw new ProductionError(
        409,
        'invalid_transition',
        `Transition invalide : ${PRODUCTION_STATUS_LABELS[fromStatus]} → ${PRODUCTION_STATUS_LABELS[input.toStatus] ?? input.toStatus}`,
      );
    }

    await tx
      .update(productionCases)
      .set({
        status: input.toStatus,
        statusChangedAt: new Date(),
        statusChangedBy: input.actorId,
        updatedAt: new Date(),
        ...(note ? { notes: note } : {}),
      })
      .where(eq(productionCases.id, input.caseId));

    await tx.insert(productionTransitions).values({
      caseId: input.caseId,
      fromStatus,
      toStatus: input.toStatus,
      actorId: input.actorId,
      note,
    });
  });

  const view = await getProductionCase(input.caseId);
  if (!view) throw new ProductionError(404, 'production_case_not_found', 'Dossier introuvable');
  return view;
}
