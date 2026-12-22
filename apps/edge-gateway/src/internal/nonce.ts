/**
 * Where the gateway remembers the nonces of signed internal requests.
 *
 * Every request from the API container carries a fresh nonce, and the gateway refuses one it has seen. The claims are
 * spread over a fixed set of Durable Objects by a hash of the nonce. An object that is already running answers in a
 * few milliseconds. One object per nonce, the earlier design, made a new object for every request: that cost about
 * 260 ms of each call on staging, and each object kept its storage for good.
 */

/** How many objects share the claims. Each handles its claims one at a time, so more shards means more headroom. */
export const NONCE_SHARDS = 16;

/** The name of the object that holds this nonce's claim. The same nonce always maps to the same name. */
export function nonceShardName(nonce: string): string {
  // FNV-1a over the UTF-16 code units. The nonces are random, so any even hash spreads them.
  let hash = 0x811c9dc5;
  for (let i = 0; i < nonce.length; i += 1) {
    hash ^= nonce.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `nonce-shard:${(hash >>> 0) % NONCE_SHARDS}`;
}
