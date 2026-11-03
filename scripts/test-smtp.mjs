#!/usr/bin/env node
/**
 * Vérification / test manuel du SMTP du CRM.
 *
 * Usage :
 *   node scripts/test-smtp.mjs verify [--dry-run]
 *   node scripts/test-smtp.mjs send --to destinataire@example.com [--dry-run]
 *
 * `verify` ouvre une connexion et authentifie le compte SMTP sans envoyer de
 * message. `send` envoie un e-mail de test. `--dry-run` se contente d'afficher
 * la configuration résolue (hôte, port, TLS, expéditeur, destinataire) : aucune
 * connexion réseau n'est ouverte, aucun e-mail n'est envoyé.
 *
 * Variables lues (les mêmes que l'application) :
 *   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS,
 *   SMTP_FROM, SMTP_REPLY_TO, SMTP_REQUIRE_TLS, SMTP_TLS_MIN_VERSION
 *
 * SÉCURITÉ : le mot de passe et l'utilisateur SMTP ne sont JAMAIS affichés.
 * Les erreurs sont nettoyées avant impression pour qu'un message de serveur qui
 * recopierait un identifiant ne fuite pas dans un terminal ou un log CI.
 *
 * Ce script n'écrit rien en base et n'importe pas le serveur : il peut tourner
 * sur un poste d'exploitation sans DATABASE_URL.
 */
import nodemailer from 'nodemailer';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function truthy(value) {
  return TRUTHY.has(String(value ?? '').trim().toLowerCase());
}

function readConfig() {
  const host = String(process.env.SMTP_HOST ?? '').trim();
  const rawPort = String(process.env.SMTP_PORT ?? '587').trim();
  const port = Number(rawPort);
  const secure = truthy(process.env.SMTP_SECURE);
  const requireTls = truthy(process.env.SMTP_REQUIRE_TLS) && !secure;
  const user = String(process.env.SMTP_USER ?? '');
  const pass = String(process.env.SMTP_PASS ?? '');
  const from = String(process.env.SMTP_FROM ?? '').trim();
  const replyTo = String(process.env.SMTP_REPLY_TO ?? '').trim();
  const tlsMinVersion = String(process.env.SMTP_TLS_MIN_VERSION ?? '').trim();

  const problems = [];
  if (!host) problems.push('SMTP_HOST est absent');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) problems.push(`SMTP_PORT invalide (${rawPort})`);
  if (user && !pass) problems.push('SMTP_USER est défini mais SMTP_PASS est absent');
  if (!user && pass) problems.push('SMTP_PASS est défini mais SMTP_USER est absent');

  return { host, port, secure, requireTls, user, pass, from, replyTo, tlsMinVersion, problems };
}

/** Résumé SANS secret : ni mot de passe, ni valeur d'utilisateur. */
function describeConfig(config) {
  return [
    `  hôte        : ${config.host || '(absent)'}`,
    `  port        : ${Number.isFinite(config.port) ? config.port : '(invalide)'}`,
    `  chiffrement : ${config.secure ? 'TLS implicite (SMTP_SECURE)' : config.requireTls ? 'STARTTLS obligatoire (SMTP_REQUIRE_TLS)' : 'négocié avec le serveur'}`,
    `  auth        : ${config.user ? 'activée (identifiant masqué)' : 'désactivée'}`,
    `  expéditeur  : ${config.from || '(absent — repli sur SMTP_USER)'}`,
    `  reply-to    : ${config.replyTo || '(absent)'}`,
    `  TLS min     : ${config.tlsMinVersion || '(défaut Node)'}`,
  ].join('\n');
}

function createTransport(config) {
  const options = {
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
  };
  if (config.requireTls) options.requireTLS = true;
  if (config.tlsMinVersion) options.tls = { minVersion: config.tlsMinVersion };
  return nodemailer.createTransport(options);
}

/** Nettoie une erreur avant affichage : aucun secret ne doit y survivre. */
function safeErrorMessage(error, config) {
  let message = String(error?.message ?? error ?? 'erreur inconnue');
  if (config.pass) message = message.replaceAll(config.pass, '[REDACTED]');
  if (config.user) message = message.replaceAll(config.user, '[REDACTED]');
  return message.slice(0, 500);
}

