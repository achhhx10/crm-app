import { db } from '../db/index.js';
import { auditLog } from '../db/schema.js';

/**
 * Journal d'audit (cahier des charges §4 A-P1-9 / §6, P4).
 *
 * Principes :
 * - ÉCRITURE UNIQUEMENT : pas de mise à jour, pas de suppression (append-only).
 * - NEVER BLOQUANT : un échec d'audit ne doit pas faire échouer l'action métier
 *   (l'action est déjà faite ; perdre la trace est moins grave que perdre
 *   l'action, mais le défaut remonte dans les logs).
 * - AVANT/APRÈS : l'appelant capture `before` AVANT l'écriture et passe `after`.
 */
export async function audit(opts: {
  entity: string;
  entityId?: number | null;
  action: string;
  actorUserId?: number | null;
  before?: unknown;
  after?: unknown;
}): Promise<void> {
  try {
    await db.insert(auditLog).values({
      entity: opts.entity,
      entityId: opts.entityId ?? null,
      action: opts.action,
      actorUserId: opts.actorUserId ?? null,
      before: (opts.before ?? null) as any,
      after: (opts.after ?? null) as any,
    });
  } catch (err: any) {
    console.error('audit échec (non bloquant):', err?.message ?? err);
  }
}