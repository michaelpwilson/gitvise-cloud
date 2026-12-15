import { describe, expect, it } from 'vitest';
import { apiContainerEnv, auditSigningConfigured } from '../src/api-container';
import type { GatewayEnv } from '../src/env';

const AUDIT_KEY = 'MC4CAQAwBQYDK2VwBCIEIExampleOnlyNotARealKey';

const base = {
  CLOUDFLARE_GATEWAY_URL: 'https://api.gitvise.com',
  INTERNAL_GATEWAY_SECRET: 'internal-secret',
  WEBAUTHN_RP_ID: 'web.gitvise.com',
  WEBAUTHN_RP_NAME: 'GitStrand',
  WEBAUTHN_ORIGINS: 'https://web.gitvise.com',
} as unknown as GatewayEnv;

describe('apiContainerEnv', () => {
  it('passes the WebAuthn relying party through, so passkeys do not fall back to localhost', () => {
    const env = apiContainerEnv(base);
    expect(env.WEBAUTHN_RP_ID).toBe('web.gitvise.com');
    expect(env.WEBAUTHN_RP_NAME).toBe('GitStrand');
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

  it('forwards the audit signing key from the gateway secret to the apps/api container', () => {
    const env = apiContainerEnv({ ...base, AUDIT_SIGNING_KEY: AUDIT_KEY } as GatewayEnv);
    expect(env.AUDIT_SIGNING_KEY).toBe(AUDIT_KEY);
  });

  it('sends a blank audit key when the secret is unset, so apps/api reports it as missing', () => {
    expect(apiContainerEnv(base).AUDIT_SIGNING_KEY).toBe('');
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
