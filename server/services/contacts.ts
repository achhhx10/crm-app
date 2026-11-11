import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { auditLog, contactStageHistory, contacts, users } from '../db/schema.js';
import { emitEvent } from '../utils/events.js';
import {
  allowedContactTargets,
  contactStageLabel,
  findContactTransition,
  isContactStage,
  normalizeContactStage,
  type ContactStage,
} from '../domain/contact.machine.js';

/**
 * EXÉCUTEUR DES TRANSITIONS DE PROSPECT.
 *
 * `server/domain/contact.machine.ts` dit CE QUI est permis ; ce service est le
 * SEUL endroit qui écrit `contacts.stage`. Toutes les routes existantes
 * (`PUT /contacts/:id`, `PUT /contacts/bulk-stage`, `POST
 * /contacts/:id/transitions`, machine de vente) passent par ici : il n'y a
 * qu'une source de vérité pour l'étape et son historique.
 *
 * GARANTIES
 *   1. TRANSACTION + VERROU. `SELECT … FOR UPDATE` sérialise deux clics
 *      concurrents sur la même fiche. Le second relit l'état APRÈS le premier.
 *   2. CONTRÔLE OPTIMISTE. `expectedFrom` périmé → 409 `stale_state`.
 *   3. TERMINALITÉ. `signe`/`perdu` ne sont jamais atteignables manuellement.
 *      Seul l'exécuteur de vente appelle avec `system: true`.
 *   4. CYCLE DE VIE. Un contact fusionné (`merged_into`) ou anonymisé
 *      (`anonymized_at`) refuse tout changement d'étape en 409 avec un code
 *      stable ; l'archivage, lui, est orthogonal.
 *   5. EFFETS ATOMIQUES. `contacts.stage`, `contact_stage_history` et
 *      `audit_log` sont écrits dans la MÊME transaction.
 *   6. IDEMPOTENCE. Une clé déjà consommée renvoie l'historique existant sans
 *      réécrire ; un appel déjà dans l'état cible est un no-op 200.
 *
 * Le service ne connaît pas Express. La route traduit
 * `ContactTransitionError` en `{ code, current, allowedTo }`.
 */

export type ContactTransitionErrorCode =
  | 'not_found'
  | 'stale_state'
  | 'invalid_transition'
  | 'invalid_target'
  | 'system_only'
  | 'contact_merged'
  | 'contact_anonymized'
  | 'idempotency_conflict';

/**
 * Refus métier d'une transition. `status` est le code HTTP attendu par la
 * route ; `current`/`allowedTo` alimentent l'UI pour qu'elle se resynchronise
 * sans deviner l'état réel après un conflit.
 */
export class ContactTransitionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ContactTransitionErrorCode,
    message: string,
    public readonly current: string | null = null,
    public readonly allowedTo: ContactStage[] = [],
  ) {
    super(message);
    this.name = 'ContactTransitionError';
  }

  toJSON(): {
    code: ContactTransitionErrorCode;
    current: string | null;
    allowedTo: ContactStage[];
  } {
    return { code: this.code, current: this.current, allowedTo: this.allowedTo };
  }
}

export interface ApplyContactTransitionInput {
  contactId: number;
  to: ContactStage;
  actorId: number;
  /** État attendu par le client (contrôle de concurrence optimiste). */
  expectedFrom?: ContactStage | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  /**
   * Transition système (machine de vente). Jamais dérivé du corps HTTP :
   * la route `POST /contacts/:id/transitions` ne transmet jamais `true`.
   */
  system?: boolean;
  /**
   * Exécution dans une transaction appelante. Utilisé par `PUT /contacts/:id`
   * pour que l'étape et les autres champs soient atomiques. Dans ce mode,
   * l'événement SSE est différé : l'appelant l'émet APRÈS son COMMIT.
   */
  tx?: any;
  /** `false` = l'appelant émettra l'événement après son COMMIT. */
  emitEvent?: boolean;
}

