import fs from 'node:fs';
import * as XLSX from 'xlsx';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  contacts,
  importJobs,
  type ImportJob,
  type ImportJobRowError,
  type ImportJobStatus,
} from '../db/schema.js';
import { emitEvent, notify } from '../utils/events.js';
import { normalizeEmail, normalizePhone } from '../utils/ownership.js';
import {
  applyCityAlias,
  canonicalizeCity,
  loadCityAliasMap,
  type CityAliasMap,
} from './city.js';

/**
 * IMPORT ASYNCHRONE — service (P4.1)
 *
 * L'import Excel historique (`POST /api/import/excel`) tenait la requête HTTP
 * ouverte et insérait jusqu'à 20 000 lignes dans UNE transaction : un fichier
 * un peu gros bloquait le client et un redémarrage perdait tout. Ce service
 * découple le travail :
 *   - la route crée un `import_job` et répond 202 ;
 *   - le worker réclame le job, traite des LOTS DE 250 lignes, et persiste le
 *     curseur `processed_rows` DANS LA MÊME TRANSACTION que les insertions ;
 *   - un redémarrage reprend exactement après le dernier lot committé ;
 *   - l'annulation est vérifiée avant chaque lot (et verrouillée pendant le lot).
 *
 * RÈGLES DE COMPTAGE (identiques à l'import historique) :
 *   - ligne sans nom d'entreprise → `skipped` + erreur « nom d'entreprise manquant » ;
 *   - conflit d'unicité (`phone`/`email` normalisés, `place_id`) →
 *     `skipped` + erreur « doublon » : ce n'est PAS un échec de job ;
 *   - erreur d'insertion d'une ligne → `skipped` + erreur « erreur d'insertion » ;
 *   - une ligne fautive n'interrompt jamais le lot ni le job.
 *
 * CONFIDENTIALITÉ : `file_path` reste interne ; `error` est un message court et
 * ne contient ni contenu de fichier ni PII. Les erreurs stockées se limitent à
 * `{line, businessName, reason}` (100 max, `error_count` garde le total).
 */

export const IMPORT_CHUNK_SIZE = 250;
export const MAX_IMPORT_ROWS = 20_000;
export const MAX_STORED_IMPORT_ERRORS = 100;
export const MAX_IMPORT_ERROR_LENGTH = 500;
/** Un job `running` plus vieux que 10 min est considéré comme interrompu. */
export const STALE_IMPORT_JOB_MS = 10 * 60_000;

/** Champs d'un prospect issus d'une ligne Excel/CSV. */
export interface MappedImportContact {
  businessName: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  activity: string | null;
  city: string | null;
  country: string;
  googleRating: number | null;
  googleReviews: number | null;
  hasSite: string;
  siteUrl: string | null;
  siteStatus: string;
}

/** Champs sûrs exposés par l'API : jamais `file_path`. */
export interface ImportJobDto {
  id: number;
  userId: number | null;
  filename: string;
  status: ImportJobStatus;
  totalRows: number;
  processedRows: number;
  imported: number;
  skipped: number;
  errorCount: number;
  errorsTruncated: boolean;
  error: string | null;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  errors?: ImportJobRowError[];
}

export interface CreateImportJobInput {
  userId: number | null;
  filename: string;
  filePath: string;
  mapping?: Record<string, string>;
  totalRows: number;
}

export type CancelImportJobResult =
  | { outcome: 'cancelled'; job: ImportJob }
  | { outcome: 'not_found' }
  | { outcome: 'conflict'; job: ImportJob };

export interface RecoveredImportJobs {
  requeued: number;
  failed: number;
}

/** Erreur métier dont le message est sûr à persister (pas de PII). */
export class ImportJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportJobError';
  }
}

// ---------------------------------------------------------------------------
// Extraction réutilisable (legacy /excel ET worker asynchrone)
// ---------------------------------------------------------------------------

/** Conversion historique : undefined/null → '', tout le reste → texte trimé. */
export function safeImportString(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

/** Premier champ « truthy » parmi les clés, comme les `||` de l'import historique. */
function firstValue(row: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value) return value;
  }
  return undefined;
}

