import { describe, expect, it } from 'vitest';
import { CloudflareContainerSandboxAdapter, type CommitSnapshotLocator } from '@galelight/adapter-cloudflare';
import type { BlobRef } from '@galelight/core';
import { FakeBlobs, FakeContainerNamespace, type FakeScript } from './support/fake-container';

/**
 * A command that runs past its time is the command's own failure, answered by the agent. The sandbox must still be
 * there to answer: a container ended with the command reads as a lost one, and is run again for nothing.
 */

const COMMIT = 'a'.repeat(40);
const PACK_SHA = 'b'.repeat(64);

function sandboxWith(script?: FakeScript) {
  const blobs = new FakeBlobs();
  blobs.packs.set(PACK_SHA, 'PACK-BYTES');
  const containers = new FakeContainerNamespace(blobs, script);
  const locator: CommitSnapshotLocator = { locate: async (): Promise<BlobRef> => ({ kind: 'packfile', sha256: PACK_SHA }) };
  const sandbox = new CloudflareContainerSandboxAdapter({
    containers: containers.asNamespace(),
    image: 'gitvise-ci-default',
    capacity: { vcpus: 1, memoryMiB: 6144 },
    snapshots: locator,
    blobs: blobs.asPort(),
  });
  return { sandbox, containers };
}

const request = (timeoutMs: number) => ({
  orgId: 'org-demo',
  repoId: 'repo-demo',
  commitHash: COMMIT,
  sandbox: { image: 'gitvise-ci-default', vcpus: 1, memoryMiB: 1024, network: 'none' as const },
  command: ['npm', 'test'],
  timeoutMs,
  env: {},
});

describe('a one-shot run', () => {
  it.each([60_000, 600_000])('keeps its sandbox well past the command’s %i ms, so the command can end and be answered', async (timeoutMs) => {
    const { sandbox, containers } = sandboxWith();
    await sandbox.runStaged(request(timeoutMs), undefined);
    const [exec] = containers.instances()[0]!.execs;
    expect(exec!.timeoutMs).toBe(timeoutMs);
    expect(exec!.leaseLeftMs).toBeGreaterThan(timeoutMs + 60_000);
  });

  it('still fails, to be tried again, when the container is really lost', async () => {
    const { sandbox, containers } = sandboxWith();
    const stub = containers.asNamespace().getByName.bind(containers.asNamespace());
    const lost = new CloudflareContainerSandboxAdapter({
      ...(sandbox as unknown as { options: ConstructorParameters<typeof CloudflareContainerSandboxAdapter>[0] }).options,
      containers: {
        getByName: (name: string) => {
          const real = stub(name);
          return {
            fetch: (input: string, init?: RequestInit) =>
              input.endsWith('/exec') ? Promise.resolve(new Response('Container suddenly disconnected, try again', { status: 500 })) : real.fetch(input, init),
          };
        },
      } as never,
    });
    await expect(lost.runStaged(request(60_000), undefined)).rejects.toThrow(/sandbox run failed \(500\)/);
  });
});
