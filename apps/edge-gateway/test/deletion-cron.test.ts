import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { clearUnfinishedSignUps, deleteStoredObjects, requeueDeletionJobs } from '../src/deletion/cron';
import { D1CommitSnapshots } from '../src/composition';
import { commitPatch, type PatchCommitDeps } from '../src/swarm/commit-patch';
import type { GatewayEnv } from '../src/env';
import { bearer, mintKey, registerAccount } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

const run = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).run();
const all = async <T>(sql: string, ...values: unknown[]) => (await testEnv.D1.prepare(sql).bind(...values).all<T>()).results;
const DAY = 24 * 60 * 60 * 1000;
const hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

describe('stalled deletion jobs', () => {
  it('queues again what has stopped, once, and nothing finished, fresh or given up on', async () => {
    const sent: { jobId: string; queue: string; jobName: string; data: unknown }[] = [];
    const env = httpEnv({ API_JOBS: { send: async (message: (typeof sent)[number]) => void sent.push(message) } as unknown as GatewayEnv['API_JOBS'] });
    const job = async (values: { updated: number; finished?: number; attempts?: number }) => {
      const id = uniqueId('job');
      await run(
        "INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step, updated_at, finished_at, attempts) VALUES (?1, 'user', ?1, ?1, 'lock', ?2, ?3, ?4)",
        id,
        values.updated,
        values.finished ?? null,
        values.attempts ?? 0,
      );
      return id;
    };
    const old = Date.now() - 16 * 60 * 1000;
    const stalled = await job({ updated: old, attempts: 19 });
    await job({ updated: Date.now() - 60_000 });
    await job({ updated: old, finished: old });
    await job({ updated: old, attempts: 20 });

    await requeueDeletionJobs(env);
    await requeueDeletionJobs(env);
    expect(sent).toEqual([expect.objectContaining({ queue: 'account-deletion', jobName: 'run', jobId: `deletion-${stalled}-${old}`, data: { jobId: stalled } })]);
    await run('DELETE FROM deletion_jobs');
  });
});

describe('deleting stored files', () => {
  async function file(label: string, options: { due?: boolean } = {}) {
    const sha256 = await hex(label + uniqueId('f'));
    await testEnv.R2.put(`lfs-object/${sha256}`, label);
    await run("INSERT INTO blob_deletes (kind, sha256, not_before) VALUES ('lfs-object', ?1, ?2)", sha256, Date.now() + (options.due === false ? DAY : -1000));
    return sha256;
  }
  const exists = async (sha256: string) => (await testEnv.R2.head(`lfs-object/${sha256}`)) !== null;
  const backfill = async (row: { finished: number | null; gaps: number } | null) => {
    await run('DELETE FROM storage_backfill');
    if (row !== null) await run("INSERT INTO storage_backfill (kind, finished_at, gaps) VALUES ('complete', ?1, ?2)", row.finished, row.gaps);
  };
  const DONE = { finished: 1, gaps: 0 };

  it.each([
    ['unset, no row', undefined, null, 'switched_off'],
    ['unset, complete', undefined, DONE, 'switched_off'],
    ['off, complete', 'off', DONE, 'switched_off'],
    ['ON in capitals', 'ON', DONE, 'switched_off'],
    ['on, no row', 'on', null, 'backfill_incomplete'],
    ['on, not finished', 'on', { finished: null, gaps: 0 }, 'backfill_incomplete'],
    ['on, gaps', 'on', { finished: 1, gaps: 1 }, 'backfill_incomplete'],
  ])('%s: nothing goes and the queue keeps it', async (_name, value, row, held) => {
    await run('DELETE FROM blob_deletes');
    await backfill(row);
    const sha256 = await file('kept');
    const outcome = await deleteStoredObjects(httpEnv({ STORED_OBJECT_DELETE: value }));
    expect(outcome).toEqual({ queued: 1, deleted: 0, held });
    expect(await exists(sha256)).toBe(true);
    expect(await all('SELECT 1 FROM blob_deletes')).toHaveLength(1);
  });

  it('with both, deletes only what is due and nothing names', async () => {
    await run('DELETE FROM blob_deletes');
    await backfill(DONE);
    const free = await file('free');
    const early = await file('early', { due: false });
    const recorded = await file('recorded');
    const snapshot = await file('snapshot');
    await run("INSERT INTO stored_objects (ref_key, kind, sha256) VALUES (?1, 'lfs-object', ?2)", uniqueId('ref'), recorded);
    await new D1CommitSnapshots(testEnv.D1).record(uniqueId('repo'), 'a'.repeat(40), snapshot, null);

    const env = httpEnv({ STORED_OBJECT_DELETE: 'on' });
    expect(await deleteStoredObjects(env)).toMatchObject({ deleted: 1 });
    expect(await Promise.all([free, early, recorded, snapshot].map(exists))).toEqual([false, true, true, true]);
    // What is named has left the queue; what is not yet due waits in it.
    expect((await all<{ sha256: string }>('SELECT sha256 FROM blob_deletes')).map((row) => row.sha256)).toEqual([early]);
    // The check is made on every run.
    await backfill(null);
    const later = await file('later');
    expect(await deleteStoredObjects(env)).toMatchObject({ held: 'backfill_incomplete' });
    expect(await exists(later)).toBe(true);
  });
});

