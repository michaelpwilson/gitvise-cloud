#!/usr/bin/env node
/**
 * Gives an EMPTY staging database the same structure as production, once.
 *
 * scripts/d1-deploy.mjs only upgrades a database that already has Wrangler's `d1_migrations` ledger; the gateway's
 * migration files and the API's Drizzle files do not replay to the same schema on an empty database. So staging
 * starts as a copy of production's STRUCTURE: every table, index, view and trigger, plus the ledger of which
 * migration files have been applied. From then on `d1-deploy.mjs` upgrades it exactly as it upgrades production.
 *
 * No row of production data is read except the ledger (file names and dates). Production is only ever queried
 * with SELECT. This script refuses to run when staging already has any table, and it can only write to the
 * database named in wrangler.staging.jsonc, which scripts/staging-config.mjs guarantees is not production's.
 *
 * Usage (from apps/edge-gateway, after `node scripts/staging-config.mjs`):
 *   node scripts/d1-bootstrap-staging.mjs            copy the structure
 *   node scripts/d1-bootstrap-staging.mjs --dry-run  write the SQL to a file and print its path; change nothing
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonc } from './staging-config.mjs';

const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGING_CONFIG = 'wrangler.staging.jsonc';

const quoteText = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** Tables SQLite or D1 own. They are never copied. */
const internal = (name) => name.startsWith('sqlite_') || name.startsWith('_cf_');

/**
 * Turns production's `sqlite_master` rows and ledger rows into the SQL that rebuilds the structure. Tables come
 * first, then indexes and views, then triggers, so nothing is created before what it refers to. The tables SQLite
 * creates by itself for a virtual table are skipped: creating the virtual table makes them.
 */
export function bootstrapSql(objects, ledger) {
  const usable = objects.filter((row) => typeof row.sql === 'string' && row.sql.trim() !== '' && !internal(row.name));
  const virtual = usable.filter((row) => /^CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql)).map((row) => row.name);
  const shadow = (name) => virtual.some((table) => name !== table && name.startsWith(`${table}_`));
  const ofType = (type) => usable.filter((row) => row.type === type && !shadow(row.name));
  const statements = [...ofType('table'), ...ofType('index'), ...ofType('view'), ...ofType('trigger')].map(
    (row) => `${row.sql.trim().replace(/;+\s*$/, '')};`,
  );
  if (!ofType('table').some((row) => row.name === 'd1_migrations')) {
    throw new Error('production has no d1_migrations table, so there is no ledger to copy');
  }
  for (const row of ledger) {
    if (typeof row.name !== 'string' || !/^[\w.-]+\.sql$/.test(row.name)) {
      throw new Error(`unexpected ledger entry: ${JSON.stringify(row).slice(0, 120)}`);
    }
    statements.push(`INSERT INTO d1_migrations (name, applied_at) VALUES (${quoteText(row.name)}, ${quoteText(row.applied_at)});`);
  }
  return `${statements.join('\n')}\n`;
}

function wrangler(args) {
  const result = spawnSync('npx', ['wrangler', ...args], {
    cwd: gatewayRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

function query(database, configArgs, sql) {
  const out = wrangler(['d1', 'execute', database, '--remote', '--json', '--command', sql, ...configArgs]);
  const parsed = JSON.parse(out.slice(out.search(/[[{]/)));
  return parsed[0].results;
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!existsSync(path.join(gatewayRoot, STAGING_CONFIG))) {
    throw new Error(`${STAGING_CONFIG} is missing. Run \`node scripts/staging-config.mjs\` first.`);
  }
  const production = parseJsonc(readFileSync(path.join(gatewayRoot, 'wrangler.jsonc'), 'utf8')).d1_databases[0];
  const staging = parseJsonc(readFileSync(path.join(gatewayRoot, STAGING_CONFIG), 'utf8')).d1_databases[0];
  if (staging.database_id === production.database_id || staging.database_name === production.database_name) {
    throw new Error('the staging config names the production database. Refusing to write to it.');
  }
  const stagingArgs = ['--config', STAGING_CONFIG];

  const existing = query(staging.database_name, stagingArgs, "SELECT name FROM sqlite_master WHERE type = 'table'").filter(
    (row) => !internal(row.name),
  );
  if (existing.length > 0) {
    throw new Error(`${staging.database_name} already has ${existing.length} table(s). This script only fills an empty database.`);
  }

  const objects = query(
    production.database_name,
    [],
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') ORDER BY rowid",
  );
  const ledger = query(production.database_name, [], 'SELECT name, applied_at FROM d1_migrations ORDER BY id');
  const sql = bootstrapSql(objects, ledger);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gitvise-staging-schema-')), 'schema.sql');
  writeFileSync(file, sql);
  console.log(`[d1-bootstrap-staging] ${sql.split('\n').length - 1} statements, ${ledger.length} ledger entries → ${file}`);
  if (dryRun) {
    console.log('[d1-bootstrap-staging] dry run: nothing was changed.');
    return;
  }
  wrangler(['d1', 'execute', staging.database_name, '--remote', '--yes', '--file', file, ...stagingArgs]);
  const after = query(staging.database_name, stagingArgs, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'");
  console.log(`[d1-bootstrap-staging] ${staging.database_name} now has ${after[0].n} tables.`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`[d1-bootstrap-staging] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
