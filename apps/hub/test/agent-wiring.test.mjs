// The agent relay's hub half (cloud-cell agent, Task 2.4): the role lookup over the real token store,
// the control hop the studio child takes, and the gate wiring — a revoked session refused through the
// REAL `hubAccessRefusal` / `runHubRoutes`, the role re-read on every request, the destructive-write nonce.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hubAccessRefusal } from '../src/access-gate.mjs';
import {
  AGENT_AUDIT_KINDS,
  AGENT_CONTROL_PATH,
  createAgentControl,
  createRoleLookup,
  handleAgentControlRoute,
} from '../src/agent-control.mjs';
import { openAgentRevocations } from '../src/agent-revocations.mjs';
import { CONFIRM_HEADER, isAgentToken, withAgentVerify } from '../src/agent-token.mjs';
import { runHubRoutes } from '../src/routes-v2/index.mjs';
import { decide, REFUSED, STUDIO_ROUTES } from '../src/studio-manifest.mjs';
import { addToken, removeToken, verifyToken } from '../src/tokens.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = readFileSync(join(HERE, '..', 'src', 'server.mjs'), 'utf8');

const secret = 'hub-secret-for-agent-wiring';
const project = 'proj-wire';
const sid = 'ses-aaaaaaaa';
const person = 'ada@example.com';

