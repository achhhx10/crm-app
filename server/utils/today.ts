import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { ownedContactsAliased } from './ownership.js';
import { getFollowUpSummary } from '../services/followUps.js';

/**
 * « Ma journée » (cahier des charges §3 D-P0-1, P2).
 *
 * Une file unique triée par priorité : RDV à préparer > relance due >
 * devis sans réponse > lead chaud sans site. Les relances viennent de
 * `services/followUps.ts` (définition unique, comme le KPI et le badge) ;
 * les autres populations restent bornées, zéro N+1, avec des compteurs
 * « fait / reste » pour que le rep sache où il en est.
 */

export interface TodayItem {
  kind: 'rdv' | 'relance' | 'devis' | 'lead';
  contactId: number;
  businessName: string | null;
  city: string | null;
  phone: string | null;
  priority: number;
  label: string;
  ageDays: number | null;
  link: string;
}

const run = async (template: Parameters<typeof db.execute>[0]): Promise<any[]> => {
  const res = (await db.execute(template)) as unknown as { rows?: any[] };
  return res?.rows ?? [];
};

/**
 * Portée de lecture d'un rep, déléguée à `utils/ownership.ts`.
 *
 * AVANT, cette fonction réécrivait la règle en dur :
 *   `(c.assigned_to = $1 OR c.assigned_to IS NULL)`
 * C'était une SIXIÈME copie du test de visibilité, dans le seul fichier où la
 * duplication rendait la règle invisible : corriger `ownedContacts` ne changeait
 * rien ici, et « Ma journée » continuait de remplir la file du rep avec les
 * prospects de la file partagée.
 *
 * Elle délègue désormais à `ownedContactsAliased('c', …)`, qui applique la règle
 * client : un rep ne voit que SES prospects, la file partagée est réservée à
 * l'admin, l'admin voit tout.
 *
 * NOTE DE PÉRIMÈTRE : le cahier des charges annonçait `server/routes/today.ts`.
 * Ce fichier n'a jamais existé — « Ma journée » vit dans `server/utils/today.ts`
 * et n'est servie que par `GET /api/me/today` (`routes/me.ts`) et
 * `GET /api/field/bootstrap` (`routes/field.ts`). C'est donc lui qu'il fallait
 * corriger, sous peine de laisser les deux écrans terrain hors règle.
 */
function ownership(userId: number, admin: boolean) {
  return ownedContactsAliased('c', { role: admin ? 'admin' : 'demarcheur', userId }, userId);
}

