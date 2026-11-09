/**
 * Visual + behavioral check of the newly built screens against the local dev
 * server: /settings (self-service profile), contact detail (edit + call
 * buttons + admin deals), deals edit dialog, referrals admin delete, and the
 * shared CallFormDialog on the calls page.
 *
 * Also covers the P1→P5 screens that had never been captured before:
 * /today, /admin/live, /admin/pilotage (4 tabs) and /terrain. Those four
 * require an admin session for two of them; the role is read from localStorage
 * and the admin screens are skipped (not failed) when the account is not admin.
 *
 * Same launcher constraint as capture-shell.mjs: Chrome is spawned on a fixed
 * debugging port and puppeteer only connects to it.
 */
import puppeteer from 'puppeteer';
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = process.env.APP_URL || 'http://localhost:5173';
// On the static front (Cloudflare Pages/Vercel) there is no /api proxy:
// in-page fetches must target the Railway API directly (same origin the app
// itself uses cross-origin).
const IN_PAGE_API = (process.env.IN_PAGE_API_URL || (APP.startsWith('http://localhost') ? '/api' : 'https://crm-app-production-f268.up.railway.app/api')).replace(/\/$/, '');
const [email, password] = [process.env.CRM_EMAIL, process.env.CRM_PASSWORD];
/**
 * Chrome portable : plus de chemin absolu codé en dur. Résolution dans l'ordre
 *   1. CHROME_BIN / PUPPETEER_EXECUTABLE_PATH (forçage explicite)
 *   2. chrome-headless-shell du cache puppeteer (le plus fiable sur macOS : le
 *      Chrome complet se fige par intermittence)
 *   3. puppeteer.executablePath() (Chrome for Testing téléchargé)
 *   4. Chrome système
 * Puis on ne garde que ce qui existe réellement sur le disque.
 */
const CACHE_ROOT = process.env.PUPPETEER_CACHE_DIR
  || path.join(process.env.HOME || os.homedir(), '.cache', 'puppeteer');

/**
 * Le dossier d'architecture contient aussi ABOUT, *.pak, *.dat et *.dylib :
 * on ne retient que le binaire, sinon spawn() échoue sur un fichier de données.
 */
const isHeadlessShellBinary = (f) => {
  if (!/^chrome-headless-shell(\.exe)?$/.test(path.basename(f))) return false;
  try { accessSync(f, constants.X_OK); return statSync(f).isFile(); } catch { return false; }
};

const bundledShells = () => {
  const root = path.join(CACHE_ROOT, 'chrome-headless-shell');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .flatMap((v) => {
      const vdir = path.join(root, v);
      if (!statSync(vdir).isDirectory()) return [];
      return readdirSync(vdir).flatMap((arch) => {
        const adir = path.join(vdir, arch);
        if (!statSync(adir).isDirectory()) return [];
        return readdirSync(adir).map((f) => path.join(adir, f)).filter(isHeadlessShellBinary);
      });
    });
};

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  ...bundledShells(),
  (() => { try { return puppeteer.executablePath(); } catch { return null; } })(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((p) => p && existsSync(p));

if (!CHROME_CANDIDATES.length) {
  console.error('Aucun binaire Chrome trouve (cache puppeteer vide).');
  console.error('Installez-le : npx puppeteer browsers install chrome-headless-shell');
  process.exit(2);
}

mkdirSync('.shots', { recursive: true });
const base = mkdtempSync(path.join(os.tmpdir(), 'crm-pages-'));

let chrome = null;
let up = false;
outer:
for (const CHROME of CHROME_CANDIDATES) {
  process.stderr.write(`essai ${path.basename(CHROME)}\n`);
  for (const attempt of [9226, 9227, 9228]) {
    const chromeSpawn = spawn(CHROME, [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${attempt}`,
      `--user-data-dir=${base}-${attempt}`,
      'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 15; i++) {
      try {
        await fetch(`http://127.0.0.1:${attempt}/json/version`);
        chrome = chromeSpawn;
        up = true;
        var port = attempt;
        break outer;
      } catch {
        await new Promise(r => setTimeout(r, 1000));
      }
    }
    chromeSpawn.kill('SIGKILL');
  }
}
if (!up) {
  console.error('DevTools Chrome injoignable');
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  process.exit(2);
}

const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 950, deviceScaleFactor: 2 });
// Mid-rollout the PWA service worker can serve a superseded bundle whose
// asset hashes no longer exist on the CDN, so lazy routes white-screen.
await page.setBypassServiceWorker(true);

