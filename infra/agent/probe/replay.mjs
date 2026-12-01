// Replay what the conformance probe recorded through the egress gate (Task 2.1 S1, Task 2.2a, Task 2.7).
//
// The probe (probe.mjs) records, inside the built image, every request the pinned agent made to its
// model and to the cell. This module judges each one the way production does: through
// `apps/agent/egress-gate.mjs` `gate()` with a recording stand-in for the network. A request passes only if
//
//   1. the gate lets it through (status 2xx from the stand-in),
//   2. what it would send upstream goes to the provider's fixed origin on the same path, with the person's
//      key in the provider's own header and nothing of the agent's credential,
//   3. the rebuilt body keeps EVERYTHING the agent sent, except the fields in `expectDropped` (a field the
//      gate drops on purpose and the agent does not need), so the allow-list can never silently eat a field
//      the agent depends on, and
//   4. every cell request goes through the cell leg (project from the session, agent token added).
//
// Pure data in, report out: the test (apps/agent/test/probe-fixtures.test.mjs) and the image gate
// (scripts/check-agent-image.sh) both call it.

import { gate } from '../../../apps/agent/egress-gate.mjs';

const KEY = 'sk-probe-replay-PERSON-KEY-0123456789abcdef';
const TOKEN = 'mxa1.PROBE-AGENT-TOKEN-0123456789';
const HOSTS = { claude: 'anthropic.internal', codex: 'openai.internal', gemini: 'gemini.internal' };
const PROVIDER_OF = { claude: 'anthropic', codex: 'openai', gemini: 'gemini' };
const UPSTREAM = {
  claude: 'https://api.anthropic.com',
  codex: 'https://api.openai.com',
  gemini: 'https://generativelanguage.googleapis.com',
};
const KEY_HEADER = { claude: 'x-api-key', codex: 'authorization', gemini: 'x-goog-api-key' };
export const CELL_ORIGIN = 'https://cell.example.test';

// --------------------------------------------------------------- path helpers

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Every JSON path of `v` as `a.b[3].c` (leaves and containers). */
export function pathsOf(v, at = '', out = new Set()) {
  if (Array.isArray(v)) {
    out.add(at);
    for (let i = 0; i < v.length; i++) pathsOf(v[i], `${at}[${i}]`, out);
  } else if (isObj(v)) {
    if (at) out.add(at);
    for (const [k, x] of Object.entries(v)) pathsOf(x, at ? `${at}.${k}` : k, out);
  } else out.add(at);
  return out;
}

/** `a.b[3].c` -> `a.b[].c`: an array position is not part of a field's name. */
const generic = (p) => p.replace(/\[\d+\]/g, '[]');

/**
 * The field paths (array positions folded) present in `before` and gone in `after`, as the shortest
 * covering paths: `tools[].cache_control`, not every leaf below it.
 */
export function droppedPaths(before, after) {
  const have = pathsOf(after);
  const gone = [...pathsOf(before)].filter((p) => p && !have.has(p));
  const goneSet = new Set(gone);
  const top = gone.filter((p) => {
    const parent = p.replace(/(\.[^.[\]]+|\[\d+\])$/, '');
    return !(parent !== p && goneSet.has(parent));
  });
  return [...new Set(top.map(generic))].sort();
}

/** Paths present in `after` and absent from `before` (e.g. the forced `store:false`). */
export function addedPaths(before, after) {
  const had = pathsOf(before);
  return [...new Set([...pathsOf(after)].filter((p) => p && !had.has(p)).map(generic))].sort();
}

// ------------------------------------------------------------------- replay

const headersOf = (rec) => {
  const h = new Headers();
  for (const [k, v] of Object.entries(rec.headers?.values ?? {})) {
    // The length of a recorded body is not the length of the one replayed (a fixture is redacted).
    if (/^(content-length|host|connection|transfer-encoding|keep-alive)$/.test(k)) continue;
    try {
      h.set(k, v);
    } catch {
      /* a header name Headers refuses */
    }
  }
  // What the agent presented as its credential is ALWAYS an attacker's choice to the gate: give it the
  // placeholder under the credential header names it used (the gate must delete them all).
  for (const name of Object.keys(rec.headers?.credentials ?? {}))
    h.set(name, 'maude-gate-placeholder');
  return h;
};