/**
 * Mappe une ligne du fichier vers les colonnes `contacts`.
 *
 * Les fallbacks FR/EN et les normalisations téléphone/e-mail sont IDENTIQUES
 * à l'import historique : base unique, même déduplication.
 */
export function mapExcelRow(
  row: Record<string, unknown>,
  mapping: Record<string, string> = {},
): MappedImportContact {
  const businessName = safeImportString(
    firstValue(row, [
      mapping.businessName || 'business_name',
      mapping.businessName || 'Nom du commerce',
      'business_name',
      'Nom du commerce',
    ]),
  );

  return {
    businessName,
    contactName:
      safeImportString(
        firstValue(row, [
          mapping.contactName || 'contact_name',
          mapping.contactName || 'Nom du contact',
          'contact_name',
          'Nom du contact',
        ]),
      ) || null,
    phone: normalizePhone(
      safeImportString(
        firstValue(row, [
          mapping.phone || 'phone',
          mapping.phone || 'Téléphone',
          'phone',
          'Téléphone',
        ]),
      ),
    ),
    email: normalizeEmail(
      safeImportString(firstValue(row, [mapping.email || 'email', 'email'])),
    ),
    activity:
      safeImportString(
        firstValue(row, [
          mapping.activity || 'activity',
          mapping.activity || 'Métier',
          'activity',
          'Métier',
        ]),
      ) || null,
    city:
      safeImportString(
        firstValue(row, [mapping.city || 'city', mapping.city || 'Ville', 'city', 'Ville']),
      ) || null,
    country: (() => {
      const raw = safeImportString(
        firstValue(row, [mapping.country || 'country', mapping.country || 'Pays', 'country', 'Pays']),
      )?.toUpperCase();
      return raw === 'FR' || raw === 'DE' ? raw : 'CH';
    })(),
    googleRating: row[mapping.googleRating || 'google_rating']
      ? Number(row[mapping.googleRating || 'google_rating'])
      : null,
    googleReviews: row[mapping.googleReviews || 'google_reviews']
      ? Number(row[mapping.googleReviews || 'google_reviews'])
      : null,
    hasSite:
      safeImportString(
        firstValue(row, [
          mapping.hasSite || 'has_site',
          mapping.hasSite || 'has_site',
          'has_site',
        ]),
      ) || 'pas_de_site',
    siteUrl:
      safeImportString(firstValue(row, [mapping.siteUrl || 'site_url', 'site_url'])) || null,
    siteStatus:
      safeImportString(
        firstValue(row, [mapping.siteStatus || 'site_status', 'site_status']),
      ) || 'pas_de_site',
  };
}

/** Lit la PREMIÈRE feuille du classeur (xlsx/xls/csv) comme l'import historique. */
export function parseImportFile(filePath: string): Record<string, unknown>[] {
  const workbook = XLSX.readFile(filePath);
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return [];
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet);
}

/**
 * Insère un prospect mappé. Retourne `false` quand l'insertion est absorbée
 * par un conflit d'unicité (doublon), sans lever.
 *
 * `tx` est volontairement structurel (`any`) : le service tourne aussi bien sur
 * le client node-postgres de production que sur le client PGlite des tests.
 */
export async function insertMappedContact(
  tx: any,
  mapped: MappedImportContact,
  userId: number | null,
  /** Chargé une fois par lot pour éviter une requête par ligne. */
  cityAliases?: CityAliasMap,
): Promise<boolean> {
  const city = cityAliases
    ? applyCityAlias(mapped.city, cityAliases)
    : await canonicalizeCity(mapped.city, tx);
  const inserted = await tx
    .insert(contacts)
    .values({
      businessName: mapped.businessName,
      contactName: mapped.contactName,
      phone: mapped.phone,
      email: mapped.email,
      activity: mapped.activity,
      city,
      country: mapped.country ?? 'CH',
      googleRating: mapped.googleRating,
      googleReviews: mapped.googleReviews,
      hasSite: mapped.hasSite,
      siteUrl: mapped.siteUrl,
      siteStatus: mapped.siteStatus,
      source: 'import_excel',
      stage: 'identifie',
      assignedTo: userId,
    })
    .onConflictDoNothing()
    .returning({ id: contacts.id });

  return inserted.length > 0;
}

