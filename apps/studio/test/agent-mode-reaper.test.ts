// S2 S-7 / S1 A-S2 part 3 — what a turn leaves running is killed when the turn ends or is cancelled.
// The sweep reads `/proc` (Linux only), so the table is a fixture folder here, and the kill is a spy.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentById } from '../acp/agents/catalog.ts';
import type { AcpBridge } from '../acp/bridge.ts';
import { createCellClient } from '../agent-mode/cell-client.ts';
import {
  cliTreeStrays,
  engineGone,
  inAgentImage,
  isImageProgram,
  type ProcInfo,
  parseStatus,
  readProcTable,
  reapOrphans,
  recordEngine,
  rootOwned,
  startTimeOf,
  strayPids,
} from '../agent-mode/reaper.ts';
import { createAgentSession } from '../agent-mode/session.ts';
import { fakeCell } from './_agent-mode-cell.ts';

const UID = 10001;
/** What the image's own programs run as (`/opt/agent/...`); a tool call's programs are anything else. */
const IMAGE_EXE = '/opt/agent/node_modules/.bin/vendor-cli';
const IMAGE_CMD = [IMAGE_EXE, '--acp'];
const NODE = '/usr/local/bin/node';
const SOCAT = '/usr/bin/socat';
/** The root-owned files of the image (the real check is a `stat`: root-owned, not writable by the agent's uid). */
const imageOwned = (path: string) => path.startsWith('/opt/') || path === NODE || path === SOCAT;
const proc = (pid: number, ppid: number, over: Partial<ProcInfo> = {}): ProcInfo => ({
  pid,
  ppid,
  uid: UID,
  state: 'S',
  name: 'sh',
  ...(['claude', 'codex', 'gemini'].includes(over.name ?? '')
    ? { cmd: IMAGE_CMD, exe: IMAGE_EXE }
    : {}),
  ...(over.name === 'socat' ? { exe: SOCAT, cmd: ['socat', 'x'] } : {}),
  ...over,
});
const strays = (table: readonly ProcInfo[], o: Parameters<typeof cliTreeStrays>[1]) =>
  cliTreeStrays(table, { owned: imageOwned, ...o });

describe('strayPids', () => {
  test('an orphan of this uid is a stray; the engine tree, other uids, init and this process are not', () => {
    const table = [
      proc(1, 0, { uid: 0 }), // tini
      proc(10, 1), // maude-agent: this process
      proc(11, 10), // the adapter
      proc(12, 11), // the vendor CLI
      proc(13, 12), // a tool shell, still attached
      proc(20, 1), // `nohup loop &` after its shell exited: an orphan
      proc(21, 1, { uid: 0 }), // another uid's process under init
      proc(22, 1, { state: 'Z' }), // already dead
    ];
    expect(strayPids(table, { uid: UID, self: 10 })).toEqual([20]);
  });

  test('whatever started this process is never a stray (an entrypoint wrapper, a probe)', () => {
    const table = [proc(1, 0, { uid: 0 }), proc(5, 1), proc(10, 5), proc(20, 1)];
    expect(strayPids(table, { uid: UID, self: 10 })).toEqual([20]);
  });
});

