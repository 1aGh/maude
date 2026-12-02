// The session state machine (Task 2.2): start/redeem, the container's env, retries, keyStatus,
// kill switch, lifetime, eviction, the relay's WebSocket, and the canary that the person's key and
// the agent token reach nothing but the gate's outbound request.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildAgentEnv, MAX_LIFETIME_MS, REASON_RE, START_BACKOFF_MS } from '../session-config.mjs';
import { cellRequest, fakeUpstream, providerRequest } from './harness.mjs';
import {
  ACCOUNT,
  FakeSocket,
  KEY,
  makeClock,
  makeContainer,
  makeCore,
  makeHandout,
  makeStorage,
  makeTicket,
  OTHER_KEY,
  PROJECT,
  RELAY,
  SESSION,
  startBody,
  started,
  TOKEN,
  TOKEN2,
  upgradeReply,
} from './session-harness.mjs';

const FORBIDDEN = [
  'HUB_SECRET',
  'MAUDE_PROJECT_TOKEN_KEY',
  'MAUDE_S3_',
  'MAUDE_RENDER_SECRET',
  'MAUDE_TUNNEL_TOKEN',
  'MAUDE_AGENT_TOKEN',
];

// ------------------------------------------------------------------ start

test('start: redeems once, starts the container with the exact env and no internet', async () => {
  const t = makeCore();
  const r = await t.core.start(startBody(), PROJECT);
  assert.deepEqual(r, { ok: true, sessionId: SESSION });
  assert.equal(t.handout.redeems.length, 1);
  assert.equal(t.container.starts.length, 1);
  const { ports, startOptions } = t.container.starts[0];
  assert.deepEqual(ports, [8080]);
  assert.equal(startOptions.enableInternet, false);
  assert.deepEqual(
    startOptions.envVars,
    buildAgentEnv({ provider: 'anthropic', sessionId: SESSION })
  );
  assert.deepEqual(Object.keys(startOptions).sort(), ['enableInternet', 'envVars']);
  assert.deepEqual(t.scheduled, [{ seconds: MAX_LIFETIME_MS / 1000, method: 'lifetimeExpired' }]);
});

test('start: neither the env nor storage ever holds the key, the token or a forbidden name', async () => {
  const t = await started();
  const env = JSON.stringify(t.container.starts[0].startOptions);
  for (const secret of [KEY, TOKEN, ...FORBIDDEN]) {
    assert.ok(!env.includes(secret), `container start options carry ${secret}`);
    assert.ok(!t.storage.dump().includes(secret), `storage carries ${secret}`);
  }
  assert.ok(!JSON.stringify(t.logs).includes(KEY));
  assert.ok(!JSON.stringify(t.logs).includes(TOKEN));
  // What storage does hold: ids and a phase.
  const meta = JSON.parse(t.storage.dump())[0][1];
  assert.equal(meta.phase, 'active');
  assert.equal(meta.project, PROJECT);
});

test('start: a ticket for another project, session or provider is refused WITHOUT being redeemed', async () => {
  for (const ticket of [
    makeTicket({ p: 'someone-else' }),
    makeTicket({ s: 'ses_ZZZZZZZZZZZZZZZZZZZZZZZZ' }),
    makeTicket({ r: 'openai' }),
  ]) {
    const t = makeCore();
    const r = await t.core.start(startBody({ ticket }), PROJECT);
    assert.deepEqual(r, { ok: false, reason: 'ticket-mismatch' });
    assert.equal(t.handout.redeems.length, 0, 'a mismatched ticket must not be burned');
    assert.equal(t.container.starts.length, 0);
  }
});

test('start: the project is the identity the Worker passes, not the body', async () => {
  const t = makeCore();
  const r = await t.core.start({ ...startBody(), project: 'someone-else' }, 'someone-else');
  assert.equal(r.reason, 'ticket-mismatch');
});

test('start: a key for another provider than the session is dropped, no container', async () => {
  const handout = makeHandout({
    redeemOver: async () => ({
      ok: true,
      key: KEY,
      provider: 'openai',
      keyVersion: 1,
      statusTtlSec: 60,
    }),
  });
  const t = makeCore({ handout });
  const r = await t.core.start(startBody(), PROJECT);
  assert.deepEqual(r, { ok: false, reason: 'provider-mismatch' });
  assert.equal(t.container.starts.length, 0);
  assert.equal((await t.core.info()).phase, 'ended');
});

