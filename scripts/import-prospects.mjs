#!/usr/bin/env node
/**
 * IMPORTEUR — Prospects Google Maps (master_CH.csv) → table `contacts`.
 *
 * CONTEXTE
 * --------
 * L'écran /import du CRM est limité à 10 Mio et 20 000 lignes. Le fichier
 * master_CH en contient ~39 400 et pèse ~18 Mio : il ne peut donc pas passer
 * par l'UI. Ce script lit directement le CSV, applique les MÊMES
 * normalisations que `server/services/importJobs.ts`, puis insère par lots.
 *
 * RGPD — RÈGLE ABSOLUE
 * --------------------
 * Les e-mails personnels (`email_perso`, `email_perso_confidence`, et
 * `email_best` quand `email_best_type = email_perso`) ne sont JAMAIS lus pour
 * être stockés, JAMAIS affichés et JAMAIS insérés. Seul un e-mail
 * professionnel (`email_pro`, ou `email_best` de type pro) dont la confiance
 * atteint `--min-pro-email-confidence` (0,70 par défaut) est conservé.
 * `email_perso` n'est utilisé que comme compteur de lignes écartées.
 *
 * SCHÉMA `contacts` (migrations 0000→0045)
 * ----------------------------------------
 * La table ne possède PAS de colonnes `address`, `postal_code`,
 * `contact_role` ni `linkedin_url` à ce jour. Ces valeurs sont tout de même
 * lues, normalisées et affichées dans l'échantillon ; elles ne sont pas
 * persistées. Le script interroge `information_schema` et les insérerait
 * automatiquement si ces colonnes étaient ajoutées plus tard.
 *
 * USAGE
 * -----
 *   node scripts/import-prospects.mjs --dry-run                 # DÉFAUT, aucune écriture
 *   node scripts/import-prospects.mjs --dry-run --limit 500
 *   node scripts/import-prospects.mjs --dry-run --require-phone
 *   node scripts/import-prospects.mjs --apply --database "$DATABASE_URL"
 *
 * Options :
 *   --file <path>                  CSV source (défaut : master_CH du pipeline)
 *   --database <url>               PostgreSQL ; sinon DATABASE_URL
 *   --no-db                        dry-run sans dédup DB (déconseillé)
 *   --limit <n>                    ne traite que les n premières lignes de données
 *   --batch-size <n>               taille des lots d'insertion (défaut 500)
 *   --min-pro-email-confidence <n> seuil e-mail pro (défaut 0.70)
 *   --require-phone                écarte les lignes sans téléphone normalisé
 *                                  (avant la déduplication ; défaut : désactivé)
 *   --dry-run / --apply            --dry-run est le défaut ; --apply écrit
 *   --help
 *
 * FILTRE TÉLÉPHONE
 * ----------------
 * Le CRM sert à la prospection téléphonique : une ligne sans téléphone est du
 * bruit. `--require-phone` retire ces lignes AVANT la déduplication (elles ne
 * consomment donc ni place_id, ni téléphone, ni e-mail dans les ensembles de
 * déduplication) et les compte séparément dans le rapport. L'option est
 * désactivée par défaut : sans elle, le script reste un importeur générique.
 *
 * GARANTIES D'ÉCRITURE
 * --------------------
 *   - `--dry-run` ouvre la connexion avec `default_transaction_read_only=on` :
 *     toute tentative d'écriture échouerait côté PostgreSQL.
 *   - `--apply` ouvre UNE transaction, insère par lots, puis COMMIT. Toute
 *     erreur provoque un ROLLBACK complet (aucune ligne partielle).
 *   - `ON CONFLICT DO NOTHING` absorbe les courses avec un autre import ; les
 *     doublons place_id / téléphone / e-mail sont aussi filtrés en mémoire.
 *
 * NORMALISATIONS RÉUTILISÉES (copies fidèles, aucune dépendance TS)
 * -----------------------------------------------------------------
 *   - téléphone / e-mail : server/utils/ownership.ts:378-427
 *   - ville (compactage + alias) : server/services/city.ts:36-91
 *   - règles d'import : server/services/importJobs.ts:120-232
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CSV = path.resolve(
  REPO_ROOT,
  '../../gmaps_leads/leads_pipeline/exports/master_CH.csv',
);
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MIN_PRO_EMAIL_CONFIDENCE = 0.7;
const MAX_BATCH_SIZE = 5_000;

/** Colonnes attendues de l'export master_CH (32). */
const EXPECTED_COLUMNS = [
  'business_id',
  'name',
  'category',
  'country_iso',
  'address',
  'city',
  'postal_code',
  'phone_e164',
  'website',
  'rating',
  'review_count',
  'place_id',
  'detail_url',
  'contact_full_name',
  'contact_role',
  'contact_title',
  'email_pro',
  'email_pro_confidence',
  'email_perso',
  'email_perso_confidence',
  'email_verified',
  'email_best',
  'email_best_type',
  'mobile',
  'phone',
  'linkedin_url',
  'contact_form_url',
  'social_url',
  'confidence',
  'source_urls',
  'base_legale',
  'date_collecte',
];

