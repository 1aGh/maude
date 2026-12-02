// The egress gate (plan feature-cloud-cell-agent-byok, Task 2.2a; B0 F3; S1 D-B1, D-B2, A-B1,
// D-S3, D-S7).
//
// WHAT IT IS. The agent container has no secrets and no network except a few intercepted
// internal hosts (`anthropic.internal`, `openai.internal`, `gemini.internal`, `cell.internal`).
// The `apps/agent` Worker's outbound handler hands every such request to `gate()`. The gate is
// the ONLY place the person's provider key and the session's agent token exist on the way out,
// so it is built to be the one thing a prompt-injected agent cannot talk into signing a
// request it should not.
//
// THE RULE: REBUILD, NEVER FILTER. The outbound request is made of constants and validated
// pieces, never of the inbound request with things removed:
//   - URL   = a fixed upstream origin + a path that matched an exact allow-list (no `//`, no
//             dot segment, no percent escape, no absolute form) + allow-listed query pairs;
//   - headers = built from an allow-list; no inbound credential, cookie or `Host` is read;
//   - body  = parsed STRICTLY (duplicate keys, escaped key names, BOM, trailing bytes and
//             compressed bodies are refused), copied through a per-provider field allow-list
//             and RE-SERIALIZED, so the provider receives exactly the bytes the gate judged.
//             A tool type, content block or source the allow-list does not know refuses the
//             request, so a server-side tool shipped next month is closed on the day it ships;
//   - the key goes in the provider's own header (Gemini too: never `?key=`);
//   - `redirect: 'manual'`, and any 3xx is a 502 (a followed redirect would carry the key);
//   - no CONNECT: there is no tunnel to a provider, only these handlers.
//
// THE PROJECT COMES FROM THE CONTAINER'S IDENTITY (`session.project`), never from the request:
// a cell path that names another project is refused, and the agent token is the one the
// session holds.
//
// NOTHING IS LOGGED but `{ provider, method, path, status, bytes, reason }` (a fixed code), and
// only validated strings reach it. No header, no body, no error message, no key.
//
// SHAPE.
//   gate(request, { session, keys, fetch, cellOrigin, cellFetch?, log?, meter?, host?, limits? })
//     -> Promise<Response>          (never throws; a refusal is a Response)
//   session = { project, provider, agentToken: () => string | Promise<string> }
//   keys    = (provider, session) => string|null|Promise  |  { get(provider, session) }
//   log     = ({ provider, method, path, status, bytes, reason? }) => void
//   meter   = { admit?(info) -> undefined|true|false|{status,reason}, record?(info) }   (Task 2.6)

import {
  CELL_FORWARD_HEADERS,
  CELL_RESPONSE_HEADERS,
  CELL_ROUTES,
  CREDENTIAL_PARAMS,
  INTERNAL_HOSTS,
  LIMITS,
  PROVIDER_RESPONSE_HEADERS,
  PROVIDERS,
} from './provider-allowlists.mjs';
import { createUsageScanner } from './usage-scan.mjs';

// ------------------------------------------------------------------ refusals

/** A request the gate will not sign. `reason` is a fixed code; it never carries request text. */
export class Refusal extends Error {
  constructor(status, reason, at = null) {
    super(reason);
    this.name = 'Refusal';
    this.status = status;
    this.reason = reason;
    this.at = at;
  }
}
const refuse = (status, reason, at) => {
  throw new Refusal(status, reason, at);
};

const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json',
  'cache-control': 'no-store',
});

function refusalResponse(r) {
  const error = {
    type: 'gate_refused',
    message: 'The egress gate refused this request.',
    reason: r.reason,
  };
  if (r.at) error.at = r.at;
  return new Response(JSON.stringify({ error }), {
    status: r.status,
    headers: { ...JSON_HEADERS, 'x-maude-gate': 'refused' },
  });
}

