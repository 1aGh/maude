// Cloud Phase 27 A1 — the studio is a supervised child, and a dead child is
// visible. Every side effect is injected: the failure modes worth asserting
// (crash-loop backoff, never-ready, a stop that flushes) are the ones a real
// child makes slow and flaky to reproduce.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  _resetKnobWarnings,
  BACKOFF_MS,
  BUILD_KNOBS,
  buildKnobEnv,
  childEnv,
  createStudioChild,
  msFromEnv,
  studioLaunch,
} from '../src/studio-child.mjs';

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.killed = [];
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
  kill(sig) {
    this.killed.push(sig);
    // A real SIGTERM eventually produces an exit; the tests that care drive it
    // explicitly, so this only records.
  }
}

/** A harness with a controllable clock and spawn. */
function harness({ ready = true, entry = __filename, probe, ...rest } = {}) {
  const spawned = [];
  const timers = [];
  let pid = 100;
  const child = createStudioChild({
    env: { MAUDE_STUDIO_SRC: null, MAUDE_REPO_DIR: '/repo', PATH: '/bin' },
    port: 4399,
    ...rest,
    spawn: (bin, args, opts) => {
      const proc = new FakeChild(pid++);
      spawned.push({ bin, args, opts, proc });
      return proc;
    },
    probe: probe ?? (async () => ready),
    setTimer: (fn, ms) => {
      const t = { fn, ms, unref: () => t };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      const i = timers.indexOf(t);
      if (i !== -1) timers.splice(i, 1);
    },
    log: { log() {}, error() {} },
  });
  // The entry probe uses the real filesystem; point it at a file that exists so
  // launch() proceeds. `studioEntry` falls back to cwd-relative candidates.
  return { child, spawned, timers, entry };
}

const __filename = new URL(import.meta.url).pathname;

test('the child environment is minimal and carries no hub secret', () => {
  const env = childEnv(
    {
      PATH: '/bin',
      HOME: '/home/node',
      HUB_SECRET: 'do-not-leak',
      MAUDE_PROJECT_TOKEN_KEY: 'also-not',
      AWS_SECRET_ACCESS_KEY: 'definitely-not',
      MAUDE_REPO_DIR: '/repo',
      HUB_PUBLIC_URL: 'https://alligators.cloud.maude.sh',
    },
    { port: 4399 }
  );
  assert.equal(env.HUB_SECRET, undefined);
  assert.equal(env.MAUDE_PROJECT_TOKEN_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.MAUDE_WORKSPACE_MODE, '1');
  assert.equal(env.PORT, '4399');
  assert.equal(env.MAUDE_REPO_DIR, '/repo');
  // D4 — the studio is TOLD its public identity.
  assert.equal(env.HUB_PUBLIC_URL, 'https://alligators.cloud.maude.sh');
});

test('the cell pins the studio to the same git engine the hub uses', () => {
  // Cloud Phase 27 D2, and the prerequisite for every lock in the container
  // meaning anything: the studio's write paths default to isomorphic-git, which
  // keeps an in-PROCESS lock and writes `.git/index` directly — it never takes
  // `.git/index.lock` and never notices one. The hub shells out to system git,
  // which does. Two engines over one index is not a race a careful caller can
  // avoid; it is two programs writing the same file.
  const env = childEnv({ PATH: '/bin' }, { port: 4399 });
  assert.equal(env.MAUDE_USE_SYSTEM_GIT, '1');
});

test('live pairing is off unless the hub minted a credential for it', () => {
  const env = childEnv({ PATH: '/bin', MAUDE_REPO_DIR: '/repo' }, { port: 4399 });
  assert.equal(env.MAUDE_CELL_PAIRING, undefined);
  assert.equal(env.MAUDE_LOOPBACK_SYNC_URL, undefined);
  assert.equal(env.MAUDE_LOOPBACK_SYNC_TOKEN, undefined);
  // And crucially not shared-doc / no-autocommit either: those are meaningless
  // without a provider, and setting them anyway would make a later bug look
  // like a configuration that had been asked for.
  assert.equal(env.MAUDE_SHARED_DOC, undefined);
  assert.equal(env.MAUDE_SYNC_NO_AUTOCOMMIT, undefined);
});