export interface ContactTransitionResult {
  contact: typeof contacts.$inferSelect;
  /** Ligne d'historique écrite ou rejouée ; `null` pour un no-op. */
  transition: typeof contactStageHistory.$inferSelect | null;
  /** `true` = aucun effet rejoué (clé d'idempotence ou déjà dans l'état cible). */
  replayed: boolean;
  /** `true` = une écriture réelle a eu lieu. */
  changed: boolean;
  previousStage: string | null;
  currentStage: ContactStage;
  allowedTo: ContactStage[];
  businessName: string;
  reason: string | null;
  system: boolean;
  /** Acteur de l'écriture, pour l'événement SSE différé. */
  actorId: number;
}

type TransitionRow = typeof contactStageHistory.$inferSelect;

function refusal(
  status: number,
  code: ContactTransitionErrorCode,
  message: string,
  current: string | null,
  allowedTo: ContactStage[] = [],
): ContactTransitionError {
  return new ContactTransitionError(status, code, message, current, allowedTo);
}

function normalizeReason(reason: string | null | undefined): string | null {
  if (reason === undefined || reason === null) return null;
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeIdempotencyKey(key: string | null | undefined): string | null {
  if (key === undefined || key === null) return null;
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeExpectedFrom(value: ContactStage | null | undefined): ContactStage | null {
  if (value === undefined || value === null) return null;
  return value;
}

/**
 * Calcule la cible autorisée. Renvoie `null` pour un no-op (déjà dans l'état
 * cible), sinon la définition exacte de la transition.
 */
function decideTransition(
  contact: typeof contacts.$inferSelect,
  input: ApplyContactTransitionInput,
): ReturnType<typeof findContactTransition> {
  const currentRaw = (contact.stage ?? null) as string | null;

  // Le cycle de vie prime sur toute autre considération : un doublon fusionné
  // ou une fiche effacée ne doit jamais pouvoir « bouger » dans le pipeline.
  if (contact.anonymizedAt !== null && contact.anonymizedAt !== undefined) {
    throw refusal(
      409,
      'contact_anonymized',
      'Ce prospect a été anonymisé (RGPD) : son étape ne peut plus être modifiée.',
      currentRaw,
      [],
    );
  }
  if (contact.mergedInto !== null && contact.mergedInto !== undefined) {
    throw refusal(
      409,
      'contact_merged',
      'Ce prospect a été fusionné avec un autre : son étape ne peut plus être modifiée.',
      currentRaw,
      [],
    );
  }

  const current = normalizeContactStage(currentRaw);
  if (!current) {
    throw refusal(
      409,
      'invalid_transition',
      `Étape actuelle inconnue (${String(currentRaw)}) : transition refusée.`,
      currentRaw,
      [],
    );
  }
  if (!isContactStage(input.to)) {
    throw refusal(400, 'invalid_target', 'Étape cible inconnue.', current, []);
  }

  // Rejouer la même valeur est inoffensif : on répond 200 sans réécrire.
  // Ce contrôle précède `expectedFrom` pour qu'un double-clic sur un formulaire
  // déjà enregistré ne se lise pas comme un conflit.
  if (current === input.to) return null;

  const expectedFrom = normalizeExpectedFrom(input.expectedFrom);
  if (expectedFrom !== null && current !== expectedFrom) {
    throw refusal(
      409,
      'stale_state',
      `L’étape du prospect a changé (attendu : ${contactStageLabel(expectedFrom)}, actuel : ${contactStageLabel(current)}).`,
      current,
      allowedContactTargets(current, {
        system: input.system === true,
        merged: contact.mergedInto != null,
        anonymized: contact.anonymizedAt != null,
      }),
    );
  }

  const transition = findContactTransition(current, input.to);
  const allowedTo = allowedContactTargets(current, {
    system: input.system === true,
    merged: contact.mergedInto != null,
    anonymized: contact.anonymizedAt != null,
  });

  if (!transition) {
    if (current === 'signe' || current === 'perdu') {
      throw refusal(
        409,
        'invalid_transition',
        'Étape finale : rouvrir un prospect signé ou perdu n’est pas possible.',
        current,
        allowedTo,
      );
    }
    throw refusal(
      409,
      'invalid_transition',
      `Transition vers « ${contactStageLabel(input.to)} » impossible depuis « ${contactStageLabel(current)} ».`,
      current,
      allowedTo,
    );
  }

  if (transition.systemOnly && input.system !== true) {
    throw refusal(
      403,
      'system_only',
      'Seule la clôture d’une vente peut placer ce prospect en étape finale.',
      current,
      allowedTo,
    );
  }

  return transition;
}

function assertSameIdempotentIntent(
  row: TransitionRow,
  input: ApplyContactTransitionInput,
  current: ContactStage,
): void {
  if (row.contactId !== input.contactId || row.toStage !== input.to) {
    throw refusal(
      409,
      'idempotency_conflict',
      'Clé d’idempotence déjà utilisée pour une autre transition.',
      current,
      allowedContactTargets(current, { system: input.system === true }),
    );
  }
}

function noopResult(
  contact: typeof contacts.$inferSelect,
  input: ApplyContactTransitionInput,
  reason: string | null,
): ContactTransitionResult {
  const current = normalizeContactStage(contact.stage) ?? 'identifie';
  return {
    contact,
    transition: null,
    replayed: true,
    changed: false,
    previousStage: (contact.stage ?? null) as string | null,
    currentStage: current,
    allowedTo: allowedContactTargets(current, {
      system: input.system === true,
      merged: contact.mergedInto != null,
      anonymized: contact.anonymizedAt != null,
    }),
    businessName: contact.businessName,
    reason,
    system: input.system === true,
    actorId: input.actorId,
  };
}

function replayResult(
  contact: typeof contacts.$inferSelect,
  row: TransitionRow,
  input: ApplyContactTransitionInput,
  reason: string | null,
): ContactTransitionResult {
  const current = normalizeContactStage(contact.stage) ?? 'identifie';
  return {
    contact,
    transition: row,
    replayed: true,
    changed: false,
    previousStage: row.fromStage ?? null,
    currentStage: current,
    allowedTo: allowedContactTargets(current, {
      system: input.system === true,
      merged: contact.mergedInto != null,
      anonymized: contact.anonymizedAt != null,
    }),
    businessName: contact.businessName,
    reason,
    system: input.system === true,
    actorId: input.actorId,
  };
}

async function findHistoryByKey(tx: any, idempotencyKey: string): Promise<TransitionRow | null> {
  const [row] = await tx
    .select()
    .from(contactStageHistory)
    .where(eq(contactStageHistory.idempotencyKey, idempotencyKey))
    .limit(1);
  return row ?? null;
}

async function execute(
  tx: any,
  input: ApplyContactTransitionInput,
): Promise<ContactTransitionResult> {
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const reason = normalizeReason(input.reason);

  const [contact] = await tx
    .select()
    .from(contacts)
    .where(eq(contacts.id, input.contactId))
    .for('update');
  if (!contact) {
    throw refusal(404, 'not_found', 'Prospect non trouvé.', null, []);
  }

  const currentRaw = (contact.stage ?? null) as string | null;
  const current = normalizeContactStage(currentRaw);

  if (idempotencyKey) {
    const replay = await findHistoryByKey(tx, idempotencyKey);
    if (replay) {
      if (!current) {
        throw refusal(
          409,
          'invalid_transition',
          `Étape actuelle inconnue (${String(currentRaw)}) : transition refusée.`,
          currentRaw,
          [],
        );
      }
      assertSameIdempotentIntent(replay, input, current);
      return replayResult(contact, replay, input, reason);
    }
  }

  const transition = decideTransition(contact, input);
  if (!transition) return noopResult(contact, input, reason);

  const [actor] = await tx
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.actorId))
    .limit(1);

  const now = new Date();
  const [updated] = await tx
    .update(contacts)
    .set({ stage: input.to, updatedAt: now })
    .where(eq(contacts.id, input.contactId))
    .returning();

  const [history] = await tx
    .insert(contactStageHistory)
    .values({
      contactId: input.contactId,
      fromStage: currentRaw,
      toStage: input.to,
      changedBy: input.actorId,
      reason,
      system: input.system === true,
      idempotencyKey,
    })
    .returning();

  await tx.insert(auditLog).values({
    entity: 'contact',
    entityId: input.contactId,
    action: 'stage_change',
    actorUserId: input.actorId,
    actorName: actor?.name ?? null,
    before: {
      stage: currentRaw,
      mergedInto: contact.mergedInto ?? null,
      anonymizedAt: contact.anonymizedAt ?? null,
      archivedAt: contact.archivedAt ?? null,
    },
    after: {
      stage: input.to,
      from: currentRaw,
      reason,
      system: input.system === true,
      idempotencyKey,
      event: transition.event,
    },
  });

  return {
    contact: updated ?? contact,
    transition: history ?? null,
    replayed: false,
    changed: true,
    previousStage: currentRaw,
    currentStage: input.to,
    allowedTo: allowedContactTargets(input.to, {
      system: input.system === true,
      merged: updated?.mergedInto != null,
      anonymized: updated?.anonymizedAt != null,
    }),
    businessName: updated?.businessName ?? contact.businessName,
    reason,
    system: input.system === true,
    actorId: input.actorId,
  };
}

