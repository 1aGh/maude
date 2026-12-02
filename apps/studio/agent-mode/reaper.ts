// agent-mode/reaper.ts — what a turn leaves running (S2 S-7, S1 A-S2 part 3).
//
// The agent's shell is unsandboxed in the sidecar, and a `nohup cmd &` (or a `setsid`, or a double fork)
// outlives the call that started it: the shell exits, the process is handed to PID 1 (tini) and goes on. A
// loop like that keeps calling the egress gate after the person's turn has ended, and keeps the container
// "busy" for the whole 4 h lifetime. The meter caps what it can cost; this ends it at the turn boundary.
//
// WHAT IS KILLED. Processes of THIS uid whose parent is PID 1 and which are not this process: the orphans.
// The engine's own tree (the adapter, the vendor CLI, bubblewrap and socat helpers) always has a live
// parent, so it is never an orphan, and the CLI's own background tasks (children of the vendor CLI, listed
// in the panel and stoppable there) are left to it. Their children, once their parent is killed, become
// orphans themselves, so the sweep runs until nothing is left (a few passes, bounded).
//
// A courtesy and a cost cap, not a boundary: a process the agent keeps ALIVE under a live parent, or one it
// restarts, is the same agent with the same shell, and the real limits (the gate's allow-list, the meter,
// the cell's route list, the session lifetime) hold either way. Linux only: with no readable `/proc` it
// does nothing, which is what a desktop or a test run wants.

import { readdirSync, readFileSync } from 'node:fs';

export interface ProcInfo {
  pid: number;
  ppid: number;
  uid: number;
  /** `Z` for a zombie (already dead, waiting for its parent to collect it); anything else is alive. */
  state: string;
}

/** One `/proc/<pid>/status` (a missing or torn file is `null`). */
export function parseStatus(pid: number, text: string): ProcInfo | null {
  const ppid = /^PPid:\s*(\d+)/m.exec(text)?.[1];
  const uid = /^Uid:\s*(\d+)/m.exec(text)?.[1];
  const state = /^State:\s*(\S)/m.exec(text)?.[1];
  if (ppid === undefined || uid === undefined) return null;
  return { pid, ppid: Number(ppid), uid: Number(uid), state: state ?? '?' };
}

/** Every process in `procDir` (default `/proc`); `[]` when there is none to read. */
export function readProcTable(procDir = '/proc'): ProcInfo[] {
  let names: string[];
  try {
    names = readdirSync(procDir);
  } catch {
    return [];
  }
  const out: ProcInfo[] = [];
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const info = parseStatus(Number(n), readFileSync(`${procDir}/${n}/status`, 'utf8'));
      if (info) out.push(info);
    } catch {
      /* gone between the listing and the read */
    }
  }
  return out;
}

/** Pure: the pids a sweep over `table` would kill. */
export function strayPids(
  table: readonly ProcInfo[],
  opts: { uid: number; self: number }
): number[] {
  // This process and what started it (the entrypoint's wrapper, a probe) are never strays.
  const parentOf = new Map(table.map((p) => [p.pid, p.ppid]));
  const mine = new Set<number>([opts.self]);
  for (let p = parentOf.get(opts.self); p && !mine.has(p); p = parentOf.get(p)) mine.add(p);
  return table
    .filter(
      (p) =>
        p.uid === opts.uid && p.ppid === 1 && p.pid !== 1 && !mine.has(p.pid) && p.state !== 'Z'
    )
    .map((p) => p.pid);
}

export interface ReapOptions {
  procDir?: string;
  uid?: number;
  self?: number;
  kill?: (pid: number) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Passes before giving up (a killed parent's children are orphans only on the next one). Default 4. */
  passes?: number;
}

/** Kill what a turn left running; returns the pids killed, in order. Never throws. */
export async function reapOrphans(opts: ReapOptions = {}): Promise<number[]> {
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined) return [];
  const self = opts.self ?? process.pid;
  const kill =
    opts.kill ??
    ((pid: number) => {
      process.kill(pid, 'SIGKILL');
    });
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const killed: number[] = [];
  for (let pass = 0; pass < (opts.passes ?? 4); pass++) {
    const stray = strayPids(readProcTable(opts.procDir), { uid, self }).filter(
      (p) => !killed.includes(p)
    );
    if (!stray.length) break;
    for (const pid of stray) {
      try {
        kill(pid);
        killed.push(pid);
      } catch {
        /* already gone */
      }
    }
    await sleep(50);
  }
  return killed;
}