/** What the agent sees for any provider 401/403, whatever the provider said (S1 D-S7: no echo of a key fragment). */
const PROVIDER_REJECTED_BODY = JSON.stringify({
  type: 'error',
  error: { type: 'authentication_error', message: 'The provider rejected the API key.' },
});
const providerRejected = (status) =>
  new Response(PROVIDER_REJECTED_BODY, {
    status,
    headers: { ...JSON_HEADERS, 'x-maude-gate': 'provider-rejected' },
  });

// ------------------------------------------------------------- strict JSON

/**
 * Validate `text` as JSON with the strictness the gate needs, then build the value.
 *
 * Refused: a BOM or any non-JSON whitespace, trailing bytes, a duplicate key in ANY object
 * (which copy wins differs by parser, and the provider's is undocumented), a key written with
 * a backslash escape (`"type"` defeats every raw-text check), a `__proto__` key, control
 * characters in strings, bad escapes, and nesting past `maxDepth`. The grammar check is a
 * scanner of its own; the value is then built with `JSON.parse`, which accepts nothing the
 * scanner rejected.
 */
export function parseStrictJson(text, { maxDepth = LIMITS.maxJsonDepth } = {}) {
  const n = text.length;
  let i = 0;
  const fail = (code) => refuse(400, `json-${code}`);
  const skip = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const string = (isKey) => {
    i++; // opening quote
    const start = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        const raw = text.slice(start, i);
        i++;
        return raw;
      }
      if (c < 0x20) fail('control');
      if (c === 0x5c) {
        if (isKey) fail('escaped-key');
        const e = text[i + 1];
        if (e === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) fail('escape');
          i += 6;
        } else if (e !== undefined && '"\\/bfnrt'.includes(e)) {
          i += 2;
        } else {
          fail('escape');
        }
        continue;
      }
      i++;
    }
    return fail('unterminated');
  };
  const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const value = (depth) => {
    if (depth > maxDepth) fail('depth');
    skip();
    const c = text[i];
    if (c === '{') {
      i++;
      const seen = new Set();
      skip();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        skip();
        if (text[i] !== '"') fail('syntax');
        const key = string(true);
        if (key === '__proto__') fail('proto-key');
        if (seen.has(key)) fail('duplicate-key');
        seen.add(key);
        skip();
        if (text[i] !== ':') fail('syntax');
        i++;
        value(depth + 1);
        skip();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return;
        }
        fail('syntax');
      }
    }
    if (c === '[') {
      i++;
      skip();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value(depth + 1);
        skip();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return;
        }
        fail('syntax');
      }
    }
    if (c === '"') {
      string(false);
      return;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      NUMBER.lastIndex = i;
      if (!NUMBER.test(text)) fail('number');
      i = NUMBER.lastIndex;
      return;
    }
    for (const lit of ['true', 'false', 'null']) {
      if (text.startsWith(lit, i)) {
        i += lit.length;
        return;
      }
    }
    fail('syntax');
  };
  value(0);
  skip();
  if (i !== n) fail('trailing');
  try {
    return JSON.parse(text);
  } catch {
    return fail('syntax');
  }
}