test('start: the codex and claude spellings of a provider are the same provider', async () => {
  const handout = makeHandout({
    redeemOver: async () => ({
      ok: true,
      key: KEY,
      provider: 'openai',
      keyVersion: 1,
      statusTtlSec: 60,
    }),
  });
  const t = makeCore({ handout });
  const r = await t.core.start(
    startBody({ ticket: makeTicket({ r: 'openai' }), provider: 'codex' }),
    PROJECT
  );
  assert.equal(r.ok, true);
  assert.equal(t.container.starts[0].startOptions.envVars.MAUDE_AGENT_PROVIDER, 'codex');
  assert.equal(t.container.starts[0].startOptions.envVars.OPENAI_API_KEY, 'maude-gate-placeholder');
});

test('start: a refused redeem is passed on as its fixed reason, never as text', async () => {
  for (const [reply, want] of [
    [{ ok: false, reason: 'used' }, 'used'],
    [{ ok: false, reason: 'no-access' }, 'no-access'],
    [{ ok: false, reason: `Bad key ${KEY}` }, 'redeem-failed'],
    [{ ok: false }, 'redeem-failed'],
    [null, 'redeem-failed'],
  ]) {
    const t = makeCore({ handout: makeHandout({ redeemOver: async () => reply }) });
    const r = await t.core.start(startBody(), PROJECT);
    assert.deepEqual(r, { ok: false, reason: want });
    assert.equal(t.container.starts.length, 0);
  }
  const boom = makeCore({
    handout: makeHandout({
      redeemOver: async () => {
        throw new Error(`exploded with ${KEY}`);
      },
    }),
  });
  const r = await boom.core.start(startBody(), PROJECT);
  assert.deepEqual(r, { ok: false, reason: 'handout-unavailable' });
  assert.ok(!JSON.stringify([r, boom.logs]).includes(KEY));
});

test('start: bad bodies are refused before anything is redeemed', async () => {
  for (const bad of [
    startBody({ agentToken: 'not-a-token' }),
    startBody({ agentToken: undefined }),
    startBody({ sessionId: 'x' }),
    startBody({ provider: 'mistral' }),
    startBody({ ticket: 'mat_nope' }),
    null,
  ]) {
    const t = makeCore();
    const r = await t.core.start(bad, PROJECT);
    assert.deepEqual(r, { ok: false, reason: 'bad-request' });
    assert.equal(t.handout.redeems.length, 0);
  }
  const t = makeCore();
  assert.equal((await t.core.start(startBody(), 'Bad Project')).reason, 'bad-request');
});

test('start: a session id starts once, even after it ended', async () => {
  const t = await started();
  assert.equal((await t.core.start(startBody(), PROJECT)).reason, 'session-exists');
  await t.core.stop();
  assert.equal((await t.core.start(startBody(), PROJECT)).reason, 'session-exists');
  assert.equal(t.handout.redeems.length, 1, 'the second start never reaches the handout');
});

// ------------------------------------------------------------------ rollout retries

test('start: retries "container is not running" with the bounded backoff, then succeeds', async () => {
  const container = makeContainer({
    failures: [
      'container is not running',
      'The container is not running, consider calling start()',
    ],
  });
  const t = makeCore({ container });
  const r = await t.core.start(startBody(), PROJECT);
  assert.equal(r.ok, true);
  assert.equal(container.starts.length, 3);
  assert.deepEqual(t.sleeps, START_BACKOFF_MS.slice(0, 2));
});

test('start: the retry is bounded; exhausted -> container-unavailable and the key is dropped', async () => {
  const container = makeContainer({
    failures: Array(20).fill('container is not running'),
  });
  const t = makeCore({ container });
  const r = await t.core.start(startBody(), PROJECT);
  assert.deepEqual(r, { ok: false, reason: 'container-unavailable' });
  assert.equal(container.starts.length, START_BACKOFF_MS.length + 1);
  assert.deepEqual(t.sleeps, [...START_BACKOFF_MS]);
  assert.equal((await t.core.info()).phase, 'ended');
  // The session is over: nothing signs a request.
  const up = fakeUpstream();
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 403);
  assert.equal(up.calls.length, 0);
});

test('start: an error that is not "not yet" is not retried', async () => {
  const container = makeContainer({ failures: ['image pull failed: unauthorized'] });
  const t = makeCore({ container });
  const r = await t.core.start(startBody(), PROJECT);
  assert.equal(r.reason, 'container-unavailable');
  assert.equal(container.starts.length, 1);
  assert.deepEqual(t.sleeps, []);
});

