import type { GatewayEnv } from '../env';

/**
 * The link a preview is served at, and who may use it.
 *
 * A link is `/pr-preview/<pull request id>/<token>/` or `/repo-preview/<repository id>/<token>/` on the preview
 * host. Its token is an HMAC under a key kept only for preview links. That key is derived from the gateway's internal
 * secret with a label, so no new secret is needed and the internal secret itself never signs a link.
 *
 * The token is bound to a nonce the gateway stores per preview (`LinkRecord`). The nonce is made when a pull request's
 * first preview after an open or reopen starts, and removed when the pull request closes or merges, so an old link
 * stops working then. A link with no stored nonce fails here, before any container or apps/api is asked.
 *
 * A public repository's preview is opened by that token alone (the durable token). A private repository's is not:
 * it needs a viewer token, which apps/api mints for a signed-in member who can read the repository, and which stops
 * working after `VIEWER_LINK_TTL_SECONDS`. The viewer token travels in the path, not in a cookie: a preview's page is
 * sandboxed without an origin, and browsers do not send a host's cookies with such a page's own requests.
 */

export type PreviewKind = 'pull' | 'repo';

export interface PreviewTarget {
  readonly kind: PreviewKind;
  /** The pull request id, or the repository id. */
  readonly id: string;
}

export const PREVIEW_PATH_PREFIX: Readonly<Record<PreviewKind, string>> = { pull: '/pr-preview/', repo: '/repo-preview/' };

/** How long a private repository's viewer link works. apps/api's copy must match (preview-viewer-link.ts). */
export const VIEWER_LINK_TTL_SECONDS = 30 * 60;

/** Must match apps/api's PREVIEW_LINK_KEY_LABEL: both sides derive the same key from the same internal secret. */
const KEY_LABEL = 'gitvise preview link key v1';
const DURABLE_HEX = 32;
const VIEWER_HEX = 40;
const LINK = /^\/(pr|repo)-preview\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{32}|[0-9a-f]{40})(\/.*)?$/i;

export interface LinkRecord {
  readonly nonce: string;
  /** The PreviewContainer's name. */
  readonly container: string;
  /** True for a private repository: the durable token alone does not open the preview. */
  readonly private: boolean;
}

export interface ParsedLink {
  readonly target: PreviewTarget;
  readonly token: string;
  /** The path inside the app, starting with `/`, or undefined for the link without its trailing slash. */
  readonly rest: string | undefined;
  /** The link's own prefix, with its trailing slash. */
  readonly base: string;
}

export function parsePreviewPath(pathname: string): ParsedLink | undefined {
  const match = LINK.exec(pathname);
  if (match === null) return undefined;
  const kind: PreviewKind = (match[1] ?? '').toLowerCase() === 'pr' ? 'pull' : 'repo';
  const id = (match[2] ?? '').toLowerCase();
  const token = (match[3] ?? '').toLowerCase();
  return { target: { kind, id }, token, rest: match[4], base: `${PREVIEW_PATH_PREFIX[kind]}${id}/${token}/` };
}

async function hmacHex(key: CryptoKey, text: string): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function importHmacKey(raw: BufferSource): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

/** The key preview links are signed with: HMAC(internal secret, label). */
export async function previewLinkKey(internalSecret: string): Promise<CryptoKey> {
  const root = await importHmacKey(new TextEncoder().encode(internalSecret));
  return importHmacKey(await crypto.subtle.sign('HMAC', root, new TextEncoder().encode(KEY_LABEL)));
}

/** The token in the link a pull request or repository page stores. */
export async function durableLinkToken(key: CryptoKey, target: PreviewTarget, nonce: string): Promise<string> {
  return (await hmacHex(key, `preview-link-v2\n${target.kind}\n${target.id.toLowerCase()}\n${nonce}`)).slice(0, DURABLE_HEX);
}