// ---------------------------------------------------------------------------
// Jobs : lecture/écriture
// ---------------------------------------------------------------------------

function clampLimit(limit: number | undefined): number {
  const requested = Number(limit ?? 20);
  if (!Number.isFinite(requested)) return 20;
  return Math.min(100, Math.max(1, Math.trunc(requested)));
}

export async function createImportJob(input: CreateImportJobInput): Promise<ImportJob> {
  const [job] = await db
    .insert(importJobs)
    .values({
      userId: input.userId,
      filename: input.filename,
      filePath: input.filePath,
      mapping: input.mapping ?? {},
      totalRows: input.totalRows,
      status: 'queued',
      updatedAt: new Date(),
    })
    .returning();
  return job;
}

export async function listImportJobs(limit = 20): Promise<ImportJob[]> {
  return db
    .select()
    .from(importJobs)
    .orderBy(desc(importJobs.createdAt), desc(importJobs.id))
    .limit(clampLimit(limit));
}

export async function getImportJob(id: number): Promise<ImportJob | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const [job] = await db.select().from(importJobs).where(eq(importJobs.id, id)).limit(1);
  return job ?? null;
}

/** Supprime le fichier source dès que le job est terminal (minimisation PII). */
async function removeImportFile(filePath: string | null | undefined): Promise<void> {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // Fichier déjà absent ou disque indisponible : le job reste terminal.
  }
}

/** Annule un job queued/running ; 409 côté route si déjà terminal. */
export async function cancelImportJob(id: number): Promise<CancelImportJobResult> {
  const now = new Date();
  const [updated] = await db
    .update(importJobs)
    .set({ status: 'cancelled', finishedAt: now, updatedAt: now })
    .where(and(eq(importJobs.id, id), inArray(importJobs.status, ['queued', 'running'])))
    .returning();

  if (updated) {
    await removeImportFile(updated.filePath);
    return { outcome: 'cancelled', job: updated };
  }

  const existing = await getImportJob(id);
  if (!existing) return { outcome: 'not_found' };
  return { outcome: 'conflict', job: existing };
}

/**
 * Réclame le prochain job en attente.
 *
 * `FOR UPDATE SKIP LOCKED` rend le claim sûr même avec plusieurs instances :
 * la seconde saute la ligne déjà verrouillée. `attempts` est incrémenté ici,
 * une seule fois par prise en charge.
 */
export async function claimNextImportJob(): Promise<ImportJob | null> {
  return db.transaction(async (tx: any) => {
    const [next] = await tx
      .select()
      .from(importJobs)
      .where(eq(importJobs.status, 'queued'))
      .orderBy(asc(importJobs.createdAt), asc(importJobs.id))
      .limit(1)
      .for('update', { skipLocked: true });

    if (!next) return null;

    const [claimed] = await tx
      .update(importJobs)
      .set({
        status: 'running',
        attempts: sql`${importJobs.attempts} + 1`,
        startedAt: sql`coalesce(${importJobs.startedAt}, now())`,
        updatedAt: new Date(),
      })
      .where(eq(importJobs.id, next.id))
      .returning();

    return claimed ?? null;
  });
}

/** Marque un job queued comme running (appel direct/tests). Idempotent. */
async function markImportJobRunning(job: ImportJob): Promise<ImportJob> {
  const [row] = await db
    .update(importJobs)
    .set({
      status: 'running',
      attempts: sql`${importJobs.attempts} + 1`,
      startedAt: sql`coalesce(${importJobs.startedAt}, now())`,
      updatedAt: new Date(),
    })
    .where(and(eq(importJobs.id, job.id), eq(importJobs.status, 'queued')))
    .returning();

  if (row) return row;
  return (await getImportJob(job.id)) ?? job;
}

// ---------------------------------------------------------------------------
// Progression, erreurs, finalisation
// ---------------------------------------------------------------------------

function appendStoredError(
  list: ImportJobRowError[],
  error: ImportJobRowError,
): { list: ImportJobRowError[]; truncated: boolean } {
  if (list.length < MAX_STORED_IMPORT_ERRORS) {
    return { list: [...list, error], truncated: false };
  }
  return { list, truncated: true };
}

