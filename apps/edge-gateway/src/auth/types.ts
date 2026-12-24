/** Who is calling. Derived only from a verified API key or session, never from the request body or query. */
export interface Principal {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  /** How the caller authenticated. Session-only routes check this. */
  readonly via: 'api-key' | 'session';
  /** Set for API-key callers, so the key can be identified in logs and revoked. */
  readonly keyId?: string | undefined;
  /** Set for a session made by single sign-on, with the organization whose provider made it. */
  readonly sso?: { readonly orgId: string } | undefined;
  /** When the session's person last proved who they are, in seconds. Absent for a key and for an older session. */
  readonly authenticatedAt?: number | undefined;
}

export type Role = 'owner' | 'member';

/**
 * Claims carried inside a dashboard session token. The token is only a pointer: `sid` names a row in `sessions`,
 * and that row decides whether the session is still valid.
 */
export interface SessionClaims {
  /** Session id. Must match an unrevoked, unexpired row in `sessions`. */
  readonly sid: string;
  readonly sub: string;
  readonly org: string;
  readonly role: Role;
  /** Unix seconds. */
  readonly exp: number;
}
