/**
 * What a session made by single sign-on may write. The organization's identity provider decides who holds such a
 * session, so it may do the organization's ordinary work and nothing that outlives it: no key, token, passkey,
 * outbound channel, grant, setting or payment. Every write (any method but GET, HEAD and OPTIONS) is refused unless it
 * is on the allowed list.
 *
 * Every write route of this Worker and of apps/api is on one of the two lists, each with why; a test holds that against
 * apps/api's openapi.json and this Worker's own routes, so a new route fails the test until somebody decides. A route
 * on neither is refused.
 *
 * `{}` marks one segment. A final `**` marks the path and everything below it, and `*` any method.
 */
export interface SsoRoute {
  readonly method: string;
  readonly path: string;
  readonly reason: string;
}

/** Routes that share one reason, each written `METHOD /path`. */
const because = (reason: string, ...routes: readonly string[]): SsoRoute[] =>
  routes.map((route) => {
    const [method = '', path = ''] = route.split(' ');
    return { method, path, reason };
  });

const REPO = '/api/v1/repositories/{}';

/** The ordinary work of the organization, and what only signs in, out or away. */
export const SSO_ALLOWED: readonly SsoRoute[] = [
  ...because('signs the account out elsewhere, so nothing outlives this session', 'POST /api/v1/auth/sessions/end-others'),
  ...because(
    "code in the organization's repositories",
    `POST ${REPO}/branches`,
    `POST ${REPO}/commits`,
    `POST ${REPO}/pushes`,
    `POST ${REPO}/refactors`,
    'POST /api/repositories/{}/search-index/rebuild',
    // A ticket of 60 seconds. CollabDocumentDO closes the socket it opens within 30 seconds of the session ending.
    'POST /api/repositories/{}/collaboration-ticket',
  ),
  ...because(
    'a repository and its own details; the body may not make one public',
    'POST /api/v1/repositories',
    `PATCH ${REPO}`,
    `PATCH ${REPO}/visibility`,
  ),
  ...because(
    'issues, milestones and discussions',
    `POST ${REPO}/issues`,
    `PATCH ${REPO}/issues/{}`,
    `POST ${REPO}/issues/{}/agent/approve`,
    `POST ${REPO}/issues/{}/comments`,
    `PATCH ${REPO}/issues/{}/comments/{}`,
    `DELETE ${REPO}/issues/{}/comments/{}`,
    `PUT ${REPO}/issues/{}/comments/{}/reactions/{}`,
    `DELETE ${REPO}/issues/{}/comments/{}/reactions/{}`,
    `PUT ${REPO}/issues/{}/reactions/{}`,
    `DELETE ${REPO}/issues/{}/reactions/{}`,
    `PUT ${REPO}/issues/{}/subscription`,
    `POST ${REPO}/milestones`,
    `POST ${REPO}/discussions`,
    `PATCH ${REPO}/discussions/{}/category`,
    `PUT ${REPO}/discussions/{}/labels`,
    `POST ${REPO}/discussions/{}/lock`,
    `DELETE ${REPO}/discussions/{}/lock`,
    `POST ${REPO}/discussions/{}/replies`,
    `PUT ${REPO}/discussions/{}/replies/{}/answer`,
    `DELETE ${REPO}/discussions/{}/replies/{}/answer`,
    `PUT ${REPO}/discussions/{}/replies/{}/reactions/{}`,
    `DELETE ${REPO}/discussions/{}/replies/{}/reactions/{}`,
    `POST ${REPO}/discussions/{}/subscribe`,
    `PUT ${REPO}/discussions/{}/upvote`,
    `DELETE ${REPO}/discussions/{}/upvote`,
  ),
  ...because(
    'pull requests, reviews and merging',
    `POST ${REPO}/pulls`,
    `PATCH ${REPO}/pulls/{}`,
    `PUT ${REPO}/pulls/{}/auto-merge`,
    `DELETE ${REPO}/pulls/{}/auto-merge`,
    `POST ${REPO}/pulls/{}/comments/apply-suggestions`,
    `POST ${REPO}/pulls/{}/comments/fix`,
    `POST ${REPO}/pulls/{}/comments/{}/apply-suggestion`,
    `POST ${REPO}/pulls/{}/comments/{}/fix`,
    `POST ${REPO}/pulls/{}/comments/{}/fix/cancel`,
    `PUT ${REPO}/pulls/{}/comments/{}/reactions/{}`,
    `DELETE ${REPO}/pulls/{}/comments/{}/reactions/{}`,
    `POST ${REPO}/pulls/{}/comments/{}/replies`,
    `POST ${REPO}/pulls/{}/comments/{}/resolve`,
    `POST ${REPO}/pulls/{}/review-comments`,
    `DELETE ${REPO}/pulls/{}/review-comments/{}`,
    `POST ${REPO}/pulls/{}/reviewers`,
    `DELETE ${REPO}/pulls/{}/reviewers/{}`,
    `POST ${REPO}/pulls/{}/reviews`,
  ),
  ...because(
    'releases of the code',
    `POST ${REPO}/releases`,
    `POST ${REPO}/releases/generate-notes`,
    `PATCH ${REPO}/releases/{}`,
    `DELETE ${REPO}/releases/{}`,
    `POST ${REPO}/releases/{}/assets`,
    `DELETE ${REPO}/releases/{}/assets/{}`,
    `PUT ${REPO}/releases/{}/reactions/{}`,
    `DELETE ${REPO}/releases/{}/reactions/{}`,
    `POST ${REPO}/releases/{}/rollout`,
    `POST ${REPO}/releases/{}/rollout/advance`,
    `POST ${REPO}/releases/{}/rollout/pause`,
    `POST ${REPO}/releases/{}/rollout/resume`,
    `POST ${REPO}/releases/{}/rollout/rollback`,
    `POST ${REPO}/releases/{}/rollout/start`,
  ),
  ...because(
    'the wiki',
    `POST ${REPO}/wiki/generate`,
    `POST ${REPO}/wiki/pages`,
    `PATCH ${REPO}/wiki/pages/{}`,
    `DELETE ${REPO}/wiki/pages/{}`,
    `POST ${REPO}/wiki/pages/{}/regenerate`,
  ),
  ...because(
    'security alerts in the code',
    `PATCH ${REPO}/security/alerts/{}`,
    `POST ${REPO}/security/alerts/{}/fix`,
  ),
  ...because(
    'boards, sprints and roadmaps',
    `POST ${REPO}/projects`,
    `POST ${REPO}/projects/new-app`,
    `POST ${REPO}/projects/sample-roadmap`,
    `POST ${REPO}/projects/{}/cards/move`,
    `POST ${REPO}/projects/{}/drafts/enrich`,
    `POST ${REPO}/projects/{}/items`,
    `POST ${REPO}/projects/{}/items/enrich`,
    `PATCH ${REPO}/projects/{}/items/{}`,
    `POST ${REPO}/projects/{}/items/{}/convert`,
    `POST ${REPO}/projects/{}/views`,
    `PATCH ${REPO}/projects/{}/views/{}`,
    'PATCH /api/projects/{}/sprints/items/{}',
    'POST /api/projects/{}/sprints/propose',
    'PATCH /api/projects/{}/sprints/{}',
    'POST /api/projects/{}/sprints/{}/close',
    'POST /api/projects/{}/sprints/{}/start',
    'PATCH /api/workspaces/{}/projects/{}/graph',
    'PATCH /api/workspaces/{}/projects/{}/roadmap/reorder',
    'PATCH /api/workspaces/{}/onboarding',
    'PUT /api/workspaces/{}/onboarding/backlog',
    'POST /api/workspaces/{}/onboarding/backlog/draft',
    'POST /api/workspaces/{}/onboarding/launch',
    'POST /api/workspaces/{}/onboarding/sprint/propose',
  ),
  ...because(
    'builds, backlog runs, checks and previews',
    `POST ${REPO}/projects/{}/releases/{}/build`,
    // Starts the run a push to the branch starts.
    `POST ${REPO}/pulls/{}/checks/start`,
    // Needs write access, and holds for the current head only.
    `POST ${REPO}/pulls/{}/preview/approve`,
    // The one thing here that can outlast the session: the link it answers reads the preview for up to thirty minutes
    // (VIEWER_LINK_TTL_SECONDS), even if the session ends in the meantime.
    `POST ${REPO}/pulls/{}/preview/viewer-link`,
    `POST ${REPO}/swarm/flows`,
    `POST ${REPO}/swarm/tasks`,
    'POST /api/projects/{}/autopilot/start',
    'POST /api/projects/{}/autopilot/{}/pause',
    'POST /api/projects/{}/autopilot/{}/resume',
    'POST /api/projects/{}/autopilot/{}/stop',
    'POST /api/repositories/{}/self-host-loop/pause',
    'DELETE /api/repositories/{}/standing-approvals/{}',
    'POST /api/workspaces/{}/screenshots/capture',
    'POST /api/workspaces/{}/terminal/{}/approve',
    'POST /api/workspaces/{}/terminal/{}/signal',
  ),
  ...because(
    'chat with the squad and the team; a tool that writes is checked again by apps/api',
    'POST /api/chat/approve',
    'POST /api/chat/overview',
    'POST /api/chat/sessions/{}/restore-checkpoint',
    'POST /api/chat/stream',
    'POST /api/chat/title',
    'POST /api/chat/verify-build',
    'PATCH /api/chats/{}',
    'PATCH /api/chats/{}/pin',
    'POST /api/chats/{}/dispatches',
    'DELETE /api/chats/{}',
    'POST /api/chats/{}/attachments',
    'DELETE /api/chats/{}/attachments/{}',
    'POST /api/chats/{}/messages',
    'POST /api/chats/{}/stream-ticket',
    'PATCH /api/chats/{}/topic',
    'PATCH /api/chats/{}/visibility',
    'POST /api/workspaces/{}/chats',
    'POST /api/workspaces/{}/chats/channels',
    'POST /api/workspaces/{}/chats/{}/read',
    'POST /api/workspaces/{}/bots/message',
    'POST /api/workspaces/{}/bots/standup',
  ),
  ...because(
    'feedback about the product',
    'POST /api/feedback',
    'PATCH /api/feedback/reports/{}',
    'POST /api/workspaces/{}/feedback/attachments',
    'POST /api/workspaces/{}/feedback/attachments/{}/confirm',
  ),
  ...because(
    "the person's own notifications and display settings",
    'POST /api/v1/notifications/mark-all-read',
    'POST /api/v1/notifications/socket',
    'POST /api/v1/notifications/{}/archive',
    'POST /api/v1/notifications/{}/read',
    'PUT /api/v1/notifications/{}/saved',
    'POST /api/v1/notifications/{}/unarchive',
    'POST /api/v1/notifications/{}/unread',
    'PATCH /api/v1/settings/notifications',
    'PATCH /api/v1/settings/notifications/email',
    'PUT /api/v1/threads/{}/subscription',
    'DELETE /api/v1/threads/{}/subscription',
    'POST /api/v1/email/unsubscribe',
    'DELETE /api/push/subscribe',
    'PATCH /api/v1/profiles/{}',
    'PATCH /api/workspaces/{}/preferences',
  ),
  ...because(
    'only takes something of your own away, or signs out',
    'DELETE /api/v1/auth/session',
    'POST /api/auth/logout',
    'DELETE /api/sso/orgs/{}/link',
  ),
  ...because(
    'signs in by another way, which proves the person by itself',
    'POST /api/auth/login',
    'POST /api/auth/email/start',
    'POST /api/auth/email/verify',
    'POST /api/auth/passkey/verify',
    'POST /api/auth/github/exchange',
    'POST /api/auth/sso/start',
    'POST /api/auth/sso/callback/{}',
    'POST /api/v1/auth/assertion/options',
    'POST /api/v1/auth/github/start',
  ),
  ...because(
    'account recovery: works by mail to the account address, with no session',
    'POST /api/auth/recovery/request',
    'POST /api/auth/recovery/redeem',
    'POST /api/v1/auth/recovery/request',
    'POST /api/v1/auth/recovery/redeem',
  ),
  ...because(
    'makes a separate new account from a mailed link',
    'POST /api/auth/signup/start',
    'POST /api/auth/signup/resend',
  ),
];

