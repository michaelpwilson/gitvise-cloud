/**
 * What refers to the files this Worker puts in the store. The rule apps/api holds, and this holds with it: a row may
 * be left over and may never be missing, so it is written before the file is uploaded, and a row that cannot be
 * written stops the upload (docs/superpowers/plans/2026-12-24-account-deletion.md, section 4).
 */

/** The names of apps/api's sources: its backfill takes a row under any other name for a writer it does not know. */
export interface StoredFile {
  readonly source: 'commit-pack' | 'artifact';
  readonly name: string;
  readonly kind: string;
  readonly sha256: string;
  readonly repoId?: string | undefined;
  readonly workspaceId?: string | undefined;
}

export async function recordStoredFile(db: D1Database, file: StoredFile): Promise<void> {
  await db
    .prepare(
      `INSERT INTO stored_objects (ref_key, kind, sha256, repo_id, workspace_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (ref_key) DO UPDATE SET created_at = excluded.created_at`,
    )
    .bind(`${file.source}:${file.name}#${file.sha256}`, file.kind, file.sha256, file.repoId ?? null, file.workspaceId ?? null, Date.now())
    .run();
}
