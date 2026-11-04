#!/usr/bin/env node
/**
 * Test manuel de l'envoi d'e-mail du CRM.
 *
 * Usage :
 *   node scripts/test-email.mjs --to destinataire@example.com [--dry-run]
 *
 * Transport :
 *   - `BREVO_API_KEY` défini → API HTTP Brevo (HTTPS 443), utilisée en
 *     production sur Railway où les ports SMTP sortants sont bloqués ;
 *   - sinon `SMTP_HOST` → nodemailer SMTP (dev/local).
 *
 * `--dry-run` affiche le transport et les en-têtes résolus sans aucune
 * connexion réseau. Aucun secret n'est imprimé : la clé API et le mot de passe
 * SMTP sont seulement signalés comme présents, et les erreurs sont nettoyées
 * avant affichage.
 *
 * Variables lues : BREVO_API_KEY, SMTP_HOST, SMTP_PORT, SMTP_SECURE,
 * SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_REPLY_TO.
 *
 * Ce script n'écrit rien en base et n'importe pas le serveur : il peut tourner
 * sur un poste d'exploitation sans DATABASE_URL.
 */
import nodemailer from 'nodemailer';

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const BREVO_TIMEOUT_MS = 15_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function truthy(value) {
  return TRUTHY.has(String(value ?? '').trim().toLowerCase());
}

/** `"Nom" <adresse>`, `Nom <adresse>` ou adresse nue. */
function parseSender(raw, fallback = 'crm@localhost') {
  const value = String(raw ?? '').trim();
  if (!value) return { email: fallback };
  const match = value.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (!match) return { email: value };
  const name = match[1].trim().replace(/^"(.*)"$/, '$1').trim();
  const email = match[2].trim() || fallback;
  return name ? { name, email } : { email };
}

function readConfig() {
  const apiKey = String(process.env.BREVO_API_KEY ?? '').trim();
  const host = String(process.env.SMTP_HOST ?? '').trim();
  const rawPort = String(process.env.SMTP_PORT ?? '587').trim();
  const port = Number(rawPort);
  const secure = truthy(process.env.SMTP_SECURE);
  const user = String(process.env.SMTP_USER ?? '');
  const pass = String(process.env.SMTP_PASS ?? '');
  const from = String(process.env.SMTP_FROM ?? '').trim();
  const replyToRaw = String(process.env.SMTP_REPLY_TO ?? '').trim();

  const mode = apiKey ? 'brevo' : host ? 'smtp' : 'none';
  const problems = [];
  if (mode === 'none') {
    problems.push('BREVO_API_KEY est absent et SMTP_HOST est absent');
  }
  if (mode === 'smtp') {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) problems.push(`SMTP_PORT invalide (${rawPort})`);
    if (user && !pass) problems.push('SMTP_USER est défini mais SMTP_PASS est absent');
    if (!user && pass) problems.push('SMTP_PASS est défini mais SMTP_USER est absent');
  }

  return {
    mode,
    apiKey,
    host,
    port,
    secure,
    user,
    pass,
    sender: parseSender(from || user),
    replyTo: replyToRaw ? parseSender(replyToRaw) : null,
    problems,
  };
}

