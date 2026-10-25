#!/usr/bin/env node
/**
 * Test de charge LOCAL — sans dépendance, Node 20+.
 *
 * Garde-fou central : par défaut, seules les cibles locales sont acceptées.
 * Une URL distante exige `ALLOW_REMOTE_LOAD=1` et affiche un avertissement.
 * Ce script ne connaît ni la production ni un environnement de recette : il
 * n'a aucun moyen de les distinguer, donc il refuse tout ce qui n'est pas
 * localhost/127.0.0.1/::1/0.0.0.0/*.localhost.
 *
 * Exemples :
 *   node scripts/load-test.mjs --dry-run
 *   node scripts/load-test.mjs --requests 500 --concurrency 25
 *   node scripts/load-test.mjs --path /api/health/ready --requests 200
 *   LOAD_TOKEN=... node scripts/load-test.mjs --path /api/admin/observability
 *
 * Aucun corps de requête, aucune écriture : le script ne fait que des GET.
 * Sortie : 0 succès, 1 au moins un échec HTTP/réseau/timeout, 2 refus de garde
 * ou arguments invalides.
 */
import { pathToFileURL } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_GUARD = 2;

export const DEFAULT_URL = 'http://127.0.0.1:3000';
export const DEFAULT_PATH = '/api/health';
export const DEFAULT_REQUESTS = 100;
export const DEFAULT_CONCURRENCY = 10;
export const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Hôtes considérés locaux. `*.localhost` est résolu vers la boucle locale par
 * les navigateurs et la plupart des résolveurs ; `0.0.0.0` est une adresse de
 * bind, jamais une cible de production.
 */
export function isLocalHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0.0.0.0' || host === '::') return true;
  if (host.startsWith('127.')) return true;
  return false;
}

