// agent-mode/reaper.ts — what a turn leaves running (S2 S-7, S1 A-S2 part 3).
//
// The agent's shell is unsandboxed in the sidecar, and a `nohup cmd &` (or a `setsid`, or a double fork)
// outlives the call that started it: the shell exits, the process is handed to PID 1 (tini) and goes on. A
// loop like that keeps calling the egress gate after the person's turn has ended, and keeps the container
// "busy" for the whole 4 h lifetime. The meter caps what it can cost; this ends it at the turn boundary.
//
// WHAT IS KILLED. (1) Processes of THIS uid whose parent is PID 1 and which are not this process: the
// orphans. The engine's own tree (the adapter, the vendor CLI) always has a live parent, so it is never an
// orphan. (2) With the adapter's pid known: everything below the vendor CLI except its sandbox proxy helpers
// (`cliTreeStrays`), which is what the CLI's own background tasks are. They used to be spared (the panel
// lists and stops them), but a task survives every turn end and the person's later prompts are readable by
// the agent (S2 run 2 R-S1: `tail -f` of the transcript into the cell's proposals door), so the CLI's
// setting that turns them off is the first line and this is the backstop. Their children, once their
// parent is killed, become orphans themselves, so the sweep runs until a pass finds nothing (bounded: 20
// passes or 2 s), parents first.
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
  /** The program name (`Name:` of `/proc/<pid>/status`, 15 characters at most); `?` when unreadable. */
  name: string;
  /** The first words of `/proc/<pid>/cmdline` (argv); absent when unreadable. */
  cmd?: string[];
}