/** `email_best_type` considérés comme professionnels. */
const PRO_EMAIL_TYPES = new Set(['email_pro', 'email_professionnel', 'email']);

/** Verdicts de vérification qui rendent un e-mail inutilisable. */
const INVALID_EMAIL_VERDICTS = new Set(['invalid', 'invalid_syntax', 'no_mx']);

/**
 * Correspondance champ mappé → colonne `contacts`.
 *
 * Les quatre derniers champs n'existent pas dans le schéma actuel ; ils sont
 * filtrés dynamiquement par `loadContactColumns()`. S'ils sont ajoutés un
 * jour, ils seront persistés sans modifier ce script.
 */
const FIELD_TO_COLUMN = [
  ['businessName', 'business_name'],
  ['contactName', 'contact_name'],
  ['phone', 'phone'],
  ['email', 'email'],
  ['activity', 'activity'],
  ['city', 'city'],
  ['country', 'country'],
  ['googleRating', 'google_rating'],
  ['googleReviews', 'google_reviews'],
  ['hasSite', 'has_site'],
  ['siteUrl', 'site_url'],
  ['siteStatus', 'site_status'],
  ['source', 'source'],
  ['placeId', 'place_id'],
  ['detailUrl', 'detail_url'],
  ['stage', 'stage'],
  ['language', 'language'],
  ['address', 'address'],
  ['postalCode', 'postal_code'],
  ['contactRole', 'contact_role'],
  ['linkedinUrl', 'linkedin_url'],
];

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function usage() {
  console.log(`Usage :
  node scripts/import-prospects.mjs [--dry-run] [options]
  node scripts/import-prospects.mjs --apply --database <url> [options]

Options :
  --file <path>                   CSV source
  --database <url>                PostgreSQL (sinon DATABASE_URL)
  --no-db                         dry-run sans déduplication base
  --limit <n>                     limite aux n premières lignes de données
  --batch-size <n>                lots d'insertion (défaut ${DEFAULT_BATCH_SIZE})
  --min-pro-email-confidence <n>  seuil e-mail pro (défaut ${DEFAULT_MIN_PRO_EMAIL_CONFIDENCE})
  --require-phone                 écarte les lignes sans téléphone normalisé
  --dry-run                       aucune écriture (défaut)
  --apply                         insertion transactionnelle par lots
  --help                          cette aide`);
}

function fatal(message) {
  console.error(`ERREUR : ${message}`);
  process.exit(2);
}

function parseInteger(value, label, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    fatal(`${label} doit être un entier entre ${min} et ${max} (reçu : ${value})`);
  }
  return n;
}

