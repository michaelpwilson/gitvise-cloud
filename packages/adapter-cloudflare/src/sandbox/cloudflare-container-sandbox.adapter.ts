import {
  GalelightError,
  SandboxArchiveUnsupportedError,
  type BlobRef,
  type BlobStoragePort,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxLease,
  type SandboxLeaseRequest,
  type SandboxPort,
  type SandboxSource,
} from '@galelight/core';
import type { GitViseSandbox, StoredLease } from './sandbox-container';
import { errorMessage, invalid, upstreamError } from '../shared/errors';
import { isGitCommitHex } from '../shared/bytes';
import { installArgv, offlineArgv, probeArgv, stagedManager, type StagedManager } from './install-argv';

/** Environment keys a caller may never set. Mirrors the core denylist as a backstop. */
const DENIED_ENV_KEYS: ReadonlySet<string> = new Set([
  // With every `LD_*` name (see `assertEnv`): what the dynamic loader acts on before a program's first line.
  'GLIBC_TUNABLES',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
]);

const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 4_096;
const MAX_STDIN_BYTES = 1_048_576;
const MAX_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1_000;
const EXIT_TIMED_OUT = 124;
const EXIT_ABORTED = 130;
const EXPORT_TIMEOUT_MS = 120_000;
const LEASE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The largest installed-dependency archive a run may unpack. Matches the API's cap on the archive it sends. */
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/**
 * A reference to an installed-dependency archive already stored in R2 under the `sandbox-archive` kind. The API uploads
 * the bytes with a blob PUT, then names them here, so the gateway never holds the archive in memory.
 */
export interface SandboxArchiveRef {
  readonly sha256: string;
  readonly byteLength: number;
}

/** Every sandbox of this kind is taken, so nothing of the run was started. */
export class SandboxBusyError extends Error {
  readonly code = 'SANDBOX_BUSY';

  constructor() {
    super('no sandbox is free');
    this.name = 'SandboxBusyError';
  }
}

/**
 * What a start says when no instance is free: the platform's words for `max_instances`, and the containers library's
 * for an instance it could not be given. Neither has a code.
 */
const NO_FREE_INSTANCE = [
  'maximum number of running container instances exceeded',
  'there is no container instance that can be provided to this durable object',
] as const;

/** A run's request without its archive. The archive is passed separately, as a reference. */
export type StagedExecRequest = Omit<SandboxExecRequest, 'archive'>;

/**
 * Packages to install before the command: from these URLs and nowhere else, after which the network is closed for good.
 * The gateway checks every field before it gets here (`installOf` in the gateway's sandbox/registry-egress.ts).
 */
export interface SandboxInstall {
  /** argv that downloads and lays out the packages with scripts off. */
  readonly command: readonly string[];
  /** argv that runs the packages' install scripts, after the network is closed. */
  readonly rebuild?: readonly string[];
  /** The only URLs that may be fetched while `command` runs. */
  readonly urls: readonly string[];
  /** Only `https://files.pythonhosted.org/packages/` is accepted. */
  readonly prefixes: readonly string[];
  /** For `command` and `rebuild` together. */
  readonly timeoutMs: number;
}

/** Why the command did not run: the packages did not arrive, the network was not proven closed, or a script failed. */
export type SandboxInstallFailure = 'download' | 'not_closed' | 'script';

/**
 * A run's result. With `installFailure`, the command did not run and the output is that of the step that failed.
 * `installed` is set on a run that asked for an install and ran its command after it: without it, the caller cannot
 * tell this answer from that of a gateway that dropped `install`.
 */
export type StagedExecResult = SandboxExecResult & {
  readonly installFailure?: SandboxInstallFailure;
  readonly installed?: boolean;
};

const PROBE_TIMEOUT_MS = 15_000;
/** How long past a command's limit the agent's answer is waited for. */
const EXEC_ANSWER_MS = 15_000;
/**
 * What an install's lease has on top of the install and the step, for starting the container, hydrating the commit and
 * the probe. The step is still limited to its own `timeoutMs`, and starts with all of it.
 */
const SETUP_ALLOWANCE_MS = 180_000;

/** `pip install --user` puts a package's programs here, which the agent's PATH does not have. */
const PIP_PATH = '/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin';

/**
 * What a manager's step and install scripts need in their environment. pnpm otherwise tries to download the version a
 * project's `packageManager` names, with the network closed. yarn 1 otherwise refuses `yarn test` for `engines` the
 * install ignored. A request's own value wins.
 */
