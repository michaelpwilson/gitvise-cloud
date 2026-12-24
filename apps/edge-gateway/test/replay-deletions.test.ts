import { describe, expect, it } from 'vitest';
// @ts-expect-error a script, with no types of its own
import { replayDeletions } from '../scripts/replay-deletions-core.mjs';
import { registerAccount } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

/** Deletions run again after a restore brought their subjects back. */

const run = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).run();
const jobs = async () =>
  (await testEnv.D1.prepare('SELECT id, subject_type, subject_id, requested_by, step, attempts, finished_at, updated_at FROM deletion_jobs ORDER BY subject_id').all()).results;
const marker = (jobId: string, subjectType: string, subjectId: string, finishedAt: number) =>
  testEnv.R2.put(`deletions/${jobId}.json`, JSON.stringify({ jobId, subjectType, subjectId, finishedAt }));

describe('replaying deletions', () => {
  it('lists what exists again and changes nothing, then queues it when told to', async () => {
    const env = httpEnv();
    const since = 1_000_000;
    const back = await registerAccount(env);
    const gone = await registerAccount(env);
    const early = await registerAccount(env);
    const queued = await registerAccount(env);
    const finished = await registerAccount(env);
    await run("UPDATE users SET deleted_at = 1 WHERE id = ?1", gone.userId);
    await marker('job-back', 'user', back.userId, since + 1);
    await marker('job-gone', 'user', gone.userId, since + 2);
    await marker('job-early', 'user', early.userId, since - 1);
    await marker('job-queued', 'user', queued.userId, since + 3);
    await run("INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step) VALUES ('job-queued', 'user', ?1, ?1, 'rows')", queued.userId);
    await marker('job-finished', 'user', finished.userId, since + 4);
    await run("INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step, attempts, finished_at) VALUES ('job-finished', 'user', ?1, ?1, 'prove', 3, 5)", finished.userId);
    await marker('job-org', 'organization', back.orgId, since + 5);
    await testEnv.R2.put(`deletions/${uniqueId('bad')}.json`, 'not json');

    const lines: string[] = [];
    const replay = (apply: boolean) =>
      replayDeletions({ db: testEnv.D1, bucket: testEnv.R2, since, apply, log: (line: string) => lines.push(line), now: 10_000_000 });
    const before = await jobs();
    expect(await replay(false)).toEqual({ finishedSince: 5, back: 4, gone: 1, alreadyQueued: 1, queued: 0, unreadable: 1 });
    expect(await jobs()).toEqual(before);
    for (const secret of [back.email, finished.email]) expect(lines.join('\n')).not.toContain(secret);

    expect(await replay(true)).toMatchObject({ queued: 3, alreadyQueued: 1 });
    const after = new Map((await jobs()).map((row) => [row['id'], row]));
    const due = 10_000_000 - 16 * 60 * 1000;
    expect(after.get('job-back')).toMatchObject({ subject_id: back.userId, requested_by: back.userId, step: 'lock', finished_at: null, updated_at: due });
    expect(after.get('job-finished')).toMatchObject({ step: 'lock', attempts: 0, finished_at: null });
    expect(after.get('job-org')).toMatchObject({ subject_type: 'organization', subject_id: back.orgId, requested_by: back.userId });
    expect(after.get('job-queued')).toMatchObject({ step: 'rows' });
    expect(after.has('job-gone')).toBe(false);
    expect(after.has('job-early')).toBe(false);
    // Again: every one of them is queued now.
    expect(await replay(true)).toMatchObject({ queued: 0, alreadyQueued: 4 });
  });
});
