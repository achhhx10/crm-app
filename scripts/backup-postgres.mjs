#!/usr/bin/env node
/**
 * Sauvegarde et restauration completes de PostgreSQL.
 *
 * Le script coverait 5 tables (referrals, deals, calls, contacts, users). Tout ce
 * que les phases P0 a P5 ont ajoute au produit (journal d'audit, fil d'activite,
 * alertes, briefs, notes de contact, historique commercial-detail, objectifs de
 * rep, scripts d'appel, devis, outbox e-mail) n'etait donc PAS restaurable : une
 * restauration rejouait la base P0 et perdait silencieusement tout le reste.
 *
 * La couverture est desormais calculee depuis le catalogue (toutes les tables
 * USER du schema public), avec une seule exclusion documentee (rep_presence).
 *
 *   npm run backup:db                        # ecrit backups/pg-<timestamp>/
 *   npm run backup:check                     # cible, connexion, couverture
 *   npm run backup:check -- backups/pg-...   # + ecart ligne a ligne vs le dump
 *   npm run restore:db -- backups/pg-... --dry-run
 *   npm run restore:db -- backups/pg-... --yes
 *   npm run restore:db -- backups/pg-... --yes --create-schema   # base vierge
 *   npm run backup:prune
 *
 * Variables :
 *   BACKUP_ROOT   racine des dumps (defaut ./backups, montage Railway possible)
 *   BACKUP_KEEP   nombre de dumps conserves par `prune` (defaut 14)
 *   RAILWAY_ENVIRONMENT  present => on prefere DATABASE_URL (interne) a la
 *                          URL publique, cf. connection()
 *   BACKUP_DATABASE_URL  forcer une cible (ex. base de recette)
 *
 * La connexion est lue dans DATABASE_URL / DATABASE_PUBLIC_URL ou les variables
 * PG*. Preferer en complement les sauvegardes automatisees de Railway ; ce
 * script est le repli portable, jouable a la demande.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import pg from 'pg';
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { Client } = pg;

/**
 * Ordre de reference : celui du DDL de server/db/index.ts::initSchema().
 *
 * Il ne sert PAS a garantir les cles etrangeres (ça, c'est le tri topologique
 * sur les contraintes reelles, voir orderTables()) mais a departager les tables
 * qui deviennent disponibles au meme moment, pour que deux dumps successifs
 * produisent le meme ordre et donc des manifestes comparables.
 */
const DDL_ORDER = [
  'users',
  'contacts',
  'calls',
  'deals',
  'referrals',
  'contact_stage_history',
  'activity_events',
  'alert_rules',
  'alerts',
  'rep_presence',
  'meetings',
  'contact_notes',
  'admin_requests',
  'briefs',
  'brief_acks',
  'notifications',
  'email_outbox',
  'audit_log',
  'stage_probabilities',
  'scripts',
  'quote_links',
  'quote_views',
  'rep_targets',
];

/**
 * Tables volontairement NON sauvegardees, avec la raison.
 *
 * Il n'y en a qu'une. Toute exclusion doit etre justifiee ici ET listee dans le
 * manifeste (`excluded`), sinon la restauration ne pourrait plus distinguer
 * « absent du dump » de « absent a tort » et refuserait de tourner.
 */
const EXCLUDED = new Map([
  [
    'rep_presence',
    'etat de presence ephemere (status/note/since/updated_at, une ligne par rep). ' +
      'Restaurer une photo datee afficherait des reps « en pause » depuis le jour du dump. ' +
      'La table est laissee INTACTE par la restauration ; comme son utilisateur est un rep ' +
      'du meme jeu d ids, elle reste coherente.',
  ],
]);

// Configurable pour monter un volume Railway a l'emplacement des dumps.
// Relatif au cwd du process, qui est /app dans le conteneur.
const BACKUP_ROOT = process.env.BACKUP_ROOT || 'backups';

// Un cron doit se terminer, et un volume finit par se remplir.
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP || 14);

// Nombre max de parametres par INSERT multi-lignes. Postgres accepte 65535, on
// reste bas : la chaine part sur un proxy TCP public, pas sur un socket local.
const MAX_PARAMS_PER_INSERT = 20000;

/**
 * Types bruts : on court-circuite tous les parseurs de node-postgres.
 *
 * Par defaut `pg` transforme une DATE en Date JS a minuit local, puis
 * JSON.stringify la resere en ISO complete ; a la reinsertion Postgres applique
 * le decalage de fuseau et une `period_start` peut revenir au jour precedent.
 * En gardant la representation texte de Postgres, le aller-retour est exact
 * pour les dates, les timestamps, les bigint, les numeriques, les jsonb et les
 * tableaux. Un litteral texte est caste par la colonne cible a l'insertion.
 *
 * node-postgres SURECHARGE `query.types` : c'est a la fois le jeu de parseurs de
 * resultat (lu par Result) et, tel quel, la liste des OID de parametres envoyee
 * dans le message Parse (lue par pg-protocol, qui fait `types.length` puis
 * `types[i]`). Un objet simple `{ getTypeParser }` n'a pas de `length` : le
 * message Parse partait avec une longueur NaN et le serveur repondait « could
 * not determine data type of parameter $1 ». D'ou le tableau vide dote de la
 * methode : longueur 0, donc le serveur deduit les types, et le parseur reste
 * neutre.
 */
const RAW_TYPES = Object.assign([], { getTypeParser: () => (v) => v });

/**
 * Echapper un identifiant SQL.
 *
 * Les noms viennent du catalogue et non d'une saisie, mais un identifiant peut
 * contenir un guillemet double : sans doublement, la requete changerait de
 * sens. On ne peut pas utiliser de $1 ici : ces identifiants sont dans la forme
 * textuelle de la requete, pas dans ses valeurs.
 */
