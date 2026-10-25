import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts, deals, payments, users } from '../db/schema.js';

/**
 * ENCAISSEMENTS — SERVICE (P03/D21).
 *
 * Saisie admin, vérification manuelle, aucun calcul de commission. Un
 * encaissement vérifié est une preuve ; un rejet conserve la ligne et son
 * motif dans l'audit.
 *
 * Le « reste à encaisser » est calculé UNIQUEMENT à partir des encaissements
 * vérifiés : un montant saisi en attente ou rejeté ne réduit jamais le solde.
 */
export class PaymentError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PaymentError';
    this.status = status;
    this.code = code;
  }
}

export const PAYMENT_STATUSES = ['pending', 'verified', 'rejected'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface PaymentView {
  id: number;
  dealId: number | null;
  contactId: number | null;
  contactName: string | null;
  amount: number;
  currency: string;
  method: string;
  reference: string | null;
  receivedAt: string;
  status: PaymentStatus;
  rejectionReason: string | null;
  verifiedAt: string | null;
  verifiedBy: number | null;
  verifiedByName: string | null;
  notes: string | null;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

function iso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function view(row: any): PaymentView {
  return {
    id: Number(row.id),
    dealId: row.dealId === null || row.dealId === undefined ? null : Number(row.dealId),
    contactId: row.contactId === null || row.contactId === undefined ? null : Number(row.contactId),
    contactName: row.contactName ?? null,
    amount: Number(row.amount),
    currency: String(row.currency ?? 'EUR'),
    method: String(row.method ?? 'virement'),
    reference: row.reference ?? null,
    receivedAt: iso(row.receivedAt) ?? new Date().toISOString(),
    status: row.status as PaymentStatus,
    rejectionReason: row.rejectionReason ?? null,
    verifiedAt: iso(row.verifiedAt),
    verifiedBy: row.verifiedBy ?? null,
    verifiedByName: row.verifiedByName ?? null,
    notes: row.notes ?? null,
    createdBy: row.createdBy ?? null,
    createdByName: row.createdByName ?? null,
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
  };
}

const PAYMENT_SELECT = {
  id: payments.id,
  dealId: payments.dealId,
  contactId: payments.contactId,
  contactName: contacts.businessName,
  amount: payments.amount,
  currency: payments.currency,
  method: payments.method,
  reference: payments.reference,
  receivedAt: payments.receivedAt,
  status: payments.status,
  rejectionReason: payments.rejectionReason,
  verifiedAt: payments.verifiedAt,
  verifiedBy: payments.verifiedBy,
  verifiedByName: users.name,
  notes: payments.notes,
  createdBy: payments.createdBy,
  createdByName: sql<string | null>`(
    SELECT u.name FROM users u WHERE u.id = ${payments.createdBy}
  )`,
  createdAt: payments.createdAt,
  updatedAt: payments.updatedAt,
};

export interface PaymentPeriodFilter {
  from?: Date | null;
  to?: Date | null;
}

function periodWhere(filter: PaymentPeriodFilter) {
  const conditions = [];
  if (filter.from) conditions.push(gte(payments.receivedAt, filter.from));
  if (filter.to) conditions.push(lte(payments.receivedAt, filter.to));
  return conditions.length > 0 ? and(...conditions) : undefined;
}

export async function listPayments(filter: PaymentPeriodFilter = {}): Promise<PaymentView[]> {
  const rows = await db
    .select(PAYMENT_SELECT)
    .from(payments)
    .leftJoin(contacts, eq(contacts.id, payments.contactId))
    .leftJoin(users, eq(users.id, payments.verifiedBy))
    .where(periodWhere(filter))
    .orderBy(desc(payments.receivedAt), desc(payments.id));
  // `pending` en tête, puis les plus récents. Le tri final reste applicatif
  // (petit volume) et le SQL garde l'index sur received_at.
  return rows
    .map(view)
    .sort((a, b) => {
      const rank = (status: PaymentStatus) => (status === 'pending' ? 0 : status === 'verified' ? 1 : 2);
      return rank(a.status) - rank(b.status) || b.receivedAt.localeCompare(a.receivedAt);
    });
}

export interface PaymentTotals {
  verifiedAmount: number;
  pendingAmount: number;
  rejectedAmount: number;
  verifiedCount: number;
  pendingCount: number;
  rejectedCount: number;
}

/** Totaux de la période filtrée — jamais un cumul historique implicite. */
export function computePaymentTotals(rows: PaymentView[]): PaymentTotals {
  const totals: PaymentTotals = {
    verifiedAmount: 0,
    pendingAmount: 0,
    rejectedAmount: 0,
    verifiedCount: 0,
    pendingCount: 0,
    rejectedCount: 0,
  };
  for (const payment of rows) {
    if (payment.status === 'verified') {
      totals.verifiedAmount += payment.amount;
      totals.verifiedCount += 1;
    } else if (payment.status === 'pending') {
      totals.pendingAmount += payment.amount;
      totals.pendingCount += 1;
    } else {
      totals.rejectedAmount += payment.amount;
      totals.rejectedCount += 1;
    }
  }
  return {
    ...totals,
    verifiedAmount: round2(totals.verifiedAmount),
    pendingAmount: round2(totals.pendingAmount),
    rejectedAmount: round2(totals.rejectedAmount),
  };
}

export async function getPayment(id: number): Promise<PaymentView | null> {
  const [row] = await db
    .select(PAYMENT_SELECT)
    .from(payments)
    .leftJoin(contacts, eq(contacts.id, payments.contactId))
    .leftJoin(users, eq(users.id, payments.verifiedBy))
    .where(eq(payments.id, id))
    .limit(1);
  return row ? view(row) : null;
}

export async function createPayment(input: {
  dealId: number;
  amount: number;
  method?: string | null;
  reference?: string | null;
  receivedAt?: Date | null;
  notes?: string | null;
  actorId: number;
}): Promise<PaymentView> {
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new PaymentError(400, 'invalid_amount', 'Le montant doit être supérieur à 0');
  }
  const [deal] = await db.select().from(deals).where(eq(deals.id, input.dealId)).limit(1);
  if (!deal) throw new PaymentError(404, 'deal_not_found', 'Affaire introuvable');
  const [created] = await db
    .insert(payments)
    .values({
      dealId: deal.id,
      contactId: deal.contactId,
      amount: Math.round(input.amount * 100) / 100,
      currency: 'EUR',
      method: (input.method ?? 'virement').slice(0, 40),
      reference: input.reference?.trim()?.slice(0, 200) || null,
      receivedAt: input.receivedAt ?? new Date(),
      status: 'pending',
      notes: input.notes?.trim()?.slice(0, 2_000) || null,
      createdBy: input.actorId,
      updatedAt: new Date(),
    })
    .returning({ id: payments.id });
  const viewRow = await getPayment(created.id);
  if (!viewRow) throw new PaymentError(500, 'payment_missing', 'Encaissement introuvable après création');
  return viewRow;
}

async function decidePayment(
  id: number,
  status: 'verified' | 'rejected',
  actorId: number,
  rejectionReason: string | null,
): Promise<PaymentView> {
  const reason = rejectionReason?.trim() ? rejectionReason.trim().slice(0, 500) : null;
  if (status === 'rejected' && !reason) {
    throw new PaymentError(400, 'rejection_reason_required', 'Le motif de rejet est obligatoire');
  }
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(payments).where(eq(payments.id, id)).for('update');
    if (!current) throw new PaymentError(404, 'payment_not_found', 'Encaissement introuvable');
    if (current.status === status) return;
    if (current.status !== 'pending') {
      throw new PaymentError(409, 'payment_already_decided', 'Cet encaissement a déjà été décidé');
    }
    await tx
      .update(payments)
      .set({
        status,
        rejectionReason: reason,
        verifiedAt: new Date(),
        verifiedBy: actorId,
        updatedAt: new Date(),
      })
      .where(and(eq(payments.id, id), eq(payments.status, 'pending')));
  });
  const updated = await getPayment(id);
  if (!updated) throw new PaymentError(404, 'payment_not_found', 'Encaissement introuvable');
  return updated;
}