const dirs = [];
const closers = [];
after(() => {
  for (const c of closers) c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A real token store, a real durable revocation store, a real control over both. */
function rig({ audit = () => {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-wire-'));
  dirs.push(dataDir);
  const revocations = openAgentRevocations({ dataDir, now: () => Date.now() - 1000 });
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
    audit,
  });
  const signIn = (label, role, owner = person, extra = {}) =>
    addToken(dataDir, { label, owner, role, expiresAt: Date.now() + 3_600_000, ...extra });
  return { dataDir, revocations, roles, control, signIn };
}

const req = (method, path, token, headers = {}) => ({
  method,
  url: path,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
});
const gate = (r, request, capability = 'read') =>
  hubAccessRefusal({
    request,
    capability,
    scope: 'project',
    verify: () => null,
    agent: r.control.gate,
    plan: null,
  });

// ------------------------------------------------------------------ role lookup

test('roleFor reads the strongest live session the person holds, and nothing for a stranger', () => {
  const r = rig();
  assert.equal(r.roles.roleFor(person), null);
  r.signIn('studio-a', 'viewer');
  assert.equal(r.roles.roleFor(person), 'viewer');
  r.signIn('studio-b', 'member');
  assert.equal(r.roles.roleFor(person), 'member');
  assert.equal(r.roles.roleFor('someone@else.com'), null);
  assert.equal(r.roles.roleFor(''), null);
});

test('roleFor sees a removal and a narrowing the moment they land (offboarding, a downgrade)', () => {
  const r = rig();
  r.signIn('studio-a', 'member');
  assert.equal(r.roles.roleFor(person), 'member');
  r.signIn('studio-a', 'viewer'); // INSERT OR REPLACE: the same session, narrowed
  assert.equal(r.roles.roleFor(person), 'viewer');
  removeToken(r.dataDir, 'studio-a');
  assert.equal(r.roles.roleFor(person), null);
});

test('roleFor ignores an expired session and a canvas-only one', () => {
  const r = rig();
  addToken(r.dataDir, { label: 'old', owner: person, role: 'member', expiresAt: Date.now() - 1 });
  assert.equal(r.roles.roleFor(person), null);
  addToken(r.dataDir, {
    label: 'canvas',
    owner: person,
    expiresAt: Date.now() + 60_000,
    access: { v: 1, role: null, grants: [{ c: 'a.tsx', r: 'edit' }] },
  });
  assert.equal(r.roles.roleFor(person), null, 'a canvas-only claim holds no project role');
});

test('roleFor fails closed when there is no store at all', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-wire-empty-'));
  dirs.push(dataDir);
  const roles = createRoleLookup({ dataDir });
  assert.equal(roles.roleFor(person), null);
});

// -------------------------------------------------------------------- the hop

function fakeRes() {
  const out = { status: 0, body: '' };
  return {
    out,
    writeHead(status) {
      out.status = status;
      return this;
    },
    end(body) {
      out.body = String(body ?? '');
    },
    headersSent: false,
  };
}
async function hop(
  control,
  { token = 'ctl', bearer = 'ctl', remote = '127.0.0.1', method = 'POST', body }
) {
  const payload = Buffer.from(JSON.stringify(body ?? {}));
  const request = {
    headers: { authorization: `Bearer ${bearer}` },
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  };
  const response = fakeRes();
  await handleAgentControlRoute({ request, response, method, control, token });
  return {
    status: response.out.status,
    json: response.out.body ? JSON.parse(response.out.body) : null,
  };
}

test('the control hop is a bare 404 without the per-boot token or off loopback', async () => {
  const r = rig();
  r.signIn('s', 'member');
  const good = { op: 'role', subject: person };
  assert.equal((await hop(r.control, { body: good })).json.canSummon, true);
  assert.equal((await hop(r.control, { body: good, bearer: 'nope' })).status, 404);
  assert.equal((await hop(r.control, { body: good, bearer: '' })).status, 404);
  assert.equal((await hop(r.control, { body: good, remote: '203.0.113.9' })).status, 404);
  assert.equal(
    (await hop(null, { body: good })).status,
    404,
    'agents off: the route does not exist'
  );
  assert.equal((await hop(r.control, { body: good, method: 'GET' })).status, 405);
  assert.equal(AGENT_CONTROL_PATH, '/_agent-control');
});

test('an oversize body and a bad op are refused with a fixed reason', async () => {
  const r = rig();
  const big = await hop(r.control, { body: { op: 'role', subject: 'x'.repeat(40_000) } });
  assert.equal(big.status, 413);
  assert.equal((await hop(r.control, { body: { op: 'drop-tables' } })).json.reason, 'bad-op');
});

// ------------------------------------------------------------ mint + the real gate

test('a viewer is refused a token; a member gets one the REAL gate accepts', () => {
  const r = rig();
  r.signIn('v', 'viewer');
  assert.deepEqual(r.control.handle({ op: 'mint', sid, subject: person }), {
    status: 403,
    body: { ok: false, reason: 'role' },
  });
  r.signIn('m', 'member');
  const minted = r.control.handle({ op: 'mint', sid, subject: person });
  assert.equal(minted.status, 200);
  assert.ok(isAgentToken(minted.body.token));
  assert.equal(gate(r, req('GET', '/api/files', minted.body.token)), null, 'a listed read passes');
  const route = gate(r, req('GET', '/api/documents', minted.body.token));
  assert.equal(route.body.reason, 'agent-route', 'an unlisted route is refused');
});

test('an owner is capped at member: the minted token carries the member claim', () => {
  const r = rig();
  r.signIn('o', 'owner');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  const match = withAgentVerify(() => null, r.control.gate)(token);
  assert.equal(match.role, 'member');
  assert.equal(match.access.role, 'member');
});

test('a revoked sid is refused through the real gate, and stays refused', () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  assert.equal(gate(r, req('GET', '/api/files', token)), null);
  assert.equal(r.control.handle({ op: 'revoke', sid, reason: 'stopped' }).status, 200);
  const refused = gate(r, req('GET', '/api/files', token));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.reason, 'agent-revoked');
  // a fresh mint for the dead session is refused too
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).body.reason, 'revoked');
});

test('the role is re-read on every request: a downgrade kills the session at once, and it stays dead', () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  assert.equal(gate(r, req('GET', '/api/files', token)), null);
  r.signIn('m', 'viewer'); // narrowed in the store
  const refused = gate(r, req('GET', '/api/files', token));
  assert.equal(refused.body.reason, 'agent-role');
  r.signIn('m', 'member'); // the role comes back; the session does not
  assert.equal(gate(r, req('GET', '/api/files', token)).body.reason, 'agent-revoked');
});

