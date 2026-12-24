#!/usr/bin/env node
/**
 * Derives the staging gateway's Wrangler config from the production one.
 *
 * Staging is a second, complete copy of the hosted stack that shares nothing with production: its own
 * Worker, database, bucket, KV, vector index, queues, workflow and containers. It is derived, not
 * hand-written, so it cannot drift from production's shape, and the derivation refuses to produce a
 * config in which any binding still names a production resource.
 *
 * Input:  wrangler.jsonc (production) and staging.resources.json:
 *   {
 *     "workersSubdomain": "<the account's workers.dev subdomain>",
 *     "d1DatabaseId": "<id of the gitvise-staging D1 database>",
 *     "kvNamespaceId": "<id of the staging KV namespace>",
 *     "selfHost": { "workspaceId": "...", "repositoryId": "...", "dailyTokenCeiling": 500000 },  (optional)
 *     "usageCreditsEnforced": true   (optional; true makes every model call reserve Galelight Usage Credits)
 *     "githubSignIn": true           (optional; read by gitvise's scripts/staging-web-config.mjs, which then shows
 *                                     "Continue with GitHub" on the staging sign-in page. Set it only after the
 *                                     three GITHUB_OAUTH_* secrets are on the staging gateway.)
 *     "pullRequestPreviews": true    (optional; absent or false leaves hosted previews off: both
 *                                     PREVIEW_PUBLIC_ORIGIN and SCREENSHOT_WORKER_URL are written empty. True serves
 *                                     them on the staging preview host Worker, and makes gitvise's deploy script
 *                                     deploy that Worker and the staging screenshot Worker. Set it only once
 *                                     SCREENSHOT_SIGNING_SECRET is on the staging gateway and the staging screenshot
 *                                     Worker, and the gitvise-screenshots-staging bucket exists.)
 *   }
 * Output: wrangler.staging.jsonc, beside wrangler.jsonc so relative paths (images, migrations) still hold, and
 *         ../preview-host/wrangler.staging.jsonc, the staging preview host bound to the staging gateway.
 *
 * Usage (from apps/edge-gateway):  node scripts/staging-config.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STAGING_SUFFIX = '-staging';
export const STAGING_WEB_WORKER = 'gitvise-web-staging';
/** The staging screenshot Worker: `env.staging` in gitvise/apps/screenshot-worker/wrangler.jsonc. */
export const STAGING_SCREENSHOT_WORKER = 'gitvise-screenshot-worker-staging';
/** The Worker staging previews are served from (apps/preview-host). It has no host in common with the gateway or the web app. */
export const STAGING_PREVIEW_HOST_WORKER = 'gitvise-preview-host-staging';

/** Parses JSON with comments and trailing commas. Comment markers inside strings are left alone. */
export function parseJsonc(text) {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      out += text.slice(index, end + 1);
      index = end + 1;
    } else if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
    } else {
      out += char;
      index += 1;
    }
  }
  // A comma followed only by whitespace and a closing bracket is a trailing comma. Strings were copied whole
  // above, but a string could still contain ",]" — so walk again, skipping strings.
  let clean = '';
  index = 0;
  while (index < out.length) {
    const char = out[index];
    if (char === '"') {
      let end = index + 1;
      while (end < out.length && out[end] !== '"') {
        end += out[end] === '\\' ? 2 : 1;
      }
      clean += out.slice(index, end + 1);
      index = end + 1;
    } else if (char === ',' && /^\s*[\]}]/.test(out.slice(index + 1))) {
      index += 1;
    } else {
      clean += char;
      index += 1;
    }
  }
  return JSON.parse(clean);
}

function required(resources, key, pattern) {
  const value = resources?.[key];
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`staging.resources.json: ${key} is missing or malformed`);
  }
  return value;
}

/** `gitvise-api-jobs-dlq` becomes `gitvise-api-jobs-staging-dlq`, so a queue and its dead-letter queue stay paired. */
function stagingQueue(name) {
  return name.endsWith('-dlq') ? `${name.slice(0, -4)}${STAGING_SUFFIX}-dlq` : `${name}${STAGING_SUFFIX}`;
}

// The check container gets ten: a check uses up to eight at once, and each sleeps when it is done.
/**
 * Staging-only instance types. The readiness suite drives about eight workers through the single apps/api container, and
 * the standard-2 one dropped connections under that load. Production keeps the type in wrangler.jsonc.
 */
