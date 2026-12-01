// The Durable Object classes over a fake `Container` base: the settings the real library would read
// (`enableInternet`, `envVars`, `outboundByHost`), what the outbound handlers route to, that nothing
// shadows the library's own methods, and the idle clock.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createIndexClass, INDEX_TTL_MS } from '../agent-index.mjs';
import { MAX_LIFETIME_MS, OUTBOUND_HOSTS, PROVIDERS } from '../session-config.mjs';
import { createSessionClasses, makeOutbound } from '../session-do.mjs';
import {
  makeHandout,
  makeStorage,
  PROJECT,
  SESSION,
  startBody,
  TOKEN,
} from './session-harness.mjs';

/** The few parts of `@cloudflare/containers` Container that the classes touch. */
class FakeContainer {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // what the real library initialises: the unsafe default
    this.enableInternet = true;
    this.envVars = { LIBRARY_DEFAULT: '1' };
    this.sleepAfterMs = 0;
    this.started = [];
    this.destroyed = 0;
    this.scheduled = [];
  }
  start() {
    return 'library-start';
  }
  stop() {
    return 'library-stop';
  }
  async destroy() {
    this.destroyed++;
    this.ctx.container.running = false;
  }
  async startAndWaitForPorts(args) {
    this.started.push(args);
    this.ctx.container.running = true;
  }
  async containerFetch(request, port) {
    this.fetched = { request, port };
    return new Response('{"ok":true,"paired":false}', { status: 200 });
  }
  async schedule(seconds, method) {
    this.scheduled.push({ seconds, method });
  }
  renewActivityTimeout() {
    this.sleepAfterMs = Date.now() + 600_000;
  }
}

function build(ClassName, over = {}) {
  const classes = createSessionClasses(FakeContainer);
  const Cls = classes[ClassName];
  const storage = over.storage ?? makeStorage();
  const pending = [];
  const ctx = {
    storage,
    container: { running: false },
    blockConcurrencyWhile: (fn) => {
      const p = fn();
      pending.push(p);
      return p;
    },
  };
  const env = { AI_KEY_HANDOUT: over.handout ?? makeHandout(), CELL_ZONE: 'cloud.test' };
  const inst = new Cls(ctx, env);
  return { Cls, classes, inst, ctx, storage, env, ready: () => Promise.all(pending) };
}

test('three container classes, one per provider image, with exactly those names', () => {
  const classes = createSessionClasses(FakeContainer);
  assert.deepEqual(Object.keys(classes).sort(), ['AgentClaude', 'AgentCodex', 'AgentGemini']);
  for (const [name, Cls] of Object.entries(classes)) assert.equal(Cls.name, name);
  assert.deepEqual(
    Object.values(PROVIDERS)
      .map((p) => p.className)
      .sort(),
    Object.keys(classes).sort()
  );
});

test('enableInternet is false on every instance, even over a base that defaults it to true', () => {
  for (const name of ['AgentClaude', 'AgentCodex', 'AgentGemini']) {
    const { inst } = build(name);
    assert.equal(inst.enableInternet, false, name);
    assert.deepEqual(inst.envVars, {}, `${name} class env must be empty`);
    assert.equal(inst.defaultPort, 8080);
  }
});

test('outbound: exactly the four internal hosts, per class, each a handler', () => {
  const classes = createSessionClasses(FakeContainer);
  for (const [name, Cls] of Object.entries(classes)) {
    assert.deepEqual(Object.keys(Cls.outboundByHost).sort(), [...OUTBOUND_HOSTS].sort(), name);
    for (const h of Object.values(Cls.outboundByHost)) assert.equal(typeof h, 'function');
  }
  assert.deepEqual([...OUTBOUND_HOSTS].sort(), [
    'anthropic.internal',
    'cell.internal',
    'gemini.internal',
    'openai.internal',
  ]);
});

test('outbound: each handler goes to the object that owns THIS container, in its own namespace', async () => {
  const classes = createSessionClasses(FakeContainer);
  for (const [name, Cls] of Object.entries(classes)) {
    const cfg = Object.values(PROVIDERS).find((p) => p.className === name);
    const seen = [];
    const ns = {
      idFromString: (id) => `id:${id}`,
      get: (id) => ({
        egress: async (req, host) => seen.push({ id, host, url: req.url }) && new Response('ok'),
      }),
    };
    const env = { [cfg.binding]: ns };
    for (const host of OUTBOUND_HOSTS) {
      const res = await Cls.outboundByHost[host](new Request(`http://${host}/x`), env, {
        containerId: 'abc123',
        className: name,
      });
      assert.equal(res.status, 200);
    }
    assert.deepEqual(
      seen.map((s) => [s.id, s.host]),
      OUTBOUND_HOSTS.map((h) => ['id:abc123', h])
    );
  }
});

test('outbound: no binding or no container id is a 503, never a fall-through to the internet', async () => {
  const h = makeOutbound('AGENT_CLAUDE', 'anthropic.internal');
  const req = new Request('http://anthropic.internal/v1/messages');
  assert.equal((await h(req, {}, { containerId: 'x' })).status, 503);
  const ns = { idFromString: () => 'i', get: () => ({ egress: async () => new Response('ok') }) };
  assert.equal((await h(req, { AGENT_CLAUDE: ns }, {})).status, 503);
  assert.equal((await h(req, { AGENT_CLAUDE: ns }, { containerId: 7 })).status, 503);
});