function parseArgs(argv) {
  const options = {
    file: DEFAULT_CSV,
    database: process.env.DATABASE_URL || '',
    noDb: false,
    limit: null,
    batchSize: DEFAULT_BATCH_SIZE,
    minProEmailConfidence: DEFAULT_MIN_PRO_EMAIL_CONFIDENCE,
    requirePhone: false,
    apply: false,
    help: false,
    explicitDryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = (name) => {
      const eq = arg.indexOf('=');
      if (eq !== -1) return arg.slice(eq + 1);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        fatal(`${name} attend une valeur`);
      }
      i += 1;
      return value;
    };

    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dry-run') options.explicitDryRun = true;
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--no-db') options.noDb = true;
    else if (arg === '--require-phone') options.requirePhone = true;
    else if (arg === '--file' || arg.startsWith('--file=')) {
      options.file = path.resolve(takeValue('--file'));
    } else if (arg === '--database' || arg.startsWith('--database=')) {
      options.database = takeValue('--database');
    } else if (arg === '--limit' || arg.startsWith('--limit=')) {
      options.limit = parseInteger(takeValue('--limit'), '--limit', { min: 1 });
    } else if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      options.batchSize = parseInteger(takeValue('--batch-size'), '--batch-size', {
        min: 1,
        max: MAX_BATCH_SIZE,
      });
    } else if (
      arg === '--min-pro-email-confidence' ||
      arg.startsWith('--min-pro-email-confidence=')
    ) {
      const raw = takeValue('--min-pro-email-confidence');
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        fatal(`--min-pro-email-confidence doit être entre 0 et 1 (reçu : ${raw})`);
      }
      options.minProEmailConfidence = n;
    } else {
      fatal(`option inconnue : ${arg}`);
    }
  }

  if (options.apply && options.explicitDryRun) {
    fatal('--apply et --dry-run sont incompatibles');
  }
  if (options.apply && options.noDb) {
    fatal('--apply exige une connexion base : --no-db est interdit');
  }
  if (options.apply && !options.database) {
    fatal('--apply exige --database ou DATABASE_URL');
  }
  return options;
}

// ---------------------------------------------------------------------------
// CSV (RFC 4180, sans dépendance)
// ---------------------------------------------------------------------------

/**
 * Parseur CSV correct : guillemets, guillemets doublés, virgules et retours à
 * la ligne à l'intérieur des champs, fins de ligne LF/CRLF, BOM UTF-8.
 * Retourne un tableau de lignes, chaque ligne étant un tableau de chaînes.
 */
export function parseCsv(text) {
  let input = text;
  if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      if (ch === '\r' && input[i + 1] === '\n') i += 2;
      else i += 1;
      continue;
    }

    field += ch;
    i += 1;
  }

  // Dernière ligne sans fin de ligne. Un simple saut de ligne final ne crée
  // pas de ligne vide : `row` est vide et `field` est vide.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Normalisations — copies fidèles des modules de l'application
// ---------------------------------------------------------------------------

/** Copie de server/utils/ownership.ts:378-381. */
export function phoneDigits(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\D/g, '');
}

/** Copie de server/utils/ownership.ts:398-417 (règles suisses incluses). */
export function normalizePhone(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === '') return null;

  let digits = phoneDigits(text);
  if (digits === '') return null;
  if (digits.startsWith('00')) digits = digits.slice(2);

  // Suisse : 0NN NNN NN NN → +41NNNNNNNNN (9 chiffres après l'indicatif).
  if (digits.length === 10 && digits.startsWith('0') && /[2-9]/.test(digits[1])) {
    return `+41${digits.slice(1)}`;
  }
  // Déjà au format international suisse.
  if (digits.length === 11 && digits.startsWith('41')) {
    return `+${digits}`;
  }
  // International hors Suisse, ou numéro local non reconnu.
  return digits.startsWith('0') ? digits : `+${digits}`;
}

/** Copie de server/utils/ownership.ts:423-427. */
export function normalizeEmail(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  return text === '' ? null : text;
}

/** Copie de server/services/city.ts:36-41. */
export function normalizeCityText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

