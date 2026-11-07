#!/usr/bin/env node
/**
 * Synthèse du test utilisateur UX (voir docs/ux-test-protocol.md).
 *
 * Lit le CSV de résultats, calcule par tâche le taux de réussite et la durée
 * médiane, les compare aux cibles, puis applique le critère go/no-go :
 * réussite >= 80 % ET durée médiane <= cible.
 *
 * Usage :
 *   node scripts/ux-test-summary.mjs [fichier.csv] [--json]
 *
 * Aucune dépendance. Codes retour :
 *   0 = toutes les tâches du fichier respectent le critère ;
 *   1 = au moins une tâche sous le critère, ou aucune donnée exploitable ;
 *   2 = fichier illisible ou en-têtes invalides.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const MIN_SUCCESS_RATE = 80;
const DEFAULT_FILE = 'docs/ux-test-results-template.csv';
const DEFAULT_TARGETS = { T1: 60, T2: 30, T3: 45, T4: 30, T5: 30 };
const REQUIRED_COLUMNS = ['participant_id', 'task_id', 'success', 'duration_seconds'];

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
let json = false;
let file = null;

for (const arg of args) {
  if (arg === '--json') json = true;
  else if (arg === '--help' || arg === '-h') {
    printHelp();
    process.exit(0);
  } else if (arg.startsWith('-')) {
    fatal(`option inconnue : ${arg}`);
  } else if (file === null) {
    file = arg;
  } else {
    fatal(`argument en trop : ${arg}`);
  }
}

if (file === null) file = DEFAULT_FILE;

// ---------------------------------------------------------------------------
// Lecture et parsing CSV (guillemets, virgules et retours à la ligne inclus)
// ---------------------------------------------------------------------------

let csvText;
try {
  csvText = readFileSync(resolve(file), 'utf8');
} catch (error) {
  fatal(`impossible de lire « ${file} » (${error.code || error.message})`);
}

let parsedRows;
try {
  parsedRows = parseCsv(csvText);
} catch (error) {
  fatal(`CSV invalide : ${error.message}`);
}

if (parsedRows.length === 0) fatal('fichier vide : aucun en-tête');

const header = parsedRows[0].cells.map((cell) => cell.trim().replace(/^\uFEFF/, ''));
const columnIndex = new Map();
header.forEach((name, index) => {
  if (name !== '' && !columnIndex.has(name)) columnIndex.set(name, index);
});

const missingColumns = REQUIRED_COLUMNS.filter((name) => !columnIndex.has(name));
if (missingColumns.length > 0) {
  fatal(`colonnes obligatoires manquantes : ${missingColumns.join(', ')}`);
}

const warnings = [];
const warn = (line, message) => warnings.push({ line, message });

const dataRows = parsedRows.slice(1);
const records = [];

for (const row of dataRows) {
  const cells = row.cells;
  if (cells.every((cell) => cell.trim() === '')) continue;

  if (cells.length > header.length) {
    warn(row.line, `${cells.length - header.length} champ(s) en trop ignoré(s)`);
  } else if (cells.length < header.length) {
    warn(row.line, `${header.length - cells.length} champ(s) manquant(s) traité(s) comme vide(s)`);
  }

  const get = (name) => {
    const index = columnIndex.get(name);
    if (index === undefined) return '';
    return (cells[index] ?? '').trim();
  };

  const participantId = get('participant_id');
  const taskId = get('task_id');

  if (participantId === '') {
    warn(row.line, 'ligne ignorée : participant_id manquant');
    continue;
  }
  if (taskId === '') {
    warn(row.line, 'ligne ignorée : task_id manquant');
    continue;
  }

  const successRaw = get('success');
  const success = parseSuccess(successRaw);
  if (successRaw !== '' && success === null) {
    warn(row.line, `success invalide « ${successRaw} » (attendu true/false) : traité comme vide`);
  }

  const durationRaw = get('duration_seconds');
  const duration = parseDuration(durationRaw);
  if (durationRaw !== '' && duration === null) {
    warn(row.line, `duration_seconds invalide « ${durationRaw} » : traité comme vide`);
  }

  const targetRaw = get('target_seconds');
  let target = parseDuration(targetRaw);
  if (targetRaw !== '' && target === null) {
    warn(row.line, `target_seconds invalide « ${targetRaw} » : cible par défaut utilisée`);
  }
  if (target === 0) target = null;

  const assistance = parseAssistance(get('assistance'));
  if (success === true && assistance === 'shown') {
    warn(
      row.line,
      'success=true avec assistance=shown : le protocole considère un guidage comme une tâche partielle (success=false attendu)'
    );
  }

  const severityRaw = get('severity');
  const severity = severityRaw.toUpperCase();
  if (severity !== '' && !/^S[1-4]$/.test(severity)) {
    warn(row.line, `severity invalide « ${severityRaw} » (attendu S1/S2/S3/S4)`);
  }

  records.push({
    line: row.line,
    participant: participantId,
    sessionDate: get('session_date'),
    device: get('device'),
    experience: get('experience'),
    taskId,
    taskLabel: get('task_label'),
    target,
    success,
    duration,
    assistance,
    hesitations: get('hesitations'),
    errors: get('errors'),
    verbatim: get('verbatim'),
    severity,
  });
}

// ---------------------------------------------------------------------------
// Regroupement par tâche (ordre du fichier)
// ---------------------------------------------------------------------------

const taskMap = new Map();

for (const record of records) {
  let task = taskMap.get(record.taskId);
  if (!task) {
    task = { taskId: record.taskId, label: '', target: null, rows: [] };
    taskMap.set(record.taskId, task);
  }

  if (task.label === '' && record.taskLabel !== '') task.label = record.taskLabel;

  if (record.target !== null) {
    if (task.target === null) task.target = record.target;
    else if (task.target !== record.target) {
      warn(record.line, `cible ${record.target} s ignorée pour ${record.taskId} (déjà ${task.target} s)`);
    }
  }

  task.rows.push(record);
}

for (const task of taskMap.values()) {
  if (task.target === null && DEFAULT_TARGETS[task.taskId] !== undefined) {
    task.target = DEFAULT_TARGETS[task.taskId];
  }
  if (task.label === '') task.label = task.taskId;
}

const tasks = [...taskMap.values()].map(summarizeTask);

// ---------------------------------------------------------------------------
// Synthèse globale
// ---------------------------------------------------------------------------

const dataRecords = records.filter((record) => record.success !== null || record.duration !== null);
const evaluatedRecords = records.filter((record) => record.success !== null);
const successes = evaluatedRecords.filter((record) => record.success === true).length;
const failures = records
  .filter((record) => record.success === false)
  .sort((a, b) => a.participant.localeCompare(b.participant) || a.taskId.localeCompare(b.taskId));

const totals = {
  participants: new Set(dataRecords.map((record) => record.participant)).size,
  evaluations: evaluatedRecords.length,
  successes,
  success_rate: evaluatedRecords.length > 0 ? round1((successes / evaluatedRecords.length) * 100) : null,
  tasks_total: tasks.length,
  tasks_met: tasks.filter((task) => task.met).length,
  s1_failures: failures.filter((record) => record.severity === 'S1').length,
};

const ok = tasks.length > 0 && totals.tasks_met === tasks.length;
const noData = totals.evaluations === 0;

// ---------------------------------------------------------------------------
// Sortie
// ---------------------------------------------------------------------------

const report = {
  source: file,
  criteria: {
    min_success_rate: MIN_SUCCESS_RATE,
    median_must_be_at_or_below_target: true,
  },
  no_data: noData,
  tasks,
  totals,
  failures: failures.map((record) => ({
    participant_id: record.participant,
    task_id: record.taskId,
    task_label: record.taskLabel,
    severity: record.severity || null,
    assistance: record.assistance || null,
    duration_seconds: record.duration,
    errors: record.errors || null,
    verbatim: record.verbatim || null,
  })),
  warnings,
  ok,
};

if (json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  printHumanReport(report);
  if (warnings.length > 0) {
    process.stderr.write(
      `\nAvertissements :\n${warnings.map((item) => `- ligne ${item.line} : ${item.message}`).join('\n')}\n`
    );
  }
}

process.exitCode = ok ? 0 : 1;

// ---------------------------------------------------------------------------
// Calculs
// ---------------------------------------------------------------------------

function summarizeTask(task) {
  const evaluated = task.rows.filter((row) => row.success !== null);
  const taskSuccesses = evaluated.filter((row) => row.success === true).length;
  const successRate = evaluated.length > 0 ? round1((taskSuccesses / evaluated.length) * 100) : null;

  const durations = task.rows.filter((row) => row.duration !== null).map((row) => row.duration);
  const medianSeconds = durations.length > 0 ? round1(median(durations)) : null;
  const gapSeconds = medianSeconds !== null && task.target !== null ? round1(medianSeconds - task.target) : null;

  const participants = new Set(
    task.rows
      .filter((row) => row.success !== null || row.duration !== null)
      .map((row) => row.participant)
  ).size;

  const reasons = [];
  if (successRate === null) reasons.push('aucune réussite renseignée');
  else if (successRate < MIN_SUCCESS_RATE) {
    reasons.push(`réussite ${formatPercent(successRate)} < ${MIN_SUCCESS_RATE} %`);
  }

  if (task.target === null) reasons.push('cible absente');
  else if (medianSeconds === null) reasons.push('durée médiane manquante');
  else if (medianSeconds > task.target) {
    reasons.push(`médiane ${formatSeconds(medianSeconds)} > cible ${formatSeconds(task.target)}`);
  }

  return {
    task_id: task.taskId,
    task_label: task.label,
    target_seconds: task.target,
    participants,
    evaluated: evaluated.length,
    successes: taskSuccesses,
    success_rate: successRate,
    median_seconds: medianSeconds,
    gap_seconds: gapSeconds,
    met: reasons.length === 0,
    reasons,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// ---------------------------------------------------------------------------
// Parsing CSV
// ---------------------------------------------------------------------------

function parseCsv(source) {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows = [];
  let cells = [];
  let field = '';
  let inQuotes = false;
  let line = 1;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
        if (char === '\n') line += 1;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      cells.push(field);
      field = '';
    } else if (char === '\n') {
      cells.push(field);
      rows.push({ cells, line });
      cells = [];
      field = '';
      line += 1;
    } else {
      field += char;
    }
  }

  if (inQuotes) throw new Error('guillemet double non fermé');

  if (field !== '' || cells.length > 0) {
    cells.push(field);
    rows.push({ cells, line });
  }

  return rows;
}

function parseSuccess(value) {
  if (value === '') return null;
  const normalized = value.toLowerCase();
  if (['true', '1', 'oui', 'yes', 'o'].includes(normalized)) return true;
  if (['false', '0', 'non', 'no', 'n'].includes(normalized)) return false;
  return null;
}

function parseDuration(value) {
  if (value === '') return null;
  const normalized = value.replace(',', '.');
  const number = Number(normalized);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function parseAssistance(value) {
  if (value === '') return '';
  const normalized = value.toLowerCase();
  if (['none', 'aucune'].includes(normalized)) return 'none';
  if (['verbal', 'relance'].includes(normalized)) return 'verbal';
  if (['shown', 'guidage', 'guide', 'guidé', 'montre', 'montré'].includes(normalized)) return 'shown';
  return normalized;
}

// ---------------------------------------------------------------------------
// Affichage humain
// ---------------------------------------------------------------------------

function printHumanReport(report) {
  const lines = [];
  lines.push('Synthèse — test utilisateur UX');
  lines.push(`Source : ${report.source}`);
  lines.push('');

  if (report.no_data) {
    lines.push('Aucune donnée exploitable : le fichier ne contient que des lignes pré-remplies vides.');
    lines.push('Remplir success et duration_seconds après chaque session, puis relancer la commande.');
    lines.push('');
  }

  lines.push('Par tâche');
  const headers = ['Tâche', 'Libellé', 'Participants', 'Réussite', 'Médiane', 'Cible', 'Écart', 'Verdict'];
  const widths = [7, 44, 12, 10, 10, 8, 9, 12];
  lines.push(formatTableRow(headers, widths));
  lines.push(widths.map((width) => '-'.repeat(width)).join('  '));

  for (const task of report.tasks) {
    const hasData = task.evaluated > 0 || task.median_seconds !== null;
    const verdict = task.met ? 'OK' : hasData ? 'ÉCHEC' : 'NON ÉVALUÉ';
    lines.push(
      formatTableRow(
        [
          task.task_id,
          truncate(task.task_label, widths[1]),
          String(task.participants),
          task.success_rate === null ? '—' : formatPercent(task.success_rate),
          formatSeconds(task.median_seconds),
          formatSeconds(task.target_seconds),
          formatGap(task.gap_seconds),
          verdict,
        ],
        widths
      )
    );
  }

  if (report.tasks.length === 0) {
    lines.push('(aucune tâche dans le fichier)');
  }

  const unmet = report.tasks.filter((task) => !task.met);
  if (unmet.length > 0) {
    lines.push('');
    lines.push('Critères non atteints');
    for (const task of unmet) {
      lines.push(`- ${task.task_id} : ${task.reasons.join(' ; ')}`);
    }
  }

  lines.push('');
  lines.push(`Échecs (${report.failures.length})`);
  if (report.failures.length === 0) {
    lines.push('- Aucun échec enregistré.');
  } else {
    for (const failure of report.failures) {
      const parts = [
        `${failure.participant_id} · ${failure.task_id} (${failure.task_label || 'sans libellé'})`,
        failure.severity || 'sévérité —',
        `assistance ${failure.assistance || '—'}`,
        formatSeconds(failure.duration_seconds),
      ];
      if (failure.verbatim) parts.push(`« ${failure.verbatim} »`);
      if (failure.errors) parts.push(`erreurs : ${failure.errors}`);
      lines.push(`- ${parts.join(' · ')}`);
    }
  }

  lines.push('');
  lines.push('Synthèse globale');
  lines.push(`- Participants avec données : ${report.totals.participants}`);
  lines.push(`- Évaluations tâche : ${report.totals.evaluations}`);
  lines.push(
    `- Réussite globale : ${report.totals.successes}/${report.totals.evaluations}` +
      (report.totals.success_rate === null ? '' : ` (${formatPercent(report.totals.success_rate)})`)
  );
  lines.push(`- Tâches conformes : ${report.totals.tasks_met}/${report.totals.tasks_total}`);
  lines.push(`- Échecs de sévérité S1 : ${report.totals.s1_failures}`);

  let verdict;
  if (report.ok) verdict = 'OK — toutes les tâches respectent les seuils';
  else if (report.tasks.length === 0) verdict = 'ÉCHEC — aucune tâche exploitable';
  else verdict = `ÉCHEC — ${unmet.length} tâche(s) sous le critère`;
  lines.push(`- Verdict automatique : ${verdict}`);
  lines.push('');
  lines.push(
    'Rappel : ce verdict ne couvre que la réussite (< 80 %) et la durée médiane (> cible). ' +
      'Les critères S1, SEQ et vocabulaire restent à vérifier dans la grille.'
  );

  process.stdout.write(`${lines.join('\n')}\n`);
}

function formatTableRow(values, widths) {
  return values.map((value, index) => pad(value, widths[index], index >= 2 && index <= 6 ? 'right' : 'left')).join('  ');
}

function pad(value, width, align) {
  const text = String(value);
  if (text.length >= width) return text.slice(0, width);
  return align === 'right' ? text.padStart(width) : text.padEnd(width);
}

function truncate(value, width) {
  const text = String(value);
  if (text.length <= width) return text;
  return `${text.slice(0, width - 1)}…`;
}

function formatSeconds(value) {
  if (value === null || value === undefined) return '—';
  const rounded = round1(value);
  const text = Number.isInteger(rounded) ? String(rounded) : String(rounded).replace('.', ',');
  return `${text} s`;
}

function formatPercent(value) {
  if (value === null || value === undefined) return '—';
  const rounded = round1(value);
  const text = Number.isInteger(rounded) ? String(rounded) : String(rounded).replace('.', ',');
  return `${text} %`;
}

function formatGap(value) {
  if (value === null || value === undefined) return '—';
  if (value === 0) return '0 s';
  return `${value > 0 ? '+' : ''}${formatSeconds(value)}`;
}

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

function round1(value) {
  return Math.round(value * 10) / 10;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage : node scripts/ux-test-summary.mjs [fichier.csv] [--json]',
      '',
      `Fichier par défaut : ${DEFAULT_FILE}`,
      '',
      'Calcule par tâche le taux de réussite et la durée médiane, les compare aux cibles',
      'et sort en code 1 si une tâche passe sous le critère go/no-go',
      `(< ${MIN_SUCCESS_RATE} % de réussite ou médiane > cible).`,
      '',
      'Options :',
      '  --json       sortie JSON sur stdout, pour un usage machine',
      '  -h, --help   affiche cette aide',
      '',
    ].join('\n')
  );
}

function fatal(message) {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  } else {
    process.stderr.write(`Erreur : ${message}\n`);
  }
  process.exit(2);
}
