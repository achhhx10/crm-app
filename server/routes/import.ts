import { Router, type Response } from 'express';
import { z } from 'zod';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { db } from '../db/index.js';
import { contacts } from '../db/schema.js';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { emitEvent } from '../utils/events.js';
import { audit } from '../utils/audit.js';
import { normalizeEmail, normalizePhone } from '../utils/ownership.js';
import { parseId } from '../utils/paramId.js';
import { applyCityAlias, loadCityAliasMap } from '../services/city.js';
import { CONTACT_STAGES } from '../domain/contact.machine.js';
import {
  MAX_IMPORT_ROWS,
  buildImportErrorsCsv,
  cancelImportJob,
  createImportJob,
  getImportJob,
  insertMappedContact,
  listImportJobs,
  mapExcelRow,
  parseImportFile,
  toImportJobDto,
} from '../services/importJobs.js';

/**
 * IMPORT DE PROSPECTS — API
 *
 * DEUX CHEMINS, UN MÊME MOTEUR DE MAPPAGE :
 *   - historique `POST /api/import/excel` : synchrone, conservé tel quel pour
 *     la compatibilité des scripts et du mobile. Il bloquait la requête pour
 *     jusqu'à 20 000 lignes ; l'UI ne l'utilise plus ;
 *   - asynchrone `POST /api/import/jobs` : répond 202, le worker traite par
 *     lots, l'admin suit la progression, annule et télécharge les erreurs.
 *
 * Le mapping de ligne, les normalisations téléphone/e-mail et la règle
 * `onConflictDoNothing` vivent dans `services/importJobs.ts` : les deux
 * chemins ne peuvent pas diverger sur la déduplication.
 *
 * SÉCURITÉ : toutes les routes de jobs sont admin. `file_path` n'est JAMAIS
 * renvoyé (DTO explicite). Le rapport CSV ne contient que les erreurs bornées
 * du job ; son téléchargement est audité sans PII.
 */
const router = Router();

const uploadDir = process.env.UPLOAD_DIR || path.join(os.tmpdir(), 'crm-uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname) ||
      /spreadsheet|excel|csv/.test(file.mimetype);
    if (ok) {
      cb(null, true);
    } else {
      cb(new Error('Type de fichier non supporté (xlsx, xls, csv uniquement)') as any, false);
    }
  },
});

/**
 * Création de job : 30 / 15 min / IP.
 *
 * L'import historique n'avait que le limiteur global (300/15 min). Un job
 * déclenche un travail de fond durable : on borne donc sa création plus
 * strictement, sans toucher aux quotas globaux ni aux routes existantes.
 */
const importJobsCreateLimiter = createLimiter({
  limit: 30,
  message: "Trop de créations d'imports, veuillez réessayer dans 15 minutes",
});

/** Enveloppe async : une rejection devient une 500, jamais un process tué. */
function handle(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => {
      console.error('[import] erreur inattendue:', error instanceof Error ? error.message : error);
      if (!res.headersSent) res.status(500).json({ error: "Erreur lors de l'import" });
    });
  };
}

/**
 * Upload d'un job : les erreurs multer (extension refusée, fichier > 10 Mo)
 * doivent être un 400 JSON, pas la page d'erreur HTML d'Express. Le limiteur
 * et l'authentification passent AVANT : un agent ne peut pas sonder le filtre.
 */
function uploadJobFile(req: AuthRequest, res: Response, next: (error?: unknown) => void): void {
  upload.single('file')(req, res, (error: any) => {
    if (!error) {
      next();
      return;
    }
    const message = error?.code === 'LIMIT_FILE_SIZE'
      ? 'Fichier trop volumineux (max 10 Mo)'
      : error?.message || 'Fichier invalide';
    res.status(400).json({ error: message });
  });
}

function deleteQuietly(filePath: string | undefined): void {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

/** Mapping fourni par l'admin : objet plat de chaînes, borné. */
function parseMapping(raw: unknown): Record<string, string> | null {
  if (raw === undefined || raw === null || raw === '') return {};
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > 30) return null;
  const mapping: Record<string, string> = {};
  for (const [key, value] of entries) {
    // Les clés sont des en-têtes de colonnes libres (accents, espaces) :
    // on borne la longueur et on refuse les caractères de contrôle, sans
    // imposer un alphabet ASCII qui rejetterait « Téléphone ».
    if (typeof value !== 'string' || key.length === 0 || key.length > 80) return null;
    mapping[key] = value.slice(0, 120);
  }
  return mapping;
}

// ---------------------------------------------------------------------------
// Historique : import synchrone (compatibilité API)
// ---------------------------------------------------------------------------

