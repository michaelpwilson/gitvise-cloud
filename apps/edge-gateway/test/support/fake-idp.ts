import { exportJWK, generateKeyPair, SignJWT } from 'jose';

/**
 * An OpenID Connect provider as a `fetch` stub: discovery, token and keys, with ID tokens signed by `jose`. Change
 * `claims` or `metadata` to make it answer differently. A value set to undefined is left out of the answer.
 */

export interface IdpCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

export interface FakeIdp {
  readonly fetch: typeof fetch;
  readonly calls: IdpCall[];
  /** Replace the defaults in the next ID token. */
  claims: Record<string, unknown>;
  /** Replace the defaults in the discovery document. */
  metadata: Record<string, unknown>;
}

export async function fakeIdp({ issuer, clientId = 'c' }: { issuer: string; clientId?: string }): Promise<FakeIdp> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
  const base = issuer.replace(/\/$/, '');
  const discovery = new URL(`${base}/.well-known/openid-configuration`).href;

  const idp: FakeIdp = {
    calls: [],
    claims: {},
    metadata: {},
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      idp.calls.push({
        method: init?.method ?? 'GET',
        url,
        headers: new Headers(init?.headers),
        body: init?.body === undefined || init.body === null ? '' : String(init.body),
      });
      const metadata: Record<string, unknown> = {
        issuer,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/keys`,
        response_types_supported: ['code'],
        response_modes_supported: ['query', 'form_post'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        ...idp.metadata,
      };
      if (url === discovery) return Response.json(metadata);
      if (url === metadata['jwks_uri']) return Response.json(jwks);
      if (url === metadata['token_endpoint']) {
        const now = Math.floor(Date.now() / 1000);
        const token = await new SignJWT({ iss: issuer, sub: 'subject-1', aud: clientId, iat: now, exp: now + 300, ...idp.claims })
          .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
          .sign(privateKey);
        return Response.json({ access_token: 'access', token_type: 'Bearer', id_token: token });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  };
  return idp;
}