test('a removed person loses the session on the next read', () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  removeToken(r.dataDir, 'm');
  assert.equal(gate(r, req('GET', '/api/files', token)).body.reason, 'agent-role');
});

test('another person cannot refresh a session id that is not theirs', () => {
  const r = rig();
  r.signIn('m', 'member');
  r.signIn('m2', 'member', 'bob@example.com');
  assert.equal(r.control.handle({ op: 'mint', sid, subject: person }).status, 200);
  assert.equal(
    r.control.handle({ op: 'mint', sid, subject: 'bob@example.com' }).body.reason,
    'not-yours'
  );
});

test('revokeSubject (an offboarding kick) ends every session that person holds', () => {
  const r = rig();
  r.signIn('m', 'member');
  const a = r.control.handle({ op: 'mint', sid, subject: person }).body.token;
  assert.equal(r.control.revokeSubject(person), 1);
  assert.equal(gate(r, req('GET', '/api/files', a)).body.reason, 'agent-revoked');
  assert.equal(r.control.revokeSubject(person), 0, 'idempotent');
});

// --------------------------------------------------------- the confirmation nonce

test('a held delete: the cell describes it, the browser echoes the words, a nonce spends once', () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  const rel = 'assets/hero image.png';
  const path = `/api/file/${rel.split('/').map(encodeURIComponent).join('/')}`;

  const described = r.control.handle({ op: 'describe', sid, subject: person, rel });
  assert.equal(described.status, 200);
  assert.equal(described.body.description, `DELETE file:${rel}`);

  // without a nonce the gate asks the person
  const bare = gate(r, req('DELETE', path, token), 'edit');
  assert.equal(bare.body.reason, 'confirm-required');
  assert.equal(
    bare.body.action,
    described.body.description,
    'the gate and the card say the same words'
  );

  // the browser must echo what it showed
  const wrong = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    rel,
    description: 'DELETE file:other.png',
  });
  assert.equal(wrong.body.reason, 'description-changed');

  const { nonce } = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    rel,
    description: described.body.description,
  }).body;
  assert.ok(nonce);
  const withNonce = req('DELETE', path, token, { [CONFIRM_HEADER]: nonce });
  assert.equal(gate(r, withNonce, 'edit'), null, 'the confirmed delete passes');
  assert.equal(gate(r, withNonce, 'edit').body.detail, 'replayed', 'and a nonce is good once');
});

test('a nonce is bound to its file and to its person; code and unknown files are not confirmable', () => {
  const r = rig();
  r.signIn('m', 'member');
  r.signIn('m2', 'member', 'bob@example.com');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  const rel = 'assets/a.png';
  const words = `DELETE file:${rel}`;
  const { nonce } = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    rel,
    description: words,
  }).body;
  const other = '/api/file/assets/b.png';
  assert.equal(
    gate(r, req('DELETE', other, token, { [CONFIRM_HEADER]: nonce }), 'edit').body.detail,
    'wrong-action'
  );
  // a code module is the owner's, never an agent's: nothing to confirm
  for (const bad of ['src/app.tsx', 'x.tsx', '../../etc/passwd', '']) {
    assert.equal(
      r.control.handle({ op: 'describe', sid, subject: person, rel: bad }).body.reason,
      'not-confirmable',
      bad
    );
  }
  // the other person cannot confirm a session that is not theirs
  assert.equal(
    r.control.handle({ op: 'confirm', sid, subject: 'bob@example.com', rel, description: words })
      .body.reason,
    'not-yours'
  );
});

test('a person who lost edit cannot get a nonce, even for a live session', () => {
  const r = rig();
  r.signIn('m', 'member');
  r.control.handle({ op: 'mint', sid, subject: person });
  r.signIn('m', 'viewer');
  const rel = 'assets/a.png';
  const out = r.control.handle({
    op: 'confirm',
    sid,
    subject: person,
    rel,
    description: `DELETE file:${rel}`,
  });
  assert.equal(out.body.ok, false);
});

