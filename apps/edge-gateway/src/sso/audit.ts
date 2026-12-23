/**
 * Changes to a team's single sign-on, on the organization's signed activity log. The API signs that log, so the gateway
 * only owes it a record: a row in `audit_pending_records`, the columns apps/api's `ActivityAudit.prepare` writes, put
 * in the same batch as the change. The API's sweep signs it. No repository is named. Ids, names and states only: never
 * a secret.
 */

export type SsoAuditKind = 'sso.connection_saved' | 'sso.connection_removed' | 'sso.domain_verified' | 'sso.domain_removed'
  | 'sso.removal_cleared'
  | 'sso.account_unlinked'
  | 'sso.domain_lost';

/**
 * `row` selects the record's `data` and yields no row when there is no change to record. In it `?2` is the
 * organization, and `values` are bound from `?6` on.
 */
export function owedAudit(
  db: D1Database,
  orgId: string,
  kind: SsoAuditKind,
  row: string,
  ...values: readonly (string | number)[]
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_pending_records (id, organization_id, repo_id, kind, source_id, data, waiting, occurred_at, attempted_at)
       SELECT ?1, ?2, '', ?3, ?4, data, 0, ?5, ?5 FROM (${row})`,
    )
    .bind(crypto.randomUUID(), orgId, kind, crypto.randomUUID(), Date.now(), ...values);
}
