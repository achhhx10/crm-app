/**
 * Gate « quota d'affectation et remise à zéro ».
 *
 * EN LECTURE SEULE : uniquement des POST d'aperçu, qui n'écrivent rien. Le seul
 * PUT est un PUT SANS confirmation, dont le refus est précisément ce qu'on
 * vérifie — il est suivi d'une relecture qui prouve que rien n'a bougé.
 *
 * Usage :
 *   API_URL=http://localhost:3001/api npx tsx --env-file=.env scripts/verify-quota.mts
 */
import { generateToken } from '../server/utils/jwt.js';

const API = (process.env.API_URL || 'http://localhost:3033/api').replace(/\/$/, '');
let ko = 0;
const ok = (l: string, c: boolean, d = '') => { if (!c) ko++; console.log(`${c ? '  OK  ' : '  KO  '} ${l}${d ? ` — ${d}` : ''}`); };

async function call(token: string, method: string, path: string, body?: any) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const t = await r.text();
  let j: any = null; try { j = JSON.parse(t); } catch { /* non JSON */ }
  return { s: r.status, j, t };
}

const email = process.env.CRM_EMAIL || 'admin@crm.com';
const password = process.env.CRM_PASSWORD || 'admin123';
const login = await fetch(`${API}/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
const session: any = await login.json();
if (!session?.token) { console.error('login impossible'); process.exit(1); }
const A = session.token;

// Les PLUS GRANDES villes, pas les premières par ordre alphabétique : les
// entrées du catalogue commencent par « 1700 Fribourg », qui contient UN
// prospect. Tester un quota de 50 dessus ne prouve rien.
const list = ['Neuchâtel', 'Zürich', 'Genève'];
console.log(`Villes de test : ${list.join(', ')}\n`);

const taille = async (v: string) => {
  const p = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [v], assignedTo: null });
  return p.j;
};

// Deux villes fournies avec un quota : le quota doit se consommer dans l'ordre.
const grande = list.filter(v => v).slice(0, 2);
const p1 = await taille(grande[0]);
console.log(`Ville testée : ${grande[0]} — ${p1.total} attribuables (${p1.disponiblesTotal} dispo)\n`);

// 1. Sans quota : comportement historique, total = disponibles
ok('sans quota : total = disponibles', p1.total === p1.disponiblesTotal, `${p1.total} / ${p1.disponiblesTotal}`);

// 2. Quota plus petit que le périmètre
const q50 = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [grande[0]], assignedTo: null, limit: 50 });
ok('quota 50 : total = 50', q50.j?.total === 50, `total=${q50.j?.total}`);
ok('quota 50 : disponiblesTotal intact', q50.j?.disponiblesTotal === p1.total, `${q50.j?.disponiblesTotal}`);
ok('quota 50 : parVille.nombre = 50', q50.j?.parVille?.[0]?.nombre === 50, `${q50.j?.parVille?.[0]?.nombre}`);
ok('quota 50 : parVille.disponibles intact', q50.j?.parVille?.[0]?.disponibles === p1.total, `${q50.j?.parVille?.[0]?.disponibles}`);

// 3. Quota plus GRAND que le périmètre : ne doit pas inventer de lignes
const qGeant = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [grande[0]], assignedTo: null, limit: 4999 });
ok('quota 4999 > périmètre : total = périmètre, pas 4999', qGeant.j?.total === p1.total, `${qGeant.j?.total} / ${p1.total}`);
ok('quota 4999 > périmètre : le quota est bien rapporté', qGeant.j?.limite === 4999, `limite=${qGeant.j?.limite}`);

// 4. Deux villes avec un quota intermédiaire : consommation dans l'ORDRE
const pA = await taille(grande[0]);
const pB = await taille(grande[1]);
const milieu = Math.min(pA.total, 400);
const deux = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: grande, assignedTo: null, limit: milieu });
ok('2 villes + quota : total = quota', deux.j?.total === milieu, `${deux.j?.total} attendu ${milieu}`);
ok('2 villes + quota : 1re ville sert le quota', deux.j?.parVille?.[0]?.nombre === milieu || pA.total < milieu,
  `${deux.j?.parVille?.[0]?.nombre} / dispo ${pA.total}`);
ok('2 villes + quota : reste sur la 2e si besoin',
  (deux.j?.parVille?.[0]?.nombre ?? 0) + (deux.j?.parVille?.[1]?.nombre ?? 0) === milieu,
  `${deux.j?.parVille?.map((c: any) => `${c.ville}:${c.nombre}/${c.disponibles}`).join(' | ')}`);

// 5. Déterminisme : deux appels identiques donnent le même compte
const r1 = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: grande, assignedTo: null, limit: 37 });
const r2 = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: grande, assignedTo: null, limit: 37 });
const attendu37 = Math.min(37, (r1.j?.disponiblesTotal ?? 0));
ok('déterminisme : même demande = même total', r1.j?.total === r2.j?.total && r1.j?.total === attendu37, `${r1.j?.total} / ${r2.j?.total} attendu ${attendu37}`);
ok('déterminisme : répartition identique',
  JSON.stringify(r1.j?.parVille?.map((c: any) => c.nombre)) === JSON.stringify(r2.j?.parVille?.map((c: any) => c.nombre)));

// 6. Quotas invalides : refusés, pas devinés
const q0 = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [grande[0]], assignedTo: null, limit: 0 });
ok('quota 0 refusé (400)', q0.s === 400, `HTTP ${q0.s} ${q0.j?.error ?? ''}`);
const qNeg = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [grande[0]], assignedTo: null, limit: -5 });
ok('quota négatif refusé (400)', qNeg.s === 400, `HTTP ${qNeg.s}`);
const qTrop = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [grande[0]], assignedTo: null, limit: 6000 });
ok('quota > plafond refusé (400)', qTrop.s === 400, `HTTP ${qTrop.s}`);
const qFlou = await call(A, 'POST', '/contacts/bulk-assign/preview', { cities: [grande[0]], assignedTo: null, limit: 12.5 });
ok('quota décimal refusé (400)', qFlou.s === 400, `HTTP ${qFlou.s}`);

// 7. Aperçu de remise à zéro — LECTURE SEULE
const rst = await call(A, 'POST', '/contacts/portfolio-reset/preview');
ok('reset : aperçu accessible', rst.s === 200, `HTTP ${rst.s}`);
ok('reset : total = somme des rep', rst.j?.total === (rst.j?.parRep || []).reduce((a: number, r: any) => a + r.nombre, 0),
  `total=${rst.j?.total}`);
console.log(`\n  Remise à zéro viserait ${rst.j?.total} prospects chez ${rst.j?.nbDemarcheurs} démarcheurs.`);
console.log(`  Hors périmètre (comptes admin) : ${rst.j?.horsPerimetre?.total} — ${rst.j?.horsPerimetre?.raison}`);
for (const r of (rst.j?.parRep || []).slice(0, 8)) console.log(`    ${r.nom.padEnd(28)} ${String(r.nombre).padStart(6)}${r.desactive ? '  (désactivé)' : ''}`);

const sansConfirmation = await call(A, 'PUT', '/contacts/portfolio-reset', { expectedCount: rst.j?.total });
ok('reset : sans confirm, refusé (400) — rien n’a été écrit', sansConfirmation.s === 400, `HTTP ${sansConfirmation.s}`);

const apres = await call(A, 'POST', '/contacts/portfolio-reset/preview');
ok('reset : le compte n’a pas bougé après le refus', apres.j?.total === rst.j?.total, `${apres.j?.total} vs ${rst.j?.total}`);

console.log(`\n${ko === 0 ? 'TOUT PASSE' : ko + ' ECHEC(S)'}`);
process.exit(ko === 0 ? 0 : 1);