// ----------------------------------------------------------------------- audit

test('audit: only the five kinds, with a fixed shape; a free label is refused', () => {
  const events = [];
  const r = rig({ audit: (e) => events.push(e) });
  for (const kind of AGENT_AUDIT_KINDS) {
    assert.equal(
      r.control.handle({ op: 'audit', kind, sid, subject: person, detail: 'x' }).status,
      200
    );
  }
  assert.equal(events.length, AGENT_AUDIT_KINDS.length);
  assert.deepEqual(events[0], { kind: 'agent-start', actor: person, target: sid, detail: 'x' });
  assert.equal(
    r.control.handle({ op: 'audit', kind: 'signin-browser', sid, subject: person }).status,
    400
  );
  assert.equal(events.length, AGENT_AUDIT_KINDS.length, 'nothing recorded for the refused kind');
});

// --------------------------------------------------- the one entry point, for real

test('runHubRoutes: an agent bearer is judged by the gate; a revoked sid never reaches a handler', async () => {
  const r = rig();
  r.signIn('m', 'member');
  const { token } = r.control.handle({ op: 'mint', sid, subject: person }).body;
  const run = async (agent, bearer = token, path = '/api/files') => {
    let answered = null;
    const handled = await runHubRoutes({
      request: req('GET', path, bearer),
      response: {},
      method: 'GET',
      path,
      verify: withAgentVerify(() => null, agent),
      agent,
      respondJson: (status, body) => {
        answered = { status, body };
      },
    });
    return { handled, answered };
  };
  const live = await run(r.control.gate);
  assert.equal(live.answered, null, 'a live listed read falls through to its handler');
  r.control.handle({ op: 'revoke', sid });
  const dead = await run(r.control.gate);
  assert.equal(dead.handled, true);
  assert.equal(dead.answered.body.reason, 'agent-revoked');
  // agents off (no gate object): an agent-shaped bearer is not a credential at all
  const off = await run(null);
  assert.equal(off.answered.body.reason, 'agent-disabled');
});

// ------------------------------------------------------------------- the manifest

test('the manifest: the relay rows are new, the old REFUSED rows are untouched', () => {
  assert.equal(STUDIO_ROUTES['/_api/agents'], REFUSED);
  for (const p of ['/_api/acp/chat', '/_api/acp/chats', '/_api/acp/status', '/_api/acp/focus']) {
    assert.equal(STUDIO_ROUTES[p], REFUSED, p);
  }
  assert.equal(decide('GET', '/_api/agent/status', 'observer').allow, true);
  for (const [method, path] of [
    ['POST', '/_api/agent/start'],
    ['POST', '/_api/agent/stop'],
    ['POST', '/_api/agent/confirm'],
    ['GET', '/_ws/agent'],
  ]) {
    assert.equal(decide(method, path, 'viewer').allow, false, `viewer ${path}`);
    assert.equal(decide(method, path, 'observer').allow, false, `observer ${path}`);
    assert.equal(decide(method, path, 'member').allow, true, `member ${path}`);
    assert.equal(decide(method, path, 'owner').allow, true, `owner ${path}`);
  }
});

// ------------------------------------------------------------------- the wiring