// ----------------------------------------------------------- body allow-list

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Copy `value` through `node` (see provider-allowlists.mjs). Returns the copy; throws a Refusal. */
function walk(node, value, at) {
  if (node === true) return value;
  switch (node.k) {
    case 'obj': {
      if (!isPlain(value)) refuse(403, 'shape', at);
      const out = {};
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(node.keys, key)) {
          if (node.strict) refuse(403, 'unknown-key', at);
          continue; // not allowed: dropped
        }
        out[key] = walk(node.keys[key], value[key], at ? `${at}.${key}` : key);
      }
      return out;
    }
    case 'tag': {
      if (!isPlain(value)) refuse(403, 'shape', at);
      const tag = value[node.tag];
      if (tag === undefined) {
        if (!node.untagged) refuse(403, 'unknown-type', at);
        return walk(node.untagged, value, at);
      }
      if (typeof tag !== 'string' || !Object.hasOwn(node.variants, tag))
        refuse(403, 'unknown-type', at);
      return walk(node.variants[tag], value, at);
    }
    case 'arr': {
      if (!Array.isArray(value) || value.length > node.max) refuse(403, 'shape', at);
      return value.map((item, idx) => walk(node.of, item, `${at}[${idx}]`));
    }
    case 'strOr':
      return typeof value === 'string' ? value : walk(node.of, value, at);
    case 'enum':
      if (typeof value !== 'string' || !node.values.includes(value)) refuse(403, 'enum', at);
      return value;
    case 'str':
      if (typeof value !== 'string' || value.length > node.max || !node.re.test(value))
        refuse(403, 'string', at);
      return value;
    case 'dataUrl':
      // An image the provider would FETCH is an exfiltration door; only an inline one passes.
      if (typeof value !== 'string' || !value.startsWith(node.prefix))
        refuse(403, 'remote-reference', at);
      return value;
    default:
      return refuse(500, 'allowlist', at);
  }
}

/** Parse, filter and re-serialize a provider request body. Returns `{ text, model, stream }`. */
export function sanitizeBody(cfg, text) {
  const parsed = parseStrictJson(text);
  if (!isPlain(parsed)) refuse(403, 'shape');
  for (const key of cfg.refuse) {
    if (Object.hasOwn(parsed, key)) refuse(403, 'refused-field');
  }
  const out = walk(cfg.body, parsed, '');
  Object.assign(out, cfg.force);
  return {
    text: JSON.stringify(out),
    model: typeof out.model === 'string' ? out.model : null,
    stream: out.stream === true,
  };
}

// ------------------------------------------------------------------- request

