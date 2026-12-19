// cell-build-worker-isolation T3 — in a cell the build worker runs as `canvasbuild` through the fixed
// helper (infra/cell/run-as-builder.c), FAILS CLOSED when the helper is missing or refuses, never
// retries as the child's own uid, and reaps every builder process once the builds drain.
//
// The real helper needs file capabilities and Linux; it is exercised by the image-lane probe
// (scripts/cell-build-isolation-probe.sh). Here a shell stand-in records how the host drives it.

import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  _resetBuilderState,
  buildCanvasSandboxed,
  builderHelper,
  DEFAULT_BUILD_AS,
  workerCommand,
  workerEnv,
} from '../canvas-build-sandbox.ts';
import { makeSandbox } from './_helpers.ts';

afterEach(() => _resetBuilderState());

function fixture() {
  const { root, designRoot } = makeSandbox();
  mkdirSync(join(designRoot, 'ui'), { recursive: true });
  const canvasAbs = join(designRoot, 'ui', `c${Math.random().toString(36).slice(2)}.tsx`);
  writeFileSync(canvasAbs, 'export default function A() { return <p>hi</p>; }\n');
  // A probe worker: proves whether it ran at all, then answers like a real build.
  const workers = join(root, 'workers');
  mkdirSync(workers);
  const ran = join(root, 'WORKER_RAN');
  writeFileSync(
    join(workers, 'canvas-build-worker.ts'),
    `require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran');\n` +
      `process.stdout.write(JSON.stringify({ ok: true, js: 'x', locator: {}, etag: 'e', inputs: [process.argv[3]] }));\n`
  );
  const log = join(root, 'helper.log');
  return { root, designRoot, canvasAbs, workers, ran, log };
}

/** A stand-in helper: logs each call; `--reap` succeeds while `reapOk` exists. */
function fakeHelper(root: string, log: string, { refuse = false } = {}) {
  const path = join(root, 'run-as-builder');
  const reapOk = join(root, 'reap-ok');
  writeFileSync(reapOk, '');
  writeFileSync(
    path,
    refuse
      ? `#!/bin/sh\necho "refuse $*" >> ${JSON.stringify(log)}\necho 'run-as-builder: setgroups: Operation not permitted' >&2\nexit 65\n`
      : `#!/bin/sh\n` +
          `case "$1" in\n` +
          `  --reap) if [ -f ${JSON.stringify(reapOk)} ]; then echo reap >> ${JSON.stringify(log)}; exit 0; fi; echo reap-failed >> ${JSON.stringify(log)}; exit 69 ;;\n` +
          `  --kill) echo "kill $2" >> ${JSON.stringify(log)}; kill -9 "$2"; exit 0 ;;\n` +
          `  *) echo "run $*" >> ${JSON.stringify(log)}; exec "$@" ;;\n` +
          `esac\n`
  );
  chmodSync(path, 0o755);
  return { path, reapOk };
}

const lines = (log: string) =>
  existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];

const cellEnv = (extra: Record<string, string>) =>
  ({
    ...process.env,
    MAUDE_BUN_PATH: process.execPath,
    MAUDE_WORKSPACE_MODE: '1',
    ...extra,
  }) as NodeJS.ProcessEnv;

