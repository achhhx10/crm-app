import { Router, type Response } from 'express';
import { and, asc, count, desc, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { calls, contacts, users } from '../db/schema.js';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { activeContactCondition } from '../services/metrics.js';

/**
 * RÉPARTITION DES PROSPECTS — `GET /api/admin/distribution`.
 *
 * Répond à une question d'exploitation simple : « qui détient combien de
 * prospects, et dans quelles villes ? ». L'écran `/admin/repartition` lit
 * cette route telle quelle.
 *
 * LECTURE SEULE. Aucune affectation n'est proposée ni déclenchée ici : la
 * distribution manuelle reste l'affaire de `/admin/attribution`.
 *
 * INFORMATIONS EXPOSÉES. Uniquement l'identité professionnelle du commercial
 * (nom, e-mail) et des agrégats. Aucune coordonnée de prospect, aucun nom de
 * société, aucun téléphone.
 *
 * COÛT. Cinq agrégats SQL lancés en parallèle, jamais une requête par agent :
 *   1. totaux globaux (assignés / non assignés) ;
 *   2. roster des commerciaux actifs (agents + managers) ;
 *   3. total de prospects par agent ;
 *   4. villes par agent (une ligne par couple agent + ville) ;
 *   5. dernier appel par agent.
 * La répartition ville→agent est reconstruite en mémoire à partir de (4) ;
 * ajouter un agent ne coûte donc pas un aller-retour de plus.
 */

export interface DistributionCityCount {
  city: string;
  count: number;
}

export interface DistributionAgent {
  id: number;
  name: string;
  email: string;
  /** Tous les prospects actifs assignés à cet agent, ville renseignée ou non. */
  totalProspects: number;
  /** Nombre de villes distinctes avec au moins un prospect. */
  cityCount: number;
  /** Les cinq villes les plus fournies, pour le tableau compact. */
  topCities: DistributionCityCount[];
  /** Liste complète, triée par volume décroissant puis ordre alphabétique. */
  cities: DistributionCityCount[];
  /** Date du dernier appel enregistré par l'agent, ou null s'il n'a jamais appelé. */
  lastCallAt: string | null;
}

export interface DistributionTotals {
  /** Prospects actifs sans propriétaire (file partagée). */
  unassigned: number;
  /** Prospects actifs assignés, tous propriétaires confondus (agents actifs ou non). */
  assigned: number;
  activeAgents: number;
  /** Somme des portefeuilles des agents ACTIFS affichés (assigned peut être plus grand). */
  activeAgentProspects: number;
  /**
   * Reliquat qui explique l'écart `assigned - activeAgentProspects` : prospects
   * détenus par un compte absent du tableau (désactivé, admin, rôle non
   * commercial). Sans ces deux nombres, l'écran affichait un total qui ne se
   * réconciliait avec aucune ligne — et paraissait faux.
   */
  inactiveOwnerProspects: number;
  inactiveOwnerAccounts: number;
}

export interface DistributionSnapshot {
  generatedAt: string;
  totals: DistributionTotals;
  agents: DistributionAgent[];
}

/**
 * Destinataires d'un portefeuille : agent (alias historique compris) ET
 * manager. Un manager actif peut tenir un portefeuille personnel ; sa
 * répartition doit donc apparaître ici. L'admin reste exclu.
 */
const ASSIGNEE_ROLES = ['agent', 'demarcheur', 'manager'] as const;

/** Convertit une valeur de date (Date ou chaîne pg) en ISO, sans jeter. */
function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const router = Router();

router.get(
  '/distribution',
  authMiddleware,
  requireAdmin,
  async (_req: AuthRequest, res: Response) => {
    try {
      const [totalsRows, agentRows, perAgentRows, cityRows, lastCallRows] = await Promise.all([
        // 1. Totaux globaux. Même définition de « prospect actif » que le
        // contrat de métriques : ni archivé, ni fusionné.
        db
          .select({
            unassigned: sql<number>`count(*) FILTER (WHERE ${contacts.assignedTo} IS NULL)::int`,
            assigned: sql<number>`count(*) FILTER (WHERE ${contacts.assignedTo} IS NOT NULL)::int`,
          })
          .from(contacts)
          .where(activeContactCondition()),

        // 2. Roster : seuls les commerciaux ACTIFS (agents + managers) sont
        // affichés. Un compte désactivé garde ses prospects (l'historique reste
        // rattaché à lui), mais il n'est pas un destinataire de travail.
        db
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(and(inArray(users.role, [...ASSIGNEE_ROLES]), isNull(users.disabledAt)))
          .orderBy(asc(users.name)),

        // 3. Total par propriétaire, y compris les prospects sans ville. Le
        // regroupement couvre TOUS les assignés (admin/désactivés compris)
        // pour que le total global « assignés » reste réconciliable.
        db
          .select({ assignedTo: contacts.assignedTo, total: count() })
          .from(contacts)
          .where(and(activeContactCondition(), isNotNull(contacts.assignedTo)))
          .groupBy(contacts.assignedTo),

        // 4. Villes par agent. Une seule passe groupée : le tri SQL donne
        // directement l'ordre attendu par le tableau (volume puis nom).
        db
          .select({
            assignedTo: contacts.assignedTo,
            city: contacts.city,
            prospects: count(),
          })
          .from(contacts)
          .where(and(
            activeContactCondition(),
            isNotNull(contacts.assignedTo),
            isNotNull(contacts.city),
            sql`btrim(${contacts.city}) <> ''`,
          ))
          .groupBy(contacts.assignedTo, contacts.city)
          .orderBy(asc(contacts.assignedTo), desc(count()), asc(contacts.city)),

        // 5. Dernier appel par agent. `calls` est l'historique des comptes
        // rendus ; un agent sans appel renvoie null, jamais une date inventée.
        db
          .select({ userId: calls.userId, lastCallAt: max(calls.date) })
          .from(calls)
          .where(isNotNull(calls.userId))
          .groupBy(calls.userId),
      ]);

      const totalsRow = totalsRows[0];

      const totalsByAgent = new Map<number, number>();
      for (const row of perAgentRows) {
        if (row.assignedTo === null) continue;
        totalsByAgent.set(Number(row.assignedTo), Number(row.total ?? 0));
      }

      const citiesByAgent = new Map<number, DistributionCityCount[]>();
      for (const row of cityRows) {
        if (row.assignedTo === null) continue;
        const city = (row.city ?? '').trim();
        if (!city) continue;
        const agentId = Number(row.assignedTo);
        const cities = citiesByAgent.get(agentId) ?? [];
        cities.push({ city, count: Number(row.prospects ?? 0) });
        citiesByAgent.set(agentId, cities);
      }

      const lastCallByAgent = new Map<number, string | null>();
      for (const row of lastCallRows) {
        if (row.userId === null) continue;
        lastCallByAgent.set(Number(row.userId), isoOrNull(row.lastCallAt));
      }

      const agents: DistributionAgent[] = agentRows.map((row) => {
        const cities = citiesByAgent.get(row.id) ?? [];
        return {
          id: row.id,
          name: row.name,
          email: row.email,
          totalProspects: totalsByAgent.get(row.id) ?? 0,
          cityCount: cities.length,
          topCities: cities.slice(0, 5),
          cities,
          lastCallAt: lastCallByAgent.get(row.id) ?? null,
        };
      });

      // Tri métier : le plus gros portefeuille d'abord, puis le nom pour un
      // ordre stable entre deux agents à égalité.
      agents.sort(
        (a, b) =>
          b.totalProspects - a.totalProspects ||
          a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }),
      );

      const activeAgentProspects = agents.reduce(
        (sum, agent) => sum + agent.totalProspects,
        0,
      );

      // Réconciliation : tout prospect assigné qui n'est pas chez un agent
      // affiché est compté ici, pour que `assigned = activeAgentProspects +
      // inactiveOwnerProspects` soit vrai à l'écran comme en base.
      const affiches = new Set(agents.map((agent) => agent.id));
      let inactiveOwnerProspects = 0;
      let inactiveOwnerAccounts = 0;
      for (const [ownerId, total] of totalsByAgent) {
        if (affiches.has(ownerId)) continue;
        inactiveOwnerProspects += total;
        inactiveOwnerAccounts += 1;
      }

      const snapshot: DistributionSnapshot = {
        generatedAt: new Date().toISOString(),
        totals: {
          unassigned: Number(totalsRow?.unassigned ?? 0),
          assigned: Number(totalsRow?.assigned ?? 0),
          activeAgents: agents.length,
          activeAgentProspects,
          inactiveOwnerProspects,
          inactiveOwnerAccounts,
        },
        agents,
      };

      res.json(snapshot);
    } catch (error) {
      console.error('Admin distribution error:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  },
);

export default router;
