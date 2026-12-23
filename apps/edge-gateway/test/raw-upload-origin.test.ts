import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { fetchWithConnectionRetry } from '../src/api-container';
import type { GatewayEnv } from '../src/env';
import { httpEnv } from './support/bindings';
import { registerAccount } from './support/auth';

/**
 * The two uploads a signed-in browser sends as raw bytes: a chat attachment and a release file. They are the only
 * session writes that need not be JSON, and only from our own site.
 */

const WEB = 'https://web.example.test';
const GATEWAY = 'https://gateway.example.test';
const ID = '7c9e4dd8-174a-473e-b6d8-56ed2e6ddef6';
const OTHER = '2c1f6a3e-9b7d-4e8a-8f10-5d6c7b8a9e0f';
const PATHS = [`/api/chats/${ID}/attachments?name=a.png`, `/api/v1/repositories/${ID}/releases/${OTHER}/assets?name=a.zip`];
const RAW = 'application/octet-stream';

let received: Request[] = [];
let answer: (request: Request) => Promise<Response> = async () => new Response(null, { status: 201 });

const env: GatewayEnv = httpEnv({
  PUBLIC_APP_URL: `${WEB}/`,
  GitViseApiContainer: {
    getByName: () => ({
      // As the real object does it, so that whatever it would buffer for a retry is buffered here too.
      fetch: (request: Request) =>
        fetchWithConnectionRetry(request, async (sent) => {
          received.push(sent);
          return answer(sent);
        }, () => undefined),
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'],
});

let account: ReturnType<typeof registerAccount> | undefined;

async function send(path: string, options: { method?: string; origin?: string | null; type?: string; body?: BodyInit; headers?: Record<string, string> } = {}) {
  const { cookie } = await (account ??= registerAccount(env));
  const origin = options.origin === undefined ? WEB : options.origin;
  const headers: Record<string, string> = {
    cookie,
    'content-type': options.type ?? RAW,
    ...(origin === null ? {} : { origin }),
    ...options.headers,
  };
  received = [];
  const method = options.method ?? 'POST';
  return app.request(`${GATEWAY}${path}`, { method, headers, ...(method === 'OPTIONS' ? {} : { body: options.body ?? 'bytes' }) }, env);
}

async function refused(path: string, options: Parameters<typeof send>[1]): Promise<void> {
  const response = await send(path, options);
  expect({ path, options, status: response.status }).toEqual({ path, options, status: 415 });
  expect(received).toHaveLength(0);
}

describe.each(PATHS)('a raw upload from a signed-in browser: %s', (path) => {
  it('is forwarded from the web app’s own origin, and from the gateway’s', async () => {
    for (const origin of [WEB, GATEWAY]) {
      const response = await send(path, { origin, headers: { 'content-length': '5' } });
      expect(response.status).toBe(201);
      expect(received).toHaveLength(1);
      expect(await received[0]!.text()).toBe('bytes');
      expect(received[0]!.headers.get('content-length')).toBe('5');
    }
  });

  it('is refused from anywhere else, and with no origin', async () => {
    for (const origin of [null, 'null', 'https://evil.example', `${WEB}.evil.example`, `${WEB}:8443`, 'http://web.example.test']) {
      await refused(path, { origin });
    }
  });

  it('is refused with any other content type', async () => {
    for (const type of ['text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', `${RAW}; charset=utf-8`, `${RAW}, text/plain`]) {
      await refused(path, { type });
    }
  });

  it('is refused with any other method, or a path that is only nearly this one', async () => {
    const [bare] = path.split('?') as [string];
    for (const method of ['PUT', 'PATCH']) await refused(path, { method });
    for (const other of [`${bare}/`, `${bare}/${ID}`, `${bare}x`, `/x${bare}`, bare.replace(ID, 'not-an-id'), bare.replace(ID, `${ID}%2F..`), bare.replace(ID, ID.toUpperCase())]) {
      await refused(other, {});
    }
    // Encoded where it need not be: refused before this rule is reached.
    expect((await send(bare.replace('/api/', '/%61pi/'), {})).status).toBe(400);
    expect(received).toHaveLength(0);
  });

  it('gets no permission to be sent from another site', async () => {
    answer = async () => new Response(null, { status: 404 });
    const response = await send(path, {
      method: 'OPTIONS',
      origin: 'https://evil.example',
      headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    answer = async () => new Response(null, { status: 201 });
    expect([...response.headers.keys()].filter((name) => name.startsWith('access-control-allow'))).toEqual([]);
  });

  it('is streamed: the API has the first bytes before the browser has sent the last', async () => {
    let arrived!: () => void;
    const firstChunkArrived = new Promise<void>((resolve) => (arrived = resolve));
    const chunk = new Uint8Array(64 * 1024);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls += 1;
        if (pulls === 1) return controller.enqueue(chunk);
        await firstChunkArrived;
        controller.enqueue(chunk);
        controller.close();
      },
    });
    let total = 0;
    answer = async (request) => {
      const reader = request.body!.getReader();
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        total += part.value.byteLength;
        arrived();
      }
      return new Response(null, { status: 201 });
    };
    const response = await send(path, { body });
    answer = async () => new Response(null, { status: 201 });
    expect(response.status).toBe(201);
    expect(total).toBe(2 * chunk.byteLength);
  });
});

// The rule never covered DELETE: a cross-site page cannot send one without a preflight. It is forwarded whatever it
// carries, as before, and this change neither widens nor narrows that.
it('a DELETE is judged as it was', async () => {
  const response = await send(`/api/chats/${ID}/attachments/${OTHER}`, { method: 'DELETE', origin: null });
  expect(response.status).toBe(201);
});

it('a session write to any other route still has to be JSON, whatever its origin', async () => {
  for (const path of [`/api/v1/repositories/${ID}/releases`, `/api/chats/${ID}/messages`, '/api/keys']) {
    const response = await send(path, {});
    expect(response.status).toBe(415);
  }
});