export async function buildToday(userId: number, admin: boolean): Promise<{
  items: TodayItem[];
  done: { calls: number; rdv: number };
  /**
   * Relances — MÊME source que le KPI `dueFollowUps`, que `me.tracking` et que
   * le badge de la barre latérale. La file n'en affiche que les 25 plus
   * urgentes ; `total` reste le compte complet de la définition unique.
   */
  followUps: {
    definition: string;
    total: number;
    overdue: number;
    today: number;
  };
  generatedAt: string;
}> {
  const own = ownership(userId, admin);
  // Les bornes du jour sont calculées PAR LA BASE (date_trunc sur now()) : le
  // serveur API en local peut être en UTC+2 alors que NOW() est UTC — avec des
  // bornes JS, un appel du jour passait sous le radar selon la machine.
  const dayStart = sql`date_trunc('day', now())`;
  const dayEnd = sql`(date_trunc('day', now()) + interval '1 day')`;

  const [rdvRows, followUps, devisRows, leadRows, doneRow] = await Promise.all([
    // 1. RDV du jour (ou en retard non honoré) : à préparer.
    run(sql`
      SELECT m.id, m.at, m.mode, c.id AS contact_id, c.business_name, c.city, c.phone
      FROM meetings m
      JOIN contacts c ON c.id = m.contact_id
      WHERE m.user_id = ${userId}
        AND m.status = 'planifie'
        AND m.at < ${dayEnd}
        AND c.archived_at IS NULL
      ORDER BY m.at
      LIMIT 20`),

    // 2. Relances dues : la définition UNIQUE vit dans
    // `services/followUps.ts` (dernier appel, fin de journée Zurich, prospect
    // actif hors étapes terminales signé/perdu/RDV programmé). « Ma journée »
    // ne réécrit plus la règle.
    getFollowUpSummary(userId, { limit: 25 }),

    // 3. Devis en cours sans réponse depuis 5 j.
    run(sql`
      SELECT d.id, d.contact_id, c.business_name, c.city, c.phone, d.created_at, d.amount
      FROM deals d
      JOIN contacts c ON c.id = d.contact_id
      WHERE d.status = 'en_cours'
        AND d.created_at < now() - interval '5 days'
        AND c.archived_at IS NULL
        AND ${own}
      ORDER BY d.created_at
      LIMIT 15`),

    // 4. Leads chauds sans site et joignables, non appelés depuis 30 j.
    //    `rdv_programme` est terminal pour la prospection : le rendez-vous est
    //    déjà la suite attendue, inutile de le reproposer en « lead à appeler ».
    run(sql`
      SELECT c.id AS contact_id, c.business_name, c.city, c.phone, c.google_rating
      FROM contacts c
      WHERE c.archived_at IS NULL
        AND COALESCE(c.dnc, 0) = 0
        AND COALESCE(c.stage, 'identifie') NOT IN ('signe', 'perdu', 'rdv_programme')
        AND c.phone IS NOT NULL AND c.phone != ''
        AND COALESCE(c.site_status, 'pas_de_site') = 'pas_de_site'
        AND ${own}
        AND NOT EXISTS (SELECT 1 FROM calls cal WHERE cal.contact_id = c.id AND cal.date > now() - interval '30 days')
      ORDER BY c.google_rating DESC NULLS LAST
      LIMIT 20`),

    // Compteur « fait aujourd'hui ».
    run(sql`
      SELECT
        count(*) FILTER (WHERE date >= ${dayStart})::int AS calls_today,
        count(*) FILTER (WHERE date >= ${dayStart} AND result = 'rdv_obtenu')::int AS rdv_today
      FROM calls WHERE user_id = ${userId}`),
  ]);

  const age = (d: any) => Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 86_400_000));

  const items: TodayItem[] = [];

  for (const r of rdvRows) {
    const isPast = new Date(r.at).getTime() < Date.now();
    items.push({
      kind: 'rdv',
      contactId: r.contact_id,
      businessName: r.business_name,
      city: r.city,
      phone: r.phone,
      priority: 95,
      label: `RDV ${r.mode}${r.at ? ` · ${new Date(r.at).toLocaleString('fr-CH', { hour: '2-digit', minute: '2-digit' })}` : ''}${isPast ? ' (dépassé)' : ''}`,
      ageDays: null,
      link: `/contacts/${r.contact_id}`,
    });
  }

  for (const r of followUps.items) {
    items.push({
      kind: 'relance',
      contactId: r.contactId,
      businessName: r.businessName,
      city: r.city,
      phone: r.phone,
      priority: 90,
      label: r.nextStep || 'Relance à faire',
      ageDays: age(r.nextStepAt),
      link: `/contacts/${r.contactId}`,
    });
  }

  for (const r of devisRows) {
    items.push({
      kind: 'devis',
      contactId: r.contact_id,
      businessName: r.business_name,
      city: r.city,
      phone: r.phone,
      priority: 60,
      label: `Devis sans réponse${r.amount != null ? ` (${r.amount} EUR)` : ''}`,
      ageDays: age(r.created_at),
      link: `/contacts/${r.contact_id}`,
    });
  }

  for (const r of leadRows) {
    items.push({
      kind: 'lead',
      contactId: r.contact_id,
      businessName: r.business_name,
      city: r.city,
      phone: r.phone,
      priority: 50,
      label: r.google_rating ? `Sans site · ${r.google_rating}★ · à appeler` : 'Sans site · joignable',
      ageDays: null,
      link: `/contacts/${r.contact_id}`,
    });
  }

  items.sort((a, b) => b.priority - a.priority || (b.ageDays ?? 0) - (a.ageDays ?? 0));

  return {
    items: items.slice(0, 50),
    done: {
      calls: Number(doneRow[0]?.calls_today ?? 0),
      rdv: Number(doneRow[0]?.rdv_today ?? 0),
    },
    followUps: {
      definition: followUps.definition,
      total: followUps.total,
      overdue: followUps.overdue,
      today: followUps.today,
    },
    generatedAt: new Date().toISOString(),
  };
}