// T6 (cell-build-worker-isolation §2.4, SF-1 (b)) — the hub authenticates its upstream to the
// studio child. Each spawn gets a fresh secret, written to the child's STDIN (never its env, which
// `/proc/<pid>/environ` shows to every process of the uid), and the proxy sends it on every request
// it forwards. The child (apps/studio/access/request.ts) believes the `x-maude-*` vouch only with it.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { childEnv, createStudioChild } from '../src/studio-child.mjs';
import { upstreamHeaders } from '../src/studio-proxy.mjs';
import {
  setUpstreamSecret,
  UPSTREAM_AUTH_ENV,
  UPSTREAM_AUTH_HEADER,
  upstreamSecret,
} from '../src/upstream-auth.mjs';

class FakeStdin extends EventEmitter {
  constructor() {
    super();
    this.written = '';
    this.ended = false;
  }
  write(chunk) {
    this.written += String(chunk);
    return true;
  }
  end(chunk) {
    if (chunk !== undefined) this.written += String(chunk);
    this.ended = true;
  }
}

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdin = new FakeStdin();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = [];
  }
  kill(sig) {
    this.killed.push(sig);
  }
}

function harness() {
  const spawned = [];
  const published = [];
  let pid = 100;
  const child = createStudioChild({
    env: { MAUDE_REPO_DIR: '/repo', PATH: '/bin', MAUDE_STUDIO_BIN: '/maude/maude-server' },
    port: 4399,
    expectedRootId: null,
    spawn: (bin, args, opts) => {
      const proc = new FakeChild(pid++);
      spawned.push({ bin, args, opts, proc });
      return proc;
    },
    probe: async () => true,
    publishUpstreamSecret: (s) => published.push(s),
    setTimer: (fn, ms) => ({ fn, ms, unref() {} }),
    clearTimer: () => {},
    log: { log() {}, error() {} },
  });
  return { child, spawned, published };
}

test('the child is told WHERE the secret is, never the secret', () => {
  const env = childEnv({ PATH: '/bin' }, { port: 4399 });
  assert.equal(env[UPSTREAM_AUTH_ENV], 'stdin');
});

test('each spawn: a fresh secret on stdin (then closed), absent from the env, published to the proxy', () => {
  const { child, spawned, published } = harness();
  child.start();
  const first = spawned[0];
  assert.equal(first.opts.stdio[0], 'pipe', 'stdin is a pipe the hub writes');
  const secret = first.proc.stdin.written.trim();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(first.proc.stdin.ended, true, 'stdin is closed after the one line');
  assert.equal(first.opts.env[UPSTREAM_AUTH_ENV], 'stdin');
  for (const [k, v] of Object.entries(first.opts.env)) {
    assert.ok(!String(v).includes(secret), `the secret is not in the child env (${k})`);
  }
  assert.ok(!first.args.join(' ').includes(secret), 'nor on its argv');
  assert.deepEqual(published, [secret]);
});

test('a respawn gets a different secret', () => {
  const timers = [];
  const spawned = [];
  const published = [];
  const child = createStudioChild({
    env: { MAUDE_REPO_DIR: '/repo', PATH: '/bin', MAUDE_STUDIO_BIN: '/maude/maude-server' },
    port: 4399,
    expectedRootId: null,
    spawn: (_bin, _args, opts) => {
      const proc = new FakeChild(spawned.length + 1);
      spawned.push({ opts, proc });
      return proc;
    },
    probe: async () => true,
    publishUpstreamSecret: (s) => published.push(s),
    setTimer: (fn, ms) => {
      const t = { fn, ms, unref: () => t };
      timers.push(t);
      return t;
    },
    clearTimer: () => {},
    log: { log() {}, error() {} },
  });
  child.start();
  spawned[0].proc.emit('exit', 1, null);
  timers.at(-1).fn();
  assert.equal(spawned.length, 2);
  const [a, b] = spawned.map((s) => s.proc.stdin.written.trim());
  assert.notEqual(a, b);
  assert.deepEqual(published, [a, b]);
});

test('the proxy sends the published secret upstream; a client cannot send its own', () => {
  setUpstreamSecret(null);
  const without = upstreamHeaders({ [UPSTREAM_AUTH_HEADER]: 'forged' }, { role: 'owner' });
  assert.equal(without[UPSTREAM_AUTH_HEADER], undefined, 'a client copy is stripped');

  const secret = 'c'.repeat(64);
  setUpstreamSecret(secret);
  assert.equal(upstreamSecret(), secret);
  const out = upstreamHeaders(
    { [UPSTREAM_AUTH_HEADER]: 'forged', 'X-Maude-Upstream-Auth': 'forged' },
    { role: 'viewer' }
  );
  assert.equal(out[UPSTREAM_AUTH_HEADER], secret);
  assert.equal(Object.values(out).filter((v) => v === 'forged').length, 0);
  setUpstreamSecret(null);
});
