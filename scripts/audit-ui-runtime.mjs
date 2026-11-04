#!/usr/bin/env node
/**
 * Audit runtime de la navigation et du rendu.
 *
 * Se connecte à l'application, visite toutes les routes déclarées et vérifie :
 *   - que la page rend du contenu (pas d'écran blanc ni d'error boundary) ;
 *   - qu'aucune requête API ne renvoie 5xx ;
 *   - qu'aucune erreur console / exception React n'est émise ;
 *   - que chaque lien interne du DOM pointe vers une route connue.
 *
 * Ne clique pas sur les boutons d'action : l'audit statique
 * (scripts/audit-ui-wiring.mjs) garantit déjà qu'ils portent un handler, et un
 * clic réel sur « Supprimer » ou « Envoyer » doit rester une décision humaine.
 *
 * Usage :
 *   APP_URL=http://localhost:5173 \
 *   CRM_EMAIL=admin@crm.com CRM_PASSWORD=admin123 \
 *   node scripts/audit-ui-runtime.mjs
 *
 * Sortie : rapport lisible + code 1 si au moins une anomalie.
 */
import puppeteer from 'puppeteer';

const APP = (process.env.APP_URL || 'http://localhost:5173').replace(/\/$/, '');
const EMAIL = process.env.CRM_EMAIL;
const PASSWORD = process.env.CRM_PASSWORD;
const HEADLESS = process.env.HEADLESS !== 'false';

if (!EMAIL || !PASSWORD) {
  console.error('CRM_EMAIL et CRM_PASSWORD sont requis.');
  process.exit(2);
}

/** Routes déclarées dans src/routes (agent + manager + admin + features). */
const ALL_ROUTES = [
  '/', '/affaires', '/contacts', '/calls', '/followups', '/referrals',
  '/today', '/terrain', '/settings', '/phoning', '/chat', '/coaching',
  '/training', '/manager', '/import', '/users', '/admin/pilotage',
  '/admin/live', '/admin/formation', '/admin/production', '/admin/catalogue',
  '/admin/conformite', '/admin/moderation', '/admin/health',
  '/admin/scripts', '/admin/campaigns',
];
const ROUTES = process.env.ROUTES
  ? process.env.ROUTES.split(',').map((route) => route.trim()).filter(Boolean)
  : ALL_ROUTES;

const PUBLIC_ROUTES = ['/login', '/forgot-password'];

const browser = await puppeteer.launch({ headless: HEADLESS ? 'shell' : false, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });

const problems = [];
const warnings = [];
const pageErrors = [];
const consoleErrors = [];

page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 200)));
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  const text = message.text();
  // Le navigateur loggue « Failed to load resource » pour chaque 4xx/5xx ;
  // le handler `response` ci-dessous porte déjà l'URL et le statut.
  if (text.startsWith('Failed to load resource')) return;
  consoleErrors.push(text.slice(0, 200));
});
page.on('response', (response) => {
  const url = response.url();
  const status = response.status();
  if (!url.includes('/api/') || status < 400) return;
  // Quota SSE : chaque rechargement de page demande un jeton de flux. En audit
  // local (React StrictMode + navigation rapide) on dépasse le quota de 30/15
  // min. Ce n'est pas une panne de l'écran, seulement le flux temps réel.
  if (status === 429 && url.includes('/auth/stream-token')) {
    warnings.push(`429 quota SSE (${url.replace(APP, '')})`);
    return;
  }
  if (status >= 500) problems.push(`API ${status} ${url.replace(APP, '')}`);
});

const settle = async () => {
  await page.waitForNetworkIdle({ timeout: 15_000, idleTime: 400 }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 250));
};

// --- Connexion -------------------------------------------------------------
await page.goto(`${APP}/login`, { waitUntil: 'networkidle2', timeout: 60_000 });
await page.type('input[type="email"]', EMAIL);
await page.type('input[type="password"]', PASSWORD);
await Promise.all([
  page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30_000 }).catch(() => {}),
  page.click('button[type="submit"]'),
]);
await settle();

