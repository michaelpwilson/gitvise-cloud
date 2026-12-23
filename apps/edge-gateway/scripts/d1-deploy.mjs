#!/usr/bin/env node
/**
 * Brings the shared D1 database up to the API's Drizzle schema, then deploys the edge gateway.
 *
 * The API's tables are defined by gitvise/apps/api/drizzle-d1 (the source of truth). The gateway's `migrations/`
 * folder is what Wrangler applies, and Wrangler records every file it applies in the `d1_migrations` ledger. A
 * Drizzle file therefore has to reach `migrations/` before Wrangler can apply it. This script does that:
 *
 *   1. Replays drizzle-d1 in order into an in-memory SQLite database, to learn what each file creates
 *      (tables, indexes, triggers, and columns added to existing tables).
 *   2. Reads the remote schema, read-only, and finds the files that create something the database lacks.
 *   3. Copies each such file into `migrations/` under its own name. A file already present there must match.
 *   4. Runs `wrangler d1 migrations apply gitvise`, which applies and records every pending file.
 *   5. Re-reads the remote schema and fails if any API object is still missing.
 *   6. Runs `wrangler deploy`.
 *
 * A Drizzle file whose objects all exist is never copied, so its CREATE statements never run a second time.
 * This script only upgrades a database that already has the `d1_migrations` ledger. It does not bootstrap an
 * empty one, because the gateway chain and the Drizzle chain do not replay to the same schema on their own.
 *
 * Usage (run from apps/edge-gateway):
 *   node scripts/d1-deploy.mjs               sync, migrate, verify, deploy
 *   node scripts/d1-deploy.mjs --migrate-only sync, migrate, verify; no deploy
 *   node scripts/d1-deploy.mjs --check-only   read-only drift report; exits 1 on drift
 *
 * Environment:
 *   GITVISE_DEPLOY_ENV      `staging` targets gitvise-staging through wrangler.staging.jsonc. Unset means production.
 *   GITVISE_API_DRIZZLE_D1  path to the Drizzle folder (default: ../../../gitvise/apps/api/drizzle-d1)
 *   GITVISE_D1_TARGET       `remote` (default) or `local`. `local` exists so the apply path can be exercised safely.
 *   GITVISE_CONTAINERS_ROLLOUT  `immediate` replaces production containers at once, as staging always does. It
 *                           interrupts whatever runs in them. Unset keeps the gradual rollout; other values are refused.
 *
 * Requires Node 22.13 or later (for the built-in `node:sqlite`).
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { commitVarArgs } from './commit-vars.mjs';

// GITVISE_DEPLOY_ENV=staging targets the staging copy: its own database and the generated wrangler.staging.jsonc
// (see scripts/staging-config.mjs). Any other value is refused, so a typo can never fall through to production.
const deployEnv = process.env.GITVISE_DEPLOY_ENV ?? 'production';
if (deployEnv !== 'production' && deployEnv !== 'staging') {
  console.error(`[d1-deploy] ERROR: unknown GITVISE_DEPLOY_ENV "${deployEnv}". Use "staging" or leave it unset for production.`);
  process.exit(1);
}
const staging = deployEnv === 'staging';
// Checked here, before anything is read or applied.
const rollout = process.env.GITVISE_CONTAINERS_ROLLOUT;
if (rollout !== undefined && rollout !== 'immediate') {
  console.error(`[d1-deploy] ERROR: unknown GITVISE_CONTAINERS_ROLLOUT "${rollout}". Use "immediate" or leave it unset.`);
  process.exit(1);
}
const DATABASE = staging ? 'gitvise-staging' : 'gitvise';
/** Appended to every Wrangler call, so no call can read the production config by default while staging is the target. */
const configArgs = staging ? ['--config', 'wrangler.staging.jsonc'] : [];
const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(gatewayRoot, 'migrations');
const drizzleDir =
  process.env.GITVISE_API_DRIZZLE_D1 ?? path.resolve(gatewayRoot, '../../../gitvise/apps/api/drizzle-d1');
