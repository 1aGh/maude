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
// the cell's route list, the session lifetime) hold either way.
//
// ONLY IN THE AGENT IMAGE. "Same uid, parent PID 1" is an orphan of a turn in the container, where the sidecar has
// the uid and the process table to itself. On any other Linux machine it is the person's whole desktop, their dev
// servers and every tmux: a test run on a shared box killed all of them (2026-12-26). So the real kill needs this
// process to BE the image's sidecar (`inAgentImage`, by the executable the kernel loaded); anywhere else the sweep
// does nothing. With no readable `/proc` (macOS) it does nothing either.

import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { normalize } from 'node:path';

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
  /**
   * What `/proc/<pid>/exe` points at: the executable the kernel actually loaded. Unlike `cmd` and `Name:` (both
   * set by the process: `exec -a`, `process.title`, a copied binary) this cannot be made to say something else
   * (S2 run 4 R4-S2); absent when unreadable.
   */
  exe?: string;
  /** The process started with a variable that makes a root-owned program load code of the agent's (`loaderEnv`). */
  loader?: boolean;
  /**
   * When the kernel started it (`starttime`, field 22 of `/proc/<pid>/stat`, in clock ticks since boot). A pid
   * the kernel hands to a different process later has a different one, so a recorded engine pid is only the
   * engine while this still matches (S2 run 5 D5-1); absent when unreadable.
   */
  start?: string;
}

/** `starttime` of one `/proc/<pid>/stat`: the 22nd field, counted after the `)` that closes the free-text name. */
export function startTimeOf(stat: string): string | null {
  const rest = stat
    .slice(stat.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/);
  const v = rest[19]; // field 3 (the state) is rest[0], so field 22 is rest[19]
  return v && /^\d+$/.test(v) ? v : null;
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
        if (argv.length) info.cmd = argv.slice(0, 12);
      } catch {
        /* no cmdline: the process is judged by its status alone */
      }
      try {
        info.exe = readlinkSync(`${procDir}/${n}/exe`);
      } catch {
        /* unreadable (a process of another uid, or gone): it is never taken for an image program */
      }
      try {
        const start = startTimeOf(readFileSync(`${procDir}/${n}/stat`, 'utf8'));
        if (start) info.start = start;
      } catch {
        /* no stat: a recorded pid is then judged by its executable alone */
      }
      try {
        // A loader variable SET to something. The CLI's own sandbox exports `LD_PRELOAD=` empty, which preloads nothing,
        // and read as a loader it kept the vendor CLI out of the engine record altogether (S2 run 6 D6-1).
        const loads = readFileSync(`${procDir}/${n}/environ`, 'utf8')
          .split('\0')
          .some((kv) => {
            const eq = kv.indexOf('=');
            return eq > 0 && eq < kv.length - 1 && LOADER_ENV.has(kv.slice(0, eq));
          });
        if (loads) info.loader = true;
      } catch {
        /* no environ: nothing to say against it */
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
 * What the vendor CLI keeps under itself for its own sandbox (Claude's network proxy bridge). Judged by the
 * executable the kernel loaded, never by `Name:` (the basename of whatever was exec'd: a copied `bash` named
 * `socat` carries it), and only when it is the image's own root-owned socat; direct children only.
 */
const CLI_HELPER_EXES: ReadonlySet<string> = new Set(['/usr/bin/socat', '/usr/bin/socat1']);

/** The folders of the image's own programs (root-owned, so the agent's uid cannot put a program there). */
const IMAGE_PROGRAM_DIRS: readonly string[] = ['/opt/agent/', '/opt/maude/'];
/** The image's JS runtime: the one node binary of the base image. The vendor launchers are `node` scripts. */
const JS_RUNTIME_EXES: ReadonlySet<string> = new Set(['/usr/local/bin/node']);
/**
 * The compiled sidecar. It is a Bun when `BUN_BE_BUN` is set, which the agent can set (`BUN_BE_BUN=1 maude-agent
 * x.ts`, and a script can then rewrite its own argv through `bun:ffi`), so it is never taken for part of the
 * engine: the adapter is a `node` script in the image.
 */
const SIDECAR_EXE = '/opt/maude/bin/maude-agent';
/**
 * Variables that make a root-owned program load code the agent chose. The image's engine starts under `env -i`
 * with none of them, so a process that has one is not the engine.
 */
export const LOADER_ENV: ReadonlySet<string> = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'NODE_OPTIONS',
  'NODE_PATH',
]);
/**
 * The only options a JS runtime may carry between itself and the script and still be the engine: Gemini
 * re-launches itself as `node --max-old-space-size=N <script>`. Anything that loads or evaluates code
 * (`-r`, `--require`, `--import`, `--loader`, `-e`, `--env-file`, ...) is not on it.
 */