/** Message d'échec sûr : liste blanche, 500 caractères max, jamais de PII. */
export function safeImportErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : '';
  const allowed = [
    "Fichier d'import introuvable",
    'Le fichier est vide',
    'Fichier trop volumineux (max 20 000 lignes)',
    'Erreur de lecture du fichier',
  ];
  if (allowed.includes(raw)) return raw;
  return "Erreur lors du traitement de l'import";
}

async function finalizeImportJob(
  id: number,
  status: Extract<ImportJobStatus, 'completed' | 'failed' | 'cancelled'>,
  values: { error?: string | null; totalRows?: number } = {},
): Promise<ImportJob | null> {
  const now = new Date();
  const [row] = await db
    .update(importJobs)
    .set({
      status,
      error: status === 'completed' || status === 'cancelled' ? (values.error ?? null) : values.error,
      finishedAt: now,
      updatedAt: now,
      ...(values.totalRows === undefined ? {} : { totalRows: values.totalRows }),
    })
    .where(and(eq(importJobs.id, id), inArray(importJobs.status, ['queued', 'running'])))
    .returning();
  if (row) await removeImportFile(row.filePath);
  return row ?? null;
}

async function announceImportFinished(job: ImportJob): Promise<void> {
  const userId = job.userId;
  const counts = {
    total: job.totalRows,
    imported: job.imported,
    skipped: job.skipped,
    errors: job.errorCount,
  };

  if (job.status === 'completed') {
    await emitEvent({
      kind: 'import.completed',
      summary: `Import terminé : ${job.imported} importés, ${job.skipped} ignorés`,
      payload: { ...counts, mode: 'async', jobId: job.id },
      actor: userId ? { userId } : null,
      visibleUserIds: userId ? [userId] : [],
    });
    if (userId) {
      await notify({
        userId,
        kind: 'import.completed',
        title: 'Import terminé',
        body: `${job.imported} prospect(s) importé(s), ${job.skipped} ignoré(s) sur ${job.totalRows} ligne(s).`,
        link: '/import',
        dedupeKey: `import-job:${job.id}:completed`,
      });
    }
    return;
  }

  if (job.status === 'failed') {
    await emitEvent({
      kind: 'import.failed',
      summary: "Import en échec",
      payload: { ...counts, mode: 'async', jobId: job.id },
      actor: userId ? { userId } : null,
      visibleUserIds: userId ? [userId] : [],
    });
    if (userId) {
      await notify({
        userId,
        kind: 'import.failed',
        title: 'Import en échec',
        body: job.error ?? "Le fichier n'a pas pu être importé.",
        link: '/import',
        severity: 'warn',
        dedupeKey: `import-job:${job.id}:failed`,
      });
    }
  }
}

async function failImportJob(id: number, error: unknown): Promise<ImportJob | null> {
  const message = safeImportErrorMessage(error);
  const row = await finalizeImportJob(id, 'failed', { error: message });
  if (row) await announceImportFinished(row);
  return row;
}

// ---------------------------------------------------------------------------
// Traitement d'un job
// ---------------------------------------------------------------------------

export interface ProcessImportJobOptions {
  /** Surcharge de la taille de lot (tests) ; 250 par défaut. */
  chunkSize?: number;
  /** Appelé APRÈS le commit de chaque lot (tests, instrumentation). */
  onChunkProcessed?: (job: ImportJob) => void | Promise<void>;
}

/**
 * Traite un job par lots de 250 lignes, une transaction par lot.
 *
 * Reprise : on repart de `processed_rows`, pas de zéro. Les compteurs et le
 * curseur sont écrits dans la transaction des insertions : un crash ne peut
 * pas laisser un lot à moitié compté.
 *
 * Ne lève pas : toute erreur non liée à une ligne marque le job `failed` et
 * retourne la ligne finale (le worker ne doit jamais mourir).
 */
