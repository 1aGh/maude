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

test("an agent-token proposal is stored as maude-agent with the token's sid, whatever its body says", async () => {
  const r = rig(null);
  await r.create('b@x.co', A, 'ui/a.tsx');
  const stamp = { channel: 'agent-session', subject: 'b@x.co', sid: 'sess-aaaaaaaa' };
  const claimed = await r.edit('b@x.co', A, body('v1'), {
    origin: { client: 'maude-desktop', sessionId: 'desktop-session-1', deviceId: 'mac' },
    auth: { stamp },
  });
  const a = (await r.row(claimed.actionId)).origin;
  assert.equal(a.client, 'maude-agent');
  assert.equal(a.sessionId, 'sess-aaaaaaaa');
  assert.equal(a.channel, 'agent-session');
  // ...and the agent's own curl cannot leave the mark off.
  const bare = await r.edit('b@x.co', A, body('v2'), { auth: { stamp } });
  const b = (await r.row(bare.actionId)).origin;
  assert.equal(b.client, 'maude-agent');
  assert.equal(b.sessionId, 'sess-aaaaaaaa');
});

test('a person or desktop cannot claim to be the agent: the claim is dropped, other fields kept', async () => {
  const r = rig(null);
  await r.create('b@x.co', A, 'ui/a.tsx');
  let n = 0;
  for (const auth of [{ stamp: { channel: 'desktop-sync', subject: 'b@x.co' } }, {}]) {
    n += 1;
    const e = await r.edit('b@x.co', A, body(`v${n}`), {
      origin: { client: 'maude-agent', sessionId: 'sess-forged1', deviceId: 'mac' },
      auth,
    });
    const o = (await r.row(e.actionId)).origin;
    assert.equal(o.client, undefined);
    assert.equal(o.sessionId, undefined);
    assert.equal(o.deviceId, 'mac');
  }
  // an ordinary client name survives
  const ok = await r.edit('b@x.co', A, body('v9'), {
    origin: { client: 'maude-desktop', sessionId: 'd1' },
  });
  assert.equal((await r.row(ok.actionId)).origin.client, 'maude-desktop');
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
