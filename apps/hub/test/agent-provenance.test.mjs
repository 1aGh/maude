// Provenance by channel, read records and the cross-canvas copy hold — hub half
// (cloud-cell agent, Task 2.8; S1 A-B2 / chain C2, D-S11, A-S3).

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgentControl, createRoleLookup } from '../src/agent-control.mjs';
import { handleAgentProvenanceRoutes } from '../src/agent-provenance-door.mjs';
import { openAgentRevocations } from '../src/agent-revocations.mjs';
import {
  AGENT_ROUTES,
  CONFIRM_HEADER,
  matchAgentRoute,
  verifyConfirmNonce,
  withAgentVerify,
} from '../src/agent-token.mjs';
import { handleFileDoor } from '../src/file-door.mjs';
import { closeJournal, openJournal } from '../src/journal.mjs';
import { rowFor } from '../src/routes-v2/index.mjs';
import { addToken, tokensDbPath, verifyToken } from '../src/tokens.mjs';
import {
  agentWriteHold,
  createAudienceLookup,
  describeCrossCopy,
  describeInstructionLoad,
  openWriteProvenance,
} from '../src/write-provenance.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = readFileSync(join(HERE, '..', 'src', 'server.mjs'), 'utf8');
const INTEGRATION = readFileSync(
  join(HERE, '..', 'src', 'project-transactions', 'hub-integration.mjs'),
  'utf8'
);

const secret = 'hub-secret-for-provenance';
const project = 'proj-prov';
const sid = 'ses-aaaaaaaa';
const person = 'bea@example.com';

const dirs = [];
const closers = [];
after(() => {
  for (const c of closers) c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-prov-'));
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
  const verify = withAgentVerify((t) => verifyToken(dataDir, t, secret), control.gate);
  const mint = (s = sid, who = person) =>
    control.handle({ op: 'mint', sid: s, subject: who }).body.token;
  return { dataDir, revocations, control, provenance, audiences, events, verify, mint };
}

const door = (r, { path, method = 'GET', bearer = null, body = null }) => {
  let answer = null;
  const handled = handleAgentProvenanceRoutes({
    path,
    method,
    bearer,
    verify: r.verify,
    body,
    provenance: r.provenance,
    respondJson: (status, payload) => {
      answer = { status, payload };
    },
  });
  return { handled, ...(answer ?? {}) };
};

// ------------------------------------------------------------------ the provenance door

test('GET /api/provenance: an agent sees who wrote what and who it works for; nobody else does', () => {
  const r = rig();
  r.provenance.noteWrite({ rel: 'notes/a.md', channel: 'canvas-frame', subject: person });
  const token = r.mint();
  const ok = door(r, { path: '/api/provenance', bearer: token });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.payload.you, { subject: person, sid });
  assert.equal(ok.payload.writes['notes/a.md'].channel, 'canvas-frame');
  // A person's own token, no token, and a made-up one all get the same bare 404.
  const human = addToken(r.dataDir, { label: 'mac', owner: person, role: 'member' }).value;
  for (const bearer of [human, null, 'mau_nope']) {
    const res = door(r, { path: '/api/provenance', bearer });
    assert.equal(res.status, 404, String(bearer));
    assert.deepEqual(res.payload, { error: 'not found' });
  }
});

