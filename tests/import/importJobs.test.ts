import { existsSync } from 'node:fs';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  MAX_IMPORT_ATTEMPTS,
  STALE_IMPORT_JOB_MS,
  buildImportErrorsCsv,
  cancelImportJob,
  claimNextImportJob,
  createImportJob,
  getImportJob,
  listImportJobs,
  mapExcelRow,
  parseImportFile,
  processImportJob,
  recoverStaleImportJobs,
  toImportJobDto,
} from '../../server/services/importJobs.js';
import {
  importWorkerStatus,
  runImportMaintenance,
} from '../../server/workers/import.js';
import { queueWorkerStatus, startQueueWorker, stopQueueWorker } from '../../server/workers/index.js';
import { buildImportTemplateCsv } from '../../src/pages/ImportPage';

/**
 * P4.1 — import asynchrone : service, reprise et worker, sur PGlite.
 *
 * Aucun réseau, aucune base de production. Les fichiers sont des CSV réels
 * écrits dans un répertoire temporaire (xlsx sait les lire), ce qui exerce le
 * même chemin de parsing que la production.
 *
 * Ce qui est prouvé ici et pas seulement « codé » :
 *   - compteurs imported/skipped/errors exacts ;
 *   - doublon = skipped (pas un échec) ;
 *   - ligne invalide n'abandonne pas le job ;
 *   - reprise à `processed_rows` (pas de re-import des lignes déjà faites) ;
 *   - annulation en cours de job, entre deux lots ;
 *   - reprise des jobs `running` orphelins après redémarrage ;
 *   - plafond de 100 erreurs stockées + `errors_truncated` ;
 *   - DTO sans `file_path`, CSV échappé ;
 *   - worker/registre idempotents (start/stop).
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

let pg: PGlite;
let db: any;
let adminId = 0;
const tempDirs: string[] = [];

async function writeCsv(rows: string[][], name = 'import.csv'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crm-import-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  // BOM UTF-8 : sans lui, SheetJS lit un CSV accentué en cp1252 et la colonne
  // « Téléphone » devient illisible. Le modèle téléchargé par l'UI a ce BOM.
  const content = rows.map((row) => row.join(',')).join('\n');
  await writeFile(file, `\ufeff${content}`, 'utf8');
  return file;
}

/** Écrit un CSV DÉJÀ sérialisé (le modèle de l'UI, octet pour octet). */
async function writeCsvContent(content: string, name = 'modele-prospects.csv'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crm-import-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  await writeFile(file, `\ufeff${content}`, 'utf8');
  return file;
}

function jobInput(filePath: string, totalRows: number, overrides: Record<string, unknown> = {}) {
  return {
    userId: adminId,
    filename: 'prospects.csv',
    filePath,
    totalRows,
    mapping: {},
    ...overrides,
  };
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  state.db = db;

  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin Import', email: 'admin-import@test.ch', password: 'x', role: 'admin' })
    .returning();
  adminId = admin.id;
});

beforeEach(async () => {
  await db.delete(schema.importJobs);
  await db.delete(schema.contacts);
});

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await pg.close();
});

describe('mapping et parsing', () => {
  it('reprend les fallbacks FR/EN et normalise téléphone/e-mail', () => {
    const mapped = mapExcelRow({
      'Nom entreprise': 'Boulangerie Dupont',
      'Nom du contact': 'Marie',
      Téléphone: '+41 79 123 45 67',
      Email: ' Marie@Exemple.CH ',
      Métier: 'boulangerie',
      Ville: 'Delémont',
    }, {
      businessName: 'Nom entreprise',
      contactName: 'Nom du contact',
      email: 'Email',
    });

    expect(mapped.businessName).toBe('Boulangerie Dupont');
    expect(mapped.contactName).toBe('Marie');
    expect(mapped.phone).toBe('+41791234567');
    expect(mapped.email).toBe('marie@exemple.ch');
    expect(mapped.activity).toBe('boulangerie');
    expect(mapped.city).toBe('Delémont');
    expect(mapped.hasSite).toBe('pas_de_site');
  });

  it('lit la première feuille d’un CSV réel', async () => {
    const file = await writeCsv([
      ['business_name', 'Téléphone'],
      ['Alpha', '0791111111'],
      ['Beta', '0792222222'],
    ]);
    const rows = parseImportFile(file);
    expect(rows).toHaveLength(2);
    expect(rows[0].business_name).toBe('Alpha');
  });
});

