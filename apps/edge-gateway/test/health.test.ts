import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { httpEnv } from './support/bindings';

const AUDIT_KEY = 'MC4CAQAwBQYDK2VwBCIEIExampleOnlyNotARealKey';

describe('GET /api/health', () => {
  it('reports audit signing as configured, and never returns the key', async () => {
    const response = await app.request('/api/health', {}, httpEnv({ AUDIT_SIGNING_KEY: AUDIT_KEY }));
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ ok: true, auditSigningConfigured: true, version: { app: null, gateway: null } });
    expect(body).not.toContain(AUDIT_KEY);
  });

  it('reports audit signing as not configured when the secret is unset', async () => {
    const response = await app.request('/api/health', {}, httpEnv({ AUDIT_SIGNING_KEY: undefined }));
    expect(await response.json()).toEqual({ ok: true, auditSigningConfigured: false, version: { app: null, gateway: null } });
  });

  it('names the commit of each repository it was deployed from', async () => {
    const response = await app.request(
      '/api/health',
      {},
      httpEnv({ APP_COMMIT: '3663ccc5a1b2c3d4e5f60718293a4b5c6d7e8f90', GATEWAY_COMMIT: 'f50ec85aa1b2c3d4e5f60718293a4b5c6d7e8f90' }),
    );
    expect(((await response.json()) as { version: unknown }).version).toEqual({
      app: '3663ccc5a1b2c3d4e5f60718293a4b5c6d7e8f90',
      gateway: 'f50ec85aa1b2c3d4e5f60718293a4b5c6d7e8f90',
    });
  });

  it('marks a build from a checkout with uncommitted changes, and reports anything else as unknown', async () => {
    const dirty = await app.request('/api/health', {}, httpEnv({ APP_COMMIT: '3663ccc5-dirty', GATEWAY_COMMIT: '' }));
    expect(((await dirty.json()) as { version: unknown }).version).toEqual({ app: '3663ccc5-dirty', gateway: null });
    const junk = await app.request('/api/health', {}, httpEnv({ APP_COMMIT: '<script>', GATEWAY_COMMIT: 'main' }));
    expect(((await junk.json()) as { version: unknown }).version).toEqual({ app: null, gateway: null });
  });
});