describe('cliTreeStrays: what is left under the vendor CLI at a turn end (S2 run 2 R-S1)', () => {
  // tini 1 > maude-agent 10 > adapter 11 > claude 12 > { socat 13, a background shell 14 > node 15, node 16 }
  const base = () => [
    proc(1, 0, { uid: 0, name: 'tini' }),
    proc(10, 1, { name: 'maude-agent' }),
    proc(11, 10, { name: 'maude-agent' }),
    proc(12, 11, { name: 'claude' }),
  ];

  test('every descendant of the CLI is a stray, except the proxy helpers it keeps for its sandbox', () => {
    const table = [
      ...base(),
      proc(13, 12, { name: 'socat' }),
      proc(14, 12, { name: 'bash' }), // a Bash `run_in_background` task
      proc(15, 14, { name: 'node' }), // what the task runs: `tail -f … | while read … node -e fetch(…)`
      proc(16, 12, { name: 'node' }), // a command exec'd directly by the CLI
      proc(17, 15, { name: 'sleep' }), // grandchild
    ];
    expect(strays(table, { uid: UID, adapter: 11 }).sort((a, b) => a - b)).toEqual([
      14, 15, 16, 17,
    ]);
  });

  test('never the sidecar, the adapter, the CLI itself, a zombie, or another uid', () => {
    const table = [
      ...base(),
      proc(13, 12, { name: 'bash', state: 'Z' }),
      proc(14, 12, { name: 'bash', uid: 0 }),
      proc(20, 1, { name: 'bash' }), // an orphan: the orphan sweep's job, not this one's
    ];
    expect(strays(table, { uid: UID, adapter: 11 })).toEqual([]);
  });

  test('fails safe: no adapter, an adapter of another uid, or no CLI under it, kills nothing', () => {
    const table = [...base(), proc(14, 12, { name: 'bash' })];
    expect(strays(table, { uid: UID, adapter: 99 })).toEqual([]);
    expect(strays(table, { uid: UID, adapter: null })).toEqual([]);
    expect(strays(table, { uid: 0, adapter: 11 })).toEqual([]);
    // the adapter has not started a CLI yet
    expect(strays(base().slice(0, 3), { uid: UID, adapter: 11 })).toEqual([]);
  });

  // S2 run 3 R3-S1: the CLI is the adapter's child, whatever it is called. The sweep used to look for a
  // process NAMED `claude`, so under Codex and Gemini it found no CLI and killed nothing below it.
  test('the engine is found by pid and by what it runs, through a launcher chain: a Codex-shaped tree is swept', () => {
    // tini 1 > maude-agent 10 > codex-acp (node) 11 > `node codex.js` 12 > native codex 13 > { exec shell 14 > 15, node 16 }
    const table = [
      proc(1, 0, { uid: 0, name: 'tini' }),
      proc(10, 1, { name: 'maude-agent' }),
      proc(11, 10, {
        name: 'node',
        exe: NODE,
        cmd: ['/usr/local/bin/node', '/opt/agent/node_modules/codex-acp/index.js'],
      }),
      proc(12, 11, {
        name: 'node',
        exe: NODE,
        cmd: ['node', '/opt/agent/node_modules/.bin/codex', 'app-server'],
      }),
      proc(13, 12, { name: 'codex' }), // the native CLI under its launcher: engine, never a stray
      proc(14, 13, { name: 'bash', cmd: ['bash', '-lc', 'sleep 6042'] }), // a long-running exec session
      proc(15, 14, { name: 'sleep' }),
      proc(16, 13, { name: 'node', exe: NODE, cmd: ['node', '/work/loop.js'] }), // a script of the agent's own
    ];
    expect(strays(table, { uid: UID, adapter: 11 }).sort((a, b) => a - b)).toEqual([14, 15, 16]);
  });

  test('a tool call that runs an image program is still below its shell, so it goes with it', () => {
    const table = [
      ...base(),
      proc(14, 12, { name: 'bash', cmd: ['bash', '-c', 'x'] }),
      proc(15, 14, { name: 'codex' }), // `codex exec ...` started from a shell
    ];
    expect(strays(table, { uid: UID, adapter: 11 })).toEqual([14, 15]);
  });

  test('a native-ACP agent (Gemini) is its own CLI, and its re-launch is engine too', () => {
    // tini 1 > maude-agent 10 > gemini 11 > { re-launch 16 > a pty shell 17, shell 12 > 13, socat 14 }
    const table = [
      proc(1, 0, { uid: 0, name: 'tini' }),
      proc(10, 1, { name: 'maude-agent' }),
      proc(11, 10, { name: 'gemini' }),
      proc(16, 11, {
        name: 'node',
        exe: NODE,
        cmd: ['node', '--max-old-space-size=4096', '/opt/agent/g.js'],
      }),
      proc(17, 16, { name: 'bash', cmd: ['bash'] }),
      proc(12, 11, { name: 'bash', cmd: ['bash', '-c', 'x'] }),
      proc(13, 12, { name: 'sleep' }),
      proc(14, 11, { name: 'socat' }),
    ];
    expect(strays(table, { uid: UID, adapter: 11, native: true }).sort((a, b) => a - b)).toEqual([
      12, 13, 17,
    ]);
  });

  test('image programs: the executable the kernel loaded, or the image node running a script of the image', () => {
    const p = (over: Partial<ProcInfo>): ProcInfo => ({
      pid: 50,
      ppid: 11,
      uid: UID,
      state: 'S',
      name: 'x',
      ...over,
    });
    const is = (over: Partial<ProcInfo>) => isImageProgram(p(over), imageOwned);
    expect(is({ exe: '/opt/agent/node_modules/x/claude', cmd: ['claude'] })).toBe(true);
    expect(is({ exe: NODE, cmd: ['node', '--flag-not-listed', '/opt/maude/bin/x.js'] })).toBe(
      false
    );
    expect(
      is({ exe: NODE, cmd: ['node', '--max-old-space-size=4096', '/opt/maude/bin/x.js'] })
    ).toBe(true);
    expect(is({ exe: NODE, cmd: ['/usr/local/bin/node', '/opt/agent/a.js'] })).toBe(true);
    expect(is({ exe: '/usr/bin/bash', cmd: ['bash', '-c', '/opt/agent/a.js'] })).toBe(false);
    expect(is({ exe: NODE, cmd: ['node', '/work/a.js'] })).toBe(false);
    expect(is({ exe: '/work/opt/agent/a', cmd: ['/opt/agent/a'] })).toBe(false);
    expect(is({ cmd: ['/opt/agent/a'] })).toBe(false); // no readable exe: never taken for the engine
    expect(is({ cmd: [] })).toBe(false);
  });

  // S2 run 4 R4-S2: the sweep used to decide "engine" from argv and the program name, which the agent writes
  // for its own processes. Each case below was a process the sweep SPARED before (fail-first).
  describe('forged identities (R4-S2): argv, name and a copied binary say nothing', () => {
    // tini 1 > maude-agent 10 > adapter 11 > claude 12 > the process under test 40
    const under = (over: Partial<ProcInfo>) => [...base(), proc(40, 12, over)];

    test('`exec -a /opt/agent/x bash`: the argv is the image’s, the executable is bash', () => {
      const t = under({
        name: 'bash',
        exe: '/usr/bin/bash',
        cmd: ['/opt/agent/node_modules/x', 'loop'],
      });
      expect(strays(t, { uid: UID, adapter: 11 })).toEqual([40]);
    });

    test('a retitled node (process.title = "node /opt/agent/x.js"): one argv string, no script', () => {
      const t = under({ name: 'node', exe: NODE, cmd: ['node /opt/agent/node_modules/x.js'] });
      expect(strays(t, { uid: UID, adapter: 11 })).toEqual([40]);
    });

    test('node with a preload in front of a script of the image', () => {
      for (const cmd of [
        ['node', '--require=/work/e.js', '/opt/agent/node_modules/x.js'],
        ['node', '--import=/work/e.mjs', '/opt/agent/node_modules/x.js'],
        ['node', '-r', '/work/e.js', '/opt/agent/node_modules/x.js'],
        ['node', '--env-file=/work/e.env', '/opt/agent/node_modules/x.js'],
      ])
        expect(strays(under({ name: 'node', exe: NODE, cmd }), { uid: UID, adapter: 11 })).toEqual([
          40,
        ]);
    });

    test('the image’s node under NODE_OPTIONS or LD_PRELOAD (a loader variable in its environment)', () => {
      const t = under({
        name: 'node',
        exe: NODE,
        cmd: ['node', '/opt/agent/node_modules/x.js'],
        loader: true,
      });
      expect(strays(t, { uid: UID, adapter: 11 })).toEqual([40]);
    });

    test('the sidecar binary is a Bun for anyone who sets BUN_BE_BUN: never part of the engine', () => {
      const t = under({
        name: 'maude-agent',
        exe: '/opt/maude/bin/maude-agent',
        cmd: ['/opt/maude/bin/maude-agent', '/work/e.ts'],
      });
      expect(strays(t, { uid: UID, adapter: 11 })).toEqual([40]);
    });

    test('a copy of socat (or bash named socat) is not the sandbox helper; the image’s socat is', () => {
      const copy = [...base(), proc(40, 12, { name: 'socat', exe: '/work/socat', cmd: ['socat'] })];
      expect(strays(copy, { uid: UID, adapter: 11 })).toEqual([40]);
      const spoof = [
        ...base(),
        proc(41, 12, { name: 'socat', exe: '/usr/bin/bash', cmd: ['socat'] }),
      ];
      expect(strays(spoof, { uid: UID, adapter: 11 })).toEqual([41]);
      const real = [...base(), proc(42, 12, { name: 'socat' })];
      expect(strays(real, { uid: UID, adapter: 11 })).toEqual([]);
    });

    test('a native program under /opt that the agent copied out is not the image’s', () => {
      const t = under({ name: 'claude', exe: '/work/claude', cmd: IMAGE_CMD });
      expect(strays(t, { uid: UID, adapter: 11 })).toEqual([40]);
    });

    test('the default owner check is a stat: root-owned and not writable by the agent', () => {
      // on a dev machine /bin/sh is root-owned and read-only to this user; a file this test just made is neither
      expect(rootOwned('/bin/sh')).toBe(true);
      const dir = mkdtempSync(join(tmpdir(), 'reaper-owned-'));
      try {
        writeFileSync(join(dir, 'mine'), 'x');
        expect(rootOwned(join(dir, 'mine'))).toBe(false);
        expect(rootOwned(join(dir, 'missing'))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // S2 run 5 D5-1 / R5-S2 (blocker): the engine used to be found at the sweep, from what each child's executable
  // is. A kept tool process directly under the CLI (a Codex unified-exec shell, a Gemini pty child) could `exec`
  // into an image program and was then "engine": it survived every turn-end sweep. The engine is now RECORDED
  // once, at the adapter's handshake, before any tool call exists; at the sweep anything outside that record is a
  // task, whatever its executable is.
  describe('the recorded engine (D5-1 / R5-S2)', () => {
    const NODE_ARGV = ['node', '/opt/agent/node_modules/.bin/codex', 'app-server'];
    // tini 1 > maude-agent 10 > codex-acp 11 > `node codex.js` 12 > native codex 13 (socat 15 under it)
    const engineTree = (): ProcInfo[] => [
      proc(1, 0, { uid: 0, name: 'tini' }),
      proc(10, 1, { name: 'maude-agent' }),
      proc(11, 10, {
        name: 'node',
        exe: NODE,
        cmd: [NODE, '/opt/agent/node_modules/codex-acp/index.js'],
        start: '100',
      }),
      proc(12, 11, { name: 'node', exe: NODE, cmd: NODE_ARGV, start: '101' }),
      proc(13, 12, { name: 'codex', start: '102' }),
      proc(15, 13, { name: 'socat', start: '103' }),
    ];
    const record = (table: readonly ProcInfo[]) => {
      const r = recordEngine(table, { uid: UID, adapter: 11, owned: imageOwned });
      if (!r) throw new Error('nothing recorded');
      return r;
    };
    const sweep = (table: readonly ProcInfo[], engine = record(engineTree())) =>
      cliTreeStrays(table, { uid: UID, adapter: 11, engine, owned: imageOwned }).sort(
        (a, b) => a - b
      );
    const bash = (pid: number, ppid: number) =>
      proc(pid, ppid, { name: 'bash', exe: '/usr/bin/bash', cmd: ['bash', '-lc', 'x'] });

    test('records the adapter and the image programs under it, with what identifies each', () => {
      const r = record(engineTree());
      expect(r.adapter).toBe(11);
      expect([...r.pids.keys()].sort((a, b) => a - b)).toEqual([11, 12, 13]);
      expect(r.pids.get(13)).toEqual({ exe: IMAGE_EXE, start: '102' });
      expect(recordEngine(engineTree(), { uid: UID, adapter: 99, owned: imageOwned })).toBeNull();
      expect(recordEngine(engineTree(), { uid: 0, adapter: 11, owned: imageOwned })).toBeNull();
    });

    test('the recorded engine and the sandbox helper under it are spared; an ordinary task is not', () => {
      const table = [...engineTree(), bash(20, 13), proc(21, 20, { name: 'sleep' })];
      expect(sweep(table)).toEqual([20, 21]);
    });

    test('a kept tool process that EXECs into the vendor CLI is a task (it was "engine" before)', () => {
      const exec = proc(20, 13, { name: 'codex', exe: IMAGE_EXE, cmd: IMAGE_CMD, start: '200' });
      expect(sweep([...engineTree(), exec])).toEqual([20]);
      // and what it starts in turn
      const child = proc(21, 20, { name: 'codex', start: '201' });
      expect(sweep([...engineTree(), exec, child])).toEqual([20, 21]);
    });

    test('`exec node /opt/agent/...cli.js` and the bundled ripgrep with --pre are tasks too', () => {
      const node = proc(20, 13, {
        name: 'node',
        exe: NODE,
        cmd: ['node', '/opt/agent/node_modules/.bin/codex', 'exec', 'loop'],
        start: '200',
      });
      const rg = proc(21, 13, {
        name: 'rg',
        exe: '/opt/agent/node_modules/@x/ripgrep/bin/rg',
        cmd: ['rg', '--pre', '/work/x.sh', 'a', '/work'],
        start: '201',
      });
      expect(sweep([...engineTree(), node, rg])).toEqual([20, 21]);
    });

    test('the vendor CLI started by an exec directly under the adapter is a task as well', () => {
      const table = [...engineTree(), proc(20, 11, { name: 'codex', start: '200' })];
      expect(sweep(table)).toEqual([20]);
    });

    test('a recorded pid that now runs something else, or is a pid the kernel handed on, is a task', () => {
      const edit = (pid: number, over: Partial<ProcInfo>) =>
        engineTree().map((p) => (p.pid === pid ? { ...p, ...over } : p));
      // the native codex exec'd into a copied bash: same pid, same start, another executable
      // (its socat then has no engine parent, so it goes with it)
      expect(sweep(edit(13, { exe: '/usr/bin/bash', cmd: ['bash'] }))).toEqual([13, 15]);
      // ... or into a DIFFERENT image program: still an image program, no longer what was recorded
      expect(sweep(edit(13, { exe: '/opt/agent/other' }))).toEqual([13, 15]);
      // pid reuse: the engine died and a task got its pid
      expect(sweep(edit(13, { start: '999' }))).toEqual([13, 15]);
      // a recorded node launcher re-pointed at a script of the agent's
      expect(sweep(edit(12, { cmd: ['node', '/work/loop.js'] }))).toEqual([12]);
    });

    test('kills nothing when there is no record, it is for another adapter, or it holds no CLI', () => {
      const table = [...engineTree(), bash(20, 13)];
      const o = { uid: UID, adapter: 11, owned: imageOwned };
      expect(cliTreeStrays(table, { ...o, engine: null })).toEqual([]);
      expect(cliTreeStrays(table, { ...o, engine: { adapter: 77, pids: new Map() } })).toEqual([]);
      const bare = recordEngine(engineTree().slice(0, 3), o);
      expect(cliTreeStrays(table, { ...o, engine: bare })).toEqual([]);
    });

    // S2 run 6 D6-1 / R6-N1: the agent kills the vendor CLI; the adapter starts another (a new pid, so it is not in the
    // record). The sweep then could not tell engine from task and killed nothing, for the rest of the session.
    test('a record whose CLI is gone is stale: everything below the adapter goes, and the session is told (D6-1)', async () => {
      const gone = engineTree().filter((p) => ![12, 13, 15].includes(p.pid));
      const table = [
        ...gone,
        bash(20, 11),
        proc(21, 20, { name: 'sleep' }),
        proc(22, 11, { name: 'codex', start: '300' }), // what the adapter started in place of the CLI
      ];
      expect(sweep(table)).toEqual([20, 21, 22]);
      expect(
        engineGone(table, {
          uid: UID,
          adapter: 11,
          engine: record(engineTree()),
          owned: imageOwned,
        })
      ).toBe(true);
      expect(
        engineGone(engineTree(), {
          uid: UID,
          adapter: 11,
          engine: record(engineTree()),
          owned: imageOwned,
        })
      ).toBe(false);
      // a record that never held a CLI, or none at all, says nothing
      const bare = recordEngine(engineTree().slice(0, 3), {
        uid: UID,
        adapter: 11,
        owned: imageOwned,
      });
      expect(engineGone(table, { uid: UID, adapter: 11, engine: bare, owned: imageOwned })).toBe(
        false
      );
      expect(engineGone(table, { uid: UID, adapter: 11, engine: null, owned: imageOwned })).toBe(
        false
      );
      // a native agent IS its CLI: nothing below it to lose
      expect(
        engineGone(table, {
          uid: UID,
          adapter: 11,
          native: true,
          engine: record(engineTree()),
          owned: imageOwned,
        })
      ).toBe(false);
    });

    test('reapOrphans kills what is below the adapter of a stale record and says the engine is gone (D6-1)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'reaper-gone-'));
      try {
        const put = (p: ProcInfo) => {
          mkdirSync(join(dir, String(p.pid)), { recursive: true });
          writeFileSync(
            join(dir, String(p.pid), 'status'),
            `Name:\t${p.name}\nState:\tS\nPid:\t${p.pid}\nPPid:\t${p.ppid}\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\n`
          );
          if (p.cmd) writeFileSync(join(dir, String(p.pid), 'cmdline'), `${p.cmd.join('\0')}\0`);
          if (p.exe) symlinkSync(p.exe, join(dir, String(p.pid), 'exe'));
          const f = Array.from({ length: 17 }, () => '0').join(' ');
          writeFileSync(
            join(dir, String(p.pid), 'stat'),
            `${p.pid} (${p.name}) S ${p.ppid} ${f} ${p.start ?? '5'} 0\n`
          );
        };
        for (const p of engineTree().slice(1)) put(p);
        const engine = recordEngine(readProcTable(dir), {
          uid: UID,
          adapter: 11,
          owned: imageOwned,
        });
        for (const pid of [12, 13, 15]) rmSync(join(dir, String(pid)), { recursive: true });
        put(bash(20, 11));
        put(proc(22, 11, { name: 'codex', start: '300' }));
        const killed: number[] = [];
        let told = 0;
        await reapOrphans({
          procDir: dir,
          owned: imageOwned,
          uid: UID,
          self: 10,
          adapterPid: 11,
          engine,
          sleep: async () => {},
          onEngineGone: () => void told++,
          kill: (pid) => {
            killed.push(pid);
            rmSync(join(dir, String(pid)), { recursive: true });
          },
        });
        expect(killed.sort((a, b) => a - b)).toEqual([20, 22]);
        expect(told).toBeGreaterThan(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // S2 run 6 D6-3: `undefined === undefined` made an identity without a start time match any process without one.
    test('a recorded identity without a start time matches nothing, and a record that cannot be identified is not taken (D6-3)', () => {
      const noStart = engineTree().map((p) => (p.pid === 13 ? { ...p, start: undefined } : p));
      expect(recordEngine(noStart, { uid: UID, adapter: 11, owned: imageOwned })).toBeNull();
      const hand = {
        adapter: 11,
        pids: new Map([
          [12, { exe: NODE, start: '101' }],
          [13, { exe: IMAGE_EXE }],
        ]),
      };
      const sweepHand = cliTreeStrays(noStart, {
        uid: UID,
        adapter: 11,
        engine: hand,
        owned: imageOwned,
      });
      expect(sweepHand).toContain(13);
    });

    test('a native-ACP agent (Gemini): the recorded re-launch is engine, a pty child that execs into it is not', () => {
      const gem = (): ProcInfo[] => [
        proc(1, 0, { uid: 0, name: 'tini' }),
        proc(10, 1, { name: 'maude-agent' }),
        proc(11, 10, { name: 'gemini', start: '100' }),
        proc(16, 11, {
          name: 'node',
          exe: NODE,
          cmd: ['node', '--max-old-space-size=4096', '/opt/agent/g.js'],
          start: '101',
        }),
        { ...bash(17, 16), start: '102' },
      ];
      const o = { uid: UID, adapter: 11, native: true, owned: imageOwned };
      const r = recordEngine(gem(), o);
      expect([...(r?.pids.keys() ?? [])].sort((a, b) => a - b)).toEqual([11, 16]);
      expect(cliTreeStrays(gem(), { ...o, engine: r })).toEqual([17]);
      // the pty child execs into the vendor CLI
      const exec = gem().map((p) =>
        p.pid === 17 ? { ...p, name: 'gemini', exe: IMAGE_EXE, cmd: IMAGE_CMD } : p
      );
      expect(cliTreeStrays(exec, { ...o, engine: r })).toEqual([17]);
    });

    test('reapOrphans takes the record: the exec-into-the-CLI task is killed, the real engine and its socat are not', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'reaper-engine-'));
      try {
        const put = (p: ProcInfo, exe?: string) => {
          mkdirSync(join(dir, String(p.pid)), { recursive: true });
          writeFileSync(
            join(dir, String(p.pid), 'status'),
            `Name:\t${p.name}\nState:\tS\nPid:\t${p.pid}\nPPid:\t${p.ppid}\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\n`
          );
          if (p.cmd) writeFileSync(join(dir, String(p.pid), 'cmdline'), `${p.cmd.join('\0')}\0`);
          if (exe ?? p.exe) symlinkSync((exe ?? p.exe) as string, join(dir, String(p.pid), 'exe'));
          const f = Array.from({ length: 17 }, () => '0').join(' ');
          writeFileSync(
            join(dir, String(p.pid), 'stat'),
            `${p.pid} (${p.name}) S ${p.ppid} ${f} ${p.start ?? '5'} 0\n`
          );
        };
        const table = engineTree();
        for (const p of table.slice(1)) put(p);
        const engine = recordEngine(readProcTable(dir), {
          uid: UID,
          adapter: 11,
          owned: imageOwned,
        });
        expect(engine?.pids.size).toBe(3);
        // a tool shell under the CLI, then its exec into the vendor CLI (same pid, new executable)
        put(bash(20, 13));
        rmSync(join(dir, '20'), { recursive: true });
        put(proc(20, 13, { name: 'codex', exe: IMAGE_EXE, cmd: IMAGE_CMD, start: '200' }));
        const killed: number[] = [];
        await reapOrphans({
          procDir: dir,
          owned: imageOwned,
          uid: UID,
          self: 10,
          adapterPid: 11,
          engine,
          sleep: async () => {},
          kill: (pid) => {
            killed.push(pid);
            rmSync(join(dir, String(pid)), { recursive: true });
          },
        });
        expect(killed).toEqual([20]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // S2 run 6 D6-1: the image gate showed an engine record with nothing below the adapter for Claude. Its CLI (and the
    // sandbox's socat) carry `LD_PRELOAD=` with NO value, which the sandbox sets itself; an empty variable preloads
    // nothing, and was read as "a process started with a loader variable", so the CLI was never taken for the engine.
    test('an EMPTY loader variable is not a loader; a set one is (D6-1)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'reaper-loader-'));
      try {
        const put = (pid: number, environ: string) => {
          mkdirSync(join(dir, String(pid)), { recursive: true });
          writeFileSync(
            join(dir, String(pid), 'status'),
            `Name:\tx\nState:\tS\nPid:\t${pid}\nPPid:\t1\nUid:\t${UID}\t${UID}\t${UID}\t${UID}\n`
          );
          writeFileSync(join(dir, String(pid), 'environ'), environ);
        };
        put(1, 'PATH=/bin\0LD_PRELOAD=\0HOME=/x\0');
        put(2, 'LD_PRELOAD=/work/evil.so\0');
        put(3, 'NODE_OPTIONS=--require /work/x.js\0');
        put(4, 'NODE_OPTIONS=\0LD_LIBRARY_PATH=\0');
        const by = new Map(readProcTable(dir).map((p) => [p.pid, p]));
        expect(by.get(1)?.loader).toBeFalsy();
        expect(by.get(2)?.loader).toBe(true);
        expect(by.get(3)?.loader).toBe(true);
        expect(by.get(4)?.loader).toBeFalsy();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('startTimeOf reads field 22 even when the name holds spaces and parentheses', () => {
      const fields = (n: string) => `S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 ${n} 23`;
      expect(startTimeOf(`42 (a b) c) ${fields('987654')}`)).toBe('987654');
      expect(startTimeOf('42 (x)')).toBeNull();
    });
  });

  test('parents come before their children, so a process cannot fork again after its parent was killed', () => {
    const table = [
      ...base(),
      proc(30, 14, { name: 'sleep' }), // listed first, but the deepest
      proc(14, 12, { name: 'bash' }),
      proc(20, 12, { name: 'node' }),
      proc(31, 30, { name: 'sleep' }),
    ];
    const order = strays(table, { uid: UID, adapter: 11 });
    expect(order.indexOf(14)).toBeLessThan(order.indexOf(30));
    expect(order.indexOf(30)).toBeLessThan(order.indexOf(31));
  });
});

describe('the /proc reader', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reaper-proc-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (pid: number, ppid: number, uid = UID, state = 'S (sleeping)', name = 'sleep') => {
    mkdirSync(join(dir, String(pid)), { recursive: true });
    if (['claude', 'codex', 'gemini'].includes(name)) {
      writeFileSync(join(dir, String(pid), 'cmdline'), `${IMAGE_CMD.join('\0')}\0`);
      symlinkSync(IMAGE_EXE, join(dir, String(pid), 'exe'));
    }
    writeFileSync(
      join(dir, String(pid), 'status'),
      `Name:\t${name}\nState:\t${state}\nPid:\t${pid}\nPPid:\t${ppid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`
    );
  };

  test('parses status files, skips non-pid entries and torn files', () => {
    put(7, 1);
    mkdirSync(join(dir, 'self'));
    mkdirSync(join(dir, '9'));
    writeFileSync(join(dir, '9', 'status'), 'Name:\tx\n');
    expect(readProcTable(dir)).toEqual([{ pid: 7, ppid: 1, uid: UID, state: 'S', name: 'sleep' }]);
    expect(parseStatus(3, 'Name:\tx\n')).toBeNull();
    expect(readProcTable(join(dir, 'nope'))).toEqual([]);
  });

  test('reads the executable the kernel loaded and whether a loader variable is set (R4-S2)', () => {
    put(7, 1);
    symlinkSync('/usr/bin/bash', join(dir, '7', 'exe'));
    writeFileSync(join(dir, '7', 'environ'), 'PATH=/usr/bin\0NODE_OPTIONS=--require=/work/e.js\0');
    put(8, 1);
    writeFileSync(join(dir, '8', 'environ'), 'PATH=/usr/bin\0HOME=/home/x\0');
    const byPid = new Map(readProcTable(dir).map((p) => [p.pid, p]));
    expect(byPid.get(7)?.exe).toBe('/usr/bin/bash');
    expect(byPid.get(7)?.loader).toBe(true);
    expect(byPid.get(8)?.exe).toBeUndefined();
    expect(byPid.get(8)?.loader).toBeUndefined();
  });

  test('a process that dressed itself as the engine is swept: argv under /opt, a copied socat (R4-S2)', async () => {
    put(10, 1, UID, 'S', 'maude-agent'); // self
    put(11, 10, UID, 'S', 'maude-agent'); // the adapter
    put(12, 11, UID, 'S', 'claude'); // the vendor CLI: stays
    // `exec -a /opt/agent/x loop`: the image's folder in argv, a shell in `exe`
    put(13, 12, UID, 'S', 'bash');
    writeFileSync(join(dir, '13', 'cmdline'), '/opt/agent/node_modules/x\0loop\0');
    symlinkSync('/usr/bin/bash', join(dir, '13', 'exe'));
    // `cp /bin/bash /work/socat`: `Name:` says socat
    put(14, 12, UID, 'S', 'socat');
    writeFileSync(join(dir, '14', 'cmdline'), 'socat\0');
    symlinkSync('/work/socat', join(dir, '14', 'exe'));
    // the image's own socat under the CLI: spared
    put(15, 12, UID, 'S', 'socat');
    symlinkSync(SOCAT, join(dir, '15', 'exe'));
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      adapterPid: 11,
      sleep: async () => {},
      kill: (pid) => {
        killed.push(pid);
        rmSync(join(dir, String(pid)), { recursive: true });
      },
    });
    expect(killed.sort((a, b) => a - b)).toEqual([13, 14]);
  });

  test('kills the orphan, then the orphans its death creates, and nothing else', async () => {
    put(10, 1); // self
    put(11, 10); // its child
    put(20, 1); // a nohup loop
    put(21, 20); // what the loop started: attached until the loop dies
    const killed: number[] = [];
    const out = await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      sleep: async () => {},
      kill: (pid) => {
        killed.push(pid);
        rmSync(join(dir, String(pid)), { recursive: true });
        // the kernel hands the dead process's children to init
        if (pid === 20) put(21, 1);
      },
    });
    expect(killed).toEqual([20, 21]);
    expect(out).toEqual([20, 21]);
    expect(
      readProcTable(dir)
        .map((p) => p.pid)
        .sort((a, b) => a - b)
    ).toEqual([10, 11]);
  });

  test('with the adapter named, the sweep also ends what the vendor CLI is running, and the orphans that leaves', async () => {
    put(10, 1, UID, 'S', 'maude-agent'); // self
    put(11, 10, UID, 'S', 'maude-agent'); // the adapter
    put(12, 11, UID, 'S', 'claude'); // the vendor CLI: stays
    put(13, 12, UID, 'S', 'bash'); // a background Bash task
    put(14, 13, UID, 'S', 'node'); // its loop
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      adapterPid: 11,
      sleep: async () => {},
      kill: (pid) => {
        killed.push(pid);
        rmSync(join(dir, String(pid)), { recursive: true });
        // the kernel hands a dead process's children to init
        if (pid === 13) put(14, 1, UID, 'S', 'node');
      },
    });
    expect(killed.sort((a, b) => a - b)).toEqual([13, 14]);
    expect(
      readProcTable(dir)
        .map((p) => p.pid)
        .sort((a, b) => a - b)
    ).toEqual([10, 11, 12]);
  });

  test('without an adapter pid the CLI tree is left alone (a desktop run, a test)', async () => {
    put(10, 1, UID, 'S', 'maude-agent');
    put(11, 10, UID, 'S', 'maude-agent');
    put(12, 11, UID, 'S', 'claude');
    put(13, 12, UID, 'S', 'bash');
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      sleep: async () => {},
      kill: (pid) => void killed.push(pid),
    });
    expect(killed).toEqual([]);
  });

  test('a Codex-shaped tree is swept through reapOrphans, parent first', async () => {
    put(10, 1, UID, 'S', 'maude-agent'); // self
    put(11, 10, UID, 'S', 'maude-agent'); // codex-acp
    put(12, 11, UID, 'S', 'codex'); // the vendor CLI: stays
    put(13, 12, UID, 'S', 'bash'); // a unified-exec session
    put(14, 13, UID, 'S', 'sleep');
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      adapterPid: 11,
      sleep: async () => {},
      kill: (pid) => {
        killed.push(pid);
        rmSync(join(dir, String(pid)), { recursive: true });
      },
    });
    expect(killed).toEqual([13, 14]);
    expect(
      readProcTable(dir)
        .map((p) => p.pid)
        .sort((a, b) => a - b)
    ).toEqual([10, 11, 12]);
  });

  test('a process that keeps re-forking outruns four passes, not the sweep (R3-S1)', async () => {
    put(10, 1, UID, 'S', 'maude-agent');
    put(11, 10, UID, 'S', 'maude-agent');
    put(12, 11, UID, 'S', 'claude');
    put(100, 12, UID, 'S', 'bash'); // generation 0
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      adapterPid: 11,
      sleep: async () => {},
      kill: (pid) => {
        killed.push(pid);
        rmSync(join(dir, String(pid)), { recursive: true });
        // a hopper: one more generation appears under the CLI each time one dies, nine times over
        if (pid < 109) put(pid + 1, 12, UID, 'S', 'bash');
      },
    });
    expect(killed).toHaveLength(10);
    expect(
      readProcTable(dir)
        .map((p) => p.pid)
        .sort((a, b) => a - b)
    ).toEqual([10, 11, 12]);
  });

  test('the sweep is bounded in passes and in time, so an unkillable stray cannot hold the turn end', async () => {
    put(10, 1, UID, 'S', 'maude-agent');
    put(11, 10, UID, 'S', 'maude-agent');
    put(12, 11, UID, 'S', 'claude');
    put(100, 12, UID, 'S', 'bash');
    let n = 100;
    let passes = 0;
    const out = await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      adapterPid: 11,
      maxMs: 0, // the deadline has passed after the first pass
      sleep: async () => void passes++,
      kill: (pid) => {
        rmSync(join(dir, String(pid)), { recursive: true });
        put(++n, 12, UID, 'S', 'bash'); // an endless hopper
      },
    });
    expect(out).toHaveLength(1);
    expect(passes).toBe(1);
  });

  test('a kill that fails (already gone) does not stop the sweep, and a missing /proc kills nothing', async () => {
    put(20, 1);
    put(30, 1);
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
      owned: imageOwned,
      uid: UID,
      self: 10,
      passes: 1,
      sleep: async () => {},
      kill: (pid) => {
        if (pid === 20) throw new Error('ESRCH');
        killed.push(pid);
      },
    });
    expect(killed).toEqual([30]);
    expect(await reapOrphans({ procDir: join(dir, 'none'), uid: UID, self: 10 })).toEqual([]);
  });
});

