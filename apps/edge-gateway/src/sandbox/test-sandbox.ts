import { GitViseSandbox, INSTALL_ENV, PROBE_HEADER } from '@galelight/adapter-cloudflare';
import { DownloadBudget, URL_HEADER, denyEgress, fetchListed, lockfileEgress, type EgressRules } from './registry-egress';

/** The nonce of the close, once the network is closed. */
const CLOSED_KEY = 'egress-closed';
/** The URL the probe of that close asks for. */
const PROBE_URL_KEY = 'egress-probe-url';
/** Set when the deny handler was reached with that nonce, for that URL. */
const PROVEN_KEY = 'egress-proven';

/**
 * The sandbox of a test run that needs packages. It is the ordinary sandbox, closed from the start, with more
 * control routes:
 *
 *   PUT    /egress           let the container GET what the lockfile lists
 *   DELETE /egress           deny everything, for the rest of this lease; takes the probe's URL, answers with a nonce
 *   GET    /egress           whether the deny handler has been reached with that nonce, for that URL
 *   GET    /egress/download  one listed URL, counted and fetched (from the lockfile handler)
 *   PUT    /egress/probed    a probe's nonce and URL (from the deny handler)
 *
 * The container reaches none of them: only the Worker holds this object.
 *
 * One Durable Object serves one lease. The ordinary `GitViseSandbox` is left as it is, with nothing intercepted.
 */
export class GitViseTestSandbox extends GitViseSandbox {
  override interceptHttps = true;
  /** In memory: an object that restarts mid-install has lost the run it was counting for. */
  private readonly budget = new DownloadBudget();

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/egress' && request.method === 'PUT') return await this.openEgress(request);
      if (pathname === '/egress' && request.method === 'DELETE') return await this.closeEgress(request);
      if (pathname === '/egress' && request.method === 'GET') return await this.proof();
      if (pathname === '/egress/download') return await this.download(request);
      if (pathname === '/egress/probed' && request.method === 'PUT') return await this.probed(request);
      if (pathname === '/lease' && request.method === 'PUT') return await this.takeLease(request);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 });
    }
    return super.fetch(request);
  }

  private async takeLease(request: Request): Promise<Response> {
    if ((await this.ctx.storage.get('lease')) !== undefined) {
      return Response.json({ error: 'this sandbox already has a lease' }, { status: 409 });
    }
    const body = (await request.json()) as { env?: Record<string, string> };
    return super.fetch(
      new Request(request.url, { method: 'PUT', body: JSON.stringify({ ...body, env: { ...body.env, ...INSTALL_ENV } }) }),
    );
  }

  private async openEgress(request: Request): Promise<Response> {
    const lease = await this.ctx.storage.get('lease');
    if (lease === undefined || (await this.ctx.storage.get(CLOSED_KEY)) !== undefined) {
      return Response.json({ error: 'the network cannot be opened' }, { status: 409 });
    }
    await this.setOutboundHandler<EgressRules>('lockfile', (await request.json()) as EgressRules);
    return Response.json({ open: true });
  }

  private async closeEgress(request: Request): Promise<Response> {
    const { probe } = (await request.json()) as { probe?: string };
    await this.ctx.storage.put(PROBE_URL_KEY, probe ?? '');
    const nonce = crypto.randomUUID();
    // Marked first: if the handler cannot be replaced, the run is refused and nothing can open it again.
    await this.ctx.storage.put(CLOSED_KEY, nonce);
    await this.setOutboundHandler('deny');
    return Response.json({ open: false, nonce });
  }

  private async proof(): Promise<Response> {
    return Response.json({ proven: (await this.ctx.storage.get(PROVEN_KEY)) === true });
  }

  private async probed(request: Request): Promise<Response> {
    const nonce = request.headers.get(PROBE_HEADER);
    const asked = request.headers.get(URL_HEADER);
    if (nonce !== null && nonce === (await this.ctx.storage.get(CLOSED_KEY)) && asked === (await this.ctx.storage.get(PROBE_URL_KEY))) {
      await this.ctx.storage.put(PROVEN_KEY, true);
    }
    return Response.json({ ok: true });
  }

  private async download(request: Request): Promise<Response> {
    const url = request.headers.get(URL_HEADER) ?? '';
    const open = (await this.ctx.storage.get('lease')) !== undefined && (await this.ctx.storage.get(CLOSED_KEY)) === undefined;
    if (!open || !this.budget.admit()) return new Response('no more downloads', { status: 403 });
    return fetchListed(url, (bytes) => this.budget.spend(bytes));
  }
}

// Registered by class name when the module loads, so the ContainerProxy entrypoint finds them in any isolate.
GitViseTestSandbox.outboundHandlers = { lockfile: lockfileEgress, deny: denyEgress };
GitViseTestSandbox.outbound = denyEgress;
