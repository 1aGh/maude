// Exact token usage off a provider response (usage-scan.mjs) and its wiring through the gate to the
// session meter: JSON and SSE bodies of the three providers, chunk boundaries anywhere, the client's
// bytes untouched, and nothing but `meter.record` ever seeing the figure (never the log).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { gate } from '../egress-gate.mjs';
import { createMeter } from '../session-meter.mjs';
import { createUsageScanner, MAX_EVENT_BYTES, MAX_JSON_BYTES } from '../usage-scan.mjs';
import {
  BODIES,
  CELL_ORIGIN,
  fakeUpstream,
  jsonReply,
  KEY,
  providerRequest,
  session,
} from './harness.mjs';

const enc = new TextEncoder();
const SSE = 'text/event-stream';

function scan(provider, contentType, text, chunk = 7) {
  const s = createUsageScanner(provider, contentType);
  const bytes = enc.encode(text);
  for (let i = 0; i < bytes.length; i += chunk) s.push(bytes.subarray(i, i + chunk));
  return s.result();
}
const sse = (events) =>
  events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');

// ---------------------------------------------------------------- anthropic
test('anthropic SSE: message_start input (cache included) + message_delta final output, split at any byte', () => {
  const body = sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 300,
            output_tokens: 1,
          },
        },
      },
    ],
    ['content_block_delta', { type: 'content_block_delta', delta: { text: 'hi "usage" there' } }],
    ['message_delta', { type: 'message_delta', usage: { output_tokens: 57 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
  for (const chunk of [1, 3, 7, 64, 100_000]) {
    assert.deepEqual(
      scan('anthropic', SSE, body, chunk),
      { inputTokens: 420, outputTokens: 57 },
      `chunk ${chunk}`
    );
  }
});

test('anthropic JSON body', () => {
  const body = JSON.stringify({
    content: [{ type: 'text', text: 'x' }],
    usage: { input_tokens: 12, output_tokens: 34 },
  });
  assert.deepEqual(scan('anthropic', 'application/json', body), {
    inputTokens: 12,
    outputTokens: 34,
  });
});

// ------------------------------------------------------------------- openai
test('openai Responses SSE: response.completed carries the usage; response.created has usage null', () => {
  const body = sse([
    ['response.created', { type: 'response.created', response: { usage: null } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'hello' }],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          usage: {
            input_tokens: 2000,
            output_tokens: 80,
            total_tokens: 2080,
            input_tokens_details: { cached_tokens: 1500 },
          },
        },
      },
    ],
  ]);
  assert.deepEqual(scan('openai', SSE, body), { inputTokens: 2000, outputTokens: 80 });
});

test('openai JSON body: Responses and Chat Completions spellings', () => {
  assert.deepEqual(
    scan(
      'openai',
      'application/json; charset=utf-8',
      JSON.stringify({ usage: { input_tokens: 5, output_tokens: 6 } })
    ),
    { inputTokens: 5, outputTokens: 6 }
  );
  assert.deepEqual(
    scan(
      'openai',
      'application/json',
      JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 8 } })
    ),
    { inputTokens: 7, outputTokens: 8 }
  );
});

