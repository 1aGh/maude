// The agent token (cloud-cell agent, Task 1.4; S1 D-S1, D-S2, A-S6).

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { hubAccessRefusal } from '../src/access-gate.mjs';
import { openAgentRevocations } from '../src/agent-revocations.mjs';
import {
  AGENT_ROUTES,
  AGENT_TOKEN_PREFIX,
  AGENT_TOKEN_TTL_MS,
  authorizeAgentRequest,
  CONFIRM_HEADER,
  deriveAgentKey,
  describeAgentAction,
  effectiveAgentRole,
  isAgentToken,
  matchAgentRoute,
  mintAgentToken,
  mintConfirmNonce,
  relFromFileDoorPath,
  resolveAgentSession,
  verifyAgentToken,
  verifyConfirmNonce,
  withAgentVerify,
} from '../src/agent-token.mjs';
import { parseFileDoorPath } from '../src/file-door.mjs';
import { mintRenderToken, verifyRenderToken } from '../src/render-token.mjs';
import { can } from '../src/role-matrix.mjs';

const secret = 'hub-secret-for-tests';
const project = 'proj-1';
const sid = 'sess-aaaaaaaa';
const person = 'a@b.c';

const dirs = [];
const stores = [];
after(() => {
  for (const s of stores) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A real durable store, opened at `t0 - 1` so tokens minted at `t0` are after its boot floor. */
function store(t0) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-tok-'));
  dirs.push(dataDir);
  const s = openAgentRevocations({ dataDir, now: () => t0 - 1 });
  stores.push(s);
  return s;
}

/** The thing the fix replaces: remembers nothing, so a revoked session keeps working. */
const nonRevokingStub = () => ({
  floor: 0,
  isRevoked: () => false,
  revoke: () => true,
  spend: () => true,
});

const T0 = 20_000_000;
const roles = (initial) => {
  const state = { role: initial, calls: 0 };
  return {
    state,
    roleFor: () => {
      state.calls += 1;
      return state.role;
    },
  };
};

function setup({ role = 'member', now = T0 } = {}) {
  const revocations = store(now);
  const r = roles(role);
  const token = mintAgentToken({ secret, project, sid, subject: person, role, now });
  const ctx = (extra = {}) => ({
    secret,
    token,
    project,
    revocations,
    roleFor: r.roleFor,
    now: now + 1_000,
    method: 'GET',
    path: '/api/files',
    ...extra,
  });
  return { revocations, token, r, ctx };
}

// ------------------------------------------------------------------ the token

test('a minted token verifies, carries the claims, and lives at most 15 minutes', () => {
  const revocations = store(T0);
  const token = mintAgentToken({ secret, project, sid, subject: person, role: 'member', now: T0 });
  assert.ok(token.startsWith(AGENT_TOKEN_PREFIX));
  assert.equal(isAgentToken(token), true);
  const v = verifyAgentToken({ secret, token, project, revocations, now: T0 + 1_000 });
  assert.equal(v.ok, true);
  assert.equal(v.sid, sid);
  assert.equal(v.subject, person);
  assert.equal(v.project, project);
  assert.equal(v.expiresAt - v.issuedAt, AGENT_TOKEN_TTL_MS);
  // Asking for a longer life gets the cap, not the longer life.
  const long = mintAgentToken({
    secret,
    project,
    sid,
    subject: person,
    role: 'member',
    now: T0,
    ttlMs: 24 * 60 * 60 * 1000,
  });
  const lv = verifyAgentToken({ secret, token: long, project, revocations, now: T0 + 1_000 });
  assert.equal(lv.expiresAt - lv.issuedAt, AGENT_TOKEN_TTL_MS);
});

test('expired, tampered, wrong-project and unknown shapes are refused', () => {
  const revocations = store(T0);
  const token = mintAgentToken({ secret, project, sid, subject: person, role: 'member', now: T0 });
  const check = (t, p = project, now = T0 + 1_000) =>
    verifyAgentToken({ secret, token: t, project: p, revocations, now }).reason;
  assert.equal(check(token, project, T0 + AGENT_TOKEN_TTL_MS + 1), 'expired');
  assert.equal(check(token, 'other-project'), 'bad-signature');
  const body = token.slice(AGENT_TOKEN_PREFIX.length, token.lastIndexOf('.'));
  const forged = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), r: 'owner' })
  ).toString('base64url');
  assert.equal(
    check(`${AGENT_TOKEN_PREFIX}${forged}.${token.slice(token.lastIndexOf('.') + 1)}`),
    'bad-signature'
  );
  assert.equal(check('garbage'), 'missing');
  assert.equal(check(`${AGENT_TOKEN_PREFIX}nodot`), 'malformed');
});