function q(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

/**
 * Garde-fou contre une chaine de connexion a moitie copiee.
 *
 * Reprendre un placeholder documente (`postgresql://...`) est l'erreur evident
 * ici, et elle ressortait en `TypeError: Invalid URL` depuis node:internal/url,
 * sans rien dire du vrai probleme.
 */
function parseConnectionUrl(raw, label) {
  try {
    return new URL(raw);
  } catch {
    console.error(
      `${label} est invalide.\n` +
      `  Recu : ${raw.slice(0, 40)}\n` +
      `  Railway cree DATABASE_PUBLIC_URL automatiquement apres avoir active le\n` +
      `  proxy TCP public. Si la variable est absente, reconstruisez l'URL :\n` +
      `    postgresql://<user>:<password>@<RAILWAY_TCP_PROXY_DOMAIN>:<RAILWAY_TCP_PROXY_PORT>/<PGDATABASE>`,
    );
    process.exit(2);
  }
}

/**
 * Resoudre vers quel Postgres parler.
 *
 * Railway partage ses endpoints en deux et cela nous a mordus :
 *   - DATABASE_URL -> postgres.railway.internal, joignable UNIQUEMENT depuis le
 *     conteneur du service. Lancer une sauvegarde depuis un portable echoue.
 *   - DATABASE_PUBLIC_URL -> *.proxy.rlwy.net, joignable de partout.
 *
 * Les variables PG* appartiennent a l'endpoint INTERNE, donc les prefacer
 * (comme le faisait une version anterieure de ce script) choisirait l'hote qui
 * ne peut pas repondre a une requete locale. La precedence depend donc du lieu :
 *
 *   1. BACKUP_DATABASE_URL  forcer une cible, gagne toujours
 *   2. dans Railway         DATABASE_URL (interne, plus rapide)
 *   3. hors Railway         DATABASE_PUBLIC_URL, puis PG*, puis DATABASE_URL
 */
export function connection() {
  const {
    BACKUP_DATABASE_URL, DATABASE_PUBLIC_URL, DATABASE_URL,
    PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSWORD,
    RAILWAY_ENVIRONMENT,
  } = process.env;

  const insideRailway = Boolean(RAILWAY_ENVIRONMENT);
  // Sur loopback (service postgres:16 d'un job CI, base locale), le serveur est
  // en général sans TLS : forcer `ssl` fait échouer la poignée de main. Ailleurs
  // (Railway, R2, proxy public) on conserve le TLS permissif d'origine.
  const fromUrl = (u) => {
    let hostname = '';
    try {
      hostname = new URL(u).hostname;
    } catch {
      // L'URL sera revalidée par parseConnectionUrl() à la connexion.
    }
    const loopback = ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(hostname);
    return { connectionString: u, ssl: loopback ? false : { rejectUnauthorized: false } };
  };
  const fromPg = () => ({
    host: PGHOST,
    port: Number(PGPORT || 5432),
    user: PGUSER,
    database: PGDATABASE || 'railway',
    password: PGPASSWORD,
    ssl: { rejectUnauthorized: false },
  });

  if (BACKUP_DATABASE_URL) return fromUrl(BACKUP_DATABASE_URL);

  if (insideRailway) {
    if (DATABASE_URL) return fromUrl(DATABASE_URL);
    if (PGHOST && PGUSER) return fromPg();
  } else {
    if (DATABASE_PUBLIC_URL) return fromUrl(DATABASE_PUBLIC_URL);
    if (PGHOST && PGUSER) return fromPg();
    if (DATABASE_URL) return fromUrl(DATABASE_URL);
  }

  console.error(
    'Connexion Postgres introuvable.\n' +
    (insideRailway
      ? '  Dans Railway : vérifie DATABASE_URL du service.\n'
      : '  En local :\n' +
        '    railway variables --service Postgres   puis exporte DATABASE_PUBLIC_URL\n' +
        '    (le proxy TCP public doit être activé dans le dashboard Railway)\n') +
    '  Ou force explicitement : BACKUP_DATABASE_URL=postgresql://... npm run backup:db',
  );
  process.exit(2);
}

/** Cible lisible par un humain, pour la commande `check`. */
export function describeTarget() {
  const c = connection();
  const url = c.connectionString
    ? parseConnectionUrl(c.connectionString, 'DATABASE_PUBLIC_URL')
    : { hostname: c.host, port: c.port, pathname: '/' + c.database };
  return `${url.hostname}:${url.port || 5432}${url.pathname}`;
}

async function connect() {
  const cfg = connection();
  if (cfg.connectionString) parseConnectionUrl(cfg.connectionString, 'DATABASE_PUBLIC_URL');
  const client = new Client(cfg);
  await client.connect();
  return client;
}

/** Toutes les tables reelles du schema public, avec leur volumetrie. */
async function listTables(client) {
  const { rows } = await client.query(`
    SELECT t.table_name,
           (to_regclass(t.table_schema || '.' || t.table_name)) IS NOT NULL AS exists
      FROM information_schema.tables t
     WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     ORDER BY t.table_name
  `);
  return rows.filter(r => r.exists).map(r => r.table_name);
}

/** Aretes de cles etrangeres, vues par la base et pas supposees. */
async function listForeignKeys(client) {
  const { rows } = await client.query(`
    SELECT tc.table_name AS child, ccu.table_name AS parent
      FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name
       AND ccu.table_schema = tc.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY'
       AND tc.table_schema = 'public'
  `);
  // Deduplique : une cle composite apparait plusieurs fois.
  return [...new Set(rows.map(r => JSON.stringify([r.child, r.parent])))]
    .map(s => JSON.parse(s));
}

/**
 * Tri topologique : parents d'abord, enfants ensuite.
 *
 * L'INSERT suit cet ordre, le DELETE suit l'ordre inverse (les enfants tombent
 * avant les parents, donc aucune CASCADE ne mange une table qu'on s'apprete a
 * reecrire). Un cycle de cles etrangeres est ici impossible en pratique ; s'il
 * survenait, on ne perd pas le tri : les tables restantes sortent dans l'ordre
 * DDL, avec un avertissement.
 */
function orderTables(tables, edges) {
  const set = new Set(tables);
  const pending = new Map(tables.map(t => [t, new Set()]));
  for (const [child, parent] of edges) {
    if (child === parent || !set.has(child) || !set.has(parent)) continue;
    pending.get(child).add(parent);
  }
  const rank = (t) => {
    const i = DDL_ORDER.indexOf(t);
    return i === -1 ? DDL_ORDER.length : i;
  };
  const cmp = (a, b) => rank(a) - rank(b) || a.localeCompare(b);

  const out = [];
  while (pending.size) {
    const ready = [...pending].filter(([, deps]) => deps.size === 0).map(([t]) => t).sort(cmp);
    if (!ready.length) {
      const rest = [...pending.keys()].sort(cmp);
      console.warn(`  ! cycle de cles etrangeres sur : ${rest.join(', ')}`);
      return [...out, ...rest];
    }
    for (const t of ready) {
      out.push(t);
      pending.delete(t);
    }
    for (const deps of pending.values()) for (const t of ready) deps.delete(t);
  }
  return out;
}

/**
 * Lire une table par pages, sans jamais tout garder en memoire.
 *
 * Pagination par cle (keyset) sur la cle primaire, pas d'OFFSET : le OFFSET
 * re-scane et se decale pendant qu'on lit. activity_events et audit_log grossis-
 * sent en append-only, une seule lecture `SELECT *` de 40 000 contacts tient
 * aujourd'hui mais pas dans six mois.
 */
async function fetchPage(client, table, pk, lastKey, limit = 2000) {
  if (!pk.length) {
    const { rows } = await client.query(
      { text: `SELECT * FROM ${q(table)}`, types: RAW_TYPES },
    );
    return { rows, limit: rows.length || 1 };
  }
  const quoted = pk.map(c => q(c.name));
  // Les parametres du keyset sont castes explicitement : dans une comparaison de
  // tuples, Postgres ne sait pas deviner le type de $1 et echoue en 42P18.
  // `("a","b") > ($1::int,$2::int)` reste une comparaison de tuples, donc la
  // pagination d'une cle composite reste correcte (un simple AND, lui, mentirait).
  const where = lastKey
    ? `WHERE (${quoted.join(', ')}) > (${lastKey.map((_, i) => `$${i + 1}::${pk[i].type}`).join(', ')})`
    : '';
  // La premiere page n'a pas de WHERE : le compteur du LIMIT doit suivre les
  // parametres REELLEMENT bindes, sinon on referenciait $2 en n'en fournissant
  // qu'un, et le serveur repondait « could not determine data type of $1 ».
  const consumed = lastKey ? pk.length : 0;
  const { rows } = await client.query(
    {
      text: `SELECT * FROM ${q(table)} ${where} ORDER BY ${quoted.join(', ')} LIMIT $${consumed + 1}::int`,
      values: lastKey ? [...lastKey, limit] : [limit],
      types: RAW_TYPES,
    },
  );
  return { rows, limit };
}

async function primaryKeys(client, table) {
  const { rows } = await client.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary
      ORDER BY array_position(i.indkey, a.attnum)`,
    [table],
  );
  return rows;
}

/**
 * Ecrire <table>.json et renvoyer (nombre de lignes, sha256 du fichier).
 *
 * Le flux est ecrit incrementally et hache au fil de l'eau : le checksum porte
 * donc sur exactement les octets du fichier, ce qui est ce que la restauration
 * reverifie. Les lignes sont vides entre crochets et separees par des virgules,
 * donc le resultat reste du JSON valide et lisible par un tiers.
 */
async function dumpTable(client, table, filePath) {
  const pk = await primaryKeys(client, table);
  const hash = createHash('sha256');
  const stream = createWriteStream(filePath);
  const push = async (chunk) => {
    hash.update(chunk);
    if (!stream.write(chunk)) await once(stream, 'drain');
  };

  await push('[');
  let count = 0;
  let lastKey = null;
  try {
    for (;;) {
      const page = await fetchPage(client, table, pk, lastKey);
      if (!page.rows.length) break;
      for (const row of page.rows) {
        if (count++) await push(',');
        await push(JSON.stringify(row));
      }
      lastKey = pk.map(c => page.rows[page.rows.length - 1][c.name]);
      if (page.rows.length < page.limit) break;
    }
    await push(']');
  } catch (err) {
    stream.destroy();
    throw err;
  }
  stream.end();
  await once(stream, 'finish');
  return { rows: count, checksum: hash.digest('hex') };
}

/**
 * Reconstruire le DDL du schema public sous forme rejouable.
 *
 * Sans ca, une sauvegarde n'est restaurable QUE dans une base deja pourvue du
 * bon schema, et « restaurer » suppose de disposer d'un outil que ce script ne
 * fournit pas (pg_dump n'est installe ni en local ni en CI). Le dump embarque
 * donc son propre `schema.sql`.
 *
 * Volonte de fidelite : sequences, tables, contraintes (PK / UNIQUE / FK /
 * CHECK) et index UNIQUE y sont rejoues. Les index NON uniques sont laisses de
 * cote : ils ne changent aucune donnee et `initSchema()` les recree au demarrage.
 * Les extensions (pg_trgm) aussi : l'application degrade proprement sans elle
 * (recherche en ILIKE).
 *
 * Tout est `IF NOT EXISTS` ou precede d'un `DROP ... IF EXISTS`, donc le fichier
 * peut etre rejoue sur une base deja peuplee sans casse ni ecrasement.
 */
async function buildSchemaSql(client) {
  const head = [
    '-- Schema public extrait du catalogue, par scripts/backup-postgres.mjs.',
    '-- Rejouable : CREATE SEQUENCE / TABLE IF NOT EXISTS, contraintes droppées',
    '-- puis recreees, index UNIQUE en IF NOT EXISTS.',
    '-- Volontairement absents : index non uniques et extensions (pg_trgm),',
    '-- recrees par initSchema() au demarrage de l API.',
    '',
  ];
  const out = [...head];

  const { rows: seqs } = await client.query(`
    SELECT c.relname AS name FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'S'
     ORDER BY c.relname
  `);
  out.push('-- Sequences');
  for (const s of seqs) out.push(`CREATE SEQUENCE IF NOT EXISTS ${q(s.name)};`);
  out.push('');

  const { rows: cols } = await client.query(`
    SELECT c.relname AS table, a.attname AS col,
           format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS notnull,
           pg_get_expr(d.adbin, d.adrelid) AS def,
           a.attidentity AS identity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
     WHERE n.nspname = 'public' AND c.relkind = 'r'
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum
  `);
  const byTable = new Map();
  for (const c of cols) {
    if (!byTable.has(c.table)) byTable.set(c.table, []);
    byTable.get(c.table).push(c);
  }
  out.push('-- Tables');
  for (const [table, list] of byTable) {
    const defs = list.map((c) => {
      let s = `  ${q(c.col)} ${c.type}`;
      if (c.identity) s += ` GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`;
      else if (c.def) s += ` DEFAULT ${c.def}`;
      if (c.notnull) s += ' NOT NULL';
      return s;
    });
    out.push(`CREATE TABLE IF NOT EXISTS ${q(table)} (\n${defs.join(',\n')}\n);`);
  }
  out.push('');

  const { rows: cons } = await client.query(`
    SELECT c.relname AS table, con.conname AS name, con.contype AS type,
           pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'f', 'c')
     ORDER BY CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 ELSE 3 END,
              c.relname, con.conname
  `);
  out.push('-- Contraintes');
  for (const c of cons) {
    out.push(`ALTER TABLE ${q(c.table)} DROP CONSTRAINT IF EXISTS ${q(c.name)};`);
    out.push(`ALTER TABLE ${q(c.table)} ADD CONSTRAINT ${q(c.name)} ${c.def};`);
  }
  out.push('');

  const { rows: idx } = await client.query(`
    SELECT pg_get_indexdef(x.indexrelid) AS def
      FROM pg_index x
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND x.indisunique AND NOT x.indisprimary
       AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = x.indexrelid)
     ORDER BY pg_get_indexdef(x.indexrelid)
  `);
  out.push('-- Index uniques hors contrainte (dont partiels)');
  // pg_get_indexdef ne rend AUCUN point-virgule : sans celui-ci, le CREATE
  // suivant se colle au precedent et la restauration echoue sur un « syntax
  // error at or near CREATE ».
  for (const i of idx) out.push(`${i.def.replace(/^CREATE UNIQUE INDEX /, 'CREATE UNIQUE INDEX IF NOT EXISTS ')};`);
  out.push('');

  return out.join('\n');
}

export async function backup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = join(BACKUP_ROOT, `pg-${stamp}`);
  await mkdir(dir, { recursive: true });

  const client = await connect();
  const manifest = {
    version: 2,
    createdAt: new Date().toISOString(),
    source: describeTarget(),
    tables: {},
    checksums: {},
    excluded: {},
    order: [],
  };
  try {
    // Enregistrer la forme de la base pour qu'une restauration dans un schema
    // derive soit visible avant d'ecrire quoi que ce soit.
    const cols = await client.query(`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, column_name
    `);
    await writeFile(join(dir, 'schema.json'), JSON.stringify(cols.rows, null, 2));
    // DDL rejouable : c'est ce qui permet de restaurer dans une base vide.
    await writeFile(join(dir, 'schema.sql'), await buildSchemaSql(client));

    const live = await listTables(client);
    const included = live.filter(t => !EXCLUDED.has(t));
    for (const t of live) if (EXCLUDED.has(t)) manifest.excluded[t] = EXCLUDED.get(t);

    manifest.order = orderTables(included, await listForeignKeys(client));
    console.log(`${included.length} tables a exporter sur ${live.length} dans le schema public.\n`);

    for (const table of manifest.order) {
      process.stdout.write(`  ${table.padEnd(24)}`);
      const { rows, checksum } = await dumpTable(client, table, join(dir, `${table}.json`));
      manifest.tables[table] = rows;
      manifest.checksums[table] = checksum;
      console.log(` ${String(rows).padStart(7)} lignes`);
    }
  } finally {
    await client.end();
  }

  if (Object.keys(manifest.excluded).length) {
    console.log('\nExclues volontairement du dump :');
    for (const [t, why] of Object.entries(manifest.excluded)) console.log(`  ${t.padEnd(24)} ${why}`);
  }

  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const total = Object.values(manifest.tables).reduce((a, b) => a + b, 0);
  console.log(`\nSauvegarde écrite dans ${dir} (${total} lignes au total).`);
  console.log(`Restaurer : npm run restore:db -- ${dir} --dry-run`);
  return dir;
}

/**
 * Ramener chaque serial au-dela des ids restaures.
 *
 * Une restauration insere des ids explicites, que Postgres ne rebranche pas sur
 * les sequences. Laissees en l'etat, la prochaine insertion tirerait de la
 * valeur perimee (1 sur une base neuve) et entrerait en collision avec une ligne
 * restauree : tout create echouerait ensuite sur duplicate key. `setval(seq, max,
 * true)` fait repartir a max + 1 ; une table vide revient a 1.
 */
async function resetSerialSequences(client, tables) {
  for (const table of tables) {
    const cols = await client.query(
      `SELECT column_name, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1 AND column_default LIKE 'nextval%'`,
      [table],
    );
    for (const { column_name, column_default } of cols.rows) {
      const seq = column_default.match(/nextval\('([^']+)'/)?.[1];
      if (!seq) continue;
      const max = Number(
        (await client.query(`SELECT COALESCE(MAX("${column_name}"), 0) AS max FROM ${q(table)}`)).rows[0].max,
      );
      if (max === 0) {
        await client.query(`SELECT setval('${seq}', 1, false)`);
      } else {
        await client.query(`SELECT setval('${seq}', ${max})`);
      }
      console.log(`  sequence   ${table}.${column_name} -> ${max + 1} (prochaine valeur)`);
    }
  }
}

/** INSERT par lots : 39 404 allers-retours sur un proxy public ne finiraient pas. */
async function insertRows(client, table, rows) {
  if (!rows.length) return;
  const groups = new Map();
  for (const row of rows) {
    const keys = Object.keys(row).sort();
    const sig = keys.join('\0');
    if (!groups.has(sig)) groups.set(sig, { keys, rows: [] });
    groups.get(sig).rows.push(row);
  }

  for (const { keys, rows: same } of groups.values()) {
    const cols = keys.map(k => q(k)).join(', ');
    const perRow = keys.length || 1;
    const chunkSize = Math.max(1, Math.floor(MAX_PARAMS_PER_INSERT / perRow));
    for (let i = 0; i < same.length; i += chunkSize) {
      const slice = same.slice(i, i + chunkSize);
      const placeholders = slice.map((_, r) => `(${keys.map((_, c) => `$${r * perRow + c + 1}`).join(', ')})`);
      await client.query(
        `INSERT INTO ${q(table)} (${cols}) VALUES ${placeholders.join(', ')}`,
        slice.flatMap(row => keys.map(k => row[k])),
      );
    }
  }
}

/**
 * Suspendre les verifications de cle etrangere le temps de la restauration.
 *
 * C'est LA garantie centrale du mode restore : sans cela, reecrire une table
 * mere emporte ses enfants par ON DELETE CASCADE, y compris ceux qui ne sont pas
 * dans le dump. Une restauration partielle deviendrait alors destructive.
 * Toutes les tables couvertes etant reecrites avec les memes ids, les references
 * restant valides a la fin.
 *
 * `session_replication_role` est le bon outil (les triggers RI ne partent pas,
 * cascades comprises) mais il est reserve au superutilisateur. Sinon on retombe
 * sur DISABLE TRIGGER ALL, qui reclame la propriete des tables. Les deux sont
 * pris dans la transaction : un echec les annule avec le reste.
 */
async function suspendForeignKeys(client, tables) {
  const { rows } = await client.query(
    'SELECT rolsuper FROM pg_roles WHERE rolname = current_user',
  );
  if (rows[0]?.rolsuper) {
    await client.query("SET LOCAL session_replication_role = 'replica'");
    return 'session_replication_role';
  }
  for (const t of tables) await client.query(`ALTER TABLE ${q(t)} DISABLE TRIGGER ALL`);
  return 'ALTER TABLE ... DISABLE TRIGGER ALL';
}

async function reenableForeignKeys(client, tables, how) {
  if (how !== 'ALTER TABLE ... DISABLE TRIGGER ALL') return;
  for (const t of tables) await client.query(`ALTER TABLE ${q(t)} ENABLE TRIGGER ALL`);
}

/**
 * Comparer la couverture d'un dump avec le schema reel de la cible.
 *
 * C'est le garde-fou anti-destruction. Un dump ancien (5 tables) laisse 18 tables
 * vivantes hors couverture : les restaurer viderait ces tables-la par cascade,
 * sans jamais les avoir sauvegardees. On refuse donc par defaut, et on nomme
 * celles qui manquent.
 */
async function analyseCoverage(client, manifest, dir) {
  const dump = new Set(Object.keys(manifest.tables || {}));
  const declaredExcluded = new Set(Object.keys(manifest.excluded || {}));
  const live = new Set(await listTables(client));

  const missing = [...live].filter(t => !dump.has(t) && !declaredExcluded.has(t));
  const unknown = [...dump].filter(t => !live.has(t));

  // Fichiers presents sansetre annonces : un dump bricole ne doit pas passer.
  const orphanFiles = [...dump].filter(t => !existsSync(join(dir, `${t}.json`)));

  return { missing, unknown, orphanFiles, live: [...live].sort(), dump: [...dump] };
}

/**
 * Restaurer.
 *
 * Ordre : DELETE enfants d'abord (inverse de l'ordre topologique), puis INSERT
 * parents d'abord. Le tout dans UNE transaction, donc un echec laisse la base
 * intacte. Seules les tables reellement presentes dans le dump sont touchees.
 */
export async function restore(dir, opts = {}) {
  const { dryRun = false, allowDrift = false, allowPartial = false, createSchema = false, confirmed = false } = opts;

  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    console.error(`Pas de manifest.json dans ${dir}.`);
    process.exit(1);
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const dumpTables = Object.keys(manifest.tables || {});
  console.log(`Sauvegarde du ${manifest.createdAt}${manifest.source ? ` (cible : ${manifest.source})` : ''}`);
  for (const [t, n] of Object.entries(manifest.tables || {})) console.log(`  ${t.padEnd(24)} ${n} lignes`);
  if (manifest.excluded && Object.keys(manifest.excluded).length) {
    console.log('\nNon couvertes par ce dump (declare) :');
    for (const [t, why] of Object.entries(manifest.excluded)) console.log(`  ${t.padEnd(24)} ${why}`);
  }

  const client = await connect();

  /**
   * Rejouer le DDL embarque si la base cible n'a pas encore les tables.
   *
   * On le fait AVANT tout DELETE, et c'est le seul moment ou la restauration
   * touche a la structure : une base de recette neuve ne peut pas etre
   * alimentee autrement. Le fichier est idempotent, donc l'appliquer sur une
   * base deja pourvue ne casse rien.
   */
  async function ensureSchema() {
    const sqlPath = join(dir, 'schema.sql');
    if (!existsSync(sqlPath)) {
      console.error('  x ce dump n embarque pas de schema.sql, la base cible doit deja etre pourvue.');
      return false;
    }
    const sql = await readFile(sqlPath, 'utf8');
    await client.query(sql);
    console.log(`  schema.sql rejoue (${(await listTables(client)).length} tables presentes)`);
    return true;
  }

  // Le dry-run se contente de lire : le DELETE est rollback, mais on ne lance
  // meme pas la transaction.
  if (!confirmed && !dryRun) {
    const target = describeTarget();
    console.log('\n' + '='.repeat(72));
    console.log(`  RESTAURATION REELLE sur ${target}`);
    console.log(`  ${dumpTables.length} tables seront DELETE puis reecrites.`);
    console.log('  Relance avec --yes pour confirmer, ou --dry-run pour simuler.');
    console.log('='.repeat(72));
    await client.end();
    process.exit(2);
  }

  try {
    // Le dry-run n'affichait que le manifeste : chaque mode de defaillance reel
    // (fichier corrompu, derive de schema, mauvaise base) surgissait APRES le
    // DELETE. Il verifie desormais ce qui peut vraiment casser, puis s'arrete.
    let problems = 0;
    let coverage = await analyseCoverage(client, manifest, dir);
    console.log('');

    // Cible vierge : la couverture est vide, il n'y a rien a ecraser. On
    // bootstrap le schema du dump avant d'analyser quoi que ce soit.
    if (coverage.unknown.length === dumpTables.length) {
      if (createSchema) {
        if (dryRun) {
          // Un dry-run n'ecrit rien : on se contente d'annoncer le bootstrap.
          console.log(`  base cible vierge : ${coverage.unknown.length} tables a creer (--create-schema, non joue en simulation)`);
        } else {
          console.log(`  base cible vierge : ${coverage.unknown.length} tables a creer`);
          // DDL hors transaction de donnees : il doit survivre a un echec de
          // l'insertion, et un schema a moitie pose ne coute rien a rejouer.
          if (await ensureSchema()) coverage = await analyseCoverage(client, manifest, dir);
          else problems += 1;
        }
      } else {
        console.error(`  x la base cible ne contient aucune des ${dumpTables.length} tables du dump.`);
        console.error('    passe --create-schema pour y rejouer le DDL embarque dans le dump.');
        problems += 1;
      }
    }

    if (coverage.missing.length) {
      const list = coverage.missing.join(', ');
      console.error(`  x ${coverage.missing.length} table(s) vivantes absentes du dump : ${list}`);
      if (manifest.version === undefined) {
        console.error('    ce dump date d avant la generalisation : il ne couvre que 5 tables.');
        console.error('    le restaurer viderait par cascade tout ce qui n y figure pas.');
      } else {
        console.error('    le schema a bouge depuis le dump, ou le dump est partiel.');
      }
      if (!allowPartial) {
        console.error('    REFUS. Refais un backup, ou passe --allow-partial si c est assume.');
        problems += 1;
      } else {
        console.error('    continue car --allow-partial a ete passe');
      }
    } else if (coverage.live.length) {
      console.log(`  v couverture complete : ${coverage.dump.length} tables du dump presentes en base`);
    }

    if (coverage.unknown.length) {
      console.error(`  x ${coverage.unknown.length} table(s) du dump absentes de la base cible : ${coverage.unknown.join(', ')}`);
      if (!allowDrift) {
        console.error('    la restauration echouerait sur une table inexistante (ou --allow-drift)');
        problems += 1;
      }
    }
    if (coverage.orphanFiles.length) {
      console.error(`  x fichier(s) de donnees manquant(s) : ${coverage.orphanFiles.join(', ')}`);
      problems += 1;
    }

    // Schema : pour chaque table, les colonnes vivantes doivent exister dans le
    // dump, table par table. La version d'avant mettait toutes les colonnes du
    // dump dans un seul Set, si bien qu'une colonne de `calls` masquait son
    // absence sur `contacts`.
    const schemaPath = join(dir, 'schema.json');
    if (existsSync(schemaPath)) {
      const byTable = new Map();
      for (const c of JSON.parse(await readFile(schemaPath, 'utf8'))) {
        if (!byTable.has(c.table_name)) byTable.set(c.table_name, new Set());
        byTable.get(c.table_name).add(c.column_name);
      }
      const liveCols = await client.query(`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
      `);
      const liveByTable = new Map();
      for (const c of liveCols.rows) {
        if (!liveByTable.has(c.table_name)) liveByTable.set(c.table_name, new Set());
        liveByTable.get(c.table_name).add(c.column_name);
      }
      let checked = 0;
      const bad = [];
      for (const [table, cols] of liveByTable) {
        if (!byTable.has(table)) continue; // table du dump absent : signale plus haut
        checked += 1;
        const missingCols = [...cols].filter(c => !byTable.get(table).has(c));
        if (missingCols.length) bad.push(`${table}(${missingCols.join(', ')})`);
      }
      if (bad.length) {
        console.error(`  x colonnes presentes en base mais absentes du dump : ${bad.join(' ; ')}`);
        console.error('    une restauration echouerait sur une colonne inconnue');
        problems += 1;
      } else {
        console.log(`  v schema : ${checked} tables comparees, aucune colonne manquante`);
      }
    }

    for (const [table, expected] of Object.entries(manifest.tables || {})) {
      const file = join(dir, `${table}.json`);
      if (!existsSync(file)) { problems += 1; continue; }
      const raw = await readFile(file, 'utf8');
      const sum = manifest.checksums?.[table];
      if (sum) {
        const actual = createHash('sha256').update(raw).digest('hex');
        if (actual !== sum) {
          console.error(`  x ${table.padEnd(24)} checksum invalide (dump corrompu ou tronque)`);
          problems += 1;
          continue;
        }
      }
      let rows;
      try {
        rows = JSON.parse(raw);
      } catch {
        console.error(`  x ${table.padEnd(24)} JSON illisible`);
        problems += 1;
        continue;
      }
      if (rows.length !== expected) {
        console.error(`  x ${table.padEnd(24)} ${rows.length} lignes, manifeste annonce ${expected}`);
        problems += 1;
        continue;
      }
      const liveRows = await client
        .query(`SELECT count(*)::int AS n FROM ${q(table)}`)
        .then(r => r.rows[0].n)
        .catch(() => null);

      // Un dump coherent mais bien plus petit que la table vivante est le cas
      // dangereux : les checksums passent, le manifeste est d'accord, et la
      // restauration effacerait quand meme l'essentiel des lignes reelles. Les
      // lignes creees depuis l'instantane sont normales, seul un ecart net est
      // fatal.
      if (liveRows !== null && liveRows > 0 && rows.length < liveRows * 0.5) {
        console.error(
          `  x ${table.padEnd(24)} ${rows.length} lignes dans le dump pour ${liveRows} en base :` +
          ' incoherence majeure',
        );
        if (!allowDrift) {
          console.error('    une restauration remplacerait la base par un jeu de donnees bien plus petit');
          console.error('    corrige le dump, ou passe --allow-drift si c est voulu');
          problems += 1;
          continue;
        }
        console.error('    continue car --allow-drift a ete passe');
      }
      const drift = liveRows === null || liveRows === rows.length ? '' : ` (base actuelle : ${liveRows})`;
      console.log(`  v ${table.padEnd(24)} ${String(rows.length).padStart(7)} lignes, checksum valide${drift}`);
    }

    const target = describeTarget();
    console.log(`\n  Cible de restauration : ${target}`);

    if (dryRun) {
      console.log('  ATTENTION : une restauration reelle DELETE puis reecrit chaque table');
      console.log('             ci-dessus. La base de production serait remplacee.');
      console.log('  Les sequences seront ensuite ramenees au max de chaque table (setval).');
      await client.end();
      console.log(problems === 0
        ? '\nSimulation terminee : aucune ecriture effectuee, sauvegarde exploitable.'
        : `\nSimulation terminee : ${problems} probleme(s), sauvegarde NON exploitable en l'etat.`);
      process.exit(problems === 0 ? 0 : 1);
    }

    if (problems) {
      await client.end();
      console.error(`\nRestauration annulee avant toute ecriture : ${problems} probleme(s).`);
      process.exit(1);
    }

    // -------- Ecriture --------
    // Ordre d'insertion : parents d'abord (tri topologique). Ordre de DELETE :
    // l'inverse, donc aucune cascade ne touche une table qu'on va reecrire.
    const insertOrder = manifest.order?.length
      ? manifest.order.filter(t => dumpTables.includes(t))
      : orderTables(dumpTables, await listForeignKeys(client));
    const deleteOrder = [...insertOrder].reverse();

    let fkMode = null;
    const touched = [...insertOrder];
    try {
      await client.query('BEGIN');
      fkMode = await suspendForeignKeys(client, [...touched, ...(manifest.excluded ? Object.keys(manifest.excluded) : [])]);
      console.log(`  cles etrangeres suspendues le temps de la transaction (${fkMode})`);

      for (const table of deleteOrder) {
        await client.query(`DELETE FROM ${q(table)}`);
      }

      for (const table of insertOrder) {
        const rows = JSON.parse(await readFile(join(dir, `${table}.json`), 'utf8'));
        await insertRows(client, table, rows);
        console.log(`  ${table.padEnd(24)} ${String(rows.length).padStart(7)} lignes restaurees`);
      }

      await reenableForeignKeys(client, touched, fkMode);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Restauration annulee, la base est intacte :', err.message);
      process.exit(1);
    }

    // Les sequences vivent hors des donnees : les reinitialiser ne peut pas
    // revenir en arriere, mais les sauter laisse les insertions futures en
    // panne. Un echec ici doit etre bruyant.
    try {
      await resetSerialSequences(client, insertOrder);
    } catch (err) {
      console.error('Donnees restaurees, MAIS le reset des sequences a echoue :', err.message);
      console.error('Les prochaines insertions remonteront des collisions de cle.');
      await client.end();
      process.exit(1);
    }

    console.log('\nRestauration terminee.');
    console.log(`Verification : BACKUP_DATABASE_URL=... node scripts/backup-postgres.mjs check ${dir}`);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Garder les BACKUP_KEEP dumps les plus recents.
 *
 * Sans ca, un cron quotidien remplit silencieusement le volume jusqu'a ce que les
 * ecritures echouent, et on se retrouve avec un job de sauvegarde qui n'a pas
 * produit de sauvegarde exploitable depuis des semaines. Le repertoire le plus
 * recent n'est jamais supprime.
 *
 * Particularite : le dump le plus recent qui soit COMPLET est protege meme
 * s'il est plus ancien que la fenetre de retention. Sans ca, une serie de dumps
 * partiels pouvait purger les derniers dumps complets et laisser un backup
 * « recent » incapable de restaurer quoi que ce soit.
 */
