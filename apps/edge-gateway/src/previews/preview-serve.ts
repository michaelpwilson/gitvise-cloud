import { pullRequestPreviewSettings } from '../api-container';
import { NO_ADDRESS, WORKER_SUBREQUEST_ADDRESS } from '../client-address';
import type { GatewayEnv } from '../env';
import { underLink } from './preview-rewrite';
import { requireSecret } from './preview-api';
import { PREVIEW_APP_PORT, type PreviewStub } from './preview-container';
import { parsePreviewPath, previewLinkKey, readPreviewLink, verifyLinkToken } from './preview-link';
import { PREVIEW_MAX_LIFETIME_MS, type PreviewEndReason } from './preview-meter';

/**
 * Serves a preview at its link, for the preview host Worker (see preview-host-entry.ts). Nothing else calls this:
 * the gateway's own hosts never serve a preview.
 *
 * In order, and stopping at the first that fails: previews must be on and the request on the preview host; the
 * path must be a link; the client address must be within its allowance; the link's token must be right for the
 * nonce the gateway holds (and, for a private repository, be an unexpired viewer token); and the container must be
 * running. Only then is the app asked. A link that fails costs no call to apps/api and wakes no container.
 *
 * The visitor's cookies and credentials never reach the app. Of what the app answers, only the headers a page needs
 * pass, a redirect can only stay inside the link, and every page is sandboxed without an origin. The app is asked as
 * localhost, which is the only name many dev servers answer to, and a page's addresses from the root are put under
 * the link (preview-rewrite.ts).
 */

/** Requests one client address may make to previews in a minute. A dev server's page is hundreds of requests. */
export const PREVIEW_REQUESTS_PER_MINUTE = 1200;
/** What a request with a wrong or dead link costs: thirty of them use the whole minute's allowance. */
const FAILED_LINK_COST = 40;
const WINDOW_MS = 60_000;

/**
 * What the page a preview serves may do. `sandbox` without `allow-same-origin` gives it an opaque origin: it has no
 * cookies and no storage, and cannot act as the host it is served from, so one tenant's preview cannot read another's.
 */
const PREVIEW_CSP = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads';

/** What the app is called when it is asked, and the hosts it may mean itself by. */
const APP_ORIGIN = `http://localhost:${PREVIEW_APP_PORT}`;
const OWN_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

/** The only headers of the app's answer that reach the browser. Everything else is the app speaking for the host. */
const RESPONSE_HEADERS = new Set([
  'accept-ranges',
  'age',
  'cache-control',
  'content-disposition',
  'content-encoding',
  'content-language',
  'content-length',
  'content-range',
  'content-type',
  'date',
  'etag',
  'expires',
  'last-modified',
  'retry-after',
  'vary',
  'x-content-type-options',
]);

const STOPPED: Readonly<Record<PreviewEndReason, string>> = {
  idle: 'This preview is asleep. It stops after ten minutes without a visit.',
  lifetime: `This preview has stopped. A preview runs for at most ${PREVIEW_MAX_LIFETIME_MS / 60_000} minutes after it is built.`,
  'out-of-credits': 'This preview has stopped because the account that owns the repository is out of Galelight Usage Credits.',
  closed: 'This preview has stopped.',
  failed: 'This preview did not start.',
  stopped: 'This preview is asleep.',
};
const RESTART = ' Someone with write access can start it again by pushing a commit, or by closing and reopening the pull request.';

export interface PreviewVisitor {
  /** The browser's address, as the preview host Worker read it, or undefined when it named none. */
  readonly address: string | undefined;
}

