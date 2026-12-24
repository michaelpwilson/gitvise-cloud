/**
 * The part of scripts/replay-deletions.mjs that reads and writes. It takes the database and the bucket as it is given
 * them, so the tests run it against local ones.
 */

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TABLE = { user: 'users', organization: 'organizations' };
/** Older than the timer's quarter hour, so that its next run takes the job. */
const ALREADY_STALLED_MS = 16 * 60 * 1000;

/** The markers of deletions finished after `since`, oldest first. */
async function markersSince(bucket, since) {
  const found = [];
  let unreadable = 0;
  let cursor;
  do {
    const page = await bucket.list({ prefix: 'deletions/', cursor });
    for (const { key } of page.objects) {
      const marker = await (await bucket.get(key))?.json().catch(() => undefined);
      const { jobId, subjectType, subjectId, finishedAt } = marker ?? {};
      if (!ID.test(jobId ?? '') || !ID.test(subjectId ?? '') || !(subjectType in TABLE) || typeof finishedAt !== 'number') unreadable += 1;
      else if (finishedAt > since) found.push({ jobId, subjectType, subjectId, finishedAt });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return { found: found.sort((a, b) => a.finishedAt - b.finishedAt), unreadable };
}

async function putBack(db, marker, now) {
  const { jobId, subjectType, subjectId } = marker;
  // An organization's deletion was asked for by its owner, who is its one member.
  const owner =
    subjectType === 'organization'
      ? await db
          .prepare("SELECT user_id FROM organization_members WHERE organization_id = ?1 AND role = 'owner' ORDER BY user_id LIMIT 1")
          .bind(subjectId)
          .first()
      : null;
  const at = now - ALREADY_STALLED_MS;
  await db
    .prepare(
      `INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 'lock', ?5, ?5)
       ON CONFLICT (subject_type, subject_id) DO UPDATE
          SET step = 'lock', attempts = 0, last_error = NULL, finished_at = NULL, updated_at = excluded.updated_at`,
    )
    .bind(jobId, subjectType, subjectId, owner?.user_id ?? subjectId, at)
    .run();
}

export async function replayDeletions({ db, bucket, since, apply, log, now = Date.now() }) {
  const { found, unreadable } = await markersSince(bucket, since);
  const counts = { finishedSince: found.length, back: 0, gone: 0, alreadyQueued: 0, queued: 0, unreadable };
  for (const marker of found) {
    const { subjectType, subjectId } = marker;
    const alive = await db.prepare(`SELECT 1 AS one FROM ${TABLE[subjectType]} WHERE id = ?1 AND deleted_at IS NULL`).bind(subjectId).first();
    if (alive === null) {
      counts.gone += 1;
      continue;
    }
    counts.back += 1;
    const job = await db
      .prepare('SELECT finished_at FROM deletion_jobs WHERE subject_type = ?1 AND subject_id = ?2')
      .bind(subjectType, subjectId)
      .first();
    // A job that the restore left unfinished runs on its own.
    if (job !== null && job.finished_at === null) {
      counts.alreadyQueued += 1;
      log(`${subjectType} ${subjectId}: exists again, its deletion is already queued`);
      continue;
    }
    if (apply) {
      await putBack(db, marker, now);
      counts.queued += 1;
    }
    log(`${subjectType} ${subjectId}: exists again${apply ? ', deletion queued' : ''}`);
  }
  log(JSON.stringify(counts));
  if (!apply && counts.back > counts.alreadyQueued) log('Nothing was changed. Add --apply to queue these deletions.');
  return counts;
}
