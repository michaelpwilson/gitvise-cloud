import { WorkerEntrypoint } from 'cloudflare:workers';
import { CLIENT_ADDRESS_HEADER } from '../client-address';
import type { GatewayEnv } from '../env';
import { servePreview } from './preview-serve';

/**
 * Serves a request the preview host Worker (apps/preview-host) handed over. The preview host has no address of the
 * gateway's and none of its secrets: it holds only a service binding to this entrypoint, which serves previews and
 * nothing else. The browser's address it names is believed, because only a Worker on this account, bound to this
 * entrypoint by name, can call it.
 */
export function fetchFromPreviewHost(request: Request, env: GatewayEnv): Promise<Response> {
  const address = request.headers.get(CLIENT_ADDRESS_HEADER) ?? undefined;
  return servePreview(request, env, { address: address === '' ? undefined : address });
}

/**
 * The entrypoint apps/preview-host binds to (`services` in its wrangler.jsonc, `entrypoint: "PreviewHostEntry"`).
 * A named entrypoint is reachable only through a service binding from a Worker on the same account, never from a URL.
 */
export class PreviewHostEntry extends WorkerEntrypoint<GatewayEnv> {
  override fetch(request: Request): Promise<Response> {
    return fetchFromPreviewHost(request, this.env);
  }
}