const MANAGER_ENV: Readonly<Record<StagedManager, Readonly<Record<string, string>>>> = {
  pnpm: { npm_config_manage_package_manager_versions: 'false' },
  yarn: { YARN_IGNORE_ENGINES: 'true' },
  pip: { PATH: PIP_PATH },
};

function envFor(request: StagedExecRequest, install: SandboxInstall | undefined): Readonly<Record<string, string>> {
  const manager = install === undefined ? undefined : stagedManager(install.command);
  return manager === undefined ? request.env : { ...MANAGER_ENV[manager], ...request.env };
}

/** Resolves a commit to the packfile holding its tree. Implemented by the gateway over D1. */
export interface CommitSnapshotLocator {
  locate(repoId: string, commitHash: string): Promise<BlobRef | undefined>;
}

export interface ContainerSandboxOptions {
  readonly containers: DurableObjectNamespace<GitViseSandbox>;
  /** The one image this deployment runs. Requests for any other image are refused. */
  readonly image: string;
  /** Size of the configured container instance type. Requests above it are refused. */
  readonly capacity: { readonly vcpus: number; readonly memoryMiB: number };
  readonly snapshots: CommitSnapshotLocator;
  readonly blobs: BlobStoragePort;
}

/** A lease that can also feed stdin to a run, and export a commit as a packfile. */
export interface ContainerSandboxLease extends SandboxLease {
  runWithInput(argv: readonly string[], input: string, timeoutMs: number): Promise<SandboxExecResult>;
  /**
   * Returns the full zstd-compressed packfile for `commitHash`, including its whole history. Fails if the commit
   * is not in the lease's repository, and if the pack is larger than `maxBytes`.
   */
  exportPack(commitHash: string, maxBytes: number): Promise<Uint8Array>;
}

/** Shape of `GET /lease` on the Durable Object. */
export interface LeaseDescriptor {
  readonly expiresAtMs: number;
  readonly source: SandboxSource | null;
  readonly hydrated: boolean;
}

/**
 * `SandboxPort` backed by one Cloudflare Container per lease. Each lease is a `GitViseSandbox` Durable
 * Object addressed by a random id, so leases never share a filesystem or a process.
 *
 * Lifecycle: `acquire` boots the container and hydrates the source commit from R2. `run` executes argv
 * inside it, re-hydrating once if the container slept. `release` destroys it. Lease expiry is enforced
 * inside the Durable Object with a scheduled alarm, so a lost caller cannot leak a container.
 */
export class CloudflareContainerSandboxAdapter implements SandboxPort {
  constructor(private readonly options: ContainerSandboxOptions) {}

  /**
   * The `SandboxPort` entry point. An inline base64 archive is refused, because it would have to sit in the Worker's
   * memory. The gateway route passes an archive reference instead, through `runStaged`.
   */
  async runInSandbox(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (request.archive !== undefined) {
      throw new SandboxArchiveUnsupportedError(
        'the Cloudflare container runtime takes installed packages as a stored archive reference, not inline base64',
      );
    }
    return this.runStaged(request, undefined);
  }

  /**
   * One command in a fresh sandbox against a commit. With `archive`, the stored archive is unpacked into the workspace
   * after the commit is hydrated and before the command starts. A missing or mismatched archive fails the run.
   */
  async runStaged(
    request: StagedExecRequest,
    archive: SandboxArchiveRef | undefined,
    install?: SandboxInstall,
    /** Aborts when whoever asked for the run is gone. The sandbox is then destroyed at once. */
    caller?: AbortSignal,
  ): Promise<StagedExecResult> {
    this.assertSpec(request.sandbox.image, request.sandbox.vcpus, request.sandbox.memoryMiB);
    this.assertArgv(request.command);
    this.assertEnv(request.env);
    const lease = await this.provision(
      {
        image: request.sandbox.image,
        vcpus: request.sandbox.vcpus,
        memoryMiB: request.sandbox.memoryMiB,
        network: 'none',
        // The lease also covers starting and hydrating the container, so that it is still there when the command's
        // own limit ends the command.
        timeoutMs: request.timeoutMs + (install === undefined ? 0 : install.timeoutMs) + SETUP_ALLOWANCE_MS,
        env: envFor(request, install),
        source: { repoId: request.repoId, commitHash: request.commitHash },
      },
      archive,
      caller,
    );
    try {
      if (install !== undefined) return await runAfterInstall(lease, install, request, caller);
      return await lease.execute(request.command, request.timeoutMs, caller, undefined);
    } finally {
      await lease.release();
    }
  }