describe('records of files this Worker stores', () => {
  it('records an upload to /v1/blobs under a source apps/api knows', async () => {
    const env = httpEnv();
    const account = await registerAccount(env);
    const { key } = await mintKey(env, account);
    const body = uniqueId('blob');
    const sha256 = await hex(body);
    const response = await app.request(
      `/v1/blobs/lfs-object/${sha256}`,
      { method: 'PUT', headers: { ...bearer(key), 'content-length': String(body.length) }, body },
      env,
    );
    expect(response.status).toBe(201);
    expect(await all('SELECT ref_key, workspace_id FROM stored_objects WHERE sha256 = ?1', sha256)).toEqual([
      { ref_key: `artifact:gateway-blob:${account.orgId}:${sha256}#${sha256}`, workspace_id: account.orgId },
    ]);
  });

  it('records a commit pack before uploading it, and sends it again if it is gone', async () => {
    const order: string[] = [];
    let present = 0;
    const deps = {
      sandbox: {
        acquire: async () => ({
          runWithInput: async (command: string[]) => ({ exitCode: 0, stderr: '', stdout: command.includes('rev-list') ? `${'b'.repeat(40)} ${'a'.repeat(40)}` : '' }),
          exportPack: async () => new Uint8Array([1, 2, 3]),
          release: async () => undefined,
        }),
      },
      blobs: {
        putBlob: async () => (order.push('put'), true),
        headBlob: async () => (present++ > 0 ? {} : undefined),
      },
      snapshots: { record: async () => 'created' as const },
      record: async (pack: unknown) => void order.push(`record ${(pack as { repoId: string }).repoId}`),
    } as unknown as PatchCommitDeps;
    await commitPatch(deps, { repoId: 'org-1:repo-1', commitHash: 'a'.repeat(40), patch: 'x', label: 't' });
    expect(order).toEqual(['record org-1:repo-1', 'put', 'put']);
  });
});

describe('sign-ups never finished', () => {
  it('clears old ones and old tokens, and only lists unconfirmed accounts', async () => {
    const env = httpEnv();
    const old = Date.now() - 31 * DAY;
    const signup = async (created: number, sent: number) => {
      const id = uniqueId('sgn');
      await run(
        `INSERT INTO pending_signups (id, email, username, first_name, last_name, password_hash, plan, seats, token_hash, expires_at, last_sent_at, created_at)
         VALUES (?1, ?1, ?1, 'A', 'B', 'none', 'pro', 1, ?1, 0, ?3, ?2)`,
        id,
        created,
        sent,
      );
      return id;
    };
    const stale = await signup(old, old);
    const resent = await signup(old, Date.now());

    const unconfirmed = async (age = old) => {
      const account = await registerAccount(env);
      await run('UPDATE users SET email_verified_at = NULL, created_at = ?2 WHERE id = ?1', account.userId, age);
      return account;
    };
    const empty = await unconfirmed();
    const young = await unconfirmed(Date.now() - DAY);
    const rich = await unconfirmed();
    await run("INSERT INTO wallets (id, owner_type, owner_id, balance_micro, updated_at) VALUES (?1, 'org', ?2, 5, 1)", uniqueId('wal'), rich.orgId);
    const owner = await unconfirmed();
    await run(
      "INSERT INTO repositories (id, organization_id, owner_id, name) VALUES (?1, ?2, ?3, ?1)",
      uniqueId('repo'),
      owner.orgId,
      owner.userId,
    );
    const confirmed = await registerAccount(env);
    await run('UPDATE users SET created_at = ?2 WHERE id = ?1', confirmed.userId, old);
    const token = async (expires: number, used: number | null) => {
      const id = uniqueId('art');
      await run('INSERT INTO account_recovery_tokens (id, user_id, token_hash, expires_at, used_at) VALUES (?1, ?2, ?1, ?3, ?4)', id, confirmed.userId, expires, used);
      return id;
    };
    const live = await token(Date.now() + DAY, null);
    await token(Date.now() - 1, null);
    await token(Date.now() + DAY, 5);

    const rows = () => all('SELECT * FROM users WHERE id = ?1', empty.userId);
    const before = await rows();
    const outcome = await clearUnfinishedSignUps(env);
    expect(outcome.count).toBe(3);
    expect(new Map(outcome.accounts.map((account) => [account.id, account.holds]))).toEqual(
      new Map([[empty.userId, false], [rich.userId, true], [owner.userId, true]]),
    );
    expect(await all('SELECT * FROM deletion_jobs')).toEqual([]);
    expect(await rows()).toEqual(before);
    expect((await all<{ id: string }>('SELECT id FROM pending_signups WHERE id IN (?1, ?2)', stale, resent)).map((row) => row.id)).toEqual([resent]);
    expect((await all<{ id: string }>('SELECT id FROM account_recovery_tokens WHERE user_id = ?1', confirmed.userId)).map((row) => row.id)).toEqual([live]);
    expect(young.userId).not.toBe(empty.userId);
    expect(await all('SELECT * FROM deletion_jobs')).toEqual([]);
  });
});