const SAFE_RUNTIME_OPTION =
  /^--(max-old-space-size|max-semi-space-size|stack-trace-limit)=\d+$|^--(no-warnings|no-deprecation|enable-source-maps|trace-warnings)$|^--disable-warning=[A-Za-z0-9_]+$/;

/** A path the image owns: a root-owned file the agent's uid cannot write (not group- or world-writable). */
export type OwnerCheck = (path: string) => boolean;
export const rootOwned: OwnerCheck = (path) => {
  try {
    const st = statSync(path);
    return st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
};

/**
 * True for a process that is one of the image's own programs, decided from what the process cannot change about
 * itself (S2 run 4 R4-S2). `exe` is `/proc/<pid>/exe`: the file the kernel loaded, whatever argv or `comm` say
 * (`exec -a /opt/agent/x loop`, a binary copied to `/work/socat`). It must be root-owned and either under the
 * image's folders (a native vendor CLI), or the image's node running a ROOT-OWNED script from them with nothing
 * but plain options before it (the launchers: codex-acp > `node codex.js` > the native codex; Gemini re-launches
 * itself as `node --max-old-space-size=... gemini.js`). The script path comes from argv, which a process can
 * rewrite, but a rewritten argv is ONE string with spaces and no script argument, so it fails here; the path
 * itself is then checked on disk, not by its prefix. A process started with a loader variable is not the engine.
 * A tool call's shell and what it starts are never image programs.
 */
export function isImageProgram(p: ProcInfo, owned: OwnerCheck = rootOwned): boolean {
  const exe = p.exe;
  if (!exe || p.loader || exe === SIDECAR_EXE || !exe.startsWith('/') || normalize(exe) !== exe)
    return false;
  if (JS_RUNTIME_EXES.has(exe)) {
    if (!owned(exe)) return false;
    const rest = (p.cmd ?? []).slice(1);
    let i = 0;
    while (i < rest.length && (rest[i] as string).startsWith('-')) {
      if (!SAFE_RUNTIME_OPTION.test(rest[i] as string)) return false;
      i++;
    }
    const script = rest[i];
    return (
      !!script &&
      script.startsWith('/') &&
      normalize(script) === script &&
      IMAGE_PROGRAM_DIRS.some((d) => script.startsWith(d)) &&
      owned(script)
    );
  }
  return IMAGE_PROGRAM_DIRS.some((d) => exe.startsWith(d)) && owned(exe);
}

/** What identifies one process of the engine: the executable it ran at the handshake, and when it started. */
export interface EngineIdentity {
  exe: string;
  start?: string;
}

/**
 * The engine, recorded once at the adapter's handshake (S2 run 5 D5-1 / R5-S2). It is a set of PIDS with what
 * identifies each, taken when no tool call can exist yet (after `initialize` and after the session was created,
 * before the first prompt), so nothing the agent started is in it. At a sweep a process is engine only if it is
 * in this record AND still the same process (same start time) running the same executable AND still an image
 * program; every other process below the adapter is a task, whatever its executable is. That is what closes the
 * `exec` of a kept tool process into the vendor CLI, into the image's node with a script of the image, or into
 * the bundled ripgrep: such a process is an image program by its executable but was never recorded.
 */
export interface EngineRecord {
  adapter: number;
  pids: ReadonlyMap<number, EngineIdentity>;
}

const childrenOf = (table: readonly ProcInfo[]) => {
  const kids = new Map<number, ProcInfo[]>();
  for (const p of table) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  return kids;
};

/**
 * The image programs below `adapter` found by what they run: starting at the adapter, a child is engine when it
 * is one of the image's own programs (`isImageProgram`, from `/proc/<pid>/exe`), and so, recursively, is such a
 * child of an engine process. That follows a launcher chain of any depth (Codex: node launcher > native CLI;
 * Gemini: itself > its re-launch) and stops at the first thing a tool call started. Only valid while no tool
 * call is running (the handshake), which is the one place it is used.
 */
function discoverEngine(
  table: readonly ProcInfo[],
  adapter: ProcInfo,
  uid: number,
  owned: OwnerCheck
): ProcInfo[] {
  const live = (p: ProcInfo) => p.uid === uid && p.state !== 'Z';
  const kids = childrenOf(table);
  const found = new Map<number, ProcInfo>([[adapter.pid, adapter]]);
  for (const queue = [adapter.pid]; queue.length; ) {
    const e = queue.shift() as number;
    for (const c of kids.get(e) ?? [])
      if (live(c) && !found.has(c.pid) && isImageProgram(c, owned)) {
        found.set(c.pid, c);
        queue.push(c.pid);
      }
  }
  return [...found.values()];
}

/**
 * Record the engine under `adapter` (null when the adapter is not there or is another uid's). Called by the
 * session after the adapter's handshake and again after each (re)start of the adapter, never while a tool call
 * can be running.
 */
export function recordEngine(
  table: readonly ProcInfo[],
  opts: { uid: number; adapter: number | null | undefined; owned?: OwnerCheck; native?: boolean }
): EngineRecord | null {
  if (opts.adapter == null) return null;
  const adapter = table.find((p) => p.pid === opts.adapter);
  if (!adapter || adapter.uid !== opts.uid || adapter.state === 'Z') return null;
  const pids = new Map<number, EngineIdentity>();
  for (const p of discoverEngine(table, adapter, opts.uid, opts.owned ?? rootOwned)) {
    // A process whose start time cannot be read cannot be told from a pid the kernel hands on (S2 run 6 D6-3): no
    // record at all, which kills nothing below the CLI, rather than one that matches by luck.
    if (p.pid !== adapter.pid && !p.start) return null;
    pids.set(p.pid, { exe: p.exe ?? '', ...(p.start ? { start: p.start } : {}) });
  }
  return { adapter: adapter.pid, pids };
}

/** The recorded processes that are still the engine: same pid, same start time (a recorded one must HAVE one), same executable, still an image program. */
function liveRecordedEngine(
  byPid: ReadonlyMap<number, ProcInfo>,
  record: EngineRecord,
  adapter: ProcInfo,
  uid: number,
  owned: OwnerCheck
): Set<number> {
  const live = (p: ProcInfo) => p.uid === uid && p.state !== 'Z';
  const engine = new Set<number>([adapter.pid]);
  for (const [pid, id] of record.pids) {
    const p = byPid.get(pid);
    if (
      p &&
      pid !== adapter.pid &&
      live(p) &&
      p.exe === id.exe &&
      id.start !== undefined &&
      p.start === id.start &&
      isImageProgram(p, owned)
    )
      engine.add(pid);
  }
  return engine;
}

/**
 * True when the record held a vendor CLI below the adapter (identified by start time) and none of it is alive: the
 * CLI died or was killed, and whatever runs below the adapter now cannot be told from the engine (S2 run 6 D6-1 /
 * R6-N1). The sweep used to give up there and kill nothing for the rest of the session; now everything below the adapter
 * is a stray and the session replaces the adapter. A native agent IS its CLI (nothing below it to lose); no record,
 * another adapter's record or one that never held a CLI says nothing.
 */
export function engineGone(
  table: readonly ProcInfo[],
  opts: {
    uid: number;
    adapter: number | null | undefined;
    native?: boolean;
    owned?: OwnerCheck;
    engine?: EngineRecord | null;
  }
): boolean {
  if (opts.adapter == null || opts.native || !opts.engine) return false;
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const adapter = byPid.get(opts.adapter);
  if (!adapter || adapter.uid !== opts.uid || adapter.state === 'Z') return false;
  if (opts.engine.adapter !== adapter.pid) return false;
  const below = [...opts.engine.pids].filter(([pid]) => pid !== adapter.pid);
  if (!below.length || below.some(([, id]) => id.start === undefined)) return false;
  return (
    liveRecordedEngine(byPid, opts.engine, adapter, opts.uid, opts.owned ?? rootOwned).size === 1
  );
}

/**
 * Pure: the pids under the vendor CLI that a turn's end should stop (S2 run 2 R-S1, run 3 R3-S1, run 5 D5-1). The
 * CLI's own background tasks are its children, and the CLI's setting that turns them off (managed `env`,
 * CLAUDE_CODE_DISABLE_BACKGROUND_TASKS) is the first line; this is the backstop for a task that still got
 * out (`setsid`, a double fork under a CLI that adopts its orphans, a foreground command that left a loop
 * behind, a Codex unified-exec session, a pty child Gemini keeps). At a turn's end no tool call is in flight,
 * so everything below the CLI that is not part of the engine is a left-over.
 *
 * The engine is the `engine` RECORD (`recordEngine`, taken at the adapter's handshake): by pid, by start time
 * and by the executable the kernel loaded, and it must still be an image program (`isImageProgram`). It is never
 * found at the sweep from what a process looks like now, because a task the agent kept alive can `exec` into an
 * image program and look exactly like the engine. A native-ACP agent (Gemini) IS the process Maude spawned:
 * `native` makes the adapter the engine itself. The result is ordered parents first, so a killed parent cannot
 * fork once more before its children are reached. Sparing a sandbox helper is by executable (the image's socat),
 * directly under an engine process only.
 *
 * `engine` omitted: the engine is discovered from the table as it stands (no handshake record; only right while
 * no tool call runs: tests and a desktop run). `engine` given but null, for another adapter, or holding no CLI:
 * kills nothing, because then the engine cannot be told from a task and the sweep must not guess.
 *
 * Fails safe: with no adapter in the table, an adapter of another uid, or (adapter-JS) no engine process under
 * it, it kills nothing.
 */
export function cliTreeStrays(
  table: readonly ProcInfo[],
  opts: {
    uid: number;
    adapter: number | null | undefined;
    native?: boolean;
    owned?: OwnerCheck;
    engine?: EngineRecord | null;
  }
): number[] {
  if (opts.adapter == null) return [];
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const adapter = byPid.get(opts.adapter);
  if (!adapter || adapter.uid !== opts.uid) return [];
  const owned = opts.owned ?? rootOwned;
  const live = (p: ProcInfo) => p.uid === opts.uid && p.state !== 'Z';
  const kids = childrenOf(table);
  let engine: Set<number>;
  if (opts.engine === undefined) {
    engine = new Set(discoverEngine(table, adapter, opts.uid, owned).map((p) => p.pid));
  } else {
    if (!opts.engine || opts.engine.adapter !== adapter.pid) return [];
    engine = liveRecordedEngine(byPid, opts.engine, adapter, opts.uid, owned);
  }
  // The engine the record names is gone (S2 run 6 D6-1): nothing below the adapter can be told from it, so all of it goes.
  const wipe = opts.engine !== undefined && engineGone(table, opts);
  if (!opts.native && engine.size === 1 && !wipe) return [];
  // Everything below an engine process that is not itself engine, shallowest first.
  const out: { pid: number; depth: number }[] = [];
  const isHelper = (c: ProcInfo) =>
    !!c.exe && !c.loader && CLI_HELPER_EXES.has(c.exe) && owned(c.exe) && engine.has(c.ppid);
  const walk = (pid: number, depth: number, seen: Set<number>) => {
    for (const c of kids.get(pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (engine.has(c.pid)) {
        walk(c.pid, depth, seen);
        continue;
      }
      if (live(c) && !isHelper(c)) out.push({ pid: c.pid, depth });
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
  /**
   * The engine as recorded at the adapter's handshake (`recordEngine`); see `cliTreeStrays`. Omitted only by a
   * caller with no handshake (tests, a desktop run); the cloud session always passes it, null when none was taken.
   */
  engine?: EngineRecord | null;
  /** Told once per sweep that the recorded engine is gone (`engineGone`): the adapter must be replaced. */
  onEngineGone?: () => void;
  uid?: number;
  self?: number;
  /** Test seam: what counts as owned by the image (default: a root-owned file the agent cannot write). */
  owned?: OwnerCheck;
  kill?: (pid: number) => void;
  /** Test seam: whether this process is the image's sidecar. Default `inAgentImage()`. */
  inImage?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Passes before giving up (a killed parent's children are orphans only on the next one). Default 20. */
  passes?: number;
  /** Wall-clock budget of the whole sweep, in ms; no pass starts after it. Default 2000. */
  maxMs?: number;
  now?: () => number;
}

/**
 * True when this process is the image's own sidecar: the one place where every orphan of this uid is a turn's
 * left-over. Read from `/proc/self/exe`, never from an environment variable a test or a shell could carry.
 */
export function inAgentImage(selfExe = '/proc/self/exe'): boolean {
  try {
    return readlinkSync(selfExe) === SIDECAR_EXE;
  } catch {
    return false;
  }
}

/**
 * Kill what a turn left running; returns the pids killed, in order. Never throws. Outside the agent image it
 * returns `[]` unless the caller brings its own `kill` (see the head of this file).
 */
export async function reapOrphans(opts: ReapOptions = {}): Promise<number[]> {
  if (!opts.kill && !(opts.inImage ?? inAgentImage())) return [];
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
  let told = false;
  // Until a pass finds nothing: a process that forks again as fast as it is killed outruns a fixed number of
  // passes (S2 run 3 R3-S1), so the loop's end is "nothing left", with a pass and a time cap as the backstop.
  for (let pass = 0; pass < (opts.passes ?? 20); pass++) {
    if (pass > 0 && now() - started >= maxMs) break;
    const table = readProcTable(opts.procDir);
    if (
      !told &&
      engineGone(table, {
        uid,
        adapter: opts.adapterPid,
        native: opts.native,
        owned: opts.owned,
        engine: opts.engine,
      })
    ) {
      told = true;
      try {
        opts.onEngineGone?.();
      } catch {
        /* the sweep goes on */
      }
    }
    const stray = [
      ...strayPids(table, { uid, self }),
      ...cliTreeStrays(table, {
        uid,
        adapter: opts.adapterPid,
        native: opts.native,
        owned: opts.owned,
        engine: opts.engine,
      }),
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