export const verifyPayment = (id: number, actorId: number) =>
  decidePayment(id, 'verified', actorId, null);
export const rejectPayment = (id: number, actorId: number, reason: string) =>
  decidePayment(id, 'rejected', actorId, reason);

/**
 * Contre-passation d'un encaissement vérifié.
 *
 * On n'efface jamais la preuve : on crée une ligne négative vérifiée, liée à
 * la même affaire, avec un motif obligatoire. Les soldes ne somment que les
 * lignes vérifiées : la correction est donc immédiatement visible, auditée,
 * et la ligne d'origine reste intacte.
 */
export async function reversePayment(
  id: number,
  actorId: number,
  reason: string,
): Promise<PaymentView> {
  const motif = reason.trim().slice(0, 500);
  if (!motif) {
    throw new PaymentError(400, 'reversal_reason_required', 'Le motif de contre-passation est obligatoire');
  }

  let createdId = 0;
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(payments).where(eq(payments.id, id)).for('update');
    if (!current) {
      throw new PaymentError(404, 'payment_not_found', 'Encaissement introuvable');
    }
    if (current.status !== 'verified') {
      throw new PaymentError(409, 'payment_not_verified', 'Seul un encaissement vérifié peut être contre-passé');
    }
    if (current.amount <= 0) {
      throw new PaymentError(409, 'payment_not_reversible', 'Une contre-passation ne peut pas être contre-passée');
    }
    const [already] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(eq(payments.reference, `REV-${id}`))
      .limit(1);
    if (already) {
      throw new PaymentError(409, 'payment_already_reversed', 'Cet encaissement a déjà été contre-passé');
    }
    const [created] = await tx
      .insert(payments)
      .values({
        dealId: current.dealId,
        contactId: current.contactId,
        amount: -Math.abs(current.amount),
        currency: current.currency || 'EUR',
        method: 'contre-passation',
        reference: `REV-${id}`,
        receivedAt: new Date(),
        status: 'verified',
        verifiedAt: new Date(),
        verifiedBy: actorId,
        notes: motif,
        createdBy: actorId,
        updatedAt: new Date(),
      })
      .returning({ id: payments.id });
    createdId = created.id;
  });

  const created = await getPayment(createdId);
  if (!created) {
    throw new PaymentError(500, 'payment_missing', 'Contre-passation introuvable après création');
  }
  return created;
}

