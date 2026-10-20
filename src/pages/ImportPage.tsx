import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  type ImportJob,
  type ImportJobStatus,
} from '../lib/api';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../components/ui/card';
import {
  AlertCircle,
  CheckCircle,
  Download,
  FileSpreadsheet,
  Upload,
  XCircle,
} from 'lucide-react';

/**
 * IMPORT DE PROSPECTS (P4.1)
 *
 * L'écran n'attend plus la fin de l'import : `POST /api/import/jobs` répond
 * 202, puis la page interroge le job toutes les secondes. La barre de
 * progression reflète les LIGNES TRAITÉES (`processedRows / totalRows`), pas
 * seulement l'envoi du fichier : un gros import continue après la fermeture de
 * l'onglet et l'utilisateur peut suivre son avancement réel.
 *
 * L'historique des derniers jobs permet de retrouver un import terminé, de
 * télécharger son rapport d'erreurs (CSV) ou d'annuler un job encore actif.
 * Le téléchargement du modèle et l'aide au format sont conservés à l'identique.
 */

export const IMPORT_STATUS_LABELS: Record<ImportJobStatus, string> = {
  queued: 'En attente',
  running: 'En cours',
  completed: 'Terminé',
  failed: 'Échec',
  cancelled: 'Annulé',
};

const STATUS_BADGE: Record<ImportJobStatus, string> = {
  queued: 'bg-muted text-muted-foreground',
  running: 'bg-primary/15 text-primary',
  completed: 'bg-success/15 text-success',
  failed: 'bg-destructive/10 text-destructive',
  cancelled: 'bg-muted text-muted-foreground',
};

/** Un job queued/running est encore pilotable (polling, annulation). */
export function isActiveImportStatus(status: ImportJobStatus): boolean {
  return status === 'queued' || status === 'running';
}

/**
 * Pourcentage de LIGNES traitées. Un job terminé sans lignes (cas limite)
 * affiche 100 %, un job jamais compté affiche 0 %.
 */
export function importProgressPercent(job: Pick<ImportJob, 'status' | 'processedRows' | 'totalRows'>): number {
  if (job.totalRows > 0) {
    const pct = Math.round((job.processedRows / job.totalRows) * 100);
    return Math.min(100, Math.max(0, pct));
  }
  return job.status === 'completed' ? 100 : 0;
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('fr-CH', { dateStyle: 'short', timeStyle: 'short' });
}

