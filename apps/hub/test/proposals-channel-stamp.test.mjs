// Task 2.8 — a proposal accepted through a REAL hub carries the channel its credential implies, whatever
// its own `origin` says (S1 A-B2: provenance by author is spoofable; provenance by channel is not).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import {
  A,
  docOf,
  http,
  proposal,
  rm,
  seedTokens,
  src,
  startHub,
  tmpDir,
} from './_acl-docs-fixture.mjs';

const V1 = '/api/projects/local/v1';

let dataDir;
let hub;
let t;
let epoch;

before(async () => {
  dataDir = tmpDir('maude-chan-stamp-');
  t = seedTokens(dataDir);
  hub = await startHub(dataDir);
  const owner = http(hub.http, t.owner);
  const switched = await owner.post(`${V1}/mode`, { mode: 'transactions', expectEpoch: 0 });
  epoch = switched.body.epoch;
});

after(async () => {
  await hub?.close();
  rm(dataDir);
});

test('a peer token writes on desktop-sync, and a spoofed origin.channel is overwritten', async () => {
  const body = JSON.parse(
    proposal(epoch, [{ op: 'doc.create', doc: docOf(A), path: A, lanes: { html: src('a') } }])
  );
  // The writer claims the trusted shell, and another person.
  body.origin = { deviceId: 'x', channel: 'browser-shell', subject: 'someone-else@x.test' };
  const res = await http(hub.http, t.owner).post(`${V1}/proposals`, JSON.stringify(body));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.origin.channel, 'desktop-sync');
  assert.equal(res.body.origin.subject, 'olga@x.test');
  const log = await http(hub.http, t.owner).get(`${V1}/history`);
  const row = (log.body.history ?? log.body.revisions ?? []).find((a) =>
    a.effects?.some((e) => e.doc === docOf(A))
  );
  assert.ok(row, log.text);
  assert.equal(row.origin?.channel, 'desktop-sync');
});