/**
 * Judge one recorded model request. `rec` = { method, path, query, headers:{values,credentials}, body }.
 * `expectDropped` = field paths (array positions folded) the gate may drop.
 */
export async function judgeModelRequest(provider, rec, expectDropped = []) {
  const captured = [];
  const fetchStub = async (url, init) => {
    captured.push({ url: String(url), init });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const body = typeof rec.body === 'string' ? rec.body : JSON.stringify(rec.body);
  const url = `http://${HOSTS[provider]}${rec.path}${rec.query ? `?${rec.query}` : ''}`;
  const request = new Request(url, {
    method: rec.method,
    headers: headersOf(rec),
    body: rec.method === 'GET' || rec.method === 'HEAD' ? undefined : body,
  });
  const res = await gate(request, {
    session: { project: 'probe-project', provider: PROVIDER_OF[provider], agentToken: () => TOKEN },
    keys: () => KEY,
    fetch: fetchStub,
    cellOrigin: CELL_ORIGIN,
  });
  const verdict = {
    provider,
    method: rec.method,
    path: rec.path,
    query: rec.query,
    status: res.status,
    problems: [],
    dropped: [],
    added: [],
  };
  if (res.status !== 200) {
    let detail = {};
    try {
      detail = (await res.json()).error ?? {};
    } catch {
      /* not JSON */
    }
    verdict.reason = detail.reason ?? null;
    verdict.at = detail.at ?? null;
    verdict.problems.push(
      `refused ${res.status} ${detail.reason ?? ''}${detail.at ? ` at ${detail.at}` : ''}`
    );
    return verdict;
  }
  const out = captured[0];
  if (!out) {
    verdict.problems.push('the gate answered without calling upstream');
    return verdict;
  }
  const upstream = new URL(out.url);
  if (upstream.origin !== UPSTREAM[provider])
    verdict.problems.push(`upstream origin ${upstream.origin}`);
  if (upstream.pathname !== rec.path) verdict.problems.push(`upstream path ${upstream.pathname}`);
  const sent = new Headers(out.init.headers);
  const want = KEY_HEADER[provider];
  const value = sent.get(want) ?? '';
  if (!value.includes(KEY)) verdict.problems.push(`the key is not in ${want}`);
  for (const name of ['x-api-key', 'authorization', 'x-goog-api-key']) {
    if (name !== want && sent.has(name)) verdict.problems.push(`stray credential header ${name}`);
  }
  if ([...sent.values()].some((v) => v.includes('maude-gate-placeholder')))
    verdict.problems.push('the placeholder reached the provider');
  if (typeof rec.body !== 'string') {
    const rebuilt = JSON.parse(out.init.body);
    verdict.dropped = droppedPaths(rec.body, rebuilt);
    verdict.added = addedPaths(rec.body, rebuilt);
    const unexpected = verdict.dropped.filter((p) => !expectDropped.includes(p));
    for (const p of unexpected)
      verdict.problems.push(`the gate dropped ${p}, a field the agent sent`);
    const stale = expectDropped.filter((p) => !verdict.dropped.includes(p));
    for (const p of stale)
      verdict.problems.push(`expected the gate to drop ${p}; it no longer does`);
  }
  return verdict;
}

/** Judge one recorded request to `cell.internal`. */
export async function judgeCellRequest(rec) {
  const captured = [];
  const fetchStub = async (url, init) => {
    captured.push({ url: String(url), init });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const headers = headersOf(rec);
  const hasBody = rec.method !== 'GET' && rec.method !== 'HEAD' && rec.method !== 'DELETE';
  const request = new Request(
    `http://cell.internal${rec.path}${rec.query ? `?${rec.query}` : ''}`,
    {
      method: rec.method,
      headers,
      body:
        hasBody && typeof rec.body === 'string' && !/^<\d+ bytes>$/.test(rec.body)
          ? rec.body
          : undefined,
    }
  );
  const res = await gate(request, {
    session: { project: 'p1', provider: 'cell', agentToken: () => TOKEN },
    keys: () => KEY,
    fetch: fetchStub,
    cellFetch: fetchStub,
    cellOrigin: CELL_ORIGIN,
  });
  const verdict = {
    provider: 'cell',
    method: rec.method,
    path: rec.path,
    query: rec.query,
    status: res.status,
    problems: [],
  };
  if (res.status >= 400) {
    let detail = {};
    try {
      detail = (await res.json()).error ?? {};
    } catch {
      /* not JSON */
    }
    verdict.reason = detail.reason ?? null;
    verdict.problems.push(`refused ${res.status} ${detail.reason ?? ''}`);
    return verdict;
  }
  const sent = new Headers(captured[0]?.init?.headers ?? {});
  if (sent.get('authorization') !== `Bearer ${TOKEN}`)
    verdict.problems.push('the agent token was not added');
  return verdict;
}

// ----------------------------------------------------------------- redaction

const SECRET_VALUE_RE =
  /(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const OPAQUE_KEYS = new Set(['signature', 'data', 'encrypted_content', 'thoughtSignature']);
const MAX_STRING = 120;
const SCHEMA_KEYS = new Set([
  'input_schema',
  'parameters',
  'parametersJsonSchema',
  'responseSchema',
  'responseJsonSchema',
]);

/** A copy of `v` that keeps its structure and none of the free text: long strings are cut, opaque blobs named. */
export function redact(v, key = '') {
  // A tool's JSON schema is passed through the gate as is (`true` in the allow-list): its content decides
  // nothing, and one agent has dozens of them. The fixture keeps the slot, not the schema.
  if (SCHEMA_KEYS.has(key) && isObj(v)) return { type: 'object' };
  if (typeof v === 'string') {
    if (OPAQUE_KEYS.has(key) && v.length > 16) return `<opaque ${v.length} chars>`;
    const s = v.replace(SECRET_VALUE_RE, '<redacted>');
    return s.length > MAX_STRING ? `${s.slice(0, 48)}...<${s.length - 48} chars cut>` : s;
  }
  if (Array.isArray(v)) return v.map((x) => redact(x, key));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  return v;
}

/** The structural signature of a value: keys and types, strings by their `type`-ish discriminator. */
function shapeOf(v) {
  if (Array.isArray(v)) return `[${[...new Set(v.map(shapeOf))].sort().join('|')}]`;
  if (isObj(v)) {
    const tag =
      typeof v.type === 'string' ? `:${v.type}` : typeof v.role === 'string' ? `:${v.role}` : '';
    return `{${tag}${Object.keys(v)
      .sort()
      .map((k) => `${k}=${shapeOf(v[k])}`)
      .join(',')}}`;
  }
  return typeof v;
}

/**
 * Keep the first two items of each distinct shape in any array longer than 6, so a fixture holds every
 * kind of element the agent sent without holding 30 near-identical tool definitions. The order of the
 * survivors is the original's.
 */
export function compact(v) {
  if (Array.isArray(v)) {
    const items = v.map(compact);
    if (items.length <= 6) return items;
    const seen = new Map();
    return items.filter((x) => {
      const s = shapeOf(x);
      const n = seen.get(s) ?? 0;
      seen.set(s, n + 1);
      return n < 2;
    });
  }
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, compact(x)]));
  return v;
}

/** What a fixture records about a request's tool surface, so compaction does not hide a tool TYPE. */
export function toolSurface(body) {
  if (!isObj(body) || !Array.isArray(body.tools)) return [];
  const out = new Set();
  for (const t of body.tools) {
    if (Array.isArray(t?.functionDeclarations)) out.add('functionDeclarations');
    else out.add(String(t?.type ?? 'untyped'));
  }
  return [...out].sort();
}

/** The signature that dedupes recorded requests into fixtures: route + header names + body shape. */
export function requestSignature(rec) {
  return `${rec.method} ${rec.path}?${rec.query} [${(rec.headers?.names ?? []).filter((n) => !/^(content-length|host|connection|accept-encoding|user-agent|x-stainless-.*)$/.test(n)).join(',')}] ${typeof rec.body === 'string' ? 'text' : shapeOf(compact(rec.body))}`;
}
