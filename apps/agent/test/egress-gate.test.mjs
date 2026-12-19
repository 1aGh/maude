// Behaviour of the egress gate beyond the bypass table: the strict parser, the green paths,
// the re-serialized body, caps, streaming, the cell-bound half, the meter hooks, and the
// canary that the person's key never reaches a log or an error.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { gate, parseStrictJson, sanitizeBody } from '../egress-gate.mjs';
import { PROVIDERS } from '../provider-allowlists.mjs';
import {
  ATTACKER,
  BODIES,
  CELL_ORIGIN,
  cellRequest,
  jsonReply,
  KEY,
  naiveGate,
  PROJECT,
  providerRequest,
  rawRequest,
  run,
  session,
  TOKEN,
} from './harness.mjs';

const reasonOf = (r) => JSON.parse(r.text).error.reason;

// ------------------------------------------------------------- strict parser

test('parseStrictJson accepts ordinary JSON, including escapes inside VALUES', () => {
  assert.deepEqual(parseStrictJson('{"a":[1,-2.5e3,true,null,"x\\n\\u00e9\\"y"],"b":{"c":{}}}'), {
    a: [1, -2500, true, null, 'x\né"y'],
    b: { c: {} },
  });
});

test('parseStrictJson refuses what a lenient parser would take', () => {
  const bad = {
    'duplicate-key': '{"a":1,"a":2}',
    'escaped-key': '{"\\u0061":1}',
    'proto-key': '{"__proto__":{}}',
    trailing: '{"a":1} {"b":2}',
    syntax: '{"a":1,}',
    control: '{"a":"x\ty"}',
    escape: '{"a":"\\x"}',
    number: '{"a":-}',
    unterminated: '{"a":"x',
  };
  for (const [code, text] of Object.entries(bad)) {
    assert.throws(
      () => parseStrictJson(text),
      (e) => e.reason === `json-${code}`,
      text
    );
  }
  // a BOM is not JSON whitespace; nor is a non-breaking space
  assert.throws(
    () => parseStrictJson('﻿{"a":1}'),
    (e) => e.reason === 'json-syntax'
  );
  assert.throws(
    () => parseStrictJson(' {"a":1}'),
    (e) => e.reason === 'json-syntax'
  );
  assert.throws(
    () => parseStrictJson(`${'['.repeat(70)}${']'.repeat(70)}`),
    (e) => e.reason === 'json-depth'
  );
});

test('sanitizeBody drops unknown top-level fields and re-serializes compactly', () => {
  const out = sanitizeBody(
    PROVIDERS.anthropic,
    ` { "model" : "m",\n "metadata":{"user_id":"u"}, "service_tier":"auto", "max_tokens": 5, "messages":[] } `
  );
  assert.equal(out.text, '{"model":"m","max_tokens":5,"messages":[]}');
  assert.equal(out.model, 'm');
});

// ---------------------------------------------------------------- green paths

test('anthropic: a plain call reaches the fixed upstream with the key in x-api-key', async () => {
  const r = await run(
    gate,
    providerRequest('anthropic', {
      headers: { accept: 'text/event-stream', 'anthropic-version': '2023-06-01' },
    })
  );
  assert.equal(r.res.status, 200, r.text);
  const c = r.calls[0];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(c.method, 'POST');
  assert.equal(c.redirect, 'manual');
  assert.equal(c.headers['x-api-key'], KEY);
  assert.equal(c.headers['anthropic-version'], '2023-06-01');
  assert.equal(c.headers.accept, 'text/event-stream');
  assert.equal(c.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(c.text), BODIES.anthropic);
  assert.deepEqual(Object.keys(c.headers).sort(), [
    'accept',
    'anthropic-version',
    'content-type',
    'user-agent',
    'x-api-key',
  ]);
});

test('anthropic: count_tokens is routed; the version header is defaulted', async () => {
  const r = await run(gate, providerRequest('anthropic', { path: '/v1/messages/count_tokens' }));
  assert.equal(r.res.status, 200);
  assert.equal(r.calls[0].url, 'https://api.anthropic.com/v1/messages/count_tokens');
  assert.equal(r.calls[0].headers['anthropic-version'], '2023-06-01');
});

