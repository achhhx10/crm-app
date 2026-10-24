import { sql } from 'drizzle-orm';

/**
 * ============================================================================
 * HELPER PARTAGÉ — CERTIFICATION N1 DES AGENTS DE TEST
 * ============================================================================
 *
 * POURQUOI CE HELPER EXISTE.
 *
 * Le gate de phoning (V2 lot 2) refuse à un agent sans certification N1 de
 * prendre une fiche ou de démarrer un appel. C'est une RÈGLE MÉTIER, pas une
 * décoration : les tests doivent donc heritage de la certification au lieu de
 * contourner le gate.
 *
 * ON NE DÉFAILLE JAMAIS LE GATE POUR UN TEST. Un `skip`, une variable
 * d'environnement qui désactive la règle, ou une exemption « juste pour ce
 * test » produiraient une suite qui ne prouve plus rien : le jour où le gate
 * casse, aucun test ne le dirait. Ici, la certification est PARTIE DE LA
 * FIXTURE — exactement comme elle l'est en production pour un agent déjà en
 * activité.
 *
 * LA CERTIFICATION « LEGACY ».
 *
 * Elle reproduit la migration 0013 : `source = 'legacy'`, `level = 'N1'`,
 * `status = 'active'`, sans expiration. C'est la situation de tous les agents
 * qui existaient avant l'académie — ils n'ont pas à repasser le parcours.
 * Un agent créé APRÈS la migration n'a, lui, aucune certification : c'est
 * précisément le cas que le gate doit bloquer, et c'est ce que les tests de
 * `tests/training/training.gate.test.ts` vérifient.
 */

/** Niveau de certification visé par l'académie. */
export const TEST_TRAINING_LEVEL = 'N1';

/** Version de contenu portée par les certifications délivrées. */
export const TEST_TRAINING_CONTENT_VERSION = 'fr-v1';

/** Sources de certification acceptées par la base. */
export type TestCertificationSource = 'legacy' | 'assessment' | 'admin_override';

/**
 * Accorde la N1 à un agent — source `legacy` par défaut.
 *
 * Idempotente dans l'esprit : on n'ajoute une ligne que si l'agent n'a pas
 * déjà une certification N1 active. Le helper est donc appelable sans
 * multiplier les lignes dans les suites qui l'appellent à plusieurs reprises.
 */
export async function certifyLegacyAgent(
  db: any,
  userId: number,
  options: { source?: TestCertificationSource; score?: number | null } = {},
): Promise<void> {
  const source = options.source ?? 'legacy';
  const score = options.score ?? null;

  await db.execute(sql`
    INSERT INTO training_certifications
      (user_id, level, source, status, score, issued_at, expires_at, content_version)
    SELECT ${userId}, ${TEST_TRAINING_LEVEL}, ${source}, 'active', ${score}, NOW(), NULL,
           ${TEST_TRAINING_CONTENT_VERSION}
     WHERE NOT EXISTS (
       SELECT 1 FROM training_certifications
        WHERE user_id = ${userId}
          AND level = ${TEST_TRAINING_LEVEL}
          AND status = 'active'
     )
  `);
}

/**
 * Accorde la N1 à plusieurs agents en une passe.
 *
 * C'est le raccourci utilisé par les suites existantes (file, appels,
 * projections, conformité, acceptation) : tous leurs agents sont des
 * commerciaux « déjà en activité », donc certifiés legacy.
 */
export async function certifyLegacyAgents(db: any, userIds: number[]): Promise<void> {
  for (const userId of userIds) {
    await certifyLegacyAgent(db, userId);
  }
}

/**
 * RÉVOQUE la certification N1 active d'un agent.
 *
 * La révocation est un VETO : tant qu'aucune certification plus récente
 * n'est accordée, l'agent reste bloqué. Le helper pose donc `status`,
 * `revoked_at` et `revoke_reason` — les trois colonnes que la contrainte de
 * la base exige.
 */
export async function revokeAgentCertification(
  db: any,
  userId: number,
  reason = 'Révocation de test',
): Promise<void> {
  await db.execute(sql`
    UPDATE training_certifications
       SET status = 'revoked', revoked_at = NOW(), revoke_reason = ${reason}
     WHERE user_id = ${userId}
       AND level = ${TEST_TRAINING_LEVEL}
       AND status = 'active'
  `);
}

/** Nombre de certifications N1 actives d'un agent (lecture de fixture). */
export async function activeCertificationCount(db: any, userId: number): Promise<number> {
  const res = await db.execute(sql`
    SELECT COUNT(*)::int AS count
      FROM training_certifications
     WHERE user_id = ${userId}
       AND level = ${TEST_TRAINING_LEVEL}
       AND status = 'active'
  `);
  return Number((res.rows as any[])?.[0]?.count ?? 0);
}
