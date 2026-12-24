import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseJsonc, previewHostStagingConfigOf, stagingConfigOf } from './staging-config.mjs';

const production = parseJsonc(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const previewHost = parseJsonc(readFileSync(new URL('../../preview-host/wrangler.jsonc', import.meta.url), 'utf8'));
const resources = {
  workersSubdomain: 'example-sub',
  d1DatabaseId: '00000000-0000-4000-8000-000000000001',
  kvNamespaceId: '0123456789abcdef0123456789abcdef',
};

test('parseJsonc reads comments, trailing commas, and // inside strings', () => {
  assert.deepEqual(parseJsonc('{ // note\n "a": "http://x//y", /* b */ "c": [1, 2,], }'), { a: 'http://x//y', c: [1, 2] });
});

test('staging gets its own Worker and no production routes', () => {
  const staging = stagingConfigOf(production, resources);
  assert.equal(staging.name, 'gitvise-edge-gateway-staging');
  assert.equal(staging.routes, undefined);
  assert.equal(staging.workers_dev, true);
});

/** A consumer's queue, and its dead-letter queue when it has one: the dead-letter queue's own consumer has none. */
const queuesOf = ({ queue, dead_letter_queue: dead }) => (dead === undefined ? [queue] : [queue, dead]);

test('no staging binding names a production resource', () => {
  const staging = stagingConfigOf(production, resources);
  const productionNames = new Set([
    production.name,
    ...production.r2_buckets.map((bucket) => bucket.bucket_name),
    ...production.vectorize.map((index) => index.index_name),
    ...production.d1_databases.flatMap((db) => [db.database_name, db.database_id]),
    ...production.kv_namespaces.map((kv) => kv.id),
    ...production.workflows.map((workflow) => workflow.name),
    ...production.queues.producers.map((producer) => producer.queue),
    ...production.queues.consumers.flatMap(queuesOf),
  ]);
  const stagingNames = [
    staging.name,
    ...staging.r2_buckets.map((bucket) => bucket.bucket_name),
    ...staging.vectorize.map((index) => index.index_name),
    ...staging.d1_databases.flatMap((db) => [db.database_name, db.database_id]),
    ...staging.kv_namespaces.map((kv) => kv.id),
    ...staging.workflows.map((workflow) => workflow.name),
    ...staging.queues.producers.map((producer) => producer.queue),
    ...staging.queues.consumers.flatMap(queuesOf),
    ...staging.containers.map((container) => container.name),
    ...staging.ratelimits.map((limit) => limit.namespace_id),
  ];
  for (const name of stagingNames) {
    assert.equal(typeof name, 'string');
    assert.equal(productionNames.has(name), false, `${name} is a production resource`);
  }
  assert.equal(staging.ratelimits[0].namespace_id === production.ratelimits[0].namespace_id, false);
});

test('refuses to build a config that would point at the production database or KV', () => {
  assert.throws(() => stagingConfigOf(production, { ...resources, d1DatabaseId: production.d1_databases[0].database_id }), /production/);
  assert.throws(() => stagingConfigOf(production, { ...resources, kvNamespaceId: production.kv_namespaces[0].id }), /production/);
});

test('refuses missing or malformed resources', () => {
  assert.throws(() => stagingConfigOf(production, { ...resources, d1DatabaseId: '' }), /d1DatabaseId/);
  assert.throws(() => stagingConfigOf(production, { ...resources, kvNamespaceId: undefined }), /kvNamespaceId/);
  assert.throws(() => stagingConfigOf(production, { ...resources, workersSubdomain: 'a.b' }), /workersSubdomain/);
});

test('every URL the Worker hands out is a staging URL, and passkeys are tied to the staging web host', () => {
  const { vars } = stagingConfigOf(production, resources);
  assert.equal(vars.CLOUDFLARE_GATEWAY_URL, 'https://gitvise-edge-gateway-staging.example-sub.workers.dev');
  assert.equal(vars.PUBLIC_APP_URL, 'https://gitvise-web-staging.example-sub.workers.dev');
  assert.equal(vars.WEBAUTHN_RP_ID, 'gitvise-web-staging.example-sub.workers.dev');
  assert.equal(vars.WEBAUTHN_ORIGINS, 'https://gitvise-web-staging.example-sub.workers.dev');
  for (const [key, value] of Object.entries(vars)) {
    assert.equal(/(^|\/\/)(web|api)\.gitvise\.com/.test(String(value)), false, `${key} still names a production host`);
  }
});

test('nothing can be bought on staging', () => {
  const { vars } = stagingConfigOf(production, resources);
  for (const key of Object.keys(vars).filter((name) => name.startsWith('STRIPE_PRICE_'))) {
    assert.equal(vars[key], '');
  }
});

test('the self-hosting settings appear only when given, and the ceiling is required with them', () => {
  assert.equal('SELF_HOST_REPOSITORY_ID' in stagingConfigOf(production, resources).vars, false);
  const selfHost = { workspaceId: 'w', repositoryId: 'r', dailyTokenCeiling: 500000 };
  const { vars } = stagingConfigOf(production, { ...resources, selfHost });
  assert.equal(vars.SELF_HOST_WORKSPACE_ID, 'w');
  assert.equal(vars.SELF_HOST_REPOSITORY_ID, 'r');
  assert.equal(vars.SELF_HOST_DAILY_TOKEN_CEILING, '500000');
  assert.throws(() => stagingConfigOf(production, { ...resources, selfHost: { workspaceId: 'w', repositoryId: 'r' } }), /dailyTokenCeiling/);
});

test('staging runs few containers, so an idle staging costs little', () => {
  const staging = stagingConfigOf(production, resources);
  for (const container of staging.containers) {
    // A check uses up to eight containers at once, one per part of a project's tests. They sleep when done.
    const most = container.class_name === 'GitViseCheckSandbox' ? 10 : 3;
    assert.ok(container.max_instances <= most, `${container.class_name} allows ${container.max_instances}`);
  }
  assert.equal(staging.containers.find((container) => container.class_name === 'GitViseCheckSandbox').max_instances, 10);
});

test('staging gives the API container a larger instance type, and no other container changes type', () => {
  const staging = stagingConfigOf(production, resources);
  assert.equal(staging.containers.find((c) => c.class_name === 'GitViseApiContainer').instance_type, 'standard-4');
  for (const c of staging.containers.filter((x) => x.class_name !== 'GitViseApiContainer')) {
    assert.equal(c.instance_type, production.containers.find((p) => p.class_name === c.class_name).instance_type);
  }
});

test('the production config object is not changed', () => {
  const before = JSON.stringify(production);
  stagingConfigOf(production, resources);
  assert.equal(JSON.stringify(production), before);
});

test('Usage Credits are on in production, and on staging only when staging.resources.json turns them on', () => {
  assert.equal(production.vars.USAGE_CREDITS_ENFORCED, 'true');
  assert.equal(stagingConfigOf(production, resources).vars.USAGE_CREDITS_ENFORCED, 'false');
  assert.equal(stagingConfigOf(production, { ...resources, usageCreditsEnforced: false }).vars.USAGE_CREDITS_ENFORCED, 'false');
  assert.equal(stagingConfigOf(production, { ...resources, usageCreditsEnforced: true }).vars.USAGE_CREDITS_ENFORCED, 'true');
  assert.throws(() => stagingConfigOf(production, { ...resources, usageCreditsEnforced: 'true' }), /usageCreditsEnforced/);
});

test('production has pull request previews off: both of its preview settings are empty', () => {
  // Either one filled in is a step towards serving tenants' apps from production. That is decided on purpose, never by a stray edit.
  assert.equal(production.vars.PREVIEW_PUBLIC_ORIGIN, '');
  assert.equal(production.vars.SCREENSHOT_WORKER_URL, '');
});

test('staging has pull request previews off unless staging.resources.json turns them on', () => {
  for (const off of [resources, { ...resources, pullRequestPreviews: false }]) {
    const { vars } = stagingConfigOf(production, off);
    assert.equal(vars.PREVIEW_PUBLIC_ORIGIN, '');
    assert.equal(vars.SCREENSHOT_WORKER_URL, '');
  }
  assert.throws(() => stagingConfigOf(production, { ...resources, pullRequestPreviews: 'true' }), /pullRequestPreviews must be true or false/);
});

test('staging never copies a production preview host: off is empty whatever production says', () => {
  const filled = { ...production, vars: { ...production.vars, PREVIEW_PUBLIC_ORIGIN: 'https://previews.example.com', SCREENSHOT_WORKER_URL: 'https://shots.example.com' } };
  const { vars } = stagingConfigOf(filled, resources);
  assert.equal(vars.PREVIEW_PUBLIC_ORIGIN, '');
  assert.equal(vars.SCREENSHOT_WORKER_URL, '');
});

test('turned on, staging serves previews on the preview host Worker, never on the gateway host, and captures them with the staging screenshot Worker', () => {
  const { vars } = stagingConfigOf(production, { ...resources, pullRequestPreviews: true });
  assert.equal(vars.PREVIEW_PUBLIC_ORIGIN, 'https://gitvise-preview-host-staging.example-sub.workers.dev');
  assert.notEqual(new URL(vars.PREVIEW_PUBLIC_ORIGIN).host, new URL(vars.CLOUDFLARE_GATEWAY_URL).host);
  assert.notEqual(new URL(vars.PREVIEW_PUBLIC_ORIGIN).host, new URL(vars.PUBLIC_APP_URL).host);
  assert.equal(vars.SCREENSHOT_WORKER_URL, 'https://gitvise-screenshot-worker-staging.example-sub.workers.dev');
});

test('the staging preview host is its own Worker, bound only to the staging gateway’s preview entrypoint', () => {
  const host = previewHostStagingConfigOf(previewHost, stagingConfigOf(production, { ...resources, pullRequestPreviews: true }));
  assert.equal(host.name, 'gitvise-preview-host-staging');
  assert.equal(host.workers_dev, true);
  assert.equal(host.routes, undefined);
  assert.deepEqual(host.services, [{ binding: 'PREVIEWS', service: 'gitvise-edge-gateway-staging', entrypoint: 'PreviewHostEntry' }]);
  // It holds nothing else: no variables, no storage, no secrets to copy.
  for (const key of ['vars', 'd1_databases', 'kv_namespaces', 'r2_buckets', 'durable_objects', 'queues', 'containers']) {
    assert.equal(host[key], undefined, key);
  }
});

test('the production preview host has no address until the owner gives it one, and binds only the production gateway', () => {
  assert.equal(previewHost.workers_dev, false);
  assert.equal(previewHost.routes, undefined);
  assert.deepEqual(previewHost.services, [{ binding: 'PREVIEWS', service: production.name, entrypoint: 'PreviewHostEntry' }]);
});

// Previews ship in v0.1.0 and run on staging. Production stays off: its settings are held empty by their own test.
test('the committed staging.resources.json turns pull request previews on for staging only', () => {
  const committed = JSON.parse(readFileSync(new URL('../staging.resources.json', import.meta.url), 'utf8'));
  assert.equal(committed.pullRequestPreviews, true);
});

test('the API container has room for a replacement while the one it replaces is still running', () => {
  // With one slot, a container left over from before a rename or a rollout can hold it, and every request answers 503.
  const api = stagingConfigOf(production, resources).containers.find((container) => container.class_name === 'GitViseApiContainer');
  assert.equal(api.max_instances, 2);
});

// The database is in Western Europe. An API container started in Los Angeles spent 355ms on every query.
test('the API container runs next to the database, in production and staging', () => {
  for (const config of [production, stagingConfigOf(production, resources)]) {
    const api = config.containers.find((container) => container.class_name === 'GitViseApiContainer');
    assert.deepEqual(api.constraints, { regions: ['WEUR'] });
  }
});

test('the physical delete of stored files is off in the config file and on staging, whatever production holds', () => {
  assert.equal(production.vars.STORED_OBJECT_DELETE, 'off');
  const on = { ...production, vars: { ...production.vars, STORED_OBJECT_DELETE: 'on' } };
  assert.equal(stagingConfigOf(on, resources).vars.STORED_OBJECT_DELETE, 'off');
});
