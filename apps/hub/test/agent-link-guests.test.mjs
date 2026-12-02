// No cloud agent in a project that has a canvas-only audience (DDR-253 amendment, 2026-12-02; owner
// answer "Off with link guests"). The hub half: the control hop refuses to mint (so the relay never
// starts one), the role op names the reason, and the gate ends a session that is already running the
// moment a canvas-only session exists — every door, because the one resolver is the one that says no.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { hubAccessRefusal } from '../src/access-gate.mjs';
import { createAgentControl, createRoleLookup } from '../src/agent-control.mjs';
import { openAgentRevocations } from '../src/agent-revocations.mjs';
import { closeDsGrants, createDsGrantStore } from '../src/ds-grants.mjs';
import { addToken, tokensDbPath } from '../src/tokens.mjs';
import { agentWriteHold, createAudienceLookup } from '../src/write-provenance.mjs';

const require = createRequire(import.meta.url);

const secret = 'hub-secret-for-link-guests';
const project = 'proj-guests';
const sid = 'ses-gggggggg';
const person = 'ada@example.com';
const guest = 'guest@example.com';

const dirs = [];
const closers = [];
after(() => {
  for (const c of closers) c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function rig({ breakStore = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-'));
  dirs.push(dataDir);
  const revocations = openAgentRevocations({ dataDir, now: () => Date.now() - 1000 });
  const roles = createRoleLookup({ dataDir });
  const garbage = join(dataDir, 'not-a-database.db');
  if (breakStore) writeFileSync(garbage, 'this is not a database');
  const audiences = createAudienceLookup({
    dataDir,
    tokensDbPath: breakStore ? () => garbage : tokensDbPath,
  });
  closers.push(
    () => revocations.close(),
    () => roles.close(),
    () => audiences.close()
  );
  const control = createAgentControl({
    secret,
    project,
    revocations,
    roleFor: (s) => roles.roleFor(s),
    audiences,
  });
  const signIn = (label, role, owner = person) =>
    addToken(dataDir, { label, owner, role, expiresAt: Date.now() + 3_600_000 });
  const admitGuest = (label = 'g', expiresAt = Date.now() + 3_600_000) =>
    addToken(dataDir, {
      label,
      owner: guest,
      expiresAt,
      access: { v: 1, role: null, grants: [{ c: 'ui/Poster.tsx', r: 'viewer' }] },
    });
  return { dataDir, control, signIn, admitGuest, revocations };
}

const gate = (r, token) =>
  hubAccessRefusal({
    request: { method: 'GET', url: '/api/files', headers: { authorization: `Bearer ${token}` } },
    capability: 'read',
    scope: 'project',
    verify: () => null,
    agent: r.control.gate,
    plan: null,
  });

test('mint: allowed with no canvas-only session, refused `link-guests` (403) with one', () => {
  const r = rig();
  r.signIn('m', 'member');
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).status, 200);
  r.admitGuest();
  const second = r.control.handle({ op: 'mint', sid: 'ses-hhhhhhhh', subject: person });
  assert.deepEqual(second, { status: 403, body: { ok: false, reason: 'link-guests' } });
});

test('an expired canvas-only session is no audience; a project member session is not either', () => {
  const r = rig();
  r.signIn('m', 'member');
  r.admitGuest('old', Date.now() - 1);
  r.signIn('m2', 'viewer', 'bob@example.com');
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).status, 200);
});

test('role: the person can summon in principle, but the answer says why not while a guest is in', () => {
  const r = rig();
  r.signIn('m', 'member');
  assert.equal(r.control.handle({ op: 'role', subject: person }).body.canSummon, true);
  r.admitGuest();
  const body = r.control.handle({ op: 'role', subject: person }).body;
  assert.equal(body.canSummon, false);
  assert.equal(body.blocked, 'link-guests');
});

test('a LIVE session ends on its next request when a guest appears, on every door, and stays dead', () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  assert.equal(gate(r, token), null);
  const g = r.admitGuest();
  assert.ok(g);
  const refused = gate(r, token);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.reason, 'link-guests');
  assert.equal(r.revocations.isRevoked(sid), true);
  // the guest leaves: the dead session does not come back
  addToken(r.dataDir, { label: 'g', owner: guest, expiresAt: Date.now() - 1 });
  assert.equal(gate(r, token).body.reason, 'agent-revoked');
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).body.reason, 'revoked');
});