test('a verifier with no revocation store refuses — it never passes by omission', () => {
  const token = mintAgentToken({ secret, project, sid, subject: person, role: 'member', now: T0 });
  assert.equal(
    verifyAgentToken({ secret, token, project, revocations: null, now: T0 + 1 }).ok,
    false
  );
});

test('only someone who can edit gets a token; an owner gets member rights', () => {
  for (const role of ['observer', 'viewer', null, 'bogus']) {
    assert.throws(
      () => mintAgentToken({ secret, project, sid, subject: person, role, now: T0 }),
      /can edit/,
      `role ${role}`
    );
  }
  assert.equal(effectiveAgentRole('owner'), 'member');
  assert.equal(effectiveAgentRole('admin'), 'member', 'an account admin is an owner, capped');
  assert.equal(effectiveAgentRole('viewer'), 'viewer');
  assert.equal(effectiveAgentRole('nonsense'), null);

  const { ctx, token } = setup({ role: 'owner' });
  const claimed = JSON.parse(
    Buffer.from(
      token.slice(AGENT_TOKEN_PREFIX.length, token.lastIndexOf('.')),
      'base64url'
    ).toString()
  );
  assert.equal(claimed.r, 'member', 'the claim is capped at mint');
  // And the live person IS an owner, yet the session acts as a member.
  const s = resolveAgentSession({ ...ctx(), roleFor: () => 'owner' });
  assert.equal(s.ok, true);
  assert.equal(s.role, 'member');
  assert.equal(s.match.access.role, 'member');
  for (const cap of ['invite', 'delete', 'mirror']) assert.equal(can(s.role, cap), false, cap);
});

// ------------------------------------------------------- key separation

test('a render token is never an agent token, and an agent token is never a render token', () => {
  const revocations = store(T0);
  const render = mintRenderToken({
    secret,
    project,
    subject: person,
    role: 'member',
    now: T0,
  });
  assert.equal(isAgentToken(render), false);
  assert.equal(
    verifyAgentToken({ secret, token: render, project, revocations, now: T0 + 1 }).ok,
    false
  );
  const agent = mintAgentToken({ secret, project, sid, subject: person, role: 'member', now: T0 });
  assert.equal(
    verifyRenderToken({ secret, token: agent, project, now: T0 + 1 }).ok,
    false,
    'the agent token must not verify as a render capability'
  );
});

test('an agent-shaped token signed with the RENDER key (the raw secret) is rejected', () => {
  const revocations = store(T0);
  const payload = JSON.stringify({
    k: 'agent',
    v: 1,
    sid,
    sub: person,
    p: project,
    r: 'member',
    iat: T0,
    e: T0 + 60_000,
  });
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  const token = `${AGENT_TOKEN_PREFIX}${Buffer.from(payload).toString('base64url')}.${sig}`;
  assert.equal(
    verifyAgentToken({ secret, token, project, revocations, now: T0 + 1 }).reason,
    'bad-signature'
  );
  // The derived keys really are distinct per purpose and per project.
  assert.notDeepEqual(
    deriveAgentKey(secret, project),
    deriveAgentKey(secret, project, 'agent-confirm')
  );
  assert.notDeepEqual(deriveAgentKey(secret, project), deriveAgentKey(secret, 'other'));
  assert.notDeepEqual(deriveAgentKey(secret, project), Buffer.from(secret));
});

// ------------------------------------------------------------ revocation

test('a revoked session is refused on its next use (fail-first: a non-revoking store lets it through)', () => {
  const { ctx, revocations } = setup();
  assert.equal(authorizeAgentRequest(ctx()).ok, true, 'control: live session works');
  revocations.revoke(sid, 'stopped');
  const r = authorizeAgentRequest(ctx());
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  assert.equal(r.body.reason, 'agent-revoked');
  // The fail-first witness: the same request against a store that remembers nothing.
  const stubbed = authorizeAgentRequest(ctx({ revocations: nonRevokingStub() }));
  assert.equal(stubbed.ok, true, 'this is the bug the revocation set closes');
});