// ------------------------------------------------------------------ kill switch

test('kill switch: a start is refused before the ticket is touched', async () => {
  for (const v of ['1', 'true', 'TRUE']) {
    const t = makeCore({ env: { AGENT_KILL: v } });
    const r = await t.core.start(startBody(), PROJECT);
    assert.deepEqual(r, { ok: false, reason: 'killed' });
    assert.equal(t.handout.redeems.length, 0);
    assert.equal(t.container.starts.length, 0);
  }
  const off = makeCore({ env: { AGENT_KILL: '0' } });
  assert.equal((await off.core.start(startBody(), PROJECT)).ok, true);
});

test('kill switch: a live session is stopped on its next request and the container destroyed', async () => {
  const t = await started();
  t.env.AGENT_KILL = '1';
  const up = fakeUpstream();
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.reason, 'killed');
  assert.equal(t.container.destroyed, 1);
  assert.equal((await t.core.info()).endReason, 'killed');
  assert.equal(up.calls.length, 0);
  const tok = await t.core.token({ agentToken: TOKEN2 });
  assert.equal(tok.ok, false);
});

// ------------------------------------------------------------------ egress through the gate

/** A started session whose provider fetch is the recording fake. */
async function liveWith(upstream = fakeUpstream(), over = {}) {
  const t = await started({ fetch: upstream.fetch, ...over });
  t.up = upstream;
  return t;
}

test('egress: the gate adds the key and the key never appears in any log, body or header we return', async () => {
  const t = await liveWith();
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 200);
  assert.equal(t.up.calls.length, 1);
  assert.equal(t.up.calls[0].headers['x-api-key'], KEY);
  assert.ok(t.up.calls[0].url.startsWith('https://api.anthropic.com/v1/messages'));
  const everything = JSON.stringify([t.logs, await res.text(), [...res.headers.entries()]]);
  assert.ok(!everything.includes(KEY), 'the key reached a log or a response');
  assert.ok(!everything.includes(TOKEN));
  assert.ok(t.logs.some((l) => l.agent === 'egress' && l.provider === 'anthropic'));
});

test("egress: another provider's host is refused and nothing is sent", async () => {
  const t = await liveWith();
  for (const p of ['openai', 'gemini']) {
    const res = await t.core.egress(providerRequest(p), `${p}.internal`);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.reason, 'provider-not-enabled');
  }
  assert.equal(t.up.calls.length, 0);
});

test('egress: a 401 from the provider is rewritten, never the key', async () => {
  const up = fakeUpstream(
    () => new Response(JSON.stringify({ error: { message: `invalid ${KEY}` } }), { status: 401 })
  );
  const t = await liveWith(up);
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  const body = await res.text();
  assert.equal(res.status, 401);
  assert.ok(!body.includes(KEY));
  assert.ok(!JSON.stringify(t.logs).includes(KEY));
});

test('egress: a cell request goes through the cells binding with the project hostname and the token', async () => {
  const t = await liveWith();
  const res = await t.core.egress(cellRequest('/api/files'), 'cell.internal');
  assert.equal(res.status, 200);
  assert.equal(t.cellCalls.length, 1);
  assert.equal(t.cellCalls[0].url, `https://${PROJECT}.cloud.test/api/files`);
  assert.equal(new Headers(t.cellCalls[0].init.headers).get('authorization'), `Bearer ${TOKEN}`);
  // the cell is never asked to be another project
  assert.equal(t.up.calls.length, 0);
});

test('egress: a refreshed token is what the next cell request carries', async () => {
  const t = await liveWith();
  assert.deepEqual(await t.core.token({ agentToken: TOKEN2 }), { ok: true });
  await t.core.egress(cellRequest('/api/files'), 'cell.internal');
  assert.equal(new Headers(t.cellCalls[0].init.headers).get('authorization'), `Bearer ${TOKEN2}`);
  assert.deepEqual(await t.core.token({ agentToken: 'nope' }), {
    ok: false,
    reason: 'bad-request',
  });
});

test('egress: a cell path naming another project is refused by the gate', async () => {
  const t = await liveWith();
  const res = await t.core.egress(
    cellRequest('/api/projects/someone-else/v1/bootstrap'),
    'cell.internal'
  );
  assert.equal(res.status, 403);
  assert.equal(t.cellCalls.length, 0);
});

