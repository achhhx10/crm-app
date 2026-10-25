import { sql, and, eq, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts } from '../db/schema.js';
import { isAdmin, type ScopedUser } from '../utils/ownership.js';

/**
 * CONTRAT DE MÉTRIQUES PROSPECTS — source unique de vérité.
 *
 * Le même filtre doit donner le même nombre partout : page Prospects, tableau
 * Pipeline et dashboard. Avant ce module, chaque écran réinventait sa population
 * (liste : DNC + téléphone + portefeuille ; pipeline : ni DNC ni téléphone ;
 * dashboard : tous les non-archivés), d'où des écarts présentés à tort comme des
 * « prospects masqués ».
 *
 * DÉFINITIONS (toutes les populations sont restreintes au périmètre de rôle) :
 *
 *   scope
 *     admin  → tous les prospects, y compris la file partagée (assigned_to NULL)
 *     agent  → uniquement contacts.assigned_to = userId
 *     C'est la règle de LECTURE de `server/utils/ownership.ts`, réutilisée ici
 *     pour que les métriques ne puissent pas élargir le périmètre.
 *
 *   all
 *     Toutes les lignes du périmètre, archives et fusions comprises. Sert de
 *     base de réconciliation : all = active + archived + fusions non archivées.
 *     La fusion de doublons archive aussi la fiche, donc le dernier terme est
 *     normalement nul ; il est nommé pour ne pas transformer une hypothèse en
 *     invariant faux si une ligne fusionnée était désarchivée.
 *
 *   active
 *     scope ET archived_at IS NULL ET merged_into IS NULL.
 *     Une fiche fusionnée pointe vers son survivant : la compter doublerait le
 *     prospect. Une fiche archivée est volontairement hors des listes.
 *
 *   portfolio
 *     active ET COALESCE(dnc, 0) = 0 ET téléphone non vide (btrim).
 *     C'est le « portefeuille » affiché par Prospects : prospects actifs que
 *     l'on a le droit d'appeler. Le filtre téléphone est explicite : un prospect
 *     sans numéro n'est pas actionnable et ne doit pas gonfler le compteur.
 *
 *   pipeline
 *     portfolio ET étape ouverte (identifie, contacte, interesse,
 *     rdv_programme, proposition_envoyee). C'est la population réellement
 *     représentée sur le tableau Pipeline quand les étapes terminales sont
 *     masquées.
 *
 *   terminal
 *     active ET étape IN (signe, perdu), sans filtre DNC/téléphone. C'est le
 *     nombre total de fiches terminales ; il ne dépend pas de leur joignabilité.
 *
 *   hiddenTerminal
 *     portfolio ET étape terminale. C'est le nombre de fiches signées/perdues
 *     qui seraient affichées si l'utilisateur cochait « inclure les étapes
 *     terminales » : le seul « masquage » honnête du tableau.
 *
 *   dnc
 *     active ET dnc <> 0 (toutes étapes). Opt-out : hors du pipeline et des
 *     campagnes, mais toujours compté pour l'audit.
 *
 *   missingPhone
 *     active ET téléphone vide (toutes étapes). Ces fiches ne peuvent pas être
 *     appelées ; elles sont hors du portefeuille actionnable.
 *
 *   archived / merged
 *     Lignes du périmètre avec archived_at / merged_into non NULL. Comptées à
 *     part pour expliquer pourquoi elles ne sont dans aucune population active.
 *
 * EXCLUSIONS DU PIPELINE (`exclusions.open`)
 *   Partition exacte de `active - pipeline`, avec priorité étape terminale,
 *   puis DNC, puis téléphone manquant :
 *     terminal      = active ET étape terminale (DNC/téléphone inclus)
 *     dnc           = active ET étape ouverte ET dnc <> 0
 *     missingPhone  = active ET étape ouverte ET dnc = 0 ET téléphone vide
 *   Leur somme vaut active - pipeline. Les afficher évite d'inventer un
 *   « nombre masqué » à partir de cartes plafonnées à 50 par colonne.
 */

export const CONTACT_STAGES = [
  'identifie',
  'contacte',
  'interesse',
  'rdv_programme',
  'proposition_envoyee',
  'signe',
  'perdu',
] as const;

export type ContactStage = (typeof CONTACT_STAGES)[number];

export const TERMINAL_STAGES: readonly ContactStage[] = ['signe', 'perdu'];
export const OPEN_PIPELINE_STAGES: readonly ContactStage[] = CONTACT_STAGES.filter(
  (stage) => !TERMINAL_STAGES.includes(stage),
);