function StatusBadge({ status }: { status: ImportJobStatus }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_BADGE[status]}`}>
      {IMPORT_STATUS_LABELS[status]}
    </span>
  );
}

function ActionButton({
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { children: React.ReactNode }) {
  return (
    <Button size="sm" variant="outline" className="gap-1" {...props}>
      {children}
    </Button>
  );
}

export interface ImportJobProgressProps {
  job: ImportJob;
  onCancel?: (job: ImportJob) => void;
  onDownloadErrors?: (job: ImportJob) => void;
  /** Identifiant d'action en cours (désactive les boutons concernés). */
  busyAction?: string | null;
}

/**
 * Carte de suivi d'un job. Composant PUR (aucun fetch) : l'E2E le rend avec
 * des payloads figés pour vérifier les états queued / running 50 % / completed,
 * sans dépendre d'un worker de fond réel.
 */
export function ImportJobProgress({
  job,
  onCancel,
  onDownloadErrors,
  busyAction = null,
}: ImportJobProgressProps) {
  const percent = importProgressPercent(job);
  const active = isActiveImportStatus(job.status);
  const cancelBusy = busyAction === `cancel-${job.id}`;
  const downloadBusy = busyAction === `download-${job.id}`;

  return (
    <section
      className="rounded-lg border bg-muted/20 p-4 space-y-3"
      aria-labelledby={`import-job-${job.id}-title`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <FileSpreadsheet className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 id={`import-job-${job.id}-title`} className="text-sm font-medium truncate">
            {job.filename}
          </h3>
        </div>
        <StatusBadge status={job.status} />
      </div>

      <div>
        <div className="flex justify-between text-xs text-muted-foreground mb-1">
          <span aria-live="polite">
            {job.status === 'running'
              ? `${job.processedRows} / ${job.totalRows} lignes traitées`
              : IMPORT_STATUS_LABELS[job.status]}
          </span>
          <span>{percent} %</span>
        </div>
        <div
          className="h-2 bg-muted rounded-full overflow-hidden"
          role="progressbar"
          aria-label="Progression de l'import"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div
            className={`h-full transition-all duration-300 ${
              job.status === 'failed' ? 'bg-destructive' : job.status === 'cancelled' ? 'bg-muted-foreground' : 'bg-primary'
            }`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>

      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <div className="flex gap-1">
          <dt>Importés :</dt>
          <dd className="font-medium text-foreground">{job.imported}</dd>
        </div>
        <div className="flex gap-1">
          <dt>Ignorés :</dt>
          <dd className="font-medium text-foreground">{job.skipped}</dd>
        </div>
        <div className="flex gap-1">
          <dt>Erreurs :</dt>
          <dd className="font-medium text-foreground">{job.errorCount}</dd>
        </div>
      </dl>

      {job.status === 'failed' && job.error && (
        <p className="flex items-start gap-2 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{job.error}</span>
        </p>
      )}

      {active && (
        <p className="text-xs text-muted-foreground">
          L'import continue en arrière-plan, vous pouvez quitter cette page.
        </p>
      )}

      {(active || job.errorCount > 0) && (
        <div className="flex flex-wrap gap-2">
          {active && onCancel && (
            <ActionButton
              onClick={() => onCancel(job)}
              disabled={cancelBusy}
              aria-label={`Annuler l'import de ${job.filename}`}
            >
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              {cancelBusy ? 'Annulation…' : 'Annuler'}
            </ActionButton>
          )}
          {job.errorCount > 0 && onDownloadErrors && (
            <ActionButton
              onClick={() => onDownloadErrors(job)}
              disabled={downloadBusy}
              aria-label={`Télécharger le rapport d'erreurs de ${job.filename}`}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {downloadBusy ? 'Préparation…' : 'Rapport d’erreurs (CSV)'}
            </ActionButton>
          )}
        </div>
      )}

      {job.errorsTruncated && (
        <p className="text-xs text-muted-foreground">
          Le rapport est limité aux 100 premières erreurs.
        </p>
      )}
    </section>
  );
}

export interface ImportHistoryProps {
  jobs: ImportJob[];
  loading?: boolean;
  onCancel?: (job: ImportJob) => void;
  onDownloadErrors?: (job: ImportJob) => void;
  busyAction?: string | null;
}

