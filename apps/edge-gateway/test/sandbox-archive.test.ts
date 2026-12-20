import { beforeEach, describe, expect, it } from 'vitest';
import { CloudflareContainerSandboxAdapter, type CommitSnapshotLocator, type SandboxArchiveRef } from '@galelight/adapter-cloudflare';
import { GalelightError, SandboxArchiveUnsupportedError, type BlobRef, type SandboxExecRequest } from '@galelight/core';
import { FakeBlobs, FakeContainerNamespace, type FakeScript } from './support/fake-container';
import { httpEnv } from './support/bindings';
import { callInternalWith } from './support/internal';
import type { GatewayEnv } from '../src/env';

const REPO = 'repo-demo';
const COMMIT = 'a'.repeat(40);
const PACK_SHA = 'b'.repeat(64);
const ARCHIVE = 'GZIPPED-TAR-OF-NODE-MODULES';
const ARCHIVE_SHA = 'c'.repeat(64);
const ARCHIVE_REF: SandboxArchiveRef = { sha256: ARCHIVE_SHA, byteLength: ARCHIVE.length };
const IMAGE = 'gitvise-ci-default';
const REQUEST: Omit<SandboxExecRequest, 'archive'> = {
  orgId: 'org-demo',
  repoId: REPO,
  commitHash: COMMIT,
  sandbox: { image: IMAGE, vcpus: 1, memoryMiB: 1024, network: 'none' },
  command: ['cat', 'node_modules/left-pad/index.js'],
  timeoutMs: 60_000,
  env: {},
};

/**
 * Installed packages on Cloudflare. The archive is stored in R2 under the `sandbox-archive` kind and streamed into the
 * container after the commit is hydrated. These tests drive the adapter against the Durable Object double, so the order
 * of calls and the refusals are exact.
 */
describe('installed-packages archive delivery (Cloudflare container)', () => {
  let blobs: FakeBlobs;
  let containers: FakeContainerNamespace;
  let sandbox: CloudflareContainerSandboxAdapter;

  function build(script?: FakeScript): void {
    blobs = new FakeBlobs();
    blobs.packs.set(PACK_SHA, 'PACK-BYTES');
    containers = new FakeContainerNamespace(blobs, script);
    const snapshots = new Map<string, BlobRef>([[`${REPO}@${COMMIT}`, { kind: 'packfile', sha256: PACK_SHA }]]);
    const locator: CommitSnapshotLocator = { locate: async (repoId, commitHash) => snapshots.get(`${repoId}@${commitHash}`) };
    sandbox = new CloudflareContainerSandboxAdapter({
      containers: containers.asNamespace(),
      image: IMAGE,
      capacity: { vcpus: 1, memoryMiB: 6144 },
      snapshots: locator,
      blobs: blobs.asPort(),
    });
  }

  beforeEach(() => build());

  it('unpacks the stored archive after the commit is hydrated, and before the command runs', async () => {
    blobs.archives.set(ARCHIVE_SHA, ARCHIVE);

    const result = await sandbox.runStaged(REQUEST, ARCHIVE_REF);

    expect(result.exitCode).toBe(0);
    const instance = containers.instances()[0];
    expect(instance?.log).toEqual([
      'lease',
      'hydrate:aaaaaaa',
      'unpack:ccccccc',
      'exec:cat node_modules/left-pad/index.js',
      'delete',
    ]);
    expect(instance?.unpacked).toBe(ARCHIVE);
  });

  it('runs a commit without an archive exactly as before', async () => {
    const result = await sandbox.runStaged(REQUEST, undefined);

    expect(result.exitCode).toBe(0);
    expect(containers.instances()[0]?.log).toEqual(['lease', 'hydrate:aaaaaaa', 'exec:cat node_modules/left-pad/index.js', 'delete']);
  });

  it('fails the run when the archive is not in storage, and never runs the command', async () => {
    await expect(sandbox.runStaged(REQUEST, ARCHIVE_REF)).rejects.toThrow(/missing from storage/);

    expect(containers.instances()[0]?.log).toEqual(['lease', 'hydrate:aaaaaaa', 'delete']);
  });

  it('refuses an archive reference whose size does not match the stored blob', async () => {
    blobs.archives.set(ARCHIVE_SHA, ARCHIVE);

    await expect(sandbox.runStaged(REQUEST, { sha256: ARCHIVE_SHA, byteLength: ARCHIVE.length + 1 })).rejects.toThrow(
      /does not match its stored size/,
    );

    expect(containers.instances()[0]?.log.some((entry) => entry.startsWith('exec:'))).toBe(false);
  });

  it('re-unpacks after the container sleeps mid-run, so the packages are back before the retry', async () => {
    let slept = false;
    build({
      onUnpack: () => {
        if (slept) return;
        slept = true;
        containers.instances().at(0)?.sleep();
      },
    });
    blobs.archives.set(ARCHIVE_SHA, ARCHIVE);

    const result = await sandbox.runStaged(REQUEST, ARCHIVE_REF);

    expect(result.exitCode).toBe(0);
    expect(containers.instances()[0]?.log).toEqual([
      'lease',
      'hydrate:aaaaaaa',
      'unpack:ccccccc',
      'sleep',
      'exec:409',
      'hydrate:aaaaaaa',
      'unpack:ccccccc',
      'exec:cat node_modules/left-pad/index.js',
      'delete',
    ]);
  });

  it('refuses an inline base64 archive instead of holding it in the Worker', async () => {
    await expect(
      sandbox.runInSandbox({ ...REQUEST, archive: { sha256: ARCHIVE_SHA, base64: 'R1pJUA==' } }),
    ).rejects.toBeInstanceOf(SandboxArchiveUnsupportedError);

    expect(containers.instances()).toHaveLength(0);
  });

  it('answers a malformed archive reference with 400 before any snapshot lookup', async () => {
    const env = httpEnv({ CONTAINERS: containers.asNamespace() as unknown as GatewayEnv['CONTAINERS'] });
    const cases = [
      { sha256: 'NOT-HEX', byteLength: 10 },
      { sha256: 'C'.repeat(64), byteLength: 10 },
      { sha256: ARCHIVE_SHA, byteLength: 0 },
      { sha256: ARCHIVE_SHA, byteLength: 64 * 1024 * 1024 + 1 },
    ];
    for (const archive of cases) {
      const response = await callInternalWith('POST', '/internal/ports/sandbox/exec', { env, payload: { ...REQUEST, archive } });
      expect(response.status, JSON.stringify(archive)).toBe(400);
    }
  });
});