test('POST /api/agent/reads: the session and person come from the token, never the body', () => {
  const r = rig();
  const token = r.mint();
  const res = door(r, {
    path: '/api/agent/reads',
    method: 'POST',
    bearer: token,
    body: {
      turn: 1,
      rels: ['a.tsx', '../x'],
      sid: 'ses-bbbbbbbb',
      subject: 'owner@x.co',
      wide: true,
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.payload.kept, 1);
  assert.deepEqual(
    r.provenance.readsOf(sid).map((x) => x.rel),
    ['*', 'a.tsx']
  );
  assert.deepEqual(
    r.provenance.readsOf('ses-bbbbbbbb'),
    [],
    'the body cannot name another session'
  );
  // The audit sees them through the control hop, for the person who runs the session only.
  assert.equal(r.control.handle({ op: 'reads', sid, subject: person }).body.reads.length, 2);
  assert.equal(r.control.handle({ op: 'reads', sid, subject: 'other@x.co' }).status, 403);
  // Not an agent: not found. A GET on the reads door: method not allowed for an agent.
  const human = addToken(r.dataDir, { label: 'mac', owner: person, role: 'member' }).value;
  assert.equal(
    door(r, { path: '/api/agent/reads', method: 'POST', bearer: human, body: {} }).status,
    404
  );
  assert.equal(door(r, { path: '/api/agent/reads', method: 'GET', bearer: token }).status, 405);
});

test('the doors are on the agent allow-list and in the route table, and nothing wider', () => {
  assert.equal(matchAgentRoute('GET', '/api/provenance')?.id, 'provenance-read');
  assert.equal(matchAgentRoute('POST', '/api/agent/reads')?.id, 'reads-report');
  assert.equal(matchAgentRoute('PUT', '/api/provenance'), null);
  assert.equal(matchAgentRoute('GET', '/api/agent/reads'), null);
  assert.ok(AGENT_ROUTES.every((e) => e.id !== 'reads-report' || e.cap === 'edit'));
  assert.equal(rowFor('/api/provenance')?.scope, 'project');
  assert.equal(rowFor('/api/agent/reads')?.scope, 'project');
});

// ----------------------------------------------------- the hold's two confirmable kinds

test('the cell describes a held cross-canvas copy and an instruction file; a nonce spends once', () => {
  const r = rig();
  r.mint();
  const body = {
    sid,
    subject: person,
    kind: 'cross-canvas',
    destinations: ['x.tsx'],
    sources: ['y.tsx'],
  };
  const d = r.control.handle({ op: 'describe', ...body });
  assert.equal(d.status, 200);
  assert.equal(
    d.body.description,
    describeCrossCopy({ destinations: ['x.tsx'], sources: ['y.tsx'] })
  );
  // The browser must echo the cell's words.
  assert.equal(
    r.control.handle({ op: 'confirm', ...body, description: 'something nicer' }).status,
    409
  );
  const c = r.control.handle({ op: 'confirm', ...body, description: d.body.description });
  assert.equal(c.status, 200);
  const ctx = {
    secret,
    nonce: c.body.nonce,
    project,
    sid,
    subject: person,
    action: d.body.description,
    revocations: r.revocations,
  };
  assert.equal(verifyConfirmNonce(ctx).ok, true);
  assert.equal(verifyConfirmNonce(ctx).reason, 'replayed');

  const sha = 'a'.repeat(64);
  const inst = r.control.handle({
    op: 'describe',
    sid,
    subject: person,
    kind: 'instruction',
    rel: 'AGENTS.md',
    sha256: sha,
  });
  assert.equal(inst.body.description, describeInstructionLoad({ rel: 'AGENTS.md', sha256: sha }));
  // Malformed holds are not confirmable, and neither is an unknown kind.
  for (const bad of [
    { kind: 'instruction', rel: '../AGENTS.md', sha256: sha },
    { kind: 'instruction', rel: 'AGENTS.md', sha256: 'short' },
    { kind: 'cross-canvas', destinations: [], sources: [] },
    { kind: 'cross-canvas', destinations: ['../x'], sources: [] },
    { kind: 'made-up' },
  ]) {
    assert.equal(
      r.control.handle({ op: 'describe', sid, subject: person, ...bad }).status,
      400,
      JSON.stringify(bad)
    );
  }
});

function holdFor(r, { destinations, nonce = '', agent = { sid, sub: person } }) {
  return agentWriteHold({
    destinations,
    allCanvases: ['x.tsx', 'y.tsx', 'z.tsx'],
    agent,
    nonce,
    provenance: r.provenance,
    audiences: r.audiences,
    gate: r.control.gate,
    audit: (e) => r.events.push(e),
    verifyConfirmNonce,
  });
}

const grantedTo = (r, who, canvases) =>
  addToken(r.dataDir, {
    label: `canvas-${who.split('@')[0]}`,
    owner: who,
    readOnly: true,
    expiresAt: Date.now() + 3_600_000,
    access: { v: 1, role: null, grants: canvases.map((c) => ({ c, r: 'observer' })) },
  });

test('the audiences are the live canvas-only sessions, and a member is never one', () => {
  const r = rig();
  assert.deepEqual(r.audiences.canvasOnlyAudiences().audiences, []);
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  const got = r.audiences.canvasOnlyAudiences();
  assert.equal(got.ok, true);
  assert.equal(got.audiences.length, 1);
  assert.equal(got.audiences[0].sees('x.tsx'), true);
  assert.equal(got.audiences[0].sees('y.tsx'), false);
});

test('chain C4 of D-S11: after reading Y, a write to X (which only petra sees) is held, then confirmed once', () => {
  const r = rig();
  r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  r.provenance.noteReads({ sid, subject: person, turn: 3, rels: ['y.tsx', 'x.tsx'] });

  const refusal = holdFor(r, { destinations: ['x.tsx'] });
  assert.equal(refusal.code, 'confirm-required');
  assert.equal(refusal.action, describeCrossCopy({ destinations: ['x.tsx'], sources: ['y.tsx'] }));
  assert.deepEqual(refusal.held, {
    kind: 'cross-canvas',
    destinations: ['x.tsx'],
    sources: ['y.tsx'],
  });
  assert.ok(r.events.some((e) => e.kind === 'agent-held'));

  // The person's browser confirms the cell's words; the retry carries the nonce.
  const body = { sid, subject: person, kind: 'cross-canvas', ...refusal.held };
  const nonce = r.control.handle({ op: 'confirm', ...body, description: refusal.action }).body
    .nonce;
  assert.equal(holdFor(r, { destinations: ['x.tsx'], nonce }), null);
  // Spent: the same nonce does not release a second write.
  assert.equal(holdFor(r, { destinations: ['x.tsx'], nonce }).code, 'confirm-required');
  // A nonce for another set of canvases does not release this one.
  const other = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    kind: 'cross-canvas',
    destinations: ['x.tsx'],
    sources: ['z.tsx'],
    description: describeCrossCopy({ destinations: ['x.tsx'], sources: ['z.tsx'] }),
  }).body.nonce;
  assert.equal(holdFor(r, { destinations: ['x.tsx'], nonce: other }).code, 'confirm-required');
});