describe('modèle CSV téléchargé depuis /import', () => {
  /**
   * Le défaut d'origine : le fichier modèle téléchargé par l'utilisateur
   * s'importait à 100 % en « ignoré », parce que ses en-têtes (« Nom
   * entreprise », « Activité », « Site web ») n'étaient reconnus par aucun
   * alias. Ici on écrit le modèle EXACT généré par l'UI, sans mapping, et on
   * exige 2 importés / 0 ignoré.
   */
  it('s’importe tel quel : 2 lignes importées, 0 ignorée', async () => {
    const file = await writeCsvContent(buildImportTemplateCsv());
    const job = await createImportJob(jobInput(file, 2, { filename: 'modele-prospects.csv' }));

    const finished = await processImportJob(job);

    expect(finished.status).toBe('completed');
    expect(finished.totalRows).toBe(2);
    expect(finished.processedRows).toBe(2);
    expect(finished.imported).toBe(2);
    expect(finished.skipped).toBe(0);
    expect(finished.errorCount).toBe(0);

    const rows = await db.select().from(schema.contacts).orderBy(schema.contacts.businessName);
    expect(rows.map((row: any) => row.businessName)).toEqual([
      'Boulangerie Dupont',
      'Garage Zenetti',
    ]);

    const bakery = rows.find((row: any) => row.businessName === 'Boulangerie Dupont');
    expect(bakery.activity).toBe('boulangerie');
    expect(bakery.city).toBe('Delémont');
    expect(bakery.phone).toBe('+41791234567');

    const garage = rows.find((row: any) => row.businessName === 'Garage Zenetti');
    expect(garage.activity).toBe('garage');
    expect(garage.siteUrl).toBe('https://garage-zenetti.ch');
    expect(garage.hasSite).toBe('site_fonctionnel');
  });
});

describe('jobs : création, lecture, annulation', () => {
  it('crée un job queued et ne divulgue jamais file_path dans le DTO', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));

    expect(job.status).toBe('queued');
    expect(job.filePath).toBe(file);

    const listed = await listImportJobs();
    expect(listed.map((row) => row.id)).toContain(job.id);

    const dto = toImportJobDto(job) as Record<string, unknown>;
    expect(dto).not.toHaveProperty('filePath');
    expect(dto).not.toHaveProperty('file_path');
    expect(dto.filename).toBe('prospects.csv');
    expect(dto.status).toBe('queued');

    const detail = toImportJobDto(job, { includeErrors: true });
    expect(detail.errors).toEqual([]);
  });

  it('annule un job queued puis refuse une seconde annulation (conflit)', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));

    const first = await cancelImportJob(job.id);
    expect(first.outcome).toBe('cancelled');
    if (first.outcome !== 'cancelled') throw new Error('unreachable');
    expect(first.job.status).toBe('cancelled');
    expect(first.job.finishedAt).not.toBeNull();
    // Le fichier source ne doit pas survivre à un job terminal (PII).
    expect(existsSync(file)).toBe(false);

    const second = await cancelImportJob(job.id);
    expect(second.outcome).toBe('conflict');

    const missing = await cancelImportJob(999999);
    expect(missing.outcome).toBe('not_found');
  });
});

