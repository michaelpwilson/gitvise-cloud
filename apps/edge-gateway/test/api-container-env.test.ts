import { describe, expect, it, vi } from 'vitest';
import { apiContainerEnv, auditSigningConfigured } from '../src/api-container';
import type { GatewayEnv } from '../src/env';

const AUDIT_KEY = 'MC4CAQAwBQYDK2VwBCIEIExampleOnlyNotARealKey';

const base = {
  CLOUDFLARE_GATEWAY_URL: 'https://api.gitvise.com',
  INTERNAL_GATEWAY_SECRET: 'internal-secret',
  WEBAUTHN_RP_ID: 'web.gitvise.com',
  WEBAUTHN_RP_NAME: 'Galelight',
  WEBAUTHN_ORIGINS: 'https://web.gitvise.com',
} as unknown as GatewayEnv;

describe('apiContainerEnv', () => {
  it('passes the WebAuthn relying party through, so passkeys do not fall back to localhost', () => {
    const env = apiContainerEnv(base);
    expect(env.WEBAUTHN_RP_ID).toBe('web.gitvise.com');
    expect(env.WEBAUTHN_RP_NAME).toBe('Galelight');
    expect(env.WEBAUTHN_ORIGINS).toBe('https://web.gitvise.com');
  });

  it('keeps every origin on the RP ID host, which apps/api checks at boot', () => {
    const env = apiContainerEnv(base);
    const host = new URL(env.WEBAUTHN_ORIGINS).hostname;
    expect(host === env.WEBAUTHN_RP_ID || host.endsWith(`.${env.WEBAUTHN_RP_ID}`)).toBe(true);
  });

  it('keeps the existing container settings', () => {
    const env = apiContainerEnv(base);
    expect(env.PORT).toBe('3000');
    expect(env.GITVISE_RUNTIME).toBe('cloudflare');
    expect(env.CLOUDFLARE_GATEWAY_URL).toBe('https://api.gitvise.com');
    expect(env.INTERNAL_GATEWAY_SECRET).toBe('internal-secret');
  });

  it('sends blank strings, not undefined, when a WebAuthn var is unset', () => {
    const env = apiContainerEnv({} as GatewayEnv);
    expect(env.WEBAUTHN_RP_ID).toBe('');
    expect(env.WEBAUTHN_ORIGINS).toBe('');
  });

  it('tells apps/api that Usage Credits are enforced only when the gateway itself enforces them', () => {
    const flag = (value: string | undefined) => apiContainerEnv({ ...base, USAGE_CREDITS_ENFORCED: value } as GatewayEnv).USAGE_CREDITS_ENFORCED;
    expect(flag('true')).toBe('true');
    expect(flag('false')).toBeUndefined();
    expect(flag('TRUE')).toBeUndefined();
    expect(flag(undefined)).toBeUndefined();
  });

  it('forwards the audit signing key from the gateway secret to the apps/api container', () => {
    const env = apiContainerEnv({ ...base, AUDIT_SIGNING_KEY: AUDIT_KEY } as GatewayEnv);
    expect(env.AUDIT_SIGNING_KEY).toBe(AUDIT_KEY);
  });

  it('forwards the secrets encryption key, so repository secrets and webhook signing secrets work in the container', () => {
    const key = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    expect(apiContainerEnv({ ...base, SECRETS_ENCRYPTION_KEY: ` ${key} ` } as GatewayEnv).SECRETS_ENCRYPTION_KEY).toBe(key);
  });

  it('leaves the secrets encryption key out when it is unset or blank, so apps/api fails closed with 503', () => {
    expect('SECRETS_ENCRYPTION_KEY' in apiContainerEnv(base)).toBe(false);
    expect('SECRETS_ENCRYPTION_KEY' in apiContainerEnv({ ...base, SECRETS_ENCRYPTION_KEY: '  ' } as GatewayEnv)).toBe(false);
  });

  it('forwards the GitHub OAuth app to the apps/api container when all three values are set', () => {
    const env = apiContainerEnv({
      ...base,
      GITHUB_OAUTH_CLIENT_ID: ' Iv1.exampleclientid ',
      GITHUB_OAUTH_CLIENT_SECRET: 'example-only-not-a-real-secret',
      GITHUB_OAUTH_REDIRECT_URI: 'https://web.gitvise.com/api/auth/github/callback',
    } as GatewayEnv);
    expect(env.GITHUB_OAUTH_CLIENT_ID).toBe('Iv1.exampleclientid');
    expect(env.GITHUB_OAUTH_CLIENT_SECRET).toBe('example-only-not-a-real-secret');
    expect(env.GITHUB_OAUTH_REDIRECT_URI).toBe('https://web.gitvise.com/api/auth/github/callback');
  });

  it('leaves every GitHub OAuth value out unless all three are set, so apps/api reports GitHub sign-in as not configured', () => {
    const complete = {
      GITHUB_OAUTH_CLIENT_ID: 'Iv1.exampleclientid',
      GITHUB_OAUTH_CLIENT_SECRET: 'example-only-not-a-real-secret',
      GITHUB_OAUTH_REDIRECT_URI: 'https://web.gitvise.com/api/auth/github/callback',
    };
    const names = Object.keys(complete) as (keyof typeof complete)[];
    const forwarded = (env: object) => names.filter((name) => name in apiContainerEnv(env as GatewayEnv));
    expect(forwarded(base)).toEqual([]);
    for (const missing of names) {
      expect(forwarded({ ...base, ...complete, [missing]: undefined })).toEqual([]);
      expect(forwarded({ ...base, ...complete, [missing]: '  ' })).toEqual([]);
    }
  });

  it('sends a blank audit key when the secret is unset, so apps/api reports it as missing', () => {
    expect(apiContainerEnv(base).AUDIT_SIGNING_KEY).toBe('');
  });

  it('forwards the Stripe key, Pro price, and billing return URL that apps/api needs to start a Pro trial', () => {
    const env = apiContainerEnv({
      ...base,
      STRIPE_SECRET_KEY: 'sk_test_example',
      STRIPE_PRICE_PRO: 'price_pro_example',
      BILLING_RETURN_URL: 'https://web.gitvise.com/billing',
    } as GatewayEnv);
    expect(env.STRIPE_SECRET_KEY).toBe('sk_test_example');
    expect(env.STRIPE_PRICE_PRO).toBe('price_pro_example');
    expect(env.BILLING_RETURN_URL).toBe('https://web.gitvise.com/billing');
  });

  it('omits Stripe values when unset or blank, so apps/api reports billing as not configured instead of using an empty key', () => {
    const env = apiContainerEnv({ ...base, STRIPE_SECRET_KEY: '  ', STRIPE_PRICE_PRO: '' } as GatewayEnv);
    expect('STRIPE_SECRET_KEY' in env).toBe(false);
    expect('STRIPE_PRICE_PRO' in env).toBe(false);
    expect('BILLING_RETURN_URL' in env).toBe(false);
  });
});

