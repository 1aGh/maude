// The per-session meter (Task 2.6): the request rate limit, the token ceiling (bytes as the proxy
// and exact usage when the gate provides it), the key-rejected signal, and what it never keeps.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMeter } from '../session-meter.mjs';

const clock = (t = 1_000_000) => {
  const c = { t, now: () => c.t, advance: (ms) => (c.t += ms) };
  return c;
};
const ask = (meter, extra = {}) =>
  meter.admit({
    provider: 'anthropic',
    method: 'POST',
    path: '/v1/messages',
    requestBytes: 400,
    ...extra,
  });

test('rate limit: the Nth+1 provider request in a minute is refused with a fixed reason, and the window slides', () => {
  const c = clock();
  const m = createMeter({ now: c.now, limits: { providerPerMinute: 3 } });
  assert.equal(ask(m), true);
  assert.equal(ask(m), true);
  assert.equal(ask(m), true);
  assert.deepEqual(ask(m), { status: 429, reason: 'rate-limited' });
  c.advance(59_000);
  assert.deepEqual(ask(m), { status: 429, reason: 'rate-limited' });
  c.advance(1_500);
  assert.equal(ask(m), true, 'the first three left the window');
  assert.equal(m.snapshot().refusals['rate-limited'], 2);
});

test('rate limit: provider and cell lanes are separate, and a refused request does not use up the window', () => {
  const c = clock();
  const m = createMeter({ now: c.now, limits: { providerPerMinute: 1, cellPerMinute: 2 } });
  assert.equal(ask(m), true);
  assert.equal(ask(m).reason, 'rate-limited');
  assert.equal(m.admit({ provider: 'cell' }), true);
  assert.equal(m.admit({ provider: 'cell' }), true);
  assert.equal(m.admit({ provider: 'cell' }).reason, 'rate-limited');
  c.advance(61_000);
  assert.equal(ask(m), true, 'the refusals above never entered the window');
});

test('token ceiling: bytes are the proxy (request + response, 4 bytes a token), and the next request over it is refused', () => {
  const m = createMeter({ limits: { tokenCeiling: 1000, providerPerMinute: 1000 } });
  assert.equal(ask(m, { requestBytes: 2000 }), true);
  m.record({ provider: 'anthropic', status: 200, bytes: 800, requestBytes: 2000 }); // 500 + 200
  assert.equal(m.snapshot().tokensEst, 700);
  assert.equal(ask(m, { requestBytes: 1200 }), true); // 700 + 300 = 1000, not over
  assert.deepEqual(ask(m, { requestBytes: 1204 }), { status: 429, reason: 'token-ceiling' });
  assert.equal(m.snapshot().refusals['token-ceiling'], 1);
});

test('token ceiling: exact usage from the gate wins over the byte proxy', () => {
  const m = createMeter({ limits: { tokenCeiling: 1_000_000 } });
  m.record({
    provider: 'anthropic',
    status: 200,
    bytes: 9_000,
    requestBytes: 90_000,
    usage: { inputTokens: 123, outputTokens: 45 },
  });
  assert.equal(m.snapshot().tokensEst, 168);
  m.record({
    provider: 'anthropic',
    status: 200,
    bytes: 1,
    requestBytes: 1,
    usage: { inputTokens: 'lots', outputTokens: Number.NaN },
  });
  assert.equal(m.snapshot().tokensEst, 170, 'unusable usage falls back to bytes (1 + 1 tokens)');
});

test('a request the gate refused before sending costs no tokens; the cell never counts toward the ceiling', () => {
  const m = createMeter();
  m.record({ provider: 'anthropic', status: 403, bytes: 0, requestBytes: 50_000, reason: 'path' });
  m.record({
    provider: 'anthropic',
    status: 429,
    bytes: 0,
    requestBytes: 50_000,
    reason: 'rate-limited',
  });
  m.record({ provider: 'cell', status: 200, bytes: 99_999_999, requestBytes: 99_999_999 });
  assert.equal(m.snapshot().tokensEst, 0);
  assert.equal(m.snapshot().cellRequests, 1);
});

test('key rejected: only a provider 401 the gate marked provider-rejected fires the hook', () => {
  let n = 0;
  const m = createMeter({ onKeyRejected: () => n++ });
  m.record({ provider: 'anthropic', status: 403, reason: 'provider-rejected', bytes: 0 });
  m.record({ provider: 'anthropic', status: 401, reason: 'no-key', bytes: 0 });
  m.record({ provider: 'cell', status: 401, bytes: 0 });
  m.record({ provider: 'anthropic', status: 200, bytes: 10, requestBytes: 10 });
  assert.equal(n, 0);
  m.record({ provider: 'anthropic', status: 401, reason: 'provider-rejected', bytes: 0 });
  assert.equal(n, 1);
});

test('a throwing hook or garbage input never throws out of the meter', () => {
  const m = createMeter({
    onKeyRejected: () => {
      throw new Error('boom');
    },
  });
  m.record({ provider: 'anthropic', status: 401, reason: 'provider-rejected' });
  m.record(null);
  m.record('x');
  assert.equal(m.admit(undefined), true);
  assert.equal(m.admit({ provider: 'anthropic', requestBytes: -5 }), true);
  assert.equal(m.admit({ provider: 'anthropic', requestBytes: Number.NaN }), true);
});

test('the snapshot is counts only: no key, token, path or body can be in it', () => {
  const m = createMeter({ limits: { providerPerMinute: 1 } });
  ask(m, { path: '/v1/messages?key=sk-ant-CANARY', model: 'sk-ant-CANARY-model' });
  ask(m, { path: '/v1/messages?key=sk-ant-CANARY' });
  m.record({ provider: 'anthropic', status: 200, path: '/v1/messages', bytes: 4, requestBytes: 4 });
  const text = JSON.stringify(m.snapshot());
  assert.doesNotMatch(text, /CANARY|\/v1|sk-ant/);
  assert.deepEqual(Object.keys(m.snapshot()).sort(), [
    'cellRequests',
    'providerRequests',
    'refusals',
    'tokensEst',
  ]);
});
