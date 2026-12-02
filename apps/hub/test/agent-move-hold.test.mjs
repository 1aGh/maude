// S2 run-3 R3-B1 — the cross-canvas hold sees where a MOVE lands and what a move carries.
//
// The run-2 hold judged "a write to X after reading Y" from the paths a proposal CREATES and the current
// path of any doc it names. A move exposes content with no read at all: the destination of a `doc.move`
// (`to.path`), the paths a `dir.move` relocates, and a proposal made only of folder ops were all invisible,
// and an op the parser did not know went through as "nothing to judge". Fail-closed now: every path a
// proposal makes live is a destination, a move's source counts as READ by the session, and an op the door
// cannot read is held.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgentControl, createRoleLookup } from '../src/agent-control.mjs';
import { openAgentRevocations } from '../src/agent-revocations.mjs';
import { verifyConfirmNonce } from '../src/agent-token.mjs';
import { addToken, tokensDbPath } from '../src/tokens.mjs';
import {
  agentProposalHold,
  createAudienceLookup,
  describeCrossCopy,
  openWriteProvenance,
  proposalFootprint,
} from '../src/write-provenance.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATION = readFileSync(
  join(HERE, '..', 'src', 'project-transactions', 'hub-integration.mjs'),
  'utf8'
);

const secret = 'hub-secret-for-move-hold';
const project = 'proj-move';
const sid = 'ses-bbbbbbbb';
const person = 'bea@example.com';

const PUBLIC = '.design/public/x.tsx';
const INTERNAL = '.design/internal/pricing.tsx';
const OTHER = '.design/internal/roadmap.tsx';

const row = (doc, path, extra = {}) => ({ doc, path, retired: false, movedTo: null, ...extra });
const DOCS = [row('d/pub', PUBLIC), row('d/int', INTERNAL), row('d/road', OTHER)];

const dirs = [];
const closers = [];
after(() => {
  for (const c of closers) c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-move-'));
  dirs.push(dataDir);
  const revocations = openAgentRevocations({ dataDir, now: () => Date.now() - 1000 });
  const roles = createRoleLookup({ dataDir });
  const provenance = openWriteProvenance({ dataDir });
  const audiences = createAudienceLookup({ dataDir, tokensDbPath });
  closers.push(
    () => revocations.close(),
    () => roles.close(),
    () => provenance.close(),
    () => audiences.close()
  );
  const events = [];
  const control = createAgentControl({
    secret,
    project,
    revocations,
    roleFor: (s) => roles.roleFor(s),
    audit: (e) => events.push(e),
    provenance,
  });
  addToken(dataDir, {
    label: 'studio-bea',
    owner: person,
    role: 'member',
    expiresAt: Date.now() + 3_600_000,
  });
  control.handle({ op: 'mint', sid, subject: person });
  return { dataDir, provenance, audiences, control, events };
}

/** A link guest granted exactly `canvases`. */
const guest = (r, canvases, who = 'guest@x.co') =>
  addToken(r.dataDir, {
    label: `canvas-${who.split('@')[0]}`,
    owner: who,
    readOnly: true,
    expiresAt: Date.now() + 3_600_000,
    access: { v: 1, role: null, grants: canvases.map((c) => ({ c, r: 'observer' })) },
  });

/** The session reported its reads (a closed turn): it read exactly `rels`, nothing wide. */
const reported = (r, rels) => r.provenance.noteReads({ sid, subject: person, rels });

const body = (ops) => JSON.stringify({ action: { operations: ops } });

function holdFor(r, ops, { docs = DOCS, nonce = '' } = {}) {
  return agentProposalHold({
    bytes: typeof ops === 'string' ? ops : body(ops),
    docs,
    agent: { sid, sub: person },
    nonce,
    provenance: r.provenance,
    audiences: r.audiences,
    gate: r.control.gate,
    audit: (e) => r.events.push(e),
    verifyConfirmNonce,
  });
}

// ------------------------------------------------------------------ route 1: dir.move, then doc.move

test('R3-B1 route 1: dir.move then doc.move of an internal canvas onto a guest-granted path is held', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, []); // the agent read nothing: no tracker could have seen this write coming
  const ops = [
    { op: 'dir.move', from: '.design/public', to: '.design/public-old' },
    { op: 'doc.move', doc: 'd/int', to: { path: PUBLIC } },
  ];
  const refusal = holdFor(r, ops);
  assert.equal(refusal?.code, 'confirm-required');
  assert.ok(refusal.held.destinations.includes(PUBLIC), 'the move lands on the guest path');
  assert.deepEqual(refusal.held.sources, [INTERNAL], 'the moved canvas counts as read');
});