test('a revoked session cannot write either', () => {
  const { ctx, revocations } = setup();
  revocations.revoke(sid, 'key-removed');
  const r = authorizeAgentRequest(ctx({ method: 'POST', path: '/api/projects/p/v1/proposals' }));
  assert.equal(r.ok, false);
  assert.equal(r.body.reason, 'agent-revoked');
});

// ------------------------------------------------- role re-read every time

test('the role is re-read on EVERY read and write, never taken from the token', () => {
  const { ctx, r } = setup();
  authorizeAgentRequest(ctx());
  authorizeAgentRequest(ctx({ method: 'POST', path: '/api/projects/p/v1/proposals' }));
  authorizeAgentRequest(ctx({ path: '/api/comments' }));
  assert.equal(r.state.calls, 3);
});

test('a member downgraded to viewer is refused on the next write AND the next read, for good', () => {
  const { ctx, r } = setup();
  assert.equal(
    authorizeAgentRequest(ctx({ method: 'POST', path: '/api/projects/p/v1/proposals' })).ok,
    true
  );
  r.state.role = 'viewer'; // Can comment: holds read, comment, export, not edit/summon.
  const write = authorizeAgentRequest(
    ctx({ method: 'POST', path: '/api/projects/p/v1/proposals' })
  );
  assert.equal(write.ok, false);
  assert.equal(write.body.reason, 'agent-role');
  const read = authorizeAgentRequest(ctx({ path: '/api/files' }));
  assert.equal(read.ok, false);
  assert.equal(read.body.reason, 'agent-revoked', 'the session ended at the first refusal');
  // Restoring the role does not resurrect the session: a new one has to be started.
  r.state.role = 'member';
  assert.equal(authorizeAgentRequest(ctx()).ok, false);
});

test('a removed person (no role), a role lookup that throws, and one that returns a promise all refuse', () => {
  for (const roleFor of [
    () => null,
    () => {
      throw new Error('db down');
    },
    async () => 'member',
  ]) {
    const { ctx } = setup();
    const out = authorizeAgentRequest(ctx({ roleFor }));
    assert.equal(out.ok, false);
    assert.equal(out.status, 403);
  }
});

// ------------------------------------------------------------ route list

test('the allow-list admits the checkout reads and the three writes, and nothing else', () => {
  const allowed = [
    ['GET', '/api/files'],
    ['HEAD', '/api/files'],
    ['GET', '/api/journal'],
    ['GET', '/api/file/assets/logo.png'],
    ['GET', '/api/file-limits'],
    ['GET', '/api/project-config'],
    ['GET', '/api/project-format'],
    ['GET', '/api/comments'],
    ['GET', '/_project-file/assets/logo.png'],
    ['GET', '/assets/abcd1234.png'],
    ['GET', '/api/projects/proj-1/v1/bootstrap'],
    ['GET', '/api/projects/proj-1/v1/lane/ab_12'],
    ['GET', '/api/projects/proj-1/v1/blobs/abc123'],
    ['GET', '/api/projects/proj-1/v1/proposals/abc'],
    ['POST', '/api/projects/proj-1/v1/proposals'],
    ['PUT', '/api/file/assets/logo.png'],
    ['DELETE', '/api/file/assets/logo.png'],
  ];
  for (const [m, p] of allowed) assert.ok(matchAgentRoute(m, p), `${m} ${p} should be allowed`);
});