/** Vrai si l'URL est http(s) et pointe vers un hôte local. */
export function isLocalTarget(urlLike) {
  try {
    const parsed = new URL(String(urlLike));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/** Message de refus, volontairement explicite et sans secret. */
export function remoteGuardMessage(urlLike) {
  let target = String(urlLike);
  try {
    const parsed = new URL(String(urlLike));
    target = parsed.origin;
  } catch {
    // URL illisible : on affiche la chaîne brute, bornée.
    target = target.slice(0, 200);
  }
  return [
    `REFUS : cible non locale (${target}).`,
    'Ce script de charge ne doit jamais marteler une base ou une API distante par accident.',
    'Pour une cible locale : utilisez http://localhost, http://127.0.0.1 ou http://[::1].',
    'Pour autoriser explicitement une cible distante (recette UNIQUEMENT) : ALLOW_REMOTE_LOAD=1.',
  ].join('\n');
}

/** Convertit une option `--clé valeur` ou `--clé=valeur`. */
function takeValue(argv, index, name) {
  const arg = argv[index];
  const eq = arg.indexOf('=');
  if (eq !== -1) return { value: arg.slice(eq + 1), next: index };
  if (index + 1 >= argv.length) throw new Error(`Option ${name} sans valeur`);
  return { value: argv[index + 1], next: index + 1 };
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${name} doit être un entier > 0 (reçu : ${value})`);
  }
  return number;
}

/**
 * Parse les arguments et applique les valeurs par défaut.
 * Ne lit que `LOAD_TOKEN` dans l'environnement (jamais affiché).
 */
export function parseLoadTestArgs(argv = [], env = {}) {
  const config = {
    url: DEFAULT_URL,
    path: DEFAULT_PATH,
    requests: DEFAULT_REQUESTS,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    token: env.LOAD_TOKEN || '',
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    const name = arg.split('=')[0];
    switch (name) {
      case '--url': {
        const { value, next } = takeValue(argv, i, name);
        config.url = value;
        i = next;
        break;
      }
      case '--path': {
        const { value, next } = takeValue(argv, i, name);
        config.path = value;
        i = next;
        break;
      }
      case '--requests': {
        const { value, next } = takeValue(argv, i, name);
        config.requests = positiveInteger(value, '--requests');
        i = next;
        break;
      }
      case '--concurrency': {
        const { value, next } = takeValue(argv, i, name);
        config.concurrency = positiveInteger(value, '--concurrency');
        i = next;
        break;
      }
      case '--timeout-ms': {
        const { value, next } = takeValue(argv, i, name);
        config.timeoutMs = positiveInteger(value, '--timeout-ms');
        i = next;
        break;
      }
      case '--token': {
        const { value, next } = takeValue(argv, i, name);
        config.token = value;
        i = next;
        break;
      }
      case '--dry-run':
        config.dryRun = true;
        break;
      case '--help':
      case '-h':
        config.help = true;
        break;
      default:
        throw new Error(`Option inconnue : ${arg}`);
    }
  }

  if (!config.path.startsWith('/')) {
    throw new Error(`--path doit commencer par / (reçu : ${config.path})`);
  }
  if (config.path.startsWith('//')) {
    throw new Error('--path ne peut pas être une URL absolue');
  }

  let parsed;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new Error(`--url invalide (reçu : ${config.url})`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('--url doit utiliser http:// ou https://');
  }

  return config;
}

/** Plan lisible du mode dry-run : aucune requête, aucun secret. */
export function dryRunPlan(config) {
  const target = new URL(config.path, config.url).toString();
  return {
    dryRun: true,
    target,
    method: 'GET',
    requests: config.requests,
    concurrency: Math.min(config.concurrency, config.requests),
    timeoutMs: config.timeoutMs,
    authorization: config.token ? 'Bearer [présent]' : 'aucune',
    note: 'Aucune requête envoyée. Retirer --dry-run pour exécuter.',
  };
}

/**
 * Percentile par rang le plus proche (nearest-rank), le plus simple à
 * expliquer dans un runbook : p95 = la valeur sous laquelle 95 % des mesures
 * tombent. Entrée vide → 0 (aucune mesure, pas NaN).
 */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const rank = Number(p);
  if (!Number.isFinite(rank) || rank <= 0) return 0;
  if (rank >= 100) return Math.max(...values);
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((rank / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(index, 0), sorted.length - 1)];
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Agrège des mesures déjà collectées. Fonction PURE : le runner et les tests
 * partagent exactement le même calcul.
 */
export function summarizeResults({ durations, statusCounts, errorCount, timeoutCount, wallMs, requests }) {
  const total = Array.isArray(durations) ? durations.length : 0;
  const seconds = Math.max(Number(wallMs) || 0, 0.001) / 1000;
  const failures = Number(errorCount || 0) + Number(timeoutCount || 0);
  const statuses = { ...(statusCounts || {}) };
  const non2xx = Object.entries(statuses).reduce(
    (sum, [status, count]) => (Number(status) >= 200 && Number(status) < 300 ? sum : sum + Number(count)),
    0,
  );
  return {
    total,
    requests: Number(requests ?? total),
    ok: failures + non2xx === 0,
    failures: failures + non2xx,
    errorCount: Number(errorCount || 0),
    timeoutCount: Number(timeoutCount || 0),
    non2xx,
    statusCounts: statuses,
    p50Ms: round(percentile(durations, 50)),
    p95Ms: round(percentile(durations, 95)),
    p99Ms: round(percentile(durations, 99)),
    maxMs: round(total ? Math.max(...durations) : 0),
    rps: round(Number(requests ?? total) / seconds, 2),
    wallMs: Math.round(Number(wallMs) || 0),
  };
}

/**
 * Exécute le charge. `fetchImpl` est injectable pour les tests ; en CLI c'est
 * le fetch global de Node 20. Aucune donnée n'est écrite, aucun retry n'est
 * fait : un échec doit être visible, pas lissé.
 */
export async function runLoadTest(config, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch indisponible : Node 20+ requis');
  }
  const now = options.now ?? (() => Date.now());
  const target = new URL(config.path, config.url).toString();
  const headers = config.token ? { Authorization: `Bearer ${config.token}` } : {};
  const durations = [];
  const statusCounts = {};
  let errorCount = 0;
  let timeoutCount = 0;
  let nextIndex = 0;
  const started = now();

  async function worker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= config.requests) return;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      const requestStarted = now();
      try {
        const response = await fetchImpl(target, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        // Consommer le corps libère la connexion keep-alive et évite que le
        // processus ne se termine avec des sockets en attente.
        await response.arrayBuffer().catch(() => undefined);
        durations.push(now() - requestStarted);
        statusCounts[response.status] = (statusCounts[response.status] || 0) + 1;
      } catch (error) {
        durations.push(now() - requestStarted);
        if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) timeoutCount += 1;
        else errorCount += 1;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const workers = Math.max(1, Math.min(config.concurrency, config.requests));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const wallMs = now() - started;

  return summarizeResults({ durations, statusCounts, errorCount, timeoutCount, wallMs, requests: config.requests });
}

/** Affichage humain du résumé (aucun jeton). */
export function formatSummary(summary, target) {
  const statuses = Object.entries(summary.statusCounts)
    .map(([status, count]) => `${status}×${count}`)
    .join(' ');
  return [
    `Cible        : ${target}`,
    `Requêtes     : ${summary.requests} en ${summary.wallMs} ms (${summary.rps} req/s)`,
    `Latence      : p50 ${summary.p50Ms} ms | p95 ${summary.p95Ms} ms | p99 ${summary.p99Ms} ms | max ${summary.maxMs} ms`,
    `Statuts      : ${statuses || 'aucun'}`,
    `Échecs       : ${summary.failures} (réseau ${summary.errorCount}, timeout ${summary.timeoutCount}, non-2xx ${summary.non2xx})`,
    `Résultat     : ${summary.ok ? 'OK' : 'ÉCHEC'}`,
  ].join('\n');
}

export const HELP = `Test de charge local (GET uniquement)

Usage : node scripts/load-test.mjs [options]

  --url <url>          Cible (défaut ${DEFAULT_URL})
  --path <chemin>      Chemin GET (défaut ${DEFAULT_PATH})
  --requests <n>       Nombre de requêtes (défaut ${DEFAULT_REQUESTS})
  --concurrency <n>    Requêtes simultanées (défaut ${DEFAULT_CONCURRENCY})
  --timeout-ms <n>     Timeout par requête (défaut ${DEFAULT_TIMEOUT_MS})
  --token <jeton>      Bearer (ou LOAD_TOKEN ; jamais affiché)
  --dry-run            Affiche le plan, n'envoie rien
  -h, --help           Cette aide

Garde-fou : toute cible non locale est refusée (code 2) sauf ALLOW_REMOTE_LOAD=1.
`;

/** Point d'entrée CLI. Retourne le code de sortie, ne l'applique pas. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  let config;
  try {
    config = parseLoadTestArgs(argv, env);
  } catch (error) {
    console.error(`Arguments invalides : ${error.message}\n`);
    console.error(HELP);
    return EXIT_GUARD;
  }

  if (config.help) {
    console.log(HELP);
    return EXIT_OK;
  }

  const allowRemote = env.ALLOW_REMOTE_LOAD === '1';
  if (!isLocalTarget(config.url) && !allowRemote) {
    console.error(remoteGuardMessage(config.url));
    return EXIT_GUARD;
  }
  if (!isLocalTarget(config.url)) {
    console.warn('AVERTISSEMENT : ALLOW_REMOTE_LOAD=1 — cible DISTANTE autorisée explicitement.');
    console.warn(`Cible : ${new URL(config.url).origin} — vérifiez qu'il ne s'agit pas de la production.`);
  }

  const target = new URL(config.path, config.url).toString();
  if (config.dryRun) {
    console.log(JSON.stringify(dryRunPlan(config), null, 2));
    return EXIT_OK;
  }

  // Un rappel visible : le script ne peut pas deviner la nature de la cible.
  console.log(`Test de charge GET ${target} — ${config.requests} requêtes, concurrence ${config.concurrency}.`);
  const summary = await runLoadTest(config);
  console.log(formatSummary(summary, target));
  return summary.ok ? EXIT_OK : EXIT_FAILURE;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const code = await main();
  process.exit(code);
}
