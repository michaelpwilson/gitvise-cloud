import { runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { AppEnv } from '../src/app-env';
import { sessionIdFromCookie } from '../src/auth/principal';
import { startSession } from '../src/auth/session-issue';
import type { GatewayEnv } from '../src/env';
import { SSO_ALLOWED, SSO_REFUSED, type SsoRoute } from '../src/sso/restricted-routes';
import { HELD_SQL } from '../src/sso/reach';
import { syncStep1Frame } from '../src/collab/frames';
import { removedFromChat, ssoEndedBefore } from '../src/realtime/access';
import { httpEnv, TEST_SECRETS, testEnv } from './support/bindings';
import { registerAccount, sessionCookie, sessionFor, signInByCode, type Account } from './support/auth';

/** A session made by single sign-on can sign in and work, and cannot make anything that outlives it. */

const WEB = 'https://web.example.test';

/** Stands in for the apps/api container and records what reached it. */
const forwarded: string[] = [];
const bodies: string[] = [];
const headersSeen: Headers[] = [];
const env: GatewayEnv = httpEnv({
  PUBLIC_APP_URL: WEB,
  GitViseApiContainer: {
    getByName: () => ({
      fetch: async (request: Request) => {
        forwarded.push(`${request.method} ${new URL(request.url).pathname}`);
        headersSeen.push(request.headers);
        bodies.push(await request.text());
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
  await run(
    `INSERT INTO team_subscriptions (org_id, stripe_subscription_id, status, seats, event_created, created_at, updated_at)
     VALUES (?1, ?2, 'active', 5, 1, 1, 1)`,
    orgId,
    `sub_${orgId}`,
  );
  return orgId;
}

/** A second session, marked as made by the organization's connection. */
async function ssoSession(of: GatewayEnv, userId: string, orgId: string): Promise<{ cookie: string; sessionId: string }> {
  const cookie = await sessionFor(of, userId);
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

/** A member of a connected organization, signed in as usual (`account`) and by single sign-on (`sso`). */
async function world(role = 'member'): Promise<World> {
  const account = await registerAccount(env);
  const orgId = await connected();
  await addTo(orgId, account.userId, role);
  return { orgId, account, sso: await ssoSession(env, account.userId, orgId) };
}

/** A path as listed, made concrete. */
const concrete = (path: string) => path.replace('/**', '/x').replaceAll('{}', 'x');
/** Decided here before apps/api's openapi.json lists them. */
const COMING = ['POST /api/v1/account/deletion', 'POST /api/v1/organizations/{}/deletion', 'GET /api/v1/account/export', 'GET /api/v1/account/deletion', 'GET /api/v1/organizations/{}/deletion', 'POST /api/v1/auth/sessions/end-others', 'DELETE /api/v1/auth/passkeys/{}', 'DELETE /api/v1/organizations/{}/members/{}', 'POST /api/v1/platform/transferred-repositories/{}/repair', 'POST /api/v1/repositories/{}/pulls/{}/checks/start'];
const named = (route: { method: string; path: string }) => `${route.method} ${route.path}`;
/** A repository write that carries a setting is judged by its body too. */
const bodyFor = (path: string) => (path.endsWith('/visibility') ? { visibility: 'private' } : {});
const code = async (response: Response) => ((await response.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;

describe('what a single sign-on session may not change', () => {
  it.each(SSO_REFUSED.filter((route) => route.method !== '*'))(
    'refuses $method $path in an SSO session, and not in an ordinary session',
    async ({ method, path }) => {
      const { account, sso } = await world();
      const refused = await send(sso, method, concrete(path));
      expect([refused.status, await code(refused)]).toEqual([403, 'SSO_SESSION']);
      expect(await code(await send(account, method, concrete(path)))).not.toBe('SSO_SESSION');
    },
  );

  it('lets an SSO session through to every route that is allowed', async () => {
    const { orgId, sso } = await world();
    // A chat is begun only in the session's own organization.
    const own = (path: string) => path.replace('/api/workspaces/{}/', `/api/workspaces/${orgId}/`);
    const stopped: string[] = [];
    for (const route of SSO_ALLOWED) {
      // These sign out or unlink, which would end the session before the next route is tried.
      if (route.path.endsWith('/logout') || route.path.endsWith('/session') || route.path.endsWith('/link')) continue;
      const response = await send(sso, route.method, concrete(own(route.path)), bodyFor(route.path));
      if ((await code(response)) === 'SSO_SESSION') stopped.push(named(route));
    }
    expect(stopped).toEqual([]);
  });

  it.each([
    ['POST', '/api/v1/something-nobody-decided'],
    ['DELETE', '/api/v1/repositories/r1/branches'],
    ['PUT', '/api/v1/repositories/r1/issues'],
    ['POST', '/o/r.git/git-receive-pack'],
    ['PATCH', '/v1/memory/records'],
    ['POST', '/api/v1/repositories/r1%2Faccess/issues'],
  ])('refuses %s %s, which is on neither list or not as written', async (method, path) => {
    const { sso } = await world();
    forwarded.length = 0;
    const response = await send(sso, method, path);
    expect([response.status, await code(response)]).toEqual([403, 'SSO_SESSION']);
    expect(forwarded).toEqual([]);
  });

  it.each([
    '/api//v1/user/tokens',
    '/api/v1/user/tokens/',
    '/API/V1/user/tokens',
    '/api/v1/user/tokens;x',
    '/api/v1/repositories/a%2Fb/access',
    '/api/v1/repositories/a;b/access',
  ])('refuses %s', async (path) => {
    const { sso } = await world();
    forwarded.length = 0;
    const response = await send(sso, 'POST', path);
    expect([response.status, await code(response)]).toEqual([403, 'SSO_SESSION']);
    expect(forwarded).toEqual([]);
  });

  // Such a path is refused for everyone, before the session is looked at.
  it.each(['/api/v1/user/%74okens', '/%61pi/keys', '/api/v1/repositories/r1/%76isibility/'])('refuses %s as it is encoded', async (path) => {
    const { sso } = await world();
    forwarded.length = 0;
    const response = await send(sso, 'POST', path);
    expect([response.status, await code(response)]).toEqual([400, 'BAD_PATH']);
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

  it('has decided every write route of apps/api and of this Worker', () => {
    const writes = [...apiWrites(testEnv.TEST_OPENAPI), ...gatewayWrites()];
    const listed = [...SSO_ALLOWED, ...SSO_REFUSED];
    const decisions = (write: Write) => listed.filter((entry) => covers(entry, write)).length;
    expect(writes.filter((write) => decisions(write) !== 1).map(named)).toEqual([]);
    expect(listed.filter((entry) => !COMING.includes(named(entry)) && !writes.some((write) => covers(entry, write))).map(named)).toEqual([]);
    expect(listed.filter((entry) => entry.reason.length < 7)).toEqual([]);
  });
});

const WRITES = ['post', 'put', 'patch', 'delete'];

interface Write {
  readonly method: string;
  readonly path: string;
}

function apiWrites(spec: { paths: Record<string, Record<string, unknown>> }): Write[] {
  return Object.entries(spec.paths).flatMap(([path, operations]) =>
    Object.keys(operations)
      .filter((method) => WRITES.includes(method))
      .map((method) => ({ method: method.toUpperCase(), path: path.replace(/\{[^}]*\}/g, '{}') })),
  );
}

/** The gateway's own writes. An `ALL` route ending in `*` is a middleware or a catch-all, not a route of its own. */
function gatewayWrites(): Write[] {
  const all = app.routes
    .filter(({ method, path }) => WRITES.includes(method.toLowerCase()) || (method === 'ALL' && !path.endsWith('*')))
    .map(({ method, path }) => `${method} ${path.replace(/:[^/]+/g, '{}')}`);
  return [...new Set(all)].map((route) => ({ method: route.split(' ')[0]!, path: route.split(' ')[1]! }));
}

function covers(entry: SsoRoute, write: Write): boolean {
  if (entry.method !== '*' && entry.method !== write.method) return false;
  const wanted = entry.path.split('/');
  const found = write.path.split('/');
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
  'a repository of their own, having connected the sign-in themselves': async ({ orgId, account }) => {
    await identity(orgId, account.userId, 'self');
    await repository(account.userId, null);
  },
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

  it('leaves an ordinary session alone in all of those', async () => {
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
  it('writes the session with its mark, and nothing once the connection is off', async () => {
    const account = await registerAccount(env);
    const orgId = await organization();
    const connectionId = crypto.randomUUID();
    await DB.prepare(
      `INSERT INTO sso_connections (organization_id, id, issuer, client_id, client_secret_sealed, enabled, updated_by, updated_at)
       VALUES (?1, ?2, 'https://idp.test', 'c', 'x', 1, ?3, 1)`,
    )
      .bind(orgId, connectionId, account.userId)
      .run();
    const before = await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?1', account.userId);
    const start = () => {
      const probe = new Hono<AppEnv>().get('/', async (c) => {
        const claims = { userId: account.userId, orgId, role: 'owner' as const };
        return c.json(await startSession(c, TEST_SECRETS.SESSION_SECRET, claims, true, { connectionId }));
      });
      return Promise.resolve(probe.request('/', {}, env));
    };

    const made = await start();
    const sessionId = (await sessionIdFromCookie(env, sessionCookie(made).slice('gv_session='.length)))!;
    expect(await marked(sessionId)).toBe(1);

    await DB.prepare('UPDATE sso_connections SET enabled = 0 WHERE organization_id = ?1').bind(orgId).run();
    const refused = await start();
    expect(await refused.json()).toBe(false);
    expect(refused.headers.get('set-cookie')).toBeNull();
    expect(await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?1', account.userId)).toBe(before + 1);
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

  it('refuses disconnect for an account with no confirmed address and no passkey', async () => {
    const { orgId, account } = await world();
    await identity(orgId, account.userId, 'jit');
    await run('UPDATE users SET email_verified_at = NULL WHERE id = ?1', account.userId);
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(409);
    expect(await identities(orgId, account.userId)).toBe(1);
    await run(`UPDATE users SET webauthn_credentials = '[{"id":"p"}]' WHERE id = ?1`, account.userId);
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(204);
  });

  it('lets an account with a confirmed address disconnect, since a code can always be sent to it', async () => {
    const { orgId, account } = await world();
    await identity(orgId, account.userId, 'jit');
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(204);
  });

  it('works for someone no longer in the organization, and tells an outsider nothing', async () => {
    const { orgId, account } = await world();
    await identity(orgId, account.userId, 'self');
    await run('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2', orgId, account.userId);
    expect((await send(account, 'DELETE', link(orgId))).status).toBe(204);
    expect(await identities(orgId, account.userId)).toBe(0);
    expect((await send(account, 'DELETE', link(await organization()))).status).toBe(404);
    expect((await send(account, 'DELETE', link('org-nowhere'))).status).toBe(404);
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

describe('what clearing a removal leaves behind', () => {
  /** What apps/api asks before someone is added elsewhere: a single sign-on identity that is not a removal. */
  const live = (userId: string) =>
    count('SELECT COUNT(*) AS n FROM sso_identities WHERE user_id = ?1 AND removed_at IS NULL', userId);

  /** `signsIn` is what the account has of its own by then: one single sign-on made has nothing until it sets it. */
  async function removedThenCleared(linkedBy: 'jit' | 'self', signsIn: 'nothing' | 'password' | 'passkey' = 'nothing'): Promise<string> {
    const { orgId, account: owner } = await world('owner');
    const gone = await registerAccount(env);
    // A password set before passwords went: its hash is still stored, and still says the account is theirs.
    if (signsIn === 'password') await run("UPDATE users SET password_hash = 'old' WHERE id = ?1", gone.userId);
    if (signsIn === 'passkey') await run(`UPDATE users SET webauthn_credentials = '[{"id":"p"}]' WHERE id = ?1`, gone.userId);
    await identity(orgId, gone.userId, linkedBy, Date.now());
    expect((await send(owner, 'DELETE', `/api/sso/orgs/${orgId}/removed/${gone.userId}`)).status).toBe(204);
    return gone.userId;
  }

  it('is nothing for a person who connected their own account, so another organization can add them', async () => {
    expect(await live(await removedThenCleared('self'))).toBe(0);
  });

  it('is the identity of an account single sign-on made, so that person can be let back', async () => {
    expect(await live(await removedThenCleared('jit'))).toBe(1);
  });

  it.each(['password', 'passkey'] as const)('is nothing once that account has a %s of its own', async (signsIn) => {
    expect(await live(await removedThenCleared('jit', signsIn))).toBe(0);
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

  it('prunes, at a sign-in with a code, finished sign-ins and marks whose session is gone', async () => {
    const { orgId, account, sso } = await owned();
    await login(orgId, Date.now() - 1);
    const gone = await ssoSession(env, account.userId, orgId);
    await run('DELETE FROM sessions WHERE id = ?1', gone.sessionId);
    expect((await signInByCode(env, account.email)).status).toBe(200);
    expect([await logins(orgId), await marked(gone.sessionId), await marked(sso.sessionId)]).toEqual([1, 0, 1]);
  });
});

describe('making a repository public', () => {
  const write = (cookie: string, method: string, path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    Promise.resolve(app.request(path, { method, headers: { 'content-type': 'application/json', cookie, ...headers }, body }, env));

  it.each([
    ['PATCH', '/api/v1/repositories/r1/visibility', '{"visibility":"public"}'],
    ['PATCH', '/api/v1/repositories/r1', '{"isPrivate":false}'],
    ['PATCH', '/API/V1/repositories/r1;x', '{"name":"n","isPrivate":false}'],
    ['PATCH', '/api/v1/repositories/r1', '\uFEFF {"is\\u0050rivate":false}'],
    ['POST', '/api/v1/repositories', '{"name":"n","isPrivate":false}'],
    ['PATCH', '/api/v1/repositories/r1', 'not json'],
    ['PATCH', '/api/v1/repositories/r1/visibility', ''],
    ['POST', '/api/v1/repositories', '{"name":"n","isPrivate":"false"}'],
  ])('is refused to an SSO session: %s %s %s', async (method, path, body) => {
    const { account, sso } = await world();
    forwarded.length = 0;
    const refused = await write(sso.cookie, method, path, body);
    expect([refused.status, await code(refused)]).toEqual([403, 'SSO_SESSION']);
    expect(forwarded).toEqual([]);
    expect((await write(account.cookie, method, path, body)).status).toBe(201);
  });

  it.each([
    ['PATCH', '/api/v1/repositories/r1/visibility', '{"visibility":"private"}'],
    ['PATCH', '/api/v1/repositories/r1', '{"isPrivate":true}'],
    ['PATCH', '/api/v1/repositories/r1', '{"description":"isPrivate: false"}'],
    ['POST', '/api/v1/repositories', '{"name":"n"}'],
  ])('leaves %s %s %s to the API, byte for byte', async (method, path, body) => {
    const { sso } = await world();
    bodies.length = 0;
    expect((await write(sso.cookie, method, path, body)).status).toBe(201);
    expect(bodies).toEqual([body]);
  });

  it.each([
    ['another character set', '{"isPrivate":false}', { 'content-type': 'application/json; charset=utf-16le' }],
    ['a compressed body', '{"isPrivate":false}', { 'content-encoding': 'gzip' }],
    ['a body too long to read', `{"isPrivate":false${' '.repeat(70_000)}}`, {}],
  ])('refuses %s, which the API might read and this check cannot', async (_name, body, headers) => {
    const { sso } = await world();
    forwarded.length = 0;
    const refused = await write(sso.cookie, 'PATCH', '/api/v1/repositories/r1', body, headers as Record<string, string>);
    expect([refused.status, await code(refused)]).toEqual([403, 'SSO_SESSION']);
    expect(forwarded).toEqual([]);
  });
});

describe('the person who connected single sign-on to their own account', () => {
  it('keeps an SSO session while every repository they own is the organization\'s', async () => {
    const made = await world();
    await identity(made.orgId, made.account.userId, 'self');
    await repository(made.account.userId, made.orgId);
    expect(await me(made.sso)).toBe(200);
  });

  it('leaves the account a provider made with its own repositories', async () => {
    const made = await world();
    await identity(made.orgId, made.account.userId, 'jit');
    await repository(made.account.userId, null);
    expect(await me(made.sso)).toBe(200);
  });
});

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('what apps/api is told about the session', () => {
  it('names the organization of an SSO session, signed with the identity, and nothing a caller sends', async () => {
    const { orgId, account, sso } = await world();
    const sent = { 'x-gitvise-sso-org': 'org-forged0000', 'x-gitvise-sso-signature': 'f'.repeat(64) };
    for (const [cookie, expected] of [[sso.cookie, orgId], [account.cookie, null]] as const) {
      headersSeen.length = 0;
      await app.request('/api/v1/repositories/r1', { headers: { cookie, ...sent } }, env);
      const seen = headersSeen[0]!;
      expect(seen.get('x-gitvise-sso-org')).toBe(expected);
      const signature = seen.get('x-gitvise-sso-signature');
      expect(signature).toBe(
        expected === null
          ? null
          : await hmacSha256Hex(
              TEST_SECRETS.INTERNAL_GATEWAY_SECRET,
              ['gitvise-gateway-sso-v1', seen.get('x-gitvise-signature'), expected].join('\n'),
            ),
      );
    }
  });
});

describe('what an owner and a person do to links, on the signed log', () => {
  const said = async (orgId: string) =>
    (await DB.prepare('SELECT kind, data FROM audit_pending_records WHERE organization_id = ?1 ORDER BY rowid').bind(orgId).all<{ kind: string; data: string }>())
      .results.map((row) => [row.kind, JSON.parse(row.data) as unknown]);

  it('records a cleared removal and a disconnected account, and nothing when neither happened', async () => {
    const { orgId, account: owner } = await world('owner');
    const gone = await registerAccount(env);
    await send(owner, 'DELETE', `/api/sso/orgs/${orgId}/removed/${gone.userId}`);
    await send(owner, 'DELETE', `/api/sso/orgs/${orgId}/link`);
    expect(await said(orgId)).toEqual([]);
    await identity(orgId, gone.userId, 'jit', Date.now());
    await identity(orgId, owner.userId, 'self');
    expect((await send(owner, 'DELETE', `/api/sso/orgs/${orgId}/removed/${gone.userId}`)).status).toBe(204);
    expect((await send(owner, 'DELETE', `/api/sso/orgs/${orgId}/link`)).status).toBe(204);
    expect(await said(orgId)).toEqual([
      ['sso.removal_cleared', { actorId: owner.userId, userId: gone.userId }],
      ['sso.account_unlinked', { actorId: owner.userId }],
    ]);
  });
});

/** What can be in a personal workspace. Each makes something there that the person has, and the provider must not reach. */
const chat = async (workspaceId: string, userId: string, kind: string | null): Promise<string> => {
  const chatId = crypto.randomUUID();
  await run(
    'INSERT INTO chat_sessions (id, workspace_id, created_by_user_id, title, channel_kind) VALUES (?1, ?2, ?3, ?4, ?5)',
    chatId,
    workspaceId,
    userId,
    't',
    kind,
  );
  return chatId;
};
const said = (workspaceId: string, chatId: string, sender: 'user' | 'bot') =>
  run(
    `INSERT INTO chat_messages (id, workspace_id, run_id, from_member_id, sender_type, ceremony_type, body, chat_id)
     VALUES (?1, ?2, 'r', 'x', ?3, 'directive', 'b', ?4)`,
    crypto.randomUUID(),
    workspaceId,
    sender,
    chatId,
  );
const wallet = (ownerType: 'user' | 'org', ownerId: string, micro: number) =>
  run('INSERT INTO wallets (id, owner_type, owner_id, balance_micro, updated_at) VALUES (?1, ?2, ?3, ?4, 1)', crypto.randomUUID(), ownerType, ownerId, micro);

type Holding = (person: Account) => Promise<unknown>;

const HOLDINGS: ReadonlyArray<readonly [string, string, Holding]> = [
  ['credit in the workspace', 'credit', (p) => wallet('org', p.orgId, 1)],
  ['credit of their own', 'credit', (p) => wallet('user', p.userId, 1)],
  ['bought credit not yet carried over', 'credit', (p) => run('UPDATE organizations SET topup_credits_remaining_pence = 5 WHERE id = ?1', p.orgId)],
  [
    'a provider key of their own',
    'keys',
    (p) => run("INSERT INTO organization_provider_keys (organization_id, provider, key_sealed) VALUES (?1, 'anthropic', 'sealed')", p.orgId),
  ],
  ['a build chat', 'chats', (p) => chat(p.orgId, p.userId, null)],
  ['a channel they made', 'chats', (p) => chat(p.orgId, p.userId, 'custom_channel')],
  ['a line they wrote in a standing channel', 'chats', async (p) => said(p.orgId, await chat(p.orgId, p.userId, 'system_channel'), 'user')],
  [
    'a file they put in a standing channel',
    'chats',
    async (p) =>
      run(
        `INSERT INTO chat_attachments (id, workspace_id, chat_id, uploader_user_id, object_key, name, content_type, byte_size)
         VALUES (?1, ?2, ?3, ?4, 'k', 'n', 't', 1)`,
        crypto.randomUUID(),
        p.orgId,
        await chat(p.orgId, p.userId, 'agent_dm'),
        p.userId,
      ),
  ],
];

/** What everybody has without doing anything: the standing channels with their greeting, and an empty wallet. */
const NOTHING: Holding = async (p) => {
  for (const kind of ['system_channel', 'agent_dm', 'project_channel']) await said(p.orgId, await chat(p.orgId, p.userId, kind), 'bot');
  await wallet('org', p.orgId, 0);
};

describe('what a person has of their own, and the company provider', () => {
  const link = (orgId: string) => `/api/sso/orgs/${orgId}/link`;
  const refusal = async (made: World) => {
    const response = await send(made.account, 'POST', link(made.orgId));
    return { status: response.status, message: ((await response.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? '' };
  };

  it.each(HOLDINGS)('keeps out an account connected by the person that holds %s', async (_, _word, hold) => {
    const made = await world();
    await identity(made.orgId, made.account.userId, 'self');
    expect(await me(made.sso)).toBe(200);
    await hold(made.account);
    expect(await me(made.sso)).toBe(401);
    expect(await me(made.account)).toBe(200);
  });

  it.each(HOLDINGS)('does not let an account with %s be connected, and says what is there', async (_, word, hold) => {
    const made = await world();
    await hold(made.account);
    const { status, message } = await refusal(made);
    expect(status).toBe(409);
    expect(message).toContain(word);
    expect(message).toContain('passkey or a code by email');
    expect(message).toContain('remove or move');
  });

  it('counts nothing that everybody has', async () => {
    const made = await world();
    await NOTHING(made.account);
    expect((await refusal(made)).message).not.toContain('remove or move');
    await identity(made.orgId, made.account.userId, 'self');
    expect(await me(made.sso)).toBe(200);
  });

  it('does not count a repository left behind in an organization the person is no longer in', async () => {
    const made = await world();
    await identity(made.orgId, made.account.userId, 'self');
    const left = await organization();
    await addTo(left, made.account.userId);
    await repository(made.account.userId, left);
    expect((await refusal(made)).message).toContain('repositories');
    await run('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2', left, made.account.userId);
    expect((await refusal(made)).message).not.toContain('repositories');
    expect(await me(made.sso)).toBe(200);
  });

  it('leaves an account single sign-on made as it is', async () => {
    const made = await world();
    await identity(made.orgId, made.account.userId, 'jit');
    for (const [, , hold] of HOLDINGS) await hold(made.account);
    expect(await me(made.sso)).toBe(200);
  });

  it('is asked about through indexes, however many chats there are', async () => {
    const plan = await DB.prepare(`EXPLAIN QUERY PLAN ${HELD_SQL}`).bind('u', 'o').all<{ detail: string }>();
    const scans = plan.results.map((row) => row.detail).filter((detail) => /^SCAN (?!CONSTANT)/.test(detail));
    expect(scans).toEqual([]);
  });
});

describe('a chat begun from a single sign-on session', () => {
  it.each(['chats', 'chats/channels'])('can be anywhere for an account single sign-on made: %s', async (path) => {
    const { orgId, account, sso } = await world();
    await identity(orgId, account.userId, 'jit');
    expect((await send(sso, 'POST', `/api/workspaces/${account.orgId}/${path}`)).status).toBe(201);
  });

  it.each(['chats', 'chats/channels'])('cannot be in another workspace: %s', async (path) => {
    const { orgId, account, sso } = await world();
    await identity(orgId, account.userId, 'self');
    forwarded.length = 0;
    for (const spelling of [`/api/workspaces/${account.orgId}/${path}`, `/API/workspaces/${account.orgId.toUpperCase()}/${path}/`]) {
      const response = await send(sso, 'POST', spelling);
      expect([response.status, await code(response)]).toEqual([403, 'SSO_SESSION']);
    }
    expect(forwarded).toEqual([]);
    expect((await send(sso, 'POST', `/api/workspaces/${orgId}/${path}`)).status).toBe(201);
    expect((await send(account, 'POST', `/api/workspaces/${account.orgId}/${path}`)).status).toBe(201);
  });
});

describe('a single sign-on session of a Team that has lapsed', () => {
  it('ends at its next use, and one still within its grace goes on', async () => {
    const { orgId, account, sso } = await world();
    await run("UPDATE team_subscriptions SET status = 'past_due', past_due_since = ?2 WHERE org_id = ?1", orgId, Date.now());
    expect(await me(sso)).toBe(200);
    await run("UPDATE team_subscriptions SET status = 'canceled' WHERE org_id = ?1", orgId);
    expect(await me(sso)).toBe(401);
    expect(await me(account)).toBe(200);
  });
});

describe('the open sockets of single sign-on sessions that are ended', () => {
  function watch(response: Response) {
    const socket = response.webSocket;
    if (socket === null) throw new Error(`no socket: ${response.status}`);
    const seen: { frames: unknown[]; closed?: number } = { frames: [] };
    socket.accept();
    socket.addEventListener('message', (event) => seen.frames.push(event.data));
    socket.addEventListener('close', (event) => {
      seen.closed = event.code;
    });
    return seen;
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it.each(['disable', 'delete'] as const)('are closed when an owner does %s on the connection', async (how) => {
    const owner = await world('owner');
    const person = await registerAccount(env);
    await addTo(owner.orgId, person.userId);
    await ssoSession(env, person.userId, owner.orgId);
    const chatId = await chat(owner.orgId, person.userId, null);
    const room = testEnv.CHAT_ROOMS.getByName(chatId);
    const connect = async (userId: string) =>
      watch(await room.fetch('https://chat-room.internal/socket', { headers: { Upgrade: 'websocket', 'x-chat-id': chatId, 'x-chat-user': userId } }));
    const bystander = await registerAccount(env);
    await addTo(owner.orgId, bystander.userId);
    const [ended, kept] = [await connect(person.userId), await connect(bystander.userId)];
    const notices = watch(
      await testEnv.USER_NOTIFICATIONS.getByName(person.userId).fetch('https://user-notifications.internal/socket', { headers: { Upgrade: 'websocket' } }),
    );
    const theirs = watch(
      await testEnv.USER_NOTIFICATIONS.getByName(bystander.userId).fetch('https://user-notifications.internal/socket', { headers: { Upgrade: 'websocket' } }),
    );

    const path = `/api/sso/orgs/${owner.orgId}/connection`;
    if (how === 'delete') {
      expect((await send(owner.account, 'DELETE', path)).status).toBe(204);
    } else {
      // Saving needs a provider to discover, so the sessions are ended as the save ends them.
      await run('UPDATE sessions SET revoked_at = unixepoch() WHERE id IN (SELECT session_id FROM sso_sessions WHERE organization_id = ?1)', owner.orgId);
    }
    await room.fetch('https://chat-room.internal/push', { method: 'POST', body: 'line' });
    await settle();

    expect(ended.frames).toEqual([]);
    expect(ended.closed).toBe(4000);
    expect(kept.frames).toEqual(['line']);
    if (how === 'delete') expect(notices.closed).toBe(4000);
    expect(theirs.closed).toBeUndefined();
  });

  it('include a file opened with a ticket, at the next check after the session ends', async () => {
    const owner = await world('owner');
    const person = await registerAccount(env);
    const bystander = await registerAccount(env);
    await addTo(owner.orgId, person.userId);
    await addTo(owner.orgId, bystander.userId);
    await ssoSession(env, person.userId, owner.orgId);
    const repoId = await repository(owner.account.userId, owner.orgId);
    const room = testEnv.COLLAB_DOCUMENTS.getByName(`${repoId}/src/${crypto.randomUUID()}.ts`);
    const open = async (userId: string) => {
      const response = await room.fetch('https://collab-document.internal/socket', {
        headers: { Upgrade: 'websocket', 'x-collab-repo': repoId, 'x-collab-user': userId, 'x-collab-handle': userId, 'x-collab-write': '1' },
      });
      return { socket: response.webSocket!, seen: watch(response) };
    };
    const [ended, kept] = [await open(person.userId), await open(bystander.userId)];
    const hello = () => ended.socket.send(syncStep1Frame(new Uint8Array([0])));
    hello();
    await settle();
    expect(ended.seen.closed).toBeUndefined();

    await run('UPDATE sessions SET revoked_at = unixepoch() WHERE id IN (SELECT session_id FROM sso_sessions WHERE organization_id = ?1)', owner.orgId);
    // As if the 30 seconds between two checks had passed.
    await runInDurableObject(room, (instance) => {
      (instance as unknown as { checkedAt: number }).checkedAt = 0;
    });
    hello();
    await settle();

    expect(ended.seen.closed).toBe(4000);
    expect(kept.seen.closed).toBeUndefined();
  });

  it('are named for the chat and the repository of that organization only', async () => {
    const { orgId, account, sso } = await world();
    const chatId = await chat(orgId, account.userId, null);
    const repoId = await repository(account.userId, orgId);
    const elsewhere = await chat(account.orgId, account.userId, null);
    await run('UPDATE sessions SET revoked_at = 100 WHERE id = ?1', sso.sessionId);
    expect(await ssoEndedBefore(DB, 'chat', chatId, [account.userId])).toEqual(new Map([[account.userId, 101_000]]));
    expect(await ssoEndedBefore(DB, 'repository', repoId, [account.userId])).toEqual(new Map([[account.userId, 101_000]]));
    expect((await ssoEndedBefore(DB, 'chat', elsewhere, [account.userId])).size).toBe(0);
    expect((await removedFromChat(DB, chatId, [account.userId])).size).toBe(0);
  });
});

describe('who is signed in', () => {
  it('names the organization of a single sign-on session, and of no other', async () => {
    const { orgId, account, sso } = await world();
    const answer = async (of: { cookie: string }) => (await (await send(of, 'GET', '/api/auth/me')).json()) as { sso?: unknown };
    expect((await answer(sso)).sso).toEqual({ organizationId: orgId });
    expect('sso' in (await answer(account))).toBe(false);
  });
});