test('everything the review named as out of reach is refused', () => {
  const refused = [
    ['GET', '/_config'],
    ['GET', '/api/export'],
    ['POST', '/api/export'],
    ['GET', '/api/history'],
    ['GET', '/api/history/file'],
    ['POST', '/api/trash/clear'],
    ['DELETE', '/api/documents/ui-1'],
    ['PUT', '/api/documents/ui-1'],
    ['PUT', '/api/project-config'],
    ['POST', '/api/project-format'],
    ['POST', '/api/file-uploads'],
    ['PUT', '/api/file-uploads/x/1'],
    ['PUT', '/_asset-file/assets/logo.png'],
    ['PUT', '/assets/abcd1234.png'],
    ['POST', '/api/comments'],
    ['PUT', '/api/file/ui-1.tsx'], // a code module / canvas source is not the file door's
    ['PUT', '/api/file/ui-1.meta.json'],
    ['PUT', '/api/file/config.json'],
    ['PUT', '/api/file/_server.json'],
    ['PUT', '/api/file/assets/notes.md'], // companion text
    ['DELETE', '/api/file/ui-1.tsx'],
    ['PUT', '/api/file/../etc/x.png'],
    ['PUT', '/api/file/a/%2e%2e/x.png'],
    ['GET', '/assets/../secret'],
    ['GET', '/assets/a%2fb'],
    ['GET', '/api/members'],
    ['GET', '/api/grants'],
    ['GET', '/admin'],
    ['GET', '/admin/api/x'],
    ['GET', '/auth/session'],
    ['POST', '/auth/login'],
    ['POST', '/internal/revocation-sweep'],
    ['GET', '/health'],
    ['GET', '/'],
    ['GET', '//api/files'],
    ['GET', '/api/files/'],
    ['PATCH', '/api/file/assets/logo.png'],
    ['POST', '/api/files'],
    ['GET', 'api/files'],
  ];
  for (const [m, p] of refused)
    assert.equal(matchAgentRoute(m, p), null, `${m} ${p} must be refused`);
});

test('a route outside the list is refused even with a perfectly good session', () => {
  const { ctx } = setup();
  const out = authorizeAgentRequest(ctx({ path: '/api/export', method: 'POST' }));
  assert.equal(out.ok, false);
  assert.equal(out.status, 403);
  assert.equal(out.body.reason, 'agent-route');
});

test('every list entry names a capability a member holds and no owner-only one', () => {
  for (const e of AGENT_ROUTES) {
    assert.equal(can('member', e.cap), true, e.id);
    for (const c of ['invite', 'delete', 'mirror']) assert.notEqual(e.cap, c, e.id);
  }
});

test('the rel parser agrees with the file door on a fixture list', () => {
  const fixtures = [
    '/api/file/assets/a.png',
    '/api/file/a%20b/c.png',
    '/api/file/a%2Fb.png',
    '/api/file/../x',
    '/api/file/a/./b',
    '/api/file/',
    '/api/file',
    '/api/file/%E0%A4%A',
    '/api/file/a\\b',
    '/api/file/a%00b',
    `/api/file/${'x'.repeat(600)}`,
    '/elsewhere',
  ];
  for (const f of fixtures) assert.equal(relFromFileDoorPath(f), parseFileDoorPath(f), f);
});

// ------------------------------------------------------------------ nonce

const DELETE_PATH = '/api/file/assets/logo.png';
const del = (extra = {}) => ({ method: 'DELETE', path: DELETE_PATH, ...extra });

function nonceFor(action, extra = {}) {
  return mintConfirmNonce({
    secret,
    project,
    sid,
    subject: person,
    action,
    now: T0 + 500,
    ...extra,
  });
}

test("a destructive write without the nonce is refused, with the CELL's description of it", () => {
  const { ctx } = setup();
  const out = authorizeAgentRequest(ctx(del()));
  assert.equal(out.ok, false);
  assert.equal(out.status, 403);
  assert.equal(out.body.reason, 'confirm-required');
  assert.equal(out.body.action, describeAgentAction({ method: 'DELETE', path: DELETE_PATH }));
  assert.match(out.body.action, /^DELETE file:assets\/logo\.png$/);
});

test('the right nonce lets the one action through, exactly once', () => {
  const { ctx } = setup();
  const nonce = nonceFor(describeAgentAction({ method: 'DELETE', path: DELETE_PATH }));
  const first = authorizeAgentRequest(ctx(del({ confirm: nonce })));
  assert.equal(first.ok, true);
  const replay = authorizeAgentRequest(ctx(del({ confirm: nonce })));
  assert.equal(replay.ok, false);
  assert.equal(replay.body.detail, 'replayed');
});

