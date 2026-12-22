import { describe, expect, it } from 'vitest';
import previewHost from '../../preview-host/src/index';

function gateway() {
  const seen: Request[] = [];
  return {
    seen,
    env: {
      PREVIEWS: {
        fetch: async (request: Request): Promise<Response> => {
          seen.push(request);
          return new Response('from the gateway', { status: 200, headers: { 'content-security-policy': 'sandbox' } });
        },
      },
    },
  };
}

const LINK = `https://previews.gitvise.test/pr-preview/${crypto.randomUUID()}/${'a'.repeat(32)}/`;

describe('the preview host Worker', () => {
  it('hands a preview link to the gateway’s preview entrypoint, with the browser’s address and nothing of the visitor’s identity', async () => {
    const g = gateway();
    const response = await previewHost.fetch(
      new Request(`${LINK}assets/app.js?v=1`, {
        headers: {
          'cf-connecting-ip': '198.51.100.7',
          'x-gitvise-client-ip': '10.0.0.1',
          'x-gitvise-internal-signature': 'forged',
          cookie: 'gitvise_session=secret',
          authorization: 'Bearer secret',
          accept: 'text/javascript',
        },
      }),
      g.env,
    );
    expect(await response.text()).toBe('from the gateway');
    expect(g.seen).toHaveLength(1);
    const sent = g.seen[0] as Request;
    expect(sent.url).toBe(`${LINK}assets/app.js?v=1`);
    expect(sent.headers.get('x-gitvise-client-ip')).toBe('198.51.100.7');
    expect(sent.headers.get('accept')).toBe('text/javascript');
    expect(sent.headers.get('cookie')).toBeNull();
    expect(sent.headers.get('authorization')).toBeNull();
    expect(sent.headers.get('x-gitvise-internal-signature')).toBeNull();
  });

  it('does not let a caller name its own address', async () => {
    const g = gateway();
    await previewHost.fetch(new Request(LINK, { headers: { 'x-gitvise-client-ip': '10.0.0.1' } }), g.env);
    expect(g.seen[0]?.headers.get('x-gitvise-client-ip')).toBeNull();
  });

  it('carries a repository preview link and a request body too', async () => {
    const g = gateway();
    const link = LINK.replace('/pr-preview/', '/repo-preview/');
    await previewHost.fetch(new Request(`${link}api/form`, { method: 'POST', body: 'a=1' }), g.env);
    expect(g.seen[0]?.method).toBe('POST');
    expect(await g.seen[0]?.text()).toBe('a=1');
  });

  it('answers 404 itself for every other path: the gateway’s API cannot be reached through it', async () => {
    const g = gateway();
    for (const path of ['/', '/api/health', '/v1/auth/login', '/internal/kv/x', '/api/admin/jobs', '/pr-previews/x', '/PR-PREVIEW']) {
      const response = await previewHost.fetch(new Request(`https://previews.gitvise.test${path}`), g.env);
      expect(response.status, path).toBe(404);
    }
    expect(g.seen).toEqual([]);
  });
});