describe('traitement par lots', () => {
  it('importe les lignes valides, persiste les compteurs et termine le job', async () => {
    const file = await writeCsv([
      ['business_name', 'Téléphone', 'Ville'],
      ['Alpha', '0791111111', 'Lausanne'],
      ['Beta', '', 'Genève'],
      ['Gamma', '0793333333', 'Sion'],
    ]);
    const job = await createImportJob(jobInput(file, 3));

    const finished = await processImportJob(job);

    expect(finished.status).toBe('completed');
    expect(finished.totalRows).toBe(3);
    expect(finished.processedRows).toBe(3);
    expect(finished.imported).toBe(3);
    expect(finished.skipped).toBe(0);
    expect(finished.errorCount).toBe(0);
    expect(finished.finishedAt).not.toBeNull();
    expect(finished.attempts).toBe(1);
    // Le fichier source est supprimé dès la fin du job.
    expect(existsSync(file)).toBe(false);

    const count = await db.select({ n: sql<number>`count(*)::int` }).from(schema.contacts);
    expect(count[0].n).toBe(3);

    const owned = await db.select().from(schema.contacts).where(eq(schema.contacts.assignedTo, adminId));
    expect(owned).toHaveLength(3);
    expect(owned.every((row: any) => row.source === 'import_excel' && row.stage === 'identifie')).toBe(true);
  });

  it('compte un doublon comme ignoré avec le motif « doublon »', async () => {
    const file = await writeCsv([
      ['business_name', 'Téléphone'],
      ['Alpha', '+41 79 111 11 11'],
      ['Alpha bis', '+41791111111'],
    ]);
    const job = await createImportJob(jobInput(file, 2));

    const finished = await processImportJob(job);

    expect(finished.status).toBe('completed');
    expect(finished.imported).toBe(1);
    expect(finished.skipped).toBe(1);
    expect(finished.errorCount).toBe(1);
    expect(finished.errors).toEqual([{ line: 2, businessName: 'Alpha bis', reason: 'doublon' }]);
  });

  it('n’abandonne pas le job quand une ligne n’a pas de nom d’entreprise', async () => {
    const file = await writeCsv([
      ['business_name', 'Ville'],
      ['Alpha', 'Lausanne'],
      ['', 'Genève'],
      ['Gamma', 'Sion'],
    ]);
    const job = await createImportJob(jobInput(file, 3));

    const finished = await processImportJob(job);

    expect(finished.status).toBe('completed');
    expect(finished.imported).toBe(2);
    expect(finished.skipped).toBe(1);
    expect(finished.errors).toEqual([
      { line: 2, businessName: '', reason: "nom d'entreprise manquant" },
    ]);
  });

  it('reprend à processedRows sans réimporter les lignes déjà traitées', async () => {
    const file = await writeCsv([
      ['business_name'],
      ['Alpha'],
      ['Beta'],
      ['Gamma'],
      ['Delta'],
    ]);
    const job = await createImportJob(jobInput(file, 4));
    // Simule le premier lot déjà committé avant un redémarrage : le curseur et
    // les compteurs sont persistés, les deux premières lignes sont en base.
    await db.update(schema.importJobs)
      .set({ processedRows: 2, imported: 2 })
      .where(eq(schema.importJobs.id, job.id));
    await db.insert(schema.contacts).values([
      { businessName: 'Alpha', source: 'import_excel', stage: 'identifie', assignedTo: adminId },
      { businessName: 'Beta', source: 'import_excel', stage: 'identifie', assignedTo: adminId },
    ]);

    const resumed = (await getImportJob(job.id))!;
    const finished = await processImportJob(resumed);

    expect(finished.status).toBe('completed');
    expect(finished.totalRows).toBe(4);
    expect(finished.processedRows).toBe(4);
    expect(finished.imported).toBe(4);
    expect(finished.skipped).toBe(0);

    const rows = await db.select().from(schema.contacts).orderBy(schema.contacts.id);
    // Alpha/Beta sont les lignes du premier lot (déjà en base) ; seules
    // Gamma/Delta ont été insérées par la reprise — compteurs 2 → 4.
    expect(rows.map((row: any) => row.businessName)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta']);
  });

  it('met à jour le heartbeat updated_at après chaque lot', async () => {
    const file = await writeCsv([
      ['business_name'],
      ['Alpha'],
      ['Beta'],
      ['Gamma'],
      ['Delta'],
    ]);
    const job = await createImportJob(jobInput(file, 4));
    // Job déjà `running`, avec un heartbeat très ancien : c'est le premier lot
    // qui doit le rafraîchir, avant tout autre mécanisme.
    const staleAt = new Date(Date.now() - 30 * 60_000);
    await db.update(schema.importJobs).set({
      status: 'running',
      attempts: 1,
      startedAt: staleAt,
      updatedAt: staleAt,
    }).where(eq(schema.importJobs.id, job.id));

    const running = (await getImportJob(job.id))!;
    const heartbeats: number[] = [];
    const finished = await processImportJob(running, {
      chunkSize: 2,
      onChunkProcessed: async (current) => {
        heartbeats.push(new Date(current.updatedAt as unknown as string).getTime());
      },
    });

    expect(finished.status).toBe('completed');
    expect(heartbeats).toHaveLength(2);
    const floor = Date.now() - 60_000;
    expect(heartbeats.every((timestamp) => timestamp >= floor)).toBe(true);
  });

  it('s’arrête proprement si le job est annulé entre deux lots', async () => {
    const file = await writeCsv([
      ['business_name'],
      ['Alpha'],
      ['Beta'],
      ['Gamma'],
      ['Delta'],
      ['Epsilon'],
      ['Zeta'],
    ]);
    const job = await createImportJob(jobInput(file, 6));

    const finished = await processImportJob(job, {
      chunkSize: 2,
      onChunkProcessed: async (current) => {
        if (current.processedRows === 2) await cancelImportJob(current.id);
      },
    });

    expect(finished.status).toBe('cancelled');
    expect(finished.processedRows).toBe(2);
    expect(finished.imported).toBe(2);
    expect(finished.finishedAt).not.toBeNull();

    const count = await db.select({ n: sql<number>`count(*)::int` }).from(schema.contacts);
    expect(count[0].n).toBe(2);
  });

  it('plafonne les erreurs stockées à 100 mais conserve error_count', async () => {
    const rows: string[][] = [['business_name', 'Téléphone']];
    for (let i = 0; i < 105; i += 1) rows.push(['', `ligne-${i}`]);
    const file = await writeCsv(rows);
    const job = await createImportJob(jobInput(file, 105));

    const finished = await processImportJob(job);

    expect(finished.status).toBe('completed');
    expect(finished.skipped).toBe(105);
    expect(finished.errorCount).toBe(105);
    expect(finished.errors).toHaveLength(100);
    expect(finished.errorsTruncated).toBe(true);
  });

  it('marque le job failed si le fichier a disparu, sans contenu ni PII', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    await unlink(file);
    const job = await createImportJob(jobInput(file, 1));

    const finished = await processImportJob(job);

    expect(finished.status).toBe('failed');
    expect(finished.error).toBe("Fichier d'import introuvable");
    expect(finished.error!.length).toBeLessThanOrEqual(500);
    expect(finished.finishedAt).not.toBeNull();
  });
});