test('a nonce for a DIFFERENT action description is refused, and is not burned by the refusal', () => {
  const { ctx } = setup();
  const other = nonceFor(
    describeAgentAction({ method: 'DELETE', path: '/api/file/assets/other.png' })
  );
  const refused = authorizeAgentRequest(ctx(del({ confirm: other })));
  assert.equal(refused.ok, false);
  assert.equal(refused.body.detail, 'wrong-action');
  // Spending is the last step: the nonce still works for the action it was minted for.
  const fine = authorizeAgentRequest(
    ctx({ method: 'DELETE', path: '/api/file/assets/other.png', confirm: other })
  );
  assert.equal(fine.ok, true);
});

test("a nonce bound to the agent's own wording cannot approve the cell's action", () => {
  const { ctx } = setup();
  const agentText = nonceFor('Tidy the README');
  assert.equal(authorizeAgentRequest(ctx(del({ confirm: agentText }))).body.detail, 'wrong-action');
});

test('detail the cell adds (content hash, author) is part of what was approved', () => {
  const { ctx } = setup();
  const nonce = nonceFor(
    describeAgentAction({ method: 'DELETE', path: DELETE_PATH, detail: { author: 'x' } })
  );
  assert.equal(authorizeAgentRequest(ctx(del({ confirm: nonce }))).ok, false);
  assert.equal(
    authorizeAgentRequest(ctx(del({ confirm: nonce, detail: { author: 'x' } }))).ok,
    true
  );
});

test('a nonce for another session, another person, or another project is refused', () => {
  const { ctx } = setup();
  const action = describeAgentAction({ method: 'DELETE', path: DELETE_PATH });
  for (const extra of [{ sid: 'sess-bbbbbbbb' }, { subject: 'z@y.x' }]) {
    const nonce = nonceFor(action, extra);
    assert.equal(authorizeAgentRequest(ctx(del({ confirm: nonce }))).body.detail, 'wrong-session');
  }
  const otherProject = mintConfirmNonce({
    secret,
    project: 'other',
    sid,
    subject: person,
    action,
    now: T0 + 500,
  });
  assert.equal(authorizeAgentRequest(ctx(del({ confirm: otherProject }))).ok, false);
});

test('a nonce signed with the token key, an expired nonce, and a forged one are refused', () => {
  const { ctx } = setup();
  const action = describeAgentAction({ method: 'DELETE', path: DELETE_PATH });
  const good = nonceFor(action);
  const body = good.slice(5, good.lastIndexOf('.'));
  const payload = Buffer.from(body, 'base64url').toString();
  const sig = createHmac('sha256', deriveAgentKey(secret, project))
    .update(payload)
    .digest('base64url');
  assert.equal(
    authorizeAgentRequest(ctx(del({ confirm: `mxc1.${body}.${sig}` }))).body.detail,
    'bad-signature'
  );
  const stale = nonceFor(action, { now: T0 - 10 * 60 * 1000 });
  assert.equal(authorizeAgentRequest(ctx(del({ confirm: stale }))).body.detail, 'expired');
  assert.equal(authorizeAgentRequest(ctx(del({ confirm: 'nonsense' }))).body.detail, 'missing');
});

test('a nonce does not survive its session being revoked', () => {
  const { ctx, revocations } = setup();
  const nonce = nonceFor(describeAgentAction({ method: 'DELETE', path: DELETE_PATH }));
  revocations.revoke(sid, 'stopped');
  assert.equal(authorizeAgentRequest(ctx(del({ confirm: nonce }))).ok, false);
  assert.equal(
    verifyConfirmNonce({
      secret,
      nonce,
      project,
      sid,
      subject: person,
      action: describeAgentAction({ method: 'DELETE', path: DELETE_PATH }),
      revocations,
      now: T0 + 1_000,
    }).reason,
    'revoked'
  );
});

test('a non-destructive write needs no nonce', () => {
  const { ctx } = setup();
  assert.equal(
    authorizeAgentRequest(ctx({ method: 'PUT', path: '/api/file/assets/logo.png' })).ok,
    true
  );
});

// --------------------------------------------------------- wrapper + gate