/** Decided against. Refused whether or not it is listed; listed so that the decision is written down. */
export const SSO_REFUSED: readonly SsoRoute[] = [
  ...because(
    "removes or copies what is the person's own, beyond the organization whose provider signed them in",
    'GET /api/v1/account/deletion',
    'POST /api/v1/account/deletion',
    'GET /api/v1/organizations/{}/deletion',
    'POST /api/v1/organizations/{}/deletion',
    'GET /api/v1/account/export',
  ),
  ...because(
    'API keys, tokens, SSH keys, passkeys and git credentials outlive the session',
    'POST /api/keys',
    'DELETE /api/keys/{}',
    'POST /api/auth/onboarding/passkey/skip',
    'POST /api/v1/auth/passkeys/options',
    'POST /api/v1/auth/passkeys/verify',
    'DELETE /api/v1/auth/passkeys/{}',
    'POST /api/v1/auth/git-credential',
    'POST /api/v1/user/tokens',
    'DELETE /api/v1/user/tokens/{}',
    'POST /api/v1/user/ssh-keys',
    'DELETE /api/v1/user/ssh-keys/{}',
  ),
  ...because(
    "a channel that sends what happens to an address of the caller's choosing",
    'POST /api/v1/user/webhooks',
    'PATCH /api/v1/user/webhooks/{}',
    'DELETE /api/v1/user/webhooks/{}',
    'POST /api/push/subscribe',
    `POST ${REPO}/hooks`,
    `PATCH ${REPO}/hooks/{}`,
    `DELETE ${REPO}/hooks/{}`,
    `POST ${REPO}/hooks/{}/deliveries/{}/redeliver`,
    'POST /api/orgs/{}/mcp-servers',
    'DELETE /api/orgs/{}/mcp-servers/{}',
    'POST /api/orgs/{}/mcp-servers/{}/probe',
  ),
  ...because(
    'MCP runs tools that write, and is for tokens, not a browser',
    'POST /api/mcp',
    'POST /api/v1/mcp',
    'POST /mcp/message',
  ),
  ...because(
    'who can reach what, and the people and bots of the organization',
    `POST ${REPO}/access`,
    `DELETE ${REPO}/access/{}`,
    `POST ${REPO}/teams`,
    `DELETE ${REPO}/teams/{}`,
    'POST /api/v1/organizations',
    'PATCH /api/v1/organizations/{}',
    'POST /api/v1/organizations/{}/invitations',
    'POST /api/v1/organizations/{}/teams',
    'POST /api/v1/organizations/{}/teams/{}/members',
    'DELETE /api/v1/organizations/{}/teams/{}/members/{}',
    'DELETE /api/v1/organizations/{}/members/{}',
    'POST /api/v1/organizations/{}/bots',
    'DELETE /api/v1/organizations/{}/bots/{}',
    'PUT /api/v1/organizations/{}/bots/{}/installation',
    'DELETE /api/v1/organizations/{}/bots/{}/installation',
    'POST /api/v1/organizations/{}/bots/{}/installation/tokens',
    'DELETE /api/v1/organizations/{}/bots/{}/installation/tokens/{}',
  ),
  ...because(
    'removes or moves a repository, which cannot be taken back',
    `DELETE ${REPO}`,
    `POST ${REPO}/transfer`,
  ),
  ...because(
    'rules that guard the code, and settings that outlive the session',
    `POST ${REPO}/branch-protection`,
    `PATCH ${REPO}/branch-protection/{}`,
    `DELETE ${REPO}/branch-protection/{}`,
    `PATCH ${REPO}/merge-settings`,
    'POST /api/repositories/{}/standing-approvals',
    'POST /api/repositories/{}/self-host-loop/setup',
    'POST /api/repositories/{}/self-host-loop/resume',
    'PATCH /api/workspaces/{}/agents/{}/schedule',
    'POST /api/workspaces/{}/bots/configs/preset',
    'POST /api/workspaces/{}/bots/configs/self-host',
    'PUT /api/workspaces/{}/bots/configs/{}',
    'PATCH /api/workspaces/{}/squad/graph',
    'POST /api/v1/organizations/{}/agent-dlq/{}/discard',
    'POST /api/v1/organizations/{}/agent-dlq/{}/replay',
  ),
  ...because(
    'secrets and provider keys',
    `PUT ${REPO}/secrets/{}`,
    `DELETE ${REPO}/secrets/{}`,
    'PUT /api/v1/organizations/{}/inference-policy',
    'PUT /api/v1/organizations/{}/provider-keys/{}',
    'DELETE /api/v1/organizations/{}/provider-keys/{}',
  ),
  ...because(
    'spends or manages money',
    'POST /api/billing/checkout',
    'POST /api/billing/topup',
    'POST /api/billing/team',
    'POST /api/billing/seats',
    'POST /api/billing/portal',
    'PUT /api/billing/caps',
    'POST /api/billing/customer-portal',
    'POST /api/billing/start-pro-trial',
    'POST /api/workspaces/{}/usage-wallet/topup',
    'PUT /api/workspaces/{}/usage-wallet/auto-reload',
    'POST /api/v1/organizations/{}/billing/credit-pack-checkout',
    'POST /api/v1/organizations/{}/billing/subscription-checkout',
    'PUT /api/v1/organizations/{}/token-budgets',
    'POST /api/v1/agent-runs/{}/grant-token-topup',
    'POST /api/auth/onboarding/plan',
  ),
  ...because(
    'single sign-on settings',
    'POST /api/sso/orgs/{}/domains',
    'POST /api/sso/orgs/{}/domains/{}/verify',
    'DELETE /api/sso/orgs/{}/domains/{}',
    'PUT /api/sso/orgs/{}/connection',
    'DELETE /api/sso/orgs/{}/connection',
    'DELETE /api/sso/orgs/{}/removed/{}',
    'POST /api/sso/orgs/{}/link',
  ),
  ...because(
    'a way to sign in that the web app does not use on the hosted product',
    'POST /api/auth/register',
    'POST /api/v1/auth/registration/options',
    'POST /api/v1/auth/registration/verify',
    'POST /api/v1/auth/assertion/verify',
    'POST /api/v1/auth/email-code/request',
    'POST /api/v1/auth/email-code/verify',
    'POST /api/v1/auth/github/exchange',
    'POST /api/v1/auth/sso/exchange',
    'POST /api/v1/auth/sso/saml/acs',
  ),
  ...because(
    'for machines, signed or keyed; a browser session has no business there',
    '* /internal/**',
    '* /api/internal/**',
    '* /api/v1/internal/**',
    '* /v1/**',
    'POST /api/webhooks/stripe',
    'POST /api/admin/reconcile',
  ),
  ...because('a repair of repositories across the whole platform', 'POST /api/v1/platform/transferred-repositories/{}/repair'),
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

interface Pattern {
  readonly method: string;
  readonly parts: readonly string[];
}

const patternOf = (method: string, path: string): Pattern => ({ method, parts: segmentsOf(path.split('/')) });

const ALLOWED = SSO_ALLOWED.map(({ method, path }) => patternOf(method, path));
const REFUSED = SSO_REFUSED.map(({ method, path }) => patternOf(method, path));
const REFUSED_READS = REFUSED.filter((rule) => rule.method === 'GET');

function matches({ method, parts }: Pattern, asked: string, segments: readonly string[]): boolean {
  if (method !== '*' && method !== asked) return false;
  const below = parts.at(-1) === '**';
  const fixed = below ? parts.slice(0, -1) : parts;
  if (below ? segments.length < fixed.length : segments.length !== fixed.length) return false;
  return fixed.every((part, i) => part === '{}' || part === segments[i]);
}

/**
 * True when a single sign-on session must be refused this request. A write goes through only when every spelling of its
 * path is on the allowed list and none is on the refused one. A read goes through, unless the refused list names it.
 */
export function refusedInSsoSession(method: string, pathname: string): boolean {
  const asked = method.toUpperCase();
  const forms = spellings(pathname);
  if (READS.has(asked)) {
    // apps/api answers HEAD with its GET handler.
    const read = asked === 'HEAD' ? 'GET' : asked;
    return (forms ?? []).some((segments) => REFUSED_READS.some((rule) => matches(rule, read, segments)));
  }
  if (forms === undefined) return true;
  return !forms.every(
    (segments) => ALLOWED.some((rule) => matches(rule, asked, segments)) && !REFUSED.some((rule) => matches(rule, asked, segments)),
  );
}

const CHAT_CREATES = [patternOf('POST', '/api/workspaces/{}/chats'), patternOf('POST', '/api/workspaces/{}/chats/channels')];

/**
 * The workspaces a write would begin a chat in, one for each way its path may be read; empty for every other write. A
 * single sign-on session begins chats only in its own organization.
 */
export function chatWorkspaces(method: string, pathname: string): string[] {
  const asked = method.toUpperCase();
  return (spellings(pathname) ?? [])
    .filter((segments) => CHAT_CREATES.some((rule) => matches(rule, asked, segments)))
    .map((segments) => segments[2]!);
}

type Body = Readonly<Record<string, unknown>>;

/** Anything but `true`, where the field is named at all: apps/api decides what else it would take. */
const notPrivate = (body: Body) => 'isPrivate' in body && body['isPrivate'] !== true;

/**
 * The writes that can make a repository public, each with what in its body does. A public repository outlives the
 * session and cannot be taken back. Making one private stays allowed.
 */
const PUBLISHING = [
  { ...patternOf('PATCH', `${REPO}/visibility`), publishes: (body: Body) => body['visibility'] !== 'private' },
  { ...patternOf('PATCH', REPO), publishes: notPrivate },
  { ...patternOf('POST', '/api/v1/repositories'), publishes: notPrivate },
];

/** Far above any repository's settings, and below what apps/api reads. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * For a write that could make a repository public, the question to ask of the request in a single sign-on session:
 * would this one? A body that cannot be read here counts as one that would. Undefined for every other write.
 */
export function publishingCheck(method: string, pathname: string): ((request: Request) => Promise<boolean>) | undefined {
  const forms = spellings(pathname) ?? [];
  const rules = PUBLISHING.filter((rule) => forms.some((segments) => matches(rule, method.toUpperCase(), segments)));
  if (rules.length === 0) return undefined;
  return async (request) => {
    // apps/api would inflate a compressed body and decode other character sets, which this cannot check.
    const encoding = request.headers.get('content-encoding')?.trim().toLowerCase();
    const charset = /charset\s*=\s*"?([^";,\s]+)/i.exec(request.headers.get('content-type') ?? '')?.[1]?.toLowerCase();
    if ((encoding && encoding !== 'identity') || (charset && charset !== 'utf-8')) return true;
    const text = await boundedText(request.clone());
    if (text === undefined) return true;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return true;
    }
    return typeof body !== 'object' || body === null || Array.isArray(body) || rules.some((rule) => rule.publishes(body as Body));
  };
}

/** The body as text, or undefined when it is longer than the bound. Reads a copy: the request is passed on as it came. */
async function boundedText(copy: Request): Promise<string | undefined> {
  if (copy.body === null) return '';
  const decoder = new TextDecoder();
  let text = '';
  let length = 0;
  for await (const chunk of copy.body as ReadableStream<Uint8Array>) {
    length += chunk.byteLength;
    if (length > MAX_BODY_BYTES) return undefined;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