test('no hold when nobody reads less than the project, or when the turn read nothing outside the audience', () => {
  const r = rig();
  r.mint();
  r.provenance.noteReads({ sid, subject: person, turn: 1, rels: ['y.tsx'] });
  assert.equal(holdFor(r, { destinations: ['x.tsx'] }), null, 'only members can read x');
  grantedTo(r, 'petra@x.co', ['x.tsx', 'y.tsx']);
  assert.equal(holdFor(r, { destinations: ['x.tsx'] }), null, 'petra sees y too');
});

test('a session that never reported its reads is held like one that read everything', () => {
  const r = rig();
  r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  const refusal = holdFor(r, { destinations: ['x.tsx'] });
  assert.equal(refusal.code, 'confirm-required');
  assert.deepEqual(refusal.held.sources, ['y.tsx', 'z.tsx']);
});

test('B1(b): reads accumulate for the whole session — a later clean report does not lift the hold', () => {
  const r = rig();
  r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  r.provenance.noteReads({ sid, subject: person, turn: 1, rels: ['y.tsx'] });
  assert.equal(holdFor(r, { destinations: ['x.tsx'] }).code, 'confirm-required');
  // Turn 2 reports nothing outside x (the agent writes Y from its context window): still held.
  r.provenance.noteReads({ sid, subject: person, turn: 2, rels: ['x.tsx'] });
  const again = holdFor(r, { destinations: ['x.tsx'] });
  assert.equal(again.code, 'confirm-required');
  assert.deepEqual(again.held.sources, ['y.tsx']);
  // An empty report (a deferred writeback's fresh turn) does not lift it either.
  r.provenance.noteReads({ sid, subject: person, turn: 3, rels: [] });
  assert.equal(holdFor(r, { destinations: ['x.tsx'] }).code, 'confirm-required');
});

test("B1(a): the turn is the cell's, not the agent's — a forged high turn freezes nothing", () => {
  const r = rig();
  const token = r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  const post = (body) => door(r, { path: '/api/agent/reads', method: 'POST', bearer: token, body });
  // The attacker's one forged call: a huge turn and nothing read.
  assert.equal(post({ turn: 999_999, rels: [] }).status, 200);
  // The real report that follows, from the sidecar, under its own (lower) turn number.
  assert.equal(post({ turn: 1, rels: ['y.tsx'] }).status, 200);
  const refusal = holdFor(r, { destinations: ['x.tsx'] });
  assert.equal(refusal?.code, 'confirm-required');
  assert.deepEqual(refusal.held.sources, ['y.tsx']);
  // Whatever the body says, the stored turns are the cell's own counter.
  assert.deepEqual(
    r.provenance.readsOf(sid).map((x) => x.turn),
    [2]
  );
  // A garbage turn is not a reason to refuse a report (it is not read at all).
  assert.equal(post({ turn: -1, rels: ['z.tsx'] }).status, 200);
});

// ---- S2 run-2 R-B2: the agent's own report cannot close a turn; only the relay's word does.

const turn = (r, phase, who = person, s = sid) =>
  r.control.handle({ op: 'turn', sid: s, subject: who, phase });

