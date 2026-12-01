// Task 2.8 (S1 A-B2): the cell, not the writer, says which CHANNEL a write came through.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { body, rig } from './_kernel-rig.mjs';

const A = 'ws/local/main/ui-a';

test('the kernel stamps channel, subject and session into the logged origin', async () => {
  const r = rig(null);
  const res = await r.create('b@x.co', A, 'ui/a.tsx', body(), {
    auth: { stamp: { channel: 'canvas-frame', subject: 'b@x.co' } },
  });
  const logged = await r.row(res.actionId);
  assert.equal(logged.origin.channel, 'canvas-frame');
  assert.equal(logged.origin.subject, 'b@x.co');
});

test('a writer cannot name its own channel: the proposal origin is overwritten by the stamp', async () => {
  const r = rig(null);
  await r.create('b@x.co', A, 'ui/a.tsx');
  const e = await r.edit('b@x.co', A, body('v1'), {
    origin: { client: 'x', channel: 'browser-shell', subject: 'owner@x.co', sid: 'spoofed-sid' },
    auth: { stamp: { channel: 'agent-session', subject: 'b@x.co', sid: 'sess-aaaaaaaa' } },
  });
  const logged = await r.row(e.actionId);
  assert.equal(logged.origin.channel, 'agent-session');
  assert.equal(logged.origin.subject, 'b@x.co');
  assert.equal(logged.origin.sid, 'sess-aaaaaaaa');
});

test('with no stamp a client-supplied channel never reaches the log', async () => {
  const r = rig(null);
  await r.create('b@x.co', A, 'ui/a.tsx');
  const e = await r.edit('b@x.co', A, body('v1'), {
    origin: { client: 'x', channel: 'browser-shell', subject: 'owner@x.co' },
  });
  const logged = await r.row(e.actionId);
  assert.equal(logged.origin.channel, undefined);
  assert.equal(logged.origin.subject, undefined);
});