async function prune(liveTables = null) {
  if (!existsSync(BACKUP_ROOT)) return;
  const dirs = (await readdir(BACKUP_ROOT, { withFileTypes: true }))
    .filter(e => e.isDirectory() && e.name.startsWith('pg-'))
    .map(e => e.name)
    .sort(); // noms horodates : le tri lexicographique est le tri chronologique

  const complete = [];
  for (const name of dirs) {
    const manifestPath = join(BACKUP_ROOT, name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    const m = JSON.parse(await readFile(manifestPath, 'utf8'));
    const covered = new Set([...Object.keys(m.tables || {}), ...Object.keys(m.excluded || {})]);
    // Complet = couvre tout le schema connu, ou le dump est de la generation
    // 5 tables (avant generalisation), ou le schema a evolue depuis.
    const isFullCoverage = !liveTables || liveTables.every(t => covered.has(t));
    if (isFullCoverage) complete.push(name);
  }
  const protectedName = complete[complete.length - 1] || dirs[dirs.length - 1];

  const excess = dirs.length - BACKUP_KEEP;
  if (excess <= 0) {
    console.log(`  ${dirs.length} sauvegarde(s), rien a purger (BACKUP_KEEP=${BACKUP_KEEP}).`);
    return;
  }
  let purged = 0;
  for (const name of dirs.slice(0, excess)) {
    if (name === protectedName) {
      console.log(`  conserve  ${name} (derniere sauvegarde complete)`);
      continue;
    }
    const target = join(BACKUP_ROOT, name);
    await rm(target, { recursive: true, force: true });
    console.log(`  purge    ${name}`);
    purged += 1;
  }
  console.log(`  ${purged} sauvegarde(s) purgee(s), ${BACKUP_KEEP} conservee(s) au plus`);
}

/**
 * Dernier dump exploitable.
 *
 * On saute les repertoire sans manifest.json : un backup interrompu (reseau coupe,
 * disque plein) en laisse un, et sans ce filtre `restore` sans argument et
 * `check` tomberaient sur lui au lieu du dernier dump reellement complet.
 */
async function latestBackup() {
  if (!existsSync(BACKUP_ROOT)) return null;
  const entries = (await readdir(BACKUP_ROOT, { withFileTypes: true }))
    .filter(e => e.isDirectory() && e.name.startsWith('pg-'))
    .map(e => e.name)
    .sort();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (existsSync(join(BACKUP_ROOT, entries[i], 'manifest.json'))) {
      return join(BACKUP_ROOT, entries[i]);
    }
  }
  return null;
}

