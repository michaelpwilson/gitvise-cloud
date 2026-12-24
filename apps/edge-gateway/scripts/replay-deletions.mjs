#!/usr/bin/env node
/**
 * Runs finished deletions again after the database was restored to an earlier time.
 *
 * A restore brings deleted accounts and organizations back. Each finished deletion left `deletions/<job id>.json` in
 * R2 (ids and a time, nothing else). This lists those finished after a given time and says which of their subjects
 * exist again. It changes nothing unless `--apply` is given, which puts their rows back in `deletion_jobs`; the
 * gateway's quarter-hour timer then runs them.
 *
 *   node scripts/replay-deletions.mjs --config <wrangler config> --since <time restored to> [--apply]
 *
 * `--since` is an ISO time, the one the database was restored to. `--local` reads wrangler's local copies instead of
 * the account's (with `--persist-to <dir>` for another directory than the config's `.wrangler/state`). Only ids and
 * counts are printed.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { replayDeletions } from './replay-deletions-core.mjs';

/** JSON with comments and trailing commas, as Wrangler reads it. */
export function parseJsonc(text) {
  const stripped = text.replace(/("(?:\\.|[^"\\])*")|\/\/.*$|\/\*[\s\S]*?\*\//gm, (_match, string) => string ?? '');
  return JSON.parse(stripped.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_match, string) => string ?? ''));
}

export function optionsOf(argv) {
  const options = { apply: false, local: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--local') options.local = true;
    else if (arg === '--config') options.config = argv[(i += 1)];
    else if (arg === '--since') options.since = Date.parse(argv[(i += 1)] ?? '');
    else if (arg === '--persist-to') options.persistTo = argv[(i += 1)];
    else throw new Error(`unknown option ${arg}`);
  }
  if (!options.config) throw new Error('--config <wrangler config> is required: it says which database and bucket');
  if (!Number.isFinite(options.since)) throw new Error('--since <ISO time> is required: the time the database was restored to');
  return options;
}

/** A config holding only the database and the bucket, reaching the account's own unless `local`. */
export function configFor(config, local) {
  const database = config.d1_databases?.find((entry) => entry.binding === 'D1');
  const bucket = config.r2_buckets?.find((entry) => entry.binding === 'R2');
  if (database === undefined || bucket === undefined) throw new Error('that config has no D1 binding and R2 binding');
  return {
    name: config.name,
    compatibility_date: config.compatibility_date,
    ...(config.account_id === undefined ? {} : { account_id: config.account_id }),
    d1_databases: [{ ...database, remote: !local }],
    r2_buckets: [{ ...bucket, remote: !local }],
  };
}

async function main(argv) {
  const options = optionsOf(argv);
  const path = resolve(options.config);
  const reduced = configFor(parseJsonc(readFileSync(path, 'utf8')), options.local);
  const [database] = reduced.d1_databases;
  console.log(`${options.local ? 'Local copy of' : 'Account'} database ${database.database_name} (${database.database_id}), bucket ${reduced.r2_buckets[0].bucket_name}${options.apply ? ', APPLYING' : ', read only'}`);

  const dir = mkdtempSync(join(tmpdir(), 'replay-deletions-'));
  const { getPlatformProxy } = await import('wrangler');
  let proxy;
  try {
    writeFileSync(join(dir, 'wrangler.json'), JSON.stringify(reduced));
    const state = resolve(options.persistTo ?? join(dirname(path), '.wrangler/state'), 'v3');
    proxy = await getPlatformProxy({ configPath: join(dir, 'wrangler.json'), persist: options.local ? { path: state } : false });
    await replayDeletions({ db: proxy.env.D1, bucket: proxy.env.R2, since: options.since, apply: options.apply, log: (line) => console.log(line) });
  } finally {
    await proxy?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
