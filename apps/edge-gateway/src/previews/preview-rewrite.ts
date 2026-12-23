/**
 * An app is built to be served from the root, and a preview is served under `/pr-preview/<id>/<token>/`. A page's
 * and a stylesheet's addresses from the root are put under that path here. Addresses a script builds are not: they
 * are the app's own (a build with a relative base avoids them; see preview/package-preview.mjs). An address with a
 * host or a scheme, and a relative one, are never touched.
 */

/** The largest stylesheet held in memory to be rewritten. A larger one is passed on as it is. */
const CSS_MAX_BYTES = 2 * 1024 * 1024;

const URL_ATTRIBUTES = ['src', 'href', 'poster', 'action', 'formaction'] as const;
const SET_ATTRIBUTES = ['srcset', 'imagesrcset'] as const;

export async function underLink(response: Response, base: string): Promise<Response> {
  const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  const encoding = response.headers.get('content-encoding')?.toLowerCase();
  if ((type !== 'text/html' && type !== 'text/css') || response.body === null || response.status === 206) return response;
  if (encoding !== undefined && encoding !== 'identity') return response;
  return type === 'text/html' ? page(response, base) : stylesheet(response, base);
}

function address(value: string, base: string): string {
  // "//host" and "/\host" name another host.
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || value.startsWith(base)) return value;
  return `${base}${value.slice(1)}`;
}

/** A srcset is split as a browser splits it: a `data:` address has commas of its own. */
function addressSet(value: string, base: string): string {
  return value.replace(/([\s,]*)([^\s]*[^\s,])([^,]*)/g, (_all, gap: string, url: string, rest: string) => `${gap}${address(url, base)}${rest}`);
}

function styles(css: string, base: string): string {
  return css.replace(/(url\(\s*["']?|@import\s+["'])(\/[^"')\s]*)/gi, (_all, lead: string, url: string) => `${lead}${address(url, base)}`);
}

/** Rewritten as it streams, so its length and the app's validator no longer describe it. */
function page(response: Response, base: string): Response {
  let styleText = '';
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(element) {
        for (const name of URL_ATTRIBUTES) {
          const value = element.getAttribute(name);
          if (value !== null) element.setAttribute(name, address(value.trimStart(), base));
        }
        for (const name of SET_ATTRIBUTES) {
          const value = element.getAttribute(name);
          if (value !== null) element.setAttribute(name, addressSet(value, base));
        }
        const style = element.getAttribute('style');
        if (style !== null) element.setAttribute('style', styles(style, base));
      },
    })
    .on('style', {
      text(chunk) {
        // A text node may arrive in pieces, and an address may straddle two.
        styleText += chunk.text;
        if (!chunk.lastInTextNode) {
          chunk.remove();
          return;
        }
        chunk.replace(styles(styleText, base), { html: true });
        styleText = '';
      },
    });
  const headers = new Headers(response.headers);
  for (const name of ['content-length', 'etag', 'accept-ranges']) headers.delete(name);
  return rewriter.transform(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
}

async function stylesheet(response: Response, base: string): Promise<Response> {
  if (Number(response.headers.get('content-length') ?? 0) > CSS_MAX_BYTES) return response;
  const [held, passed] = (response.body as ReadableStream<Uint8Array>).tee();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = held.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > CSS_MAX_BYTES) {
      void reader.cancel();
      return new Response(passed, response);
    }
    chunks.push(value);
  }
  void passed.cancel();
  const source = await new Blob(chunks).text();
  const rewritten = styles(source, base);
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  if (rewritten !== source) {
    for (const name of ['etag', 'accept-ranges']) headers.delete(name);
  }
  return new Response(rewritten, { status: response.status, statusText: response.statusText, headers });
}
