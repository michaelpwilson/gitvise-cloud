import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * API migrations the hosted database has but `migrations/` never carried, each named with the gateway file it
 * runs after. The hosted database received them outside this folder, so a fresh database built from
 * `migrations/` alone has no `releases` table, and 0056, 0057 and 0059 (which alter and refer to it) fail.
 * Tests read these from the API's Drizzle folder, the source of truth. Nothing is added to `migrations/`,
 * because Wrangler would apply any new file there to the hosted database.
 */
const API_ONLY_MIGRATIONS = [{ file: '0003_release_management.sql', after: '0009_ci_repair_attempts.sql' }];

/** The API's Drizzle folder: GITVISE_API_DRIZZLE_D1 (as in scripts/d1-deploy.mjs), the sibling checkout, or beside the linked core package. */
function apiDrizzleDir(): string {
  const candidates = [
    process.env.GITVISE_API_DRIZZLE_D1,
    path.resolve(here, '../../../gitvise/apps/api/drizzle-d1'),
    (() => {
      try {
        return path.resolve(realpathSync(path.resolve(here, '../../node_modules/@galelight/core')), '../../apps/api/drizzle-d1');
      } catch {
        return undefined;
      }
    })(),
  ];
  const found = candidates.find((candidate) => candidate !== undefined && existsSync(candidate));
  if (found === undefined) {
    throw new Error("The API's Drizzle migrations were not found. Set GITVISE_API_DRIZZLE_D1 to gitvise/apps/api/drizzle-d1.");
  }
  return found;
}

/** The gateway's migrations in order, with each API-only file placed after the gateway file it follows. */
async function testMigrations() {
  const gateway = await readD1Migrations(path.join(here, 'migrations'));
  const api = await readD1Migrations(apiDrizzleDir());
  const ordered = [];
  for (const migration of gateway) {
    ordered.push(migration);
    for (const extra of API_ONLY_MIGRATIONS.filter((entry) => entry.after === migration.name)) {
      const found = api.find((candidate) => candidate.name === extra.file);
      if (found === undefined) throw new Error(`${extra.file} is missing from the API's Drizzle folder.`);
      ordered.push(found);
    }
  }
  if (ordered.length !== gateway.length + API_ONLY_MIGRATIONS.length) {
    throw new Error('An API-only migration names a gateway file that is not in migrations/.');
  }
  return ordered;
}

// Tests run inside workerd through the Cloudflare Vitest plugin. Bindings come from the test config, not
// from wrangler.jsonc, so tests never touch containers, R2, Workers AI, or any remote resource. D1 is a local
// Miniflare database that gets the real migrations applied in test/support/apply-migrations.ts.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: './test/wrangler.test.jsonc' },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await testMigrations(),
        },
      },
    })),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/support/apply-migrations.ts'],
  },
});
