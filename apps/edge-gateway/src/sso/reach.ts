/** The person's own workspaces (`?1` is the person). */
const PERSONAL = `SELECT m.organization_id FROM organization_members m JOIN organizations o ON o.id = m.organization_id
                   WHERE m.user_id = ?1 AND o.is_personal = 1`;

/**
 * What a person (`?1`) holds outside an organization (`?2`) that its identity provider was never trusted with:
 * repositories of their own, and chats, credit and AI provider keys in their personal workspace. Credit is all bought: the free allowances
 * (CI minutes, storage) are never a balance. The standing channels everybody is given count only once the person has
 * written or put a file in one.
 */
const HELD = {
  // One made in an organization they have since left is no longer theirs to remove or move.
  repositories: `EXISTS(SELECT 1 FROM repositories r WHERE r.owner_id = ?1
            AND (r.organization_id IS NULL OR (r.organization_id <> ?2
              AND EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id = r.organization_id AND m.user_id = ?1))))`,
  keys: `EXISTS(SELECT 1 FROM organization_provider_keys k WHERE k.organization_id IN (${PERSONAL}))`,
  chats: `EXISTS(SELECT 1 FROM chat_sessions c WHERE c.workspace_id IN (${PERSONAL})
            AND (c.channel_kind IS NULL OR c.channel_kind = 'custom_channel'
              OR EXISTS(SELECT 1 FROM chat_messages g WHERE g.chat_id = c.id AND g.sender_type = 'user')
              OR EXISTS(SELECT 1 FROM chat_attachments f WHERE f.chat_id = c.id)))`,
  credit: `(EXISTS(SELECT 1 FROM wallets w WHERE w.owner_type = 'user' AND w.owner_id = ?1 AND w.balance_micro > 0)
         OR EXISTS(SELECT 1 FROM wallets w WHERE w.owner_type = 'org' AND w.owner_id IN (${PERSONAL}) AND w.balance_micro > 0)
         OR EXISTS(SELECT 1 FROM organizations p WHERE p.id IN (${PERSONAL}) AND p.topup_credits_remaining_pence > 0))`,
} as const;

/** One row, one column for each kind of thing held. */
export const HELD_SQL = `SELECT ${HELD.repositories} AS repositories, ${HELD.chats} AS chats, ${HELD.credit} AS credit,
  ${HELD.keys} AS keys`;

const NAMES = {
  repositories: 'repositories outside this organization',
  chats: 'chats in your personal workspace',
  credit: 'credit in your personal workspace',
  keys: 'your own AI provider keys in your personal workspace',
} as const;

/**
 * Whether a person reaches anything outside one organization and their own account: another shared organization's
 * membership, or a grant, direct or through a team, on a repository they do not own that is not this organization's.
 * One organization's identity provider must never be a way to any of those. For a person who connected the sign-in to
 * an account they already had, what they hold of their own counts too (`HELD`). Asked on every request of a single
 * sign-on session, so access or things gained after sign-in end the session at its next use.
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
           OR (EXISTS(SELECT 1 FROM sso_identities i WHERE i.organization_id = ?2 AND i.user_id = ?1 AND i.linked_by = 'self')
               AND (${HELD.repositories} OR ${HELD.chats} OR ${HELD.credit} OR ${HELD.keys})) AS reaches`,
    )
    .bind(userId, orgId)
    .first<{ reaches: number }>();
  return row?.reaches !== 0;
}

/** Whether the person connected this organization's single sign-on to an account they already had. */
export async function linkedByPerson(db: D1Database, userId: string, orgId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2 AND linked_by = 'self'")
    .bind(orgId, userId)
    .first();
  return row !== null;
}

/**
 * What a person holds of their own that keeps their account from being connected to this organization's provider, in
 * words for them. Undefined when there is nothing.
 */
export async function ownsOutside(db: D1Database, userId: string, orgId: string): Promise<string | undefined> {
  const row = await db.prepare(HELD_SQL).bind(userId, orgId).first<Record<keyof typeof NAMES, number>>();
  const held = (Object.keys(NAMES) as (keyof typeof NAMES)[]).filter((kind) => row?.[kind] !== 0).map((kind) => NAMES[kind]);
  return held.length === 0 ? undefined : new Intl.ListFormat('en-GB').format(held);
}
