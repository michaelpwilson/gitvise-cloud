import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { httpEnv } from './support/bindings';

const AUDIT_KEY = 'MC4CAQAwBQYDK2VwBCIEIExampleOnlyNotARealKey';

describe('GET /api/health', () => {
  it('reports audit signing as configured, and never returns the key', async () => {
    const response = await app.request('/api/health', {}, httpEnv({ AUDIT_SIGNING_KEY: AUDIT_KEY }));
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ ok: true, auditSigningConfigured: true });
    expect(body).not.toContain(AUDIT_KEY);
  });

  it('reports audit signing as not configured when the secret is unset', async () => {
    const response = await app.request('/api/health', {}, httpEnv({ AUDIT_SIGNING_KEY: undefined }));
    expect(await response.json()).toEqual({ ok: true, auditSigningConfigured: false });
  });
});