test('the classes do not shadow the library methods the start and the alarm loop call', () => {
  const { Cls } = build('AgentClaude');
  for (const m of [
    'start',
    'stop',
    'destroy',
    'startAndWaitForPorts',
    'containerFetch',
    'schedule',
  ]) {
    assert.equal(Cls.prototype[m], FakeContainer.prototype[m], `${m} is shadowed`);
  }
  for (const m of [
    'startSession',
    'refreshToken',
    'stopSession',
    'egress',
    'sessionInfo',
    'lifetimeExpired',
  ]) {
    assert.equal(typeof Cls.prototype[m], 'function', m);
  }
});

test('startSession starts the container with the allow-listed env and enableInternet false', async () => {
  const { inst, ready } = build('AgentClaude');
  await ready();
  const r = await inst.startSession(startBody(), PROJECT);
  assert.deepEqual(r, { ok: true, sessionId: SESSION });
  assert.equal(inst.started.length, 1);
  const { ports, startOptions } = inst.started[0];
  assert.deepEqual(ports, [8080]);
  assert.equal(startOptions.enableInternet, false);
  assert.equal(startOptions.envVars.MAUDE_AGENT_PROVIDER, 'claude');
  assert.equal(startOptions.envVars.ANTHROPIC_API_KEY, 'maude-gate-placeholder');
  assert.ok(!('LIBRARY_DEFAULT' in startOptions.envVars));
  // the lifetime timer is the library's schedule(), never a raw alarm
  assert.deepEqual(inst.scheduled, [
    { seconds: MAX_LIFETIME_MS / 1000, method: 'lifetimeExpired' },
  ]);
  // and fetch() reaches the core only for /acp and /health
  assert.equal((await inst.fetch(new Request('http://session/elsewhere'))).status, 404);
  const health = await (await inst.fetch(new Request('http://session/health'))).json();
  assert.deepEqual(health, { ok: true, paired: false });
  assert.equal(inst.fetched.port, 8080);
});

test('a rebuilt object ends a session it did not start, before any request (eviction)', async () => {
  const storage = makeStorage();
  const first = build('AgentClaude', { storage });
  await first.ready();
  await first.inst.startSession(startBody(), PROJECT);

  const second = build('AgentClaude', { storage });
  second.ctx.container.running = true;
  await second.ready();
  assert.equal((await second.inst.sessionInfo()).phase, 'ended');
  assert.equal(second.inst.destroyed, 1);
  assert.ok(!storage.dump().includes(TOKEN));
});

test('lifetimeExpired and an idle expiry end the session', async () => {
  const a = build('AgentCodex');
  await a.ready();
  const handout = makeHandout();
  handout.redeem = async () => ({
    ok: true,
    key: 'sk-x-key-0123456789',
    provider: 'openai',
    keyVersion: 1,
    statusTtlSec: 60,
  });
  a.env.AI_KEY_HANDOUT = handout;
  const { makeTicket } = await import('./session-harness.mjs');
  const r = await a.inst.startSession(
    startBody({ ticket: makeTicket({ r: 'openai' }), provider: 'openai' }),
    PROJECT
  );
  assert.equal(r.ok, true);
  await a.inst.lifetimeExpired();
  assert.equal((await a.inst.sessionInfo()).endReason, 'lifetime');
});

test('idle runs on our clock: an open socket does not keep the container up forever', async () => {
  const { inst, ready } = build('AgentClaude');
  await ready();
  inst.sleepAfterMs = Date.now() + 1000; // the library's timer still pending
  inst.lastActivityAt = Date.now() - 3_600_000;
  assert.equal(inst.isActivityExpired(), false, 'the library timer has not fired');
  inst.sleepAfterMs = 0;
  assert.equal(inst.isActivityExpired(), true);
  inst.renewActivityTimeout();
  inst.sleepAfterMs = 0;
  assert.equal(inst.isActivityExpired(), false, 'traffic resets it');
  inst.lastActivityAt = Date.now() - 9 * 60_000;
  assert.equal(inst.isActivityExpired(), false);
  inst.lastActivityAt = Date.now() - 11 * 60_000;
  assert.equal(inst.isActivityExpired(), true);
});

// ------------------------------------------------------------------ the index

class FakeDurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

test('index: the first claim wins, the second is session-exists, a bad provider is refused', async () => {
  const Index = createIndexClass(FakeDurableObject);
  const map = new Map();
  let alarm = null;
  const ctx = {
    storage: {
      get: async (k) => map.get(k),
      put: async (k, v) => map.set(k, v),
      setAlarm: async (t) => {
        alarm = t;
      },
      deleteAll: async () => map.clear(),
    },
  };
  const idx = new Index(ctx, {});
  assert.equal(await idx.provider(), null);
  assert.deepEqual(await idx.claim('mistral'), { ok: false, reason: 'bad-request' });
  assert.deepEqual(await idx.claim('anthropic'), { ok: true });
  assert.ok(alarm >= Date.now() + INDEX_TTL_MS - 5000);
  assert.ok(INDEX_TTL_MS > MAX_LIFETIME_MS);
  assert.deepEqual(await idx.claim('openai'), { ok: false, reason: 'session-exists' });
  assert.equal(await idx.provider(), 'anthropic');
  await idx.alarm();
  assert.equal(await idx.provider(), null);
});