test('R3-B1 route 1, as two proposals: the second (a lone doc.move onto the vacated path) is held', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, []);
  // After step 1 landed the manifest has the public canvas under public-old.
  const after1 = [row('d/pub2', '.design/public-old/x.tsx'), row('d/int', INTERNAL)];
  const refusal = holdFor(r, [{ op: 'doc.move', doc: 'd/int', to: { path: PUBLIC } }], {
    docs: after1,
  });
  assert.equal(refusal?.code, 'confirm-required');
  assert.deepEqual(refusal.held.destinations, [PUBLIC]);
  assert.deepEqual(refusal.held.sources, [INTERNAL]);
});

test('R3-B1: writing the vacated path in the same proposal does not hide the moved canvas', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, []);
  const refusal = holdFor(r, [
    { op: 'doc.move', doc: 'd/int', to: { path: PUBLIC } },
    { op: 'doc.create', doc: 'd/filler', path: INTERNAL, lanes: {} },
  ]);
  assert.equal(refusal?.code, 'confirm-required');
  assert.deepEqual(
    refusal.held.sources,
    [INTERNAL],
    'the source is named though it is a destination too'
  );
});

test("R3-B1: a nonce minted over the cell's words lets the held move through, once", () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, []);
  const ops = [{ op: 'doc.move', doc: 'd/int', to: { path: PUBLIC } }];
  const refusal = holdFor(r, ops);
  assert.equal(refusal.action, describeCrossCopy({ destinations: [PUBLIC], sources: [INTERNAL] }));
  const nonce = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    kind: 'cross-canvas',
    ...refusal.held,
    description: refusal.action,
  }).body.nonce;
  assert.equal(holdFor(r, ops, { nonce }), null);
  assert.equal(holdFor(r, ops, { nonce })?.code, 'confirm-required', 'spent');
});

// ------------------------------------------------------------------ folder-only proposals

test('R3-B1: a proposal made only of folder ops is judged, not skipped', () => {
  // The footprint of a proposal of folder ops only: where each relocated canvas lands, and what moved.
  const docs = [row('d/int', INTERNAL), row('d/int2', '.design/public2/zz.tsx')];
  const fp = proposalFootprint({
    bytes: body([{ op: 'dir.move', from: '.design/internal', to: '.design/public2' }]),
    docs,
  });
  assert.equal(fp.unreadable, false);
  assert.ok(fp.destinations.includes('.design/public2/pricing.tsx'), 'the relocated descendant');
  assert.deepEqual(fp.moveSources, [INTERNAL]);
});

test('R3-B1: a lone dir.move whose result lands on a guest path is held', () => {
  const r = rig();
  guest(r, ['.design/pub/pricing.tsx']);
  reported(r, []);
  const refusal = holdFor(r, [{ op: 'dir.move', from: '.design/internal', to: '.design/pub' }]);
  assert.equal(refusal?.code, 'confirm-required');
  assert.ok(refusal.held.destinations.includes('.design/pub/pricing.tsx'));
  assert.ok(refusal.held.sources.includes(INTERNAL));
});

test('R3-B1: two dir.move hops are followed (a → b → c), not judged on the first only', () => {
  const r = rig();
  guest(r, ['.design/c/pricing.tsx']);
  reported(r, []);
  const refusal = holdFor(r, [
    { op: 'dir.move', from: '.design/internal', to: '.design/b' },
    { op: 'dir.move', from: '.design/b', to: '.design/c' },
  ]);
  assert.equal(refusal?.code, 'confirm-required');
  assert.ok(refusal.held.destinations.includes('.design/c/pricing.tsx'));
});

test('a folder-only proposal nobody can read the result of stays free (no audience sees it)', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, [INTERNAL]);
  assert.equal(
    holdFor(r, [{ op: 'dir.move', from: '.design/internal', to: '.design/archive' }]),
    null
  );
  assert.equal(holdFor(r, [{ op: 'dir.create', path: '.design/new' }]), null);
});

// ------------------------------------------------------------------ an op the door cannot read