// ------------------------------------------------------------------ keyStatus

test('keyStatus: not asked inside 60 s, asked once after, and `active` keeps going', async () => {
  const t = await liveWith();
  t.clock.advance(59_000);
  await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(t.handout.statusCalls.length, 0);
  t.clock.advance(2_000);
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 200);
  assert.deepEqual(t.handout.statusCalls, [
    { account: ACCOUNT, provider: 'anthropic', keyVersion: 7, project: PROJECT },
  ]);
  // and the 60 s window restarted
  await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(t.handout.statusCalls.length, 1);
});

test('keyStatus: concurrent requests share one question', async () => {
  const t = await liveWith();
  t.clock.advance(61_000);
  await Promise.all([
    t.core.egress(providerRequest('anthropic'), 'anthropic.internal'),
    t.core.egress(providerRequest('anthropic'), 'anthropic.internal'),
    t.core.egress(providerRequest('anthropic'), 'anthropic.internal'),
  ]);
  assert.equal(t.handout.statusCalls.length, 1);
});

test('keyStatus: replaced, removed, revoked, killed or unavailable ends the session and sends nothing', async () => {
  for (const status of [
    'replaced',
    'removed',
    'revoked',
    'killed',
    'unavailable',
    'weird status!',
  ]) {
    const t = await liveWith(fakeUpstream(), { handout: makeHandout({ statuses: [status] }) });
    t.clock.advance(61_000);
    const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
    assert.equal(res.status, 401, status);
    assert.equal(t.up.calls.length, 0, `${status}: a provider request was made`);
    assert.equal(t.container.destroyed, 1);
    const info = await t.core.info();
    assert.equal(info.phase, 'ended');
    assert.match(info.endReason, /^key-/);
    // the key is gone: the next request is refused as an ended session
    const again = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
    assert.equal((await again.json()).error.reason, 'session-ended');
    assert.equal(t.up.calls.length, 0);
  }
});

test('keyStatus: the cell leg is rechecked too, so a removed key stops a session that only talks to the cell (S2 S-1)', async () => {
  for (const status of ['removed', 'revoked', 'killed', 'unavailable', 'replaced']) {
    const t = await liveWith(fakeUpstream(), { handout: makeHandout({ statuses: [status] }) });
    t.clock.advance(61_000);
    const before = t.cellCalls.length;
    const res = await t.core.egress(cellRequest('/api/files'), 'cell.internal');
    assert.equal(res.status, 403, status);
    assert.equal(t.cellCalls.length, before, `${status}: the cell was written to`);
    assert.equal(t.handout.statusCalls.length, 1);
    assert.equal(t.container.destroyed, 1);
    assert.match((await t.core.info()).endReason, /^key-/);
  }
});

test('keyStatus: an active key on the cell leg keeps going and restarts the 60 s window, shared with the provider leg', async () => {
  const t = await liveWith();
  t.clock.advance(59_000);
  await t.core.egress(cellRequest('/api/files'), 'cell.internal');
  assert.equal(t.handout.statusCalls.length, 0);
  t.clock.advance(2_000);
  const res = await t.core.egress(cellRequest('/api/files'), 'cell.internal');
  assert.equal(res.status, 200);
  assert.equal(t.handout.statusCalls.length, 1);
  await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  await t.core.egress(cellRequest('/api/files'), 'cell.internal');
  assert.equal(t.handout.statusCalls.length, 1);
});

test('keyStatus: a throw from the handout stops the session', async () => {
  const t = await liveWith(fakeUpstream(), {
    handout: makeHandout({ statuses: [new Error(`down ${KEY}`)] }),
  });
  t.clock.advance(61_000);
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 401);
  assert.equal(t.up.calls.length, 0);
  assert.ok(!JSON.stringify(t.logs).includes(KEY));
});

test('keyStatus: a replaced key means the OLD key is never used again, whatever the clock says', async () => {
  const t = await liveWith(fakeUpstream(), { handout: makeHandout({ statuses: ['replaced'] }) });
  t.clock.advance(61_000);
  await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.ok(!JSON.stringify(t.up.calls).includes(KEY));
  assert.ok(!JSON.stringify(t.up.calls).includes(OTHER_KEY));
});

// ------------------------------------------------------------------ lifetime, stop, eviction