export interface PayableDeal {
  id: number;
  contactId: number | null;
  businessName: string;
  amount: number | null;
  signedAt: string | null;
}

/** Affaires signées pouvant recevoir un encaissement. */
export async function listPayableDeals(): Promise<PayableDeal[]> {
  const rows = await db
    .select({
      id: deals.id,
      contactId: deals.contactId,
      businessName: contacts.businessName,
      amount: deals.amount,
      signedAt: deals.signedAt,
    })
    .from(deals)
    .leftJoin(contacts, eq(contacts.id, deals.contactId))
    .where(eq(deals.status, 'signe'))
    .orderBy(desc(deals.signedAt), desc(deals.id));
  return rows.map((row) => ({
    id: Number(row.id),
    contactId: row.contactId === null ? null : Number(row.contactId),
    businessName: row.businessName ?? `Affaire #${row.id}`,
    amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
    signedAt: iso(row.signedAt),
  }));
}

/* ------------------------------------------------------------------ *
 * RESTE À ENCAISSER — tous les encaissements VÉRIFIÉS, toutes périodes
 * ------------------------------------------------------------------ */

export interface PaymentBalanceLine {
  dealId: number;
  contactId: number | null;
  contactName: string | null;
  dealStatus: string | null;
  signedAt: string | null;
  /** Montant signé de l'affaire ; null si l'affaire n'a pas de montant. */
  signedAmount: number | null;
  /** Somme des encaissements vérifiés pour cette affaire. */
  verifiedAmount: number;
  /** signedAmount − verifiedAmount ; négatif = trop-perçu. */
  balance: number | null;
  /** Part du vérifié qui dépasse le montant signé (jamais négative). */
  overpaid: number;
  paymentCount: number;
}

export interface PaymentBalances {
  asOf: string;
  deals: PaymentBalanceLine[];
  totals: {
    signedAmount: number;
    /** Total vérifié, y compris les encaissements orphelins (deal_id NULL). */
    verifiedAmount: number;
    /** Vérifié rattaché à une affaire (hors encaissements orphelins). */
    attributedVerifiedAmount: number;
    /** Somme algébrique des soldes (peut être négative). */
    balance: number;
    /** Somme des soldes positifs uniquement. */
    remaining: number;
    /** Somme des dépassements. */
    overpaid: number;
    dealCount: number;
  };
  /** Encaissements vérifiés dont l'affaire a été supprimée (deal_id NULL). */
  unattributed: { verifiedAmount: number; paymentCount: number };
}

/**
 * Solde par affaire signée, à partir des seuls encaissements vérifiés.
 *
 * Les encaissements en attente/rejetés ne réduisent pas le solde. Les
 * encaissements orphelins (affaire supprimée) sont exposés à part pour que le
 * total vérifié reste réconciliable — ils ne sont jamais affectés d'office à
 * une autre affaire.
 */