describe('the helper is chosen by mode', () => {
  test('a desktop never uses one, even when MAUDE_BUILD_AS is set', () => {
    expect(builderHelper({ MAUDE_BUILD_AS: '/x/helper' } as NodeJS.ProcessEnv)).toBeNull();
  });

  test('a cell always does: the image path by default, MAUDE_BUILD_AS when given', () => {
    expect(builderHelper({ MAUDE_WORKSPACE_MODE: '1' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_BUILD_AS
    );
    expect(
      builderHelper({ MAUDE_WORKSPACE_MODE: '1', MAUDE_BUILD_AS: '/x/h' } as NodeJS.ProcessEnv)
    ).toBe('/x/h');
  });

  test('in a cell the helper wraps the whole worker command', () => {
    const { designRoot, canvasAbs } = fixture();
    const { cmd } = workerCommand({
      bun: '/x/bun',
      designRoot,
      canvasAbs,
      env: { PATH: '/bin' } as NodeJS.ProcessEnv,
      helper: '/x/run-as-builder',
    });
    expect(cmd.slice(0, 2)).toEqual(['/x/run-as-builder', '/x/bun']);
    expect(cmd).toContain('--no-env-file');
  });

  test("a cell worker's HOME is the read-only sandbox dir and its transpiler cache is off", () => {
    const env = workerEnv({
      PATH: '/bin',
      HOME: '/home/node',
      MAUDE_WORKSPACE_MODE: '1',
    } as NodeJS.ProcessEnv);
    expect(env.HOME).not.toBe('/home/node');
    expect(env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe('0');
    const desktop = workerEnv({ PATH: '/bin', HOME: '/home/me' } as NodeJS.ProcessEnv);
    expect(desktop.HOME).toBe('/home/me');
    expect(desktop.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBeUndefined();
  });
});

describe('a cell fails closed', () => {
  test('no helper on disk: the build fails `runtime` and the worker never starts', async () => {
    const { root, designRoot, canvasAbs, workers, ran } = fixture();
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: cellEnv({ MAUDE_CANVAS_WORKERS: workers, MAUDE_BUILD_AS: join(root, 'missing') }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('runtime');
    expect(existsSync(ran)).toBe(false);
  }, 30_000);

  test('a helper that refuses (no-new-privileges, lost caps): `runtime`, no same-uid retry', async () => {
    const { root, designRoot, canvasAbs, workers, ran, log } = fixture();
    const { path } = fakeHelper(root, log, { refuse: true });
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: cellEnv({ MAUDE_CANVAS_WORKERS: workers, MAUDE_BUILD_AS: path }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('runtime');
      expect(r.error).toMatch(/isolat/i);
    }
    expect(existsSync(ran)).toBe(false);
    // Called once to run the worker (and the reap after it, also refused) — never bypassed.
    expect(lines(log).filter((l) => l.startsWith('refuse /'))).toHaveLength(1);
  }, 30_000);

  test('a runtime that cannot be found is refused before anything is spawned', async () => {
    const { root, designRoot, canvasAbs, workers, ran, log } = fixture();
    const { path } = fakeHelper(root, log);
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: cellEnv({
        MAUDE_CANVAS_WORKERS: workers,
        MAUDE_BUILD_AS: path,
        MAUDE_BUN_PATH: 'no-such-bun-9f3a',
      }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('runtime');
    expect(existsSync(ran)).toBe(false);
  }, 30_000);
});

describe('a cell builds through the helper and reaps after', () => {
  test('the worker runs under the helper, then every builder process is reaped', async () => {
    const { root, designRoot, canvasAbs, workers, ran, log } = fixture();
    const { path } = fakeHelper(root, log);
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: cellEnv({ MAUDE_CANVAS_WORKERS: workers, MAUDE_BUILD_AS: path }),
    });
    if (!r.ok) throw new Error(`build failed: ${r.error}`);
    expect(existsSync(ran)).toBe(true);
    const calls = lines(log);
    expect(calls[0]).toStartWith(`run ${process.execPath} --config=`);
    expect(calls.at(-1)).toBe('reap');
  }, 30_000);

  test('a failed reap blocks the next build until a reap succeeds', async () => {
    const a = fixture();
    const { path, reapOk } = fakeHelper(a.root, a.log);
    require('node:fs').rmSync(reapOk);
    const env = cellEnv({ MAUDE_CANVAS_WORKERS: a.workers, MAUDE_BUILD_AS: path });
    const first = await buildCanvasSandboxed({
      designRoot: a.designRoot,
      canvasAbs: a.canvasAbs,
      env,
    });
    expect(first.ok).toBe(true); // its output was read before the reap
    expect(lines(a.log).at(-1)).toBe('reap-failed');

    // Still failing: the next build is refused before any worker starts.
    const b = fixture();
    const second = await buildCanvasSandboxed({
      designRoot: b.designRoot,
      canvasAbs: b.canvasAbs,
      env: { ...env, MAUDE_CANVAS_WORKERS: b.workers },
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.kind).toBe('runtime');
    expect(existsSync(b.ran)).toBe(false);

    // Reaping works again: the build reaps first, then runs.
    writeFileSync(reapOk, '');
    const c = fixture();
    const third = await buildCanvasSandboxed({
      designRoot: c.designRoot,
      canvasAbs: c.canvasAbs,
      env: { ...env, MAUDE_CANVAS_WORKERS: c.workers },
    });
    if (!third.ok) throw new Error(`build failed: ${third.error}`);
    expect(existsSync(c.ran)).toBe(true);
  }, 30_000);

  test('a timed-out worker is killed through the helper (node cannot signal canvasbuild)', async () => {
    const { root, designRoot, canvasAbs, workers, log } = fixture();
    writeFileSync(join(workers, 'canvas-build-worker.ts'), 'await Bun.sleep(30_000);\n');
    const { path } = fakeHelper(root, log);
    let r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: cellEnv({ MAUDE_CANVAS_WORKERS: workers, MAUDE_BUILD_AS: path }),
      ceilingMs: 1_500,
    });
    if (!r.ok && r.kind === 'building' && r.settled) r = await r.settled;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('timeout');
    expect(lines(log).some((l) => /^kill \d+$/.test(l))).toBe(true);
  }, 30_000);
});

describe('a desktop is unchanged', () => {
  test('no helper call, even with MAUDE_BUILD_AS set', async () => {
    const { root, designRoot, canvasAbs, workers, ran, log } = fixture();
    const { path } = fakeHelper(root, log);
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: {
        ...process.env,
        MAUDE_BUN_PATH: process.execPath,
        MAUDE_WORKSPACE_MODE: undefined,
        MAUDE_CANVAS_WORKERS: workers,
        MAUDE_BUILD_AS: path,
      } as NodeJS.ProcessEnv,
    });
    if (!r.ok) throw new Error(`build failed: ${r.error}`);
    expect(existsSync(ran)).toBe(true);
    expect(lines(log)).toEqual([]);
  }, 30_000);
});
