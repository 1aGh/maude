// The session's ceilings (Task 2.6, plan Decision 6; S1 D-S12, A-N1, A-S2), driven through the real
// session core, the real gate and the real meter over fake sockets, a fake clock and fake timers:
//
//   - the PERSON's idle clock: the agent's own provider and cell traffic, token refreshes, health
//     probes and frames the container sends can never keep a session alive; only the person's prompt
//     and the end of the turn it started count;
//   - the per-turn wall clock (cancel at the sidecar, then end the session if the cancel does not land);
//   - the 4 h lifetime, even for a person who keeps prompting;
//   - the gate meter's request rate and token ceiling, and a provider 401 ending the session;
//   - every end reported once to the control plane as counts, never content.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  IDLE_AFTER_MS,
  MAX_LIFETIME_MS,
  REASON_STATUS,
  TURN_CANCEL_GRACE_MS,
  TURN_MAX_MS,
} from '../session-config.mjs';
import { createMeter } from '../session-meter.mjs';
import { cellRequest, fakeUpstream, jsonReply, providerRequest } from './harness.mjs';
import {
  FakeSocket,
  KEY,
  makeContainer,
  makeCore,
  makeUsage,
  RELAY,
  SESSION,
  started,
  TOKEN,
  upgradeReply,
} from './session-harness.mjs';

const MIN = 60_000;

const upgrade = () =>
  new Request('http://session/acp', { headers: { upgrade: 'websocket', 'x-maude-relay': RELAY } });

/**
 * A live session with the relay attached. `relay` is the Worker's end of the pair: `relay.emit('message')`
 * is the person's browser talking, `relay.sent` is what the Worker passes back to it. `client` is the end
 * handed to the relay; `upstream` is the container's.
 */
async function live(over = {}) {
  const upstream = new FakeSocket('container');
  const up = over.up ?? fakeUpstream();
  const t = await started({
    fetch: up.fetch,
    container: makeContainer({ fetchReply: () => upgradeReply(upstream) }),
    ...over,
  });
  const res = await t.core.acp(upgrade());
  assert.equal(res.status, 101);
  const pair = t.pairs.at(-1);
  return { ...t, up, upstream, relay: pair.relay, client: pair.client };
}

const frame = (f) => ({ data: JSON.stringify(f) });
const prompt = (t, text = 'make the header blue') =>
  t.relay.emit('message', frame({ t: 'prompt', text }));
const turnEnd = (t) => t.upstream.emit('message', frame({ t: 'turn-end', stopReason: 'end_turn' }));
// The sidecar's own acceptance of a prompt (agent-mode/session.ts `runTurn`): only then did the person do
// anything with it (S2 run 2 R-S3). A prompt it answers `busy` or `checkout-failed` never gets one.
const turnStart = (t) => t.upstream.emit('message', frame({ t: 'turn-start' }));
const sidecarError = (t, code) =>
  t.upstream.emit('message', frame({ t: 'error', code, message: 'refused' }));
const agentCall = (t) => t.core.egress(providerRequest('anthropic'), 'anthropic.internal');
const phase = async (t) => (await t.core.info()).phase;
const reason = async (t) => (await t.core.info()).endReason;

// ------------------------------------------------------------------ idle, the person's clock

test('idle: an agent that works alone is stopped at 10 min, however much it calls the provider and the cell', async () => {
  const t = await live();
  // the agent calls out every minute for the whole window, plus a token refresh and a health probe
  for (let i = 1; i < 10; i++) {
    await t.timers.advance(MIN);
    assert.equal((await agentCall(t)).status, 200, `minute ${i} still allowed`);
    assert.equal(
      (await t.core.egress(cellRequest('/_api/health'), 'cell.internal')).status < 500,
      true
    );
    await t.core.token({ agentToken: TOKEN });
    await t.core.health();
  }
  assert.equal(
    await phase(t),
    'active',
    'nine minutes of agent-only activity is still inside the ceiling'
  );
  await t.timers.advance(MIN);
  assert.equal(await phase(t), 'ended');
  assert.equal(await reason(t), 'idle');
  assert.equal(t.container.destroyed, 1);
  assert.equal((await agentCall(t)).status, 403, 'and the agent cannot call again');
});

test('idle: the same on a Worker whose timers never fired — the next request notices (lazy backstop)', async () => {
  const t = await started({ fetch: fakeUpstream().fetch });
  t.clock.advance(IDLE_AFTER_MS - 1);
  assert.equal((await agentCall(t)).status, 200);
  t.clock.advance(1);
  const res = await agentCall(t);
  assert.equal(res.status, 403);
  assert.equal(await reason(t), 'idle');
});