export async function getPaymentBalances(): Promise<PaymentBalances> {
  const [signedDeals, verifiedRows] = await Promise.all([
    db
      .select({
        id: deals.id,
        contactId: deals.contactId,
        contactName: contacts.businessName,
        amount: deals.amount,
        signedAt: deals.signedAt,
      })
      .from(deals)
      .leftJoin(contacts, eq(contacts.id, deals.contactId))
      .where(eq(deals.status, 'signe')),
    db
      .select({
        dealId: payments.dealId,
        contactId: payments.contactId,
        contactName: contacts.businessName,
        dealStatus: deals.status,
        signedAt: deals.signedAt,
        verifiedAmount: sql<number>`COALESCE(SUM(${payments.amount}), 0)`,
        paymentCount: sql<number>`COUNT(*)::int`,
      })
      .from(payments)
      .leftJoin(deals, eq(deals.id, payments.dealId))
      .leftJoin(contacts, eq(contacts.id, payments.contactId))
      .where(eq(payments.status, 'verified'))
      .groupBy(payments.dealId, payments.contactId, contacts.businessName, deals.id, deals.status, deals.signedAt),
  ]);

  const verifiedByDeal = new Map<
    number,
    {
      contactId: number | null;
      contactName: string | null;
      dealStatus: string | null;
      signedAt: string | null;
      verifiedAmount: number;
      paymentCount: number;
    }
  >();
  let unattributedAmount = 0;
  let unattributedCount = 0;

  for (const row of verifiedRows) {
    if (row.dealId === null || row.dealId === undefined) {
      unattributedAmount += Number(row.verifiedAmount);
      unattributedCount += Number(row.paymentCount);
      continue;
    }
    verifiedByDeal.set(Number(row.dealId), {
      contactId: row.contactId === null ? null : Number(row.contactId),
      contactName: row.contactName ?? null,
      dealStatus: row.dealStatus ?? null,
      signedAt: iso(row.signedAt),
      verifiedAmount: round2(Number(row.verifiedAmount)),
      paymentCount: Number(row.paymentCount),
    });
  }

  const lines: PaymentBalanceLine[] = [];
  const seen = new Set<number>();

  for (const deal of signedDeals) {
    const verified = verifiedByDeal.get(Number(deal.id));
    const signedAmount = deal.amount === null || deal.amount === undefined ? null : round2(Number(deal.amount));
    const verifiedAmount = verified?.verifiedAmount ?? 0;
    lines.push({
      dealId: Number(deal.id),
      contactId: deal.contactId === null ? null : Number(deal.contactId),
      contactName: deal.contactName ?? null,
      dealStatus: 'signe',
      signedAt: iso(deal.signedAt),
      signedAmount,
      verifiedAmount,
      balance: signedAmount === null ? null : round2(signedAmount - verifiedAmount),
      overpaid: signedAmount === null ? 0 : round2(Math.max(0, verifiedAmount - signedAmount)),
      paymentCount: verified?.paymentCount ?? 0,
    });
    seen.add(Number(deal.id));
  }

  // Affaires non signées (ou supprimées puis recréées) portant des
  // encaissements vérifiés : visibles, mais sans solde inventé.
  for (const [dealId, verified] of verifiedByDeal) {
    if (seen.has(dealId)) continue;
    lines.push({
      dealId,
      contactId: verified.contactId,
      contactName: verified.contactName,
      dealStatus: verified.dealStatus,
      signedAt: verified.signedAt,
      signedAmount: null,
      verifiedAmount: verified.verifiedAmount,
      balance: null,
      overpaid: 0,
      paymentCount: verified.paymentCount,
    });
  }

  lines.sort((a, b) => {
    const aRemaining = a.balance !== null && a.balance > 0 ? a.balance : 0;
    const bRemaining = b.balance !== null && b.balance > 0 ? b.balance : 0;
    return bRemaining - aRemaining || (a.contactName ?? '').localeCompare(b.contactName ?? '', 'fr');
  });

  let signedTotal = 0;
  let balanceTotal = 0;
  let remaining = 0;
  let overpaid = 0;
  let attributedVerified = 0;
  for (const line of lines) {
    if (line.signedAmount !== null) signedTotal += line.signedAmount;
    if (line.balance !== null) {
      balanceTotal += line.balance;
      if (line.balance > 0) remaining += line.balance;
      if (line.balance < 0) overpaid += Math.abs(line.balance);
    }
    attributedVerified += line.verifiedAmount;
  }

  return {
    asOf: new Date().toISOString(),
    deals: lines,
    totals: {
      signedAmount: round2(signedTotal),
      verifiedAmount: round2(attributedVerified + unattributedAmount),
      attributedVerifiedAmount: round2(attributedVerified),
      balance: round2(balanceTotal),
      remaining: round2(remaining),
      overpaid: round2(overpaid),
      dealCount: lines.length,
    },
    unattributed: {
      verifiedAmount: round2(unattributedAmount),
      paymentCount: unattributedCount,
    },
  };
}