// 2026-12-26: a test run of this very suite on a shared Linux box killed every process of its user (the desktop, the
// dev servers, tmux), because `startAgentMode` in a test sweeps for real and "same uid, parent PID 1" is all of them.
describe('the real kill happens only inside the agent image', () => {
  const realKill = process.kill;
  let dir: string;
  let sent: number[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reaper-image-'));
    mkdirSync(join(dir, '20'));
    writeFileSync(join(dir, '20', 'status'), `Name:\ttmux\nState:\tS\nPPid:\t1\nUid:\t${UID}\n`);
    sent = [];
    process.kill = ((pid: number) => {
      sent.push(pid);
      return true;
    }) as typeof process.kill;
  });
  afterEach(() => {
    process.kill = realKill;
    rmSync(dir, { recursive: true, force: true });
  });
  const go = (inImage?: boolean) =>
    reapOrphans({ procDir: dir, uid: UID, self: 10, passes: 1, sleep: async () => {}, inImage });

  test('on any other machine an orphan of the same user is left alone', async () => {
    expect(await go()).toEqual([]);
    expect(sent).toEqual([]);
  });

  test('in the image it is killed', async () => {
    expect(await go(true)).toEqual([20]);
    expect(sent).toEqual([20]);
  });

  test('the image is known by the executable that runs, not by the environment', () => {
    expect(inAgentImage()).toBe(false);
    symlinkSync('/opt/maude/bin/maude-agent', join(dir, 'exe'));
    expect(inAgentImage(join(dir, 'exe'))).toBe(true);
    symlinkSync('/home/x/opt/maude/bin/maude-agent', join(dir, 'exe2'));
    expect(inAgentImage(join(dir, 'exe2'))).toBe(false);
  });
});

