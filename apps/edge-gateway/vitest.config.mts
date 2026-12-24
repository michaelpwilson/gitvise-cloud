import { existsSync, readFileSync, realpathSync } from 'node:fs';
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
const API_ONLY_MIGRATIONS = [
  { file: '0003_release_management.sql', after: '0009_ci_repair_attempts.sql' },
  // The default-branch preview's row, which 0066_preview_hardening.sql adds a column to.
  { file: '0021_repository_previews.sql', after: '0018_workspace_agent_configs.sql' },
  // Usage Credits: wallets, ledger_entries, wallet_caps and wallet_holds. Skipped once `migrations/` carries the file.
  { file: '0063_usage_credits.sql', after: '0061_comment_and_reply_reactions.sql' },
  // Feedback reports, which 0032_feedback_attachments.sql refers to. Without them no organization can be deleted.
  { file: '0023_feedback_reports.sql', after: '0018_workspace_agent_configs.sql' },
  // A workspace's inference policy, which every hosted model call now reads.
  { file: '0014_organization_inference_policies.sql', after: '0018_workspace_agent_configs.sql' },
  // Provider keys, and the teammate table rebuilt to allow their models. Skipped once `migrations/` carries the file.
  { file: '0068_provider_keys.sql', after: '0067_usage_credits_payments.sql' },
  // Single sign-on per Team. Skipped once `migrations/` carries the file.
  { file: '0071_team_sso.sql', after: '0067_usage_credits_payments.sql' },
  // The outbox the API signs the activity log from, which single sign-on settings write to.
  { file: '0072_audit_pending_records.sql', after: '0067_usage_credits_payments.sql' },
];

/**
 * The Usage Credits library in the gitvise checkout: GITVISE_USAGE_CREDITS_SRC, or the sibling checkout. It is the
 * same file `paths` names in tsconfig.json, which Wrangler's bundler reads; Vite does not read `paths`.
 */
function usageCreditsEntry(): string {
  const entry = process.env.GITVISE_USAGE_CREDITS_SRC ?? path.resolve(here, '../../../gitvise/libs/billing/src/usage-credits/index.ts');
  if (!existsSync(entry)) {
    throw new Error('The Usage Credits library was not found. Set GITVISE_USAGE_CREDITS_SRC to gitvise/libs/billing/src/usage-credits/index.ts.');
  }
  return entry;
}

/** The teammate catalog and settings rules in the gitvise checkout: GITVISE_FLOW_AGENT_CONFIG_SRC, or the sibling checkout. */
function agentConfigEntry(): string {
  const entry = process.env.GITVISE_FLOW_AGENT_CONFIG_SRC ?? path.resolve(here, '../../../gitvise/libs/flow/src/workers-ai-catalog.ts');
  if (!existsSync(entry)) {
    throw new Error('The teammate settings rules were not found. Set GITVISE_FLOW_AGENT_CONFIG_SRC to gitvise/libs/flow/src/workers-ai-catalog.ts.');
  }
  return entry;
}

/** Who runs the service, in the gitvise checkout: GITVISE_COMPANY_SRC, or the sibling checkout. */
function companyEntry(): string {
  const entry = process.env.GITVISE_COMPANY_SRC ?? path.resolve(here, '../../../gitvise/packages/company/src/index.ts');
  if (!existsSync(entry)) {
    throw new Error('The company settings were not found. Set GITVISE_COMPANY_SRC to gitvise/packages/company/src/index.ts.');
  }
  return entry;
}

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
  // An API file that `migrations/` has since received under the same name is already in `gateway`.
  const apiOnly = API_ONLY_MIGRATIONS.filter((entry) => !gateway.some((migration) => migration.name === entry.file));
  for (const migration of gateway) {
    ordered.push(migration);
    for (const extra of apiOnly.filter((entry) => entry.after === migration.name)) {
      const found = api.find((candidate) => candidate.name === extra.file);
      if (found === undefined) throw new Error(`${extra.file} is missing from the API's Drizzle folder.`);
      ordered.push(found);
    }
  }
  if (ordered.length !== gateway.length + apiOnly.length) {
    throw new Error('An API-only migration names a gateway file that is not in migrations/.');
  }
  return ordered;
}

/**
 * The API's own description of its routes, so a test can list every write an SSO session might reach there. It sits
 * beside the Drizzle folder.
 */
function apiOpenApi(): unknown {
  return JSON.parse(readFileSync(path.resolve(apiDrizzleDir(), '../openapi.json'), 'utf8'));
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
          TEST_OPENAPI: apiOpenApi(),
        },
      },
    })),
  ],
  resolve: {
    alias: {
      // Before the entry it sits under, which would otherwise match it.
      '@galelight/usage-credits/platform-facts': path.join(path.dirname(usageCreditsEntry()), 'platform-facts.ts'),
      '@galelight/usage-credits': usageCreditsEntry(), '@galelight/flow/agent-config': agentConfigEntry(),
      '@galelight/company': companyEntry(),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/support/apply-migrations.ts'],
  },
});
