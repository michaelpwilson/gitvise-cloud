import { PREVIEW_MAX_LIFETIME_MS } from './preview-meter';
import type { PreviewKind } from './preview-link';

/**
 * How many previews may be up at once. The platform's own cap (`max_instances` for PreviewContainer in
 * wrangler.jsonc) is shared by every tenant, so without these one repository could hold all of it.
 */
export const PREVIEWS_PER_REPOSITORY = 2;
export const PREVIEWS_PER_ACCOUNT = 3;

/** A claim lasts as long as a preview can live, plus the longest build. After that it no longer counts. */
const SLOT_LEASE_MS = PREVIEW_MAX_LIFETIME_MS + 15 * 60_000;

export interface PreviewSlotClaim {
  readonly container: string;
  readonly kind: PreviewKind;
  readonly targetId: string;
  readonly repoId: string;
  /** `org:<id>` or `user:<id>`. */
  readonly payerKey: string;
  readonly now: number;
}

/**
 * Claims a place for a preview before its container starts. One statement, so two previews that start together
 * cannot both take the last place. A preview that already holds a place keeps it (a new build of the same preview).
 * Returns false when its repository or its account is already running as many as it may.
 */
export async function claimPreviewSlot(db: D1Database, claim: PreviewSlotClaim): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO preview_slots (container, kind, target_id, repo_id, payer_key, claimed_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE (SELECT count(*) FROM preview_slots WHERE repo_id = ?4 AND expires_at > ?6 AND container <> ?1) < ?8
         AND (SELECT count(*) FROM preview_slots WHERE payer_key = ?5 AND expires_at > ?6 AND container <> ?1) < ?9
       ON CONFLICT (container) DO UPDATE SET
         kind = excluded.kind, target_id = excluded.target_id, repo_id = excluded.repo_id, payer_key = excluded.payer_key,
         claimed_at = excluded.claimed_at, expires_at = excluded.expires_at
       RETURNING container`,
    )
    .bind(
      claim.container,
      claim.kind,
      claim.targetId,
      claim.repoId,
      claim.payerKey,
      claim.now,
      claim.now + SLOT_LEASE_MS,
      PREVIEWS_PER_REPOSITORY,
      PREVIEWS_PER_ACCOUNT,
    )
    .first();
  return row !== null;
}

export async function releasePreviewSlot(db: D1Database, container: string): Promise<void> {
  await db.prepare('DELETE FROM preview_slots WHERE container = ?1').bind(container).run();
}