test('a minted loopback credential turns pairing on, with its conditions attached', () => {
  const env = childEnv(
    {
      PATH: '/bin',
      MAUDE_LOOPBACK_SYNC_URL: 'http://127.0.0.1:1234',
      MAUDE_LOOPBACK_SYNC_TOKEN: 'minted',
      MAUDE_HUB_NAMESPACED: '1',
    },
    { port: 4399 }
  );
  assert.equal(env.MAUDE_CELL_PAIRING, '1');
  assert.equal(env.MAUDE_LOOPBACK_SYNC_URL, 'http://127.0.0.1:1234');
  assert.equal(env.MAUDE_LOOPBACK_SYNC_TOKEN, 'minted');
  // The two conditions that make pairing safe travel WITH it, asserted here
  // rather than passed through — they are not settings anybody should vary.
  assert.equal(env.MAUDE_SHARED_DOC, '1');
  assert.equal(env.MAUDE_SYNC_NO_AUTOCOMMIT, '1');
  // The child must compute the same wire document name as the desktop peer it
  // is meant to meet; a mismatch is two people editing two documents.
  assert.equal(env.MAUDE_HUB_NAMESPACED, '1');
  // Still no secret — pairing does not widen the minimal environment.
  assert.equal(env.HUB_SECRET, undefined);
});

test('a non-loopback pairing URL is refused at the EMITTING end too', () => {
  // The studio refuses it on receipt. This refuses to hand it over. Either
  // alone would do on a good day; the pair is what keeps "a cell never dials
  // out" (DDR-209) true when one side is edited by somebody who has not read
  // the other.
  for (const url of ['https://hub.example.com', 'http://10.0.0.5:1234', 'not-a-url']) {
    const env = childEnv(
      { PATH: '/bin', MAUDE_LOOPBACK_SYNC_URL: url, MAUDE_LOOPBACK_SYNC_TOKEN: 'minted' },
      { port: 4399 }
    );
    assert.equal(env.MAUDE_CELL_PAIRING, undefined, url);
    assert.equal(env.MAUDE_LOOPBACK_SYNC_TOKEN, undefined, url);
  }
});

test('the bug-report endpoint override actually reaches the studio', () => {
  // The studio's own comment promises self-hosters can point Report-a-Bug
  // somewhere other than the vendor's endpoint via MAUDE_REPORT_URL. Inside a
  // hub that promise was false: the allowlist did not carry the variable, so
  // the child fell back to cloud.maude.sh/report no matter what the operator
  // configured. An allowlist is only as true as its entries.
  const off = childEnv({ PATH: '/bin' }, { port: 4399 });
  assert.equal(off.MAUDE_REPORT_URL, undefined);

  const on = childEnv(
    { PATH: '/bin', MAUDE_REPORT_URL: 'https://reports.internal.example/report' },
    { port: 4399 }
  );
  assert.equal(on.MAUDE_REPORT_URL, 'https://reports.internal.example/report');
});

test('the embed allowlist reaches the studio, which frames with it (DDR-247)', () => {
  const off = childEnv({ PATH: '/bin' }, { port: 4399 });
  assert.equal(off.MAUDE_EMBED_ORIGINS, undefined);
  const on = childEnv(
    { PATH: '/bin', MAUDE_EMBED_ORIGINS: 'https://orbit.studyfi.com' },
    { port: 4399 }
  );
  assert.equal(on.MAUDE_EMBED_ORIGINS, 'https://orbit.studyfi.com');
});