test('idle: frames the CONTAINER sends, or that are not a prompt, are not the person', async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  // the agent forges a prompt on ITS side of the socket, and the browser sends everything but a prompt
  t.upstream.emit('message', frame({ t: 'prompt', text: 'keep me alive' }));
  for (const f of [
    { t: 'attach' },
    { t: 'warm' },
    { t: 'sync' },
    { t: 'set-mode', modeId: 'x' },
    { t: 'permission-response', id: 'a', decision: 'allow' },
    { t: 'cancel' },
  ]) {
    t.relay.emit('message', frame(f));
  }
  t.relay.emit('message', { data: 'not json at all' });
  t.relay.emit('message', { data: new Uint8Array([123, 34, 116]) });
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

test('idle: a prompt frame with no text is not the person at work, and starts no turn (S2 S3)', async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  // a script in the person's own tab can send these at zero token cost; the sidecar ignores them
  for (const f of [
    { t: 'prompt' },
    { t: 'prompt', text: '' },
    { t: 'prompt', text: null },
    { t: 'prompt', text: 42 },
    { t: 'prompt', text: ['hi'] },
  ]) {
    t.relay.emit('message', frame(f));
  }
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

test('idle: an empty prompt cannot start a turn clock either, so it cannot hold a session past its turn', async () => {
  const t = await live();
  t.relay.emit('message', frame({ t: 'prompt', text: '' }));
  await t.timers.advance(IDLE_AFTER_MS + MIN);
  assert.equal(await reason(t), 'idle', 'an empty prompt must not be mistaken for a running turn');
});

test("idle: the person's prompt restarts it, and so does the end of the turn it started", async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  prompt(t);
  turnStart(t);
  turnEnd(t); // a quick turn
  await t.timers.advance(9 * MIN); // 18 min since start, 9 since the turn
  assert.equal(await phase(t), 'active');
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle', '10 min after the turn ended');
});

test("idle: never while the person's own turn is running (the turn clock owns that)", async () => {
  const t = await live();
  prompt(t);
  turnStart(t);
  await t.timers.advance(IDLE_AFTER_MS + 5 * MIN);
  assert.equal(await phase(t), 'active');
  assert.equal(t.core.idleExpired(), false);
  turnEnd(t);
  await t.timers.advance(IDLE_AFTER_MS);
  assert.equal(await reason(t), 'idle');
});

test('idle: frames pass through the Worker unchanged in both directions', async () => {
  const t = await live();
  const p = JSON.stringify({ t: 'prompt', text: 'héllo ✓' });
  t.relay.emit('message', { data: p });
  assert.deepEqual(t.upstream.sent, [p]);
  const out = JSON.stringify({ t: 'update', text: 'working' });
  t.upstream.emit('message', { data: out });
  assert.deepEqual(t.relay.sent, [out]);
  const bin = new Uint8Array([1, 2, 3]);
  t.relay.emit('message', { data: bin });
  assert.equal(t.upstream.sent.at(-1), bin);
});

// ---------------------------------------------------------------------- the turn clock

test('turn: a prompt that runs past the wall clock is cancelled at the sidecar and the person is told', async () => {
  const t = await live();
  prompt(t);
  turnStart(t);
  await t.timers.advance(TURN_MAX_MS - 1);
  assert.deepEqual(
    t.upstream.frames().filter((f) => f.t === 'cancel'),
    []
  );
  await t.timers.advance(1);
  assert.deepEqual(
    t.upstream.frames().filter((f) => f.t === 'cancel'),
    [{ t: 'cancel' }]
  );
  const notice = t.relay.frames().find((f) => f.code === 'turn-timeout');
  assert.equal(notice.t, 'error');
  assert.match(notice.message, /time limit/);
  assert.equal(await phase(t), 'active', 'the cancel gets its grace');
  // the sidecar obeys: the session lives on and idles from here
  turnEnd(t);
  await t.timers.advance(TURN_CANCEL_GRACE_MS * 2);
  assert.equal(await phase(t), 'active');
});

test('turn: a cancel that does not land ends the session at the grace, and reports why', async () => {
  const t = await live();
  prompt(t);
  await t.timers.advance(TURN_MAX_MS + TURN_CANCEL_GRACE_MS);
  assert.equal(await reason(t), 'turn-timeout');
  assert.equal(t.container.destroyed, 1);
  assert.equal(t.usage.stops[0].reason, 'turn-timeout');
  assert.ok(t.upstream.closed && t.relay.closed, 'both sockets are closed with the session');
});

test("turn: the agent's own activity during a turn does not stretch the clock", async () => {
  const t = await live();
  prompt(t);
  for (let i = 0; i < 19; i++) {
    await t.timers.advance(MIN);
    await agentCall(t);
  }
  await t.timers.advance(MIN);
  assert.equal(t.upstream.frames().filter((f) => f.t === 'cancel').length, 1);
});

test('turn: a second prompt during a turn starts no second clock; with the relay gone the session ends at once', async () => {
  const t = await live();
  prompt(t);
  await t.timers.advance(10 * MIN);
  prompt(t); // the sidecar answers `busy`; this is the person pressing send again
  await t.timers.advance(10 * MIN);
  // the relay detached mid-turn: nothing to cancel through
  t.relay.emit('close', { code: 1001 });
  assert.equal(await phase(t), 'active', 'a closed tab does not stop a session by itself');
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'turn-timeout');
});

