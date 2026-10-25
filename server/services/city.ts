import { and, asc, count, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { cityAliases, contacts, users } from '../db/schema.js';

/**
 * VILLES — NORMALISATION, ALIAS ET COUVERTURE (V2.3, D14).
 *
 * TROIS RÈGLES, ET RIEN DE PLUS :
 *   1. une ville écrite dans un prospect est d'abord compactée (espaces), puis
 *      traduite via les alias déclarés vers sa forme canonique ;
 *   2. aucune affectation automatique n'est déduite de la ville : la couverture
 *      est une décision humaine, l'indicateur ne fait que la rendre visible ;
 *   3. les alias ne fusionnent jamais deux communes distinctes par heuristique.
 *      Une ambiguïté (Brugg/Brügg) reste une décision explicite.
 *
 * Les fonctions pures (`normalizeCityText`, `cityAliasKey`, `applyCityAlias`)
 * sont exportées séparément : les imports et les tests peuvent les utiliser
 * sans ouvrir une connexion.
 */

export class CityError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CityError';
    this.status = status;
    this.code = code;
  }
}

/** Retire les espaces superflus ; `null` pour une valeur vide. */
export function normalizeCityText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

/**
 * Clé de rapprochement : casse, accents et ponctuation ne comptent pas.
 *
 * `Neuchatel`, `NEUCHÂTEL` et `Neuchâtel` produisent la même clé, mais
 * `Brugg` et `Brügg` aussi : la clé ne sert QU'À retrouver un alias déclaré,
 * jamais à décider que deux villes sont la même. C'est le rôle de l'admin.
 */
export function cityAliasKey(value: unknown): string | null {
  const text = normalizeCityText(value);
  if (!text) return null;
  const key = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'`]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return key.length > 0 ? key : null;
}

export type CityAliasMap = Map<string, string>;

type AliasReader = { select: typeof db.select };

/** Charge la table une fois pour un lot d'écritures (import, batch). */
export async function loadCityAliasMap(exec: AliasReader = db): Promise<CityAliasMap> {
  const rows = await exec
    .select({ aliasKey: cityAliases.aliasKey, canonical: cityAliases.canonical })
    .from(cityAliases);
  return new Map(rows.map((row) => [row.aliasKey, row.canonical]));
}

/**
 * Applique les alias à une valeur déjà saisie.
 *
 * Sans alias correspondant, la forme simplement compactée est conservée : on
 * n'invente ni accent, ni casse, ni séparateur. Un alias supprimé cesse donc
 * immédiatement d'être appliqué aux nouvelles écritures ; les fiches déjà
 * renommées gardent leur forme canonique (aucune réécriture rétroactive).
 */
export function applyCityAlias(value: unknown, aliases: CityAliasMap): string | null {
  const text = normalizeCityText(value);
  if (!text) return null;
  const key = cityAliasKey(text);
  return (key ? aliases.get(key) : undefined) ?? text;
}

/** Raccourci pour une écriture isolée. */
export async function canonicalizeCity(value: unknown, exec: AliasReader = db): Promise<string | null> {
  return applyCityAlias(value, await loadCityAliasMap(exec));
}

export interface CityAliasRecord {
  aliasKey: string;
  alias: string;
  canonical: string;
  createdBy: number | null;
  createdAt: string;
}