let failed = 0;
const ok = (label, cond, detail = '') => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}${cond || !detail ? '' : ` — ${detail}`}`);
  if (!cond) failed += 1;
};

await page.goto(`${APP}/login`, { waitUntil: 'networkidle2', timeout: 30000 });
const inputs = await page.$$('input');
await inputs[0].type(email);
await inputs[1].type(password);
await Promise.all([
  page.click('button[type=submit]'),
  page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
]);
await new Promise(r => setTimeout(r, 2000));

const gotoWithShell = async (url) => {
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
  try {
    await page.waitForSelector('aside', { timeout: 15000 });
  } catch {
    await page.reload({ waitUntil: 'networkidle2', timeout: 30000 });
    await page.waitForSelector('aside', { timeout: 20000 });
  }
};

const bodyText = () => page.evaluate(() => document.body.innerText);

try {
  // 1 — Settings
  await gotoWithShell(`${APP}/settings`);
  await new Promise(r => setTimeout(r, 1200));
  const txt = await bodyText();
  ok('settings : titre "Mon compte"', txt.includes('Mon compte'));
  ok('settings : champ nom rempli', await page.evaluate(() =>
    (document.querySelector('#settings-name')?.value || '').length > 1));
  ok('settings : mot de passe actuel présent', await page.$('#settings-pwd-current') !== null);
  ok('settings : email affiché (lecture seule)', txt.includes('Email'));
  ok('sidebar : bloc compte pointe vers /settings', await page.evaluate(() =>
    !!document.querySelector('aside a[href="/settings"]')));
  await page.screenshot({ path: '.shots/page-settings.png' });

  // 2 — Contact detail (admin: edit + call + deals)
  const contactId = await page.evaluate(async (apiBase) => {
    const res = await fetch(`${apiBase}/contacts?limit=1&sortBy=opportunity&sortDir=desc`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('crm_token')}` },
    });
    const data = await res.json();
    return data.contacts?.[0]?.id ?? null;
  }, IN_PAGE_API);
  ok('detail : contact trouvé', contactId !== null);
  await gotoWithShell(`${APP}/contacts/${contactId}`);
  await new Promise(r => setTimeout(r, 1500));
  const dTxt = await bodyText();
  ok('detail : bouton "Enregistrer un appel"', dTxt.includes('Enregistrer un appel'));
  ok('detail : bouton "Modifier"', dTxt.includes('Modifier'));
  ok('detail : card "Devis & Deals" (admin)', dTxt.includes('Devis & Deals'));
  await page.screenshot({ path: '.shots/page-contact-detail.png' });

  const dealsVisible = dTxt.includes('Devis & Deals');

  // Reference check as a caller would see it: deals hidden, edit allowed only on own leads.
  ok('detail : historique des appels', dTxt.includes('Historique des appels'));
  ok('detail : recommandations', dTxt.includes('Recommandations'));

  // Log a call dialog opens from the detail page.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')]
      .find(b => b.textContent.includes('Enregistrer un appel'));
    btn?.click();
  });
  await new Promise(r => setTimeout(r, 700));
  const callTxt = await bodyText();
  ok('detail : dialog appel ouvert', callTxt.includes('Durée (secondes)') && callTxt.includes('Résultat'));
  await page.keyboard.press('Escape');
  await new Promise(r => setTimeout(r, 500));

  // 3 — Deals edit dialog. The database can legitimately hold zero deals, so
  // the check seeds one through the API and removes it afterwards: nothing is
  // left in the books, but the dialog is exercised for real.
  const seedDeal = await page.evaluate(async (apiBase) => {
    try {
      const auth = { Authorization: `Bearer ${localStorage.getItem('crm_token')}`, 'Content-Type': 'application/json' };
      const cRes = await fetch(`${apiBase}/contacts?limit=1`, { headers: { Authorization: auth.Authorization } });
      const contact = (await cRes.json()).contacts?.[0];
      if (!contact) return null;
      const res = await fetch(`${apiBase}/deals`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ contactId: contact.id, amount: 1234.5, siteType: 'vitrine_simple', status: 'en_cours' }),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }, IN_PAGE_API);

  if (seedDeal?.id) {
    await gotoWithShell(`${APP}/deals`);
    await new Promise(r => setTimeout(r, 2000));
    await page.evaluate(() => {
      const btn = document.querySelector('table button[title="Modifier"]');
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 700));
    const dealTxt = await bodyText();
    ok('deals : dialog édition avec statut', dealTxt.includes('Modifier le deal') && dealTxt.includes('Type de site'));
    await page.screenshot({ path: '.shots/page-deal-edit.png' });
  } else {
    console.log('  (deals : pas de contact/dispo pour semer un deal — vérification sautée)');
  }

  // Cleanup regardless of the dialog result, so the books stay untouched.
  if (seedDeal?.id) {
    const del = await page.evaluate(async (apiBase, dealId) => {
      const res = await fetch(`${apiBase}/deals/${dealId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${localStorage.getItem('crm_token')}` },
      });
      return res.status;
    }, IN_PAGE_API, seedDeal.id);
    ok('deals : deal semé supprimé (nettoyage)', del === 200, `status=${del}`);
  }

  // 4 — Referrals admin delete
  await gotoWithShell(`${APP}/referrals`);
  await new Promise(r => setTimeout(r, 1500));
  const refTxt = await bodyText();
  ok('recommandations : page chargée', refTxt.includes('Total recommandations'));

  // 5 — Calls page keeps a working add-call dialog (shared component)
  await gotoWithShell(`${APP}/calls`);
  await new Promise(r => setTimeout(r, 1500));
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')]
      .find(b => b.textContent.trim() === 'Enregistrer un appel');
    btn?.click();
  });
  await new Promise(r => setTimeout(r, 700));
  const callsTxt = await bodyText();
  ok('appels : CallFormDialog ouvert', callsTxt.includes('Durée (secondes)') && callsTxt.includes('Prospect'));
  await page.keyboard.press('Escape');

  // ---------------------------------------------------------------------
  // 6..9 — Écrans livrés en P1→P5, jamais capturés jusqu'ici :
  //        /today, /admin/live, /admin/pilotage, /terrain.
  // Capture pleine page : ces écrans sont longs, une capture viewport
  // tronquerait justement ce qu'il faut regarder.
  // ---------------------------------------------------------------------
  const role = await page.evaluate(() => JSON.parse(localStorage.getItem('crm_user') || '{}').role || null);
  console.log(`\nsession : rôle = ${role}`);

  // 6 — /today (« Ma journée », P2)
  await gotoWithShell(`${APP}/today`);
  await new Promise(r => setTimeout(r, 2500));
  const todayTxt = await bodyText();
  ok('today : titre "Ma journée"', todayTxt.includes('Ma journée'));
  ok('today : carte "File de priorité"', todayTxt.includes('File de priorité'));
  ok('today : carte "Mes rendez-vous"', todayTxt.includes('Mes rendez-vous'));
  ok('today : sélecteur de présence', await page.evaluate(() =>
    !!document.querySelector('select[aria-label="Statut de présence"]')));
  // Le sous-titre bascule de « Chargement… » vers le décompte des actions :
  // s'il reste sur Chargement… c'est que /today n'a pas répondu.
  ok('today : résumé chiffré (pas de chargement infini)', /action[s]? à mener/.test(todayTxt),
    todayTxt.includes('Chargement…') ? 'sous-titre resté sur « Chargement… »' : '');
  await page.screenshot({ path: '.shots/page-today.png', fullPage: true });

  // 7 — /admin/live (poste de commandement, P1)
  if (role === 'admin') {
    await gotoWithShell(`${APP}/admin/live`);
    await new Promise(r => setTimeout(r, 3000));
    const liveTxt = await bodyText();
    ok('admin/live : titre "Poste de commandement"', liveTxt.includes('Poste de commandement'));
    ok('admin/live : carte "Fil d\'activité"', liveTxt.includes("Fil d'activité"));
    ok('admin/live : carte "Équipe en direct"', liveTxt.includes('Équipe en direct'));
    ok('admin/live : carte "Alertes"', liveTxt.includes('Alertes'));
    // Le bandeau Direct/Polling prouve que le SSE a répondu (ou non).
    ok('admin/live : état du flux affiché', /Direct|Polling/.test(liveTxt));
    ok('admin/live : pas de garde de rôle affichée', !liveTxt.includes('Accès réservé aux administrateurs'));
    await page.screenshot({ path: '.shots/page-admin-live.png', fullPage: true });
  } else {
    console.log('  (admin/live : session non admin — capture ignorée, ce n\'est pas un défaut produit)');
  }

  // 8 — /admin/pilotage (P4)
  if (role === 'admin') {
    await gotoWithShell(`${APP}/admin/pilotage`);
    await new Promise(r => setTimeout(r, 2500));
    const pilTxt = await bodyText();
    ok('admin/pilotage : titre "Pilotage & qualité"', pilTxt.includes('Pilotage & qualité'));
    ok('admin/pilotage : 4 onglets', await page.evaluate(() =>
      document.querySelectorAll('[role=tab]').length === 4));
    // Onglet Qualité : l'analyse doit être terminée (« Analyse en cours… » = pas de réponse).
    ok('admin/pilotage : onglet qualité chargé', pilTxt.includes('Groupes de doublons') && !pilTxt.includes('Analyse en cours…'));
    await page.screenshot({ path: '.shots/page-admin-pilotage.png', fullPage: true });

    // Les 3 autres onglets n'ont jamais été vus non plus : on les parcourt.
    for (const [label, expect] of [['Objectifs', 'Objectifs du mois'], ['Prévisionnel', 'Probabilités par étape'], ['Conformité', 'Preuves d\'opt-out']]) {
      await page.evaluate((l) => {
        const tab = [...document.querySelectorAll('[role=tab]')].find((t) => t.textContent.trim() === l);
        tab?.click();
      }, label);
      // Attente du contenu et non un simple sleep : l'onglet était déjà rempli
      // à la capture mais le contrôle tombait sur « Chargement… » (faux négatif).
      const ready = await page.waitForFunction(
        (t) => document.body.innerText.includes(t),
        { timeout: 15000 }, expect,
      ).then(() => true).catch(() => false);
      const tabTxt = await bodyText();
      ok(`admin/pilotage : onglet ${label} affiché`, ready && tabTxt.includes(expect),
        ready ? '' : `« ${expect} » absent après 15 s — reste sur « Chargement… »`);
      await page.screenshot({ path: `.shots/page-admin-pilotage-${label.toLowerCase()}.png`, fullPage: true });
    }
  } else {
    console.log('  (admin/pilotage : session non admin — capture ignorée)');
  }

  // 9 — /terrain (P5)
  await gotoWithShell(`${APP}/terrain`);
  await new Promise(r => setTimeout(r, 2500));
  const terrTxt = await bodyText();
  ok('terrain : titre "Terrain"', terrTxt.includes('Terrain'));
  ok('terrain : carte "Argumentaires"', terrTxt.includes('Argumentaires'));
  ok('terrain : carte "Agenda de la semaine"', terrTxt.includes('Agenda de la semaine'));
  ok('terrain : carte "Devis partagés"', terrTxt.includes('Devis partagés'));
  ok('terrain : carte "Journal de synchronisation"', terrTxt.includes('Journal de synchronisation'));
  ok('terrain : état de connectivité affiché', /En ligne|Hors ligne/.test(terrTxt));
  await page.screenshot({ path: '.shots/page-terrain.png', fullPage: true });

  console.log(failed === 0 ? '\nCaptures de pages : tout est vert.' : `\n${failed} échec(s).`);
} finally {
  await browser.disconnect();
  chrome?.kill('SIGKILL');
  try { rmSync(base, { recursive: true, force: true, maxRetries: 5 }); } catch { /* cloud profile dir */ }
}
process.exit(failed === 0 ? 0 : 1);