test('2.0.4 task P — the canvas build ceilings reach the studio, validated and clamped', () => {
  // design.studyfi.com: the board needed more than the 20 s build ceiling on a shared host, and
  // MAUDE_CANVAS_BUILD_TIMEOUT_MS set on the hub never reached the child (the allowlist).
  _resetKnobWarnings();
  const off = childEnv({ PATH: '/bin' }, { port: 4399 });
  for (const name of Object.keys(BUILD_KNOBS)) assert.equal(off[name], undefined, name);

  const on = childEnv(
    {
      PATH: '/bin',
      MAUDE_CANVAS_BUILD_TIMEOUT_MS: '120000',
      MAUDE_CANVAS_BUILD_WAIT_MS: ' 25000 ',
      MAUDE_CANVAS_BUILD_RSS_MB: '1024',
      MAUDE_CANVAS_CACHE_ENTRIES: '128',
      MAUDE_CANVAS_MODULE_CACHE_MB: '256',
      MAUDE_CANVAS_BUILD_CONCURRENCY: '4',
    },
    { port: 4399 }
  );
  assert.equal(on.MAUDE_CANVAS_BUILD_TIMEOUT_MS, '120000');
  assert.equal(on.MAUDE_CANVAS_BUILD_WAIT_MS, '25000');
  assert.equal(on.MAUDE_CANVAS_BUILD_CONCURRENCY, '4');
  assert.equal(on.MAUDE_CANVAS_BUILD_RSS_MB, '1024');
  assert.equal(on.MAUDE_CANVAS_CACHE_ENTRIES, '128');
  assert.equal(on.MAUDE_CANVAS_MODULE_CACHE_MB, '256');
});

test('2.0.4 task P — a bad build knob is dropped and said once; out of range is clamped', () => {
  _resetKnobWarnings();
  const said = [];
  const bad = {
    MAUDE_CANVAS_BUILD_TIMEOUT_MS: '90s',
    MAUDE_CANVAS_BUILD_RSS_MB: '-5',
    MAUDE_CANVAS_CACHE_ENTRIES: '999999',
    MAUDE_CANVAS_BUILD_WAIT_MS: '10',
  };
  const first = buildKnobEnv(bad, (m) => said.push(m));
  assert.equal(first.MAUDE_CANVAS_BUILD_TIMEOUT_MS, undefined);
  assert.equal(first.MAUDE_CANVAS_BUILD_RSS_MB, undefined);
  assert.equal(first.MAUDE_CANVAS_CACHE_ENTRIES, '1024');
  assert.equal(first.MAUDE_CANVAS_BUILD_WAIT_MS, '1000');
  assert.equal(said.length, 4);
  assert.match(said[0], /MAUDE_CANVAS_BUILD_TIMEOUT_MS is not a whole number/);
  // a respawn does not repeat the warnings
  buildKnobEnv(bad, (m) => said.push(m));
  assert.equal(said.length, 4);
  // and the real childEnv carries the same answer
  _resetKnobWarnings();
  const env = childEnv({ PATH: '/bin', ...bad }, { port: 1 });
  assert.equal(env.MAUDE_CANVAS_BUILD_TIMEOUT_MS, undefined);
  assert.equal(env.MAUDE_CANVAS_CACHE_ENTRIES, '1024');
});

test('2.0.4 task P — an empty or bad ready deadline falls back to the default, never 0', () => {
  assert.equal(msFromEnv('X', 60_000, {}), 60_000);
  assert.equal(msFromEnv('X', 60_000, { X: '' }), 60_000);
  assert.equal(msFromEnv('X', 60_000, { X: '60s' }), 60_000);
  assert.equal(msFromEnv('X', 60_000, { X: '0' }), 60_000);
  assert.equal(msFromEnv('X', 60_000, { X: ' 180000 ' }), 180_000);
});

test('the child environment never grows a wildcard', () => {
  // The whole guarantee is "an allowlist, not a spread". A future edit adding
  // `...env` would pass every other test in this file.
  const env = childEnv({ PATH: '/bin', SOMETHING_NEW: 'x' }, { port: 1 });
  assert.equal(env.SOMETHING_NEW, undefined);
});

test('a supervisor that has never started is idle, not restarting', () => {
  const { child } = harness({ ready: false });
  assert.equal(child.status().ok, false);
  // 'restarting' would send whoever reads /health looking for a crash that
  // never happened.
  assert.equal(child.status().state, 'idle');
});