const target = process.env.GITVISE_D1_TARGET === 'local' ? '--local' : '--remote';
// Only for local runs: points Wrangler at a scratch state folder, so tests never touch the developer's local database.
const persist = process.env.GITVISE_D1_PERSIST_TO ? ['--persist-to', process.env.GITVISE_D1_PERSIST_TO] : [];

const flags = new Set(process.argv.slice(2));
const checkOnly = flags.has('--check-only');
const migrateOnly = flags.has('--migrate-only');
if (staging && !existsSync(path.join(gatewayRoot, 'wrangler.staging.jsonc'))) {
  console.error('[d1-deploy] ERROR: wrangler.staging.jsonc is missing. Run `node scripts/staging-config.mjs` first.');
  process.exit(1);
}

const log = (message) => console.log(`[d1-deploy] ${message}`);
const fail = (message) => {
  console.error(`[d1-deploy] ERROR: ${message}`);
  process.exit(1);
};

/** Runs `wrangler <args>` in the gateway folder and returns stdout. Throws with the output on failure. */
function wranglerCapture(args) {
  const result = spawnSync('npx', ['wrangler', ...args, ...configArgs], {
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

/** Runs a SQL string through `wrangler d1 execute --json` and returns one result object per statement. */
function queryJson(sql) {
  const out = wranglerCapture(['d1', 'execute', DATABASE, target, ...persist, '--json', '--command', sql]);
  const parsed = JSON.parse(out.slice(out.search(/[[{]/)));
  if (!Array.isArray(parsed)) throw new Error(`unexpected wrangler output: ${out.slice(0, 500)}`);
  return parsed;
}

/** Keys for every table, index, trigger, and column in an SQLite database. */
function schemaKeys(db) {
  const keys = new Set();
  const objects = db
    .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table','index','trigger','view') AND substr(name,1,7) <> 'sqlite_'")
    .all();
  for (const row of objects) keys.add(`${row.type}:${row.name}`);
  for (const row of objects.filter((o) => o.type === 'table')) {
    for (const column of db.prepare(`PRAGMA table_info("${row.name.replaceAll('"', '""')}")`).all()) {
      keys.add(`column:${row.name}.${column.name}`);
    }
  }
  return keys;
}

function drizzleFiles() {
  if (!existsSync(drizzleDir)) fail(`Drizzle migrations not found at ${drizzleDir}. Set GITVISE_API_DRIZZLE_D1.`);
  return readdirSync(drizzleDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

/** Replays the Drizzle files in order. Returns what each file introduces and the full expected schema. */
function replayDrizzle(files) {
  const db = new DatabaseSync(':memory:');
  let previous = new Set();
  const introduced = new Map();
  for (const file of files) {
    db.exec(readFileSync(path.join(drizzleDir, file), 'utf8'));
    const now = schemaKeys(db);
    introduced.set(
      file,
      [...now].filter((key) => !previous.has(key)),
    );
    previous = now;
  }
  db.close();
  return { introduced, expected: previous };
}

/** Schema keys that exist on the remote database, restricted to the tables we expect. */
function remoteSchema(expectedKeys) {
  const keys = new Set();
  const objects = queryJson(
    "SELECT type, name FROM sqlite_master WHERE type IN ('table','index','trigger','view') AND substr(name,1,7) <> 'sqlite_'",
  )[0].results;
  for (const row of objects) keys.add(`${row.type}:${row.name}`);

  const tables = [...expectedKeys]
    .filter((key) => key.startsWith('table:'))
    .map((key) => key.slice('table:'.length));
  if (tables.length > 0) {
    const batch = tables
      .map((table) => `PRAGMA table_info("${table.replaceAll('"', '""')}");`)
      .join(' ');
    const results = queryJson(batch);
    tables.forEach((table, index) => {
      for (const column of results[index]?.results ?? []) keys.add(`column:${table}.${column.name}`);
    });
  }
  return keys;
}

function main() {
  const files = drizzleFiles();
  const { introduced, expected } = replayDrizzle(files);
  const remote = remoteSchema(expected);

  const ledger = queryJson("SELECT name FROM sqlite_master WHERE type='table' AND name='d1_migrations'")[0].results;
  if (ledger.length === 0) {
    fail(`${DATABASE} has no d1_migrations ledger. This script upgrades an existing database; it does not bootstrap one.`);
  }

  // A file is pending when an object it creates still exists at the end of the chain and the database lacks it.
  // Objects a later file drops (for example, a table rebuilt by a later migration) are not expected, so they do not count.
  const missingFromDb = (keys) => keys.filter((key) => !remote.has(key));
  const surviving = (file) => introduced.get(file).filter((key) => expected.has(key));
  const pending = files.filter((file) => missingFromDb(surviving(file)).length > 0);
  const missing = missingFromDb([...expected]);

  log(`${files.length} Drizzle files, ${expected.size} expected objects, ${missing.length} missing on ${target.slice(2)} ${DATABASE}.`);
  for (const file of pending) {
    log(`  pending ${file}: ${missingFromDb(surviving(file)).join(', ')}`);
  }

  if (checkOnly) {
    if (pending.length === 0 && missing.length === 0) {
      log('no drift.');
      return;
    }
    if (missing.length > 0 && pending.length === 0) {
      fail(`missing with no Drizzle file to apply: ${missing.join(', ')}. Reconcile the schema by hand.`);
    }
    fail('drift found. Run `npm run db:migrate:remote` to apply the pending files.');
  }

  for (const file of pending) {
    const source = path.join(drizzleDir, file);
    const destination = path.join(migrationsDir, file);
    if (existsSync(destination)) {
      if (!readFileSync(destination).equals(readFileSync(source))) {
        fail(`${file} differs between ${drizzleDir} and migrations/. Reconcile the two copies before deploying.`);
      }
      continue;
    }
    copyFileSync(source, destination);
    log(`copied ${file} into migrations/`);
  }

  if (pending.length > 0) {
    log(`applying pending migrations to ${target.slice(2)} ${DATABASE} through Wrangler`);
    const result = spawnSync('npx', ['wrangler', 'd1', 'migrations', 'apply', DATABASE, target, ...persist, ...configArgs], {
      cwd: gatewayRoot,
      stdio: 'inherit',
    });
    if (result.status !== 0) fail('wrangler d1 migrations apply failed. Nothing was deployed.');
  } else {
    log('no pending Drizzle files; skipping migrations apply');
  }

  const after = remoteSchema(expected);
  const stillMissing = [...expected].filter((key) => !after.has(key));
  if (stillMissing.length > 0) {
    fail(`still missing after migrate: ${stillMissing.join(', ')}. Nothing was deployed.`);
  }
  log('every API table, index, and column is present.');

  if (migrateOnly) return;

  log('deploying the gateway');
  // Staging replaces its containers at once: there is no traffic to protect, and a gradual rollout would leave the
  // old image serving the checks that follow a deploy. Production does so only when asked.
  const immediate = staging || rollout === 'immediate';
  const deployArgs = ['deploy', ...configArgs, ...(immediate ? ['--containers-rollout=immediate'] : [])];
  let commitArgs;
  try {
    // Which commits this gateway is built from, for /api/health. See scripts/commit-vars.mjs.
    commitArgs = commitVarArgs(process.env);
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}. Nothing was deployed.`);
  }
  const deploy = spawnSync('npx', ['wrangler', ...deployArgs, ...commitArgs], { cwd: gatewayRoot, stdio: 'inherit' });
  if (deploy.status !== 0) process.exit(deploy.status ?? 1);
}

main();