router.post('/excel', authMiddleware, requireRole('admin'), upload.single('file'), async (req: AuthRequest, res: Response) => {
  const filePath = (req as any).file?.path;
  try {
    if (!(req as any).file) {
      res.status(400).json({ error: 'Aucun fichier fourni' });
      return;
    }

    const data = parseImportFile(filePath!);

    if (data.length === 0) {
      res.status(400).json({ error: 'Le fichier est vide' });
      return;
    }

    if (data.length > MAX_IMPORT_ROWS) {
      res.status(400).json({ error: 'Fichier trop volumineux (max 20 000 lignes)' });
      return;
    }

    const { mapping } = req.body;
    const fieldMapping = parseMapping(mapping);
    if (fieldMapping === null) {
      res.status(400).json({ error: 'Mapping invalide' });
      return;
    }

    let imported = 0;
    let skipped = 0;
    const assignee = req.user!.userId;
    // D14 — une seule lecture d'alias pour tout l'import.
    const cityAliases = await loadCityAliasMap();

    await db.transaction(async (tx) => {
      for (const row of data as Record<string, unknown>[]) {
        try {
          const mapped = mapExcelRow(row, fieldMapping);
          if (!mapped.businessName) {
            skipped++;
            continue;
          }
          // Un conflit (téléphone/e-mail normalisé déjà présent, place_id
          // dupliqué) est un doublon IGNORÉ, pas une erreur : on le compte
          // comme tel au lieu de faire échouer tout le lot.
          const inserted = await insertMappedContact(tx, mapped, assignee, cityAliases);
          if (!inserted) {
            skipped++;
            continue;
          }
          imported++;
        } catch {
          skipped++;
        }
      }
    });

    res.json({ imported, skipped, total: data.length });
    await emitEvent({
      req,
      kind: 'import.completed',
      summary: `Import Excel terminé : ${imported} importés, ${skipped} ignorés`,
      payload: { imported, skipped, total: data.length, mode: 'excel' },
    });
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ error: 'Erreur lors de l\'import' });
  } finally {
    deleteQuietly(filePath);
  }
});

// ---------------------------------------------------------------------------
// Asynchrone : création, suivi, annulation, rapport d'erreurs
// ---------------------------------------------------------------------------

router.post(
  '/jobs',
  authMiddleware,
  requireRole('admin'),
  importJobsCreateLimiter,
  uploadJobFile,
  handle(async (req, res) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    let keepFile = false;

    try {
      if (!file) {
        res.status(400).json({ error: 'Aucun fichier fourni' });
        return;
      }

      const mapping = parseMapping((req.body as any)?.mapping);
      if (mapping === null) {
        res.status(400).json({ error: 'Mapping invalide' });
        return;
      }

      let rows: Record<string, unknown>[];
      try {
        rows = parseImportFile(file.path);
      } catch {
        res.status(400).json({ error: 'Impossible de lire le fichier (xlsx, xls ou csv attendu)' });
        return;
      }

      if (rows.length === 0) {
        res.status(400).json({ error: 'Le fichier est vide' });
        return;
      }
      if (rows.length > MAX_IMPORT_ROWS) {
        res.status(400).json({ error: 'Fichier trop volumineux (max 20 000 lignes)' });
        return;
      }

      const filename = path.basename(file.originalname || 'import').slice(0, 255);
      const job = await createImportJob({
        userId: req.user!.userId,
        filename,
        // Le fichier est CONSERVÉ : le worker doit pouvoir reprendre après un
        // redémarrage. Il est supprimé à la fin par le worker/maintenance.
        filePath: file.path,
        mapping,
        totalRows: rows.length,
      });
      keepFile = true;

      res.status(202).json({ job: toImportJobDto(job) });
    } finally {
      if (!keepFile) deleteQuietly(file?.path);
    }
  }),
);

router.get(
  '/jobs',
  authMiddleware,
  requireRole('admin'),
  handle(async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number((req.query as any)?.limit ?? 20) || 20));
    const jobs = await listImportJobs(limit);
    res.json({ jobs: jobs.map((job) => toImportJobDto(job)) });
  }),
);

router.get(
  '/jobs/:id',
  authMiddleware,
  requireRole('admin'),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Import introuvable' });
      return;
    }
    const job = await getImportJob(id);
    if (!job) {
      res.status(404).json({ error: 'Import introuvable' });
      return;
    }
    res.json({ job: toImportJobDto(job, { includeErrors: true }) });
  }),
);

router.post(
  '/jobs/:id/cancel',
  authMiddleware,
  requireRole('admin'),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Import introuvable' });
      return;
    }

    const result = await cancelImportJob(id);
    if (result.outcome === 'not_found') {
      res.status(404).json({ error: 'Import introuvable' });
      return;
    }
    if (result.outcome === 'conflict') {
      res.status(409).json({ error: 'Cet import est déjà terminé', job: toImportJobDto(result.job) });
      return;
    }
    res.json({ job: toImportJobDto(result.job) });
  }),
);