/** Copie de server/services/city.ts:52-66. */
export function cityAliasKey(value) {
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

/** Copie de server/services/city.ts:84-91. */
export function applyCityAlias(value, aliases) {
  const text = normalizeCityText(value);
  if (!text) return null;
  const key = cityAliasKey(text);
  return (key ? aliases.get(key) : undefined) ?? text;
}

// ---------------------------------------------------------------------------
// Mapping d'une ligne
// ---------------------------------------------------------------------------

const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function clean(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function numberOrNull(value) {
  const text = clean(value);
  if (text === '') return null;
  const parsed = Number(text.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

function integerOrNull(value) {
  const parsed = numberOrNull(value);
  return parsed === null ? null : Math.trunc(parsed);
}

function isEmailLike(value) {
  return typeof value === 'string' && EMAIL_LIKE.test(value);
}

/**
 * Choisit l'e-mail à importer. Ne retourne JAMAIS un e-mail personnel.
 *
 * Règles :
 *   - `email_pro` est prioritaire ;
 *   - sinon `email_best` uniquement si `email_best_type` est professionnel ;
 *   - un verdict `invalid` / `invalid_syntax` / `no_mx` écarte l'e-mail ;
 *   - une confiance absente ou < seuil écarte l'e-mail pro ;
 *   - `email_perso` n'est lu que pour le compteur `hasPerso`.
 */
export function chooseProEmail(row, get, minProEmailConfidence) {
  const pro = clean(get(row, 'email_pro'));
  const best = clean(get(row, 'email_best'));
  const bestType = clean(get(row, 'email_best_type')).toLowerCase();
  const perso = clean(get(row, 'email_perso'));
  const verified = clean(get(row, 'email_verified')).toLowerCase();
  const hasPerso = perso.length > 0 || bestType === 'email_perso';

  let candidate = '';
  let source = null;

  if (pro) {
    candidate = pro;
    source = 'email_pro';
  } else if (best && PRO_EMAIL_TYPES.has(bestType)) {
    candidate = best;
    source = 'email_best';
  }

  if (!candidate) {
    return { email: null, status: hasPerso ? 'perso_only' : 'none', hasPerso, source: null };
  }

  if (INVALID_EMAIL_VERDICTS.has(verified)) {
    return { email: null, status: 'invalid', hasPerso, source };
  }

  const confidence =
    numberOrNull(get(row, 'email_pro_confidence')) ?? numberOrNull(get(row, 'confidence'));
  if (confidence === null || confidence < minProEmailConfidence) {
    return { email: null, status: 'low_confidence', hasPerso, source, confidence };
  }

  const normalized = normalizeEmail(candidate);
  if (!isEmailLike(normalized)) {
    return { email: null, status: 'invalid', hasPerso, source, confidence };
  }

  return { email: normalized, status: 'kept', hasPerso, source, confidence };
}

function makeGetter(headerIndex) {
  return (row, column) => {
    const index = headerIndex.get(column);
    return index === undefined ? '' : row[index];
  };
}

function mapRow(row, line, get, context) {
  const values = row.map(clean).join('');
  if (values === '') return { reject: 'ligne vide' };

  const businessName = clean(get(row, 'name'));
  if (!businessName) return { reject: "nom d'entreprise manquant" };

  const siteUrl = clean(get(row, 'website')) || null;
  const rawCountry = clean(get(row, 'country_iso')).toUpperCase();
  const country = rawCountry === 'FR' || rawCountry === 'DE' ? rawCountry : 'CH';
  const emailInfo = chooseProEmail(row, get, context.minProEmailConfidence);

  // `phone_e164` est le téléphone canonique du commerce (Google Maps). Il est
  // préféré à `phone`, téléphone de canal parfois mal extrait (ex. « 53 (1)
  // 436 100 ») ; `phone` puis `mobile` restent des replis.
  const phone = normalizePhone(
    clean(get(row, 'phone_e164')) ||
      clean(get(row, 'phone')) ||
      clean(get(row, 'mobile')),
  );

  const record = {
    line,
    businessName,
    contactName: clean(get(row, 'contact_full_name')) || null,
    phone,
    phoneDigits: phone ? phoneDigits(phone) : '',
    email: emailInfo.email,
    activity: clean(get(row, 'category')) || null,
    address: clean(get(row, 'address')) || null,
    city: applyCityAlias(get(row, 'city'), context.cityAliases),
    postalCode: clean(get(row, 'postal_code')) || null,
    country,
    googleRating: numberOrNull(get(row, 'rating')),
    googleReviews: integerOrNull(get(row, 'review_count')),
    hasSite: siteUrl ? 'site_fonctionnel' : 'pas_de_site',
    siteUrl,
    siteStatus: siteUrl ? 'site_fonctionnel' : 'pas_de_site',
    source: 'google_maps',
    placeId: clean(get(row, 'place_id')) || null,
    detailUrl: clean(get(row, 'detail_url')) || null,
    contactRole:
      clean(get(row, 'contact_role')) || clean(get(row, 'contact_title')) || null,
    linkedinUrl: clean(get(row, 'linkedin_url')) || null,
    stage: 'identifie',
    language: null,
  };

  return {
    record,
    emailStatus: emailInfo.status,
    hasPerso: emailInfo.hasPerso,
    countryFallback: rawCountry !== '' && !['CH', 'FR', 'DE'].includes(rawCountry),
  };
}

// ---------------------------------------------------------------------------
// Base de données
// ---------------------------------------------------------------------------

async function openDatabase(connectionString, readOnly) {
  const pool = new Pool({
    connectionString,
    max: 1,
    application_name: 'crm-import-prospects',
    // Garantie ceinture + bretelles : en dry-run, PostgreSQL refuse toute
    // écriture même si un bug futur ajoutait un INSERT.
    ...(readOnly ? { options: '-c default_transaction_read_only=on' } : {}),
  });
  const client = await pool.connect();
  return { pool, client };
}

async function loadContactColumns(client) {
  const result = await client.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'contacts'`,
  );
  return new Set(result.rows.map((row) => row.column_name));
}

async function loadCityAliases(client) {
  try {
    const result = await client.query('SELECT alias_key, canonical FROM city_aliases');
    return new Map(result.rows.map((row) => [row.alias_key, row.canonical]));
  } catch (error) {
    // Base antérieure à la migration 0019 : on continue sans alias.
    console.warn(`[db] city_aliases indisponible (${error.message}) — alias ignorés`);
    return new Map();
  }
}

async function loadExistingKeys(client) {
  // Requêtes séquentielles : un seul client pg ne doit pas exécuter plusieurs
  // requêtes en parallèle (déprécié dans pg 8, supprimé dans pg 9).
  // place_id est UNIQUE globalement : les lignes archivées comptent aussi.
  const placeIds = await client.query(
    `SELECT place_id FROM contacts
      WHERE place_id IS NOT NULL AND btrim(place_id) <> ''`,
  );
  // Les index uniques téléphone/e-mail sont partiels (archived_at IS NULL).
  const phones = await client.query(
    `SELECT regexp_replace(phone, '[^0-9]', '', 'g') AS digits
       FROM contacts
      WHERE archived_at IS NULL
        AND phone IS NOT NULL
        AND btrim(phone) <> ''
        AND regexp_replace(phone, '[^0-9]', '', 'g') <> ''`,
  );
  const emails = await client.query(
    `SELECT lower(btrim(email)) AS email
       FROM contacts
      WHERE archived_at IS NULL
        AND email IS NOT NULL
        AND btrim(email) <> ''`,
  );
  const count = await client.query('SELECT count(*)::bigint AS n FROM contacts');

  return {
    placeIds: new Set(placeIds.rows.map((row) => row.place_id)),
    phones: new Set(phones.rows.map((row) => row.digits)),
    emails: new Set(emails.rows.map((row) => row.email)),
    contactsCount: Number(count.rows[0]?.n ?? 0),
  };
}

async function insertBatches(client, candidates, columns, batchSize) {
  const fields = FIELD_TO_COLUMN.filter(([, column]) => columns.has(column));
  if (fields.length === 0) {
    throw new Error('aucune colonne de contacts reconnue pour l’insertion');
  }

  const columnList = fields.map(([, column]) => column).join(', ');
  let inserted = 0;

  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize);
    const params = [];
    const tuples = [];

    for (const record of batch) {
      const placeholders = [];
      for (const [key] of fields) {
        params.push(record[key] ?? null);
        placeholders.push(`$${params.length}`);
      }
      tuples.push(`(${placeholders.join(', ')})`);
    }

    const result = await client.query(
      `INSERT INTO contacts (${columnList})
       VALUES ${tuples.join(', ')}
       ON CONFLICT DO NOTHING
       RETURNING id`,
      params,
    );
    inserted += result.rowCount;
  }

  return inserted;
}

// ---------------------------------------------------------------------------
// Rapport
// ---------------------------------------------------------------------------

const integerFormat = new Intl.NumberFormat('fr-CH');

function n(value) {
  return integerFormat.format(value);
}

function pct(part, total) {
  if (!total) return '0 %';
  return `${((part / total) * 100).toFixed(1)} %`;
}

function printSample(record) {
  return {
    ligne: record.line,
    business_name: record.businessName,
    activity: record.activity,
    address: record.address,
    city: record.city,
    postal_code: record.postalCode,
    country: record.country,
    phone: record.phone,
    site_url: record.siteUrl,
    google_rating: record.googleRating,
    google_reviews: record.googleReviews,
    place_id: record.placeId,
    contact_name: record.contactName,
    contact_role: record.contactRole,
    linkedin_url: record.linkedinUrl,
    email: record.email, // jamais un e-mail personnel
    source: record.source,
    language: record.language,
    has_site: record.hasSite,
    site_status: record.siteStatus,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const dryRun = !options.apply;
  const [text, stat] = await Promise.all([
    fs.readFile(options.file, 'utf8'),
    fs.stat(options.file),
  ]);

  const rows = parseCsv(text);
  if (rows.length === 0) fatal(`fichier vide : ${options.file}`);

  const header = rows[0].map((value) => clean(value));
  const headerIndex = new Map();
  header.forEach((column, index) => {
    if (!headerIndex.has(column)) headerIndex.set(column, index);
  });

  if (!headerIndex.has('name')) {
    fatal(`colonne obligatoire "name" absente de ${options.file}`);
  }

  const missingColumns = EXPECTED_COLUMNS.filter((column) => !headerIndex.has(column));
  const dataRows = rows
    .slice(1)
    .map((row, index) => ({ row, line: index + 2 }))
    .filter(({ row }) => !(row.length === 1 && clean(row[0]) === ''));

  const selectedRows = options.limit ? dataRows.slice(0, options.limit) : dataRows;
  const get = makeGetter(headerIndex);

  // Connexion DB AVANT le mapping : elle fournit les alias de villes et les
  // clés existantes. En dry-run elle est strictement read-only.
  let db = null;
  let contactColumns = new Set();
  let cityAliases = new Map();
  let existing = { placeIds: new Set(), phones: new Set(), emails: new Set(), contactsCount: 0 };
  let dbSkipped = false;

  if (options.noDb) {
    dbSkipped = true;
  } else if (options.database) {
    try {
      db = await openDatabase(options.database, dryRun);
      contactColumns = await loadContactColumns(db.client);
      cityAliases = await loadCityAliases(db.client);
      existing = await loadExistingKeys(db.client);
    } catch (error) {
      if (db) {
        db.client.release();
        await db.pool.end().catch(() => {});
      }
      fatal(`connexion/base PostgreSQL impossible : ${error.message}`);
    }
  } else {
    dbSkipped = true;
    console.warn('[db] DATABASE_URL absent — déduplication base ignorée (dry-run).');
  }

  const stats = {
    rowsRead: selectedRows.length,
    rowsInFile: dataRows.length,
    truncated: options.limit !== null && options.limit < dataRows.length,
    malformed: 0,
    valid: 0,
    rejects: new Map(),
    fileDuplicates: { place_id: 0, phone: 0, email: 0, total: 0, multi: 0 },
    dbDuplicates: { place_id: 0, phone: 0, email: 0, total: 0 },
    countryFallbacks: 0,
    proPresent: 0,
    proKept: 0,
    proLowConfidence: 0,
    proInvalid: 0,
    persoPresent: 0,
    persoOnly: 0,
    noUsableEmail: 0,
    candidatesWithEmail: 0,
    withoutPlaceId: 0,
    withoutPhone: 0,
    withoutEmail: 0,
    filteredWithoutPhone: 0,
  };

  const candidates = [];
  const filePlaceIds = new Set();
  const filePhones = new Set();
  const fileEmails = new Set();

  for (const { row, line } of selectedRows) {
    if (row.length !== header.length) {
      stats.malformed += 1;
      stats.rejects.set('nombre de colonnes incohérent', (stats.rejects.get('nombre de colonnes incohérent') ?? 0) + 1);
      continue;
    }

    const mapped = mapRow(row, line, get, {
      minProEmailConfidence: options.minProEmailConfidence,
      cityAliases,
    });

    if (mapped.reject) {
      stats.rejects.set(mapped.reject, (stats.rejects.get(mapped.reject) ?? 0) + 1);
      continue;
    }

    stats.valid += 1;
    const { record } = mapped;

    if (mapped.countryFallback) stats.countryFallbacks += 1;

    // Statistiques e-mail (jamais de valeur personnelle affichée).
    if (clean(get(row, 'email_pro'))) stats.proPresent += 1;
    if (mapped.hasPerso) stats.persoPresent += 1;
    if (mapped.emailStatus === 'kept') stats.proKept += 1;
    else if (mapped.emailStatus === 'low_confidence') stats.proLowConfidence += 1;
    else if (mapped.emailStatus === 'invalid') stats.proInvalid += 1;
    else if (mapped.emailStatus === 'perso_only') stats.persoOnly += 1;
    if (!record.email) stats.noUsableEmail += 1;

    if (!record.placeId) stats.withoutPlaceId += 1;
    if (!record.phone) stats.withoutPhone += 1;
    if (!record.email) stats.withoutEmail += 1;

    // Filtre téléphone AVANT la déduplication : une ligne sans téléphone ne
    // doit pas réserver un place_id / téléphone / e-mail au détriment d'une
    // ligne exploitable pour la prospection.
    if (options.requirePhone && !record.phone) {
      stats.filteredWithoutPhone += 1;
      continue;
    }

    // --- Doublons DANS le fichier (place_id > téléphone > e-mail) ---
    const fileReasons = [];
    if (record.placeId && filePlaceIds.has(record.placeId)) fileReasons.push('place_id');
    if (record.phoneDigits && filePhones.has(record.phoneDigits)) fileReasons.push('phone');
    if (record.email && fileEmails.has(record.email)) fileReasons.push('email');

    if (fileReasons.length > 0) {
      stats.fileDuplicates[fileReasons[0]] += 1;
      stats.fileDuplicates.total += 1;
      if (fileReasons.length > 1) stats.fileDuplicates.multi += 1;
      continue;
    }

    // --- Doublons contre la BASE ---
    const dbReason =
      record.placeId && existing.placeIds.has(record.placeId)
        ? 'place_id'
        : record.phoneDigits && existing.phones.has(record.phoneDigits)
          ? 'phone'
          : record.email && existing.emails.has(record.email)
            ? 'email'
            : null;

    if (dbReason) {
      stats.dbDuplicates[dbReason] += 1;
      stats.dbDuplicates.total += 1;
      continue;
    }

    if (record.placeId) filePlaceIds.add(record.placeId);
    if (record.phoneDigits) filePhones.add(record.phoneDigits);
    if (record.email) fileEmails.add(record.email);
    if (record.email) stats.candidatesWithEmail += 1;
    candidates.push(record);
  }

  const rejectsTotal = [...stats.rejects.values()].reduce((sum, value) => sum + value, 0);
  const availableColumns = db ? contactColumns : new Set(FIELD_TO_COLUMN.map(([, c]) => c));
  const missingDestinations = FIELD_TO_COLUMN.filter(([, column]) => !availableColumns.has(column)).map(
    ([, column]) => column,
  );

  // --- Rapport ---
  console.log('=== Import prospects master_CH → contacts ===');
  console.log(`Mode                : ${dryRun ? 'DRY-RUN (aucune écriture)' : 'APPLY (transaction unique)'}`);
  console.log(`Filtre téléphone    : ${options.requirePhone ? 'actif (--require-phone)' : 'inactif'}`);
  console.log(`Fichier             : ${options.file}`);
  console.log(`Taille              : ${(stat.size / 1024 / 1024).toFixed(1)} Mio`);
  console.log(`Colonnes CSV        : ${header.length} (manquantes : ${missingColumns.length ? missingColumns.join(', ') : 'aucune'})`);
  if (missingColumns.length > 0) {
    console.log(`  ⚠ colonnes attendues absentes, traitées comme vides : ${missingColumns.join(', ')}`);
  }
  console.log(
    `Base                : ${
      dbSkipped
        ? 'non connectée (déduplication base ignorée)'
        : `connectée — ${n(existing.contactsCount)} contact(s) existant(s), ${n(cityAliases.size)} alias de ville`
    }`,
  );
  console.log(`Colonnes contacts   : ${db ? [...contactColumns].length : 'non vérifiées'} disponibles`);
  if (missingDestinations.length > 0) {
    console.log(
      `  ⚠ sans colonne destination (non persistées) : ${missingDestinations.join(', ')}`,
    );
  }
  console.log('');
  console.log(`Lignes de données   : ${n(stats.rowsInFile)} dans le fichier`);
  if (stats.truncated) {
    console.log(`  (limité à ${n(options.limit)} lignes par --limit)`);
  }
  console.log(`Lignes lues         : ${n(stats.rowsRead)}`);
  console.log(`Valides             : ${n(stats.valid)}`);
  console.log(`Rejetées            : ${n(rejectsTotal)}${stats.malformed ? ` (dont ${n(stats.malformed)} colonnes incohérentes)` : ''}`);
  if (stats.rejects.size > 0) {
    for (const [reason, count] of [...stats.rejects.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  - ${reason} : ${n(count)}`);
    }
  }
  console.log(
    `Doublons fichier    : ${n(stats.fileDuplicates.total)} ` +
      `(place_id ${n(stats.fileDuplicates.place_id)}, téléphone ${n(stats.fileDuplicates.phone)}, e-mail ${n(stats.fileDuplicates.email)}` +
      `${stats.fileDuplicates.multi ? `, ${n(stats.fileDuplicates.multi)} multi-critères` : ''})`,
  );
  console.log(
    `Doublons base       : ${n(stats.dbDuplicates.total)} ` +
      `(place_id ${n(stats.dbDuplicates.place_id)}, téléphone ${n(stats.dbDuplicates.phone)}, e-mail ${n(stats.dbDuplicates.email)})`,
  );
  console.log('');
  console.log(`E-mails pro présents : ${n(stats.proPresent)}`);
  console.log(
    `  retenus par la règle : ${n(stats.proKept)} (confiance >= ${options.minProEmailConfidence.toFixed(2)})`,
  );
  console.log(`  dans les candidats uniques : ${n(stats.candidatesWithEmail)}`);
  console.log(`  écartés confiance  : ${n(stats.proLowConfidence)}`);
  console.log(`  écartés invalides  : ${n(stats.proInvalid)}`);
  console.log(`E-mails perso présents (jamais importés) : ${n(stats.persoPresent)}`);
  console.log(`  lignes perso seules (aucun pro) : ${n(stats.persoOnly)}`);
  console.log(`Lignes sans e-mail exploitable : ${n(stats.noUsableEmail)} (${pct(stats.noUsableEmail, stats.valid)})`);
  console.log('');
  console.log(`Sans place_id       : ${n(stats.withoutPlaceId)}`);
  console.log(`Sans téléphone      : ${n(stats.withoutPhone)}`);
  if (options.requirePhone) {
    console.log(`  exclues par --require-phone : ${n(stats.filteredWithoutPhone)}`);
  }
  console.log(`Sans e-mail         : ${n(stats.withoutEmail)}`);
  console.log(`Pays non CH/FR/DE repliés sur CH : ${n(stats.countryFallbacks)}`);
  console.log('');
  console.log(`${dryRun ? 'Candidats à insérer' : 'Candidats'} : ${n(candidates.length)}`);

  // --- Échantillon : 3 premiers puis 2 avec e-mail pro conservé ---
  const samples = [];
  for (const record of candidates) {
    if (samples.length >= 3) break;
    samples.push(record);
  }
  for (const record of candidates) {
    if (samples.length >= 5) break;
    if (record.email && !samples.includes(record)) samples.push(record);
  }
  for (const record of candidates) {
    if (samples.length >= 5) break;
    if (!samples.includes(record)) samples.push(record);
  }

  console.log('');
  console.log(`Échantillon (${samples.length} lignes mappées, aucun e-mail personnel) :`);
  console.log(JSON.stringify(samples.map(printSample), null, 2));

  // --- Écriture ---
  if (dryRun) {
    console.log('');
    console.log('DRY-RUN terminé : aucune ligne écrite, aucune transaction ouverte.');
    if (db) {
      await db.client.release();
      await db.pool.end();
    }
    return;
  }

  // --apply : une seule transaction, lots, ROLLBACK sur toute erreur.
  let inserted = 0;
  try {
    await db.client.query('BEGIN');
    inserted = await insertBatches(db.client, candidates, contactColumns, options.batchSize);
    await db.client.query('COMMIT');
  } catch (error) {
    await db.client.query('ROLLBACK').catch(() => {});
    console.error(`ERREUR pendant l'insertion — ROLLBACK complet : ${error.message}`);
    await db.client.release();
    await db.pool.end();
    process.exit(1);
  }

  const after = await db.client.query('SELECT count(*)::bigint AS n FROM contacts');
  console.log('');
  console.log(`Insérés             : ${n(inserted)}`);
  console.log(`Non insérés (course) : ${n(candidates.length - inserted)}`);
  console.log(`Contacts en base    : ${n(Number(after.rows[0]?.n ?? 0))}`);
  console.log('APPLY terminé : transaction commitée.');

  await db.client.release();
  await db.pool.end();
}

// Garde d'exécution : les fonctions exportées (parseCsv, normalisations…)
// restent importables depuis un test sans lancer le CLI.
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error) => {
    console.error(`ERREUR : ${error instanceof Error ? error.stack : String(error)}`);
    process.exit(1);
  });
}
