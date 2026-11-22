import { sql, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { alertRules, alerts } from '../db/schema.js';
import { emitEvent, notifyAdmins } from './events.js';

/**
 * Moteur d'alertes (cahier des charges §4 A-P0-2, P1).
 *
 * Trois principes appris à l'usage :
 * - IDEMPOTENCE : chaque alerte porte une `dedupe_key` dérivée de l'objet et
 *   de la journée ; rejouer l'évaluation ne duplique rien (ON CONFLICT + test
 *   préalable en une requête).
 * - LISIBILITÉ : une règle de masse (50 prospects sans appel) émet UNE alerte
 *   et UN événement, pas 50 lignes dans le fil « En direct ».
 * - VITESSE : le réseau DB est à ~130 ms par requête ; on insère par lot et on
 *   résout la visibilité en une seule requête par règle (3 par alerte × 50
 *   faisait exploser l'évaluation en 20 s).
 */

interface RuleCandidate {
  summary: string;
  dedupeKey: string;
  contactId?: number | null;
  userId?: number | null;
}

/**
 * Rôles « agent » côté base (F0.2).
 *
 * `agent` est la valeur canonique, `demarcheur` l'alias historique encore
 * présent dans les bases restaurées. Une règle qui ne vise qu'un seul des deux
 * cesse de voir une partie de l'équipe — silencieusement.
 */
const AGENT_ROLES = ['agent', 'demarcheur'] as const;

const today = () => new Date().toISOString().slice(0, 10);

const run = async (template: Parameters<typeof db.execute>[0]): Promise<any[]> => {
  const res = (await db.execute(template)) as unknown as { rows?: any[] };
  return res?.rows ?? [];
};

/**
 * mode 'unit' : une alerte par objet (contrat signé, RDV obtenu…).
 * mode 'aggregate' : une seule alerte de synthèse pour toute la règle.
 */
interface RuleDef {
  mode: 'unit' | 'aggregate';
  build: (params: Record<string, unknown>) => Promise<RuleCandidate[]>;
}

const RULES: Record<string, RuleDef> = {
  deal_signe: {
    mode: 'unit',
    build: async () => {
      const rows = await run(sql`
        SELECT d.id AS deal_id, d.contact_id, c.business_name, d.amount
        FROM deals d
        JOIN contacts c ON c.id = d.contact_id
        WHERE d.status = 'signe' AND d.signed_at > now() - interval '24 hours'
        LIMIT 50`);
      return rows.map((r) => ({
        summary: `Contrat signé — « ${r.business_name} »${r.amount != null ? ` · ${r.amount} EUR` : ''}`,
        dedupeKey: `deal_signe:${r.deal_id}`,
        contactId: r.contact_id,
      }));
    },
  },

  rdv_obtenu: {
    mode: 'unit',
    build: async () => {
      const rows = await run(sql`
        SELECT cal.id AS call_id, cal.contact_id, c.business_name
        FROM calls cal
        JOIN contacts c ON c.id = cal.contact_id
        WHERE cal.result = 'rdv_obtenu' AND cal.date > now() - interval '24 hours'
        LIMIT 50`);
      return rows.map((r) => ({
        summary: `RDV obtenu — « ${r.business_name} »`,
        dedupeKey: `rdv_obtenu:${r.call_id}`,
        contactId: r.contact_id,
      }));
    },
  },

  rdv_passe_sans_relance: {
    mode: 'unit',
    build: async (params) => {
      const days = Number(params.days ?? 7);
      const rows = await run(sql`
        WITH last_rdv AS (
          SELECT DISTINCT ON (contact_id) contact_id, date
          FROM calls WHERE result = 'rdv_obtenu'
          ORDER BY contact_id, date DESC
        )
        SELECT r.contact_id, c.business_name, r.date
        FROM last_rdv r
        JOIN contacts c ON c.id = r.contact_id
        WHERE r.date < now() - (${days} * interval '1 day')
          AND c.stage NOT IN ('signe', 'perdu')
          AND c.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM calls c2 WHERE c2.contact_id = r.contact_id AND c2.date > r.date)
        LIMIT 50`);
      return rows.map((r) => ({
        summary: `RDV de plus de ${days} jours sans relance — « ${r.business_name} »`,
        dedupeKey: `rdv_passe:${r.contact_id}:${new Date(r.date).toISOString().slice(0, 10)}`,
        contactId: r.contact_id,
      }));
    },
  },

  prospect_sans_appel_7j: {
    // Règle de masse : une seule alerte de synthèse (sinon 50 lignes/jour).
    mode: 'aggregate',
    build: async (params) => {
      const days = Number(params.days ?? 7);
      const rows = await run(sql`
        SELECT count(*)::int AS n,
               (array_agg(c.business_name ORDER BY c.updated_at))[1:3] AS examples
        FROM contacts c
        WHERE c.archived_at IS NULL
          AND COALESCE(c.dnc, 0) = 0
          AND c.stage NOT IN ('signe', 'perdu')
          AND c.assigned_to IS NOT NULL
          AND c.updated_at < now() - (${days} * interval '1 day')
          AND NOT EXISTS (SELECT 1 FROM calls cal WHERE cal.contact_id = c.id AND cal.date > now() - (${days} * interval '1 day'))`);
      const r = rows[0];
      if (!r || r.n === 0) return [];
      const examples = (r.examples || []).join(' », « ');
      return [{
        summary: `${r.n} prospects sans appel depuis ${days} jours (ex. « ${examples} »)`,
        dedupeKey: `prospect7j:${today()}`,
      }];
    },
  },

  relance_echue: {
    mode: 'unit',
    build: async () => {
      // Même sémantique que « Ma journée » : le dernier appel du contact porte
      // une promesse dépassée. Le NOT EXISTS « date > next_step_at » annulait la
      // relance par l'appel qui la portait lui-même.
      const rows = await run(sql`
        WITH last_call AS (
          SELECT DISTINCT ON (contact_id) contact_id, next_step_at
          FROM calls
          WHERE next_step_at IS NOT NULL
          ORDER BY contact_id, date DESC
        )
        SELECT l.contact_id, c.business_name, l.next_step_at
        FROM last_call l
        JOIN contacts c ON c.id = l.contact_id
        WHERE l.next_step_at < now()
          AND c.archived_at IS NULL
        LIMIT 50`);
      return rows.map((r) => ({
        summary: `Relance échue — « ${r.business_name} »`,
        dedupeKey: `relance_echue:${r.contact_id}:${new Date(r.next_step_at).toISOString().slice(0, 10)}`,
        contactId: r.contact_id,
      }));
    },
  },

  devis_sans_reponse_5j: {
    mode: 'unit',
    build: async (params) => {
      const days = Number(params.days ?? 5);
      const rows = await run(sql`
        SELECT d.id, d.contact_id, c.business_name, d.amount
        FROM deals d
        JOIN contacts c ON c.id = d.contact_id
        WHERE d.status = 'en_cours'
          AND d.created_at < now() - (${days} * interval '1 day')
          AND c.archived_at IS NULL
        LIMIT 50`);
      return rows.map((r) => ({
        summary: `Devis sans réponse depuis ${days} jours — « ${r.business_name} »${r.amount != null ? ` · ${r.amount} EUR` : ''}`,
        dedupeKey: `devis5j:${r.id}:${today()}`,
        contactId: r.contact_id,
      }));
    },
  },

  dnc_massif: {
    mode: 'unit', // déjà agrégé par ville : peu de lignes
    build: async (params) => {
      const min = Number(params.min ?? 3);
      const rows = await run(sql`
        SELECT c.city, COUNT(*)::int AS n
        FROM contacts c
        WHERE COALESCE(c.dnc, 0) = 1
          AND c.archived_at IS NULL
          AND c.updated_at > now() - interval '24 hours'
          AND c.city IS NOT NULL AND c.city != ''
        GROUP BY c.city
        HAVING COUNT(*) >= ${min}
        LIMIT 20`);
      return rows.map((r) => ({
        summary: `${r.n} opt-out en 24 h à ${r.city}`,
        dedupeKey: `dnc_massif:${r.city}:${today()}`,
      }));
    },
  },

  import_termine: {
    mode: 'unit',
    build: async () => {
      const rows = await run(sql`
        SELECT id, summary
        FROM activity_events
        WHERE kind = 'import.completed' AND created_at > now() - interval '24 hours'
        LIMIT 20`);
      return rows.map((r) => ({
        summary: r.summary,
        dedupeKey: `import:${r.id}`,
      }));
    },
  },

  reponse_negative_frequente: {
    mode: 'unit',
    build: async (params) => {
      const min = Number(params.min ?? 3);
      const rows = await run(sql`
        SELECT objection, COUNT(*)::int AS n
        FROM calls
        WHERE result = 'pas_interesse' AND objection IS NOT NULL
          AND date > now() - interval '7 days'
        GROUP BY objection
        HAVING COUNT(*) >= ${min}
        ORDER BY n DESC
        LIMIT 10`);
      return rows.map((r) => ({
        summary: `Objection « ${r.objection} » ${r.n}× en 7 jours`,
        dedupeKey: `obj:${r.objection}:${today()}`,
      }));
    },
  },

  repos_sans_activite: {
    mode: 'unit',
    build: async (params) => {
      const hours = Number(params.hours ?? 48);
      const rows = await run(sql`
        SELECT u.id, u.name
        FROM users u
        WHERE u.role IN (${sql.join(
          AGENT_ROLES.map((role) => sql`${role}`),
          sql`, `,
        )})
          AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.user_id = u.id AND c.date > now() - (${hours} * interval '1 hour'))
          AND NOT EXISTS (SELECT 1 FROM activity_events e WHERE e.actor_user_id = u.id AND e.created_at > now() - (${hours} * interval '1 hour'))
        LIMIT 20`);
      return rows.map((r) => ({
        summary: `${r.name} sans activité depuis ${hours} h`,
        dedupeKey: `inactif:${r.id}:${today()}`,
        userId: r.id,
      }));
    },
  },
};

export interface EvaluateResult {
  created: number;
  byRule: Record<string, number>;
}

/** Évalue toutes les règles activées. Idempotent, ~1 requête par règle + 2 par lot. */
export async function evaluateAlerts(): Promise<EvaluateResult> {
  const rules = await db.select().from(alertRules).where(eq(alertRules.enabled, 1));
  const byRule: Record<string, number> = {};
  let created = 0;

  for (const rule of rules) {
    const def = RULES[rule.code];
    if (!def) continue;
    const candidates = await def.build((rule.params ?? {}) as Record<string, unknown>);
    if (candidates.length === 0) {
      byRule[rule.code] = 0;
      continue;
    }

    // 1 requête : quelles clés existent déjà (évite N INSERT qui ne servent à rien).
    const keys = candidates.map((c) => c.dedupeKey);
    const existing = await db
      .select({ dedupeKey: alerts.dedupeKey })
      .from(alerts)
      .where(inArray(alerts.dedupeKey, keys));
    const seen = new Set(existing.map((r) => r.dedupeKey));
    const fresh = candidates.filter((c) => !seen.has(c.dedupeKey));
    if (fresh.length === 0) {
      byRule[rule.code] = 0;
      continue;
    }

    // 1 INSERT par lot (les unicités restantes sont absorbées par ON CONFLICT).
    const inserted = await db
      .insert(alerts)
      .values(fresh.map((c) => ({
        ruleCode: rule.code,
        contactId: c.contactId ?? null,
        userId: c.userId ?? null,
        dedupeKey: c.dedupeKey,
        summary: c.summary,
      })))
      .onConflictDoNothing({ target: alerts.dedupeKey })
      .returning({ id: alerts.id, summary: alerts.summary });

    byRule[rule.code] = inserted.length;
    created += inserted.length;

    // UN événement par règle : le fil reste lisible même pour une règle de masse.
    if (inserted.length > 0) {
      const short = (s: string) => (s.length > 60 ? `${s.slice(0, 57)}…` : s);
      const summary = inserted.length === 1
        ? `Alerte · ${rule.label} : ${inserted[0].summary}`
        : `Alerte · ${rule.label} : ${inserted.length} cas — ex. ${inserted.slice(0, 3).map((r) => short(r.summary)).join(' | ')}`;
      await emitEvent({
        kind: 'alert.triggered',
        summary,
        contactIds: def.mode === 'unit' && fresh.length === 1 ? [fresh[0].contactId ?? null] : [],
        payload: { rule: rule.code, severity: rule.severity, count: inserted.length },
      });
      // Le fil d'activité ne suffit pas : sans notification, l'alerte reste
      // invisible pour un admin qui ne visite pas /admin/alerts.
      await notifyAdmins({
        kind: 'alert.triggered',
        title: `Alerte · ${rule.label}`,
        body: summary,
        link: '/admin/alerts',
        severity: rule.severity === 'critical' ? 'critical' : rule.severity === 'warn' ? 'warn' : 'info',
        dedupeKey: `alert:${rule.code}:${inserted[0].id}`,
      });
    }
  }
  return { created, byRule };
}