/** Nombre maximum de cartes renvoyées par colonne par GET /contacts/pipeline. */
export const PIPELINE_CARD_LIMIT = 50;

/**
 * Expression d'étape qui traite une valeur NULL comme « identifie ».
 *
 * La colonne a un défaut mais d'anciennes lignes peuvent être NULL. Sans ce
 * COALESCE, elles disparaîtraient du pipeline tout en restant dans le total de
 * la liste : exactement le type d'écart que ce module supprime.
 */
const stageExpr = sql<string>`COALESCE(${contacts.stage}, 'identifie')`;

/** Périmètre de rôle, sans aucun filtre d'état. */
export function contactScopeCondition(user: ScopedUser | undefined): SQL {
  if (isAdmin(user)) return sql`TRUE`;
  if (!user) throw new Error('contactScopeCondition: utilisateur requis pour un périmètre agent');
  return eq(contacts.assignedTo, user.userId) as SQL;
}

/** Fiche ni archivée ni fusionnée. */
export function activeContactCondition(): SQL {
  return sql`${contacts.archivedAt} IS NULL AND ${contacts.mergedInto} IS NULL`;
}

/** Portefeuille actionnable : actif, non DNC, avec téléphone. */
export function portfolioContactCondition(user: ScopedUser | undefined): SQL {
  return and(
    contactScopeCondition(user),
    activeContactCondition(),
    sql`COALESCE(${contacts.dnc}, 0) = 0`,
    sql`btrim(COALESCE(${contacts.phone}, '')) <> ''`,
  ) as SQL;
}

/** Pipeline ouvert : portefeuille actionnable hors étapes terminales. */
export function openPipelineContactCondition(user: ScopedUser | undefined): SQL {
  return and(
    portfolioContactCondition(user),
    sql`${stageExpr} NOT IN ('signe', 'perdu')`,
  ) as SQL;
}

/** Étapes terminales du périmètre (pour un KPI signés/perdus explicite). */
export function terminalContactCondition(user: ScopedUser | undefined): SQL {
  return and(
    contactScopeCondition(user),
    activeContactCondition(),
    sql`${stageExpr} IN ('signe', 'perdu')`,
  ) as SQL;
}

export interface StageCounts {
  all: number;
  active: number;
  portfolio: number;
  pipeline: number;
}

export interface ContactMetrics {
  generatedAt: string;
  scope: {
    kind: 'admin' | 'agent';
    userId: number | null;
  };
  definitions: Record<string, string>;
  totals: {
    all: number;
    active: number;
    portfolio: number;
    pipeline: number;
    terminal: number;
    hiddenTerminal: number;
    dnc: number;
    missingPhone: number;
    archived: number;
    merged: number;
  };
  byStage: Record<string, StageCounts>;
  exclusions: {
    open: {
      /** Signés/perdus exclus du tableau quand includeTerminal=false. */
      terminal: number;
      /** DNC hors étapes terminales (la priorité va à `terminal`). */
      dnc: number;
      /** Sans téléphone hors terminal et hors DNC. */
      missingPhone: number;
    };
    archived: number;
    merged: number;
    /** Contrôle : exclusions.open.total = active - pipeline. */
    activeMinusPipeline: number;
    total: number;
  };
}

const DEFINITIONS: Record<string, string> = {
  scope: 'admin: toutes les fiches ; agent: assigned_to = userId',
  all: 'toutes les fiches du périmètre, archivées et fusionnées incluses',
  active: 'périmètre, archived_at IS NULL, merged_into IS NULL',
  portfolio: "active, COALESCE(dnc,0)=0, téléphone non vide",
  pipeline: 'portfolio, étape hors signe/perdu',
  terminal: 'active, étape signe/perdu (DNC et téléphone non filtrés)',
  hiddenTerminal: "portfolio, étape signe/perdu (ce que montrerait l'option inclure terminal)",
  dnc: 'active, COALESCE(dnc,0) <> 0',
  missingPhone: 'active, téléphone vide',
  archived: 'périmètre, archived_at IS NOT NULL',
  merged: 'périmètre, merged_into IS NOT NULL',
};

function emptyStageCounts(): StageCounts {
  return { all: 0, active: 0, portfolio: 0, pipeline: 0 };
}

/**
 * Calcule toutes les métriques en UNE requête groupée par étape.
 *
 * Une seule requête, donc une seule photographie de la base : deux comptages
 * successifs pourraient diverger si une écriture passe entre les deux, et le
 * contrat perdrait sa propriété la plus utile (des totaux qui se réconcilient).
 */