router.get(
  '/jobs/:id/errors.csv',
  authMiddleware,
  requireRole('admin'),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Import introuvable' });
      return;
    }
    const job = await getImportJob(id);
    if (!job) {
      res.status(404).json({ error: 'Import introuvable' });
      return;
    }

    const errors = Array.isArray(job.errors) ? job.errors : [];
    // Audit SANS PII : uniquement les compteurs du job.
    await audit({
      entity: 'import_job',
      entityId: job.id,
      action: 'export_errors',
      actorUserId: req.user!.userId,
      after: { errorCount: job.errorCount, exported: errors.length, truncated: job.errorsTruncated },
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="import-${job.id}-erreurs.csv"`);
    res.setHeader('X-Import-Errors-Truncated', job.errorsTruncated ? 'true' : 'false');
    res.status(200).send(buildImportErrorsCsv(errors));
  }),
);

// ---------------------------------------------------------------------------
// Batch JSON (admin only) — inchangé, pour les imports scriptés pré-nettoyés.
// ---------------------------------------------------------------------------
// Accepts up to 500 contacts per request; each request counts once for rate limiting.
const batchContactSchema = z.object({
  businessName: z.string().min(1).max(200),
  contactName: z.string().max(200).optional().nullable(),
  phone: z.string().max(50).optional().nullable(),
  email: z.string().max(200).optional().nullable(),
  activity: z.string().max(200).optional().nullable(),
  city: z.string().max(200).optional().nullable(),
  country: z.enum(['CH', 'FR', 'DE']).optional(),
  googleRating: z.number().min(0).max(5).optional().nullable(),
  googleReviews: z.number().int().min(0).optional().nullable(),
  hasSite: z.string().max(50).optional().nullable(),
  siteUrl: z.string().max(500).optional().nullable(),
  siteStatus: z.string().max(50).optional().nullable(),
  source: z.string().max(100).optional().nullable(),
  stage: z.enum(CONTACT_STAGES).optional().nullable(),
  placeId: z.string().max(200).optional().nullable(),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  detailUrl: z.string().max(500).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
});

router.post('/batch', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { contacts: items, source } = req.body;
    if (!Array.isArray(items) || items.length === 0 || items.length > 500) {
      res.status(400).json({ error: 'contacts doit être un tableau de 1 à 500 éléments' });
      return;
    }

    const assignee = req.user!.userId;
    // D14 — une seule lecture d'alias pour tout le lot.
    const cityAliases = await loadCityAliasMap();
    let imported = 0;
    let skipped = 0;

    await db.transaction(async (tx) => {
      for (const raw of items) {
        const parsed = batchContactSchema.safeParse(raw);
        if (!parsed.success || !parsed.data.businessName.trim()) {
          skipped++;
          continue;
        }
        const c = parsed.data;
        try {
          const inserted = await tx.insert(contacts).values({
            businessName: c.businessName.trim(),
            contactName: c.contactName?.trim() || null,
            // F0.3 : normalisation identique à l'import Excel, pour que
            // l'index unique sur les chiffres / lower(trim(email)) morde.
            phone: normalizePhone(c.phone),
            email: normalizeEmail(c.email),
            activity: c.activity?.trim() || null,
            city: applyCityAlias(c.city, cityAliases),
            country: c.country ?? 'CH',
            googleRating: c.googleRating ?? null,
            googleReviews: c.googleReviews ?? null,
            hasSite: c.hasSite || (c.siteUrl ? 'site_fonctionnel' : 'pas_de_site'),
            siteUrl: c.siteUrl?.trim() || null,
            siteStatus: c.siteStatus || (c.siteUrl ? 'site_fonctionnel' : 'pas_de_site'),
            source: c.source || source || 'import_batch',
            // Création : étape initiale, pas une transition. `z.enum` (domaine)
            // interdit toute valeur hors pipeline avant l'INSERT.
            stage: c.stage || 'identifie',
            placeId: c.placeId?.trim() || null,
            latitude: c.latitude ?? null,
            longitude: c.longitude ?? null,
            detailUrl: c.detailUrl?.trim() || null,
            notes: c.notes?.trim() || null,
            assignedTo: assignee,
          }).onConflictDoNothing().returning({ id: contacts.id });
          if (inserted.length === 0) {
            skipped++;
            continue;
          }
          imported++;
        } catch {
          skipped++;
        }
      }
    });

    res.json({ imported, skipped, total: items.length });
    await emitEvent({
      req,
      kind: 'import.completed',
      summary: `Import terminé : ${imported} importés, ${skipped} ignorés`,
      payload: { imported, skipped, total: items.length, mode: 'batch' },
    });
  } catch (error) {
    console.error('Batch import error:', error);
    res.status(500).json({ error: 'Erreur lors de l\'import' });
  }
});

export default router;