/** Filet pour les erreurs hors du `try` principal : mêmes secrets masqués. */
function redactGlobalMessage(error) {
  let message = String(error?.message ?? error ?? 'erreur inconnue');
  for (const key of ['SMTP_PASS', 'SMTP_USER']) {
    const value = String(process.env[key] ?? '');
    if (value) message = message.replaceAll(value, '[REDACTED]');
  }
  return message.slice(0, 500);
}

function parseArgs(argv) {
  const parsed = { command: argv[0] ?? '', to: '', dryRun: false, help: false, errors: [] };
  for (let index = 1; index < argv.length; index += 1) {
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
    '  node scripts/test-smtp.mjs verify [--dry-run]',
    '  node scripts/test-smtp.mjs send --to destinataire@example.com [--dry-run]',
    '',
    '  verify   ouvre une connexion SMTP et authentifie le compte, sans envoyer.',
    '  send     envoie un e-mail de test au destinataire indiqué.',
    '  --dry-run  affiche la configuration résolue sans connexion ni envoi.',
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

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || !args.command) {
    console.log(usage());
    return 0;
  }

  if (args.command !== 'verify' && args.command !== 'send') {
    console.error(`Commande inconnue : ${args.command}`);
    console.error(usage());
    return 1;
  }

  for (const error of args.errors) console.error(error);
  if (args.errors.length > 0) return 1;

  const config = readConfig();
  console.log('Configuration SMTP résolue :');
  console.log(describeConfig(config));

  if (config.problems.length > 0) {
    console.error('\nConfiguration incomplète :');
    for (const problem of config.problems) console.error(`  - ${problem}`);
    // En dry-run, l'affichage de la configuration est justement le but : on
    // n'échoue pas pour une variable absente, on la signale.
    if (!args.dryRun) return 1;
  }

  if (args.command === 'verify' && args.dryRun) {
    console.log('\nAucune connexion SMTP effectuée (--dry-run).');
    return 0;
  }

  if (args.command === 'send') {
    if (!args.to) {
      console.error('\nDestinataire manquant : utilisez --to destinataire@example.com');
      return 1;
    }
    if (!EMAIL_RE.test(args.to)) {
      console.error(`\nDestinataire invalide : ${args.to}`);
      return 1;
    }
    if (args.dryRun) {
      console.log(`\nAucun e-mail envoyé (--dry-run). Destinataire prévu : ${args.to}`);
      return 0;
    }
  }

  if (config.problems.length > 0) return 1;

  const transporter = createTransport(config);

  try {
    if (args.command === 'verify') {
      await transporter.verify();
      console.log('\nSMTP OK — connexion et authentification vérifiées, aucun e-mail envoyé.');
      return 0;
    }

    const sentAt = new Date().toISOString();
    const from = config.from || config.user || 'crm@localhost';
    const subject = `Test SMTP CRM — ${sentAt}`;
    const info = await transporter.sendMail({
      from,
      to: args.to,
      ...(config.replyTo ? { replyTo: config.replyTo } : {}),
      subject,
      text: [
        'Ce message est un test de la configuration SMTP du CRM.',
        `Envoyé le ${sentAt}.`,
        'Aucune action n’est requise.',
      ].join('\n'),
      html: `<p>Ce message est un test de la configuration SMTP du CRM.</p><p>Envoyé le ${escapeHtml(sentAt)}.</p><p>Aucune action n’est requise.</p>`,
    });

    console.log('\nE-mail de test envoyé.');
    console.log(`  destinataire : ${args.to}`);
    console.log(`  message-id   : ${info?.messageId ?? '(non fourni)'}`);
    console.log(`  acceptés     : ${Array.isArray(info?.accepted) ? info.accepted.length : 0}`);
    console.log(`  rejetés      : ${Array.isArray(info?.rejected) ? info.rejected.length : 0}`);
    return Array.isArray(info?.rejected) && info.rejected.length > 0 ? 1 : 0;
  } catch (error) {
    console.error('\nÉchec SMTP :');
    console.error(`  ${safeErrorMessage(error, config)}`);
    return 1;
  } finally {
    transporter.close?.();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    // Dernier filet : même une erreur inattendue ne doit pas imprimer la config.
    console.error('Échec inattendu du test SMTP :', redactGlobalMessage(error));
    process.exitCode = 1;
  });