  async acquire(request: SandboxLeaseRequest): Promise<ContainerSandboxLease> {
    this.assertSpec(request.image, request.vcpus, request.memoryMiB);
    this.assertEnv(request.env ?? {});
    return this.provision(request);
  }

  /** Re-attaches to a lease created earlier, so a multi-call session can span requests. */
  async attach(leaseId: string): Promise<SandboxLease> {
    const stub = this.stubFor(leaseId);
    const descriptor = await this.describe(stub);
    return new ContainerLease(this, leaseId, stub, descriptor.source ?? undefined);
  }

  private async provision(request: SandboxLeaseRequest, archive?: SandboxArchiveRef, caller?: AbortSignal): Promise<ContainerLease> {
    const source = request.source;
    if (source !== undefined && !isGitCommitHex(source.commitHash)) {
      throw invalid('source.commitHash must be a git object id');
    }
    caller?.throwIfAborted();
    const leaseId = crypto.randomUUID();
    const stub = this.stubFor(leaseId);
    const expiresAtMs = Date.now() + request.timeoutMs;
    // A new lease object each time: a release sent while the container was starting does not end what started after it.
    caller?.addEventListener('abort', () => void new ContainerLease(this, leaseId, stub, source).release(), { once: true });

    try {
      const configured = await stub.fetch('https://sandbox.internal/lease', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          env: request.env ?? {},
          expiresAtMs,
          ...(source === undefined ? {} : { source }),
        } satisfies Partial<StoredLease>),
      });
      if (!configured.ok) {
        const said = await configured.text();
        if (NO_FREE_INSTANCE.some((words) => said.toLowerCase().includes(words))) {
          console.warn({ event: 'sandbox.no_free_instance' });
          throw new SandboxBusyError();
        }
        throw upstreamError(`sandbox ${leaseId} failed to start (${configured.status})`, new Error(said));
      }
      caller?.throwIfAborted();
    } catch (error) {
      // The lease may be stored and the container half started. Nothing else would end it before it expires.
      await new ContainerLease(this, leaseId, stub, source).release();
      throw error;
    }

    const lease = new ContainerLease(this, leaseId, stub, source, archive);
    if (source !== undefined) {
      try {
        await this.hydrate(stub, source);
        if (archive !== undefined) await this.unpack(stub, archive);
        caller?.throwIfAborted();
      } catch (error) {
        await lease.release();
        throw error;
      }
    }
    return lease;
  }

  /**
   * Streams a stored installed-dependency archive from R2 into the container's workspace. The bytes are read as a
   * stream and never buffered. The reference's size must match the stored blob, so a stale or swapped reference fails.
   */
  async unpack(stub: DurableObjectStub<GitViseSandbox>, archive: SandboxArchiveRef): Promise<void> {
    const blob = await this.options.blobs.getBlob({ kind: 'sandbox-archive', sha256: archive.sha256 });
    if (blob === undefined) {
      throw new GalelightError('NOT_FOUND', `archive ${archive.sha256} is missing from storage`);
    }
    if (blob.info.byteLength !== archive.byteLength || blob.info.encoding !== 'identity') {
      throw new GalelightError('INVALID_STATE', `archive ${archive.sha256} does not match its stored size`);
    }
    const response = await stub.fetch('https://sandbox.internal/unpack', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-gitvise-archive-sha256': archive.sha256,
      },
      body: blob.body,
    });
    if (!response.ok) {
      throw upstreamError(`unpacking archive ${archive.sha256} failed (${response.status})`, new Error(await response.text()));
    }
  }

  /** Streams the commit's packfile from R2 into the container's repository. */
  async hydrate(stub: DurableObjectStub<GitViseSandbox>, source: SandboxSource): Promise<void> {
    const ref = await this.options.snapshots.locate(source.repoId, source.commitHash);
    if (ref === undefined) {
      throw new GalelightError('NOT_FOUND', `no snapshot for ${source.repoId}@${source.commitHash}`);
    }
    const blob = await this.options.blobs.getBlob(ref);
    if (blob === undefined) {
      throw new GalelightError('NOT_FOUND', `snapshot blob ${ref.sha256} is missing from storage`);
    }
    const response = await stub.fetch('https://sandbox.internal/hydrate', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-gitvise-commit': source.commitHash,
        'x-gitvise-encoding': blob.info.encoding,
      },
      body: blob.body,
    });
    if (!response.ok) {
      throw upstreamError(`hydrating ${source.commitHash} failed (${response.status})`, new Error(await response.text()));
    }
  }

  async describe(stub: DurableObjectStub<GitViseSandbox>): Promise<LeaseDescriptor> {
    const response = await stub.fetch('https://sandbox.internal/lease', { method: 'GET' });
    if (response.status === 404) throw new GalelightError('NOT_FOUND', 'sandbox lease not found');
    if (!response.ok) throw upstreamError(`reading sandbox lease failed (${response.status})`);
    return (await response.json()) as LeaseDescriptor;
  }

  /** Exposed to `ContainerLease` so it can reach the Durable Object for re-hydration and runs. */
  stubFor(leaseId: string): DurableObjectStub<GitViseSandbox> {
    if (!LEASE_ID_PATTERN.test(leaseId)) throw invalid('lease id is malformed');
    return this.options.containers.getByName(leaseId);
  }

  private assertSpec(image: string, vcpus: number, memoryMiB: number): void {
    if (image !== this.options.image) {
      throw invalid(`sandbox image ${image} is not deployed here`);
    }
    if (vcpus > this.options.capacity.vcpus || memoryMiB > this.options.capacity.memoryMiB) {
      throw invalid(
        `requested ${vcpus} vCPU / ${memoryMiB} MiB exceeds the configured instance (${this.options.capacity.vcpus} vCPU / ${this.options.capacity.memoryMiB} MiB)`,
      );
    }
  }

  private assertArgv(argv: readonly string[]): void {
    if (argv.length < 1 || argv.length > MAX_ARGS) throw invalid(`argv must have 1-${MAX_ARGS} entries`);
    for (const arg of argv) {
      if (arg.length > MAX_ARG_LENGTH || arg.includes('\0')) {
        throw invalid('argv entry is too long or contains NUL');
      }
    }
  }

  private assertEnv(env: Readonly<Record<string, string>>): void {
    for (const key of Object.keys(env)) {
      if (key.startsWith('LD_') || DENIED_ENV_KEYS.has(key)) throw invalid(`env.${key} cannot be set in a sandbox`);
    }
  }
}