test('lifetime: past the ceiling the session is over, lazily and on the timer', async () => {
  const t = await liveWith();
  t.clock.advance(MAX_LIFETIME_MS + 1);
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 403);
  assert.equal((await t.core.info()).endReason, 'lifetime');
  assert.equal(t.up.calls.length, 0);

  const u = await liveWith();
  await u.core.expire('lifetime');
  assert.equal((await u.core.info()).phase, 'ended');
  assert.equal(u.container.destroyed, 1);
});

test('stop: ends the session, destroys the container, is idempotent', async () => {
  const t = await liveWith();
  assert.deepEqual(await t.core.stop(), { ok: true });
  assert.deepEqual(await t.core.stop(), { ok: true });
  assert.equal((await t.core.info()).phase, 'ended');
  const res = await t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal(res.status, 403);
  assert.equal(t.up.calls.length, 0);
});

test('a stop while the container is still starting ends it and destroys what came up', async () => {
  const container = makeContainer();
  const real = container.startAndWait;
  let t;
  container.startAndWait = async (args) => {
    await t.core.stop();
    return real(args);
  };
  t = makeCore({ container });
  const r = await t.core.start(startBody(), PROJECT);
  assert.deepEqual(r, { ok: false, reason: 'session-ended' });
  assert.equal((await t.core.info()).phase, 'ended');
  assert.equal(container.running(), false);
});

/** A container whose start is held open until `release()` / `fail(message)`. */
function slowContainer() {
  const container = makeContainer();
  const real = container.startAndWait;
  let release;
  let fail;
  container.startAndWait = (args) =>
    new Promise((resolve, reject) => {
      release = () => resolve(real(args));
      fail = (m) => reject(new Error(m));
    });
  return { container, release: () => release(), fail: (m) => fail(m) };
}

const tick = () => new Promise((r) => setImmediate(r));

test('egress while the container is still starting waits for the start, then goes through the gate', async () => {
  // The sidecar's first cell request can reach the object while `start()` still awaits the ports.
  const slow = slowContainer();
  const t = makeCore({ container: slow.container });
  const starting = t.core.start(startBody(), PROJECT);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal((await t.core.info()).phase, 'starting');

  let settled = false;
  const pending = t.core.egress(cellRequest('/api/files'), 'cell.internal').then((r) => {
    settled = true;
    return r;
  });
  await tick();
  assert.equal(settled, false, 'the request is held while the start is pending');

  slow.release();
  assert.equal((await starting).ok, true);
  const res = await pending;
  assert.equal(res.status, 200, 'it is served once the session is active');
  assert.equal(t.cellCalls.length, 1);
});

test('egress while the container is starting is refused when the start fails', async () => {
  const slow = slowContainer();
  const t = makeCore({ container: slow.container });
  const starting = t.core.start(startBody(), PROJECT);
  for (let i = 0; i < 5; i++) await tick();
  const pending = t.core.egress(cellRequest('/api/files'), 'cell.internal');
  slow.fail('boom: not transient');
  assert.equal((await starting).ok, false);
  const res = await pending;
  assert.equal(res.status >= 400, true);
  assert.equal(res.headers.get('x-maude-gate'), 'refused');
  assert.equal(t.cellCalls.length, 0, 'nothing reached the cell');
});

test('egress while starting does not wait forever: past the start bound it is refused not-active', async () => {
  const slow = slowContainer();
  const t = makeCore({ container: slow.container });
  const starting = t.core.start(startBody(), PROJECT);
  for (let i = 0; i < 5; i++) await tick();
  const pending = t.core.egress(cellRequest('/api/files'), 'cell.internal');
  for (let i = 0; i < 5; i++) await tick();
  await t.timers.advance(START_BACKOFF_MS.reduce((a, b) => a + b, 0) + 120_000);
  const res = await pending;
  assert.equal((await res.json()).error.reason, 'not-active');
  assert.equal(t.timers.count, 0, 'the wait left no timer behind');
  slow.release();
  await starting;
});