describe('auditSigningConfigured', () => {
  it('is true when the key is set', () => {
    expect(auditSigningConfigured({ AUDIT_SIGNING_KEY: AUDIT_KEY })).toBe(true);
  });

  it('is false when the key is unset or blank', () => {
    expect(auditSigningConfigured({})).toBe(false);
    expect(auditSigningConfigured({ AUDIT_SIGNING_KEY: '   ' })).toBe(false);
  });
});

describe('the API container instance', () => {
  it('is one name whatever the flag says, so two containers never write the same repositories', async () => {
    const { apiContainer } = await import('../src/api-container');
    const names: string[] = [];
    const namespace = { getByName: (name: string) => names.push(name) } as unknown as GatewayEnv['GitViseApiContainer'];
    apiContainer({ GitViseApiContainer: namespace, USAGE_CREDITS_ENFORCED: 'true' } as GatewayEnv);
    apiContainer({ GitViseApiContainer: namespace } as GatewayEnv);
    expect(names).toEqual(['api-9', 'api-9']);
  });
});

describe('apiContainerEnv and the platform workspace', () => {
  const workspace = (value: string | undefined) => apiContainerEnv({ ...base, FEEDBACK_PLATFORM_WORKSPACE_ID: value } as GatewayEnv);

  it('passes it to apps/api, whose platform admins are that workspace’s owners and admins', () => {
    expect(workspace(' 33333333-3333-4333-8333-333333333333 ').FEEDBACK_PLATFORM_WORKSPACE_ID).toBe('33333333-3333-4333-8333-333333333333');
  });

  it.each([undefined, '', '  '])('leaves it out when it is %j, so nobody is a platform admin', (value) => {
    expect('FEEDBACK_PLATFORM_WORKSPACE_ID' in workspace(value)).toBe(false);
  });
});

describe('a platform workspace that is no organization id', () => {
  const workspace = (value: string) => apiContainerEnv({ ...base, FEEDBACK_PLATFORM_WORKSPACE_ID: value } as GatewayEnv);

  it('accepts the id of a hosted organization', () => {
    expect(workspace('org-0123456789abcdef').FEEDBACK_PLATFORM_WORKSPACE_ID).toBe('org-0123456789abcdef');
  });

  it('is left out, and said once without the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const value of ['gitvise', 'org-', 'org-xyz', '33333333', 'gitvise']) {
      expect('FEEDBACK_PLATFORM_WORKSPACE_ID' in workspace(value)).toBe(false);
    }
    expect(warn.mock.calls).toEqual([[{ event: 'platform_workspace.invalid' }]]);
    warn.mockRestore();
  });
});