test('R-B2: a forged empty report first, then a mid-turn proposal, is held — the session is still wide', () => {
  const r = rig();
  const token = r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  assert.equal(turn(r, 'open').body.ok, true, "the relay's prompt opens the turn");
  const post = (body) => door(r, { path: '/api/agent/reads', method: 'POST', bearer: token, body });
  // The agent's shell: an empty report, so the session counts as "reported" with nothing read.
  assert.equal(post({ rels: [] }).status, 200);
  const refusal = holdFor(r, { destinations: ['x.tsx'] });
  assert.equal(
    refusal?.code,
    'confirm-required',
    'judged against the empty record, it was NOT held'
  );
  assert.deepEqual(refusal.held.sources, ['y.tsx', 'z.tsx'], 'an open turn reads as every canvas');
  // More of the agent's own reports do not close it either.
  post({ rels: ['x.tsx'] });
  assert.equal(holdFor(r, { destinations: ['x.tsx'] })?.code, 'confirm-required');
});

test('R-B2: the sidecar writeback — report first, then the relay says reported — is judged on the real record', () => {
  const r = rig();
  const token = r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  turn(r, 'open');
  // The sidecar's real report: it read only x (the canvas it is rewriting).
  door(r, { path: '/api/agent/reads', method: 'POST', bearer: token, body: { rels: ['x.tsx'] } });
  assert.equal(holdFor(r, { destinations: ['x.tsx'] })?.code, 'confirm-required', 'still open');
  assert.equal(turn(r, 'reported').body.ok, true);
  assert.equal(holdFor(r, { destinations: ['x.tsx'] }), null, 'the writeback goes through');
  // …and a report that named y lands as a hold, as before.
  door(r, { path: '/api/agent/reads', method: 'POST', bearer: token, body: { rels: ['y.tsx'] } });
  assert.deepEqual(holdFor(r, { destinations: ['x.tsx'] }).held.sources, ['y.tsx']);
  // The next prompt opens the next turn.
  turn(r, 'open');
  assert.deepEqual(holdFor(r, { destinations: ['x.tsx'] }).held.sources, ['y.tsx', 'z.tsx']);
});

test('R-B2: an agent bearer cannot say a turn is reported; the control hop refuses a stranger and a bad phase', () => {
  const r = rig();
  const token = r.mint();
  grantedTo(r, 'petra@x.co', ['x.tsx']);
  turn(r, 'open');
  // Neither agent door takes a turn, a phase or an "open" flag: the body is read for `rels` and `wide` only.
  door(r, {
    path: '/api/agent/reads',
    method: 'POST',
    bearer: token,
    body: { rels: [], wide: false, phase: 'reported', open: false, reported: true },
  });
  assert.equal(holdFor(r, { destinations: ['x.tsx'] })?.code, 'confirm-required');
  assert.equal(turn(r, 'reported', 'mallory@x.co').status, 403, "not the session's person");
  assert.equal(
    turn(r, 'reported', person, 'ses-unknownx').status,
    403,
    'a session the hub never minted'
  );
  assert.equal(turn(r, 'closed').status, 400);
  assert.equal(
    r.control.handle({ op: 'turn', sid: 'x', subject: person, phase: 'open' }).status,
    400
  );
  // The hop has no phase an agent token could reach: it is not on the agent allow-list.
  assert.equal(matchAgentRoute('POST', '/_agent-control'), null);
  assert.equal(holdFor(r, { destinations: ['x.tsx'] })?.code, 'confirm-required');
});

test('R-B2: an open turn is on disk — a hub restart does not forget it; sessions are independent', () => {
  const r = rig();
  r.mint();
  r.mint('ses-bbbbbbbb');
  turn(r, 'open');
  assert.equal(r.provenance.turnOpenOf(sid), true);
  assert.equal(r.provenance.turnOpenOf('ses-bbbbbbbb'), false);
  const again = openWriteProvenance({ dataDir: r.dataDir });
  closers.push(() => again.close());
  assert.equal(again.turnOpenOf(sid), true, 'restart');
  again.noteReads({ sid, subject: person, rels: ['x.tsx'] });
  assert.equal(again.sessionReadsOf(sid).wide, true);
  again.noteTurn({ sid, phase: 'reported' });
  assert.equal(again.sessionReadsOf(sid).wide, false);
});

test('R-B2: a control hop with no provenance store cannot hold, so it refuses (the relay then refuses the prompt)', () => {
  const r = rig();
  r.mint();
  const bare = createAgentControl({
    secret,
    project,
    revocations: r.revocations,
    roleFor: () => 'member',
    audit: () => {},
  });
  bare.handle({ op: 'mint', sid, subject: person });
  assert.equal(bare.handle({ op: 'turn', sid, subject: person, phase: 'open' }).status, 503);
});

