// The caching of a project's MAIN origin, decided by the layers a studio child cannot rewrite:
// the hub (studio-proxy.mjs, G-D3 B1 + G-D4 B1′) and, in the cloud, the cells Worker in front of
// the hub (apps/cells/cell-do.mjs, G-D4 SF-2). Pure — Web APIs only, so the Worker imports it too.
//
// THE RULE, by what a response IS (`mainOriginPolicy`). The layer SETS every header it decides;
// it never forwards the layer below's spelling of them (G-D5 B1″, a parser differential: the
// child's `x-no-store` read as `no-store`, its `image/png, text/html` read as an image):
//   - Content-Type is parsed (one media type, exact, lower case) and REWRITTEN to what was
//     classified, so the browser and this module can never read two different types. A list of
//     types, or one that does not parse, is `application/octet-stream`, never stored;
//   - a page (HTML, or no type at all) is never stored: `no-store`;
//   - an exact `no-store` directive from below is honoured — by writing `no-store`, never by
//     passing the string on;
//   - passive media (images other than SVG, fonts, audio, video) keeps the layer below's lifetime
//     and validators — a stale picture runs nothing;
//   - everything else (script, style, JSON, SVG, XML, octet-stream…) is `no-cache`, carries NO
//     validator from below, and is tagged by the layer over the bytes it forwards. One exemption:
//     a name that is a FULL sha-256 (`<64 hex>.<ext>`) keeps a year when the layer has hashed the
//     bytes and they ARE that name (`immutableName`). An 8-hex "looks hashed" name earns nothing —
//     a second preimage of 32 bits costs minutes on a GPU;
//   - every answer carries `X-Content-Type-Options: nosniff`, and every answer that is not the
//     page, a script or a style carries `SANDBOX_CSP` (an SVG, an XML or a typeless body opened
//     as a document runs nothing and is an opaque origin).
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

/** The policy of a main-origin answer that is not the page, a script or a style (B1″ d). */
export const SANDBOX_CSP = "sandbox; default-src 'none'";
/** The lifetime of a name the layer has verified IS its content. */
export const IMMUTABLE = 'public, max-age=31536000, immutable';
/** A name that IS its full sha-256 (`<64 hex>.<ext>`, optionally after a `name.`/`name-` stem). */
export const FULL_SHA_NAME = /(?:^|[.-])([0-9a-f]{64})\.[A-Za-z0-9]+$/;
/** Passive media: a stale copy is only a stale picture. An XML image (SVG) is a document. */
const PASSIVE_ESSENCE = /^(?:image\/(?![^/]*\+xml$)|font\/|audio\/|video\/)/;
/** What the shell loads as a script or a style — the only non-page answers left without a CSP. */
const SCRIPT_OR_STYLE_ESSENCE =
  /^(?:text\/css|(?:text|application)\/(?:x-)?(?:javascript|ecmascript)|text\/jscript|text\/livescript|text\/javascript1\.[0-5])$/;
/** RFC 9110 `token`, for a media type's halves, a parameter value and a directive name. */
const TOKEN = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
/** Extensions whose answer is passive media — the paths a conditional or a range may still reach. */
const PASSIVE_EXT =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|mp4|m4v|mov|webm|mp3|wav|m4a|ogg|oga|aac|flac)$/i;
/** The prefix of a tag this module minted — never a child's. */
const OWN_TAG = '"h-';
/** Statuses a Response may not carry a body with. */
const NULL_BODY_STATUS = new Set([204, 205, 304]);
/** Largest body a layer buffers to hash; past it the answer streams with no validator. */
export const HASH_ETAG_CAP = 8 * 1024 * 1024;

/**
 * G-D2 C1 + G-D3 SF5 — the worker every worker-script fetch on a main origin gets: it takes over,
 * then removes itself. A refusal stops NEW registrations but a failed update check keeps an
 * INSTALLED worker; this body replaces it on its next update check and unregisters it. The hub
 * (server.mjs) and the cells Worker (`mainOriginFetch`) answer with it; the studio child carries
 * the same text (server.ts `serviceWorkerKillSwitch`).
 */
export const SERVICE_WORKER_KILL_SWITCH =
  '// Maude: this origin keeps no service workers. This one removes itself.\n' +
  "self.addEventListener('install', () => self.skipWaiting());\n" +
  "self.addEventListener('activate', (event) => event.waitUntil(self.registration.unregister()));\n";

