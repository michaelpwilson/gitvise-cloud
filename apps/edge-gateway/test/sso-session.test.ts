import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { AppEnv } from '../src/app-env';
import { sessionIdFromCookie } from '../src/auth/principal';
import { startSession } from '../src/auth/session-issue';
import type { GatewayEnv } from '../src/env';
import { hashRecoveryToken } from '../src/routes/recovery';
import { SSO_PERMITTED, SSO_RESTRICTED } from '../src/sso/restricted-routes';
import { httpEnv, TEST_SECRETS, testEnv } from './support/bindings';
import { registerAccount, sessionCookie, TEST_PASSWORD, type Account } from './support/auth';

/** A session made by single sign-on can sign in and work, and cannot make anything that outlives it. */

const WEB = 'https://web.example.test';

/** Stands in for the apps/api container and records what reached it. */
const forwarded: string[] = [];
const env: GatewayEnv = httpEnv({
  PUBLIC_APP_URL: WEB,
  GitViseApiContainer: {
    getByName: () => ({
      fetch: async (request: Request) => {
        forwarded.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response('{}', { status: 201 });
      },
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'],
});

const DB = testEnv.D1;
const hex = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const run = (sql: string, ...values: unknown[]) => DB.prepare(sql).bind(...values).run();
const one = <T>(sql: string, ...values: unknown[]) => DB.prepare(sql).bind(...values).first<T>();

function send(account: { cookie: string }, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json', cookie: account.cookie },
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body ?? {}) }),
      },
      env,
    ),
  );
}

const me = async (account: { cookie: string }) => (await send(account, 'GET', '/api/auth/me')).status;

async function organization(): Promise<string> {
  const orgId = `org-${hex()}`;
  await run(
    `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
     VALUES (?1, ?1, ?1, 'pro', 0, 'business', 50, 'none', 0)`,
    orgId,
  );
  return orgId;
}

const addTo = (orgId: string, userId: string, role = 'member') =>
  run('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, ?3)', orgId, userId, role);

/** A shared organization with an enabled connection. */
async function connected(): Promise<string> {
  const orgId = await organization();
  await run(
    `INSERT INTO sso_connections (organization_id, id, issuer, client_id, client_secret_sealed, enabled, updated_by, updated_at)
     VALUES (?1, ?2, 'https://idp.example.com', 'client', 'sealed', 1, 'someone', 1)`,
    orgId,
    `con-${hex()}`,
  );
  return orgId;
}

async function signIn(email: string): Promise<string> {
  const response = await app.request(
    '/api/auth/login',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: TEST_PASSWORD }) },
    env,
  );
  expect(response.status).toBe(200);
  return sessionCookie(response);
}

/** Signs in with a password, then marks that session as made by the organization's connection. */
async function ssoSession(of: GatewayEnv, userId: string, orgId: string): Promise<{ cookie: string; sessionId: string }> {
  const { email } = (await one<{ email: string }>('SELECT email FROM users WHERE id = ?1', userId))!;
  const cookie = await signIn(email);
  const sessionId = (await sessionIdFromCookie(of, cookie.slice('gv_session='.length)))!;
  await run(
    `INSERT INTO sso_sessions (session_id, organization_id, connection_id)
     SELECT ?1, organization_id, id FROM sso_connections WHERE organization_id = ?2`,
    sessionId,
    orgId,
  );
  return { cookie, sessionId };
}

interface World {
  readonly orgId: string;
  readonly account: Account;
  readonly sso: { cookie: string; sessionId: string };
}

/** A member of a connected organization, signed in by password (`account`) and by single sign-on (`sso`). */
async function world(role = 'member'): Promise<World> {
  const account = await registerAccount(env);
  const orgId = await connected();
  await addTo(orgId, account.userId, role);
  return { orgId, account, sso: await ssoSession(env, account.userId, orgId) };
}