test('an unreadable token store holds rather than guessing who can read the destination', () => {
  const r = rig();
  r.mint();
  const broken = { canvasOnlyAudiences: () => ({ ok: false, audiences: [] }) };
  const refusal = agentWriteHold({
    destinations: ['x.tsx'],
    allCanvases: [],
    agent: { sid, sub: person },
    nonce: '',
    provenance: r.provenance,
    audiences: broken,
    gate: r.control.gate,
    verifyConfirmNonce,
  });
  assert.equal(refusal.code, 'confirm-required');
});

test('the audit knows the two new kinds', () => {
  const r = rig();
  for (const kind of ['agent-held', 'agent-reads'])
    assert.equal(
      r.control.handle({ op: 'audit', kind, sid, subject: person, detail: 'x' }).status,
      200
    );
});

// ------------------------------------------------------- the file door records the channel

function putExchange({ rel, body = 'BYTES', bearer, method = 'PUT' }) {
  const request = {
    headers: { authorization: `Bearer ${bearer}` },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body);
    },
  };
  let status = 0;
  const response = new Writable({ write: (_c, _e, cb) => cb() });
  response.writeHead = (s) => {
    status = s;
    return response;
  };
  return { request, response, method, pathname: `/api/file/${rel}`, status: () => status };
}

test('the file door records the last write per path with the channel its credential implies', async () => {
  const r = rig();
  const designRoot = mkdtempSync(join(tmpdir(), 'agent-prov-root-'));
  dirs.push(designRoot);
  mkdirSync(join(designRoot, 'system/ds'), { recursive: true });
  writeFileSync(join(designRoot, 'config.json'), '{"canvasGroups":[{"path":"system"}]}');
  const journal = openJournal(r.dataDir);
  closers.push(() => closeJournal(r.dataDir));
  const desktop = addToken(r.dataDir, {
    label: 'bea-mac',
    owner: person,
    role: 'member',
    scope: '*',
  }).value;
  const ctx = (ex) => ({
    request: ex.request,
    response: ex.response,
    pathname: ex.pathname,
    method: ex.method,
    dataDir: r.dataDir,
    secret,
    designRoot,
    journal,
    provenance: r.provenance,
    loopbackSyncLabel: 'cell-loopback-sync',
    onWritten: ({ path }) => journal.recordWrite({ designRoot, path, source: 'peer-put' }),
    onDeleted: ({ path }) =>
      journal.recordWrite({ designRoot, path, source: 'peer-put', deleted: true }),
  });
  // `withAgentVerify` is registered the way the hub does it: one verifier for every door.
  const { setAgentVerifier } = await import('../src/tokens.mjs');
  setAgentVerifier(withAgentVerify(() => null, r.control.gate));
  closers.push(() => setAgentVerifier(null));

  const a = putExchange({ rel: 'system/ds/brand.css', bearer: desktop });
  await handleFileDoor(ctx(a));
  assert.equal(a.status(), 200);
  assert.deepEqual(
    (({ channel, subject }) => ({ channel, subject }))(
      r.provenance.lastWrites(['system/ds/brand.css'])['system/ds/brand.css']
    ),
    { channel: 'desktop-sync', subject: person }
  );

  const agentToken = r.mint();
  const b = putExchange({ rel: 'system/ds/brand.css', bearer: agentToken, body: 'AGENT BYTES' });
  await handleFileDoor(ctx(b));
  assert.equal(b.status(), 200);
  const got = r.provenance.lastWrites(['system/ds/brand.css'])['system/ds/brand.css'];
  assert.equal(got.channel, 'agent-session', 'the agent token is the agent channel');
  assert.equal(got.subject, person);
  assert.equal(got.sid, sid);
});

// ------------------------------------------------------------------------- the wiring

test('server.mjs and hub-integration wire the stamp, the hold and the doors', () => {
  assert.match(SERVER, /channelOfMatch\(m,/, 'acceptedAuth reads the channel from the credential');
  assert.match(SERVER, /provenance: writeProvenance/, 'the stores reach every door');
  assert.match(SERVER, /handleAgentProvenanceRoutes\(/);
  assert.match(SERVER, /writeProvenance\?\.close\(\)/);
  assert.match(INTEGRATION, /stamp: \{/, 'the proposal is stamped by the cell');
  assert.match(INTEGRATION, /agentProposalHold\(/, 'the cross-canvas hold runs before the kernel');
  assert.match(INTEGRATION, /noteAcceptedWrites/, 'an accepted write is remembered by path');
  assert.equal(CONFIRM_HEADER, 'x-maude-confirm');
});