/** The headers that go with `SERVICE_WORKER_KILL_SWITCH`. */
export const SERVICE_WORKER_KILL_SWITCH_HEADERS = Object.freeze({
  'content-type': 'text/javascript; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
});

function lastSegment(path) {
  return (
    String(path ?? '')
      .split('?')[0]
      .split('/')
      .pop() ?? ''
  );
}

/**
 * B1″ b — the ONE media type of a `Content-Type` value: `null` when there is none, `{ invalid }`
 * when it names several (`image/png, text/html` — Fetch would take the last, a naive check the
 * first) or does not parse, else `{ essence, value }` where `value` is what the layer forwards:
 * the lower-case essence plus a `charset` that is a plain token, and nothing else.
 */
export function parseContentType(header) {
  if (header == null) return null;
  const raw = Array.isArray(header) ? header.join(',') : String(header);
  if (!raw.trim()) return null;
  const [first, ...rest] = raw.split(',');
  if (rest.some((s) => s.trim())) return { invalid: true };
  const [essenceRaw, ...params] = first.split(';');
  const essence = essenceRaw.trim().toLowerCase();
  const halves = essence.split('/');
  if (halves.length !== 2 || !halves.every((h) => TOKEN.test(h))) return { invalid: true };
  let charset = null;
  for (const p of params) {
    const eq = p.indexOf('=');
    if (eq < 0 || p.slice(0, eq).trim().toLowerCase() !== 'charset') continue;
    const v = p
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    if (TOKEN.test(v)) charset = v;
  }
  return { essence, value: charset ? `${essence}; charset=${charset}` : essence };
}

/**
 * B1″ a — the exact directive NAMES of a `Cache-Control` value (comma-split, token-matched, lower
 * case). `x-no-store` is not `no-store`. A quoted value split by a comma can only ADD a name, which
 * makes the layer stricter, never looser.
 */
export function cacheDirectives(header) {
  const out = new Set();
  const raw = Array.isArray(header) ? header.join(',') : String(header ?? '');
  for (const part of raw.split(',')) {
    const name = part.split('=')[0].trim().toLowerCase();
    if (TOKEN.test(name)) out.add(name);
  }
  return out;
}

/**
 * What a layer does with one main-origin answer, from its Content-Type and Cache-Control:
 * `{ cls, contentType, cacheControl, csp }` — `cls` is `'page'` | `'private'` | `'passive'` |
 * `'active'`; `contentType` the type to forward (null: none); `cacheControl` the policy to set
 * (null: passive media keeps the layer below's); `csp` the policy to set (null: keep the one that
 * came — the page's own, or a script's/style's, which governs nothing).
 */
export function mainOriginPolicy(type, cache) {
  const parsed = parseContentType(type);
  if (parsed === null) {
    return { cls: 'page', contentType: null, cacheControl: 'no-store', csp: SANDBOX_CSP };
  }
  if (parsed.invalid) {
    return {
      cls: 'page',
      contentType: 'application/octet-stream',
      cacheControl: 'no-store',
      csp: SANDBOX_CSP,
    };
  }
  const { essence, value } = parsed;
  if (essence === 'text/html') {
    return { cls: 'page', contentType: value, cacheControl: 'no-store', csp: null };
  }
  const csp = SCRIPT_OR_STYLE_ESSENCE.test(essence) ? null : SANDBOX_CSP;
  if (cacheDirectives(cache).has('no-store')) {
    return { cls: 'private', contentType: value, cacheControl: 'no-store', csp };
  }
  if (PASSIVE_ESSENCE.test(essence)) {
    return { cls: 'passive', contentType: value, cacheControl: null, csp };
  }
  return { cls: 'active', contentType: value, cacheControl: 'no-cache', csp };
}

/** `mainOriginPolicy(type, cache).cls` — kept for callers that only need the class. */
export function cacheClass(type, cache) {
  return mainOriginPolicy(type, cache).cls;
}

/** The Cache-Control a layer sets for a class, or null when it keeps what came from below. */
export function cacheControlFor(cls) {
  return cls === 'page' || cls === 'private' ? 'no-store' : cls === 'active' ? 'no-cache' : null;
}

/** Headers a layer removes when it sets the policy: a lifetime and the validators from below. */
export const DROPPED_WHEN_SET = ['expires', 'etag', 'last-modified'];