test('withAgentVerify: agent tokens resolve to the capped, re-read member; others pass through', () => {
  const { ctx, token } = setup({ role: 'owner' });
  const calls = [];
  const inner = (t) => {
    calls.push(t);
    return { source: 'peer' };
  };
  const agent = {
    secret,
    project,
    revocations: ctx().revocations,
    roleFor: () => 'owner',
    now: T0 + 1,
  };
  const verify = withAgentVerify(inner, agent);
  const match = verify(token);
  assert.equal(match.source, 'agent');
  assert.equal(match.access.role, 'member');
  assert.equal(verify('plain-token').source, 'peer');
  assert.deepEqual(calls, ['plain-token'], 'an agent token never reaches the peer verifier');
  assert.equal(withAgentVerify(inner, null)(token), null);
});

const req = (token, method, url, headers = {}) => ({
  method,
  url,
  headers: { authorization: `Bearer ${token}`, ...headers },
});
const peerVerify = () => ({ role: 'owner', source: 'env' });

test('the gate judges an agent bearer even on a row that checks nothing', () => {
  const { ctx, token } = setup();
  const agent = { ...ctx(), token: undefined };
  const out = hubAccessRefusal({
    request: req(token, 'POST', '/internal/revocation-sweep'),
    capability: null,
    scope: 'none',
    verify: peerVerify,
    agent,
  });
  assert.equal(out.status, 403);
  assert.equal(out.body.reason, 'agent-route');
});

test('the gate lets an allowed agent request go on, refuses when agents are not wired, and never calls verify for it', () => {
  const { ctx, token } = setup();
  const agent = { ...ctx(), token: undefined };
  let verified = 0;
  const verify = () => {
    verified += 1;
    return null;
  };
  const ok = hubAccessRefusal({
    request: req(token, 'GET', '/api/files?since=0'),
    capability: 'read',
    scope: 'filtered',
    verify,
    agent,
    plan: null,
  });
  assert.equal(ok, null);
  assert.equal(verified, 0);
  const off = hubAccessRefusal({
    request: req(token, 'GET', '/api/files'),
    capability: 'read',
    scope: 'filtered',
    verify,
    agent: null,
  });
  assert.equal(off.status, 403);
  assert.equal(off.body.reason, 'agent-disabled');
});

test('the gate carries the confirmation header and applies the plan pause', () => {
  const { ctx, token } = setup();
  const agent = { ...ctx(), token: undefined };
  const nonce = nonceFor(describeAgentAction({ method: 'DELETE', path: DELETE_PATH }));
  const ok = hubAccessRefusal({
    request: req(token, 'DELETE', DELETE_PATH, { [CONFIRM_HEADER]: nonce }),
    capability: 'edit',
    scope: 'canvas',
    verify: peerVerify,
    agent,
    plan: null,
  });
  assert.equal(ok, null);
  const paused = hubAccessRefusal({
    request: req(token, 'PUT', '/api/file/assets/logo.png'),
    capability: 'edit',
    scope: 'canvas',
    verify: peerVerify,
    agent,
    plan: 'paused',
  });
  assert.equal(paused.status, 402);
  const readWhilePaused = hubAccessRefusal({
    request: req(token, 'GET', '/api/files'),
    capability: 'read',
    scope: 'filtered',
    verify: peerVerify,
    agent,
    plan: 'paused',
  });
  assert.equal(readWhilePaused, null);
});

test('the gate fails closed when the store throws', () => {
  const { ctx, token } = setup();
  const broken = {
    ...ctx(),
    token: undefined,
    revocations: {
      get floor() {
        throw new Error('disk gone');
      },
      isRevoked: () => {
        throw new Error('disk gone');
      },
      revoke: () => {},
      spend: () => false,
    },
  };
  const out = hubAccessRefusal({
    request: req(token, 'GET', '/api/files'),
    capability: 'read',
    scope: 'filtered',
    verify: peerVerify,
    agent: broken,
  });
  assert.notEqual(out, null);
  assert.ok(out.status >= 401);
});

test('an ordinary bearer is untouched by the agent branch', () => {
  const out = hubAccessRefusal({
    request: req('plain-peer-token', 'GET', '/api/files'),
    capability: 'read',
    scope: 'filtered',
    verify: () => ({ role: 'viewer', source: 'store', readOnly: true }),
    agent: null,
  });
  assert.equal(out, null);
});