test('an exit schedules a restart on the backoff ladder', () => {
  const { child, spawned, timers } = harness();
  child.start();
  assert.equal(spawned.length, 1, 'the child was not spawned');
  const first = spawned[0].proc;
  first.emit('exit', 1, null);
  assert.equal(child.status().ok, false);
  assert.equal(child.status().state, 'restarting');
  assert.equal(child.status().lastExit.code, 1);
  const scheduled = timers.filter((t) => BACKOFF_MS.includes(t.ms));
  assert.ok(scheduled.length >= 1, 'no restart was scheduled');
  assert.equal(scheduled[0].ms, BACKOFF_MS[0]);
});

test('repeated crashes back off rather than spinning', () => {
  const { child, spawned, timers } = harness();
  child.start();
  const delays = [];
  for (let i = 0; i < 4; i++) {
    spawned.at(-1).proc.emit('exit', 1, null);
    const t = timers.filter((x) => BACKOFF_MS.includes(x.ms)).at(-1);
    delays.push(t.ms);
    t.fn(); // fire the restart immediately
  }
  assert.deepEqual(delays, BACKOFF_MS.slice(0, 4));
});

test('stop() asks politely first', async () => {
  const { child, spawned, timers } = harness();
  child.start();
  const proc = spawned[0].proc;
  const stopping = child.stop();
  assert.deepEqual(proc.killed, ['SIGTERM']);
  proc.emit('exit', 0, 'SIGTERM');
  await stopping;
  assert.equal(child.status().state, 'stopped');
  // And a stopped supervisor does not resurrect it.
  const before = spawned.length;
  for (const t of timers) t.fn?.();
  assert.equal(spawned.length, before);
});

test('a compiled studio takes NO entry argument', () => {
  // The mistake this rules out: handing `server.ts` to a `bun build --compile`
  // binary, which treats it as a positional arg rather than an entry. It boots,
  // it looks fine, and it serves the wrong root.
  const plan = studioLaunch({ MAUDE_STUDIO_BIN: __filename });
  assert.equal(plan.kind, 'binary');
  assert.equal(plan.cmd, __filename);
  assert.deepEqual(plan.args, []);
});

test('a dev checkout runs the SOURCE entry under bun', () => {
  const studioSrc = join(dirname(dirname(dirname(__filename))), 'studio');
  const plan = studioLaunch({ MAUDE_STUDIO_SRC: studioSrc, MAUDE_BUN_PATH: '/bin/bun' });
  assert.equal(plan.kind, 'source');
  assert.equal(plan.cmd, '/bin/bun');
  assert.deepEqual(plan.args, [join(studioSrc, 'server.ts')]);
});

test('a MAUDE_STUDIO_BIN that is not there is never launched', () => {
  // The failure this rules out: a typo'd or unstaged binary path being spawned
  // anyway, so the supervisor crash-loops on ENOENT instead of falling back to
  // the source shape that is sitting right there.
  const plan = studioLaunch({ MAUDE_STUDIO_BIN: '/nope/maude-server' });
  assert.notEqual(plan?.cmd, '/nope/maude-server');
});

test('status() names the port a proxy should forward to', () => {
  const { child } = harness();
  assert.equal(child.port, 4399);
  assert.equal(child.status().port, 4399);
});

// ------------------------------------------------- D5: healthy, wrong project

const tick = () => new Promise((r) => setImmediate(r));

test('a child answering about the WRONG tree is never marked ready', async () => {
  // The one failure a liveness probe cannot see, and the one a customer would
  // notice first: something answers 200, and it is not their project. "Boots,
  // looks fine, serves the wrong root" is the mistake `studioLaunch` warns
  // about; this is the check that makes it visible instead of served.
  const { child, spawned } = harness({
    expectedRootId: 'aaaaaaaaaaaa',
    probe: async () => ({ ok: true, rootId: 'bbbbbbbbbbbb', project: 'someone else' }),
  });
  child.start();
  await tick();
  const status = child.status();
  assert.equal(status.ok, false, 'the cell must not report healthy');
  assert.equal(status.state, 'wrong-project');
  assert.deepEqual(
    { expected: status.wrongProject.expected, actual: status.wrongProject.actual },
    { expected: 'aaaaaaaaaaaa', actual: 'bbbbbbbbbbbb' }
  );
  // Killed, not accepted — and the exit handler owns the retry, because the
  // tree can still become the right one (a rehydrate finishing late).
  assert.deepEqual(spawned[0].proc.killed, ['SIGKILL']);
});