/**
 * Apply a `mainOriginPolicy` to a header bag through `set(name, value)` / `del(name)` (lower-case
 * names; the caller maps them onto a Node object or a Web `Headers`).
 */
export function applyMainOriginPolicy(policy, { set, del }) {
  if (policy.contentType) set('content-type', policy.contentType);
  else del('content-type');
  set('x-content-type-options', 'nosniff');
  if (policy.csp) set('content-security-policy', policy.csp);
  if (policy.cacheControl) {
    for (const name of DROPPED_WHEN_SET) del(name);
    set('cache-control', policy.cacheControl);
  }
}

/**
 * May a GET/HEAD to `path` carry its conditional headers down? Only to a name that is passive
 * media — and never with a tag this module minted, which no child issued.
 */
export function conditionalsMayPass(path, ifNoneMatch) {
  if (String(ifNoneMatch ?? '').includes(OWN_TAG)) return false;
  return PASSIVE_EXT.test(lastSegment(path));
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

/**
 * The sha-256 of the exact bytes forwarded: `tag` is the strong validator `"h-<base64url>"`,
 * `hex` the digest a full-sha name is compared against (`immutableName`).
 */
export async function contentDigest(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let bin = '';
  let hex = '';
  for (const b of digest) {
    bin += String.fromCharCode(b);
    hex += b.toString(16).padStart(2, '0');
  }
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { tag: `${OWN_TAG}${b64}"`, hex };
}

/** A strong tag over the exact bytes forwarded: `"h-<sha-256, base64url>"`. */
export async function contentEtag(bytes) {
  return (await contentDigest(bytes)).tag;
}

/**
 * B1″ c — may the answer at `path` keep a year? Only when its name is a FULL sha-256 and the
 * layer's own digest of the bytes it forwards (`hex`) IS that name. Nothing else is long-lived
 * unless it is passive media.
 */
export function immutableName(path, hex) {
  const m = FULL_SHA_NAME.exec(lastSegment(path));
  return Boolean(m && hex && m[1] === hex);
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
 * B1″ e — the answer to a worker-script fetch (`Service-Worker: script`, also on every update
 * check), or null for any other request. Web-API form, for the cells Worker.
 */
export function serviceWorkerKillSwitchResponse(request) {
  if (request.headers.get('service-worker') === null) return null;
  return new Response(SERVICE_WORKER_KILL_SWITCH, {
    status: 200,
    headers: SERVICE_WORKER_KILL_SWITCH_HEADERS,
  });
}

/**
 * The Web-API form, for a layer that proxies with `fetch` (the cells Worker): `inbound` is the
 * request as the browser sent it (with its conditionals), `response` what came from below for the
 * request with `conditionalsToDrop` applied. Returns the response the browser gets.
 */
export async function cacheSafeResponse(inbound, response, { cap = HASH_ETAG_CAP } = {}) {
  if (response.status === 101 || response.webSocket) return response;
  const path = new URL(inbound.url).pathname;
  const policy = mainOriginPolicy(
    response.headers.get('content-type'),
    response.headers.get('cache-control')
  );
  const headers = new Headers(response.headers);
  applyMainOriginPolicy(policy, {
    set: (name, value) => headers.set(name, value),
    del: (name) => headers.delete(name),
  });
  const init = { status: response.status, statusText: response.statusText, headers };
  if (NULL_BODY_STATUS.has(response.status)) return new Response(null, init);
  if (
    policy.cls !== 'active' ||
    inbound.method !== 'GET' ||
    response.status !== 200 ||
    !response.body
  ) {
    return new Response(response.body, init);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) return new Response(response.body, init);
  let read;
  let digest;
  try {
    read = await readUpTo(response.body, cap);
    if (read.stream) return new Response(read.stream, init);
    digest = await contentDigest(read.bytes);
  } catch {
    // A body that broke mid-read is this answer's failure, never the caller's (the cell DO's
    // fast path would read a throw as a dead container and start it again).
    return new Response('The project server stopped mid-answer. Try again.\n', {
      status: 502,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': SANDBOX_CSP,
      },
    });
  }
  headers.set('etag', digest.tag);
  if (immutableName(path, digest.hex)) headers.set('cache-control', IMMUTABLE);
  if (etagMatches(inbound.headers.get('if-none-match'), digest.tag)) {
    headers.delete('content-length');
    return new Response(null, { status: 304, headers });
  }
  return new Response(read.bytes, init);
}