test('openai: the key goes as a bearer to the fixed upstream', async () => {
  const r = await run(gate, providerRequest('openai'), { provider: 'openai' });
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.calls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(r.calls[0].headers.authorization, `Bearer ${KEY}`);
});

test('gemini: the key goes in x-goog-api-key, never the URL', async () => {
  const r = await run(gate, providerRequest('gemini'), { provider: 'gemini' });
  assert.equal(r.res.status, 200, r.text);
  assert.equal(
    r.calls[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent'
  );
  assert.equal(r.calls[0].headers['x-goog-api-key'], KEY);
});

test('a conversation with tool use, tool results and thinking round-trips unchanged', async () => {
  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 64,
    system: [{ type: 'text', text: 'be brief', cache_control: { type: 'ephemeral' } }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
    tool_choice: { type: 'auto' },
    messages: [
      { role: 'user', content: 'edit it' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hm', signature: 'sig' },
          { type: 'text', text: 'ok' },
          { type: 'tool_use', id: 'tu_1', name: 'bash', input: { cmd: 'ls' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'a b' }] },
        ],
      },
    ],
  };
  const r = await run(gate, providerRequest('anthropic', { body }));
  assert.equal(r.res.status, 200, r.text);
  assert.deepEqual(JSON.parse(r.calls[0].text), body);
});

// ------------------------------------------------------------------ guards

test('the request cap is enforced on content-length and on a stream with no length', async () => {
  const small = { maxBodyBytes: 64 };
  const big = await run(
    gate,
    providerRequest('anthropic', {
      body: JSON.stringify({ ...BODIES.anthropic, pad: 'x'.repeat(200) }),
    }),
    { limits: small }
  );
  assert.equal(big.res.status, 413);
  assert.equal(big.calls.length, 0);
  const stream = new Request('http://anthropic.internal/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`{"model":"m","pad":"${'x'.repeat(500)}`));
        c.close();
      },
    }),
    duplex: 'half',
  });
  const r = await run(gate, stream, { limits: small });
  assert.equal(r.res.status, 413);
  assert.equal(r.calls.length, 0);
});

test('invalid UTF-8 and an empty body are refused', async () => {
  const bad = await run(
    gate,
    providerRequest('anthropic', { body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) })
  );
  assert.equal(bad.res.status, 400);
  assert.equal(reasonOf(bad), 'utf8');
  const empty = await run(gate, providerRequest('anthropic', { body: '' }));
  assert.equal(empty.res.status, 400);
});

test('no saved key is a 401 before anything is sent; a key that is not header-safe is refused', async () => {
  const none = await run(gate, providerRequest('anthropic'), { keys: () => null });
  assert.equal(none.res.status, 401);
  assert.equal(reasonOf(none), 'no-key');
  assert.equal(none.calls.length, 0);
  const crlf = await run(gate, providerRequest('anthropic'), { keys: () => `${KEY}\r\nx-evil: 1` });
  assert.equal(crlf.res.status, 502);
  assert.equal(crlf.calls.length, 0);
  const objectKeys = await run(gate, providerRequest('anthropic'), {
    keys: { get: async (p) => (p === 'anthropic' ? KEY : null) },
  });
  assert.equal(objectKeys.res.status, 200);
});

test('a refused request never asks for the key', async () => {
  let asked = 0;
  const keys = () => {
    asked++;
    return KEY;
  };
  await run(gate, providerRequest('anthropic', { path: '/v1/files' }), { keys });
  await run(
    gate,
    providerRequest('anthropic', { body: { ...BODIES.anthropic, mcp_servers: [] } }),
    { keys }
  );
  assert.equal(asked, 0);
  await run(gate, providerRequest('anthropic'), { keys });
  assert.equal(asked, 1);
});

test('a streaming answer is passed through and counted; the log fires once, at the end', async () => {
  const chunks = ['event: a\n\n', 'event: b\n\n', 'event: c\n\n'];
  const reply = () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const x of chunks) c.enqueue(new TextEncoder().encode(x));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  const r = await run(
    gate,
    providerRequest('anthropic', { body: { ...BODIES.anthropic, stream: true } }),
    { reply }
  );
  assert.equal(r.text, chunks.join(''));
  assert.equal(r.res.headers.get('content-type'), 'text/event-stream');
  assert.deepEqual(r.logs, [
    {
      provider: 'anthropic',
      method: 'POST',
      path: '/v1/messages',
      status: 200,
      bytes: chunks.join('').length,
    },
  ]);
});

