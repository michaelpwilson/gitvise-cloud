/**
 * Whether a person reaches anything outside one organization and their own account: another shared organization's
 * membership, or a grant, direct or through a team, on a repository they do not own that is not this organization's.
 * One organization's identity provider must never be a way to any of those. For a person who connected the sign-in to
 * an account they already had, their own repositories outside the organization count too: the provider was never
 * trusted with those. Asked on every request of a single sign-on
 * session, so access gained after sign-in ends the session at its next use.
 */
export async function inOtherSharedOrg(db: D1Database, userId: string, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM organization_members m JOIN organizations o ON o.id = m.organization_id
                      WHERE m.user_id = ?1 AND o.id <> ?2 AND o.is_personal = 0)
           OR EXISTS(SELECT 1 FROM repository_access a JOIN repositories r ON r.id = a.repo_id
                      WHERE a.user_id = ?1 AND r.owner_id <> ?1 AND (r.organization_id IS NULL OR r.organization_id <> ?2))
           OR EXISTS(SELECT 1 FROM team_members t JOIN repository_teams rt ON rt.team_id = t.team_id
                      JOIN repositories r ON r.id = rt.repository_id
                      WHERE t.user_id = ?1 AND r.owner_id <> ?1 AND (r.organization_id IS NULL OR r.organization_id <> ?2))
           OR EXISTS(SELECT 1 FROM sso_identities i JOIN repositories r ON r.owner_id = i.user_id
                      WHERE i.organization_id = ?2 AND i.user_id = ?1 AND i.linked_by = 'self'
                        AND (r.organization_id IS NULL OR r.organization_id <> ?2)) AS reaches`,
    )
    .bind(userId, orgId)
    .first<{ reaches: number }>();
  return row?.reaches !== 0;
}

/** Whether a person owns a repository that is not this organization's: asked before they may connect its provider. */
export async function ownsOutside(db: D1Database, userId: string, orgId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 FROM repositories WHERE owner_id = ?1 AND (organization_id IS NULL OR organization_id <> ?2) LIMIT 1')
    .bind(userId, orgId)
    .first();
  return row !== null;
}