/** One live sandbox. Produced by `acquire`, `attach`, or `runInSandbox`. */
class ContainerLease implements ContainerSandboxLease {
  private releasing: Promise<void> | undefined;

  constructor(
    private readonly adapter: CloudflareContainerSandboxAdapter,
    readonly id: string,
    private readonly stub: DurableObjectStub<GitViseSandbox>,
    private readonly source: SandboxSource | undefined,
    private readonly archive: SandboxArchiveRef | undefined = undefined,
  ) {}

  /** A run in a multi-command lease. The lease's own expiry bounds it. */
  async run(argv: readonly string[], signal: AbortSignal): Promise<SandboxExecResult> {
    if (argv.length < 1 || argv.length > MAX_ARGS) throw invalid(`argv must have 1-${MAX_ARGS} entries`);
    return this.execute(argv, MAX_TIMEOUT_MS, signal, undefined);
  }

  /** Runs argv with `input` on stdin. The input is capped at 1 MiB by the agent. */
  async runWithInput(argv: readonly string[], input: string, timeoutMs: number): Promise<SandboxExecResult> {
    if (argv.length < 1 || argv.length > MAX_ARGS) throw invalid(`argv must have 1-${MAX_ARGS} entries`);
    if (new TextEncoder().encode(input).byteLength > MAX_STDIN_BYTES) throw invalid('stdin is larger than 1 MiB');
    return this.execute(argv, timeoutMs, undefined, input);
  }

  async release(): Promise<void> {
    this.releasing ??= this.stub.fetch('https://sandbox.internal/lease', { method: 'DELETE' }).then(
      () => undefined,
      () => undefined,
    );
    return this.releasing;
  }

  /**
   * Runs argv in the workspace as it stands. A container that lost its disk is an error here, never restored: a
   * restored workspace would have no packages, and the run would report the command's failure as its own.
   */
  executeOnce(argv: readonly string[], timeoutMs: number, options: { bare?: boolean; caller?: AbortSignal | undefined } = {}): Promise<SandboxExecResult> {
    const { caller, ...rest } = options;
    const guard = AbortSignal.timeout(timeoutMs + EXEC_ANSWER_MS);
    const signal = caller === undefined ? guard : AbortSignal.any([guard, caller]);
    return this.runOnce(argv, timeoutMs, signal, undefined, { restore: false, ...rest });
  }

