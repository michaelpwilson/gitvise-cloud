/**
 * What a session made by single sign-on may not change: anything that would outlive it, or open another way in. The
 * organization's identity provider decides who holds such a session, so it must not be able to turn one into a key, a
 * passkey, an outbound channel or a grant that stays after the person is removed.
 *
 * Both lists cover every write route of this Worker and of apps/api that looks like it could matter; a test holds that
 * against apps/api's openapi.json and this Worker's own routes, so a new one has to be put in one of them.
 *
 * `{}` marks one segment. A final `**` marks the path and everything below it.
 */
export const SSO_RESTRICTED: readonly { readonly path: string }[] = [
  // API keys, passkeys and git credentials.
  { path: '/api/keys' },
  { path: '/api/keys/{}' },
  { path: '/api/v1/auth/passkeys/options' },
  { path: '/api/v1/auth/passkeys/verify' },
  { path: '/api/v1/auth/git-credential' },
  // Tokens and SSH keys.
  { path: '/api/v1/user/tokens' },
  { path: '/api/v1/user/tokens/{}' },
  { path: '/api/v1/user/ssh-keys' },
  { path: '/api/v1/user/ssh-keys/{}' },
  // Channels that send what happens to an address of the caller's choosing.
  { path: '/api/v1/user/webhooks' },
  { path: '/api/v1/user/webhooks/{}' },
  { path: '/api/push/subscribe' },
  { path: '/api/v1/repositories/{}/hooks/**' },
  { path: '/api/orgs/{}/mcp-servers/**' },
  // Ways back in through another account.
  { path: '/api/v1/repositories/{}/access' },
  { path: '/api/v1/repositories/{}/access/{}' },
  { path: '/api/v1/repositories/{}/transfer' },
  { path: '/api/v1/organizations' },
  { path: '/api/v1/organizations/{}/teams/{}/members' },
  { path: '/api/v1/organizations/{}/teams/{}/members/{}' },
  { path: '/api/v1/organizations/{}/members/{}' },
  { path: '/api/v1/organizations/{}/bots/**' },
  // Single sign-on itself.
  { path: '/api/sso/orgs/{}/domains/**' },
  { path: '/api/sso/orgs/{}/connection' },
  { path: '/api/sso/orgs/{}/removed/{}' },
];

const PROVES = 'proves a sign-in by itself; hosted apps/api issues no session';

/** The writes that match those words and are safe in a single sign-on session, each with why. */
export const SSO_PERMITTED: readonly { readonly path: string; readonly reason: string }[] = [
  { path: '/api/v1/auth/registration/**', reason: PROVES },
  { path: '/api/v1/auth/assertion/**', reason: PROVES },
  { path: '/api/v1/auth/email-code/**', reason: PROVES },
  { path: '/api/v1/auth/github/**', reason: PROVES },
  { path: '/api/v1/auth/sso/**', reason: PROVES },
  { path: '/api/v1/auth/recovery/**', reason: 'works by mail to the account address, with no session' },
  { path: '/api/v1/auth/session', reason: 'only signs the caller out' },
  { path: '/api/auth/register', reason: 'answers 410' },
  { path: '/api/auth/signup/**', reason: 'makes a separate new account from a mailed link' },
  { path: '/api/auth/login', reason: 'proves a sign-in by itself, with the password' },
  { path: '/api/auth/logout', reason: 'only signs the caller out' },
  { path: '/api/auth/passkey/verify', reason: 'proves a sign-in by itself, with a passkey' },
  { path: '/api/auth/github/exchange', reason: 'proves a sign-in by itself, with GitHub' },
  { path: '/api/auth/recovery/**', reason: 'works by mail to the account address, with no session' },
  { path: '/api/auth/onboarding/**', reason: "the account's own plan choice; no way into an account" },
  { path: '/api/sso/orgs/{}/link', reason: 'only takes your own single sign-on link away' },
  { path: '/api/v1/repositories/{}/secrets/{}', reason: 'repository settings; no way into an account' },
  { path: '/api/v1/organizations/{}/token-budgets', reason: 'organization settings; no way into an account' },
  { path: '/api/v1/agent-runs/{}/grant-token-topup', reason: "adds to one run's model budget; no credential" },
  { path: '/api/workspaces/{}/bots/**', reason: 'bot chat and configuration; issues no credential' },
  { path: '/api/v1/internal/webhooks/**', reason: 'signed by a machine; takes no session' },
  { path: '/api/webhooks/stripe', reason: 'signed by Stripe; takes no session' },
];

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

const segmentsOf = (parts: readonly string[]) => parts.filter((part) => part !== '').map((part) => part.toLowerCase());

/**
 * Every way apps/api or a router here might read a path: decoded whole, or segment by segment so an encoded slash stays
 * inside its segment, and each with and without what follows a `;`. Undefined when it does not decode.
 */
function spellings(pathname: string): string[][] | undefined {
  try {
    const forms = [pathname, pathname.split(';')[0]!];
    return forms.flatMap((form) => [
      segmentsOf(decodeURIComponent(form).split('/')),
      segmentsOf(form.split('/').map(decodeURIComponent)),
      segmentsOf((decodeURIComponent(form).split(';')[0] ?? '').split('/')),
    ]);
  } catch {
    return undefined;
  }
}

const PATTERNS = SSO_RESTRICTED.map(({ path }) => path.split('/').filter((part) => part !== ''));

function matches(pattern: readonly string[], segments: readonly string[]): boolean {
  const below = pattern.at(-1) === '**';
  const fixed = below ? pattern.slice(0, -1) : pattern;
  if (below ? segments.length < fixed.length : segments.length !== fixed.length) return false;
  return fixed.every((part, i) => part === '{}' || part === segments[i]);
}

/** True when a single sign-on session must be refused this request. A path that does not decode is refused. */
export function refusedInSsoSession(method: string, pathname: string): boolean {
  if (READS.has(method.toUpperCase())) return false;
  const forms = spellings(pathname);
  if (forms === undefined) return true;
  return forms.some((segments) => PATTERNS.some((pattern) => matches(pattern, segments)));
}