/** A viewer token that works until `expiresAtSeconds`: eight hex digits of expiry, then the MAC. */
export async function viewerLinkToken(key: CryptoKey, target: PreviewTarget, durable: string, expiresAtSeconds: number): Promise<string> {
  const expiry = Math.floor(expiresAtSeconds).toString(16).padStart(8, '0');
  const mac = await hmacHex(key, `preview-viewer-v1\n${target.kind}\n${target.id.toLowerCase()}\n${durable}\n${expiry}`);
  return `${expiry}${mac.slice(0, VIEWER_HEX - 8)}`;
}

export type LinkVerdict = 'ok' | 'bad' | 'needs-viewer' | 'expired';

/**
 * Whether `token` opens the preview `record` describes, now. `needs-viewer` is the right durable token on a private
 * repository's preview; `expired` is a viewer token that was right and is past its time.
 */
export async function verifyLinkToken(
  key: CryptoKey,
  target: PreviewTarget,
  record: LinkRecord,
  token: string,
  nowSeconds: number,
): Promise<LinkVerdict> {
  const durable = await durableLinkToken(key, target, record.nonce);
  if (token.length === DURABLE_HEX) {
    if (!sameText(token, durable)) return 'bad';
    return record.private ? 'needs-viewer' : 'ok';
  }
  if (token.length !== VIEWER_HEX) return 'bad';
  const expiresAt = Number.parseInt(token.slice(0, 8), 16);
  if (!Number.isFinite(expiresAt) || !sameText(token, await viewerLinkToken(key, target, durable, expiresAt))) return 'bad';
  // A viewer token is never valid for longer than the lifetime apps/api gives one.
  if (expiresAt <= nowSeconds || expiresAt > nowSeconds + VIEWER_LINK_TTL_SECONDS + 60) return 'expired';
  return 'ok';
}

function linkEntry(env: Pick<GatewayEnv, 'KV_ENTRIES'>, target: PreviewTarget) {
  return env.KV_ENTRIES.getByName(`preview-link:${target.kind}:${target.id.toLowerCase()}`);
}

function recordOf(raw: string | undefined): LinkRecord | undefined {
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<LinkRecord>;
    if (typeof value.nonce !== 'string' || typeof value.container !== 'string' || typeof value.private !== 'boolean') return undefined;
    return { nonce: value.nonce, container: value.container, private: value.private };
  } catch {
    return undefined;
  }
}

export async function readPreviewLink(env: Pick<GatewayEnv, 'KV_ENTRIES'>, target: PreviewTarget): Promise<LinkRecord | undefined> {
  return recordOf(await linkEntry(env, target).get());
}

/**
 * Makes the preview's link record, or refreshes it. The nonce is kept when a record already exists, so a new build
 * of the same open pull request keeps its link, unless `rotate` asks for a new one.
 */
export async function openPreviewLink(
  env: Pick<GatewayEnv, 'KV_ENTRIES'>,
  target: PreviewTarget,
  options: { readonly container: string; readonly private: boolean; readonly rotate?: boolean },
): Promise<LinkRecord> {
  const current = options.rotate === true ? undefined : await readPreviewLink(env, target);
  const record: LinkRecord = { nonce: current?.nonce ?? crypto.randomUUID(), container: options.container, private: options.private };
  await linkEntry(env, target).put(JSON.stringify(record));
  return record;
}

/** Forgets the preview's nonce: every link made for it stops working. */
export async function closePreviewLink(env: Pick<GatewayEnv, 'KV_ENTRIES'>, target: PreviewTarget): Promise<void> {
  await linkEntry(env, target).delete();
}

/** The durable link for a record, on `origin`. */
export async function durablePreviewUrl(internalSecret: string, origin: URL, target: PreviewTarget, record: LinkRecord): Promise<string> {
  const token = await durableLinkToken(await previewLinkKey(internalSecret), target, record.nonce);
  return `${origin.origin}${PREVIEW_PATH_PREFIX[target.kind]}${target.id.toLowerCase()}/${token}/`;
}

/** Compares two short hex strings without stopping at the first difference. */
function sameText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
