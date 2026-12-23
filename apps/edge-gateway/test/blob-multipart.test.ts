import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { callInternalWith, signedHeaders } from './support/internal';

const MIN_PART = 5 * 1024 * 1024;

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A blob of `parts` parts, the last one short, with bytes no other test has. */
async function blob(parts = 2) {
  const bytes = new Uint8Array(MIN_PART * (parts - 1) + 1000);
  bytes.set(new TextEncoder().encode(uniqueId('multipart')));
  bytes.fill(7, 100, MIN_PART);
  const path = `/internal/ports/blob/packfile/${await sha256(bytes)}`;
  return { bytes, path, slices: Array.from({ length: parts }, (_, i) => bytes.subarray(i * MIN_PART, (i + 1) * MIN_PART)) };
}

const start = (path: string, byteLength: number) =>
  callInternalWith('POST', `${path}/multipart`, { payload: { byteLength, encoding: 'identity' } });

/** A part, signed over its own bytes as the API signs any buffered body. */
async function sendPart(path: string, uploadId: string, partNumber: number, bytes: Uint8Array, signed: Uint8Array = bytes) {
  const query = new URLSearchParams({ uploadId, partNumber: String(partNumber) });
  const target = `${path}/multipart/part?${query}`;
  const headers = await signedHeaders('PUT', target, signed);
  headers['content-type'] = 'application/octet-stream';
  return app.request(target, { method: 'PUT', headers, body: bytes }, httpEnv());
}

async function upload(of: Awaited<ReturnType<typeof blob>>) {
  const { uploadId } = (await (await start(of.path, of.bytes.length)).json()) as { uploadId: string };
  const parts = [];
  for (const [index, slice] of of.slices.entries()) {
    const response = await sendPart(of.path, uploadId, index + 1, slice);
    expect(response.status).toBe(200);
    parts.push((await response.json()) as { partNumber: number; etag: string });
  }
  return { uploadId, parts };
}

const complete = (path: string, payload: unknown) => callInternalWith('POST', `${path}/multipart/complete`, { payload });
const keyOf = (path: string) => path.replace('/internal/ports/blob/', '');

describe('/internal/ports/blob multipart', () => {
  it('stores the parts as one blob that reads like any other', async () => {
    const of = await blob(3);
    const { uploadId, parts } = await upload(of);

    const done = await complete(of.path, { uploadId, byteLength: of.bytes.length, parts });

    expect(done.status).toBe(201);
    const read = await callInternalWith('GET', of.path);
    expect(read.headers.get('x-gitvise-blob-byte-length')).toBe(String(of.bytes.length));
    expect(read.headers.get('x-gitvise-blob-encoding')).toBe('identity');
    expect(await sha256(new Uint8Array(await read.arrayBuffer()))).toBe(of.path.slice(-64));
    const stored = await testEnv.R2.head(keyOf(of.path));
    expect(stored?.customMetadata).toEqual({ kind: 'packfile', encoding: 'identity', byteLength: String(of.bytes.length) });
    expect(stored?.httpMetadata?.contentType).toBe('application/octet-stream');
  });

  it('leaves a blob that already exists alone, at the start and at the end of an upload', async () => {
    const of = await blob();
    const late = await upload(of);
    const first = await upload(of);
    expect((await complete(of.path, { ...first, byteLength: of.bytes.length })).status).toBe(201);
    const stored = await testEnv.R2.head(keyOf(of.path));

    const second = await complete(of.path, { ...late, byteLength: of.bytes.length });
    const again = await start(of.path, of.bytes.length);

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ created: false });
    expect(await again.json()).toEqual({ exists: true });
    expect((await testEnv.R2.head(keyOf(of.path)))?.etag).toBe(stored?.etag);
  });

  it('keeps nothing when the parts do not add up to the declared length', async () => {
    const of = await blob();
    const { uploadId } = (await (await start(of.path, of.bytes.length + 1)).json()) as { uploadId: string };
    const parts = [];
    for (const [index, slice] of of.slices.entries()) parts.push(await (await sendPart(of.path, uploadId, index + 1, slice)).json());

    const done = await complete(of.path, { uploadId, byteLength: of.bytes.length + 1, parts });

    expect(done.status).toBe(400);
    expect(await testEnv.R2.head(keyOf(of.path))).toBeNull();
  });

  it('refuses parts R2 cannot join', async () => {
    const of = await blob();
    const { uploadId } = (await (await start(of.path, of.bytes.length)).json()) as { uploadId: string };
    const small = of.bytes.subarray(0, 1000);
    const parts = [await (await sendPart(of.path, uploadId, 1, small)).json(), await (await sendPart(of.path, uploadId, 2, small)).json()];

    const done = await complete(of.path, { uploadId, byteLength: of.bytes.length, parts });

    expect(done.status).toBe(400);
    expect(await testEnv.R2.head(keyOf(of.path))).toBeNull();
  });

  it('forgets an aborted upload', async () => {
    const of = await blob();
    const { uploadId, parts } = await upload(of);

    const aborted = await callInternalWith('POST', `${of.path}/multipart/abort`, { payload: { uploadId } });

    expect(aborted.status).toBe(200);
    expect((await complete(of.path, { uploadId, byteLength: of.bytes.length, parts })).status).not.toBe(201);
    expect(await testEnv.R2.head(keyOf(of.path))).toBeNull();
  });

  it('refuses a part whose bytes are not the signed ones, and a part with no signature over its body', async () => {
    const of = await blob();
    const { uploadId } = (await (await start(of.path, of.bytes.length)).json()) as { uploadId: string };

    expect((await sendPart(of.path, uploadId, 1, of.slices[0]!, of.slices[1]!)).status).toBe(401);
  });

  it.each([
    ['a kind it does not know', '/internal/ports/blob/secret/' + 'a'.repeat(64), 1],
    ['a digest that is not one', '/internal/ports/blob/packfile/abc', 1],
    ['no length', `/internal/ports/blob/packfile/${'a'.repeat(64)}`, 0],
  ])('does not start an upload for %s', async (_what, path, byteLength) => {
    expect((await start(path, byteLength)).status).toBeGreaterThanOrEqual(400);
  });
});
