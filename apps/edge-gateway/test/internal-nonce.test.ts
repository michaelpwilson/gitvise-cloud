import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { NONCE_SHARDS, nonceShardName } from '../src/internal/nonce';
import { INTERNAL_HEADERS } from '../src/internal/signature';
import { httpEnv, uniqueId } from './support/bindings';
import { signedHeaders } from './support/internal';

describe('internal request nonces', () => {
  it('maps every nonce to one of a fixed set of shard names, the same one each time', () => {
    const names = new Set<string>();
    for (let i = 0; i < 500; i += 1) names.add(nonceShardName(`nonce-${i}-${uniqueId('n')}`));
    expect(names.size).toBeLessThanOrEqual(NONCE_SHARDS);
    expect(names.size).toBeGreaterThan(1);
    expect(nonceShardName('abc')).toBe(nonceShardName('abc'));
  });

  it('claims a nonce once, and again only after its claim has expired', async () => {
    const shard = httpEnv().KV_ENTRIES.getByName(uniqueId('nonce-shard-test'));
    const nonce = uniqueId('claim');
    expect(await shard.claim(nonce, 60_000)).toBe(true);
    expect(await shard.claim(nonce, 60_000)).toBe(false);
    expect(await shard.claim(uniqueId('other'), 60_000)).toBe(true);

    const brief = uniqueId('brief');
    expect(await shard.claim(brief, 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await shard.claim(brief, 60_000)).toBe(true);
  });

  it('drops expired claims, so a shard does not grow without bound', async () => {
    const shard = httpEnv().KV_ENTRIES.getByName(uniqueId('nonce-shard-prune'));
    for (let i = 0; i < 5; i += 1) await shard.claim(`old-${i}`, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await shard.pruneClaims();
    await shard.claim('fresh', 60_000);
    expect(await shard.claimCount()).toBe(1);
  });

  it('records a signed request in its shard and does not make an object for the request', async () => {
    const path = `/internal/kv/${encodeURIComponent(uniqueId('kv-nonce'))}`;
    const body = JSON.stringify({ value: 'v' });
    const headers = await signedHeaders('PUT', path, body);
    const nonce = new Headers(headers).get(INTERNAL_HEADERS.nonce) ?? '';
    expect(nonce).not.toBe('');

    expect((await app.request(path, { method: 'PUT', headers, body }, httpEnv())).status).toBe(200);

    const env = httpEnv();
    expect(await env.KV_ENTRIES.getByName(`nonce:${nonce}`).get()).toBeUndefined();
    expect(await env.KV_ENTRIES.getByName(nonceShardName(nonce)).claim(nonce, 60_000)).toBe(false);
  });
});
