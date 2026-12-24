import { randomHex } from '../crypto';
import { hasDeletionJob } from './being-deleted';
import type { Role } from './types';

/**
 * Which organization a session or a key may name. Someone removed from a shared organization keeps their account and
 * their personal workspace, and nothing that names the organization.
 */

/**
 * SQL that is true while `user` is in `org`: a member of it, or it is their own personal organization. `org` and `user`
 * are column names or placeholders of the calling query, never anything from a request. Every half is a lookup by key.
 * Nobody is in an organization that is being deleted.
 */
export const isCurrent = (org: string, user: string): string =>
  `(NOT ${hasDeletionJob('organization', org)} AND (EXISTS(SELECT 1 FROM organization_members cm WHERE cm.organization_id = ${org} AND cm.user_id = ${user})
     OR EXISTS(SELECT 1 FROM users hu JOIN organizations ho ON ho.id = hu.org_id
                WHERE hu.id = ${user} AND hu.org_id = ${org} AND ho.is_personal = 1)))`;

export async function personalOrg(db: D1Database, userId: string): Promise<string | undefined> {
  const row = await db
    .prepare(
      `SELECT o.id FROM organization_members m JOIN organizations o ON o.id = m.organization_id
        WHERE m.user_id = ?1 AND m.role = 'owner' AND o.is_personal = 1 ORDER BY o.id LIMIT 1`,
    )
    .bind(userId)
    .first<{ id: string }>();
  return row?.id;
}

/** Makes `to`, which the person owns, their home in place of `from`, which they are no longer in. */
export function moveHome(db: D1Database, userId: string, from: string, to: string): D1PreparedStatement {
  return db
    .prepare("UPDATE users SET org_id = ?3, role = 'owner', updated_at = ?4 WHERE id = ?1 AND org_id = ?2")
    .bind(userId, from, to, Date.now());
}

/**
 * Where a sign-in lands: the account's own organization while the person is in it, else their personal workspace. An
 * account with neither gets a new personal workspace, so that a removal never leaves anybody unable to sign in.
 */
export async function homeOrg(
  db: D1Database,
  user: { readonly id: string; readonly org_id: string; readonly role: string | null },
): Promise<{ orgId: string; role: Role }> {
  const row = await db
    .prepare(`SELECT ${isCurrent('?1', '?2')} AS current`)
    .bind(user.org_id, user.id)
    .first<{ current: number }>();
  if (row?.current === 1) return { orgId: user.org_id, role: user.role === 'owner' ? 'owner' : 'member' };
  const personal = await personalOrg(db, user.id);
  const orgId = personal ?? `org-${randomHex(8)}`;
  const create =
    personal === undefined
      ? [
          db
            .prepare(
              `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
               VALUES (?1, ?2, ?2, 'pro', 1, 'free', 1, 'none', 0)`,
            )
            .bind(orgId, `home-${randomHex(8)}`),
          db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'owner')").bind(orgId, user.id),
        ]
      : [];
  await db.batch([...create, moveHome(db, user.id, user.org_id, orgId)]);
  return { orgId, role: 'owner' };
}