test('the matching tree is ready, and clears a previous mismatch', async () => {
  let rootId = 'bbbbbbbbbbbb';
  const { child, spawned, timers } = harness({
    expectedRootId: 'aaaaaaaaaaaa',
    probe: async () => ({ ok: true, rootId }),
  });
  child.start();
  await tick();
  assert.equal(child.status().state, 'wrong-project');

  // The rehydrate lands; the restart brings up a studio on the right tree.
  rootId = 'aaaaaaaaaaaa';
  spawned[0].proc.emit('exit', null, 'SIGKILL');
  timers
    .filter((t) => BACKOFF_MS.includes(t.ms))
    .at(-1)
    .fn();
  await tick();
  const status = child.status();
  assert.equal(status.ok, true);
  assert.equal(status.state, 'ready');
  assert.equal(status.wrongProject, undefined);
});

test('no expectation, or a studio too old to answer with one, still boots', async () => {
  // Two shapes that must not fail closed: a dev checkout with nothing
  // meaningful to compare against, and a studio whose /_health predates the
  // field. Refusing either would take a cell down over a check that never
  // ran.
  for (const [expectedRootId, verdict] of [
    [null, { ok: true, rootId: 'bbbbbbbbbbbb' }],
    ['aaaaaaaaaaaa', { ok: true }],
    ['aaaaaaaaaaaa', true],
  ]) {
    const { child } = harness({ expectedRootId, probe: async () => verdict });
    child.start();
    await tick();
    assert.equal(child.status().ok, true, JSON.stringify({ expectedRootId, verdict }));
  }
});

// Michal 2026-10-21 (S8.5b M2, decision:maude/v2-michal-render-seconds-in-studio): the studio
// counts a tenant's render seconds and reports them in `/_health` `render`; the hub's
// `/health.render` must carry them through untouched — a flat set of numbers, additive beside the
// sandbox counters, so the control plane's whitelist can read them without a new shape.
test('renderStats carries the studio’s render seconds through unchanged', async () => {
  const render = {
    builds: 3,
    windowStartedAt: 1_000,
    renderSeconds: 12.5,
    renderJobs: 2,
    renderSecondsSince: 2_000,
  };
  const { child } = harness({ probe: async () => ({ ok: true, rootId: null, render }) });
  child.start();
  await tick();
  assert.deepEqual(await child.renderStats(), render);
});

// #204 (task L) — a large workspace (~311 canvases) took longer than the fixed 60 s to answer
// `/_health`, so the supervisor SIGKILLed a child that was still booting, twice. The ready
// deadline is now an IDLE window: every `[boot] …` line the child prints is progress and moves
// it; a hard ceiling still ends a child that never gets there.
function clockHarness({ probe, idleMs = 60_000, ceilingMs = 600_000 } = {}) {
  let t = 0;
  const h = harness({
    now: () => t,
    probe: probe ?? (async () => false),
    readyIdleMs: idleMs,
    readyCeilingMs: ceilingMs,
  });
  /** Advance the clock by `ms`, one poll step at a time (the poll's own 250 ms sleeps fire). */
  async function advance(ms, { stepMs = 250 } = {}) {
    for (let done = 0; done < ms; done += stepMs) {
      t += stepMs;
      for (const timer of h.timers.filter((x) => x.ms === 250)) {
        h.timers.splice(h.timers.indexOf(timer), 1);
        timer.fn();
      }
      await tick();
      await tick();
    }
  }
  return { ...h, advance };
}

const bootLine = (proc, text, stream = 'stdout') => proc[stream].emit('data', Buffer.from(text));