const afterLogin = new URL(page.url()).pathname;
if (afterLogin === '/login') {
  const errorText = await page.$eval('body', (el) => el.innerText.slice(0, 300)).catch(() => '');
  console.error(`Connexion échouée (toujours sur /login).\n${errorText}`);
  await browser.close();
  process.exit(1);
}
console.log(`Connecté en tant que ${EMAIL} → ${afterLogin}`);

// --- Parcours des routes ---------------------------------------------------
const visited = [];
for (const route of ROUTES) {
  const before = { errors: pageErrors.length, console: consoleErrors.length, problems: problems.length };
  const response = await page.goto(`${APP}${route}`, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => null);
  await settle();

  const finalPath = new URL(page.url()).pathname;
  const body = await page.$eval('body', (el) => el.innerText).catch(() => '');
  const buttons = await page.$$eval('button', (els) => els.length).catch(() => 0);
  const links = await page.$$eval('a[href]', (els) => els.length).catch(() => 0);

  const blank = body.trim().length < 40;
  const boundary = /une erreur est survenue|something went wrong|application error/i.test(body);
  const redirected = finalPath !== route && !(route === '/' && finalPath === '/');
  const newProblems = problems.slice(before.problems);
  const newPageErrors = pageErrors.slice(before.errors);
  const newConsole = consoleErrors.slice(before.console);

  if (!response || response.status() >= 400) problems.push(`${route} → HTTP ${response?.status() ?? 'network error'}`);
  if (blank) problems.push(`${route} → page vide`);
  if (boundary) problems.push(`${route} → error boundary affichée`);
  if (newProblems.length) problems.push(`${route} → ${newProblems.join(' | ')}`);
  if (newPageErrors.length) problems.push(`${route} → exception: ${newPageErrors.join(' | ')}`);
  if (newConsole.length) problems.push(`${route} → console: ${newConsole.join(' | ')}`);

  visited.push({ route, finalPath, buttons, links, status: response?.status() ?? 0, redirected });
}

// --- Liens internes --------------------------------------------------------
await page.goto(`${APP}/`, { waitUntil: 'networkidle2', timeout: 60_000 });
await settle();
const hrefs = await page.$$eval('a[href]', (els) => els.map((el) => el.getAttribute('href')).filter(Boolean));
const internal = [...new Set(hrefs.filter((href) => href.startsWith('/') && !href.startsWith('//')))];
const known = new Set(ALL_ROUTES);

const unknown = [];
for (const href of internal) {
  const path = href.split('?')[0].split('#')[0];
  const dynamic =
    /^\/contacts\/[^/]+$/.test(path) ||
    /^\/admin\/agents\/[^/]+$/.test(path) ||
    /^\/reset-password\/[^/]+$/.test(path) ||
    /^\/invitation\/[^/]+$/.test(path) ||
    /^\/set-password\/[^/]+$/.test(path);
  if (!known.has(path) && !dynamic) unknown.push(jsonifyHref(href));
}

function jsonifyHref(href) {
  return JSON.stringify(href);
}

// --- Rapport ---------------------------------------------------------------
console.log('');
console.log('Route'.padEnd(24), 'HTTP', 'Btns', 'Links', 'Note');
for (const item of visited) {
  const note = item.redirected ? `→ ${item.finalPath}` : '';
  console.log(
    item.route.padEnd(24),
    String(item.status).padEnd(4),
    String(item.buttons).padEnd(4),
    String(item.links).padEnd(5),
    note,
  );
}

console.log('');
console.log(`Liens internes distincts : ${internal.length}`);
if (unknown.length) {
  console.log('Liens vers des routes inconnues :');
  for (const href of unknown) console.log(`  ${href}`);
}

console.log('');
if (warnings.length) {
  console.log(`${warnings.length} avertissement(s) (quota SSE local, sans impact rendu) :`);
  for (const warning of [...new Set(warnings)]) console.log(`  ! ${warning}`);
  console.log('');
}
if (problems.length) {
  console.log(`${problems.length} anomalie(s) :`);
  for (const problem of problems) console.log(`  ✗ ${problem}`);
} else {
  console.log('✓ Aucune anomalie : toutes les routes rendent, aucun 5xx, aucune erreur console.');
}

await browser.close();
process.exit(problems.length ? 1 : 0);