/**
 * Applique une transition d'étape.
 *
 * Refus (HTTP côté route) :
 *   404 `not_found`            : prospect inexistant ;
 *   409 `stale_state`          : `expectedFrom` ne correspond plus ;
 *   409 `invalid_transition`   : transition impossible (dont terminal) ;
 *   400 `invalid_target`       : `to` hors vocabulaire ;
 *   403 `system_only`          : étape finale demandée hors machine de vente ;
 *   409 `contact_merged`       : fiche fusionnée ;
 *   409 `contact_anonymized`   : fiche anonymisée ;
 *   409 `idempotency_conflict` : clé déjà liée à une autre transition.
 */
export async function applyContactTransition(
  input: ApplyContactTransitionInput,
): Promise<ContactTransitionResult> {
  if (input.tx) {
    return execute(input.tx, input);
  }

  let result: ContactTransitionResult;
  try {
    result = await db.transaction((tx) => execute(tx, input));
  } catch (error: any) {
    // Course d'idempotence : deux appels avec la MÊME clé ont passé la
    // vérification avant le verrou. Le perdant heurte l'index unique ; il
    // relit alors l'historique gagnant au lieu d'échouer.
    const key = normalizeIdempotencyKey(input.idempotencyKey);
    if (key && (error?.code === '23505' || error?.cause?.code === '23505')) {
      const replay = await findHistoryByKey(db, key);
      if (replay) {
        const replayContactId = replay.contactId;
        if (replayContactId === null) {
          throw refusal(404, 'not_found', 'Prospect non trouvé.', null, []);
        }
        const [contact] = await db
          .select()
          .from(contacts)
          .where(eq(contacts.id, replayContactId))
          .limit(1);
        if (!contact) {
          throw refusal(404, 'not_found', 'Prospect non trouvé.', null, []);
        }
        if (!normalizeContactStage(contact.stage)) {
          throw refusal(
            409,
            'invalid_transition',
            'Étape actuelle inconnue : transition refusée.',
            (contact.stage ?? null) as string | null,
            [],
          );
        }
        assertSameIdempotentIntent(replay, input, normalizeContactStage(contact.stage)!);
        return replayResult(contact, replay, input, normalizeReason(input.reason));
      }
    }
    throw error;
  }

  if (result.changed && input.emitEvent !== false) {
    await emitContactStageChanged(result);
  }
  return result;
}

/**
 * Événement SSE/activité d'un changement d'étape. Émis APRÈS le COMMIT : un
 * abonné ne doit jamais recevoir une transition annulée par un rollback.
 * Exporté pour que `PUT /contacts/:id` puisse le différer quand l'exécuteur
 * tourne dans SA transaction.
 */
export async function emitContactStageChanged(
  result: ContactTransitionResult,
  actorRole: string | null = null,
): Promise<void> {
  if (!result.changed) return;
  await emitEvent({
    kind: 'contact.stage_changed',
    actor: { userId: result.actorId, role: actorRole },
    contactIds: [result.contact.id],
    summary: `Stage : ${contactStageLabel(result.previousStage)} → ${contactStageLabel(result.currentStage)} — « ${result.businessName} »`,
    payload: {
      from: result.previousStage,
      to: result.currentStage,
      reason: result.reason,
      system: result.system,
      allowedTo: result.allowedTo,
    },
  });
}

/** Compatibilité de lecture : cibles manuelles d'une étape. */
export function contactManualTargets(stage: string | null | undefined): ContactStage[] {
  return allowedContactTargets(stage);
}