const METHOD_RE = /^[A-Z]{3,10}$/;
const SAFE_VALUE_RE = /^[\x20-\x7e]{1,512}$/;
const ACCEPT_RE = /^[A-Za-z0-9*/+.;=, -]{1,200}$/;
const PROVIDER_PATH_RE = /^\/[A-Za-z0-9._:/-]{1,255}$/;
const CELL_PATH_RE = /^\/[A-Za-z0-9._~%:@!$&'()*+,;=/-]{1,1023}$/;
const QUERY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const PROJECT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{8,4096}$/;
const KEY_RE = /^[\x21-\x7e]{1,2048}$/;

/** `http(s)://host[:port]/path?query` into its raw pieces; the path is NOT normalized. */
function splitUrl(raw) {
  const m = /^https?:\/\/([^/?#]*)(\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/i.exec(String(raw ?? ''));
  if (!m) return refuse(400, 'url');
  const authority = m[1].toLowerCase();
  if (authority.includes('@') || authority.includes('[')) refuse(400, 'url');
  return { host: authority.split(':')[0], path: m[2] ?? '/', query: m[3] ?? '' };
}

/** No empty, `.` or `..` segment; the shape the routes need. */
function cleanSegments(path) {
  const parts = path.split('/');
  for (let k = 1; k < parts.length; k++) {
    if (parts[k] === '' || parts[k] === '.' || parts[k] === '..') return false;
  }
  return true;
}

/** A path tail (`/api/file/<rel>`): each segment decodes cleanly and is not a separator, dot segment or NUL. */
function cleanTail(path, prefix) {
  if (!path.startsWith(prefix) || path.length === prefix.length) return false;
  for (const seg of path.slice(prefix.length).split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return false;
    let dec;
    try {
      dec = decodeURIComponent(seg);
    } catch {
      return false;
    }
    if (dec === '' || dec === '.' || dec === '..' || /[/\\\0]/.test(dec)) return false;
  }
  return true;
}

/**
 * The query the outbound URL carries. `allowed` maps a name to the values it may take (an
 * array, or a RegExp). Credential-named parameters are dropped, any other name is refused, and
 * a name given twice is refused.
 */
function buildQuery(rawQuery, allowed) {
  if (!rawQuery) return '';
  const seen = new Set();
  const kept = [];
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const name = eq === -1 ? pair : pair.slice(0, eq);
    const val = eq === -1 ? '' : pair.slice(eq + 1);
    if (!QUERY_NAME_RE.test(name)) refuse(403, 'query');
    const lower = name.toLowerCase();
    if (CREDENTIAL_PARAMS.includes(lower)) continue; // a credential in the URL: dropped, never forwarded
    const rule = Object.hasOwn(allowed, name) ? allowed[name] : null;
    if (!rule || seen.has(name)) refuse(403, 'query');
    const ok = Array.isArray(rule) ? rule.includes(val) : rule.test(val);
    if (!ok) refuse(403, 'query');
    seen.add(name);
    kept.push(`${name}=${val}`);
  }
  return kept.join('&');
}

function matchProviderRoute(cfg, method, path) {
  let pathHit = null;
  for (const route of cfg.routes) {
    const hit = route.path !== undefined ? route.path === path : route.pattern.test(path);
    if (!hit) continue;
    pathHit = route;
    if (route.methods.includes(method)) return route;
  }
  return refuse(pathHit ? 405 : 403, pathHit ? 'method' : 'path');
}

function matchCellRoute(method, path, project) {
  let pathHit = false;
  for (const route of CELL_ROUTES) {
    let hit = false;
    if (route.path !== undefined) hit = route.path === path;
    else if (route.prefix !== undefined) hit = cleanTail(path, route.prefix);
    else {
      const m = route.projectPattern.exec(path);
      if (m && m[1] !== project) refuse(403, 'foreign-project');
      hit = Boolean(m);
    }
    if (!hit) continue;
    pathHit = true;
    if (route.methods.includes(method)) return route;
  }
  return refuse(pathHit ? 405 : 403, pathHit ? 'method' : 'path');
}

/** The body bytes, read with a hard cap. */
async function readCapped(request, max) {
  const cl = request.headers.get('content-length');
  if (cl !== null) {
    if (!/^[0-9]{1,12}$/.test(cl)) refuse(400, 'length');
    if (Number(cl) > max) refuse(413, 'too-large');
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      refuse(413, 'too-large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Re-wrap a stream so its bytes are counted, optionally capped, and `onDone(bytes)` runs once at the end. */
function countingStream(
  body,
  { limit = Infinity, onDone = () => {}, onLimit = () => {}, onChunk = null } = {}
) {
  const reader = body.getReader();
  let bytes = 0;
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      onDone(bytes);
    }
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const r = await reader.read();
        if (r.done) {
          finish();
          controller.close();
          return;
        }
        bytes += r.value.byteLength;
        if (bytes > limit) {
          onLimit();
          reader.cancel().catch(() => {});
          finish();
          controller.error(new Error('too large'));
          return;
        }
        if (onChunk) {
          try {
            onChunk(r.value);
          } catch {
            // a scanner fault never reaches the client's stream
          }
        }
        controller.enqueue(r.value);
      } catch (e) {
        finish();
        controller.error(e);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

async function readTextCapped(response, max) {
  if (!response.body) return '';
  const bytes = await readCapped({ headers: new Headers(), body: response.body }, max);
  return new TextDecoder().decode(bytes);
}

function pickHeaders(from, allow) {
  const out = new Headers();
  for (const [name, val] of from.entries()) {
    const ok = allow.some((a) => (typeof a === 'string' ? a === name : a.test(name)));
    if (ok && SAFE_VALUE_RE.test(val)) out.set(name, val);
  }
  return out;
}

// --------------------------------------------------------------------- gate

function targetOf(options, request) {
  const raw = splitUrl(request.url);
  const host = typeof options.host === 'string' ? options.host.toLowerCase() : raw.host;
  const target = Object.hasOwn(INTERNAL_HOSTS, host) ? INTERNAL_HOSTS[host] : null;
  if (!target) refuse(404, 'host');
  return { ...raw, target };
}

/** CONNECT, TRACE, PATCH and every other verb are refused before the path is even read: there is no tunnel to a provider. */
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE']);
function checkMethod(request, ctx) {
  const method = String(request.method ?? '').toUpperCase();
  if (!METHODS.has(method)) refuse(405, 'method');
  ctx.method = method;
  return method;
}

function checkSession(session) {
  if (!session || typeof session !== 'object') refuse(500, 'session');
  if (
    typeof session.project !== 'string' ||
    !PROJECT_RE.test(session.project) ||
    session.project === '.' ||
    session.project === '..'
  )
    refuse(403, 'session');
}

async function reserve(meter, info) {
  if (!meter || typeof meter.admit !== 'function') return;
  let verdict;
  try {
    verdict = await meter.admit(info);
  } catch {
    refuse(503, 'meter-error'); // a broken meter fails closed
  }
  if (verdict === undefined || verdict === true) return;
  if (verdict && typeof verdict === 'object' && Number.isInteger(verdict.status)) {
    refuse(
      verdict.status,
      typeof verdict.reason === 'string' ? verdict.reason.slice(0, 40) : 'metered'
    );
  }
  refuse(429, 'metered');
}

async function providerRequest(request, options, ctx) {
  const { session, fetch: send, keys } = options;
  const provider = ctx.target;
  const { rawPath: path, rawQuery: query } = ctx;
  const cfg = PROVIDERS[provider];
  ctx.provider = provider;
  if (session.provider !== provider) refuse(403, 'provider-not-enabled');

  const method = checkMethod(request, ctx);
  if (!PROVIDER_PATH_RE.test(path) || path.includes('//') || !cleanSegments(path))
    refuse(403, 'path');
  const route = matchProviderRoute(cfg, method, path);
  ctx.path = path;
  const search = buildQuery(query, route.query);

  // ---- headers: built, never filtered
  const inbound = request.headers;
  const encoding = (inbound.get('content-encoding') ?? 'identity').trim().toLowerCase();
  if (encoding !== 'identity') refuse(415, 'encoding');
  const ctype = (inbound.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') refuse(415, 'content-type');

  const headers = new Headers();
  headers.set('content-type', 'application/json');
  const accept = inbound.get('accept');
  if (cfg.forward.includes('accept') && accept !== null && ACCEPT_RE.test(accept))
    headers.set('accept', accept);
  for (const [name, val] of Object.entries(cfg.fixedHeaders)) headers.set(name, val);
  if (cfg.versionHeader) {
    const v = inbound.get(cfg.versionHeader.name);
    if (v !== null) {
      if (!cfg.versionHeader.allowed.includes(v.trim())) refuse(403, 'header-value');
      headers.set(cfg.versionHeader.name, v.trim());
    }
  }
  if (cfg.listHeader) {
    const raw = inbound.get(cfg.listHeader.name);
    if (raw !== null) {
      const items = [
        ...new Set(
          raw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        ),
      ];
      for (const item of items) if (!cfg.listHeader.allowed.includes(item)) refuse(403, 'beta');
      if (items.length) headers.set(cfg.listHeader.name, items.join(','));
    }
  }
  headers.set('user-agent', 'maude-agent-gate');

  // ---- body
  const bytes = await readCapped(request, options.limits.maxBodyBytes);
  ctx.requestBytes = bytes.byteLength;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refuse(400, 'utf8');
  }
  const body = sanitizeBody(cfg, text);

  // ---- the key, only now: a refused request never touches it
  let key;
  try {
    key =
      typeof keys === 'function'
        ? await keys(provider, session)
        : await keys.get(provider, session);
  } catch {
    return refuse(502, 'key-error');
  }
  if (key === null || key === undefined || key === '') refuse(401, 'no-key');
  if (typeof key !== 'string' || !KEY_RE.test(key)) refuse(502, 'bad-key');
  headers.set(cfg.credential.header, cfg.credential.prefix + key);

  await reserve(options.meter, {
    provider,
    session,
    method,
    path,
    model: body.model,
    stream: body.stream,
    requestBytes: bytes.byteLength,
  });

  let upstream;
  try {
    upstream = await send(`${cfg.upstream}${path}${search ? `?${search}` : ''}`, {
      method,
      headers,
      body: body.text,
      redirect: 'manual',
    });
  } catch {
    return refuse(502, 'upstream-error'); // never the error's own text: it can name a URL or a header
  }

  const status = upstream.status;
  if (upstream.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    upstream.body?.cancel().catch(() => {});
    return refuse(502, 'redirect');
  }
  if (!Number.isInteger(status) || status < 200 || status > 599) refuse(502, 'status');
  if (status === 401 || status === 403) {
    upstream.body?.cancel().catch(() => {});
    ctx.reason = 'provider-rejected';
    return providerRejected(status);
  }
  const outHeaders = pickHeaders(upstream.headers, PROVIDER_RESPONSE_HEADERS);
  if (status >= 400) {
    // A small error body: buffered, and replaced if it echoes the key (an OpenAI-style "incorrect key: sk-...").
    let errText = null;
    try {
      errText = await readTextCapped(upstream, options.limits.maxErrorBodyBytes);
    } catch {
      errText = null;
    }
    if (errText === null || errText.includes(key)) {
      ctx.reason = 'provider-rejected';
      return providerRejected(status);
    }
    ctx.bytes = errText.length;
    return new Response(errText, { status, headers: outHeaders });
  }
  // Token usage is read off the bytes as they pass (usage-scan.mjs): no second copy of the stream,
  // and it reaches `meter.record` only, never the log.
  ctx.usageScan = createUsageScanner(provider, upstream.headers.get('content-type'));
  return streamBack(upstream, status, outHeaders, ctx);
}

function streamBack(upstream, status, headers, ctx) {
  if (!upstream.body || status === 204 || status === 304) {
    ctx.bytes = 0;
    return new Response(null, { status, headers });
  }
  ctx.streamed = true;
  const body = countingStream(upstream.body, {
    onChunk: ctx.usageScan ? (chunk) => ctx.usageScan.push(chunk) : null,
    onDone: (n) => {
      ctx.bytes = n;
      ctx.finish();
    },
  });
  return new Response(body, { status, headers });
}

async function cellRequest(request, options, ctx) {
  const { session, cellOrigin } = options;
  const { rawPath: path, rawQuery: query } = ctx;
  ctx.provider = 'cell';
  if (typeof cellOrigin !== 'string' || !/^https?:\/\/[A-Za-z0-9.:-]{1,253}$/.test(cellOrigin))
    refuse(500, 'cell-origin');
  const method = checkMethod(request, ctx);
  if (!CELL_PATH_RE.test(path) || path.includes('//') || !cleanSegments(path)) refuse(403, 'path');
  const route = matchCellRoute(method, path, session.project);
  ctx.path = path;
  const search = buildQuery(query, route.query ?? {});

  let token;
  try {
    token = typeof session.agentToken === 'function' ? await session.agentToken() : null;
  } catch {
    return refuse(502, 'token-error');
  }
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) refuse(502, 'no-token');

  const headers = new Headers();
  for (const name of CELL_FORWARD_HEADERS) {
    const v = request.headers.get(name);
    if (v !== null && SAFE_VALUE_RE.test(v)) headers.set(name, v);
  }
  headers.set('authorization', `Bearer ${token}`);

  const init = { method, headers, redirect: 'manual' };
  let exceeded = false;
  if (method === 'PUT' || method === 'POST' || method === 'DELETE') {
    const cl = request.headers.get('content-length');
    if (cl !== null) {
      if (!/^[0-9]{1,12}$/.test(cl)) refuse(400, 'length');
      if (Number(cl) > options.limits.maxCellBodyBytes) refuse(413, 'too-large');
      headers.set('content-length', cl);
    }
    if (request.body) {
      init.body = countingStream(request.body, {
        limit: options.limits.maxCellBodyBytes,
        onLimit: () => {
          exceeded = true;
        },
      });
      init.duplex = 'half';
    }
  } else if (request.body) {
    refuse(400, 'body');
  }

  await reserve(options.meter, {
    provider: 'cell',
    session,
    method,
    path,
    model: null,
    stream: false,
    requestBytes: Number(request.headers.get('content-length') ?? 0) || 0,
  });

  const send = options.cellFetch ?? options.fetch;
  let upstream;
  try {
    upstream = await send(`${cellOrigin}${path}${search ? `?${search}` : ''}`, init);
  } catch {
    return refuse(exceeded ? 413 : 502, exceeded ? 'too-large' : 'upstream-error');
  }
  const status = upstream.status;
  if (upstream.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    upstream.body?.cancel().catch(() => {});
    return refuse(502, 'redirect');
  }
  if (!Number.isInteger(status) || status < 200 || status > 599) refuse(502, 'status');
  // The cell is ours: its 401/403/409 bodies (a confirm-required card, a stale-hash 409) are the agent's to read.
  return streamBack(upstream, status, pickHeaders(upstream.headers, CELL_RESPONSE_HEADERS), ctx);
}

/**
 * Judge one outbound request from the agent container and, if it passes, make the rebuilt one.
 * Always resolves to a `Response`; the only thing that can throw past here is nothing.
 */
export async function gate(request, options = {}) {
  const opts = { ...options, limits: { ...LIMITS, ...(options.limits ?? {}) } };
  const ctx = {
    target: null,
    rawPath: null,
    rawQuery: '',
    provider: null,
    method: 'OTHER',
    path: null, // the validated path: the only one that may reach the log
    status: 0,
    bytes: 0,
    requestBytes: 0,
    reason: undefined,
    streamed: false,
    usageScan: null, // a provider response's usage scanner (usage-scan.mjs)
    finished: false,
    finish() {
      if (ctx.finished) return;
      ctx.finished = true;
      const entry = {
        provider: ctx.provider,
        method: ctx.method,
        path: ctx.path,
        status: ctx.status,
        bytes: ctx.bytes,
      };
      if (ctx.reason) entry.reason = ctx.reason;
      try {
        opts.log?.(entry);
      } catch {
        // a broken log sink must not break the request
      }
      try {
        const record = { ...entry, session: opts.session, requestBytes: ctx.requestBytes };
        const usage = ctx.usageScan?.result();
        if (usage) record.usage = usage; // exact tokens when the provider said; else the meter's byte proxy
        opts.meter?.record?.(record);
      } catch {
        // same
      }
    },
  };
  try {
    if (typeof opts.fetch !== 'function') refuse(500, 'config');
    checkSession(opts.session);
    const verb = String(request?.method ?? '').toUpperCase();
    if (METHOD_RE.test(verb)) ctx.method = verb;
    const { target, path, query } = targetOf(opts, request);
    ctx.target = target;
    ctx.rawPath = path;
    ctx.rawQuery = query;
    const response =
      target === 'cell'
        ? await cellRequest(request, opts, ctx)
        : await providerRequest(request, opts, ctx);
    ctx.status = response.status;
    if (!ctx.streamed) ctx.finish();
    return response;
  } catch (e) {
    const r = e instanceof Refusal ? e : new Refusal(502, 'internal');
    ctx.status = r.status;
    ctx.reason = r.reason;
    ctx.finish();
    return refusalResponse(r);
  }
}
