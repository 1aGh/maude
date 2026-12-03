// The caching of a project's MAIN origin, decided by the layers a studio child cannot rewrite:
// the hub (studio-proxy.mjs, G-D3 B1 + G-D4 B1′) and, in the cloud, the cells Worker in front of
// the hub (apps/cells/cell-do.mjs, G-D4 SF-2). Pure — Web APIs only, so the Worker imports it too.
//
// THE RULE, by what a response IS (`cacheClass`):
//   - a page (HTML, or no content type at all) is never stored: `no-store`;
//   - anything that can run or style (script, style, JSON, wasm, XML, SVG…) at a path that is not
//     content-addressed is `no-cache`, and carries NO validator from below;
//   - passive media and content-addressed names keep what the layer below said — a stale picture
//     runs nothing, and a name that is its content cannot go stale.
//
// WHY NO VALIDATOR FROM BELOW (B1′, validator replay). `no-cache` makes the browser revalidate, so
// it stores the bytes with whatever validator came with them. A compromised child answers a
// poisoned bundle with the CLEAN file's own validator (size+mtime, computable by `stat`); after it
// is replaced, the browser asks `If-None-Match: <clean tag>`, the clean child says 304, and the
// poisoned bytes keep running. So for those responses a layer (1) drops the child's `ETag` and
// `Last-Modified`, (2) never forwards `If-None-Match`/`If-Modified-Since` (nor a resumable range)
// for those paths, and (3) answers 304 only against a tag it computed itself over the bytes it
// forwarded (`contentEtag`). A layer never trusts the tag of the layer below: the Worker hashes
// again, so a compromised hub cannot pre-compute the clean tag for poisoned bytes either.
//
// Why a tag and not `no-store`: the shell's bundle and stylesheet are reloaded on every visit; a
// 304 over the network keeps that a header exchange instead of the whole bundle, and the tag is
// the bytes themselves, so it cannot be replayed onto other bytes.

/** A name that IS its content (`<sha8+>.<ext>`, optionally after a `name.`/`name-` stem). */
export const CONTENT_ADDRESSED = /(?:^|[.-])[0-9a-f]{8,64}\.[A-Za-z0-9]+$/;
/** Types that run or style nothing: a stale copy is only a stale picture. */
export const PASSIVE_TYPE =
  /^(?:image\/(?!svg)|font\/|audio\/|video\/|application\/octet-stream\b)/i;
/** Extensions whose answer is passive media — the paths a conditional or a range may still reach. */
const PASSIVE_EXT =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|mp4|m4v|mov|webm|mp3|wav|m4a|ogg|oga|aac|flac)$/i;
/** The prefix of a tag this module minted — never a child's. */
const OWN_TAG = '"h-';
/** Statuses a Response may not carry a body with. */
const NULL_BODY_STATUS = new Set([204, 205, 304]);
/** Largest body a layer buffers to hash; past it the answer streams with no validator. */
export const HASH_ETAG_CAP = 8 * 1024 * 1024;

function lastSegment(path) {
  return (
    String(path ?? '')
      .split('?')[0]
      .split('/')
      .pop() ?? ''
  );
}

/**
 * `'page'` | `'active'` | `'keep'` — what the layer does with a response (see the header).
 * `type` and `cache` are the response's Content-Type and Cache-Control; `path` its request path.
 */
export function cacheClass(type, cache, path) {
  const t = String(type ?? '');
  if (!t || /^text\/html\b/i.test(t)) return 'page';
  if (/\bno-store\b/i.test(String(cache ?? ''))) return 'keep';
  if (PASSIVE_TYPE.test(t) || CONTENT_ADDRESSED.test(lastSegment(path))) return 'keep';
  return 'active';
}

/** The Cache-Control a layer sets for a class, or null when it keeps what came from below. */
export function cacheControlFor(cls) {
  return cls === 'page' ? 'no-store' : cls === 'active' ? 'no-cache' : null;
}

