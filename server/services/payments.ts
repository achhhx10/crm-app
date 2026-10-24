import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts, deals, payments, users, type Payment } from '../db/schema.js';

/**
 * ENCAISSEMENTS — SERVICE (P03/D21).
 *
 * Saisie admin, vérification manuelle, aucun calcul de commission. Un
 * encaissement vérifié est une preuve ; un rejet conserve la ligne et son
 * motif dans l'audit.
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

export async function listPayments(): Promise<PaymentView[]> {
  const rows = await db
    .select(PAYMENT_SELECT)
    .from(payments)
    .leftJoin(contacts, eq(contacts.id, payments.contactId))
    .leftJoin(users, eq(users.id, payments.verifiedBy))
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
): Promise<PaymentView> {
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

export const verifyPayment = (id: number, actorId: number) => decidePayment(id, 'verified', actorId);
export const rejectPayment = (id: number, actorId: number) => decidePayment(id, 'rejected', actorId);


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