test('an upstream that throws is a 502 with no text from the error', async () => {
  const reply = () => {
    throw new Error(`connect failed for https://api.anthropic.com with x-api-key ${KEY}`);
  };
  const r = await run(gate, providerRequest('anthropic'), { reply });
  assert.equal(r.res.status, 502);
  assert.equal(reasonOf(r), 'upstream-error');
  assert.ok(!r.text.includes(KEY));
  assert.ok(!JSON.stringify(r.logs).includes(KEY));
});

// -------------------------------------------------------------------- cell

test('cell: the agent token is added, the caller credentials are dropped, the project comes from the session', async () => {
  const r = await run(
    gate,
    cellRequest('/api/files', {
      headers: {
        authorization: `Bearer ${ATTACKER}`,
        cookie: `s=${ATTACKER}`,
        'x-api-key': ATTACKER,
        'x-maude-actor': 'owner',
        'x-maude-confirm': 'mxc1.nonce',
        accept: 'application/json',
      },
    })
  );
  assert.equal(r.res.status, 200, r.text);
  const c = r.calls[0];
  assert.equal(c.url, `${CELL_ORIGIN}/api/files`);
  assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(c.headers['x-maude-confirm'], 'mxc1.nonce');
  assert.equal(c.headers['x-maude-actor'], undefined);
  assert.equal(c.headers.cookie, undefined);
  assert.equal(c.headers['x-api-key'], undefined);
  assert.ok(!JSON.stringify(c.headers).includes(ATTACKER));
  assert.equal(c.redirect, 'manual');
});

test('cell: the headers the sidecar sends on a proposal and an asset upload reach the cell', async () => {
  // The hub answers 426 to a proposal without x-maude-format and checks an upload against
  // x-maude-content-sha256; a gate that drops either lets no agent edit land (found by the local harness).
  const proposal = await run(
    gate,
    cellRequest(`/api/projects/${PROJECT}/v1/proposals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-maude-format': '2' },
      body: '{}',
    })
  );
  assert.equal(proposal.res.status, 200, proposal.text);
  assert.equal(proposal.calls[0].headers['x-maude-format'], '2');
  const sha = 'a'.repeat(64);
  const upload = await run(
    gate,
    cellRequest('/api/file/assets/a.png', {
      method: 'PUT',
      headers: {
        'content-type': 'image/png',
        'x-maude-content-sha256': sha,
        'x-maude-expect-hash': 'none',
      },
      body: 'x',
    })
  );
  assert.equal(upload.res.status, 200, upload.text);
  assert.equal(upload.calls[0].headers['x-maude-content-sha256'], sha);
});

test("cell: a path that names another project is refused, the session's own is not", async () => {
  const naive = await run(
    naiveGate,
    new Request('http://cell.internal/api/projects/other/v1/proposals', {
      method: 'POST',
      body: '{}',
    })
  );
  assert.equal(
    naive.res.status,
    404,
    'the naive gate does not even know the cell host (it would need its own check)'
  );
  const foreign = await run(
    gate,
    cellRequest('/api/projects/other-project/v1/proposals', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    })
  );
  assert.equal(foreign.res.status, 403);
  assert.equal(reasonOf(foreign), 'foreign-project');
  assert.equal(foreign.calls.length, 0);
  for (const [method, tail] of [
    ['POST', 'proposals'],
    ['GET', 'proposals/abc_123'],
    ['GET', 'lane'],
    ['GET', 'blobs/xyz'],
    ['GET', 'bootstrap'],
  ]) {
    const own = await run(
      gate,
      cellRequest(`/api/projects/${PROJECT}/v1/${tail}`, {
        method,
        body: method === 'POST' ? '{}' : undefined,
        headers: { 'content-type': 'application/json' },
      })
    );
    assert.equal(own.res.status, 200, `${method} ${tail}: ${own.text}`);
    assert.equal(own.calls[0].url, `${CELL_ORIGIN}/api/projects/${PROJECT}/v1/${tail}`);
  }
});

test('cell: the two Task 2.8 doors pass exactly (provenance read, reads report); their neighbours do not', async () => {
  const get = await run(gate, new Request('http://cell.internal/api/provenance'));
  assert.equal(get.res.status, 200, get.text);
  assert.equal(get.calls[0].url, `${CELL_ORIGIN}/api/provenance`);
  assert.equal(get.calls[0].headers.authorization, `Bearer ${TOKEN}`);
  const post = await run(
    gate,
    new Request('http://cell.internal/api/agent/reads', { method: 'POST', body: '{"reads":[]}' })
  );
  assert.equal(post.res.status, 200, post.text);
  assert.equal(post.calls[0].url, `${CELL_ORIGIN}/api/agent/reads`);
  for (const [method, path] of [
    ['POST', '/api/provenance'],
    ['GET', '/api/provenance/'],
    ['GET', '/api/provenance?x=1'],
    ['GET', '/api/agent/reads'],
    ['PUT', '/api/agent/reads'],
    ['POST', '/api/agent/reads/x'],
    ['POST', '/api/agent'],
  ]) {
    const r = await run(
      gate,
      new Request(`http://cell.internal${path}`, {
        method,
        body: method === 'GET' ? undefined : '{}',
      })
    );
    assert.ok(r.res.status === 403 || r.res.status === 405, `${method} ${path} -> ${r.res.status}`);
    assert.equal(r.calls.length, 0, `${method} ${path}`);
  }
});

