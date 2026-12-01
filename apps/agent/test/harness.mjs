// Shared test scaffolding for the egress gate: a recording fake upstream (it follows redirects
// the way a default `fetch` does), request builders, and a NAIVE gate: the obvious
// implementation the S1 review warned about. Each bypass test runs the same attack against the
// naive gate (it must succeed: the test is red against it) and then against the real one.
//
// Not a test file (no `.test.` in the name), so `node --test test/` loads it only as a module.

export const KEY = 'sk-test-PERSON-KEY-0123456789abcdef';
export const ATTACKER = 'sk-ATTACKER-KEY-ffffffff';
export const TOKEN = 'mxa1.AGENT-TOKEN-for-tests-0123456789';
export const PROJECT = 'proj-main';
export const CELL_ORIGIN = 'https://cell.example.test';

export const BODIES = {
  anthropic: {
    model: 'claude-sonnet-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  },
  openai: {
    model: 'gpt-5',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  },
  gemini: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
};
export const PATHS = {
  anthropic: '/v1/messages',
  openai: '/v1/responses',
  gemini: '/v1beta/models/gemini-2.5-pro:generateContent',
};
export const HOSTS = {
  anthropic: 'anthropic.internal',
  openai: 'openai.internal',
  gemini: 'gemini.internal',
};
const ORIGINS = {
  'anthropic.internal': 'https://api.anthropic.com',
  'openai.internal': 'https://api.openai.com',
  'gemini.internal': 'https://generativelanguage.googleapis.com',
};
const KEY_HEADER = {
  'anthropic.internal': (h, k) => h.set('x-api-key', k),
  'openai.internal': (h, k) => h.set('authorization', `Bearer ${k}`),
  'gemini.internal': (h, k) => h.set('x-goog-api-key', k),
};

export const session = (provider = 'anthropic', over = {}) => ({
  project: PROJECT,
  provider,
  agentToken: () => TOKEN,
  ...over,
});

/** A POST to a provider's internal host. `body` is an object (JSON-stringified) or a raw string. */
export function providerRequest(provider, { body, path, headers = {}, method = 'POST', url } = {}) {
  const payload = body === undefined ? BODIES[provider] : body;
  const encoded =
    payload === null
      ? undefined
      : typeof payload === 'string' || payload instanceof Uint8Array
        ? payload
        : JSON.stringify(payload);
  return new Request(url ?? `http://${HOSTS[provider]}${path ?? PATHS[provider]}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: encoded,
  });
}

/** A request whose URL string is NOT normalized (a `Request` collapses dot segments; this does not). */
export function rawRequest(url, { method = 'POST', headers = {}, body = null } = {}) {
  return {
    url,
    method,
    headers: new Headers(headers),
    body: body === null ? null : new Response(body).body,
  };
}

export function cellRequest(path, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`http://cell.internal${path}`, { method, headers, body });
}

const lower = (h) => Object.fromEntries([...new Headers(h).entries()]);
async function bodyBuffer(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.from(await new Response(body).arrayBuffer());
}

export const jsonReply = (status, obj, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** A recording fetch. `reply(call, n)` returns the Response; the default is a small 200. */
export function fakeUpstream(reply) {
  const calls = [];
  const respond = reply ?? (() => jsonReply(200, { ok: true }));
  async function fetch(input, init = {}) {
    const url = String(input);
    const call = {
      url,
      method: init.method ?? 'GET',
      headers: lower(init.headers),
      body: await bodyBuffer(init.body),
      redirect: init.redirect ?? 'follow',
    };
    call.text = call.body.toString('utf8');
    calls.push(call);
    const res = await respond(call, calls.length);
    const loc = res.headers.get('location');
    if (
      call.redirect !== 'manual' &&
      calls.length < 6 &&
      res.status >= 300 &&
      res.status < 400 &&
      loc
    ) {
      // what a default fetch does: follow, keeping custom headers (only `authorization` is dropped cross-origin)
      const next = new URL(loc, url);
      const cross = next.origin !== new URL(url).origin;
      const headers = Object.fromEntries(
        Object.entries(call.headers).filter(([name]) => !(cross && name === 'authorization'))
      );
      return fetch(next.href, {
        method: call.method,
        headers,
        body: call.body,
        redirect: 'follow',
      });
    }
    return res;
  }
  return { fetch, calls };
}

/**
 * The gate a first draft would be: pick the upstream by internal host, delete the provider's own
 * key header, add the person's, forward everything else (path, query, other headers, body) and
 * let `fetch` follow redirects. Every bypass test must succeed against this.
 */
export async function naiveGate(request, { keys, fetch }) {
  const u = new URL(request.url);
  const origin = ORIGINS[u.hostname];
  if (!origin) return new Response('no', { status: 404 });
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('x-api-key');
  headers.delete('authorization');
  headers.delete('x-goog-api-key');
  KEY_HEADER[u.hostname](headers, await keys());
  // Only "the obvious" credential headers are removed above; a naive gate also misses others.
  const target = new URL(u.pathname, origin);
  target.search = u.search;
  const body = request.body
    ? Buffer.from(await new Response(request.body).arrayBuffer())
    : undefined;
  return fetch(target.href, { method: request.method, headers, body });
}

/** Run `fn` (naiveGate or the real gate) with the fakes; returns everything observable. */
export async function run(fn, request, over = {}) {
  const up = fakeUpstream(over.reply);
  const logs = [];
  const res = await fn(request, {
    session: over.session ?? session(over.provider ?? 'anthropic'),
    keys: over.keys ?? (() => KEY),
    fetch: up.fetch,
    cellOrigin: CELL_ORIGIN,
    log: (entry) => logs.push(entry),
    meter: over.meter,
    limits: over.limits,
  });
  const text = await res.text();
  return { res, text, calls: up.calls, logs };
}