/** Résumé SANS secret : ni clé API, ni utilisateur/mot de passe SMTP. */
function describeConfig(config) {
  const transport =
    config.mode === 'brevo'
      ? 'API Brevo (HTTPS, port 443)'
      : config.mode === 'smtp'
        ? `SMTP ${config.host}:${Number.isFinite(config.port) ? config.port : '(invalide)'}${config.secure ? ' (TLS implicite)' : ''}`
        : '(aucun — BREVO_API_KEY et SMTP_HOST absents)';
  const sender = config.sender.name
    ? `${config.sender.name} <${config.sender.email}>`
    : config.sender.email;
  return [
    `  transport   : ${transport}`,
    `  clé API     : ${config.apiKey ? 'présente (masquée)' : 'absente'}`,
    `  auth SMTP   : ${config.user ? 'activée (identifiant masqué)' : 'désactivée'}`,
    `  expéditeur  : ${sender}`,
    `  reply-to    : ${config.replyTo ? (config.replyTo.name ? `${config.replyTo.name} <${config.replyTo.email}>` : config.replyTo.email) : '(absent)'}`,
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { to: '', dryRun: false, help: false, errors: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--to') {
      parsed.to = String(argv[index + 1] ?? '').trim();
      index += 1;
    } else if (arg.startsWith('--to=')) {
      parsed.to = arg.slice('--to='.length).trim();
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else {
      parsed.errors.push(`Option inconnue : ${arg}`);
    }
  }
  return parsed;
}

function usage() {
  return [
    'Usage :',
    '  node scripts/test-email.mjs --to destinataire@example.com [--dry-run]',
    '',
    '  --to       destinataire du message de test (obligatoire pour envoyer).',
    '  --dry-run  affiche le transport résolu, sans connexion ni envoi.',
    '',
    'Transport : API HTTP Brevo si BREVO_API_KEY est défini, sinon SMTP',
    '(SMTP_HOST). Railway bloque les ports SMTP 587/465/2525 : la production',
    'doit utiliser BREVO_API_KEY.',
  ].join('\n');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Ne recopie que le statut et le champ `message` : jamais le corps brut. */
function brevoErrorMessage(status, body, apiKey) {
  let detail = '';
  try {
    const parsed = JSON.parse(body);
    detail = String(parsed?.message ?? parsed?.code ?? '');
  } catch {
    // Corps non JSON : on ne le recopie pas, il peut refléter la requête.
  }
  detail = detail
    .replaceAll(apiKey, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 160);
  return `Brevo HTTP ${status}${detail ? `: ${detail}` : ''}`;
}

async function sendWithBrevo(config, to, subject, html) {
  const payload = {
    sender: config.sender,
    to: [{ email: to }],
    subject,
    htmlContent: html,
  };
  if (config.replyTo) payload.replyTo = config.replyTo;

  const response = await fetch(BREVO_API_URL, {
    method: 'POST',
    headers: {
      'api-key': config.apiKey,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(brevoErrorMessage(response.status, await response.text(), config.apiKey));
  }
  const result = await response.json().catch(() => ({}));
  return { id: result?.messageId ?? '(non fourni)' };
}

async function sendWithSmtp(config, to, subject, html) {
  const options = {
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
  };
  const transporter = nodemailer.createTransport(options);
  try {
    const info = await transporter.sendMail({
      from: config.sender.name
        ? `${config.sender.name} <${config.sender.email}>`
        : config.sender.email,
      to,
      ...(config.replyTo ? { replyTo: config.replyTo } : {}),
      subject,
      html,
    });
    return { id: info?.messageId ?? '(non fourni)' };
  } finally {
    transporter.close?.();
  }
}

/** Nettoie une erreur avant affichage : aucun secret ne doit y survivre. */
function safeErrorMessage(error, config) {
  let message = String(error?.message ?? error ?? 'erreur inconnue');
  for (const secret of [config.apiKey, config.pass, config.user]) {
    if (secret) message = message.replaceAll(secret, '[REDACTED]');
  }
  return message.replace(/[\r\n\t]+/g, ' ').slice(0, 500);
}

/** Filet hors `try` principal : mêmes secrets masqués. */
function redactGlobalMessage(error) {
  let message = String(error?.message ?? error ?? 'erreur inconnue');
  for (const key of ['BREVO_API_KEY', 'SMTP_PASS', 'SMTP_USER']) {
    const value = String(process.env[key] ?? '');
    if (value) message = message.replaceAll(value, '[REDACTED]');
  }
  return message.replace(/[\r\n\t]+/g, ' ').slice(0, 500);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(usage());
    return 0;
  }
  for (const error of args.errors) console.error(error);
  if (args.errors.length > 0) {
    console.error(usage());
    return 2;
  }

  const config = readConfig();
  console.log('Configuration e-mail résolue :');
  console.log(describeConfig(config));

  if (config.problems.length > 0) {
    console.error('\nConfiguration incomplète :');
    for (const problem of config.problems) console.error(`  - ${problem}`);
    if (config.mode === 'none') {
      console.error('  Railway bloque le SMTP sortant : utiliser BREVO_API_KEY.');
    }
    // En dry-run, l'affichage de la configuration est le but : on n'échoue pas.
    if (!args.dryRun) return 1;
  }

  if (!args.to) {
    if (args.dryRun) {
      console.log('\nAucun destinataire (--to absent) ; aucun e-mail envoyé (--dry-run).');
      return 0;
    }
    console.error('\nDestinataire manquant : utilisez --to destinataire@example.com');
    return 2;
  }
  if (!EMAIL_RE.test(args.to)) {
    console.error(`\nDestinataire invalide : ${args.to}`);
    return 2;
  }

  if (args.dryRun) {
    console.log(`\nAucun e-mail envoyé (--dry-run). Destinataire prévu : ${args.to}`);
    return 0;
  }

  if (config.mode === 'none') return 1;

  const sentAt = new Date().toISOString();
  const subject = `Test e-mail CRM — ${sentAt}`;
  const html = `<p>Ce message est un test de la configuration e-mail du CRM.</p><p>Envoyé le ${escapeHtml(sentAt)} par ${escapeHtml(config.mode === 'brevo' ? 'l’API Brevo' : 'SMTP')}.</p><p>Aucune action n’est requise.</p>`;

  try {
    const result =
      config.mode === 'brevo'
        ? await sendWithBrevo(config, args.to, subject, html)
        : await sendWithSmtp(config, args.to, subject, html);

    console.log('\nE-mail de test envoyé.');
    console.log(`  transport    : ${config.mode === 'brevo' ? 'API Brevo' : 'SMTP'}`);
    console.log(`  destinataire : ${args.to}`);
    console.log(`  message-id   : ${result.id}`);
    return 0;
  } catch (error) {
    console.error('\nÉchec de l’envoi :');
    console.error(`  ${safeErrorMessage(error, config)}`);
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    // Dernier filet : même une erreur inattendue ne doit pas imprimer la config.
    console.error('Échec inattendu du test e-mail :', redactGlobalMessage(error));
    process.exitCode = 1;
  });
