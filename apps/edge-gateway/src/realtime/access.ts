/**
 * Who among the people with an open socket has lost their place since it opened. A socket is checked when its ticket
 * is issued, and then stays open, so a removal has to be asked about again. Nothing is answered about a chat or a
 * repository that is not there.
 */

export const NO_LONGER_A_MEMBER = 4403;

const notMember = (org: string) =>
  `NOT EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id = ${org} AND m.user_id = u.value)`;

export async function removedFromChat(db: D1Database, chatId: string, userIds: readonly string[]): Promise<Set<string>> {
  const rows = await db
    .prepare(`SELECT u.value AS user_id FROM json_each(?2) u JOIN chat_sessions s ON s.id = ?1 WHERE ${notMember('s.workspace_id')}`)
    .bind(chatId, JSON.stringify(userIds))
    .all<{ user_id: string }>();
  return new Set(rows.results.map((row) => row.user_id));
}

/**
 * People with no way left into an organization's repository: no membership, no grant, no team. `private` says whether
 * they could still read it as anyone can.
 */
export async function removedFromRepository(
  db: D1Database,
  repoId: string,
  userIds: readonly string[],
): Promise<Map<string, { private: boolean }>> {
  const rows = await db
    .prepare(
      `SELECT u.value AS user_id, r.is_private AS is_private FROM json_each(?2) u JOIN repositories r ON r.id = ?1
        WHERE r.organization_id IS NOT NULL AND ${notMember('r.organization_id')}
          AND NOT EXISTS(SELECT 1 FROM repository_access a WHERE a.repo_id = r.id AND a.user_id = u.value)
          AND NOT EXISTS(SELECT 1 FROM team_members t JOIN repository_teams rt ON rt.team_id = t.team_id
                          WHERE rt.repository_id = r.id AND t.user_id = u.value)`,
    )
    .bind(repoId, JSON.stringify(userIds))
    .all<{ user_id: string; is_private: number }>();
  return new Map(rows.results.map((row) => [row.user_id, { private: row.is_private !== 0 }]));
}

const ORGANIZATION_OF = { chat: ['chat_sessions', 'workspace_id'], repository: ['repositories', 'organization_id'] } as const;

/**
 * For each of these people whose single sign-on session with the chat's or repository's organization has ended: the
 * moment before which a socket of theirs may have been opened by it. Such a socket is closed, and one they are still
 * entitled to opens again on a new ticket.
 *
 * Only an ended (revoked) session counts. A lapsed Team, or a person who now holds something of their own, refuses the
 * session's next request and so any new ticket, but a chat or editor socket already open stays until it closes.
 */
export async function ssoEndedBefore(
  db: D1Database,
  of: keyof typeof ORGANIZATION_OF,
  id: string,
  userIds: readonly string[],
): Promise<Map<string, number>> {
  const [table, column] = ORGANIZATION_OF[of];
  const rows = await db
    .prepare(
      `SELECT s.user_id AS user_id, (max(s.revoked_at) + 1) * 1000 AS before FROM ${table} r
         JOIN sso_sessions x ON x.organization_id = r.${column}
         JOIN sessions s ON s.id = x.session_id
        WHERE r.id = ?1 AND s.revoked_at IS NOT NULL AND s.user_id IN (SELECT value FROM json_each(?2))
        GROUP BY s.user_id`,
    )
    .bind(id, JSON.stringify(userIds))
    .all<{ user_id: string; before: number }>();
  return new Map(rows.results.map((row) => [row.user_id, row.before]));
}
