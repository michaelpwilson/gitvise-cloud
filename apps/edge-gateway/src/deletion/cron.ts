import { CloudflareR2BlobStorageAdapter } from '@galelight/adapter-cloudflare';
import type { BlobKind } from '@galelight/core';
import type { GatewayEnv } from '../env';
import { enqueueJob } from '../queues/api-jobs';
import { isAlive } from '../auth/being-deleted';

/**
 * The quarter-hour work of account deletion (docs/superpowers/plans/2026-12-24-account-deletion.md, sections 3, 4 and
 * 9). apps/api runs the deletion jobs; this wakes the ones that stopped, deletes stored files once that is safe, and
 * clears away sign-ups that were never finished. Logs hold counts and ids, never a name or an address.
 */

/** A job untouched this long has stopped, and is queued again. */
const STALLED_AFTER_MS = 15 * 60 * 1000;
/** After this many failures the job waits for a person. */
const MAX_ATTEMPTS = 20;
const UNFINISHED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
/** Jobs, files and accounts dealt with in one run. The next run takes the rest. */
const BATCH = 50;

export async function requeueDeletionJobs(env: GatewayEnv, now = Date.now()): Promise<number> {
  const stalled = await env.D1.prepare(
    `SELECT id, updated_at FROM deletion_jobs WHERE finished_at IS NULL AND attempts < ?1 AND updated_at <= ?2
      ORDER BY updated_at LIMIT ?3`,
  )
    .bind(MAX_ATTEMPTS, now - STALLED_AFTER_MS, BATCH)
    .all<{ id: string; updated_at: number }>();
  for (const job of stalled.results) {
    await enqueueJob(env, { queue: 'account-deletion', jobName: 'run', jobId: `deletion-${job.id}-${job.updated_at}`, data: { jobId: job.id } });
  }
  return stalled.results.length;
}

export interface StoredDeleteOutcome {
  readonly queued: number;
  readonly deleted: number;
  /** Why nothing may be deleted, when nothing may. */
  readonly held?: 'switched_off' | 'backfill_incomplete';
}

/**
 * Deletes the stored files that nothing refers to. Both of these are asked on every run, and either alone holds
 * everything back: the switch, and the backfill having recorded every older file with no gap. Until then the queue
 * only fills.
 */