// ------------------------------------------------------------------- gemini
test('gemini SSE: usageMetadata on each chunk is cumulative, the last one wins; thinking counts as output', () => {
  const chunk = (p, c, t) => ({
    candidates: [{ content: { parts: [{ text: 'a' }] } }],
    usageMetadata: { promptTokenCount: p, candidatesTokenCount: c, thoughtsTokenCount: t },
  });
  const body = [chunk(900, 3, 0), chunk(900, 40, 25)]
    .map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`)
    .join('');
  assert.deepEqual(scan('gemini', SSE, body), { inputTokens: 900, outputTokens: 65 });
});

test('gemini JSON body', () => {
  const body = JSON.stringify({
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 22, totalTokenCount: 33 },
  });
  assert.deepEqual(scan('gemini', 'application/json', body), { inputTokens: 11, outputTokens: 22 });
});

// ------------------------------------------------------------- robustness
test('no usage, garbage, an unscanned content-type, an unknown provider: null, never a throw', () => {
  assert.equal(scan('anthropic', 'application/json', '{"ok":true}'), null);
  assert.equal(scan('anthropic', 'application/json', '{"usage":'), null);
  assert.equal(scan('anthropic', SSE, 'data: {"usage": nope}\n\ndata: [DONE]\n\n'), null);
  assert.equal(
    scan('openai', SSE, 'data: {"usage":{"input_tokens":-5,"output_tokens":"9"}}\n\n'),
    null
  );
  assert.equal(createUsageScanner('anthropic', 'image/png'), null);
  assert.equal(createUsageScanner('anthropic', null), null);
  assert.equal(createUsageScanner('cell', 'application/json'), null);
});

test('a counter past any real size, or a body past the scan caps, gives no usage', () => {
  assert.equal(
    scan(
      'openai',
      'application/json',
      JSON.stringify({ usage: { input_tokens: 1e30, output_tokens: 1 } })
    ),
    null
  );
  const big = `{"pad":"${'x'.repeat(MAX_JSON_BYTES)}","usage":{"input_tokens":1,"output_tokens":2}}`;
  assert.equal(scan('anthropic', 'application/json', big, 1 << 20), null);
  // one event line over the cap is skipped, the next event still counts
  const huge = `data: {"usage":{"input_tokens":9,"output_tokens":9},"pad":"${'y'.repeat(MAX_EVENT_BYTES)}"}\n`;
  const after = 'data: {"usage":{"input_tokens":3,"output_tokens":4}}\n';
  assert.deepEqual(scan('anthropic', SSE, huge + after, 1 << 18), {
    inputTokens: 3,
    outputTokens: 4,
  });
});

test('an SSE stream whose last event has no trailing newline still counts, and CRLF lines parse', () => {
  assert.deepEqual(scan('openai', SSE, 'data: {"usage":{"input_tokens":1,"output_tokens":2}}'), {
    inputTokens: 1,
    outputTokens: 2,
  });
  assert.deepEqual(
    scan('openai', SSE, 'data: {"usage":{"input_tokens":4,"output_tokens":5}}\r\n\r\n'),
    { inputTokens: 4, outputTokens: 5 }
  );
});

// ------------------------------------------------------- through the gate
async function throughGate(provider, reply, { stream = false } = {}) {
  const up = fakeUpstream(() => reply());
  const logs = [];
  const recorded = [];
  const meter = createMeter({ limits: { tokenCeiling: 1_000_000 } });
  const realRecord = meter.record.bind(meter);
  meter.record = (e) => {
    recorded.push(e);
    realRecord(e);
  };
  const res = await gate(
    providerRequest(provider, {
      body: { ...BODIES[provider], ...(stream ? { stream: true } : {}) },
    }),
    {
      session: session(provider),
      keys: () => KEY,
      fetch: up.fetch,
      cellOrigin: CELL_ORIGIN,
      log: (e) => logs.push(e),
      meter,
    }
  );
  const text = await res.text();
  return { res, text, logs, recorded, meter };
}

test('the gate: a streamed Anthropic reply reaches the client byte for byte, and the meter counts exact usage, not bytes', async () => {
  const body = sse([
    [
      'message_start',
      { type: 'message_start', message: { usage: { input_tokens: 123, output_tokens: 1 } } },
    ],
    ['content_block_delta', { type: 'content_block_delta', delta: { text: 'x'.repeat(5000) } }],
    ['message_delta', { type: 'message_delta', usage: { output_tokens: 45 } }],
  ]);
  const r = await throughGate(
    'anthropic',
    () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    { stream: true }
  );
  assert.equal(r.text, body, 'the client sees exactly what the provider sent');
  assert.deepEqual(r.recorded[0].usage, { inputTokens: 123, outputTokens: 45 });
  // 168 exact tokens; the byte proxy would be (request + 5.4 KB) / 4, over 1300
  assert.equal(r.meter.snapshot().tokensEst, 168);
});

test('the gate: JSON replies of openai and gemini feed the meter their exact usage', async () => {
  const oa = await throughGate('openai', () =>
    jsonReply(200, { id: 'r', usage: { input_tokens: 10, output_tokens: 20 } })
  );
  assert.equal(oa.meter.snapshot().tokensEst, 30);
  const gm = await throughGate('gemini', () =>
    jsonReply(200, { usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 8 } })
  );
  assert.equal(gm.meter.snapshot().tokensEst, 15);
});

test('the gate: a reply with no usage falls back to bytes; usage never reaches the log; an error body carries none', async () => {
  const none = await throughGate('anthropic', () => jsonReply(200, { ok: true }));
  assert.equal(none.recorded[0].usage, undefined);
  assert.ok(none.meter.snapshot().tokensEst > 0, 'the byte proxy applies');
  const withUsage = await throughGate('anthropic', () =>
    jsonReply(200, { usage: { input_tokens: 1, output_tokens: 2 } })
  );
  for (const e of withUsage.logs) {
    assert.deepEqual(Object.keys(e).sort(), ['bytes', 'method', 'path', 'provider', 'status']);
  }
  const err = await throughGate('anthropic', () =>
    jsonReply(429, {
      error: { message: 'slow down' },
      usage: { input_tokens: 9, output_tokens: 9 },
    })
  );
  assert.equal(err.recorded[0].usage, undefined);
});

test('the gate: a malformed event in the stream costs nothing and breaks nothing', async () => {
  const body = 'data: {"usage":{"input_tokens":5,"output_tokens":6}}\n\ndata: not json "usage"\n\n';
  const r = await throughGate(
    'openai',
    () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  );
  assert.equal(r.text, body);
  assert.deepEqual(r.recorded[0].usage, { inputTokens: 5, outputTokens: 6 });
});
