import { EGRESS_CA_FILE, GitViseSandbox } from '@galelight/adapter-cloudflare';
import { denyEgress, lockfileEgress, type EgressRules } from './registry-egress';

const CLOSED_KEY = 'egress-closed';

/** Set on every command of the lease, over the caller's own: the proxy's CA, and node's headers for native add-ons. */
const INSTALL_ENV = {
  NODE_EXTRA_CA_CERTS: EGRESS_CA_FILE,
  PIP_CERT: EGRESS_CA_FILE,
  npm_config_nodedir: '/usr/local',
};

/**
 * The sandbox of a test run that needs packages. It is the ordinary sandbox, closed from the start, with two more
 * control routes:
 *
 *   PUT    /egress    let the container GET what the lockfile lists
 *   DELETE /egress    deny everything, for the rest of this lease
 *
 * One Durable Object serves one lease. The ordinary `GitViseSandbox` is left as it is, with nothing intercepted.
 */
export class GitViseTestSandbox extends GitViseSandbox {
  override interceptHttps = true;

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/egress' && request.method === 'PUT') return await this.openEgress(request);
      if (pathname === '/egress' && request.method === 'DELETE') return await this.closeEgress();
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
    if (lease === undefined || (await this.ctx.storage.get(CLOSED_KEY)) === true) {
      return Response.json({ error: 'the network cannot be opened' }, { status: 409 });
    }
    await this.setOutboundHandler<EgressRules>('lockfile', (await request.json()) as EgressRules);
    return Response.json({ open: true });
  }

  private async closeEgress(): Promise<Response> {
    // Marked first: if the handler cannot be replaced, the run is refused and nothing can open it again.
    await this.ctx.storage.put(CLOSED_KEY, true);
    await this.setOutboundHandler('deny');
    return Response.json({ open: false });
  }
}

// Registered by class name when the module loads, so the ContainerProxy entrypoint finds them in any isolate.
GitViseTestSandbox.outboundHandlers = { lockfile: lockfileEgress, deny: denyEgress };
GitViseTestSandbox.outbound = denyEgress;