export async function deleteStoredObjects(env: GatewayEnv, now = Date.now()): Promise<StoredDeleteOutcome> {
  const count = await env.D1.prepare('SELECT COUNT(*) AS n FROM blob_deletes').first<{ n: number }>();
  const queued = count?.n ?? 0;
  if (env.STORED_OBJECT_DELETE !== 'on') return { queued, deleted: 0, held: 'switched_off' };
  const complete = await env.D1.prepare("SELECT 1 FROM storage_backfill WHERE kind = 'complete' AND finished_at IS NOT NULL AND gaps = 0").first();
  if (complete === null) return { queued, deleted: 0, held: 'backfill_incomplete' };

  const blobs = new CloudflareR2BlobStorageAdapter(env.R2);
  const due = await env.D1.prepare('SELECT kind, sha256, not_before FROM blob_deletes WHERE not_before <= ?1 ORDER BY not_before LIMIT ?2')
    .bind(now, BATCH)
    .all<{ kind: string; sha256: string; not_before: number }>();
  let deleted = 0;
  for (const file of due.results) {
    // Asked per file, just before it goes: a writer records its row before it uploads.
    const named = await env.D1.prepare(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM stored_objects WHERE sha256 = ?1 AND kind = ?2)
                   OR EXISTS(SELECT 1 FROM commit_snapshots WHERE blob_sha256 = ?1)`,
    )
      .bind(file.sha256, file.kind)
      .first();
    if (named === null) {
      try {
        await blobs.deleteBlob({ kind: file.kind as BlobKind, sha256: file.sha256 });
        deleted += 1;
      } catch (error) {
        // It stays queued, and the rest go on.
        console.error(`a stored file was not deleted: ${error instanceof Error ? error.name : 'unknown error'}`);
        continue;
      }
    }
    // A file that is named is dropped from the queue: whatever releases it queues it again.
    await env.D1.prepare('DELETE FROM blob_deletes WHERE kind = ?1 AND sha256 = ?2 AND not_before = ?3')
      .bind(file.kind, file.sha256, file.not_before)
      .run();
  }
  return { queued, deleted };
}

/**
 * True of an account that must not be removed by the timer: it owns a repository, holds money, or belongs to an
 * organization other than its own workspace. An operator looks at those.
 */
const KEPT_FOR_THE_OPERATOR = `(
  EXISTS(SELECT 1 FROM repositories r WHERE r.owner_id = u.id OR r.organization_id = u.org_id)
  OR EXISTS(SELECT 1 FROM wallets w WHERE w.owner_id IN (u.id, u.org_id) AND w.balance_micro <> 0)
  OR EXISTS(SELECT 1 FROM credit_orders c WHERE c.user_id = u.id OR c.org_id = u.org_id)
  OR EXISTS(SELECT 1 FROM team_subscriptions t WHERE t.org_id = u.org_id)
  OR EXISTS(SELECT 1 FROM organization_members m JOIN organizations o ON o.id = m.organization_id
             WHERE m.user_id = u.id AND o.is_personal = 0)
)`;

export async function clearUnfinishedSignUps(env: GatewayEnv, now = Date.now()): Promise<{ removing: number; kept: string[] }> {
  const db = env.D1;
  const before = now - UNFINISHED_AFTER_MS;
  await db.batch([
    db.prepare('DELETE FROM pending_signups WHERE created_at < ?1 AND last_sent_at < ?1').bind(before),
    db.prepare('DELETE FROM account_recovery_tokens WHERE used_at IS NOT NULL OR expires_at <= ?1').bind(now),
  ]);
  // Sign-up now creates an account only once its address is confirmed; these are from before that.
  const unconfirmed = `u.email_verified_at IS NULL AND u.is_bot = 0 AND u.created_at < ?1 AND ${isAlive('u.id')}`;
  const [removing, kept] = await Promise.all([
    db
      .prepare(
        `INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step, created_at, updated_at)
         SELECT 'unconfirmed-' || u.id, 'user', u.id, u.id, 'lock', ?2, ?2 FROM users u
          WHERE ${unconfirmed} AND NOT ${KEPT_FOR_THE_OPERATOR} LIMIT ?3
         ON CONFLICT DO NOTHING`,
      )
      .bind(before, now, BATCH)
      .run(),
    db.prepare(`SELECT u.id FROM users u WHERE ${unconfirmed} AND ${KEPT_FOR_THE_OPERATOR} LIMIT ?2`).bind(before, BATCH).all<{ id: string }>(),
  ]);
  return { removing: removing.meta.changes, kept: kept.results.map((row) => row.id) };
}

/** Everything above, each part on its own so that one failing does not stop the others. */
export async function runDeletionUpkeep(env: GatewayEnv): Promise<void> {
  const part = async (name: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      console.error(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  await part('sign-up clearing', async () => {
    const { removing, kept } = await clearUnfinishedSignUps(env);
    if (removing > 0 || kept.length > 0) console.log(JSON.stringify({ event: 'deletion.unconfirmed', removing, kept }));
  });
  // After the clearing, so that a job it made is picked up once it has stood for a quarter hour.
  await part('deletion job re-queue', async () => {
    const jobs = await requeueDeletionJobs(env);
    if (jobs > 0) console.log(JSON.stringify({ event: 'deletion.requeued', jobs }));
  });
  await part('stored file deletion', async () => {
    const outcome = await deleteStoredObjects(env);
    if (outcome.queued > 0) console.log(JSON.stringify({ event: 'deletion.stored_files', ...outcome }));
  });
}
