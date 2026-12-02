// S2 S-7 / S1 A-S2 part 3 — what a turn leaves running is killed when the turn ends or is cancelled.
// The sweep reads `/proc` (Linux only), so the table is a fixture folder here, and the kill is a spy.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentById } from '../acp/agents/catalog.ts';
import type { AcpBridge } from '../acp/bridge.ts';
import { createCellClient } from '../agent-mode/cell-client.ts';
import {
  type ProcInfo,
  parseStatus,
  readProcTable,
  reapOrphans,
  strayPids,
} from '../agent-mode/reaper.ts';
import { createAgentSession } from '../agent-mode/session.ts';
import { fakeCell } from './_agent-mode-cell.ts';

const UID = 10001;
const proc = (pid: number, ppid: number, over: Partial<ProcInfo> = {}): ProcInfo => ({
  pid,
  ppid,
  uid: UID,
  state: 'S',
  ...over,
});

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

describe('the /proc reader', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reaper-proc-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (pid: number, ppid: number, uid = UID, state = 'S (sleeping)') => {
    mkdirSync(join(dir, String(pid)), { recursive: true });
    writeFileSync(
      join(dir, String(pid), 'status'),
      `Name:\tsleep\nState:\t${state}\nPid:\t${pid}\nPPid:\t${ppid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`
    );
  };

  test('parses status files, skips non-pid entries and torn files', () => {
    put(7, 1);
    mkdirSync(join(dir, 'self'));
    mkdirSync(join(dir, '9'));
    writeFileSync(join(dir, '9', 'status'), 'Name:\tx\n');
    expect(readProcTable(dir)).toEqual([{ pid: 7, ppid: 1, uid: UID, state: 'S' }]);
    expect(parseStatus(3, 'Name:\tx\n')).toBeNull();
    expect(readProcTable(join(dir, 'nope'))).toEqual([]);
  });

  test('kills the orphan, then the orphans its death creates, and nothing else', async () => {
    put(10, 1); // self
    put(11, 10); // its child
    put(20, 1); // a nohup loop
    put(21, 20); // what the loop started: attached until the loop dies
    const killed: number[] = [];
    const out = await reapOrphans({
      procDir: dir,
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

  test('a kill that fails (already gone) does not stop the sweep, and a missing /proc kills nothing', async () => {
    put(20, 1);
    put(30, 1);
    const killed: number[] = [];
    await reapOrphans({
      procDir: dir,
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

describe('the session sweeps at the end of a turn and on cancel', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-mode-reap-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function make(reap: () => Promise<unknown>, prompt: () => Promise<unknown>) {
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
      makeBridge: () => bridge,
      reap,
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
    expect(reaps).toBe(1);
    fail = true;
    await s.onFrame({ t: 'prompt', text: 'again' });
    await settle();
    expect(reaps).toBe(2);
    await s.onFrame({ t: 'cancel' });
    await settle();
    expect(reaps).toBe(3);
    await s.stop();
    expect(reaps).toBe(4);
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
});