function aliasRecord(row: typeof cityAliases.$inferSelect): CityAliasRecord {
  return {
    aliasKey: row.aliasKey,
    alias: row.alias,
    canonical: row.canonical,
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

export async function listCityAliases(): Promise<CityAliasRecord[]> {
  const rows = await db
    .select()
    .from(cityAliases)
    .orderBy(asc(cityAliases.alias));
  return rows.map(aliasRecord);
}

export interface CityAliasMutation {
  before: CityAliasRecord | null;
  alias: CityAliasRecord;
  updatedContacts: number;
}

/**
 * Crée ou met à jour un alias, puis aligne les prospects qui portent une
 * variante de cette clé.
 *
 * La mise à jour rétroactive des fiches est une NORMALISATION, pas une
 * affectation : elle ne touche ni `assigned_to`, ni `queue_items`, ni les
 * deals. Le nombre de fiches renommées est audité par l'appelant.
 */
export async function upsertCityAlias(input: {
  alias: unknown;
  canonical: unknown;
  createdBy: number | null;
}): Promise<CityAliasMutation> {
  const aliasText = normalizeCityText(input.alias);
  const canonicalText = normalizeCityText(input.canonical);
  if (!aliasText || !canonicalText) {
    throw new CityError(400, 'city_alias_invalid', 'Alias et ville canonique sont requis');
  }
  if (aliasText.length > 120 || canonicalText.length > 120) {
    throw new CityError(400, 'city_alias_too_long', 'Un alias ou une ville dépasse 120 caractères');
  }
  const aliasKey = cityAliasKey(aliasText);
  const requestedCanonicalKey = cityAliasKey(canonicalText);
  if (!aliasKey || !requestedCanonicalKey) {
    throw new CityError(400, 'city_alias_invalid', 'Alias ou ville canonique inexploitable');
  }

  return db.transaction(async (tx) => {
    const rows = await tx.select().from(cityAliases);
    const map = new Map(rows.map((row) => [row.aliasKey, row.canonical]));

    // Une ville canonique ne doit jamais être elle-même un alias d'une autre
    // ville : sinon A→B→C produirait deux résultats selon le point d'entrée.
    const canonical = map.get(requestedCanonicalKey) ?? canonicalText;
    const canonicalKey = cityAliasKey(canonical);
    if (!canonicalKey) {
      throw new CityError(400, 'city_alias_invalid', 'Ville canonique inexploitable');
    }

    if (aliasKey !== canonicalKey) {
      const chain = rows.find(
        (row) => row.aliasKey !== aliasKey && cityAliasKey(row.canonical) === aliasKey,
      );
      if (chain) {
        throw new CityError(
          409,
          'city_alias_chain',
          `« ${chain.canonical} » est déjà une ville canonique : créez plutôt un alias vers une ville finale`,
        );
      }
    }

    const beforeRow = rows.find((row) => row.aliasKey === aliasKey) ?? null;

    const [saved] = await tx
      .insert(cityAliases)
      .values({ aliasKey, alias: aliasText, canonical, createdBy: input.createdBy })
      .onConflictDoUpdate({
        target: cityAliases.aliasKey,
        set: { alias: aliasText, canonical, createdBy: input.createdBy },
      })
      .returning();

    // Aligne les fiches existantes sur la forme canonique. On lit les villes
    // distinctes puis on met à jour par valeur : cela reste borné (quelques
    // centaines de villes) et ne réécrit pas `updated_at`, qui mesure
    // l'activité commerciale et non une correction orthographique.
    const distinct = await tx
      .selectDistinct({ city: contacts.city })
      .from(contacts)
      .where(isNotNull(contacts.city));
    const targets = distinct
      .map((row) => row.city)
      .filter((city): city is string => {
        if (!city || city === canonical) return false;
        return cityAliasKey(city) === aliasKey;
      });

    let updatedContacts = 0;
    for (const city of targets) {
      const updated = await tx
        .update(contacts)
        .set({ city: canonical })
        .where(eq(contacts.city, city))
        .returning({ id: contacts.id });
      updatedContacts += updated.length;
    }

    return {
      before: beforeRow ? aliasRecord(beforeRow) : null,
      alias: aliasRecord(saved),
      updatedContacts,
    };
  });
}

export async function deleteCityAlias(aliasKeyRaw: unknown): Promise<CityAliasRecord> {
  const aliasKey = cityAliasKey(aliasKeyRaw);
  if (!aliasKey) {
    throw new CityError(400, 'city_alias_invalid', 'Clé d’alias invalide');
  }
  const [deleted] = await db
    .delete(cityAliases)
    .where(eq(cityAliases.aliasKey, aliasKey))
    .returning();
  if (!deleted) {
    throw new CityError(404, 'city_alias_not_found', 'Alias introuvable');
  }
  return aliasRecord(deleted);
}

export interface CityCoverageRow {
  city: string;
  prospects: number;
}

export interface CityCoverage {
  scannedCities: number;
  withoutActiveAgent: number;
  sample: CityCoverageRow[];
  note: string;
}

/**
 * INDICATEUR NON BLOQUANT — villes sans agent actif.
 *
 * « Agent actif » = compte `agent` (ou l'alias historique `demarcheur`) non
 * désactivé, propriétaire d'AU MOINS UN prospect actif de la ville. C'est le
 * seul lien ville↔agent qui existe dans le modèle ; on ne prétend donc pas
 * mesurer un territoire commercial qui n'est pas modélisé.
 *
 * Une ville où tous les prospects sont non assignés, ou assignés à un compte
 * désactivé/admin, remonte. Une ville avec un seul prospect chez un agent
 * actif est considérée couverte. Aucune affectation n'est proposée ni
 * déclenchée ici.
 */
export async function getCityCoverage(limit = 50): Promise<CityCoverage> {
  const rows = await db
    .select({
      city: contacts.city,
      prospects: count(),
      activeAgents: sql<number>`count(DISTINCT ${users.id}) FILTER (
        WHERE ${users.role} IN ('agent', 'demarcheur')
          AND ${users.disabledAt} IS NULL
      )`,
    })
    .from(contacts)
    .leftJoin(users, eq(users.id, contacts.assignedTo))
    .where(
      and(
        isNull(contacts.archivedAt),
        isNotNull(contacts.city),
        sql`btrim(${contacts.city}) <> ''`,
      ),
    )
    .groupBy(contacts.city)
    .orderBy(desc(count()));

  const uncovered = rows
    .filter((row) => Number(row.activeAgents ?? 0) === 0)
    .map((row) => ({ city: row.city ?? '', prospects: Number(row.prospects ?? 0) }))
    .filter((row) => row.city.length > 0);

  return {
    scannedCities: rows.length,
    withoutActiveAgent: uncovered.length,
    sample: uncovered.slice(0, Math.max(1, Math.min(limit, 200))),
    note: 'Indicateur informatif : aucune règle d’affectation automatique n’est appliquée.',
  };
}
