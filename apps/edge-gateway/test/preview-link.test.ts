import { describe, expect, it } from 'vitest';
import {
  VIEWER_LINK_TTL_SECONDS,
  closePreviewLink,
  durableLinkToken,
  durablePreviewUrl,
  openPreviewLink,
  parsePreviewPath,
  previewLinkKey,
  readPreviewLink,
  verifyLinkToken,
  viewerLinkToken,
  type PreviewTarget,
} from '../src/previews/preview-link';
import { TEST_SECRETS, testEnv } from './support/bindings';

const SECRET = TEST_SECRETS.INTERNAL_GATEWAY_SECRET;
const NOW = 1_800_000_000;
const pull = (): PreviewTarget => ({ kind: 'pull', id: crypto.randomUUID() });

describe('preview link tokens', () => {
  it('signs with a key derived from the internal secret, never the secret itself', async () => {
    const target: PreviewTarget = { kind: 'pull', id: '7c9e4dd8-174a-473e-b6d8-56ed2e6ddef6' };
    const token = await durableLinkToken(await previewLinkKey(SECRET), target, 'nonce-1');
    // The same vector is pinned in apps/api (preview-viewer-link.spec.ts): both sides must derive the same token.
    expect(token).toBe('d7b8fa3ace6ac755d31813e22a4c7175');
    const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    expect(token).not.toBe(await durableLinkToken(raw, target, 'nonce-1'));
  });

  it('opens a public preview with the durable token, and no other token', async () => {
    const key = await previewLinkKey(SECRET);
    const target = pull();
    const record = { nonce: 'n1', container: 'pr-x', private: false };
    const token = await durableLinkToken(key, target, 'n1');
    expect(await verifyLinkToken(key, target, record, token, NOW)).toBe('ok');
    expect(await verifyLinkToken(key, target, record, '0'.repeat(32), NOW)).toBe('bad');
    expect(await verifyLinkToken(key, pull(), record, token, NOW)).toBe('bad');
    expect(await verifyLinkToken(key, { ...target, kind: 'repo' }, record, token, NOW)).toBe('bad');
  });

  it('stops working when the nonce changes', async () => {
    const key = await previewLinkKey(SECRET);
    const target = pull();
    const token = await durableLinkToken(key, target, 'first-open');
    expect(await verifyLinkToken(key, target, { nonce: 'after-reopen', container: 'pr-x', private: false }, token, NOW)).toBe('bad');
  });

  it('does not open a private preview with the durable token: that needs a viewer token, which expires', async () => {
    const key = await previewLinkKey(SECRET);
    const target = pull();
    const record = { nonce: 'n1', container: 'pr-x', private: true };
    const durable = await durableLinkToken(key, target, 'n1');
    expect(await verifyLinkToken(key, target, record, durable, NOW)).toBe('needs-viewer');
    const viewer = await viewerLinkToken(key, target, durable, NOW + VIEWER_LINK_TTL_SECONDS);
    expect(viewer).toMatch(/^[0-9a-f]{40}$/);
    expect(await verifyLinkToken(key, target, record, viewer, NOW)).toBe('ok');
    expect(await verifyLinkToken(key, target, record, viewer, NOW + VIEWER_LINK_TTL_SECONDS)).toBe('expired');
    // A token stamped further ahead than apps/api ever stamps one is refused, even with a right MAC.
    const far = await viewerLinkToken(key, target, durable, NOW + 24 * 3600);
    expect(await verifyLinkToken(key, target, record, far, NOW)).toBe('expired');
    // Changing the expiry digits breaks the MAC.
    const stretched = `${(NOW + 2 * VIEWER_LINK_TTL_SECONDS).toString(16).padStart(8, '0')}${viewer.slice(8)}`;
    expect(await verifyLinkToken(key, target, record, stretched, NOW)).toBe('bad');
    // A viewer token for one nonce does not survive a reopen.
    expect(await verifyLinkToken(key, target, { ...record, nonce: 'n2' }, viewer, NOW)).toBe('bad');
  });
});

describe('parsePreviewPath', () => {
  it('reads both kinds of link, and refuses anything else', () => {
    const id = crypto.randomUUID();
    const token = 'a'.repeat(32);
    expect(parsePreviewPath(`/pr-preview/${id}/${token}/assets/app.js`)).toEqual({
      target: { kind: 'pull', id },
      token,
      rest: '/assets/app.js',
      base: `/pr-preview/${id}/${token}/`,
    });
    expect(parsePreviewPath(`/repo-preview/${id}/${'b'.repeat(40)}`)?.target).toEqual({ kind: 'repo', id });
    expect(parsePreviewPath(`/repo-preview/${id}/${'b'.repeat(40)}`)?.rest).toBeUndefined();
    for (const path of [`/pr-preview/${id}/${'a'.repeat(31)}/`, `/pr-preview/not-a-uuid/${token}/`, `/preview/${id}/${token}/`, `/api/pr-preview/${id}/${token}/`]) {
      expect(parsePreviewPath(path), path).toBeUndefined();
    }
  });
});

describe('the stored link record', () => {
  it('keeps its nonce across builds, takes a new one after it is closed, and none is readable in between', async () => {
    const target = pull();
    expect(await readPreviewLink(testEnv, target)).toBeUndefined();
    const first = await openPreviewLink(testEnv, target, { container: 'pr-a', private: false });
    const again = await openPreviewLink(testEnv, target, { container: 'pr-a', private: true });
    expect(again.nonce).toBe(first.nonce);
    expect((await readPreviewLink(testEnv, target))?.private).toBe(true);
    await closePreviewLink(testEnv, target);
    expect(await readPreviewLink(testEnv, target)).toBeUndefined();
    const reopened = await openPreviewLink(testEnv, target, { container: 'pr-a', private: false });
    expect(reopened.nonce).not.toBe(first.nonce);
    expect((await openPreviewLink(testEnv, target, { container: 'pr-a', private: false, rotate: true })).nonce).not.toBe(reopened.nonce);
  });

  it('makes the durable link on the preview origin', async () => {
    const target = pull();
    const record = await openPreviewLink(testEnv, target, { container: 'pr-a', private: false });
    const url = await durablePreviewUrl(SECRET, new URL('https://previews.gitvise.test'), target, record);
    expect(url).toMatch(new RegExp(`^https://previews\\.gitvise\\.test/pr-preview/${target.id}/[0-9a-f]{32}/$`));
  });
});
