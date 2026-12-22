import { WorkerEntrypoint } from 'cloudflare:workers';
import { app } from './app';
import { markFromWebWorker } from './client-address';
import type { GatewayEnv } from './env';

/**
 * Serves a request the web Worker made over its service binding. It is the same app as the public one. The only
 * difference is that the browser's address the web Worker sends is believed. See ./client-address.ts.
 */
export function fetchFromWebWorker(request: Request, env: GatewayEnv, ctx?: ExecutionContext): Promise<Response> {
  markFromWebWorker(request);
  return Promise.resolve(app.fetch(request, env, ctx));
}

/**
 * The entrypoint apps/web binds to (`services` in its wrangler.jsonc, `entrypoint: "WebWorkerEntry"`). A named
 * entrypoint is reachable only through a service binding from a Worker on the same account, never from a URL.
 */
export class WebWorkerEntry extends WorkerEntrypoint<GatewayEnv> {
  override fetch(request: Request): Promise<Response> {
    return fetchFromWebWorker(request, this.env, this.ctx);
  }
}