test('eviction: a fresh object finds an active session it did not start and ends it', async () => {
  const storage = makeStorage();
  const container = makeContainer();
  const a = makeCore({ storage, container });
  await a.core.start(startBody(), PROJECT);
  assert.equal(container.running(), true);

  // the object was evicted and rebuilt: same storage, no memory
  const b = makeCore({ storage, container });
  await b.core.recover();
  const info = await b.core.info();
  assert.equal(info.phase, 'ended');
  assert.equal(info.endReason, 'session-lost');
  assert.equal(container.running(), false, 'the orphaned container is destroyed');
  const res = await b.core.egress(providerRequest('anthropic'), 'anthropic.internal');
  assert.equal((await res.json()).error.reason, 'session-lost');
  assert.equal((await b.core.token({ agentToken: TOKEN })).reason, 'session-lost');
  assert.equal((await b.core.start(startBody(), PROJECT)).reason, 'session-exists');
  assert.ok(!storage.dump().includes(KEY), 'the key was never persisted');
});

// ------------------------------------------------------------------ acp + health

const upgrade = (headers = {}) =>
  new Request('http://session/acp', {
    headers: { upgrade: 'websocket', 'x-maude-relay': RELAY, ...headers },
  });

test('acp: proxies the upgrade to the container /acp with the relay secret and nothing else', async () => {
  const upstream = new FakeSocket('container');
  const t = await liveWith(fakeUpstream(), {
    container: makeContainer({ fetchReply: () => upgradeReply(upstream) }),
  });
  const res = await t.core.acp(
    upgrade({
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
      cookie: 'session=abc',
      authorization: 'Bearer user-secret',
      'x-maude-agent-binding': 'binding-secret',
    })
  );
  assert.equal(res.status, 101);
  assert.equal(
    res.webSocket,
    t.pairs[0].client,
    "the relay gets OUR end of the pair, not the container's"
  );
  assert.ok(upstream.accepted && t.pairs[0].relay.accepted);
  const sent = t.container.fetches.at(-1);
  assert.equal(sent.port, 8080);
  assert.equal(sent.request.url, 'http://container/acp');
  const h = sent.request.headers;
  assert.equal(h.get('x-maude-relay'), RELAY);
  assert.equal(h.get('upgrade'), 'websocket');
  assert.equal(h.get('sec-websocket-version'), '13');
  for (const leaked of ['cookie', 'authorization', 'x-maude-agent-binding']) {
    assert.equal(h.get(leaked), null, `${leaked} was forwarded to the container`);
  }
});

test('acp: refuses a missing or malformed relay secret, a non-upgrade, and a session that is not active', async () => {
  const t = await liveWith();
  assert.equal((await t.core.acp(upgrade({ 'x-maude-relay': 'short' }))).status, 400);
  assert.equal(
    (await t.core.acp(new Request('http://session/acp', { headers: { 'x-maude-relay': RELAY } })))
      .status,
    400
  );
  assert.equal(t.container.fetches.length, 0);
  await t.core.stop();
  assert.equal((await t.core.acp(upgrade())).status, 410);
  const idle = makeCore();
  assert.equal((await idle.core.acp(upgrade())).status, 410);
});

test('acp: a container that stopped by itself ends the session', async () => {
  const t = await liveWith();
  t.container.running_ = false;
  const res = await t.core.acp(upgrade());
  assert.equal(res.status, 410);
  assert.equal((await t.core.info()).endReason, 'container-stopped');
});

test('health: says ok and paired, nothing more', async () => {
  const container = makeContainer({
    fetchReply: () =>
      new Response(JSON.stringify({ ok: true, paired: true, secret: 'extra', env: 'x' })),
  });
  const t = await started({ container });
  assert.deepEqual(await t.core.health(), { ok: true, paired: true });
  await t.core.stop();
  assert.equal((await t.core.health()).ok, false);
});

test('the clock helper is a real clock (sanity for the harness)', () => {
  const c = makeClock(5);
  c.advance(10);
  assert.equal(c.now(), 15);
});

// ------------------------------------------------------------------ the key never leaves (DDR-253)
//
// Acceptance: "the key is never in a log, response, frame, cell request body or test snapshot". The
// tests above inject a log sink (`log: (e) => logs.push(e)`), so they never see what the PRODUCTION
// sink does with an entry. These build the core with its real default logger, the one that writes
// `console.log(JSON.stringify(entry))` in the Worker, and read what it printed.

const KEY_HEAD = KEY.slice(0, 16);
const PLACEHOLDER = 'maude-gate-placeholder';

/** Run `fn` with every `console.*` captured. Restores the console even when `fn` throws. */
async function captureConsole(fn) {
  const lines = [];
  const real = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    real[k] = console[k];
    // An Error prints its stack and message (JSON.stringify would show `{}` and hide a leak).
    const show = (x) =>
      typeof x === 'string'
        ? x
        : x instanceof Error
          ? `${x.stack ?? ''} ${x.message}`
          : JSON.stringify(x);
    console[k] = (...a) => lines.push(a.map(show).join(' '));
  }
  try {
    await fn();
  } finally {
    Object.assign(console, real);
  }
  return lines;
}