  /** Lets the container fetch what `install` lists. */
  async openEgress(install: SandboxInstall): Promise<boolean> {
    const response = await this.stub.fetch('https://sandbox.internal/egress', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ urls: install.urls, prefixes: install.prefixes }),
    });
    return response.ok;
  }

  /**
   * Denies every request from here on. `probe` is the URL the probe will ask for. Answers with the nonce it must
   * carry, or nothing if the close failed.
   */
  async closeEgress(probe: string): Promise<string | undefined> {
    const response = await this.stub.fetch('https://sandbox.internal/egress', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ probe }),
    });
    return response.ok ? ((await response.json()) as { nonce?: string }).nonce : undefined;
  }

  /** Whether the deny handler, outside the container, was reached by a request carrying this close's nonce. */
  async egressProven(): Promise<boolean> {
    const response = await this.stub.fetch('https://sandbox.internal/egress', { method: 'GET' });
    return response.ok && ((await response.json()) as { proven?: unknown }).proven === true;
  }

  async exportPack(commitHash: string, maxBytes: number): Promise<Uint8Array> {
    if (!isGitCommitHex(commitHash)) throw invalid('commitHash must be a git object id');
    const guard = AbortSignal.timeout(EXPORT_TIMEOUT_MS);
    let response = await this.postExport(commitHash, guard);
    if (response.status === 409 && (await isNotHydrated(response))) {
      if (this.source === undefined) {
        throw new GalelightError('INVALID_STATE', 'sandbox lost its workspace and has no source to restore');
      }
      // A re-hydrated workspace holds only the source commit. Commits made earlier in this lease are gone, so the
      // export below fails for them, and the caller must redo the work.
      await this.adapter.hydrate(this.stub, this.source);
      response = await this.postExport(commitHash, guard);
    }
    if (!response.ok) {
      throw upstreamError(`exporting ${commitHash} failed (${response.status})`, new Error(await response.text()));
    }
    return readBounded(response.body, maxBytes);
  }

  private postExport(commitHash: string, signal: AbortSignal): Promise<Response> {
    return this.stub.fetch('https://sandbox.internal/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commit: commitHash }),
      signal,
    });
  }

  /** One-shot execution: the caller's timeout is the wall-clock limit for the run. */
  execute(
    argv: readonly string[],
    timeoutMs: number,
    signal: AbortSignal | undefined,
    stdin: string | undefined,
  ): Promise<SandboxExecResult> {
    const guard = AbortSignal.timeout(timeoutMs + EXEC_ANSWER_MS);
    const combined = signal === undefined ? guard : AbortSignal.any([guard, signal]);
    return this.runOnce(argv, timeoutMs, combined, stdin);
  }

  private async runOnce(
    argv: readonly string[],
    timeoutMs: number,
    signal: AbortSignal,
    stdin: string | undefined,
    { restore = true, bare = false }: { restore?: boolean; bare?: boolean } = {},
  ): Promise<SandboxExecResult> {
    const started = Date.now();
    try {
      // Wake-up path. If the container slept, its disk was wiped and the DO answers 409 `not-hydrated`.
      // Re-hydrate from R2 with the lease's own source, then run the same argv again.
      let response = await this.post(argv, timeoutMs, signal, stdin, bare);
      if (restore && response.status === 409 && (await isNotHydrated(response))) {
        if (this.source === undefined) {
          throw new GalelightError('INVALID_STATE', 'sandbox lost its workspace and has no source to restore');
        }
        await this.adapter.hydrate(this.stub, this.source);
        // The wipe removed the unpacked packages too, so the archive goes back in before the command runs again.
        if (this.archive !== undefined) await this.adapter.unpack(this.stub, this.archive);
        response = await this.post(argv, timeoutMs, signal, stdin);
      }
      if (!response.ok) {
        throw upstreamError(`sandbox run failed (${response.status})`, new Error(await response.text()));
      }
      return (await response.json()) as SandboxExecResult;
    } catch (error) {
      if (signal.aborted) {
        const timedOut = isTimeout(signal.reason);
        return {
          exitCode: timedOut ? EXIT_TIMED_OUT : EXIT_ABORTED,
          stdout: '',
          stderr: errorMessage(signal.reason),
          timedOut,
          durationMs: Date.now() - started,
        };
      }
      throw error instanceof GalelightError ? error : upstreamError('sandbox run failed', error);
    }
  }

  private post(
    argv: readonly string[],
    timeoutMs: number,
    signal: AbortSignal,
    stdin: string | undefined,
    bare = false,
  ): Promise<Response> {
    return this.stub.fetch('https://sandbox.internal/exec', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        argv,
        timeoutMs: Math.max(MIN_TIMEOUT_MS, Math.min(timeoutMs, MAX_TIMEOUT_MS)),
        ...(stdin === undefined ? {} : { stdin }),
        ...(bare ? { bare } : {}),
      }),
      signal,
    });
  }
}