test('fail closed: a token store that cannot be read counts as an audience', () => {
  const r = rig({ breakStore: true });
  r.signIn('m', 'member');
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).body.reason, 'link-guests');
});

test('no lookup wired (a desktop-side hub, agents off) changes nothing', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-none-'));
  dirs.push(dataDir);
  const revocations = openAgentRevocations({ dataDir });
  const roles = createRoleLookup({ dataDir });
  closers.push(
    () => revocations.close(),
    () => roles.close()
  );
  const control = createAgentControl({
    secret,
    project,
    revocations,
    roleFor: (s) => roles.roleFor(s),
  });
  addToken(dataDir, { label: 'm', owner: person, role: 'member', expiresAt: Date.now() + 60_000 });
  assert.equal(control.handle({ op: 'mint', sid, subject: person }).status, 200);
});

// D5-3 (S2 run 5): a stored claim the lookup cannot read used to be skipped, i.e. "no audience". Now it
// decides the gate, so an unreadable row must count as one (fail closed), the same way an unreadable store does.
const INSERT_ROW =
  'INSERT INTO tokens (label, hash, scope, dev, created_at, last_used_at, expires_at, owner, read_only, role, access) VALUES (?, ?, NULL, 0, ?, NULL, ?, ?, 0, NULL, ?)';
let planted = 0;
function plantRow(r, accessText, expiresAt = Date.now() + 3_600_000) {
  const Database = require('better-sqlite3');
  const db = new Database(tokensDbPath(r.dataDir));
  try {
    planted += 1;
    db.prepare(INSERT_ROW).run(
      `bad-${planted}`,
      String(planted).padStart(64, 'h'),
      Date.now(),
      expiresAt,
      guest,
      accessText
    );
  } finally {
    db.close();
  }
}

for (const [name, text] of [
  ['unparseable JSON', '{not json'],
  ['a JSON null', 'null'],
  ['an array', '[]'],
  ['grants that is not a list', '{"v":1,"role":null,"grants":"ui/Poster.tsx"}'],
  ['a grant with no canvas path', '{"v":1,"role":null,"grants":[{"r":"viewer"}]}'],
]) {
  test(`fail closed: a stored claim that is ${name} counts as an audience`, () => {
    const r = rig();
    r.signIn('m', 'member');
    assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).status, 200);
    plantRow(r, text);
    const second = r.control.handle({ op: 'mint', sid: 'ses-hhhhhhhh', subject: person });
    assert.deepEqual(second, { status: 403, body: { ok: false, reason: 'link-guests' } });
  });
}

test('an expired unreadable row is no audience, and a project-role claim is not one either', () => {
  const r = rig();
  r.signIn('m', 'member');
  plantRow(r, '{not json', Date.now() - 1);
  addToken(r.dataDir, {
    label: 'role-claim',
    owner: 'rita@example.com',
    expiresAt: Date.now() + 60_000,
    access: { v: 1, role: 'viewer' },
  });
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).status, 200);
});

test('the copy hold holds (does not crash) on an unreadable claim row', () => {
  const r = rig();
  r.signIn('m', 'member');
  plantRow(r, '{not json');
  const audiences = createAudienceLookup({ dataDir: r.dataDir, tokensDbPath });
  closers.push(() => audiences.close());
  assert.equal(audiences.canvasOnlyAudiences().ok, false);
  const refusal = agentWriteHold({
    destinations: ['x.tsx'],
    allCanvases: [],
    agent: { sid, sub: person },
    nonce: '',
    provenance: { sessionReadsOf: () => ({ rels: [], wide: false, known: true }) },
    audiences,
    gate: r.control.gate,
    verifyConfirmNonce: () => ({ ok: false }),
  });
  assert.equal(refusal.code, 'confirm-required');
});