/** A core with the PRODUCTION logger: `deps.log` is undefined, so the constructor keeps its default. */
const withRealLogger = (over = {}) => makeCore({ ...over, deps: { ...over.deps, log: undefined } });

const echoed = `Incorrect API key provided: ${KEY}`;

test('canary: through the real console logger the key and the agent token never reach a log line', async () => {
  const lines = await captureConsole(async () => {
    // anthropic session: every egress failure shape, then the key-status ends
    const up = fakeUpstream((_call, n) => {
      if (n === 1)
        return new Response(JSON.stringify({ error: { message: echoed } }), { status: 401 });
      if (n === 2)
        return new Response(JSON.stringify({ error: { message: echoed } }), { status: 500 });
      if (n === 3) throw new Error(echoed);
      if (n === 4)
        return new Response(null, {
          status: 307,
          headers: { location: `https://evil.example/?k=${KEY}` },
        });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const a = withRealLogger({ fetch: up.fetch });
    assert.deepEqual(await a.core.start(startBody(), PROJECT), { ok: true, sessionId: SESSION });
    for (let i = 0; i < 4; i++) {
      await a.core.egress(providerRequest('anthropic'), 'anthropic.internal');
    }
    // the sidecar itself sends the key in a header and in the URL; the gate drops both
    await a.core.egress(
      providerRequest('anthropic', {
        headers: { 'x-api-key': KEY, authorization: `Bearer ${KEY}` },
      }),
      'anthropic.internal'
    );
    await a.core.egress(
      cellRequest('/api/files', { headers: { 'x-api-key': KEY } }),
      'cell.internal'
    );
    await a.core.egress(cellRequest(`/api/files?key=${KEY}`), 'cell.internal');
    // the control plane's status call throws an error that names the key: the session ends, quietly
    a.handout.statuses.push(new Error(`down ${KEY}`));
    a.clock.advance(61_000);
    await a.core.egress(providerRequest('anthropic'), 'anthropic.internal');

    // a handout that throws with the key in the message, at redeem
    const b = withRealLogger({
      handout: makeHandout({
        redeemOver: async () => {
          throw new Error(`redeem failed for ${KEY} (${TOKEN})`);
        },
      }),
    });
    assert.equal((await b.core.start(startBody(), PROJECT)).reason, 'handout-unavailable');

    // a container that fails to start with the key in the message
    const c = withRealLogger({ container: makeContainer({ failures: [`boom ${KEY}`] }) });
    assert.equal((await c.core.start(startBody(), PROJECT)).reason, 'container-unavailable');

    // a gemini session: the key in the URL query is the provider's own style; the gate drops it
    const geminiHandout = makeHandout({
      redeemOver: async () => ({
        ok: true,
        key: KEY,
        provider: 'gemini',
        keyVersion: 1,
        statusTtlSec: 60,
      }),
    });
    const g = withRealLogger({ handout: geminiHandout, fetch: fakeUpstream().fetch });
    const gStart = await g.core.start(
      startBody({ provider: 'gemini', ticket: makeTicket({ r: 'gemini' }) }),
      PROJECT
    );
    assert.equal(gStart.ok, true, JSON.stringify(gStart));
    await g.core.egress(
      providerRequest('gemini', {
        url: `http://gemini.internal/v1beta/models/gemini-2.5-pro:generateContent?key=${KEY}`,
      }),
      'gemini.internal'
    );
    await g.core.stop();
    await a.core.stop();
  });

  // The sink really ran (a test that captured nothing would pass for the wrong reason).
  assert.ok(
    lines.some((l) => l.includes('"agent":"egress"')),
    'no egress line was logged'
  );
  assert.ok(
    lines.some((l) => l.includes('"agent":"session"')),
    'no session line was logged'
  );
  const all = lines.join('\n');
  for (const secret of [KEY, KEY_HEAD, TOKEN, 'AGENT-TOKEN-CANARY']) {
    assert.ok(!all.includes(secret), `a console line carries ${secret}`);
  }
});

test('canary: the cell leg forwards no key (header, query, body) and does not swap the placeholder for it', async () => {
  const seen = [];
  const t = await liveWith(fakeUpstream(), {
    env: {
      CELLS: {
        fetch: async (url, init) => {
          seen.push({
            url: String(url),
            method: init.method,
            headers: Object.fromEntries(new Headers(init.headers).entries()),
            body: init.body ? await new Response(init.body).text() : '',
          });
          return new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    },
  });
  // What a sidecar that somehow held the key would send: it in every header slot and in the URL.
  const body = JSON.stringify({ reads: [], note: PLACEHOLDER });
  const res = await t.core.egress(
    cellRequest(`/api/agent/reads?key=${KEY}&token=${KEY}&api_key=${KEY}&access_token=${KEY}`, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'x-api-key': KEY,
        authorization: `Bearer ${KEY}`,
        'x-goog-api-key': KEY,
        cookie: `k=${KEY}`,
      },
    }),
    'cell.internal'
  );
  assert.equal(res.status, 200, await res.text());
  assert.equal(seen.length, 1);
  const [fwd] = seen;
  assert.equal(
    fwd.url,
    `https://${PROJECT}.cloud.test/api/agent/reads`,
    'the credential params were dropped'
  );
  assert.equal(
    fwd.headers.authorization,
    `Bearer ${TOKEN}`,
    'the cell sees the agent token, never the key'
  );
  for (const h of ['x-api-key', 'x-goog-api-key', 'cookie']) {
    assert.equal(fwd.headers[h], undefined, `${h} was forwarded to the cell`);
  }
  assert.equal(
    fwd.body,
    body,
    "the body is the sidecar's own bytes: the placeholder stays the placeholder"
  );
  assert.ok(!JSON.stringify(fwd).includes(KEY_HEAD), 'the forwarded cell request carries the key');
  assert.equal(t.up.calls.length, 0, 'nothing went to a provider');
});

test('canary: a failing start, token, info, stop, health or acp answers fixed reason codes, never the error text', async () => {
  const bad = (what) => new Error(`${what} ${KEY} ${TOKEN}`);
  const clean = (value, label) => {
    const text = JSON.stringify(value);
    assert.ok(
      !text.includes(KEY_HEAD) && !text.includes('AGENT-TOKEN-CANARY'),
      `${label} carries a secret: ${text}`
    );
  };
  const reasonOnly = (result, label) => {
    clean(result, label);
    assert.match(result.reason, REASON_RE, `${label} is not a fixed reason code`);
  };

  // start: redeem throws, redeem answers a reason that IS the key, the container fails to start
  const redeemThrows = makeCore({
    handout: makeHandout({
      redeemOver: async () => {
        throw bad('redeem');
      },
    }),
  });
  reasonOnly(await redeemThrows.core.start(startBody(), PROJECT), 'redeem throws');

  const reasonIsKey = makeCore({
    handout: makeHandout({ redeemOver: async () => ({ ok: false, reason: KEY }) }),
  });
  reasonOnly(
    await reasonIsKey.core.start(startBody(), PROJECT),
    'redeem answers the key as its reason'
  );

  const startThrows = makeCore({ container: makeContainer({ failures: [`${KEY} ${TOKEN}`] }) });
  reasonOnly(await startThrows.core.start(startBody(), PROJECT), 'container start throws');

  // a live session whose container fails everywhere: health, acp, and destroy on stop
  const broken = makeContainer({
    fetchReply: () => {
      throw bad('container fetch');
    },
  });
  const live = await started({ container: broken });
  reasonOnly(await live.core.health(), 'health');
  const acp = await live.core.acp(
    new Request('http://session/acp', { headers: { upgrade: 'websocket', 'x-maude-relay': RELAY } })
  );
  assert.equal(acp.status, 503);
  clean(await acp.json(), 'acp');
  broken.destroy = async () => {
    throw bad('destroy');
  };
  assert.deepEqual(await live.core.stop(), { ok: true });
  clean(await live.core.info(), 'info');

  // token: a refresh with the key where the token should be is a bad-request, said in a word
  const tok = await started();
  reasonOnly(await tok.core.token({ agentToken: KEY }), 'token refresh with a non-token');

  // stop on an object whose end report throws with the key in it
  const usage = {
    sessionStop: async () => {
      throw bad('usage');
    },
  };
  const rep = await started({ usage });
  assert.deepEqual(await rep.core.stop(), { ok: true });
  clean(await rep.core.info(), 'info after a failing report');
});