test('#204: a child that keeps reporting boot progress is not killed at the idle window', async () => {
  const { child, spawned, advance } = clockHarness({ idleMs: 60_000 });
  child.start();
  const proc = spawned[0].proc;
  // 140 s of boot, a progress line every 20 s — far past the old fixed 60 s.
  for (let i = 0; i < 7; i++) {
    await advance(20_000, { stepMs: 1000 });
    bootLine(proc, `[boot] indexed ${i * 50}/311 canvases\n`);
  }
  assert.deepEqual(proc.killed, [], 'a progressing child is never SIGKILLed');
  assert.notEqual(child.status().state, 'ready');
});

test('#204: a child that goes quiet is killed once the idle window passes', async () => {
  const { child, spawned, advance } = clockHarness({ idleMs: 60_000 });
  child.start();
  const proc = spawned[0].proc;
  await advance(30_000, { stepMs: 1000 });
  bootLine(proc, '[boot] context\n');
  await advance(58_000, { stepMs: 1000 });
  assert.deepEqual(proc.killed, [], 'still inside the window after its last progress');
  await advance(4_000, { stepMs: 1000 });
  assert.deepEqual(proc.killed, ['SIGKILL'], 'hung after its last progress');
});

test('#204: ordinary output is not progress — only the [boot] lines are', async () => {
  const { child, spawned, advance } = clockHarness({ idleMs: 60_000 });
  child.start();
  const proc = spawned[0].proc;
  for (let i = 0; i < 4; i++) {
    await advance(20_000, { stepMs: 1000 });
    bootLine(proc, 'some warning that repeats\n', 'stderr');
  }
  assert.deepEqual(proc.killed, ['SIGKILL']);
});

test('#204: the hard ceiling ends a child that reports progress forever', async () => {
  const { child, spawned, advance } = clockHarness({ idleMs: 60_000, ceilingMs: 300_000 });
  child.start();
  const proc = spawned[0].proc;
  for (let i = 0; i < 20 && proc.killed.length === 0; i++) {
    await advance(20_000, { stepMs: 1000 });
    bootLine(proc, '[boot] still going\n');
  }
  assert.deepEqual(proc.killed, ['SIGKILL']);
});

test('#204: time the SUPERVISOR spent stalled is not charged to the child', async () => {
  // The hub's own event loop can block for seconds at boot (walk-import, history indexing).
  // A poll that resumes 70 s later must not read that as 70 s of a silent child.
  const { child, spawned, advance } = clockHarness({ idleMs: 60_000 });
  child.start();
  const proc = spawned[0].proc;
  await advance(10_000, { stepMs: 1000 });
  await advance(70_000, { stepMs: 70_000 }); // one stalled step
  await advance(2_000, { stepMs: 1000 });
  assert.deepEqual(proc.killed, []);
});

test('#204: a progressing child that finally answers is ready', async () => {
  let up = false;
  const { child, spawned, advance } = clockHarness({ probe: async () => up });
  child.start();
  const proc = spawned[0].proc;
  for (let i = 0; i < 5; i++) {
    await advance(30_000, { stepMs: 1000 });
    bootLine(proc, '[boot] http\n');
  }
  up = true;
  await advance(1000);
  assert.equal(child.status().state, 'ready');
  assert.deepEqual(proc.killed, []);
});

test("2.0.4 — XDG_CONFIG_HOME reaches the studio child when the hub has one (never the person's real config by accident)", () => {
  const on = childEnv(
    { PATH: '/bin', HOME: '/h', XDG_CONFIG_HOME: '/iso/.config' },
    { port: 4399 }
  );
  assert.equal(on.XDG_CONFIG_HOME, '/iso/.config');
  const off = childEnv({ PATH: '/bin', HOME: '/h' }, { port: 4399 });
  assert.equal(off.XDG_CONFIG_HOME, undefined);
});

test('the image says MAUDE_NO_AUTOBUILD, and the child hears it (V1, G-D5 N10)', () => {
  const on = childEnv({ PATH: '/bin', MAUDE_NO_AUTOBUILD: '1' }, { port: 4399 });
  assert.equal(on.MAUDE_NO_AUTOBUILD, '1');
  const off = childEnv({ PATH: '/bin' }, { port: 4399 });
  assert.equal(off.MAUDE_NO_AUTOBUILD, undefined);
});
