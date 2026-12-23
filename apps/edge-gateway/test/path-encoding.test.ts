import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { fetchFromWebWorker } from '../src/web-entry';
import { httpEnv } from './support/bindings';

const ORIGIN = 'https://api.gitvise.com';
const REFUSAL = { error: { code: 'BAD_PATH', message: 'path is encoded where it need not be' } };

/** An env whose apps/api records every URL forwarded to it. */
function recording(seen: string[]): GatewayEnv {
  const container = {
    getByName: () => ({
      fetch: async (request: Request): Promise<Response> => {
        seen.push(request.url);
        return new Response('ok');
      },
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'];
  return httpEnv({ GitViseApiContainer: container });
}

describe('a path encoded where it need not be', () => {
  it.each([
    '/o/r/info/%72efs?service=git-upload-pack',
    '/o/r/git-%75pload-pack',
    '/o/r/git-receive%2Dpack',
    '/o/r.git/info%5Crefs',
    '/api/v1/repositories/%61/issues',
    '/api/%68ealth',
    '/v1/%6demory/search',
    '/%69nternal/auth/passkey/verify',
  ])('is refused and not forwarded: %s', async (path) => {
    const seen: string[] = [];
    const response = await app.request(`${ORIGIN}${path}`, {}, recording(seen));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(REFUSAL);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(seen).toEqual([]);
  });

  it('is refused on the way in from the web Worker too', async () => {
    const seen: string[] = [];
    const response = await fetchFromWebWorker(new Request(`${ORIGIN}/o/r/git-%75pload-pack`, { method: 'POST' }), recording(seen));
    expect(response.status).toBe(400);
    expect(seen).toEqual([]);
  });

  it('is exactly a letter, a digit, "-", "_", "." or a backslash, over all 256 codes in either case', async () => {
    const env = recording([]);
    const wrong: string[] = [];
    for (let code = 0; code < 256; code += 1) {
      const hex = code.toString(16).padStart(2, '0');
      const needless = /^[A-Za-z0-9\-_.\\]$/.test(String.fromCharCode(code));
      for (const sent of new Set([hex, hex.toUpperCase()])) {
        const response = await app.request(`${ORIGIN}/o/r/a%${sent}b`, {}, env);
        if ((response.status === 400) !== needless) wrong.push(`%${sent} ${response.status}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each([
    '/o/r.git/info/refs?service=git-upload-pack',
    '/api/v1/repositories/r1/branches/feature%2Fx',
    '/o/r/blob/main/%C3%A9.txt',
    '/o/r/blob/main/a%20b',
    '/o/r/blob/main/file%7E1',
    '/o/r/blob/main/a%23b%25c',
    '/o/r/blob/main/x?path=%72eadme',
  ])('leaves this one alone and forwards it as sent: %s', async (path) => {
    const seen: string[] = [];
    const response = await app.request(`${ORIGIN}${path}`, {}, recording(seen));
    expect(response.status).toBe(200);
    expect(seen).toEqual([`${ORIGIN}${path}`]);
  });
});
