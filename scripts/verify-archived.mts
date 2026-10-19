/**
 * Vérifie que les prospects ARCHIVÉS ne remontent plus dans les listes d'action,
 * et prouve que le contrôle peut échouer (l'ancienne requête les remontait).
 */
import { generateToken } from '../server/utils/jwt.js';
import { db } from '../server/db/index.js';
import { sql } from 'drizzle-orm';

const API = (process.env.API_URL || 'http://localhost:3033/api').replace(/\/$/, '');
let ko = 0;
const ok = (l: string, c: boolean, d = '') => { if (!c) ko++; console.log(`${c ? '  OK  ' : '  KO  '} ${l}${d ? ` — ${d}` : ''}`); };

const get = async (tok: string, path: string) => {
  const r = await fetch(API + path, { headers: { Authorization: 'Bearer ' + tok }, signal: AbortSignal.timeout(60_000) });
  const t = await r.text();
  let j: any = null; try { j = JSON.parse(t); } catch { /* ignore */ }
  return { s: r.status, j };
};

const COMPTES = [
  { id: 3, nom: 'Yacine Bensmaine', email: 'y.bensmaine@crm.com', archive: 19190, libelle: "Bar L'Oasis Salon de thé" },
  { id: 2, nom: 'Aurélie Blindaeur', email: 'a.blindaeur@crm.com', archive: 38963, libelle: 'Bäckerei Kobel' },
];

for (const c of COMPTES) {
  const tok = generateToken({ userId: c.id, email: c.email, role: 'demarcheur' });
  const r = await get(tok, '/dashboard/actions');
  ok(`${c.nom} : /dashboard/actions répond`, r.s === 200, `HTTP ${r.s}`);

  const tous = [
    ...(r.j?.followups || []), ...(r.j?.staleQuotes || []), ...(r.j?.coldHot || []),
    ...(r.j?.items || []),
  ];
  const ids = tous.map((x: any) => x.contactId);
  const fuit = ids.includes(c.archive);
  ok(`${c.nom} : le prospect ARCHIVÉ ${c.archive} n'apparaît plus`, !fuit,
    fuit ? `${c.libelle} est encore dans la liste` : `${ids.length} action(s), aucune archivée`);
  console.log(`        kinds: ${JSON.stringify(r.j?.coldHot?.map((x: any) => `${x.contactId}:${x.businessName}`) ?? [])}`);
}

// Preuve que le contrôle peut échouer : la requête SANS filtre d'archive remonte
// bien le prospect, celle AVEC filtre non. Si les deux se comportaient pareil,
// le test ne prouverait rien.
const sansFiltre: any = await db.execute(sql`
  SELECT count(*)::int AS n FROM contacts
  WHERE has_site = 'pas_de_site' AND phone IS NOT NULL AND phone != ''
    AND coalesce(dnc, 0) = 0 AND stage IN ('identifie', 'contacte')
    AND assigned_to = 3 AND id = 19190
`);
const avecFiltre: any = await db.execute(sql`
  SELECT count(*)::int AS n FROM contacts
  WHERE has_site = 'pas_de_site' AND phone IS NOT NULL AND phone != ''
    AND coalesce(dnc, 0) = 0 AND stage IN ('identifie', 'contacte')
    AND assigned_to = 3 AND id = 19190 AND archived_at IS NULL
`);
const n1 = (sansFiltre.rows ?? sansFiltre)[0].n;
const n2 = (avecFiltre.rows ?? avecFiltre)[0].n;
ok('capacité d\'échouer : sans le filtre, le prospect remonte', n1 === 1, `${n1} ligne(s)`);
ok('capacité d\'échouer : avec le filtre, il disparaît', n2 === 0, `${n2} ligne(s)`);

console.log(`\n${ko === 0 ? 'TOUT PASSE' : ko + ' ECHEC(S)'}`);
process.exit(ko === 0 ? 0 : 1);
