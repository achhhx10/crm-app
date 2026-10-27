import { lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { recruitmentCandidates } from '../db/schema.js';

/**
 * POLITIQUE DE CONSERVATION — RECRUTEMENT.
 *
 * Une demande d'accès n'a pas vocation à rester indéfiniment : la promesse
 * faite dans les deux formulaires est de 12 mois maximum. La purge est
 * centralisée ici pour que le worker automatique et la purge admin utilisent
 * EXACTEMENT la même borne.
 */
export const RECRUITMENT_RETENTION_DAYS = 365;

export function recruitmentRetentionCutoff(days = RECRUITMENT_RETENTION_DAYS): Date {
  return new Date(Date.now() - days * 86_400_000);
}

/** Supprime les demandes dont la dernière action date de plus de `days`. */
export async function purgeRecruitmentRetention(
  days = RECRUITMENT_RETENTION_DAYS,
): Promise<number> {
  const rows = await db
    .delete(recruitmentCandidates)
    .where(lt(recruitmentCandidates.updatedAt, recruitmentRetentionCutoff(days)))
    .returning({ id: recruitmentCandidates.id });
  return rows.length;
}

/** Aperçu non destructif pour la console de conformité. */
export async function countRecruitmentRetention(
  days = RECRUITMENT_RETENTION_DAYS,
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(recruitmentCandidates)
    .where(lt(recruitmentCandidates.updatedAt, recruitmentRetentionCutoff(days)));
  return Number(row?.n ?? 0);
}