/** Historique des derniers jobs. Composant PUR, réutilisé par l'E2E. */
export function ImportHistory({
  jobs,
  loading = false,
  onCancel,
  onDownloadErrors,
  busyAction = null,
}: ImportHistoryProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Historique des imports</CardTitle>
        <CardDescription>Les 20 derniers fichiers, leur avancement et leurs erreurs.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <p className="text-sm text-muted-foreground">Chargement de l’historique…</p>
        ) : jobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun import pour le moment.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Historique des imports de prospects</caption>
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th scope="col" className="py-2 pr-3 font-medium">Date</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Fichier</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Statut</th>
                  <th scope="col" className="py-2 pr-3 font-medium text-right">Importés</th>
                  <th scope="col" className="py-2 pr-3 font-medium text-right">Ignorés</th>
                  <th scope="col" className="py-2 pr-3 font-medium text-right">Erreurs</th>
                  <th scope="col" className="py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => {
                  const active = isActiveImportStatus(job.status);
                  const cancelBusy = busyAction === `cancel-${job.id}`;
                  const downloadBusy = busyAction === `download-${job.id}`;
                  return (
                    <tr key={job.id} className="border-b last:border-0 align-middle">
                      <td className="py-2 pr-3 whitespace-nowrap text-muted-foreground">
                        {formatDate(job.createdAt)}
                      </td>
                      <td className="py-2 pr-3 max-w-[16rem] truncate" title={job.filename}>
                        {job.filename}
                      </td>
                      <td className="py-2 pr-3"><StatusBadge status={job.status} /></td>
                      <td className="py-2 pr-3 text-right tabular-nums">{job.imported}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{job.skipped}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{job.errorCount}</td>
                      <td className="py-2">
                        <div className="flex flex-wrap gap-1">
                          {active && onCancel && (
                            <ActionButton
                              onClick={() => onCancel(job)}
                              disabled={cancelBusy}
                              aria-label={`Annuler l'import ${job.id}`}
                            >
                              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                              {cancelBusy ? '…' : 'Annuler'}
                            </ActionButton>
                          )}
                          {job.errorCount > 0 && onDownloadErrors && (
                            <ActionButton
                              onClick={() => onDownloadErrors(job)}
                              disabled={downloadBusy}
                              aria-label={`Télécharger les erreurs de l'import ${job.id}`}
                            >
                              <Download className="h-3.5 w-3.5" aria-hidden="true" />
                              {downloadBusy ? '…' : 'Erreurs'}
                            </ActionButton>
                          )}
                          {!active && job.errorCount === 0 && (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const POLL_INTERVAL_MS = 1_000;

export function ImportPage() {
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [activeJob, setActiveJob] = useState<ImportJob | null>(null);
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const loadJobs = useCallback(async () => {
    try {
      const res = await api.import.jobs(20);
      setJobs(res.jobs);
    } catch (err: any) {
      setError(err?.message || 'Impossible de charger l’historique des imports');
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  // Polling du job actif : 1 s tant qu'il est queued/running, puis arrêt net.
  // La dépendance sur `status` provoque un nouveau cycle uniquement quand le
  // statut change (les mises à jour de compteurs le laissent identique).
  useEffect(() => {
    if (!activeJob || !isActiveImportStatus(activeJob.status)) return;
    const jobId = activeJob.id;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        const { job } = await api.import.job(jobId);
        if (stopped) return;
        setActiveJob(job);
        setJobs((previous) => previous.map((item) => (item.id === job.id ? job : item)));
        if (isActiveImportStatus(job.status)) {
          timer = setTimeout(tick, POLL_INTERVAL_MS);
        } else {
          void loadJobs();
        }
      } catch (err: any) {
        if (stopped) return;
        setError(err?.message || 'Impossible de suivre l’import');
        timer = setTimeout(tick, POLL_INTERVAL_MS);
      }
    };

    timer = setTimeout(tick, POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeJob?.id, activeJob?.status, loadJobs]);

  const acceptFile = (selected: File | null | undefined) => {
    if (!selected) return;
    setError(null);
    setNotice(null);
    if (/\.(xlsx|xls|csv)$/i.test(selected.name)) {
      setFile(selected);
    } else {
      setFile(null);
      setError('Format non supporté : fichier Excel ou CSV attendu');
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => acceptFile(e.target.files?.[0]);

  // Keyboard and screen-reader path: drop zones are pointer-only by nature, so
  // the hidden input stays reachable through the whole-zone click behaviour.
  const openPicker = () => inputRef.current?.click();

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    acceptFile(e.dataTransfer.files?.[0]);
  };

  const handleImport = async () => {
    if (!file || uploading) return;
    setUploading(true);
    setUploadPercent(0);
    setError(null);
    setNotice(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const { job } = await api.import.createJob(formData, setUploadPercent);
      setActiveJob(job);
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]);
      setFile(null);
      if (inputRef.current) inputRef.current.value = '';
    } catch (err: any) {
      setError(err?.message || 'Erreur lors de l’import');
    } finally {
      setUploading(false);
      setUploadPercent(0);
    }
  };

  const handleCancel = async (job: ImportJob) => {
    setBusyAction(`cancel-${job.id}`);
    setError(null);
    setNotice(null);
    try {
      const { job: updated } = await api.import.cancelJob(job.id);
      setActiveJob((current) => (current?.id === updated.id ? updated : current));
      setJobs((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      setNotice('Import annulé.');
      void loadJobs();
    } catch (err: any) {
      setError(err?.message || 'Impossible d’annuler cet import');
      void loadJobs();
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadErrors = async (job: ImportJob) => {
    setBusyAction(`download-${job.id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await api.import.jobErrorsCsv(job.id);
      setNotice(
        result.truncated
          ? 'Rapport téléchargé : les 100 premières erreurs seulement.'
          : 'Rapport d’erreurs téléchargé.',
      );
    } catch (err: any) {
      setError(err?.message || 'Impossible de télécharger le rapport d’erreurs');
    } finally {
      setBusyAction(null);
    }
  };

  const downloadTemplate = () => {
    const csv = [
      'Nom entreprise,Nom du contact,Téléphone,Email,Activité,Ville,Site web',
      'Boulangerie Dupont,Marie Dupont,+41 79 123 45 67,contact@exemple.ch,boulangerie,Delémont,',
      'Garage Zenetti,,+41 79 555 12 34,,garage,La Chaux-de-Fonds,https://garage-zenetti.ch',
    ].join('\n');
    const blob = new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'modele-prospects.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5" />
            Importer des prospects
          </CardTitle>
          <CardDescription>
            Importez votre fichier Excel ou CSV contenant les prospects à appeler.
            L’import s’exécute en arrière-plan : vous pouvez quitter cette page, il continuera.
            Le fichier doit contenir des colonnes comme : Nom entreprise, Nom contact, Téléphone, Email, Activité, Ville, etc.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div
            role="button"
            tabIndex={0}
            aria-label="Choisir un fichier Excel ou CSV à importer"
            onClick={openPicker}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); } }}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded-lg p-8 text-center transition-colors cursor-pointer ${dragging ? 'border-primary bg-primary/5' : 'hover:border-primary/50'}`}
          >
            <Upload className="h-10 w-10 mx-auto text-muted-foreground mb-4" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">
              {dragging ? 'Déposez le fichier ici' : 'Glissez le fichier ici ou cliquez pour parcourir'}
            </p>
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={handleFileChange}
              className="sr-only"
              aria-label="Fichier Excel ou CSV"
            />
            {file && (
              <p className="mt-2 text-sm text-muted-foreground">
                Fichier sélectionné : <span className="font-medium text-foreground">{file.name}</span>
              </p>
            )}
          </div>

          {uploading && (
            <div className="w-full">
              <div className="flex justify-between text-xs text-muted-foreground mb-1">
                <span>Envoi du fichier…</span>
                <span>{uploadPercent} %</span>
              </div>
              <div
                className="h-2 bg-muted rounded-full overflow-hidden"
                role="progressbar"
                aria-label="Envoi du fichier"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={uploadPercent}
              >
                <div
                  className="h-full bg-primary transition-all duration-300"
                  style={{ width: `${uploadPercent}%` }}
                />
              </div>
            </div>
          )}

          <Button onClick={handleImport} disabled={!file || uploading} className="w-full">
            {uploading ? 'Envoi…' : 'Importer'}
          </Button>

          <Button variant="outline" onClick={downloadTemplate} className="w-full">
            <Download className="h-4 w-4 mr-2" aria-hidden="true" /> Télécharger le modèle CSV
          </Button>

          {error && (
            <div
              role="alert"
              className="p-4 rounded-lg bg-destructive/10 text-destructive flex items-center gap-2"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="p-4 rounded-lg bg-success/15 text-success flex items-center gap-2"
            >
              <CheckCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{notice}</span>
            </div>
          )}

          {activeJob && (
            <ImportJobProgress
              job={activeJob}
              onCancel={handleCancel}
              onDownloadErrors={handleDownloadErrors}
              busyAction={busyAction}
            />
          )}
        </CardContent>
      </Card>

      <ImportHistory
        jobs={jobs}
        loading={loadingJobs}
        onCancel={handleCancel}
        onDownloadErrors={handleDownloadErrors}
        busyAction={busyAction}
      />

      <Card>
        <CardHeader>
          <CardTitle>Format attendu</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-sm space-y-2">
            <p>Le fichier doit contenir les colonnes suivantes (les noms de colonnes sont flexibles) :</p>
            <ul className="list-disc list-inside space-y-1 text-muted-foreground">
              <li><strong>Nom entreprise</strong> (requis)</li>
              <li><strong>Nom du contact</strong></li>
              <li><strong>Téléphone</strong></li>
              <li><strong>Email</strong></li>
              <li><strong>Activité</strong></li>
              <li><strong>Ville</strong></li>
              <li><strong>Site web</strong> (URL du site actuel)</li>
            </ul>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