describe('reprise après redémarrage', () => {
  it('remet en file un job running orphelin en conservant attempts', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));
    await db.update(schema.importJobs).set({
      status: 'running',
      attempts: 2,
      startedAt: new Date(Date.now() - 20 * 60_000),
      updatedAt: new Date(Date.now() - 20 * 60_000),
    }).where(eq(schema.importJobs.id, job.id));

    const result = await recoverStaleImportJobs();

    expect(result.requeued).toBe(1);
    expect(result.failed).toBe(0);

    const recovered = await getImportJob(job.id);
    expect(recovered?.status).toBe('queued');
    expect(recovered?.attempts).toBe(2);
    expect(recovered?.error).toBe('reprise après redémarrage');
    expect(recovered?.finishedAt).toBeNull();
  });

  it('échoue immédiatement un job running dont le fichier a disparu', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));
    await unlink(file);
    await db.update(schema.importJobs).set({
      status: 'running',
      attempts: 1,
      startedAt: new Date(Date.now() - 20 * 60_000),
      updatedAt: new Date(Date.now() - 20 * 60_000),
    }).where(eq(schema.importJobs.id, job.id));

    const result = await recoverStaleImportJobs();

    expect(result.requeued).toBe(0);
    expect(result.failed).toBe(1);

    const recovered = await getImportJob(job.id);
    expect(recovered?.status).toBe('failed');
    expect(recovered?.error).toBe("Fichier d'import introuvable");
    expect(recovered?.finishedAt).not.toBeNull();
  });

  it('ne touche pas un job running récent ni un job queued', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const running = await createImportJob(jobInput(file, 1));
    const queued = await createImportJob(jobInput(file, 1));
    await db.update(schema.importJobs).set({
      status: 'running',
      startedAt: new Date(),
    }).where(eq(schema.importJobs.id, running.id));

    const result = await recoverStaleImportJobs();

    expect(result.requeued + result.failed).toBe(0);
    expect((await getImportJob(running.id))?.status).toBe('running');
    expect((await getImportJob(queued.id))?.status).toBe('queued');
  });

  it('ne vole pas un import long mais vivant : le heartbeat updated_at fait foi', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));
    // `started_at` est vieux de 30 min, mais le worker a écrit un heartbeat
    // il y a quelques secondes : ce job progresse et ne doit pas être repris.
    await db.update(schema.importJobs).set({
      status: 'running',
      attempts: 1,
      startedAt: new Date(Date.now() - 30 * 60_000),
      updatedAt: new Date(Date.now() - 5_000),
    }).where(eq(schema.importJobs.id, job.id));

    const result = await recoverStaleImportJobs();

    expect(result.requeued).toBe(0);
    expect(result.failed).toBe(0);
    expect((await getImportJob(job.id))?.status).toBe('running');
  });

  it('récupère une seule fois un job réellement périmé (heartbeat ancien)', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));
    const staleAt = new Date(Date.now() - STALE_IMPORT_JOB_MS - 60_000);
    await db.update(schema.importJobs).set({
      status: 'running',
      attempts: 1,
      startedAt: staleAt,
      updatedAt: staleAt,
    }).where(eq(schema.importJobs.id, job.id));

    const first = await recoverStaleImportJobs();
    expect(first).toEqual({ requeued: 1, failed: 0 });
    expect((await getImportJob(job.id))?.status).toBe('queued');

    // La ligne n'est plus `running` : une seconde reprise ne la réclame pas.
    const second = await recoverStaleImportJobs();
    expect(second).toEqual({ requeued: 0, failed: 0 });
  });

  it('échoue un job périmé qui a atteint le plafond de reprises', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    const job = await createImportJob(jobInput(file, 1));
    const staleAt = new Date(Date.now() - STALE_IMPORT_JOB_MS - 60_000);
    await db.update(schema.importJobs).set({
      status: 'running',
      attempts: MAX_IMPORT_ATTEMPTS,
      startedAt: staleAt,
      updatedAt: staleAt,
    }).where(eq(schema.importJobs.id, job.id));

    const result = await recoverStaleImportJobs();

    expect(result).toEqual({ requeued: 0, failed: 1 });
    const failed = await getImportJob(job.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toBe('Nombre maximal de reprises atteint');
  });
});

