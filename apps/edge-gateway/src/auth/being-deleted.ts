/**
 * Who is being deleted. While a deletion job exists its subject is locked out, and a deleted row stays as a tombstone
 * (apps/api docs/superpowers/plans/2026-12-24-account-deletion.md, sections 0 and 3).
 */

/** SQL that is true once nothing may act as `id`. `id` is a column name or a placeholder, never anything from a request. */
export const hasDeletionJob = (type: 'user' | 'organization', id: string): string =>
  `EXISTS(SELECT 1 FROM deletion_jobs dj WHERE dj.subject_type = '${type}' AND dj.subject_id = ${id})`;

/** SQL that is true only while `user` is an account that may sign in and act. */
export const isAlive = (user: string): string =>
  `(NOT ${hasDeletionJob('user', user)}
     AND NOT EXISTS(SELECT 1 FROM users du WHERE du.id = ${user} AND du.deleted_at IS NOT NULL))`;
