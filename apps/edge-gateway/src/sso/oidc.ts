import * as client from 'openid-client';
import { ownHostsOf, publicHttpsUrl, SsoUrlError } from './public-fetch';

/**
 * `openid-client` for a team's provider. It does discovery, PKCE and every ID token check, over the safe fetch only.
 * Whatever goes wrong comes out as an `SsoRefused` with a code, which is all that is logged: an error from a provider
 * can carry a URL, a token or an email address.
 */

export class SsoRefused extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SsoRefused';
  }
}

export function refused(code: string): SsoRefused {
  console.warn({ event: 'sso.refused', code });
  return new SsoRefused(code);
}

/** Our own code for the failure, else the library's constant one. Never a message, which a provider may have written. */
function codeOf(error: unknown): string {
  let library: string | undefined;
  for (let cause = error, depth = 0; cause instanceof Error && depth < 5; cause = cause.cause, depth += 1) {
    if (cause instanceof SsoRefused || cause instanceof SsoUrlError) return cause.code;
    const code = (cause as { code?: unknown }).code;
    if (library === undefined && typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) library = code;
  }
  return library ?? 'failed';
}

/** Sign-in hosts of Microsoft that serve any tenant's accounts, or an older token form. None is an issuer to trust. */
const MICROSOFT_SHARED = new Set([
  'sts.windows.net',
  'sts.chinacloudapi.cn',
  'login.windows.net',
  'login.microsoft.com',
  'login.chinacloudapi.cn',
  'login.live.com',
]);
/** Microsoft's consumer accounts: anyone can make one. */
const CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const TENANT_PATH = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/v2\.0$/i;

const MICROSOFT_TENANTED = /^login\.(partner\.)?microsoftonline(-p)?\./;

/** True for a Microsoft sign-in host, where only one directory's own address is an issuer. */
export function microsoftSignIn(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '');
  return MICROSOFT_SHARED.has(host) || MICROSOFT_TENANTED.test(host);
}

export function issuerAllowed(issuer: URL): boolean {
  // With a well-known path in it, openid-client fetches the URL itself and does not compare the issuer.
  if (issuer.protocol !== 'https:' || /[?#]/.test(issuer.href) || issuer.pathname.includes('/.well-known')) return false;
  const host = issuer.hostname.replace(/\.$/, '');
  if (MICROSOFT_SHARED.has(host)) return false;
  if (!MICROSOFT_TENANTED.test(host)) return true;
  // One organization's own directory, by its id: `common`, `organizations` and `consumers` take anyone.
  const tenant = TENANT_PATH.exec(issuer.pathname)?.[1];
  return tenant !== undefined && tenant.toLowerCase() !== CONSUMER_TENANT;
}

/** How the secret is sent to the token endpoint: Basic where the provider takes it, which is also the default. */
function secretMethod(supported: unknown): 'basic' | 'post' | undefined {
  if (supported === undefined) return 'basic';
  if (!Array.isArray(supported)) return undefined;
  if (supported.includes('client_secret_basic')) return 'basic';
  return supported.includes('client_secret_post') ? 'post' : undefined;
}

export function clientAuth(secret: string): client.ClientAuth {
  return (server, metadata, body, headers) => {
    const method = secretMethod(server.token_endpoint_auth_methods_supported);
    if (method === undefined) throw new SsoRefused('no_client_auth');
    const auth = method === 'basic' ? client.ClientSecretBasic(secret) : client.ClientSecretPost(secret);
    return auth(server, metadata, body, headers);
  };
}

/** What we need of a provider, beyond what the library checks. */
function checkMetadata(metadata: client.ServerMetadata, issuer: URL, own: readonly string[]): void {
  // The library lets Microsoft and Azure B2C name another issuer than the one asked for. Nobody may here.
  if (new URL(metadata.issuer).href !== issuer.href) throw new SsoRefused('issuer_mismatch');
  for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) {
    if (typeof endpoint !== 'string') throw new SsoRefused('endpoint_missing');
    publicHttpsUrl(endpoint, own);
  }
  // The provider posts the code to us, so that no code is ever in a URL.
  const modes: unknown = metadata.response_modes_supported;
  if (!Array.isArray(modes) || !modes.includes('form_post')) throw new SsoRefused('no_form_post');
  if (secretMethod(metadata.token_endpoint_auth_methods_supported) === undefined) throw new SsoRefused('no_client_auth');
}

export async function discover(
  c: { issuer: string; clientId: string; clientSecret: string },
  fetchImpl: typeof fetch,
): Promise<client.Configuration> {
  try {
    const own = ownHostsOf(fetchImpl);
    if (own === undefined) throw new SsoRefused('unsafe_fetch');
    const issuer = publicHttpsUrl(c.issuer, own);
    if (!issuerAllowed(issuer)) throw new SsoRefused('issuer_not_allowed');
    const configuration = await client.discovery(issuer, c.clientId, undefined, clientAuth(c.clientSecret), {
      [client.customFetch]: fetchImpl as client.CustomFetch,
      // The ID token's signature is verified against the published keys, not only trusted for having come over TLS.
      execute: [client.enableNonRepudiationChecks],
    });
    checkMetadata(configuration.serverMetadata(), issuer, own);
    return configuration;
  } catch (error) {
    throw refused(codeOf(error));
  }
}