describe('worker d’import et registre', () => {
  it('réclame et traite un job en un tick, puis ne fait rien sans job', async () => {
    const file = await writeCsv([['business_name'], ['Alpha'], ['Beta']]);
    const job = await createImportJob(jobInput(file, 2));

    const first = await runImportMaintenance(() => {});
    expect(first).not.toBeNull();
    expect(first?.jobId).toBe(job.id);
    expect(first?.status).toBe('completed');

    const after = await getImportJob(job.id);
    expect(after?.imported).toBe(2);

    const second = await runImportMaintenance(() => {});
    expect(second?.jobId).toBeNull();
    expect(second?.status).toBeNull();

    const status = importWorkerStatus();
    expect(status.lastRunAt).not.toBeNull();
    expect(status.lastResult?.jobId).toBeNull();
  });

  it('claim SKIP LOCKED ne réclame que les jobs queued', async () => {
    const file = await writeCsv([['business_name'], ['Alpha']]);
    await createImportJob(jobInput(file, 1));
    const claimed = await claimNextImportJob();
    expect(claimed?.status).toBe('running');
    expect(claimed?.attempts).toBe(1);

    const none = await claimNextImportJob();
    expect(none).toBeNull();
  });

  it('start/stop du registre est idempotent et expose le statut import', () => {
    startQueueWorker({ runImmediately: false, intervalMs: 60_000 });
    startQueueWorker({ runImmediately: false, intervalMs: 60_000 });

    const running = queueWorkerStatus();
    expect(running.import.running).toBe(true);
    expect(running.expiry.running).toBe(true);
    expect(running.cadence.running).toBe(true);

    stopQueueWorker();
    stopQueueWorker();
    const stopped = queueWorkerStatus();
    expect(stopped.import.running).toBe(false);
    expect(stopped.expiry.running).toBe(false);
    expect(stopped.cadence.running).toBe(false);
  });
});

describe('rapport d’erreurs CSV', () => {
  it('écrit un CSV en-têté et échappe guillemets/formules', () => {
    const csv = buildImportErrorsCsv([
      { line: 3, businessName: 'Dupont, "Frères"', reason: 'doublon' },
      { line: 4, businessName: '=HYPERLINK("http://x")', reason: "nom d'entreprise manquant" },
    ]);

    expect(csv.startsWith('\ufeffligne,entreprise,motif')).toBe(true);
    expect(csv).toContain('3,"Dupont, ""Frères""",doublon');
    expect(csv).toContain('\'=HYPERLINK(""http://x"")');
  });
});