test('server.mjs wires the gate: agent into runHubRoutes, verifyPeer everywhere, the hop, the kick', () => {
  assert.match(SERVER, /agent: agentGate,/);
  assert.match(SERVER, /const verifyPeer = withAgentVerify\(/);
  assert.equal(
    (SERVER.match(/verify: \(token\) => verifyToken\(dataDir, token, secret\)/g) ?? []).length,
    0,
    'no handler verifies a peer bearer without the agent wrapper'
  );
  assert.match(SERVER, /authPath === AGENT_CONTROL_PATH/);
  assert.match(SERVER, /agentControl\?\.revokeSubject\(email, 'role-changed'\)/);
  assert.match(SERVER, /process\.env\.MAUDE_AGENTS_ENABLED === '1'/, 'default off');
  // the hub secret never goes to the child: only the loopback token and the flag
  assert.doesNotMatch(SERVER, /MAUDE_AGENT_SECRET|MAUDE_AGENT_KEY\b/);
});

test('a plain peer token still verifies exactly as before through the wrapper', () => {
  const r = rig();
  const minted = addToken(r.dataDir, {
    label: 'peer',
    owner: person,
    role: 'member',
    expiresAt: Date.now() + 60_000,
  });
  const verify = withAgentVerify((t) => verifyToken(r.dataDir, t, secret), r.control.gate);
  assert.equal(verify(minted.value).label, 'peer');
  assert.equal(verify('not-a-token'), null);
});

// ------------------------------------------------- the hub never handles the person's key (DDR-253)
//
// By design the provider key never reaches the hub: the person's browser sends it to the cloud control
// plane, the agent Worker redeems a ticket for it, and only the egress gate ever holds it. Nothing in
// `apps/hub/src` names a provider key (no `sk-ant`, `x-api-key`, `AI_KEY` anywhere), no agent module
// writes a request body to a log, and the only free-text it keeps is the audit `detail` the relay writes
// (the relay strikes key shapes from that before it sends it, apps/studio/test/agent-relay.test.ts).
// This is the tripwire for the rest: show the hub a key in every slot a request has and look for it in
// everything the hub can say or keep.

function walkFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

test('a provider key shown to the hub in a bearer, header, query or body is not reflected, logged or stored', async () => {
  const KEY = 'sk-ant-api03-CANARY-person-key-0123456789abcdefghij';
  const events = [];
  const r = rig({ audit: (e) => events.push(e) });
  r.signIn('m', 'member');
  const minted = r.control.handle({ op: 'mint', sid, subject: person }).body;

  const said = [];
  const real = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    real[k] = console[k];
    console[k] = (...a) => said.push(a.map(String).join(' '));
  }
  try {
    // the key as a bearer, in the headers an SDK would put it in, and in a query
    said.push(JSON.stringify(gate(r, req('GET', '/api/files', KEY))));
    said.push(
      JSON.stringify(
        gate(
          r,
          req('GET', `/api/files?key=${KEY}&api_key=${KEY}`, minted.token, {
            'x-api-key': KEY,
            'x-goog-api-key': KEY,
          })
        )
      )
    );
    said.push(
      JSON.stringify(gate(r, req('POST', '/api/documents', minted.token, { 'x-api-key': KEY })))
    );
    // the control hop with the key where a token, an op, a kind or a subject belongs
    for (const body of [
      { op: 'role', subject: KEY },
      { op: 'mint', sid, subject: KEY },
      { op: KEY },
      { op: 'audit', kind: KEY, sid, subject: person, detail: 'x' },
      { op: 'confirm', sid, subject: person, rel: KEY, action: 'delete', description: KEY },
      { op: 'turn', sid, subject: person, phase: KEY },
    ]) {
      const via = await hop(r.control, { body });
      said.push(JSON.stringify(via));
    }
    said.push(
      JSON.stringify(await hop(r.control, { bearer: KEY, body: { op: 'role', subject: person } }))
    );
  } finally {
    Object.assign(console, real);
  }

  const kept = [
    JSON.stringify(events),
    ...walkFiles(r.dataDir).map((f) => readFileSync(f).toString('latin1')),
  ].join('\n');
  for (const [where, text] of [
    ['a response or a log line', said.join('\n')],
    ['the audit trail or the token and revocation stores on disk', kept],
  ]) {
    assert.ok(!text.includes(KEY), `the key is in ${where}`);
    assert.ok(!text.includes(KEY.slice(0, 16)), `a prefix of the key is in ${where}`);
  }
  assert.ok(said.length > 5, 'the probe did not run');
});