const STAGING_INSTANCE_TYPES = { GitViseApiContainer: 'standard-4' };
const STAGING_MAX_INSTANCES = { GitViseSandbox: 3, GitViseTestSandbox: 3, PreviewContainer: 3, GitViseApiContainer: 2, GitViseCheckSandbox: 10 };

export function stagingConfigOf(production, resources) {
  const subdomain = required(resources, 'workersSubdomain', /^[a-z0-9-]+$/);
  const d1DatabaseId = required(resources, 'd1DatabaseId', /^[0-9a-f-]{36}$/);
  const kvNamespaceId = required(resources, 'kvNamespaceId', /^[0-9a-f]{32}$/);
  if (production.d1_databases.some((db) => db.database_id === d1DatabaseId)) {
    throw new Error('staging.resources.json: d1DatabaseId is the production database. Staging must have its own.');
  }
  if (production.kv_namespaces.some((kv) => kv.id === kvNamespaceId)) {
    throw new Error('staging.resources.json: kvNamespaceId is the production namespace. Staging must have its own.');
  }

  const config = structuredClone(production);
  config.name = `${production.name}${STAGING_SUFFIX}`;
  delete config.routes;
  config.workers_dev = true;

  const gatewayUrl = `https://${config.name}.${subdomain}.workers.dev`;
  const webHost = `${STAGING_WEB_WORKER}.${subdomain}.workers.dev`;
  const webUrl = `https://${webHost}`;

  config.ratelimits = production.ratelimits.map((limit) => ({ ...limit, namespace_id: `9${limit.namespace_id}` }));
  config.r2_buckets = production.r2_buckets.map((bucket) => ({ ...bucket, bucket_name: `${bucket.bucket_name}${STAGING_SUFFIX}` }));
  config.vectorize = production.vectorize.map((index) => ({ ...index, index_name: `${index.index_name}${STAGING_SUFFIX}` }));
  config.d1_databases = production.d1_databases.map((db) => ({
    ...db,
    database_name: `${db.database_name}${STAGING_SUFFIX}`,
    database_id: d1DatabaseId,
  }));
  config.kv_namespaces = production.kv_namespaces.map((kv) => ({ ...kv, id: kvNamespaceId }));
  config.workflows = production.workflows.map((workflow) => ({ ...workflow, name: `${workflow.name}${STAGING_SUFFIX}` }));
  config.queues = {
    producers: production.queues.producers.map((producer) => ({ ...producer, queue: stagingQueue(producer.queue) })),
    consumers: production.queues.consumers.map((consumer) => ({
      ...consumer,
      queue: stagingQueue(consumer.queue),
      ...(consumer.dead_letter_queue === undefined ? {} : { dead_letter_queue: stagingQueue(consumer.dead_letter_queue) }),
    })),
  };
  config.containers = production.containers.map((container) => ({
    ...container,
    name: `${config.name}-${container.class_name.toLowerCase()}`,
    max_instances: Math.min(container.max_instances, STAGING_MAX_INSTANCES[container.class_name] ?? 1),
    instance_type: STAGING_INSTANCE_TYPES[container.class_name] ?? container.instance_type,
  }));

  const vars = { ...production.vars };
  for (const key of Object.keys(vars)) {
    if (key.startsWith('STRIPE_PRICE_')) vars[key] = '';
  }
  Object.assign(vars, {
    CLOUDFLARE_GATEWAY_URL: gatewayUrl,
    BILLING_RETURN_URL: `${webUrl}/`,
    PUBLIC_APP_URL: webUrl,
    WEBAUTHN_RP_ID: webHost,
    WEBAUTHN_RP_NAME: `${production.vars.WEBAUTHN_RP_NAME ?? 'GitVise'} (staging)`,
    WEBAUTHN_ORIGINS: webUrl,
  });
  // Pull request previews are off on staging unless the resources file turns them on. Off is both settings empty,
  // whatever production holds: the gateway then builds, serves and reports nothing (src/previews/pull-request-preview.ts).
  // On, they are served by the staging preview host Worker (apps/preview-host) on its own workers.dev host, never on
  // this Worker's host or the web app's, and their screenshots come from the staging screenshot Worker
  // (gitvise/apps/screenshot-worker, `--env staging`).
  const pullRequestPreviews = resources.pullRequestPreviews ?? false;
  if (typeof pullRequestPreviews !== 'boolean') {
    throw new Error('staging.resources.json: pullRequestPreviews must be true or false');
  }
  vars.PREVIEW_PUBLIC_ORIGIN = pullRequestPreviews ? `https://${STAGING_PREVIEW_HOST_WORKER}.${subdomain}.workers.dev` : '';
  vars.SCREENSHOT_WORKER_URL = pullRequestPreviews ? `https://${STAGING_SCREENSHOT_WORKER}.${subdomain}.workers.dev` : '';
  if (resources.selfHost !== undefined) {
    const { workspaceId, repositoryId, dailyTokenCeiling } = resources.selfHost;
    if (typeof workspaceId !== 'string' || typeof repositoryId !== 'string') {
      throw new Error('staging.resources.json: selfHost needs workspaceId and repositoryId');
    }
    if (!Number.isInteger(dailyTokenCeiling) || dailyTokenCeiling < 1) {
      throw new Error('staging.resources.json: selfHost.dailyTokenCeiling must be a positive whole number. The loop does not run without one.');
    }
    Object.assign(vars, {
      SELF_HOST_WORKSPACE_ID: workspaceId,
      SELF_HOST_REPOSITORY_ID: repositoryId,
      SELF_HOST_DAILY_TOKEN_CEILING: String(dailyTokenCeiling),
    });
  }
  // Usage Credits are enforced on staging only when the resources file says so. Production's own value is never copied.
  const enforced = resources.usageCreditsEnforced ?? false;
  if (typeof enforced !== 'boolean') {
    throw new Error('staging.resources.json: usageCreditsEnforced must be true or false');
  }
  vars.USAGE_CREDITS_ENFORCED = enforced ? 'true' : 'false';
  // Turned on by hand in a release step of its own, once the backfill of stored files is complete.
  vars.STORED_OBJECT_DELETE = 'off';
  config.vars = vars;
  return config;
}