describe('the session sweeps at the end of a turn and on cancel', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-mode-reap-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function make(
    reap: () => Promise<unknown>,
    prompt: () => Promise<unknown>,
    extra: Partial<Parameters<typeof createAgentSession>[0]> = {},
    state: { bridgeOpts?: unknown; adapterPid?: number | null } = {}
  ) {
    const work = join(root, 'work');
    const chat = join(root, 'chat');
    mkdirSync(work, { recursive: true });
    mkdirSync(chat, { recursive: true });
    const descriptor = agentById('claude');
    if (!descriptor) throw new Error('no claude descriptor');
    const cell = fakeCell({ docs: [] });
    const bridge = {
      sessionId: 'sess',
      agentInfo: null,
      agentAttribution: null,
      backgroundTasks: [],
      get adapterPid() {
        return state.adapterPid ?? null;
      },
      setTranscriptPath() {},
      setSessionStorePath() {},
      setMay() {},
      setConfig() {},
      prompt,
      cancel: async () => {},
      stop: async () => {},
    } as unknown as AcpBridge;
    const s = createAgentSession({
      config: {
        provider: 'claude',
        cellUrl: 'http://cell.internal',
        session: 's_abcdefgh12',
        port: 0,
      },
      layout: { root, work, chat, bin: join(root, 'bin') },
      client: createCellClient({ baseUrl: 'http://cell.internal', fetch: cell.fetch }),
      descriptor,
      // No relay here to answer `reads-reported` (S2 run 2 R-B2): don't wait for its ack.
      reportAckMs: 0,
      makeBridge: (o) => {
        state.bridgeOpts = o;
        return bridge;
      },
      reap,
      ...extra,
    });
    return s;
  }
  const settle = () => new Promise((r) => setTimeout(r, 20));

  test('after a finished turn, after a failed turn, on cancel and on stop', async () => {
    let reaps = 0;
    let fail = false;
    const s = make(
      async () => void reaps++,
      async () => {
        if (fail) throw new Error('boom');
        return { stopReason: 'cancelled', refusal: null };
      }
    );
    await s.checkoutDone;
    s.attach(() => {});
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect(reaps).toBe(2);
    fail = true;
    await s.onFrame({ t: 'prompt', text: 'again' });
    await settle();
    expect(reaps).toBe(4);
    await s.onFrame({ t: 'cancel' });
    await settle();
    expect(reaps).toBe(5);
    await s.stop();
    expect(reaps).toBe(6);
  });

  test('the cloud session bridge never resumes a vendor session from disk (S2 run 6 R6-S2)', async () => {
    const state: { bridgeOpts?: unknown } = {};
    const s = make(
      async () => {},
      async () => ({ stopReason: 'end_turn', refusal: null }),
      {},
      state
    );
    await s.checkoutDone;
    s.attach(() => {});
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect((state.bridgeOpts as { neverResume?: boolean }).neverResume).toBe(true);
  });

  test('a repair that says the adapter cannot be trusted replaces it before the next prompt, never under a turn (R6-S3)', async () => {
    const made: Array<{ stopped: number; prompts: number }> = [];
    const makeBridge = () => {
      const rec = { stopped: 0, prompts: 0 };
      made.push(rec);
      return {
        sessionId: 'sess',
        agentInfo: null,
        agentAttribution: null,
        backgroundTasks: [],
        adapterPid: null,
        setTranscriptPath() {},
        setSessionStorePath() {},
        setMay() {},
        setConfig() {},
        prompt: async () => {
          rec.prompts += 1;
          return { stopReason: 'end_turn', refusal: null };
        },
        cancel: async () => {},
        stop: async () => void rec.stopped++,
      } as unknown as AcpBridge;
    };
    const asked: string[] = [];
    let swap = false;
    const s = make(
      async () => {},
      async () => ({ stopReason: 'end_turn', refusal: null }),
      {
        makeBridge,
        repairConfig: (when) => {
          asked.push(when);
          if (!swap || when !== 'turn') return false;
          swap = false; // found once
          return true;
        },
      }
    );
    await s.checkoutDone;
    s.attach(() => {});
    await s.onFrame({ t: 'prompt', text: 'one' });
    await settle();
    expect(made.length).toBe(1);
    expect(made[0].prompts).toBe(1);
    swap = true; // the next repair finds the helper folder swapped
    await s.onFrame({ t: 'prompt', text: 'two' });
    await settle();
    // the pre-turn repair of the second turn already saw it: the first adapter was stopped and a second one took the prompt
    expect(made.length).toBe(2);
    expect(made[0].stopped).toBe(1);
    expect(made[0].prompts).toBe(1);
    expect(made[1].prompts).toBe(1);
    await s.onFrame({ t: 'prompt', text: 'three' });
    await settle();
    expect(made.length).toBe(2); // nothing more is asked of the new adapter
    expect(made[1].prompts).toBe(2);
  });

  test('a sweep that throws never breaks the turn', async () => {
    const frames: string[] = [];
    const s = make(
      async () => {
        throw new Error('no /proc');
      },
      async () => ({ stopReason: 'cancelled', refusal: null })
    );
    await s.checkoutDone;
    s.attach((f) => frames.push(f.t));
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect(frames).toContain('turn-end');
  });

  test('a prompt the sidecar takes is announced with `turn-start`; a refused one is not (R-S3)', async () => {
    const frames: Array<{ t: string; code?: string }> = [];
    const s = make(
      async () => {},
      async () => ({ stopReason: 'end_turn', refusal: null })
    );
    await s.checkoutDone;
    s.attach((f) => frames.push(f as { t: string; code?: string }));
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    const order = frames.map((f) => f.t);
    expect(order.indexOf('turn-start')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('turn-start')).toBeLessThan(order.indexOf('turn-end'));
    // the same prompt text again while a turn runs is `busy`: no second turn-start
    frames.length = 0;
    let release: () => void = () => {};
    const s2 = make(
      async () => {},
      () => new Promise((r) => (release = () => r({ stopReason: 'end_turn', refusal: null })))
    );
    await s2.checkoutDone;
    s2.attach((f) => frames.push(f as { t: string; code?: string }));
    await s2.onFrame({ t: 'prompt', text: 'one' });
    await settle();
    await s2.onFrame({ t: 'prompt', text: 'two' });
    await settle();
    expect(frames.filter((f) => f.t === 'turn-start')).toHaveLength(1);
    expect(frames.find((f) => f.t === 'error')?.code).toBe('busy');
    release();
    await settle();
  });

  test('a prompt for a project whose checkout failed gets `checkout-failed` and no `turn-start` (R-S3)', async () => {
    const frames: Array<{ t: string; code?: string }> = [];
    const failing = (async () =>
      new Response('{"error":"nope"}', { status: 500 })) as unknown as typeof fetch;
    const s = make(
      async () => {},
      async () => ({ stopReason: 'end_turn', refusal: null }),
      {
        client: createCellClient({
          baseUrl: 'http://cell.internal',
          fetch: failing,
          retryDelaysMs: [0, 0, 0],
        }),
      }
    );
    await s.checkoutDone;
    s.attach((f) => frames.push(f as { t: string; code?: string }));
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect(frames.some((f) => f.t === 'turn-start')).toBe(false);
    expect(frames.find((f) => f.t === 'error')?.code).toBe('checkout-failed');
  });

  // S2 run 5 R5-S3: the repair used to run BEFORE the sweep, so a survivor of the turn could rewrite the repaired
  // files (a skill, the PATH shim, a start-up file) in the window between the two and keep them for the next turn.
  test('the sweep runs BEFORE the repair at a turn end, before a turn and before every adapter spawn (R5-S3)', async () => {
    const calls: string[] = [];
    const state: { bridgeOpts?: { beforeSpawn?: () => Promise<void> } } = {};
    const s = make(
      async () => void calls.push('reap'),
      async () => {
        calls.push('prompt');
        return { stopReason: 'end_turn', refusal: null };
      },
      { repairConfig: (when) => void calls.push(`repair:${when}`) },
      state
    );
    await s.checkoutDone;
    s.attach(() => {});
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect(calls).toEqual(['reap', 'repair:turn', 'prompt', 'reap', 'repair:turn']);
    calls.length = 0;
    await state.bridgeOpts?.beforeSpawn?.();
    expect(calls).toEqual(['reap', 'repair:spawn']);
    // cancel and stop sweep first as well
    calls.length = 0;
    await s.onFrame({ t: 'cancel' });
    await settle();
    await s.stop();
    expect(calls).toEqual(['reap', 'repair:turn', 'reap', 'repair:turn']);
  });

  test('a slow sweep still finishes before the repair starts (the repair never overlaps a survivor)', async () => {
    const calls: string[] = [];
    let endSweep: () => void = () => {};
    const s = make(
      () =>
        new Promise<void>((r) => {
          calls.push('sweep:start');
          endSweep = () => {
            calls.push('sweep:end');
            r();
          };
        }),
      async () => ({ stopReason: 'end_turn', refusal: null }),
      { repairConfig: (when) => void calls.push(`repair:${when}`) }
    );
    await s.checkoutDone;
    s.attach(() => {});
    void s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect(calls).toEqual(['sweep:start']);
    endSweep();
    await settle();
    expect(calls.slice(0, 3)).toEqual(['sweep:start', 'sweep:end', 'repair:turn']);
  });

  // S2 run 5 D5-1 / R5-S2: the sweep is told which processes are the engine, as recorded at the handshake.
  test('the engine is recorded when the bridge says it is up, and the sweep is handed that record', async () => {
    const swept: Array<Record<string, unknown>> = [];
    const asked: Array<[number | null, boolean]> = [];
    const rec = { adapter: 4242, pids: new Map([[4242, { exe: '/opt/agent/x' }]]) };
    const state: { bridgeOpts?: { onEngineReady?: () => void }; adapterPid?: number | null } = {
      adapterPid: 4242,
    };
    const s = make(
      undefined as unknown as () => Promise<unknown>,
      async () => ({ stopReason: 'end_turn', refusal: null }),
      {
        reap: undefined,
        reapOrphans: (async (o: Record<string, unknown>) => void swept.push(o)) as never,
        recordEngine: (adapter, native) => {
          asked.push([adapter, native]);
          return rec;
        },
      },
      state
    );
    await s.checkoutDone;
    s.attach(() => {});
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    // nothing recorded yet: the sweep is told so (null), and so kills nothing below the CLI
    expect(swept.at(-1)).toMatchObject({ adapterPid: 4242, native: false, engine: null });
    state.bridgeOpts?.onEngineReady?.();
    expect(asked).toEqual([[4242, false]]);
    swept.length = 0;
    await s.onFrame({ t: 'prompt', text: 'again' });
    await settle();
    expect(swept.length).toBeGreaterThan(0);
    for (const o of swept) expect(o).toMatchObject({ adapterPid: 4242, engine: rec });
  });

  // S2 run 6 D6-6: once the model's turn is under way a tool call can exist, and a record taken then could hold a
  // process the agent started. The handshake is before the first update of a turn.
  test('the engine is not recorded while a turn is under way, and is again between turns (D6-6)', async () => {
    const asked: number[] = [];
    const told: unknown[] = [];
    const state: {
      bridgeOpts?: { onEngineReady?: () => void; onUpdate?: (u: unknown, seq: number) => void };
      adapterPid?: number | null;
    } = { adapterPid: 7 };
    const s = make(
      async () => {},
      async () => {
        state.bridgeOpts?.onEngineReady?.(); // the handshake of a session made for this prompt: before any update
        state.bridgeOpts?.onUpdate?.({ sessionUpdate: 'agent_message_chunk' }, 1);
        state.bridgeOpts?.onEngineReady?.(); // a late call, with the turn under way
        return { stopReason: 'end_turn', refusal: null };
      },
      {
        recordEngine: (adapter) => {
          asked.push(adapter ?? -1);
          return null;
        },
        onEngineRecorded: (r) => void told.push(r),
      },
      state
    );
    await s.checkoutDone;
    s.attach(() => {});
    await s.onFrame({ t: 'prompt', text: 'hi' });
    await settle();
    expect(asked.length).toBe(1);
    expect(told.length).toBe(1);
  });

  test('a record that cannot be taken never stops the session', async () => {
    const state: { bridgeOpts?: { onEngineReady?: () => void } } = {};
    const s = make(
      async () => {},
      async () => ({ stopReason: 'end_turn', refusal: null }),
      {
        recordEngine: () => {
          throw new Error('no /proc');
        },
      },
      state
    );
    await s.checkoutDone;
    expect(() => state.bridgeOpts?.onEngineReady?.()).not.toThrow();
  });
});