export async function getContactMetrics(user: ScopedUser | undefined): Promise<ContactMetrics> {
  const active = activeContactCondition();
  const portfolio = sql`${active} AND COALESCE(${contacts.dnc}, 0) = 0 AND btrim(COALESCE(${contacts.phone}, '')) <> ''`;
  const openStage = sql`${stageExpr} NOT IN ('signe', 'perdu')`;
  const terminalStage = sql`${stageExpr} IN ('signe', 'perdu')`;

  const rows = await db
    .select({
      stage: stageExpr,
      all: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${active})::int`,
      portfolio: sql<number>`count(*) FILTER (WHERE ${portfolio})::int`,
      pipeline: sql<number>`count(*) FILTER (WHERE ${portfolio} AND ${openStage})::int`,
      terminal: sql<number>`count(*) FILTER (WHERE ${active} AND ${terminalStage})::int`,
      hiddenTerminal: sql<number>`count(*) FILTER (WHERE ${portfolio} AND ${terminalStage})::int`,
      dnc: sql<number>`count(*) FILTER (WHERE ${active} AND COALESCE(${contacts.dnc}, 0) <> 0)::int`,
      missingPhone: sql<number>`count(*) FILTER (WHERE ${active} AND btrim(COALESCE(${contacts.phone}, '')) = '')::int`,
      archived: sql<number>`count(*) FILTER (WHERE ${contacts.archivedAt} IS NOT NULL)::int`,
      merged: sql<number>`count(*) FILTER (WHERE ${contacts.mergedInto} IS NOT NULL)::int`,
      // Partition des exclusions du pipeline (priorité terminal > DNC > téléphone).
      excludedTerminal: sql<number>`count(*) FILTER (WHERE ${active} AND ${terminalStage})::int`,
      excludedDnc: sql<number>`count(*) FILTER (WHERE ${active} AND ${openStage} AND COALESCE(${contacts.dnc}, 0) <> 0)::int`,
      excludedMissingPhone: sql<number>`count(*) FILTER (WHERE ${active} AND ${openStage} AND COALESCE(${contacts.dnc}, 0) = 0 AND btrim(COALESCE(${contacts.phone}, '')) = '')::int`,
    })
    .from(contacts)
    .where(contactScopeCondition(user))
    .groupBy(stageExpr);

  const totals = {
    all: 0,
    active: 0,
    portfolio: 0,
    pipeline: 0,
    terminal: 0,
    hiddenTerminal: 0,
    dnc: 0,
    missingPhone: 0,
    archived: 0,
    merged: 0,
  };

  const byStage: Record<string, StageCounts> = {};
  for (const stage of CONTACT_STAGES) byStage[stage] = emptyStageCounts();

  let excludedTerminal = 0;
  let excludedDnc = 0;
  let excludedMissingPhone = 0;

  for (const row of rows) {
    const n = (value: unknown) => Number(value ?? 0);
    const counts: StageCounts = {
      all: n(row.all),
      active: n(row.active),
      portfolio: n(row.portfolio),
      pipeline: n(row.pipeline),
    };
    // Une étape inconnue (donnée ancienne) est conservée sous sa clé plutôt que
    // fondue dans « identifie » : le total reste juste et l'écart est visible.
    byStage[row.stage] = counts;

    totals.all += counts.all;
    totals.active += counts.active;
    totals.portfolio += counts.portfolio;
    totals.pipeline += counts.pipeline;
    totals.terminal += n(row.terminal);
    totals.hiddenTerminal += n(row.hiddenTerminal);
    totals.dnc += n(row.dnc);
    totals.missingPhone += n(row.missingPhone);
    totals.archived += n(row.archived);
    totals.merged += n(row.merged);

    excludedTerminal += n(row.excludedTerminal);
    excludedDnc += n(row.excludedDnc);
    excludedMissingPhone += n(row.excludedMissingPhone);
  }

  const openExclusions = {
    terminal: excludedTerminal,
    dnc: excludedDnc,
    missingPhone: excludedMissingPhone,
  };

  return {
    generatedAt: new Date().toISOString(),
    scope: {
      kind: isAdmin(user) ? 'admin' : 'agent',
      userId: user?.userId ?? null,
    },
    definitions: DEFINITIONS,
    totals,
    byStage,
    exclusions: {
      open: openExclusions,
      archived: totals.archived,
      merged: totals.merged,
      activeMinusPipeline: totals.active - totals.pipeline,
      total: openExclusions.terminal + openExclusions.dnc + openExclusions.missingPhone,
    },
  };
}