export async function servePreview(request: Request, env: GatewayEnv, visitor: PreviewVisitor): Promise<Response> {
  const incoming = new URL(request.url);
  const origin = pullRequestPreviewSettings(env)?.origin;
  const link = parsePreviewPath(incoming.pathname);
  if (origin === undefined || incoming.host !== origin.host || link === undefined) return notFound();

  const counter = counterFor(env, visitor.address);
  if (counter !== undefined && (await counter.increment(1, WINDOW_MS)) > PREVIEW_REQUESTS_PER_MINUTE) {
    return tooMany(await counter.remainingMs());
  }
  const failed = async (response: Response): Promise<Response> => {
    await counter?.increment(FAILED_LINK_COST - 1, WINDOW_MS);
    return response;
  };

  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') return notFound();
  const record = await readPreviewLink(env, link.target);
  if (record === undefined) return failed(notFound());
  const verdict = await verifyLinkToken(await previewLinkKey(requireSecret(env)), link.target, record, link.token, Math.floor(Date.now() / 1000));
  if (verdict === 'bad') return failed(notFound());
  if (verdict === 'needs-viewer') {
    return plain(403, 'This preview belongs to a private repository. Open it from the pull request or repository page while signed in.');
  }
  if (verdict === 'expired') {
    return plain(410, 'This preview link has expired. Open the preview again from the pull request or repository page.');
  }
  if (link.rest === undefined) {
    return new Response(null, { status: 308, headers: { location: `${link.base}${incoming.search}` } });
  }

  const container: PreviewStub = env.PREVIEW_CONTAINER.getByName(record.container);
  // Only a request from a browser address counts as a visit. One that names none cannot keep a preview awake.
  const admission = await container.admit(counter !== undefined);
  if (!admission.running) {
    return plain(503, `${STOPPED[admission.reason ?? 'stopped']}${RESTART}`);
  }

  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (lower === 'cookie' || lower === 'authorization' || lower === 'host' || lower.startsWith('x-gitvise-') || lower.startsWith('cf-')) {
      headers.delete(name);
    }
  }
  headers.delete('x-forwarded-host');
  // Compressed pages and stylesheets could not be rewritten. Cloudflare compresses what reaches the browser.
  headers.set('accept-encoding', 'identity');
  // The preview's own page has no origin ("null"), and the app is not at the preview host: to the app, both are
  // itself. No credential is forwarded, so this gives nobody anything. Another site's origin stays as it was.
  const from = headers.get('origin');
  if (from === 'null' || from === origin.origin) headers.set('origin', APP_ORIGIN);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const forwarded = new Request(`${APP_ORIGIN}${link.rest}${incoming.search}`, {
    method: request.method,
    headers,
    body: hasBody ? request.body : null,
    redirect: 'manual',
  });
  let upstream: Response;
  try {
    // A WebSocket upgrade only works through the container object's own fetch, which is pinned to the app's port.
    upstream =
      request.headers.get('upgrade')?.toLowerCase() === 'websocket'
        ? await container.fetch(forwarded)
        : await container.containerFetch(forwarded, PREVIEW_APP_PORT);
  } catch {
    return plain(503, 'This preview is not answering yet. Try again in a moment.');
  }
  if (upstream.status === 101) return upstream;

  const outgoing = new Headers();
  for (const [name, value] of upstream.headers) {
    if (RESPONSE_HEADERS.has(name.toLowerCase())) outgoing.set(name, value);
  }
  const location = insideLink(upstream.headers.get('location'), link.base);
  if (location !== undefined) outgoing.set('location', location);
  outgoing.set('content-security-policy', PREVIEW_CSP);
  outgoing.set('x-robots-tag', 'noindex, nofollow');
  outgoing.set('referrer-policy', 'no-referrer');
  // A sandboxed page has no origin, so its own module scripts and fetches are cross-origin requests to this link.
  outgoing.set('access-control-allow-origin', '*');
  return underLink(new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outgoing }), link.base);
}

/**
 * Where an app's redirect may send the browser: only somewhere inside its own link. A path from the root is put
 * under the link. An address on the app itself, in any of its spellings, is too. A relative path is left alone, because the
 * browser resolves it under the link already. Anything else (another host, another scheme) is dropped, so a preview
 * cannot bounce a visitor, or the screenshot browser, anywhere else.
 */
function insideLink(location: string | null, base: string): string | undefined {
  if (location === null || location === '') return undefined;
  if (location.startsWith('//') || location.startsWith('\\') || location.startsWith('/\\')) return undefined;
  if (location.startsWith('/')) return `${base}${location.slice(1)}`;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(location)) return location;
  let parsed: URL;
  try {
    parsed = new URL(location);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const own = parsed.hostname === 'preview' ? parsed.port === '' : OWN_HOSTS.has(parsed.hostname) && parsed.port === String(PREVIEW_APP_PORT);
  if (!own) return undefined;
  return `${base}${parsed.pathname.slice(1)}${parsed.search}${parsed.hash}`;
}

/** The per-address counter, the one sign-in limits use. A request with no address that names one client is not counted. */
function counterFor(env: GatewayEnv, address: string | undefined) {
  if (address === undefined || address === NO_ADDRESS || address === WORKER_SUBREQUEST_ADDRESS || !/^[0-9A-Fa-f:.]{2,45}$/.test(address)) {
    return undefined;
  }
  return env.KV_ENTRIES.getByName(`gateway:preview:${address}`);
}

function notFound(): Response {
  return Response.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, { status: 404, headers: { 'cache-control': 'no-store' } });
}

function tooMany(remainingMs: number): Response {
  return Response.json(
    { error: { code: 'RATE_LIMITED', message: 'Too many requests to previews. Wait a minute and try again.' } },
    { status: 429, headers: { 'retry-after': String(Math.max(1, Math.ceil(Math.min(WINDOW_MS, remainingMs) / 1000))), 'cache-control': 'no-store' } },
  );
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  });
}