test('R3-B1: an op the hold does not know is held, never passed as "nothing to judge"', () => {
  const r = rig();
  reported(r, []); // no audience at all: the unknown op is held anyway
  for (const ops of [
    [{ op: 'frobnicate', doc: 'd/int' }],
    [{ op: 'doc.move', doc: 'd/int' }], // a move with no destination
    [{ op: 'dir.move', from: '.design/internal' }], // …and a folder move with none
    [{ op: 'lane.replace', doc: 'no/such/doc', lane: 'html', content: 'x' }],
    [{ nonsense: true }],
    [null],
  ]) {
    const refusal = holdFor(r, ops);
    assert.equal(refusal?.code, 'confirm-required', JSON.stringify(ops));
    assert.deepEqual(refusal.held.destinations, ['*']);
  }
  for (const raw of ['not json', '{}', '{"action":{}}', '{"action":{"operations":"x"}}', '[]']) {
    assert.equal(holdFor(r, raw)?.code, 'confirm-required', raw);
  }
});

test('R3-B1: an unreadable proposal can be confirmed by the person, then goes to the kernel', () => {
  const r = rig();
  reported(r, []);
  const ops = [{ op: 'frobnicate' }];
  const refusal = holdFor(r, ops);
  const nonce = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    kind: 'cross-canvas',
    ...refusal.held,
    description: refusal.action,
  }).body.nonce;
  assert.ok(nonce, 'the cell can describe it, so the person can confirm it');
  assert.equal(holdFor(r, ops, { nonce }), null);
});

test('R3-B1: history undo / redo / restore-all / trash.restore count as a write to every canvas', () => {
  for (const op of [
    { op: 'history.undo', actionId: 'a_1' },
    { op: 'history.redo', actionIds: ['a_1', 'a_2'] },
    { op: 'history.restore', revision: 3 },
    { op: 'trash.restore', entry: 'n_abc' },
  ]) {
    const r = rig();
    guest(r, [PUBLIC]);
    reported(r, [INTERNAL]);
    const refusal = holdFor(r, [op]);
    assert.equal(refusal?.code, 'confirm-required', op.op);
    assert.ok(refusal.held.sources.includes(INTERNAL), op.op);
  }
  // …and with nothing read outside the audience they pass.
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, [PUBLIC]);
  assert.equal(holdFor(r, [{ op: 'history.undo', actionId: 'a_1' }]), null);
});

test('R3-B1: a restore of named docs is a write to those docs only', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, [INTERNAL]);
  assert.equal(holdFor(r, [{ op: 'history.restore', revision: 3, docs: ['d/road'] }]), null);
  assert.equal(
    holdFor(r, [{ op: 'history.restore', revision: 3, docs: ['d/pub'] }])?.code,
    'confirm-required'
  );
});

// ------------------------------------------------------------------ what stays as before

test('the sidecar writeback shapes (lane.replace, doc.create) are judged exactly as before', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, [INTERNAL]);
  assert.equal(
    holdFor(r, [{ op: 'lane.replace', doc: 'd/pub', lane: 'html', content: 'x' }])?.code,
    'confirm-required'
  );
  assert.equal(
    holdFor(r, [{ op: 'lane.replace', doc: 'd/road', lane: 'html', content: 'x' }]),
    null,
    'no audience sees roadmap'
  );
  assert.equal(
    holdFor(r, [{ op: 'doc.create', doc: 'd/new', path: PUBLIC, lanes: {} }])?.code,
    'confirm-required'
  );
});

test('an edit that follows a moved canvas is judged on where it lands', () => {
  const r = rig();
  guest(r, ['.design/b/pricing.tsx']);
  reported(r, [OTHER]);
  const docs = [
    row('d/int', INTERNAL, { retired: true, movedTo: '.design/b/pricing.tsx' }),
    row('d/road', OTHER),
  ];
  const refusal = holdFor(r, [{ op: 'lane.replace', doc: 'd/int', lane: 'html', content: 'x' }], {
    docs,
  });
  assert.equal(refusal?.code, 'confirm-required');
  assert.ok(refusal.held.destinations.includes('.design/b/pricing.tsx'));
});

test('a move between canvases nobody narrower reads is free, even after a read', () => {
  const r = rig();
  guest(r, [PUBLIC]);
  reported(r, [INTERNAL]);
  assert.equal(
    holdFor(r, [{ op: 'doc.move', doc: 'd/int', to: { path: '.design/internal/renamed.tsx' } }]),
    null
  );
});

test('the proposals door runs the footprint hold, not a destinations list of its own', () => {
  assert.match(INTEGRATION, /agentProposalHold\(/);
  assert.doesNotMatch(INTEGRATION, /proposalDestinations/);
});
