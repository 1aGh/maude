// The relay socket tap (Task 2.6): frames pass through untouched, only the `t` of a JSON text
// frame is read, closes and errors propagate once, and a broken hook or socket breaks nothing.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { frameType, MAX_PARSED_FRAME_BYTES, tapSockets } from '../acp-tap.mjs';
import { FakeSocket } from './session-harness.mjs';

function wire(over = {}) {
  const client = new FakeSocket('relay-side');
  const upstream = new FakeSocket('container-side');
  const seen = { client: [], upstream: [], closed: [] };
  const tap = tapSockets({
    client,
    upstream,
    onClientFrame: (t) => seen.client.push(t),
    onUpstreamFrame: (t) => seen.upstream.push(t),
    onClose: (side) => seen.closed.push(side),
    ...over,
  });
  return { client, upstream, seen, tap };
}

test('frameType: only a JSON object with a string `t` is a frame; everything else is nothing, never a throw', () => {
  assert.equal(frameType('{"t":"prompt","text":"x"}').t, 'prompt');
  for (const bad of [
    '',
    'prompt',
    '[1]',
    '{"t":1}',
    '{"x":1}',
    '{broken',
    ' {"t":"prompt"}',
    null,
    undefined,
    42,
    new Uint8Array([123]),
  ]) {
    assert.equal(frameType(bad), null, String(bad));
  }
  assert.equal(frameType(`{"t":"prompt","pad":"${'x'.repeat(MAX_PARSED_FRAME_BYTES)}"}`), null);
});

test('frames are forwarded byte for byte and observed by type', () => {
  const { client, upstream, seen } = wire();
  const p = '{"t":"prompt","text":"hello"}';
  client.emit('message', { data: p });
  upstream.emit('message', { data: '{"t":"turn-end"}' });
  upstream.emit('message', { data: 'plain text' });
  assert.deepEqual(upstream.sent, [p]);
  assert.deepEqual(client.sent, ['{"t":"turn-end"}', 'plain text']);
  assert.deepEqual(seen.client, ['prompt']);
  assert.deepEqual(seen.upstream, ['turn-end']);
});

test('a hook that throws does not stop the frame or the socket', () => {
  const { client, upstream } = wire({
    onClientFrame: () => {
      throw new Error('hook');
    },
  });
  client.emit('message', { data: '{"t":"prompt"}' });
  assert.deepEqual(upstream.sent, ['{"t":"prompt"}']);
  assert.equal(client.closed, null);
});

test('a close on either side closes the other, once, with a valid code; hooks fire once', () => {
  const a = wire();
  a.client.emit('close', { code: 1001, reason: 'going away' });
  assert.deepEqual(a.upstream.closed, { code: 1001, reason: 'going away' });
  a.upstream.emit('close', { code: 1000 });
  assert.deepEqual(a.seen.closed, ['client']);

  const b = wire();
  b.upstream.emit('close', { code: 1006 }); // reserved: never sent on the wire
  assert.equal(b.client.closed.code, 1000);
  assert.deepEqual(b.seen.closed, ['upstream']);

  const c = wire();
  c.client.emit('error', {});
  assert.equal(c.upstream.closed.code, 1011);
});

test("after a close nothing is forwarded and the Worker's own frames are refused", () => {
  const { client, upstream, tap } = wire();
  client.emit('close', { code: 1000 });
  client.emit('message', { data: '{"t":"prompt"}' });
  assert.deepEqual(upstream.sent, []);
  assert.equal(tap.sendUpstream({ t: 'cancel' }), false);
  assert.equal(tap.sendClient({ t: 'error' }), false);
  assert.equal(tap.closed, true);
});

test("the Worker's own frames go to the right side, as JSON", () => {
  const { client, upstream, tap } = wire();
  assert.equal(tap.sendUpstream({ t: 'cancel' }), true);
  assert.equal(tap.sendClient({ t: 'error', code: 'turn-timeout' }), true);
  assert.deepEqual(upstream.frames(), [{ t: 'cancel' }]);
  assert.deepEqual(client.frames(), [{ t: 'error', code: 'turn-timeout' }]);
});

test('a send that throws closes the pair instead of dropping the frame silently', () => {
  const { client, upstream, seen } = wire();
  upstream.closed = { code: 1000 }; // the container's socket is already gone: send throws
  client.emit('message', { data: '{"t":"prompt"}' });
  assert.deepEqual(
    seen.client,
    [],
    "a frame that was never delivered is not the person's activity"
  );
  assert.equal(client.closed.code, 1011);
});

test('close() closes both ends and is idempotent', () => {
  const { client, upstream, tap } = wire();
  tap.close();
  tap.close();
  assert.ok(client.closed && upstream.closed);
  assert.equal(tap.sendClient({ t: 'x' }), false);
});
