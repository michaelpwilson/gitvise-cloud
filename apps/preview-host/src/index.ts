/**
 * The preview host: the only Worker a hosted preview is served from.
 *
 * A preview is a tenant's own code, running in a container and served to browsers. It must never appear on a host
 * people sign in on, or one the API answers on. So this Worker has a hostname of its own and holds nothing: no
 * secrets, no database, no session, no API routes. Its one binding, PREVIEWS, is a service binding to the gateway's
 * `PreviewHostEntry` entrypoint, which serves previews and nothing else.
 *
 * It passes a request on only when its path is a preview link. It removes the visitor's cookies and credentials
 * first (this host never sets any), and any header the gateway reads as its own. It tells the gateway the browser's
 * address, which the gateway uses to limit requests per address.
 */
export interface PreviewHostEnv {
  readonly PREVIEWS: { fetch(request: Request): Promise<Response> };
}

/** Must match the gateway's `PREVIEW_PATH_PREFIX` (apps/edge-gateway/src/previews/preview-link.ts). */
const PREVIEW_PATHS = ['/pr-preview/', '/repo-preview/'] as const;

/** Must match the gateway's `CLIENT_ADDRESS_HEADER` (apps/edge-gateway/src/client-address.ts). */
const CLIENT_ADDRESS_HEADER = 'x-gitvise-client-ip';

function notFound(): Response {
  return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no such route' } }), {
    status: 404,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  });
}

export default {
  async fetch(request: Request, env: PreviewHostEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!PREVIEW_PATHS.some((prefix) => pathname.startsWith(prefix))) return notFound();

    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      const lower = name.toLowerCase();
      if (lower === 'cookie' || lower === 'authorization' || lower.startsWith('x-gitvise-')) headers.delete(name);
    }
    // Cloudflare sets cf-connecting-ip itself at the edge, so a visitor cannot choose it.
    const address = request.headers.get('cf-connecting-ip');
    if (address !== null && address !== '') headers.set(CLIENT_ADDRESS_HEADER, address);

    return env.PREVIEWS.fetch(new Request(request, { headers }));
  },
};