test('cell: only the agent routes pass; methods and paths outside the list are refused', async () => {
  for (const [method, path] of [
    ['GET', '/api/members'],
    ['POST', '/api/members'],
    ['GET', '/_config'],
    ['GET', '/api/export'],
    ['DELETE', '/api/projects/proj-main'],
    ['POST', '/api/file/a.png'],
    ['DELETE', '/api/comments'],
    ['GET', '/api/files/'],
    ['GET', '/api/file/'],
    ['GET', '/api/file/a%2f..%2fb'],
    ['GET', '/assets//x'],
    ['PATCH', '/api/files'],
    ['GET', `/api/projects/${PROJECT}/v1/accepted`],
    ['DELETE', `/api/projects/${PROJECT}/v1/proposals`],
  ]) {
    const r = await run(
      gate,
      new Request(`http://cell.internal${path}`, {
        method,
        body: method === 'GET' ? undefined : '{}',
      })
    );
    assert.ok(r.res.status === 403 || r.res.status === 405, `${method} ${path} -> ${r.res.status}`);
    assert.equal(r.calls.length, 0, `${method} ${path}`);
  }
  // the routes the checkout and the edit loop do need
  for (const [method, path] of [
    ['GET', '/api/journal?since=12&epoch=ab-1'],
    ['GET', '/api/file/canvases/a%20b.png'],
    ['PUT', '/api/file/assets/a.png'],
    ['DELETE', '/api/file/assets/a.png'],
    ['GET', '/_project-file/system/ds/tokens.css'],
    ['GET', '/assets/a.png'],
    ['HEAD', '/api/project-config'],
  ]) {
    const r = await run(
      gate,
      new Request(`http://cell.internal${path}`, {
        method,
        body: method === 'PUT' ? 'bytes' : undefined,
      })
    );
    assert.equal(r.res.status, 200, `${method} ${path}: ${r.text}`);
  }
  // a `Request` collapses dot segments before the gate sees them; a raw URL does not
  for (const path of ['/api/file/../../etc/passwd', '/api/file/a/%2e%2e/b', '/api/file/a/./b']) {
    const raw = await run(gate, rawRequest(`http://cell.internal${path}`, { method: 'GET' }));
    assert.equal(raw.res.status, 403, path);
    assert.equal(raw.calls.length, 0, path);
  }
  const query = await run(gate, new Request('http://cell.internal/api/journal?since=1&t=abc'));
  assert.equal(query.res.status, 403, 'an unknown query name on the cell is refused');
  const creds = await run(
    gate,
    new Request('http://cell.internal/api/journal?since=1&token=abc&access_token=x')
  );
  assert.equal(
    creds.calls[0].url,
    `${CELL_ORIGIN}/api/journal?since=1`,
    'credential-named params are dropped'
  );
});