/** Headers a layer removes when it sets the policy: a lifetime and the validators from below. */
export const DROPPED_WHEN_SET = ['expires', 'etag', 'last-modified'];

/**
 * May a GET/HEAD to `path` carry its conditional headers down? Only to a name that is passive
 * media or its own content — and never with a tag this module minted, which no child issued.
 */
export function conditionalsMayPass(path, ifNoneMatch) {
  if (String(ifNoneMatch ?? '').includes(OWN_TAG)) return false;
  const name = lastSegment(path);
  return PASSIVE_EXT.test(name) || CONTENT_ADDRESSED.test(name);
}

/**
 * The request headers a GET/HEAD must lose before it goes down (B1′): `If-None-Match`,
 * `If-Modified-Since`, and — when the range is resumable (`If-Range`) — the range itself, so the
 * answer is the whole current file and never a tail glued onto a stored prefix. Write
 * preconditions (`If-Match`, `If-Unmodified-Since`) are never touched.
 *
 * @returns {string[]} lower-case names to delete (empty when the request may pass as is)
 */
export function conditionalsToDrop({ method, path, get }) {
  if (method !== 'GET' && method !== 'HEAD') return [];
  if (conditionalsMayPass(path, get('if-none-match'))) return [];
  const drop = ['if-none-match', 'if-modified-since'];
  if (get('if-range') != null) drop.push('if-range', 'range');
  return drop;
}

/** Does `If-None-Match` name `tag`? Weak comparison (RFC 9110 §13.1.2): an edge may weaken it. */
export function etagMatches(ifNoneMatch, tag) {
  if (!ifNoneMatch || !tag) return false;
  const bare = (t) => t.trim().replace(/^W\//, '');
  const want = bare(tag);
  return String(ifNoneMatch)
    .split(',')
    .some((t) => bare(t) === want || t.trim() === '*');
}

/** A strong tag over the exact bytes forwarded: `"h-<sha-256, base64url>"`. */
export async function contentEtag(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let bin = '';
  for (const b of digest) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${OWN_TAG}${b64}"`;
}

/** Read a Web stream into one buffer, or give it back whole (`stream`) once it passes `cap`. */
async function readUpTo(body, cap) {
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > cap) {
      const head = chunks;
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const c of head) controller.enqueue(c);
          },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
      };
    }
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { bytes };
}

/**
 * The Web-API form, for a layer that proxies with `fetch` (the cells Worker): `inbound` is the
 * request as the browser sent it (with its conditionals), `response` what came from below for the
 * request with `conditionalsToDrop` applied. Returns the response the browser gets.
 */
export async function cacheSafeResponse(inbound, response, { cap = HASH_ETAG_CAP } = {}) {
  if (response.status === 101 || response.webSocket) return response;
  const path = new URL(inbound.url).pathname;
  const cls = cacheClass(
    response.headers.get('content-type'),
    response.headers.get('cache-control'),
    path
  );
  const control = cacheControlFor(cls);
  if (!control) return response;
  const headers = new Headers(response.headers);
  for (const name of DROPPED_WHEN_SET) headers.delete(name);
  headers.set('cache-control', control);
  const init = { status: response.status, statusText: response.statusText, headers };
  if (NULL_BODY_STATUS.has(response.status)) return new Response(null, init);
  if (cls !== 'active' || inbound.method !== 'GET' || response.status !== 200 || !response.body) {
    return new Response(response.body, init);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) return new Response(response.body, init);
  let read;
  let tag;
  try {
    read = await readUpTo(response.body, cap);
    if (read.stream) return new Response(read.stream, init);
    tag = await contentEtag(read.bytes);
  } catch {
    // A body that broke mid-read is this answer's failure, never the caller's (the cell DO's
    // fast path would read a throw as a dead container and start it again).
    return new Response('The project server stopped mid-answer. Try again.\n', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  headers.set('etag', tag);
  if (etagMatches(inbound.headers.get('if-none-match'), tag)) {
    headers.delete('content-length');
    return new Response(null, { status: 304, headers });
  }
  return new Response(read.bytes, init);
}
