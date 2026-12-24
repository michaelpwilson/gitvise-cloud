/**
 * Removes single sign-ons that never came back, and marks of sessions whose row is gone. A mark is never removed while
 * its session row is there: without it that session would be an unrestricted one. A failure waits for the next sign-in.
 */
export async function pruneSsoRows(db: D1Database): Promise<void> {
  try {
    await db.batch([
      db.prepare('DELETE FROM sso_logins WHERE expires_at <= ?1').bind(Date.now()),
      db.prepare('DELETE FROM sso_sessions WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id = sso_sessions.session_id)'),
    ]);
  } catch (error) {
    console.error(`sso pruning failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