/**
 * The staging preview host's config, from the production one (apps/preview-host/wrangler.jsonc): its own Worker on
 * workers.dev, with its one binding pointed at the staging gateway's preview entrypoint.
 */
export function previewHostStagingConfigOf(productionHost, stagingGateway) {
  const config = structuredClone(productionHost);
  delete config.$schema;
  delete config.routes;
  config.name = STAGING_PREVIEW_HOST_WORKER;
  config.workers_dev = true;
  config.services = productionHost.services.map((service) => ({ ...service, service: stagingGateway.name }));
  if (config.services.length !== 1 || config.services[0].entrypoint !== 'PreviewHostEntry') {
    throw new Error('apps/preview-host/wrangler.jsonc: the preview host binds the gateway’s PreviewHostEntry and nothing else');
  }
  return config;
}

function main() {
  const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const production = parseJsonc(readFileSync(path.join(gatewayRoot, 'wrangler.jsonc'), 'utf8'));
  let resources;
  try {
    resources = JSON.parse(readFileSync(path.join(gatewayRoot, 'staging.resources.json'), 'utf8'));
  } catch {
    console.error('[staging-config] staging.resources.json is missing or not JSON. See docs/self-hosting-staging.md in gitvise.');
    process.exit(1);
  }
  const staging = stagingConfigOf(production, resources);
  const banner = '// GENERATED by scripts/staging-config.mjs from wrangler.jsonc. Do not edit: change wrangler.jsonc or staging.resources.json.\n';
  writeFileSync(path.join(gatewayRoot, 'wrangler.staging.jsonc'), `${banner}${JSON.stringify(staging, null, '\t')}\n`);
  console.log(`[staging-config] wrote wrangler.staging.jsonc for ${staging.name} (${staging.vars.CLOUDFLARE_GATEWAY_URL})`);
  const hostRoot = path.resolve(gatewayRoot, '..', 'preview-host');
  const host = previewHostStagingConfigOf(parseJsonc(readFileSync(path.join(hostRoot, 'wrangler.jsonc'), 'utf8')), staging);
  writeFileSync(path.join(hostRoot, 'wrangler.staging.jsonc'), `${banner}${JSON.stringify(host, null, '\t')}\n`);
  console.log(`[staging-config] wrote ../preview-host/wrangler.staging.jsonc for ${host.name}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