export async function processImportJob(
  job: ImportJob,
  options: ProcessImportJobOptions = {},
): Promise<ImportJob> {
  const chunkSize = Math.max(1, Math.trunc(options.chunkSize ?? IMPORT_CHUNK_SIZE));

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    return job;
  }

  let current = job;
  if (current.status === 'queued') {
    current = await markImportJobRunning(current);
  }
  if (current.status === 'cancelled') return current;

  try {
    if (!fs.existsSync(current.filePath)) {
      throw new ImportJobError("Fichier d'import introuvable");
    }

    const rows = parseImportFile(current.filePath);
    if (rows.length === 0) {
      throw new ImportJobError('Le fichier est vide');
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      throw new ImportJobError('Fichier trop volumineux (max 20 000 lignes)');
    }

    const totalRows = rows.length;
    // D14 — une seule lecture d'alias pour tout le job (les lots suivants
    // gardent la même table ; un alias ajouté entre deux lots s'appliquera au
    // redémarrage suivant, pas au milieu d'un job).
    const cityAliases = await loadCityAliasMap();
    let processed = Math.min(Math.max(0, current.processedRows), totalRows);
    let imported = current.imported;
    let skipped = current.skipped;
    let errorCount = current.errorCount;
    let storedErrors = Array.isArray(current.errors) ? [...current.errors] : [];
    let truncated = current.errorsTruncated;

    // Le fichier fait foi pour le total (un job repris garde le même fichier).
    if (current.totalRows !== totalRows) {
      await db
        .update(importJobs)
        .set({ totalRows, updatedAt: new Date() })
        .where(eq(importJobs.id, current.id));
      current = { ...current, totalRows };
    }

    while (processed < totalRows) {
      // Annulation vérifiée AVANT chaque lot : le job s'arrête proprement.
      const live = await getImportJob(current.id);
      if (!live) return current;
      if (live.status === 'cancelled') {
        return live;
      }

      const end = Math.min(processed + chunkSize, totalRows);
      const offset = processed;
      const chunk = rows.slice(offset, end);
      const chunkErrors: ImportJobRowError[] = [];
      let chunkImported = 0;
      let chunkSkipped = 0;
      let cancelledDuringChunk = false;

      let updatedJob: ImportJob | null = null;
      await db.transaction(async (tx: any) => {
        // Verrou de la ligne de job pendant le lot : une annulation concurrente
        // attend le commit du lot courant puis sera vue au tour suivant.
        const [locked] = await tx
          .select({ status: importJobs.status })
          .from(importJobs)
          .where(eq(importJobs.id, current.id))
          .for('update');

        if (!locked || locked.status === 'cancelled') {
          cancelledDuringChunk = true;
          return;
        }

        for (let i = 0; i < chunk.length; i += 1) {
          const line = offset + i + 1;
          const mapped = mapExcelRow(chunk[i], current.mapping ?? {});

          if (!mapped.businessName) {
            chunkSkipped += 1;
            chunkErrors.push({ line, businessName: '', reason: "nom d'entreprise manquant" });
            continue;
          }

          try {
            const inserted = await insertMappedContact(tx, mapped, current.userId, cityAliases);
            if (!inserted) {
              chunkSkipped += 1;
              chunkErrors.push({ line, businessName: mapped.businessName, reason: 'doublon' });
            } else {
              chunkImported += 1;
            }
          } catch {
            // Le message SQL peut contenir la valeur dupliquée (PII) : on ne
            // stocke JAMAIS l'erreur brute, seulement un motif générique.
            chunkSkipped += 1;
            chunkErrors.push({
              line,
              businessName: mapped.businessName,
              reason: "erreur d'insertion",
            });
          }
        }

        for (const entry of chunkErrors) {
          const appended = appendStoredError(storedErrors, entry);
          storedErrors = appended.list;
          if (appended.truncated) truncated = true;
        }
        errorCount += chunkErrors.length;
        imported += chunkImported;
        skipped += chunkSkipped;

        [updatedJob] = await tx
          .update(importJobs)
          .set({
            processedRows: end,
            imported,
            skipped,
            errorCount,
            errors: storedErrors,
            errorsTruncated: truncated,
            updatedAt: new Date(),
          })
          .where(eq(importJobs.id, current.id))
          .returning();
      });

      if (cancelledDuringChunk) {
        const cancelled = await finalizeImportJob(current.id, 'cancelled');
        return cancelled ?? (await getImportJob(current.id)) ?? current;
      }

      if (updatedJob) current = updatedJob;
      processed = end;

      if (options.onChunkProcessed) await options.onChunkProcessed(current);
    }

    // Dernière vérification : une annulation reçue juste après le dernier lot
    // doit rester une annulation, pas un succès.
    const live = await getImportJob(current.id);
    if (live?.status === 'cancelled') return live;

    const completed = await finalizeImportJob(current.id, 'completed', { totalRows });
    const finalJob = completed ?? (await getImportJob(current.id)) ?? current;
    if (finalJob.status === 'completed') await announceImportFinished(finalJob);
    return finalJob;
  } catch (error) {
    console.error('[import] job en échec:', error instanceof Error ? error.message : error);
    const failed = await failImportJob(current.id, error);
    return failed ?? (await getImportJob(current.id)) ?? current;
  }
}