test('turn: a re-attached relay hearing `running:false` clears a turn whose end it missed', async () => {
  const t = await live();
  prompt(t);
  await t.timers.advance(5 * MIN);
  t.upstream.emit('message', frame({ t: 'attached', running: false }));
  await t.timers.advance(TURN_MAX_MS + TURN_CANCEL_GRACE_MS);
  assert.notEqual(await reason(t), 'turn-timeout');
});

test('turn: a turn-end with no turn running changes nothing (the agent cannot reset the idle clock)', async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  turnEnd(t);
  t.upstream.emit('message', frame({ t: 'attached', running: false }));
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

// R-S3 (S2 run 2): the person's clock moves on what the sidecar ACCEPTS, not on a prompt frame passing by.
// The sidecar answers `busy` during a turn and `checkout-failed` for a project that did not copy, with no
// tokens spent, and a script in the person's own tab can send a prompt and an `attach` (which the sidecar
// answers `attached running:false`) every few minutes for free.

test('idle: a prompt the sidecar refuses with checkout-failed is not the person at work', async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  prompt(t);
  sidecarError(t, 'checkout-failed');
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle', 'a refused prompt must not restart the idle clock');
});

test('idle: a refused prompt, then an `attach` the sidecar answers running:false, does not restart it either', async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  prompt(t); // no turn-start follows: the sidecar did not take it
  t.upstream.emit('message', frame({ t: 'attached', running: false }));
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

test('idle: a scripted prompt every few minutes that the sidecar never accepts cannot hold the container', async () => {
  const t = await live();
  let elapsed = 0;
  while (elapsed < IDLE_AFTER_MS - MIN && (await phase(t)) === 'active') {
    await t.timers.advance(3 * MIN);
    elapsed += 3 * MIN;
    prompt(t, 'x');
    sidecarError(t, 'checkout-failed');
    t.upstream.emit('message', frame({ t: 'attached', running: false }));
  }
  await t.timers.advance(2 * MIN);
  assert.equal(await reason(t), 'idle');
});

test('idle: a prompt during a turn (the sidecar says busy) credits nothing; the turn end does', async () => {
  const t = await live();
  prompt(t);
  turnStart(t);
  await t.timers.advance(5 * MIN);
  prompt(t, 'x');
  sidecarError(t, 'busy');
  turnEnd(t);
  await t.timers.advance(IDLE_AFTER_MS - MIN);
  assert.equal(await phase(t), 'active', 'the accepted turn restarted the idle clock at its end');
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

test('turn: a prompt the sidecar refuses ends its turn clock at once and counts no turn', async () => {
  const t = await live();
  prompt(t);
  sidecarError(t, 'checkout-failed');
  await t.timers.advance(TURN_MAX_MS - MIN);
  assert.equal(
    await reason(t),
    'idle',
    'the idle clock, not a turn that never ends, owns the session'
  );
  await t.core.stop();
  assert.equal(t.usage.stops[0].turns, 0);
});

test('turn: an accepted prompt counts one turn', async () => {
  const t = await live();
  prompt(t);
  turnStart(t);
  turnEnd(t);
  await t.core.stop();
  assert.equal(t.usage.stops[0].turns, 1);
});

test('turn: `turn-start` from the container with no prompt pending changes nothing (the agent cannot reset the idle clock)', async () => {
  const t = await live();
  await t.timers.advance(9 * MIN);
  turnStart(t);
  turnEnd(t);
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

// -------------------------------------------------------------------------- lifetime

test('lifetime: a person who keeps working is still stopped at 4 h', async () => {
  const t = await live();
  let elapsed = 0;
  while (elapsed < MAX_LIFETIME_MS - 5 * MIN) {
    await t.timers.advance(5 * MIN);
    elapsed += 5 * MIN;
    prompt(t);
    turnStart(t);
    turnEnd(t);
    assert.equal(await phase(t), 'active', `still active at ${elapsed / MIN} min`);
  }
  t.clock.advance(5 * MIN + 1);
  assert.equal((await agentCall(t)).status, 403);
  assert.equal(await reason(t), 'lifetime');
  assert.equal(t.usage.stops[0].reason, 'lifetime');
  assert.ok(
    t.scheduled.some((s) => s.method === 'lifetimeExpired' && s.seconds === MAX_LIFETIME_MS / 1000)
  );
});

// -------------------------------------------------------------------------- the gate meter

test('meter: the 61st provider request in a minute is refused at the gate with `rate-limited`, and never sent', async () => {
  const up = fakeUpstream();
  const u = await started({ fetch: up.fetch });
  for (let i = 0; i < 60; i++) assert.equal((await agentCall(u)).status, 200);
  const over = await agentCall(u);
  assert.equal(over.status, 429);
  const body = await over.json();
  assert.equal(body.error.reason, 'rate-limited');
  assert.equal(up.calls.length, 60);
  u.clock.advance(61_000);
  assert.equal((await agentCall(u)).status, 200, 'the window slides');
});

test('meter: the cell lane has its own, larger, budget', async () => {
  const t = await started({ fetch: fakeUpstream().fetch });
  for (let i = 0; i < 61; i++) {
    const res = await t.core.egress(cellRequest('/_api/health'), 'cell.internal');
    assert.notEqual(res.status, 429, `cell request ${i}`);
  }
});

test("meter: a session over its token ceiling is refused with `token-ceiling`; the person's next session is fresh", async () => {
  const up = fakeUpstream();
  const t = await started({
    fetch: up.fetch,
    deps: { meter: createMeter({ limits: { tokenCeiling: 300 } }) },
  });
  const big = {
    model: 'claude-sonnet-4-5',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'x'.repeat(400) }],
  };
  const first = await t.core.egress(
    providerRequest('anthropic', { body: big }),
    'anthropic.internal'
  );
  assert.equal(first.status, 200, 'the check is before the request, so the first goes');
  await first.text(); // a response counts once it has been read to its end
  const second = await t.core.egress(
    providerRequest('anthropic', { body: big }),
    'anthropic.internal'
  );
  assert.equal(
    second.status,
    200,
    'about 123 estimated tokens so far, 246 after the second, under 300'
  );
  await second.text();
  const third = await t.core.egress(
    providerRequest('anthropic', { body: big }),
    'anthropic.internal'
  );
  assert.equal(third.status, 429);
  assert.equal((await third.json()).error.reason, 'token-ceiling');
  assert.equal(up.calls.length, 2);
  await t.core.stop();
  assert.equal(t.usage.stops[0].refusals['token-ceiling'], 1);
  assert.ok(t.usage.stops[0].tokensEst > 200);
});

test('meter: a provider 401 means the key is bad: the session ends `key-rejected` and says so to the control plane', async () => {
  const up = fakeUpstream(() => jsonReply(401, { error: { message: `bad key ${KEY}` } }));
  const t = await started({ fetch: up.fetch });
  const res = await agentCall(t);
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes(KEY));
  await new Promise((r) => setImmediate(r));
  assert.equal(await reason(t), 'key-rejected');
  assert.equal(t.container.destroyed, 1);
  assert.equal(t.usage.stops.length, 1);
  assert.equal(t.usage.stops[0].reason, 'key-rejected');
  assert.equal((await agentCall(t)).status, 403);
  assert.equal(up.calls.length, 1, 'the dead session sends nothing more');
});

test('meter: a provider 403 is not a bad key (it may be a model the plan lacks)', async () => {
  const up = fakeUpstream(() => jsonReply(403, { error: {} }));
  const t = await started({ fetch: up.fetch });
  assert.equal((await agentCall(t)).status, 403);
  await new Promise((r) => setImmediate(r));
  assert.equal(await phase(t), 'active');
});

// ----------------------------------------------------------------------- reporting

test('report: one end, one report: sessionId, a fixed reason and counts; never the key, token or a prompt', async () => {
  const t = await live();
  prompt(t, 'PROMPT-CANARY secret client name');
  turnStart(t);
  turnEnd(t);
  prompt(t, 'PROMPT-CANARY two');
  turnStart(t);
  turnEnd(t);
  await (await agentCall(t)).text();
  await t.core.stop();
  await t.core.stop();
  await t.core.expire('idle');
  assert.equal(t.usage.stops.length, 1);
  const report = t.usage.stops[0];
  assert.equal(report.sessionId, SESSION);
  assert.equal(report.reason, 'stopped');
  assert.equal(report.turns, 2);
  assert.ok(report.tokensEst > 0);
  assert.deepEqual(Object.keys(report).sort(), [
    'reason',
    'refusals',
    'sessionId',
    'tokensEst',
    'turns',
  ]);
  const text = JSON.stringify(report);
  for (const secret of [KEY, TOKEN, 'PROMPT-CANARY', RELAY])
    assert.ok(!text.includes(secret), secret);
});

test('report: a control plane that is down never blocks an end', async () => {
  const t = await started({ usage: makeUsage({ fail: true }), fetch: fakeUpstream().fetch });
  assert.deepEqual(await t.core.stop(), { ok: true });
  assert.equal(await phase(t), 'ended');
  assert.equal(t.container.destroyed, 1);
});

test('report: no binding is not an error either', async () => {
  const t = await started({ fetch: fakeUpstream().fetch });
  t.env.AGENT_USAGE = undefined;
  assert.deepEqual(await t.core.stop(), { ok: true });
});

test('report: a refused redeem opened nothing, so reports nothing; a provider mismatch did open a row, so it reports', async () => {
  const refused = makeCore({
    handout: {
      redeem: async () => ({ ok: false, reason: 'disabled' }),
      keyStatus: async () => ({ status: 'active' }),
    },
  });
  const { startBody, PROJECT } = await import('./session-harness.mjs');
  const r = await refused.core.start(startBody(), PROJECT);
  assert.deepEqual(r, { ok: false, reason: 'disabled' });
  assert.equal(refused.usage.stops.length, 0);

  const mismatch = makeCore({
    handout: {
      redeem: async () => ({
        ok: true,
        key: KEY,
        provider: 'openai',
        keyVersion: 1,
        statusTtlSec: 60,
      }),
      keyStatus: async () => ({ status: 'active' }),
    },
  });
  assert.equal((await mismatch.core.start(startBody(), PROJECT)).reason, 'provider-mismatch');
  assert.equal(mismatch.usage.stops.length, 1);
  assert.equal(mismatch.usage.stops[0].reason, 'provider-mismatch');
});

test('report: an evicted object reports its session as lost (so the hours stop counting)', async () => {
  const first = await started({ fetch: fakeUpstream().fetch });
  const second = makeCore({ storage: first.storage });
  await second.core.recover();
  assert.equal(second.usage.stops.length, 1);
  assert.equal(second.usage.stops[0].reason, 'session-lost');
  assert.equal(second.usage.stops[0].sessionId, SESSION);
});

test('report: a live-session key check that fails (`disabled` for the account) ends and reports it', async () => {
  const handout = {
    redeem: async () => ({
      ok: true,
      key: KEY,
      provider: 'anthropic',
      keyVersion: 7,
      statusTtlSec: 60,
    }),
    keyStatus: async () => ({ status: 'disabled' }),
  };
  const t = await started({ handout, fetch: fakeUpstream().fetch });
  t.clock.advance(61_000);
  const res = await agentCall(t);
  assert.equal(res.status, 401);
  assert.equal(await reason(t), 'key-disabled');
  assert.equal(t.usage.stops[0].reason, 'key-disabled');
});

// ----------------------------------------------------------------------------- the socket

test('acp: a container that does not answer 101 with a socket fails closed, so a ceiling is never silently off', async () => {
  const t = await started({ fetch: fakeUpstream().fetch });
  const res = await t.core.acp(upgrade());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, reason: 'container-unavailable' });
  const noPair = await started({
    fetch: fakeUpstream().fetch,
    container: makeContainer({ fetchReply: () => upgradeReply(new FakeSocket('c')) }),
    deps: { socketPair: () => null },
  });
  assert.equal((await noPair.core.acp(upgrade())).status, 503);
});

test('acp: a second relay replaces the first, whose socket is closed', async () => {
  const t = await live();
  const firstRelay = t.relay;
  const upstream2 = new FakeSocket('container-2');
  t.container.fetch = async () => upgradeReply(upstream2);
  await t.core.acp(upgrade());
  assert.ok(t.upstream.closed, 'the old container-side socket is closed');
  assert.ok(firstRelay.closed, 'the old relay-side socket is closed');
  // the old relay's frames no longer count as the person
  await t.timers.advance(9 * MIN);
  firstRelay.emit('message', frame({ t: 'prompt', text: 'ghost' }));
  await t.timers.advance(MIN);
  assert.equal(await reason(t), 'idle');
});

test('config: `disabled` is a fixed refusal the relay can pass on', () => {
  assert.equal(REASON_STATUS.disabled, 403);
  assert.equal(REASON_STATUS['rate-limited'], 429);
});