/**
 * The order is the guarantee. The list is opened, `command` downloads with scripts off in a fixed environment, the
 * network is closed and a probe from this container reaches the deny handler, and only then do install scripts and the
 * command run. Anything short of that ends the run without the command.
 *
 * Code that ran during the download shares a user with the probe and the agent, and could fake what they report. It
 * cannot fake the deny handler's own record, which is kept outside the container and is written only if the request
 * reaches that handler with a nonce made after the close.
 */
async function runAfterInstall(
  lease: ContainerLease,
  install: SandboxInstall,
  request: StagedExecRequest,
  caller: AbortSignal | undefined,
): Promise<StagedExecResult> {
  if (!(await lease.openEgress(install))) return notRun('download', 'the registries could not be opened');

  const startedAtMs = Date.now();
  // Nothing that runs before the close gets the lease's environment: not even `/usr/bin/env`, ahead of its `-i`.
  const download = await lease.executeOnce(installArgv(install.command), install.timeoutMs, { bare: true, caller });
  const tookMs = Date.now() - startedAtMs;
  if (download.exitCode !== 0 || download.timedOut) return failed('download', download);

  const listed = install.urls[0] ?? '';
  const nonce = await lease.closeEgress(listed);
  if (nonce === undefined) return notRun('not_closed', 'the network could not be closed');
  const probe = await lease.executeOnce(probeArgv(listed, nonce), PROBE_TIMEOUT_MS, { bare: true, caller });
  if (probe.exitCode !== 0 || probe.timedOut || !(await lease.egressProven())) {
    return failed('not_closed', { ...probe, stderr: probe.stderr || 'the network was not proven closed' });
  }

  // For npm, the scripts it did not run. For the others, the whole offline install, scripts included.
  const manager = stagedManager(install.command);
  const after = manager === undefined ? install.rebuild : offlineArgv(manager);
  if (after !== undefined) {
    const leftMs = install.timeoutMs - tookMs;
    if (leftMs < MIN_TIMEOUT_MS) {
      const why = manager === undefined ? 'no install time was left for the install scripts' : 'no time was left to install what was downloaded';
      return { ...notRun('script', why), exitCode: EXIT_TIMED_OUT, timedOut: true };
    }
    const scripts = await lease.executeOnce(after, leftMs, { caller });
    if (scripts.exitCode !== 0 || scripts.timedOut) {
      // A full disk is nothing of the project's failing. A manager's offline install says so by its status;
      // `npm rebuild` only in what it prints.
      const full = manager === undefined ? DISK_FULL.test(`${scripts.stdout}\n${scripts.stderr}`) : scripts.exitCode === EXIT_DISK_FULL;
      return full ? failed('download', { ...scripts, exitCode: EXIT_DISK_FULL }) : failed('script', scripts);
    }
  }
  return { ...(await lease.executeOnce(request.command, request.timeoutMs, { caller })), installed: true };
}

/** `container/install.mjs`'s status for a disk that filled during the offline install. */
const EXIT_DISK_FULL = 75;
const DISK_FULL = /ENOSPC|No space left on device/;

/** The failing step's result. A command that timed out with exit 0 still reads as a failure. */
function failed(installFailure: SandboxInstallFailure, result: SandboxExecResult): StagedExecResult {
  return { ...result, exitCode: result.exitCode === 0 ? 1 : result.exitCode, installFailure };
}

function notRun(installFailure: SandboxInstallFailure, why: string): StagedExecResult {
  return { exitCode: 1, stdout: '', stderr: why, timedOut: false, durationMs: 0, installFailure };
}

/** Reads a response body into memory, refusing anything over `maxBytes` before it is fully buffered. */
async function readBounded(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel('export too large');
      throw new GalelightError('INVALID_STATE', `packfile exceeds ${maxBytes} bytes`);
    }
    chunks.push(next.value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isTimeout(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError';
}

async function isNotHydrated(response: Response): Promise<boolean> {
  try {
    const body = (await response.clone().json()) as { error?: unknown };
    return body.error === 'not-hydrated';
  } catch {
    return false;
  }
}