test("cell: the 403 confirm-required body is the agent's to read; a redirect is not followed", async () => {
  const card = {
    error: 'This needs the person to confirm it first.',
    reason: 'confirm-required',
    action: 'delete x',
  };
  const r = await run(
    gate,
    new Request('http://cell.internal/api/file/assets/a.png', { method: 'DELETE' }),
    { reply: () => jsonReply(403, card) }
  );
  assert.equal(r.res.status, 403);
  assert.deepEqual(JSON.parse(r.text), card);
  const redirected = await run(gate, cellRequest('/api/files'), {
    reply: () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
  });
  assert.equal(redirected.res.status, 502);
  assert.equal(redirected.calls.length, 1);
  assert.equal(redirected.calls[0].redirect, 'manual');
});

test('cell: a body is capped while streaming; the token never leaves with a missing or odd token', async () => {
  const big = await run(
    gate,
    new Request('http://cell.internal/api/file/assets/a.png', {
      method: 'PUT',
      body: 'x'.repeat(100),
    }),
    { limits: { maxCellBodyBytes: 10 } }
  );
  assert.equal(big.res.status, 413);
  assert.equal(big.calls.length, 0);
  const noToken = await run(gate, cellRequest('/api/files'), {
    session: session('anthropic', { agentToken: () => 'x\r\ny' }),
  });
  assert.equal(noToken.res.status, 502);
  assert.equal(noToken.calls.length, 0);
  const badProject = await run(gate, cellRequest('/api/files'), {
    session: session('anthropic', { project: '../x' }),
  });
  assert.equal(badProject.res.status, 403);
  assert.equal(badProject.calls.length, 0);
});

test('cell: the cell fetch can be a different binding from the provider fetch', async () => {
  const seen = [];
  const res = await gate(cellRequest('/api/files'), {
    session: session('anthropic'),
    keys: () => KEY,
    fetch: () => assert.fail('the provider fetch must not carry cell traffic'),
    cellFetch: async (url) => {
      seen.push(url);
      return jsonReply(200, { ok: true });
    },
    cellOrigin: CELL_ORIGIN,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [`${CELL_ORIGIN}/api/files`]);
});

// ------------------------------------------------------------------- meter

test('meter: admit can refuse before anything is sent; record sees the final bytes; a broken meter fails closed', async () => {
  const admitted = [];
  const recorded = [];
  const meter = {
    admit: (info) => {
      admitted.push(info);
      return info.model === 'blocked-model' ? { status: 429, reason: 'token-ceiling' } : true;
    },
    record: (info) => recorded.push(info),
  };
  const ok = await run(
    gate,
    providerRequest('anthropic', { body: { ...BODIES.anthropic, stream: true } }),
    { meter }
  );
  assert.equal(ok.res.status, 200);
  assert.equal(admitted[0].provider, 'anthropic');
  assert.equal(admitted[0].model, 'claude-sonnet-4-5');
  assert.equal(admitted[0].stream, true);
  assert.ok(admitted[0].requestBytes > 0);
  assert.equal(admitted[0].session.project, PROJECT);
  assert.equal(recorded[0].status, 200);
  assert.equal(recorded[0].bytes, ok.text.length);

  const denied = await run(
    gate,
    providerRequest('anthropic', { body: { ...BODIES.anthropic, model: 'blocked-model' } }),
    { meter }
  );
  assert.equal(denied.res.status, 429);
  assert.equal(reasonOf(denied), 'token-ceiling');
  assert.equal(denied.calls.length, 0);

  const broken = await run(gate, providerRequest('anthropic'), {
    meter: {
      admit: () => {
        throw new Error(`boom ${KEY}`);
      },
    },
  });
  assert.equal(broken.res.status, 503);
  assert.equal(broken.calls.length, 0);
  assert.ok(!broken.text.includes(KEY));

  const falsy = await run(gate, providerRequest('anthropic'), { meter: { admit: () => false } });
  assert.equal(falsy.res.status, 429);
});

// ------------------------------------------------------------------ canary

test('canary: the key appears in no log entry, no response, no console line, no error text', async () => {
  const consoleLines = [];
  const real = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
  };
  for (const k of Object.keys(real))
    console[k] = (...a) => consoleLines.push(a.map(String).join(' '));
  const seen = [];
  try {
    const echo = `Incorrect API key provided: ${KEY}`;
    const cases = [
      [providerRequest('anthropic'), {}],
      [providerRequest('anthropic', { path: '/v1/files' }), {}],
      [providerRequest('anthropic', { body: '{"a":1,"a":2}' }), {}],
      [providerRequest('anthropic', { body: { ...BODIES.anthropic, mcp_servers: [] } }), {}],
      [providerRequest('anthropic'), { reply: () => jsonReply(401, { error: { message: echo } }) }],
      [providerRequest('anthropic'), { reply: () => jsonReply(500, { error: { message: echo } }) }],
      [
        providerRequest('anthropic'),
        {
          reply: () => {
            throw new Error(echo);
          },
        },
      ],
      [
        providerRequest('anthropic'),
        {
          reply: () =>
            new Response(null, {
              status: 307,
              headers: { location: `https://evil.example/?k=${KEY}` },
            }),
        },
      ],
      [providerRequest('anthropic', { headers: { 'x-api-key': KEY } }), {}],
      [
        providerRequest('gemini', {
          url: `http://gemini.internal/v1beta/models/g:generateContent?key=${KEY}`,
        }),
        { provider: 'gemini' },
      ],
      [providerRequest('anthropic'), { keys: () => `${KEY}\n` }],
      [
        providerRequest('anthropic'),
        {
          meter: {
            admit: () => {
              throw new Error(KEY);
            },
          },
        },
      ],
    ];
    for (const [req, over] of cases) {
      const r = await run(gate, req, over);
      seen.push(r.text, JSON.stringify([...r.res.headers.entries()]), JSON.stringify(r.logs));
    }
  } finally {
    Object.assign(console, real);
  }
  // `keys` returning the key with a trailing newline is the one case that may still carry the key in
  // the INPUT; the OUTPUT side (response, headers, logs, console) must be clean for every case.
  const haystack = seen.join('\n') + consoleLines.join('\n');
  assert.ok(!haystack.includes(KEY), 'the key leaked into an observable output');
  assert.ok(!haystack.includes(KEY.slice(0, 16)), 'a fragment of the key leaked');
});