/**
 * Etat du systeme de sauvegarde : ou on pointe, est-ce joignable, et jusqu'ou
 * la couverture va-t-elle. Lecture seule, aucune ecriture.
 *
 * Avec un repertoire en argument, on compare en plus les comptes de lignes du
 * dump avec la base vivante : c'est la preuve qu'une restauration a reussi.
 */
async function check(dir = null) {
  const target = describeTarget();
  console.log(`  Cible     : ${target}`);
  console.log(`  Contexte  : ${process.env.RAILWAY_ENVIRONMENT ? 'Railway (interne)' : 'local'}`);
  console.log(`  Dump root : ${BACKUP_ROOT}   BACKUP_KEEP=${BACKUP_KEEP}`);

  const client = await connect();
  try {
    const { rows } = await client.query('SELECT current_database() AS db, version() AS v');
    console.log(`  Connexion : OK (${rows[0].db})`);

    const live = await listTables(client);
    // query_to_xml dans la liste de selection : un seul aller-retour pour
    // compter les 23 tables, le nom de la table courante etant dans le scope.
    const counted = await client.query(`
      SELECT t.table_name,
             (xpath('/row/c/text()', query_to_xml(
                format('select count(*) c from %I.%I', t.table_schema, t.table_name),
                false, true, '')))[1]::text::bigint AS n
        FROM information_schema.tables t
       WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       ORDER BY t.table_name
    `).catch(() => ({ rows: [] }));
    const total = counted.rows.reduce((a, r) => a + Number(r.n || 0), 0);
    console.log(`  Schema    : ${live.length} tables, ${total} lignes au total`);
    for (const t of EXCLUDED.keys()) {
      if (live.includes(t)) console.log(`  Exclue    : ${t} (${EXCLUDED.get(t)})`);
    }

    const dumpDir = dir || await latestBackup();
    if (!dumpDir) {
      console.log('  Dump      : aucun (BACKUP_ROOT vide)');
      return;
    }
    const manifestPath = join(dumpDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      console.error(`  Dump      : ${dumpDir} n'a pas de manifest.json`);
      process.exitCode = 1;
      return;
    }
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const dump = new Set(Object.keys(manifest.tables || {}));
    const declared = new Set(Object.keys(manifest.excluded || {}));
    const missing = live.filter(t => !dump.has(t) && !declared.has(t));

    console.log(`  Dump      : ${dumpDir}`);
    console.log(`              ${manifest.createdAt}, format v${manifest.version ?? 1}, ${dump.size} tables`);
    if (missing.length) {
      console.error(`  Couverture: INCOMPLETE - ${missing.length} table(s) vivantes absentes du dump`);
      console.error(`              ${missing.join(', ')}`);
      process.exitCode = 1;
    } else {
      console.log('  Couverture: COMPLETE (toutes les tables vivantes sont dans le dump)');
    }

    if (dir) {
      // Comparaison ligne a ligne : la preuve qu'une restauration a reussi.
      console.log('\n  Ecart dump / base vivante :');
      let mismatches = 0;
      const dumpCounts = new Map();
      for (const t of dump) {
        const rowsN = await client.query(`SELECT count(*)::int AS n FROM ${q(t)}`).catch(() => null);
        const liveN = rowsN ? rowsN.rows[0].n : null;
        dumpCounts.set(t, liveN);
        const expected = manifest.tables[t];
        const ok = liveN === expected;
        if (!ok) mismatches += 1;
        const flag = ok ? 'v' : 'x';
        console.log(`    ${flag} ${t.padEnd(24)} dump ${String(expected).padStart(7)}   base ${String(liveN ?? '-').padStart(7)}`);
      }
      if (!mismatches) {
        console.log(`\n  Les ${dump.size} tables sont lisibles et alignees sur le dump.`);
      } else {
        console.error(`\n  ${mismatches} table(s) divergent du dump.`);
        process.exitCode = 1;
      }
    }
  } catch (err) {
    console.error(`  Connexion : ECHEC - ${err.message}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const flag = (name) => argv.includes(name);
  const positional = argv.slice(1).find(a => !a.startsWith('--'));

  // Sans argument : on sauvegarde. Imprime la cible atteignable et la
  // couverture sans rien exporter. Une sauvegarde qui vise silencieusement la
  // mauvaise base est pire que pas de sauvegarde du tout.
  if (command === 'check') {
    await check(positional && positional !== 'check' ? positional : null);
    return;
  }

  if (command === 'restore' || command === '--restore') {
    const dir = positional && positional !== 'restore' ? positional : await latestBackup();
    if (!dir) { console.error('Aucune sauvegarde trouvee.'); process.exit(1); }
    await restore(dir, {
      dryRun: flag('--dry-run'),
      allowDrift: flag('--allow-drift'),
      allowPartial: flag('--allow-partial'),
      createSchema: flag('--create-schema'),
      confirmed: flag('--yes') || flag('--force'),
    });
    return;
  }

  if (command === 'prune') {
    // La completude se juge sur le schema vivant, donc on se connecte. Si la
    // base est injoignable on purge quand meme, sur une couverture presumee.
    let live = null;
    const client = await connect().catch(() => null);
    if (client) {
      live = await listTables(client).catch(() => null);
      await client.end().catch(() => {});
    }
    await prune(live);
    return;
  }

  await backup();
  const client = await connect().catch(() => null);
  if (client) {
    const live = await listTables(client).catch(() => null);
    await client.end().catch(() => {});
    await prune(live);
  }
}

// Même garde que scripts/seed-demo.mjs pour que `connection()` reste testable.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

export { main };