/** One `/proc/<pid>/status` (a missing or torn file is `null`). */
export function parseStatus(pid: number, text: string): ProcInfo | null {
  const ppid = /^PPid:\s*(\d+)/m.exec(text)?.[1];
  const uid = /^Uid:\s*(\d+)/m.exec(text)?.[1];
  const state = /^State:\s*(\S)/m.exec(text)?.[1];
  const name = /^Name:\s*(.*)$/m.exec(text)?.[1]?.trim();
  if (ppid === undefined || uid === undefined) return null;
  return { pid, ppid: Number(ppid), uid: Number(uid), state: state ?? '?', name: name || '?' };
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
      if (!info) continue;
      try {
        const argv = readFileSync(`${procDir}/${n}/cmdline`, 'utf8').split('\0').filter(Boolean);
        if (argv.length) info.cmd = argv.slice(0, 6);
      } catch {
        /* no cmdline: the process is judged by its status alone */
      }
      out.push(info);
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

/**
 * What the vendor CLI keeps under itself for its own sandbox (Claude's network proxy bridge). Direct children
 * only: anything else under the CLI at a turn's end is something a tool call started.
 */
const CLI_HELPER_NAMES: ReadonlySet<string> = new Set(['socat']);

/** The folders of the image's own programs (root-owned, so the agent's uid cannot put a program there). */
const IMAGE_PROGRAM_DIRS: readonly string[] = ['/opt/agent/', '/opt/maude/'];
const JS_RUNTIMES: ReadonlySet<string> = new Set(['node', 'bun', 'maude-agent']);

/**
 * True for a process that is one of the image's own programs: its executable lives in the image's root-owned
 * folders, or it is a JS runtime running a script from them (the vendor launchers are `node` scripts, and a
 * native CLI is started through one: codex-acp > `node codex.js` > the native codex; Gemini re-launches itself
 * as `node --max-old-space-size=... gemini.js`). A tool call's shell and what it starts are never image programs.
 */
export function isImageProgram(cmd: readonly string[] | undefined): boolean {
  const argv0 = cmd?.[0];
  if (!argv0) return false;
  if (IMAGE_PROGRAM_DIRS.some((d) => argv0.startsWith(d))) return true;
  if (!JS_RUNTIMES.has(argv0.split('/').pop() ?? '')) return false;
  const script = cmd?.slice(1).find((a) => !a.startsWith('-'));
  return !!script && IMAGE_PROGRAM_DIRS.some((d) => script.startsWith(d));
}

/**
 * Pure: the pids under the vendor CLI that a turn's end should stop (S2 run 2 R-S1, run 3 R3-S1). The CLI's
 * own background tasks are its children, and the CLI's setting that turns them off (managed `env`,
 * CLAUDE_CODE_DISABLE_BACKGROUND_TASKS) is the first line; this is the backstop for a task that still got
 * out (`setsid`, a double fork under a CLI that adopts its orphans, a foreground command that left a loop
 * behind, a Codex unified-exec session, a pty child Gemini keeps). At a turn's end no tool call is in flight,
 * so everything below the CLI that is not part of the engine is a left-over.
 *
 * The engine is found by PID and by what it runs, never by the program's name (Codex and Gemini have no
 * process called `claude`): starting at the adapter, a child is the engine when it is one of the image's own
 * programs (`isImageProgram`), and so, recursively, is such a child of an engine process. That follows a
 * launcher chain of any depth (Codex: node launcher > native CLI; Gemini: itself > its re-launch) and stops at
 * the first thing a tool call started: its shell, which is not an image program, and everything below it.
 * A native-ACP agent (Gemini) IS the process Maude spawned: `native` makes the adapter the engine itself.
 * The result is ordered parents first, so a killed parent cannot fork once more before its children are
 * reached. Sparing a sandbox helper (socat) is by name, directly under an engine process only.
 *
 * Fails safe: with no adapter in the table, an adapter of another uid, or (adapter-JS) no engine process under
 * it, it kills nothing, because then the engine cannot be told from a task and the sweep must not guess.
 */
export function cliTreeStrays(
  table: readonly ProcInfo[],
  opts: { uid: number; adapter: number | null | undefined; native?: boolean }
): number[] {
  if (opts.adapter == null) return [];
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const adapter = byPid.get(opts.adapter);
  if (!adapter || adapter.uid !== opts.uid) return [];
  const live = (p: ProcInfo) => p.uid === opts.uid && p.state !== 'Z';
  const kids = new Map<number, ProcInfo[]>();
  for (const p of table) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const engine = new Set<number>([adapter.pid]);
  for (const queue = [adapter.pid]; queue.length; ) {
    const e = queue.shift() as number;
    for (const c of kids.get(e) ?? [])
      if (live(c) && !engine.has(c.pid) && isImageProgram(c.cmd)) {
        engine.add(c.pid);
        queue.push(c.pid);
      }
  }
  if (!opts.native && engine.size === 1) return [];
  // Everything below an engine process that is not itself engine, shallowest first.
  const out: { pid: number; depth: number }[] = [];
  const walk = (pid: number, depth: number, seen: Set<number>) => {
    for (const c of kids.get(pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (engine.has(c.pid)) {
        walk(c.pid, depth, seen);
        continue;
      }
      if (live(c) && !(CLI_HELPER_NAMES.has(c.name) && engine.has(c.ppid)))
        out.push({ pid: c.pid, depth });
      walk(c.pid, depth + 1, seen);
    }
  };
  walk(adapter.pid, 1, new Set([adapter.pid]));
  return out.sort((x, y) => x.depth - y.depth).map((p) => p.pid);
}

export interface ReapOptions {
  procDir?: string;
  /** The ACP adapter's pid: with it the sweep also ends what the vendor CLI under it is running. */
  adapterPid?: number | null;
  /** The agent is a native-ACP process (Gemini): the adapter pid is the vendor CLI itself, not its parent. */
  native?: boolean;
  uid?: number;
  self?: number;
  kill?: (pid: number) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Passes before giving up (a killed parent's children are orphans only on the next one). Default 20. */
  passes?: number;
  /** Wall-clock budget of the whole sweep, in ms; no pass starts after it. Default 2000. */
  maxMs?: number;
  now?: () => number;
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
  const now = opts.now ?? Date.now;
  const started = now();
  const maxMs = opts.maxMs ?? 2000;
  const killed: number[] = [];
  // Until a pass finds nothing: a process that forks again as fast as it is killed outruns a fixed number of
  // passes (S2 run 3 R3-S1), so the loop's end is "nothing left", with a pass and a time cap as the backstop.
  for (let pass = 0; pass < (opts.passes ?? 20); pass++) {
    if (pass > 0 && now() - started >= maxMs) break;
    const table = readProcTable(opts.procDir);
    const stray = [
      ...strayPids(table, { uid, self }),
      ...cliTreeStrays(table, { uid, adapter: opts.adapterPid, native: opts.native }),
    ].filter((p, i, all) => !killed.includes(p) && all.indexOf(p) === i);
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