// ---------------------------------------------------------------------------
// Reprise après redémarrage
// ---------------------------------------------------------------------------

/**
 * Remet en file les jobs `running` interrompus (processus tué, redémarrage).
 *
 * - `queued` : laissés tels quels (ils n'ont jamais commencé) ;
 * - `running` + fichier présent : repassent `queued`, `attempts` conservé,
 *   message « reprise après redémarrage » ;
 * - `running` + fichier absent : `failed` immédiat (aucune reprise possible).
 *
 * L'âge se mesure sur `started_at` (ou `updated_at` si absent) : un job qui
 * tourne vraiment n'est pas volé sous les pieds du worker avant 10 minutes.
 */
export async function recoverStaleImportJobs(
  now: Date = new Date(),
): Promise<RecoveredImportJobs> {
  const cutoff = new Date(now.getTime() - STALE_IMPORT_JOB_MS);
  const stale = await db
    .select()
    .from(importJobs)
    .where(
      and(
        eq(importJobs.status, 'running'),
        or(
          lt(importJobs.startedAt, cutoff),
          and(isNull(importJobs.startedAt), lt(importJobs.updatedAt, cutoff)),
        ),
      ),
    );

  let requeued = 0;
  let failed = 0;

  for (const job of stale) {
    if (!fs.existsSync(job.filePath)) {
      const row = await failImportJob(job.id, new ImportJobError("Fichier d'import introuvable"));
      if (row?.status === 'failed') failed += 1;
      continue;
    }

    const [row] = await db
      .update(importJobs)
      .set({
        status: 'queued',
        error: 'reprise après redémarrage',
        finishedAt: null,
        updatedAt: now,
      })
      .where(and(eq(importJobs.id, job.id), eq(importJobs.status, 'running')))
      .returning();
    if (row) requeued += 1;
  }

  return { requeued, failed };
}

// ---------------------------------------------------------------------------
// DTO & CSV (jamais de file_path dans une réponse)
// ---------------------------------------------------------------------------

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export function toImportJobDto(
  job: ImportJob,
  options: { includeErrors?: boolean } = {},
): ImportJobDto {
  const dto: ImportJobDto = {
    id: job.id,
    userId: job.userId,
    filename: job.filename,
    status: job.status as ImportJobStatus,
    totalRows: job.totalRows,
    processedRows: job.processedRows,
    imported: job.imported,
    skipped: job.skipped,
    errorCount: job.errorCount,
    errorsTruncated: job.errorsTruncated,
    error: job.error,
    attempts: job.attempts,
    startedAt: iso(job.startedAt),
    finishedAt: iso(job.finishedAt),
    createdAt: iso(job.createdAt),
    updatedAt: iso(job.updatedAt),
  };
  if (options.includeErrors) dto.errors = job.errors ?? [];
  return dto;
}

/** Échappe un champ CSV et neutralise les formules (injection tableur). */
export function csvCell(value: unknown): string {
  let text = value === undefined || value === null ? '' : String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Contenu du rapport d'erreurs : `ligne,entreprise,motif`. */
export function buildImportErrorsCsv(errors: ImportJobRowError[]): string {
  const header = 'ligne,entreprise,motif';
  const lines = errors.map((error) =>
    [csvCell(error.line), csvCell(error.businessName), csvCell(error.reason)].join(','),
  );
  return `\ufeff${[header, ...lines].join('\r\n')}\r\n`;
}