// D5-4 (S2 run 5): a design-library grant (`mdsg_…`, MAUDE_DS_LIBRARY_GRANTS=1) lets a NON-member read one design
// system — an audience narrower than the project that neither the session list nor the control plane counts
// (ds grants live only in the cell's `ds-grants.db`, so the cell is the only place that can know).
test('a live design-library grant is an audience while the flag is on; revoked, expired or flag-off is not', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-ds-'));
  dirs.push(dataDir);
  const revocations = openAgentRevocations({ dataDir });
  const roles = createRoleLookup({ dataDir });
  const audiences = createAudienceLookup({ dataDir, tokensDbPath });
  let flag = true;
  let t = Date.now();
  const grants = createDsGrantStore({
    dataDir,
    projectId: project,
    enabled: () => flag,
    now: () => t,
  });
  closers.push(
    () => revocations.close(),
    () => roles.close(),
    () => audiences.close(),
    () => closeDsGrants(dataDir)
  );
  const control = createAgentControl({
    secret,
    project,
    revocations,
    roleFor: (s) => roles.roleFor(s),
    audiences,
    dsGrantAudience: () => grants.enabled() && grants.list().length > 0,
  });
  addToken(dataDir, { label: 'm', owner: person, role: 'member', expiresAt: t + 30 * 86_400_000 });
  const mint = (s) => control.handle({ op: 'mint', sid: s, subject: person });
  assert.equal(mint(sid).status, 200);

  const { grant } = grants.mint({ system: 'brand', expiresInDays: 1 });
  assert.deepEqual(mint('ses-hhhhhhhh'), {
    status: 403,
    body: { ok: false, reason: 'link-guests' },
  });
  assert.equal(control.handle({ op: 'role', subject: person }).body.blocked, 'link-guests');

  flag = false; // the door is dark: the token reads nothing, so there is no audience
  assert.equal(mint('ses-iiiiiiii').status, 200);
  flag = true;
  assert.equal(mint('ses-jjjjjjjj').status, 403);

  assert.equal(grants.revoke(grant.id), true);
  assert.equal(mint('ses-kkkkkkkk').status, 200);

  grants.mint({ system: 'brand', expiresInDays: 1 });
  assert.equal(mint('ses-llllllll').status, 403);
  t += 2 * 86_400_000; // the grant expired
  assert.equal(mint('ses-mmmmmmmm').status, 200);
});

test('a design-library lookup that throws counts as an audience (fail closed)', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-ds-throw-'));
  dirs.push(dataDir);
  const revocations = openAgentRevocations({ dataDir });
  const roles = createRoleLookup({ dataDir });
  closers.push(
    () => revocations.close(),
    () => roles.close()
  );
  const control = createAgentControl({
    secret,
    project,
    revocations,
    roleFor: (s) => roles.roleFor(s),
    dsGrantAudience: () => {
      throw new Error('ds-grants.db is unreadable');
    },
  });
  addToken(dataDir, { label: 'm', owner: person, role: 'member', expiresAt: Date.now() + 60_000 });
  assert.equal(control.handle({ op: 'mint', sid, subject: person }).body.reason, 'link-guests');
});

// D5-5 (S2 run 5): the gate half of "fail closed". A session minted while everything was fine must be refused
// AND revoked the moment the audience question cannot be answered — not only refused to mint.
test('a session minted earlier is refused and revoked when the token store becomes unreadable', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-flip-'));
  dirs.push(dataDir);
  const garbage = join(dataDir, 'not-a-database.db');
  writeFileSync(garbage, 'this is not a database');
  let broken = false;
  const revocations = openAgentRevocations({ dataDir, now: () => Date.now() - 1000 });
  const roles = createRoleLookup({ dataDir });
  const audiences = createAudienceLookup({
    dataDir,
    tokensDbPath: (d) => (broken ? garbage : tokensDbPath(d)),
  });
  closers.push(
    () => revocations.close(),
    () => roles.close(),
    () => audiences.close()
  );
  const control = createAgentControl({
    secret,
    project,
    revocations,
    roleFor: (s) => roles.roleFor(s),
    audiences,
  });
  addToken(dataDir, {
    label: 'm',
    owner: person,
    role: 'member',
    expiresAt: Date.now() + 3_600_000,
  });
  const { token } = control.handle({ op: 'mint', sid, subject: person }).body;
  const r = { control, revocations };
  assert.equal(gate(r, token), null);
  // the store goes bad under a running session (the cell drops its cached handle and re-opens)
  broken = true;
  audiences.close();
  const refused = gate(r, token);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.reason, 'link-guests');
  assert.equal(revocations.isRevoked(sid), true);
  // and it stays dead once the store reads again
  broken = false;
  assert.equal(gate(r, token).body.reason, 'agent-revoked');
});

