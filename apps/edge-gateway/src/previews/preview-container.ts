import { Container } from '@cloudflare/containers';
import { createUsageCreditsStore, usageCreditsEnforced } from '../billing/usage-credits';
import type { GatewayEnv } from '../env';
import { reportPreviewStopped } from './preview-api';
import {
  PreviewMeter,
  d1PreviewUsageWriter,
  type BeginRun,
  type PreviewEndReason,
  type PreviewRunStart,
  type PreviewRunState,
  type TickVerdict,
} from './preview-meter';
import { releasePreviewSlot } from './preview-slots';

/**
 * The supervisor's control port inside a preview container. The gateway uploads the workspace here and starts the
 * preview through it. It is not the app's port, so the app can bind its own.
 */
export const PREVIEW_SUPERVISOR_PORT = 8080;

/** The port a preview serves on. A workflow file's `port` must match it, and a package.json preview is told it through PORT. */
export const PREVIEW_APP_PORT = 3000;

/**
 * The only hosts a preview container may reach. A preview runs a pull request's own code, so it gets what a build
 * needs (the package registries) and nothing else: not this platform's hosts, not its own public link, not another
 * tenant's. The container starts with no internet access, and plain and TLS requests to these hosts are let through
 * by the Containers egress proxy (`allowedHosts` with `interceptHttps`). An app that calls any other host at runtime
 * gets an error from that call.
 */
export const PREVIEW_EGRESS_HOSTS: readonly string[] = ['registry.npmjs.org', 'registry.yarnpkg.com', 'nodejs.org'];

/** Where the platform puts the CA its TLS egress proxy signs with. Node and npm read it from NODE_EXTRA_CA_CERTS. */
const EGRESS_CA_FILE = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';

const RUN_KEY = 'preview-run';
const TICK_SECONDS = 60;

export type PreviewStub = DurableObjectStub<PreviewContainer>;

/**
 * One preview container per repository (`PREVIEW_CONTAINER`, named by preview id), and one per open pull request
 * (named `pr-<pull request id>`, see pull-request-preview.ts). It runs the supervisor image in ./preview, which unpacks
 * the workspace and runs the preview command.
 *
 * The container's runtime is metered here (see preview-meter.ts): a build begins a run, a timer settles it every
 * five minutes, and the run ends when the container stops. The same timer stops a preview nobody has visited for ten
 * minutes, one that has been up for sixty, and one whose owner is out of Usage Credits. Its disk goes with it, so a
 * preview is built again by its next push or reopen, never by a visit.
 */
export class PreviewContainer extends Container<GatewayEnv> {
  override defaultPort = PREVIEW_SUPERVISOR_PORT;
  /** The library's own idle stop, kept as a backstop. Every call to the container moves it, so the meter's is the real one. */
  override sleepAfter = '10m';
  override enableInternet = false;
  override interceptHttps = true;
  override allowedHosts = [...PREVIEW_EGRESS_HOSTS];
  override envVars = { NODE_EXTRA_CA_CERTS: EGRESS_CA_FILE };

  private meter(): PreviewMeter {
    return new PreviewMeter({
      load: () => this.ctx.storage.kv.get<PreviewRunState>(RUN_KEY),
      save: (state) => this.ctx.storage.kv.put(RUN_KEY, state),
      now: () => Date.now(),
      credits: usageCreditsEnforced(this.env) ? createUsageCreditsStore(this.env.D1) : undefined,
      recordUsage: d1PreviewUsageWriter(this.env.D1),
      releaseSlot: (name) => releasePreviewSlot(this.env.D1, name),
    });
  }

  /** Called by a build before it starts the container. A refusal means nothing may be started. */
  async beginRun(start: PreviewRunStart): Promise<BeginRun> {
    const outcome = await this.meter().begin(start);
    if (outcome.ok) await this.schedule(TICK_SECONDS, 'tick');
    else if (outcome.ended === true) await this.destroy();
    return outcome;
  }

  /**
   * Called for each visitor's request before it is forwarded. Says whether the container is up, without starting
   * it, and why it stopped when it is not. A visit from a browser address (`visitor`) is the only thing that keeps a
   * preview from idling out: the gateway's own calls, and a request that names no address, do not.
   */
  async admit(visitor: boolean): Promise<{ running: boolean; reason: PreviewEndReason | null }> {
    const state = await this.getState();
    const meter = this.meter();
    if (state.status !== 'running' && state.status !== 'healthy') return { running: false, reason: meter.lastEndReason() };
    if (visitor) meter.visitor();
    return { running: true, reason: null };
  }

  /** The once-a-minute timer `beginRun` sets. It settles the run, and stops the container when it must stop. */
  async tick(): Promise<void> {
    let verdict: TickVerdict;
    try {
      verdict = await this.meter().tick();
    } catch (error: unknown) {
      // A settlement that could not be written is tried again at the next tick. The lifetime and idle limits still hold.
      console.error(`preview meter tick failed: ${error instanceof Error ? error.message : String(error)}`);
      verdict = this.meter().limits();
    }
    if (!verdict.active) return;
    if (verdict.stop !== undefined) {
      await this.endRun(verdict.stop);
      return;
    }
    await this.schedule(TICK_SECONDS, 'tick');
  }

  /** Ends the run for `reason` and removes the container. `onStop` then reports the stop to apps/api. */
  async endRun(reason: PreviewEndReason): Promise<void> {
    await this.meter().end(reason);
    await this.destroy();
  }

  /** The container stopped, by `endRun`, by the platform, or because its process exited. Runs once per stop. */
  override async onStop(): Promise<void> {
    const meter = this.meter();
    const run = this.ctx.storage.kv.get<PreviewRunState>(RUN_KEY);
    const reason = (await meter.end('stopped')) ?? 'stopped';
    // A closed pull request's link is already cleared by apps/api, and a failed build has reported itself.
    if (run === undefined || reason === 'closed' || reason === 'failed') return;
    await reportPreviewStopped(this.env, run, reason).catch((error: unknown) => {
      console.error(`preview stop was not reported: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * The object's own fetch reaches the app's port only, never the supervisor's. The gateway uses it for a visitor's
   * WebSocket upgrade, which `containerFetch` cannot carry from outside the object.
   */
  override fetch(request: Request): Promise<Response> {
    return this.containerFetch(request, PREVIEW_APP_PORT);
  }
}
