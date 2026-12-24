/**
 * Anyone can make an account for an address that is not theirs. The first code read in that address's inbox confirms
 * it, and nothing made before may open the account or act for it afterwards: sessions, the old password, passkeys,
 * keys, tokens, SSH keys, webhooks and single sign-on links go. Each statement does nothing for an address already
 * confirmed, and a mark of a removal by a provider stays.
 */
export function confirmAddress(db: D1Database, userId: string, now: number): D1PreparedStatement[] {
  const unconfirmed = 'EXISTS (SELECT 1 FROM users WHERE id = ?1 AND email_verified_at IS NULL)';
  return [
    db.prepare(`UPDATE sessions SET revoked_at = unixepoch() WHERE user_id = ?1 AND revoked_at IS NULL AND ${unconfirmed}`).bind(userId),
    db.prepare(`UPDATE api_keys SET revoked_at = unixepoch() WHERE user_id = ?1 AND revoked_at IS NULL AND ${unconfirmed}`).bind(userId),
    db
      .prepare(`UPDATE personal_access_tokens SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL AND ${unconfirmed}`)
      .bind(userId, now),
    db.prepare(`DELETE FROM ssh_keys WHERE user_id = ?1 AND ${unconfirmed}`).bind(userId),
    db.prepare(`DELETE FROM user_webhooks WHERE user_id = ?1 AND ${unconfirmed}`).bind(userId),
    db.prepare(`DELETE FROM sso_identities WHERE user_id = ?1 AND removed_at IS NULL AND ${unconfirmed}`).bind(userId),
    // Last: it is what the statements above read. The password goes too, so no older build of this gateway takes it.
    db
      .prepare(
        `UPDATE users SET password_hash = NULL, webauthn_credentials = '[]', public_key = NULL, email_verified_at = ?2,
                          updated_at = ?2
          WHERE id = ?1 AND email_verified_at IS NULL`,
      )
      .bind(userId, now),
  ];
}