test('a session is refused and revoked when the audience check itself throws', () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  const throwing = {
    control: {
      gate: {
        ...r.control.gate,
        audienceBlocked: () => {
          throw new Error('lookup exploded');
        },
      },
    },
  };
  const refused = gate(throwing, token);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.reason, 'link-guests');
  assert.equal(r.revocations.isRevoked(sid), true);
});

// D5-6 (S2 run 5): the lookup ran on every agent request, parsing every token row. It keeps its last good answer
// for up to a second — but never across a write to the token store (SQLite `data_version` moves on every commit by
// another connection), and never an answer it could not read.
test('the audience answer is kept briefly, but a token written after it shows at once', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-cache-'));
  dirs.push(dataDir);
  let t = Date.now();
  addToken(dataDir, { label: 'm', owner: person, role: 'member', expiresAt: t + 3_600_000 });
  const audiences = createAudienceLookup({ dataDir, tokensDbPath, now: () => t });
  closers.push(() => audiences.close());
  const first = audiences.canvasOnlyAudiences();
  assert.deepEqual(first, { ok: true, audiences: [] });
  assert.equal(audiences.canvasOnlyAudiences(), first, 'unchanged store inside the window: kept');
  // a guest is written NOW — no waiting out the window
  addToken(dataDir, {
    label: 'g',
    owner: guest,
    expiresAt: t + 3_600_000,
    access: { v: 1, role: null, grants: [{ c: 'ui/Poster.tsx', r: 'viewer' }] },
  });
  const second = audiences.canvasOnlyAudiences();
  assert.equal(second.ok, true);
  assert.equal(second.audiences.length, 1);
  // time alone only ever ends a session: past the window the answer is read again, and the expiry shows
  t += 1_500;
  assert.equal(audiences.canvasOnlyAudiences().audiences.length, 1);
  t += 3_600_000;
  assert.equal(audiences.canvasOnlyAudiences().audiences.length, 0);
});

// R6-N3 (S2 run 6): the kept answer is the one object every caller gets; one that edited it (pushed an audience, flipped
// `ok`, cleared a grant list) would have edited the next caller's answer too.
test('the audience answer, kept or fresh, cannot be edited by a caller', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-frozen-'));
  dirs.push(dataDir);
  const t = Date.now();
  addToken(dataDir, {
    label: 'g',
    owner: guest,
    expiresAt: t + 3_600_000,
    access: { v: 1, role: null, grants: [{ c: 'ui/Poster.tsx', r: 'viewer' }] },
  });
  const audiences = createAudienceLookup({ dataDir, tokensDbPath, now: () => t });
  closers.push(() => audiences.close());
  for (const answer of [audiences.canvasOnlyAudiences(), audiences.canvasOnlyAudiences()]) {
    assert.equal(answer.audiences.length, 1);
    assert.throws(() => answer.audiences.push({ grants: [], sees: () => true }), TypeError);
    assert.throws(() => {
      answer.ok = false;
    }, TypeError);
    assert.throws(() => answer.audiences[0].grants.push('x'), TypeError);
    assert.throws(() => {
      answer.audiences[0].sees = () => true;
    }, TypeError);
  }
  assert.equal(audiences.canvasOnlyAudiences().audiences[0].sees('ui/Poster.tsx'), true);
  assert.equal(audiences.canvasOnlyAudiences().audiences[0].sees('ui/Other.tsx'), false);
});

test('an unreadable answer is never kept', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-guests-cache-bad-'));
  dirs.push(dataDir);
  const garbage = join(dataDir, 'not-a-database.db');
  writeFileSync(garbage, 'this is not a database');
  let bad = true;
  addToken(dataDir, { label: 'm', owner: person, role: 'member', expiresAt: Date.now() + 60_000 });
  const audiences = createAudienceLookup({
    dataDir,
    tokensDbPath: (d) => (bad ? garbage : tokensDbPath(d)),
  });
  closers.push(() => audiences.close());
  assert.equal(audiences.canvasOnlyAudiences().ok, false);
  bad = false;
  assert.equal(audiences.canvasOnlyAudiences().ok, true);
});