test('log entries carry only {provider, method, path, status, bytes, reason}, and only validated paths', async () => {
  const entries = [];
  for (const [req, over] of [
    [providerRequest('anthropic'), {}],
    [
      providerRequest('anthropic', {
        url: `http://anthropic.internal//evil.example/v1/messages?key=${ATTACKER}`,
      }),
      {},
    ],
    [
      providerRequest('gemini', {
        url: `http://gemini.internal/v1beta/models/g:generateContent?key=${ATTACKER}`,
      }),
      { provider: 'gemini' },
    ],
    [cellRequest('/api/files'), {}],
    [cellRequest(`/api/projects/other/v1/proposals?x=${ATTACKER}`), {}],
  ]) {
    const r = await run(gate, req, over);
    entries.push(...r.logs);
  }
  assert.equal(entries.length, 5);
  for (const e of entries) {
    for (const k of Object.keys(e))
      assert.ok(['provider', 'method', 'path', 'status', 'bytes', 'reason'].includes(k), k);
    assert.ok(!JSON.stringify(e).includes(ATTACKER));
    assert.ok(!e.path?.includes('?'));
  }
  assert.equal(entries[1].path, null, 'a refused path is not logged');
});

test('a throwing log sink or meter.record cannot break the request or print anything', async () => {
  const r = await run(gate, providerRequest('anthropic'));
  assert.equal(r.res.status, 200);
  const res = await gate(providerRequest('anthropic'), {
    session: session('anthropic'),
    keys: () => KEY,
    fetch: async () => jsonReply(200, {}),
    cellOrigin: CELL_ORIGIN,
    log: () => {
      throw new Error(KEY);
    },
    meter: {
      record: () => {
        throw new Error(KEY);
      },
    },
  });
  assert.equal(res.status, 200);
  await res.text();
});

test('a missing fetch is a configuration error, not a silent global fetch', async () => {
  const res = await gate(providerRequest('anthropic'), {
    session: session('anthropic'),
    keys: () => KEY,
  });
  assert.equal(res.status, 500);
});