/** A path as listed, made concrete. */
const concrete = (path: string) => path.replace('/**', '').replaceAll('{}', 'x');
const code = async (response: Response) => ((await response.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;

describe('what a single sign-on session may not change', () => {
  it.each(SSO_RESTRICTED)('refuses a write to $path in an SSO session, and allows it in a password session', async ({ path }) => {
    const { account, sso } = await world();
    const paths = path.endsWith('/**') ? [concrete(path), `${concrete(path)}/more`] : [concrete(path)];
    for (const target of paths) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const refused = await send(sso, method, target);
        expect([method, target, refused.status, await code(refused)]).toEqual([method, target, 403, 'SSO_SESSION']);
        expect(await code(await send(account, method, target))).not.toBe('SSO_SESSION');
      }
    }
  });

  it.each([
    '/api/v1/user/%74okens',
    '/api//v1/user/tokens',
    '/api/v1/user/tokens/',
    '/API/V1/user/tokens',
    '/api/v1/user/tokens;x',
    '/%61pi/keys',
    '/api/v1/repositories/a%2Fb/access',
    '/api/v1/repositories/a;b/access',
  ])('refuses %s', async (path) => {
    const { sso } = await world();
    forwarded.length = 0;
    const response = await send(sso, 'POST', path);
    expect([response.status, await code(response)]).toEqual([403, 'SSO_SESSION']);
    expect(forwarded).toEqual([]);
  });

  it('refuses a path that does not decode', async () => {
    const { sso } = await world();
    forwarded.length = 0;
    expect((await send(sso, 'POST', '/api/v1/%zz')).status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  it('lets an SSO session work, read and sign out', async () => {
    const { sso } = await world();
    forwarded.length = 0;
    expect(await me(sso)).toBe(200);
    expect((await send(sso, 'GET', '/api/keys')).status).toBe(200);
    expect((await send(sso, 'GET', '/api/v1/user/tokens')).status).toBe(201);
    expect((await send(sso, 'POST', '/api/v1/repositories/r1/issues')).status).toBe(201);
    expect(forwarded).toEqual(['GET /api/v1/user/tokens', 'POST /api/v1/repositories/r1/issues']);
    expect((await send(sso, 'POST', '/api/auth/logout')).status).toBe(204);
    expect(await me(sso)).toBe(401);
  });

  it('lists every route that could make something lasting', () => {
    const GROUPS = /^\/api\/(v1\/)?(auth|user|push|keys|sso)(\/|$)|token|key|credential|passkey|password|secret|hook|access|transfer|members|bots|mcp-servers|oauth|grant|mfa|two-factor|organizations$/;
    const writes = [...apiWrites(testEnv.TEST_OPENAPI), ...gatewayWrites()].filter((path) => GROUPS.test(path));
    const listed = [...SSO_RESTRICTED, ...SSO_PERMITTED].map((entry) => entry.path);
    expect(writes.filter((path) => !listed.some((entry) => covers(entry, path)))).toEqual([]);
    // Removing a member is added to apps/api beside this list, and is restricted before it exists.
    const coming = ['/api/v1/organizations/{}/members/{}'];
    expect(listed.filter((entry) => !coming.includes(entry) && !writes.some((path) => covers(entry, path)))).toEqual([]);
    expect(SSO_PERMITTED.filter((entry) => entry.reason.length < 10)).toEqual([]);
  });
});

const WRITES = ['post', 'put', 'patch', 'delete'];

function apiWrites(spec: { paths: Record<string, Record<string, unknown>> }): string[] {
  return Object.entries(spec.paths)
    .filter(([, operations]) => Object.keys(operations).some((method) => WRITES.includes(method)))
    .map(([path]) => path.replace(/\{[^}]*\}/g, '{}'));
}

/** The gateway's own writes. An `ALL` route ending in `*` is a middleware or a catch-all, not a route of its own. */
function gatewayWrites(): string[] {
  return app.routes
    .filter(({ method, path }) => WRITES.includes(method.toLowerCase()) || (method === 'ALL' && !path.endsWith('*')))
    .map(({ path }) => path.replace(/:[^/]+/g, '{}'));
}

function covers(entry: string, path: string): boolean {
  const wanted = entry.split('/');
  const found = path.split('/');
  if (wanted.at(-1) === '**') {
    wanted.pop();
    found.length = Math.min(found.length, wanted.length);
  }
  return wanted.length === found.length && wanted.every((part, i) => part === '{}' || part === found[i]);
}

const repository = async (ownerId: string, orgId: string | null): Promise<string> => {
  const repoId = `repo-${hex()}`;
  await run('INSERT INTO repositories (id, owner_id, organization_id, name) VALUES (?1, ?2, ?3, ?1)', repoId, ownerId, orgId);
  return repoId;
};

const grant = (userId: string, repoId: string) =>
  run("INSERT INTO repository_access (user_id, repo_id, role) VALUES (?1, ?2, 'write')", userId, repoId);

const ENDS: Record<string, (w: World) => Promise<unknown>> = {
  'membership removed': ({ orgId, account }) =>
    run('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2', orgId, account.userId),
  'connection deleted': ({ orgId }) => run('DELETE FROM sso_connections WHERE organization_id = ?1', orgId),
  'connection disabled': ({ orgId }) => run('UPDATE sso_connections SET enabled = 0 WHERE organization_id = ?1', orgId),
  'issuer changed': ({ orgId }) =>
    run("UPDATE sso_connections SET id = ?2, issuer = 'https://other.example.com' WHERE organization_id = ?1", orgId, `con-${hex()}`),
  'organization deleted': ({ orgId }) => run('DELETE FROM organizations WHERE id = ?1', orgId),
  'membership of a second shared organization': async ({ account }) => addTo(await organization(), account.userId),
  'a direct grant on an outside repository': async ({ account }) => {
    const other = await registerAccount(env);
    await grant(account.userId, await repository(other.userId, null));
  },
  'a team grant on an outside repository': async ({ account }) => {
    const other = await registerAccount(env);
    const otherOrg = await organization();
    const teamId = `team-${hex()}`;
    await run('INSERT INTO teams (id, organization_id, name, slug) VALUES (?1, ?2, ?1, ?1)', teamId, otherOrg);
    await run('INSERT INTO team_members (team_id, user_id) VALUES (?1, ?2)', teamId, account.userId);
    const repoId = await repository(other.userId, otherOrg);
    await run("INSERT INTO repository_teams (repository_id, team_id, permission) VALUES (?1, ?2, 'write')", repoId, teamId);
  },
};

describe('how long a single sign-on session lasts', () => {
  it.each(Object.keys(ENDS))('ends an SSO session at once on %s', async (name) => {
    const made = await world();
    expect(await me(made.sso)).toBe(200);
    await ENDS[name]!(made);
    expect(await me(made.sso)).toBe(401);
  });

  it('keeps the session for a grant on a repository they own or one inside the organization', async () => {
    const made = await world();
    const other = await registerAccount(env);
    await grant(made.account.userId, await repository(made.account.userId, null));
    await grant(made.account.userId, await repository(other.userId, made.orgId));
    expect(await me(made.sso)).toBe(200);
  });

  it('leaves a password session alone in all of those', async () => {
    for (const change of Object.values(ENDS)) {
      const made = await world();
      await change(made);
      expect(await me(made.account)).toBe(200);
    }
  });
});

const revokedAt = async (sessionId: string) =>
  (await one<{ revoked_at: number | null }>('SELECT revoked_at FROM sessions WHERE id = ?1', sessionId))!.revoked_at;

const count = async (sql: string, ...values: unknown[]) => (await one<{ n: number }>(sql, ...values))!.n;

const login = (orgId: string, expiresAt = Date.now() + 60_000) =>
  run(
    `INSERT INTO sso_logins (state_hash, organization_id, connection_id, verifier, nonce, return_to, expires_at)
     VALUES (?1, ?2, 'c', 'v', 'n', '/', ?3)`,
    `state-${hex()}`,
    orgId,
    expiresAt,
  );

const logins = (orgId: string) => count('SELECT COUNT(*) AS n FROM sso_logins WHERE organization_id = ?1', orgId);
const marked = (sessionId: string) => count('SELECT COUNT(*) AS n FROM sso_sessions WHERE session_id = ?1', sessionId);

const identity = (orgId: string, userId: string, linkedBy: 'jit' | 'self', removedAt: number | null = null, issuer = 'https://idp.example.com') =>
  run(
    `INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, removed_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)`,
    orgId,
    issuer,
    `sub-${hex()}`,
    userId,
    linkedBy,
    removedAt,
  );

const identities = (orgId: string, userId: string) =>
  count('SELECT COUNT(*) AS n FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2', orgId, userId);

describe('a single sign-on session made with startSession', () => {
  it('writes the session and what goes with it in one batch', async () => {
    const account = await registerAccount(env);
    const before = await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?1', account.userId);
    const start = (statement: (sessionId: string) => D1PreparedStatement) => {
      const probe = new Hono<AppEnv>().get('/', async (c) => {
        await startSession(c, TEST_SECRETS.SESSION_SECRET, { userId: account.userId, orgId: account.orgId, role: 'owner' }, (sessionId) => [
          statement(sessionId),
        ]);
        return c.body(null, 204);
      });
      return Promise.resolve(probe.request('/', {}, env));
    };

    const failed = await start(() => DB.prepare('INSERT INTO sso_sessions (session_id) VALUES (NULL)'));
    expect(failed.status).toBe(500);
    expect(failed.headers.get('set-cookie')).toBeNull();
    expect(await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?1', account.userId)).toBe(before);

    const made = await start((sessionId) =>
      DB.prepare("INSERT INTO sso_sessions (session_id, organization_id, connection_id) VALUES (?1, 'o', 'c')").bind(sessionId),
    );
    const sessionId = (await sessionIdFromCookie(env, sessionCookie(made).slice('gv_session='.length)))!;
    expect(await marked(sessionId)).toBe(1);
  });
});

describe('account recovery', () => {
  it('deletes jit identities, and no other, when it is redeemed', async () => {
    const account = await registerAccount(env);
    const [jit, self, removed] = [await organization(), await organization(), await organization()];
    await identity(jit, account.userId, 'jit');
    await identity(self, account.userId, 'self');
    await identity(removed, account.userId, 'jit', Date.now());
    const token = 'a'.repeat(43);
    await run(
      'INSERT INTO account_recovery_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, 1)',
      `rcv-${hex()}`,
      account.userId,
      await hashRecoveryToken(token),
      Date.now() + 60_000,
    );
    const response = await send({ cookie: '' }, 'POST', '/api/auth/recovery/redeem', { token, password: TEST_PASSWORD });
    expect(response.status).toBe(200);
    expect([await identities(jit, account.userId), await identities(self, account.userId), await identities(removed, account.userId)]).toEqual([
      0, 1, 1,
    ]);
  });
});

describe('disconnecting your own single sign-on', () => {
  const link = (orgId: string) => `/api/sso/orgs/${orgId}/link`;

  it('takes the identity away and ends the sessions it made', async () => {
    const { orgId, account, sso } = await world();
    await identity(orgId, account.userId, 'self');
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(204);
    expect(await identities(orgId, account.userId)).toBe(0);
    expect(await me(sso)).toBe(401);
    expect(await me(account)).toBe(200);
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(404);
  });

  it('refuses disconnect for an account with no password or passkey', async () => {
    const { orgId, account } = await world();
    await identity(orgId, account.userId, 'jit');
    await run('UPDATE users SET password_hash = NULL WHERE id = ?1', account.userId);
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(409);
    expect(await identities(orgId, account.userId)).toBe(1);
    await run(`UPDATE users SET webauthn_credentials = '[{"id":"p"}]' WHERE id = ?1`, account.userId);
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(204);
  });

  it('never clears a removal', async () => {
    const { orgId, account } = await world();
    await identity(orgId, account.userId, 'jit', Date.now());
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(404);
    expect(await identities(orgId, account.userId)).toBe(1);
  });
});

describe('clearing a removed person', () => {
  it('lets only an owner clear a removed person, whatever issuer the removal names', async () => {
    const { orgId, account: member } = await world();
    const owner = await registerAccount(env);
    await addTo(orgId, owner.userId, 'owner');
    const gone = await registerAccount(env);
    await identity(orgId, gone.userId, 'jit', Date.now(), 'https://an-old-issuer.example.com');
    const path = `/api/sso/orgs/${orgId}/removed/${gone.userId}`;
    expect((await send(member, 'DELETE', path)).status).toBe(403);
    expect(await identities(orgId, gone.userId)).toBe(1);
    expect((await send(owner, 'DELETE', path)).status).toBe(204);
    expect(await identities(orgId, gone.userId)).toBe(0);
    expect((await send(owner, 'DELETE', path)).status).toBe(404);
    await identity(orgId, gone.userId, 'self');
    expect((await send(owner, 'DELETE', path)).status).toBe(404);
  });
});

describe('a connection that is turned off, removed or moved', () => {
  const connection = (orgId: string) => `/api/sso/orgs/${orgId}/connection`;

  async function owned() {
    const made = await world('owner');
    await login(made.orgId);
    return made;
  }

  it('revokes its sessions and drops its sign-ins when it is deleted, and keeps the marks', async () => {
    const { orgId, account, sso } = await owned();
    expect((await send(account, 'DELETE', connection(orgId))).status).toBe(204);
    expect(await revokedAt(sso.sessionId)).not.toBeNull();
    expect(await revokedAt((await sessionIdFromCookie(env, account.cookie.slice('gv_session='.length)))!)).toBeNull();
    expect([await logins(orgId), await marked(sso.sessionId)]).toEqual([0, 1]);
  });

  it('prunes, at a password sign-in, finished sign-ins and marks whose session is gone', async () => {
    const { orgId, account, sso } = await owned();
    await login(orgId, Date.now() - 1);
    const gone = await ssoSession(env, account.userId, orgId);
    await run('DELETE FROM sessions WHERE id = ?1', gone.sessionId);
    await signIn(account.email);
    expect([await logins(orgId), await marked(gone.sessionId), await marked(sso.sessionId)]).toEqual([1, 0, 1]);
  });
});
