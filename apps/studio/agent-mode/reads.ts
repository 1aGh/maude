// agent-mode/reads.ts — which design-root files the agent OPENED this turn (cloud-cell agent, Task 2.8).
//
// The sidecar watches the agent's streamed tool calls and, at the end of a turn, reports what they opened
// to the cell with its agent token (`POST /api/agent/reads`). The cell keeps them per session: they are the
// audit's "what could have steered this write", and they decide the cross-canvas copy hold at the proposals
// door (apps/hub/src/write-provenance.mjs, the heuristic and its limits are written there).
//
// EVIDENCE, NOT A BOUNDARY, AND FAIL CLOSED (S2 B1 c, run-2 R-B1). This sees what the sidecar can name,
// and ONLY that: a call counts as a NAMED read when every file it opens is a concrete file inside the
// checkout that the sidecar resolved ITSELF, spelled in a way both processes read the same. Everything
// else "may have read any canvas" and is reported as a WIDE read, which the cell counts as every canvas
// (and, the cell's record being the whole session, keeps counting). A session that reported nothing is
// wide too. An agent that hides a read from this tracker only widens what the cell holds. Concretely:
//   - a path is resolved here, never trusted as spelled: no `..`, no `~`, no symlink anywhere below the
//     checkout, nothing outside the checkout, and nothing under `/proc`, `/dev` or `/sys` — those
//     resolve differently in the agent's shell than in this process (`/proc/self/cwd` is the SHELL's
//     directory there and the sidecar's own here). A path that does not exist is wide too;
//   - a tool call is classified by its NAME (a kind when it has none): the file tools, a shell, a
//     delegating tool, or a tool known to open no file. Any other name is unknown, and unknown is wide;
//   - a call's arguments are judged key by key: a key this file does not know to be a single path or a
//     harmless filter, carrying a string, array or object (`paths`, `include`, `dir_path`, `cwd` …), makes
//     the call wide — it may be a base or a list the resolver cannot see;
//   - a call that never streams any arguments is wide when the turn ends (an adapter that announces a tool
//     and never says what it did);
//   - a RENAME carries its source's bytes to the destination with no read (R3-B1): an edit call is searched
//     for `*** Move to:` (the source is recorded as read) and for a `move_path`-style key (wide), an ACP
//     `move` kind is unknown (wide), and a patch with a directive this does not know is wide. The hub's hold
//     reads moves from the proposal itself (write-provenance.mjs `proposalFootprint`); this is the half
//     for the sidecar's own writeback. The Codex ACP rename shape is covered by guess, not by a recording.
// A shell command is resolved to files only when it is one plain command word out of a short list of file
// readers whose arguments are bare paths (`cat .design/ui/a.tsx`); every other shape — an argv array, a
// quote, a variable, a pipe, a redirect, a glob, `cd`, a script, a word not on the list — is wide.

import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { readPathsOf, shellPathWords } from '../acp/audience.ts';

/**
 * ACP `kind` → the tool name this file classifies (for an agent that sends no tool name). A kind that is
 * not here (`other`, or none) is an unknown tool, and unknown is wide.
 */
const KIND_AS_TOOL: Readonly<Record<string, string>> = Object.freeze({
  read: 'Read',
  search: 'Grep',
  execute: 'Bash',
  edit: 'Edit',
  delete: 'Edit',
  // A rename carries the source's bytes to the destination with no read (S2 run-3 R3-B1): not an edit,
  // and a name no list below knows, so it is unknown, and unknown is wide.
  move: 'Move',
  think: 'TodoWrite',
  fetch: 'WebFetch',
  switch_mode: 'ExitPlanMode',
});

/** Shell shapes a path regex cannot resolve to files: a read the tracker reports as WIDE. */
const UNRESOLVABLE_SHELL_RE =
  /(?:^|[\s;&|(])(?:find|xargs|rg|ag|ack|python3?|node|bun|deno|perl|ruby|php)\b|\bgrep\s+(?:-[A-Za-z]*[rR]|--recursive)|\$\(|`|[*?]/;

/**
 * A command is resolved to files ONLY when its first word is one of `READ_WORDS` (whose arguments are
 * the files they open) and the rest is plain: `SHELL_META_RE` finds nothing and every argument is a bare
 * path, a flag or a number. `NO_READ_WORDS` open nothing at all.
 */
const READ_WORDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'nl',
  'tac',
  'ls',
  'stat',
  'file',
]);
const NO_READ_WORDS = new Set(['pwd', 'date', 'whoami', 'true', 'false']);
/** Anything that lets a shell build, redirect, expand or chain a path the tracker did not see spelled out. */
const SHELL_META_RE = /['"\\$`|;&<>(){}[\]*?~!#=\n\r]/;
/** Shell tools by name (a kind is mapped to `Bash` above): whatever carries a `command`. */
const SHELL_TOOL_RE = /^(?:bash|shell|sh|exec|execute|terminal|run_?command|local_shell)$/i;
/** Tools whose own path arguments are resolved here (the file readers). */
const READ_TOOLS = new Set(['Read', 'Grep', 'NotebookRead']);
/** Tools that run other tools out of the tracker's sight: a sub-agent's reads are not streamed here. */
const DELEGATING_TOOLS = new Set(['Task', 'Agent']);
/**
 * Tools known to open no design file's content: they write, plan, ask, fetch from the web, or list names
 * (`Glob`/`LS` return paths, not bytes). A tool name that is in no list here is unknown, and unknown is wide.
 */
const NON_READING_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'ExitPlanMode',
  'EnterPlanMode',
  'AskUserQuestion',
  'Skill',
  'SlashCommand',
  'ToolSearch',
  'KillShell',
  'BashOutput',
  'TaskOutput',
  'Glob',
  'LS',
]);

/** Edit-class tools whose call may RENAME a file: its input is searched for a destination (R3-B1). */
const PATCHING_TOOLS = new Set(['Edit', 'MultiEdit']);
/** Keys of an edit call that name where a file is moved TO (a non-empty value is a rename). */
const MOVE_KEYS = new Set([
  'move_path',
  'movePath',
  'move_to',
  'moveTo',
  'moved_to',
  'movedTo',
  'new_path',
  'newPath',
  'new_file_path',
  'newFilePath',
  'rename_to',
  'renameTo',
  'destination',
  'dest',
  'dst',
  'to',
]);
/** A string that is a Codex-style patch: the lines `*** <directive>` at the start of a line. */
const PATCH_TEXT_RE = /^\*\*\* (?:Begin Patch|Update File:|Add File:|Delete File:|Move to:)/m;
const PATCH_DIRECTIVE_RE = /^\*\*\* (.*)$/gm;
const PATCH_PLAIN = new Set(['Begin Patch', 'End Patch', 'End of File']);

/** Keys that each name ONE file or folder (a string); every candidate is resolved. */
const PATH_KEYS = new Set([
  'file_path',
  'notebook_path',
  'path',
  'abs_path',
  'filePath',
  'absolute_path',
]);
/** Keys of a read call that only filter or page what the path names: a string here opens nothing else. */
const READ_FILTER_KEYS = new Set([
  'pattern',
  'glob',
  'type',
  'output_mode',
  'query',
  'regex',
  'cell_id',
  'pages',
  'description',
]);
/** Keys of a shell call that label it: not a base directory, not an environment. */
const SHELL_LABEL_KEYS = new Set(['command', 'description', 'timeout']);
/** Resolves differently in the agent's shell than in this process, or is no file at all. */
const NAMESPACE_ROOTS = ['/proc', '/dev', '/sys'];

const MAX_FILES = 2_000;
const MAX_TOOLS = 512;

export interface ReadReport {
  rels: string[];
  wide: boolean;
}

/**
 * Can the tracker name EVERY file this shell call opens? `false` = it may have read any canvas. An argv
 * array, a missing command and every shape the list above does not vouch for are `false`.
 */
export function shellReadsAreNamed(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (!text || SHELL_META_RE.test(text) || UNRESOLVABLE_SHELL_RE.test(text)) return false;
  const [word, ...args] = text.split(/\s+/);
  if (NO_READ_WORDS.has(word as string)) return args.length === 0;
  if (!READ_WORDS.has(word as string)) return false;
  const paths = new Set(shellPathWords(text));
  return args.every((a) => a.startsWith('-') || /^\d+$/.test(a) || paths.has(a));
}

export interface ReadTracker {
  /** Feed every streamed session update. */
  feed(update: unknown): void;
  /** The reads since the last call, and start a new turn. */
  take(): ReadReport & { turn: number };
  /** Put a report the cell never received back, so the next one carries it. */
  requeue(report: ReadReport): void;
  /** The turn the next `take()` reports. */
  turn(): number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** A value that cannot carry a path: a number, a boolean, nothing. */
const isInert = (v: unknown) =>
  v === null || v === undefined || ['number', 'boolean'].includes(typeof v);

export function createReadTracker(opts: { work: string; design: string }): ReadTracker {
  const { work, design } = opts;
  const names = new Map<string, string>();
  /** Tool calls announced but not yet given arguments: a read of unknown shape if they never are. */
  const pending = new Set<string>();
  let rels = new Set<string>();
  let wide = false;
  let turn = 1;

  const kindOf = (abs: string): 'file' | 'dir' | null => {
    try {
      const st = statSync(abs);
      return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
    } catch {
      return null;
    }
  };

  /**
   * `p` as an absolute path INSIDE the checkout that this process resolves exactly as the agent's tool
   * does — or null. Lexical only for the checks the OS cannot make for us: `..`, `~`, the namespace roots;
   * then every component below the checkout is `lstat`ed, so a symlink anywhere (even one planted a
   * moment ago) and a path that does not exist are refused rather than followed.
   */
  function inCheckout(p: unknown): string | null {
    if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) return null;
    if (p.startsWith('~') || p.split('/').includes('..')) return null;
    const lexical = isAbsolute(p) ? resolve(p) : resolve(work, p);
    if (NAMESPACE_ROOTS.some((r) => lexical === r || lexical.startsWith(`${r}/`))) return null;
    let bases: string[];
    try {
      bases = [...new Set([resolve(work), realpathSync(work)])];
    } catch {
      return null;
    }
    for (const base of bases) {
      const rel = relative(base, lexical);
      if (rel.startsWith('..') || isAbsolute(rel)) continue;
      let cur = base;
      try {
        for (const seg of rel.split(sep).filter(Boolean)) {
          cur = join(cur, seg);
          if (lstatSync(cur).isSymbolicLink()) return null;
        }
        lstatSync(lexical);
      } catch {
        return null;
      }
      return lexical;
    }
    return null;
  }

  /** Every file under `design/<rel>`, design-root relative, bounded. */
  function expand(rel: string): void {
    const stack = [rel];
    while (stack.length) {
      const here = stack.pop() as string;
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(join(design, here), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const next = here ? `${here}/${e.name}` : e.name;
        if (e.isDirectory()) stack.push(next);
        else if (e.isFile()) {
          if (rels.size >= MAX_FILES) {
            wide = true;
            return;
          }
          rels.add(next);
        }
      }
    }
  }

  /** Record what one resolved in-checkout path opens (a file, or a folder's files); the whole folder is wide. */
  function noteResolved(abs: string): void {
    let found: ReturnType<typeof readPathsOf> = [];
    try {
      found = readPathsOf('Read', { rawInput: { file_path: abs } }, work, [design], kindOf);
    } catch {
      wide = true;
      return;
    }
    for (const r of found) {
      if (r.outside) continue;
      if (r.dir) {
        if (r.rel === '') wide = true;
        else expand(r.rel);
      } else if (rels.size < MAX_FILES) rels.add(r.rel);
      else wide = true;
    }
  }

  /** A path word that resolves to a concrete in-checkout file is recorded; anything else is wide. */
  function notePath(p: unknown): void {
    const abs = inCheckout(p);
    if (abs === null) wide = true;
    else noteResolved(abs);
  }

  /** A file reader (Read, Grep, NotebookRead, a read/search kind): every path it names, resolved here. */
  function judgeRead(input: Record<string, unknown>, locations: unknown): void {
    const paths: unknown[] = [];
    for (const [key, v] of Object.entries(input)) {
      if (PATH_KEYS.has(key)) {
        if (isInert(v)) continue;
        paths.push(v);
      } else if (isInert(v) || (typeof v === 'string' && READ_FILTER_KEYS.has(key))) continue;
      else wide = true; // a list or base the resolver cannot see (`paths`, `include`, `dir_path` …)
    }
    if (Array.isArray(locations)) {
      for (const l of locations as Array<{ path?: unknown }>)
        if (isRecord(l) && typeof l.path === 'string' && l.path) paths.push(l.path);
    }
    // No path at all: a Grep searches the whole project, a Read opens something this cannot name.
    if (paths.length === 0) wide = true;
    for (const p of paths) notePath(p);
  }

  /** A shell call is only as good as the tracker's reading of it. */
  function judgeShell(input: Record<string, unknown>): void {
    for (const [key, v] of Object.entries(input))
      if (!SHELL_LABEL_KEYS.has(key) && !isInert(v)) wide = true; // a cwd, an env: a base it cannot see
    const command = input.command;
    if (!shellReadsAreNamed(command)) {
      wide = true;
      return;
    }
    for (const w of shellPathWords(command as string)) notePath(w);
  }

  /**
   * An edit call that may RENAME a file (S2 run-3 R3-B1 route 2). A patch with `*** Move to:` writes the
   * source's bytes at the destination without opening it, and an ACP `edit` is otherwise "no read" — so the
   * move's SOURCE counts as read (named when it resolves, else wide), a structured rename (a `move_path`
   * style key with a value) is wide, and a patch whose directives are not the known ones is wide too: what
   * this cannot parse it cannot vouch for.
   */
  function judgePatch(...parts: unknown[]): void {
    const strings: string[] = [];
    let budget = 2_000;
    const walk = (v: unknown, depth: number): void => {
      if (--budget < 0 || depth > 8) {
        wide = true;
        return;
      }
      if (typeof v === 'string') {
        if (PATCH_TEXT_RE.test(v)) strings.push(v);
      } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
      else if (isRecord(v))
        for (const [k, x] of Object.entries(v)) {
          if (MOVE_KEYS.has(k) && !isInert(x) && x !== '') wide = true;
          walk(x, depth + 1);
        }
    };
    for (const p of parts) walk(p, 0);
    for (const text of strings) {
      let source: string | null = null;
      for (const m of text.matchAll(PATCH_DIRECTIVE_RE)) {
        const line = (m[1] as string).trimEnd();
        const [, verb, arg] =
          /^(Add File|Update File|Delete File|Move to):\s*(.*)$/.exec(line) ?? [];
        if (verb === 'Update File') source = arg ?? null;
        else if (verb === 'Move to') {
          // The Update's file is what moves; nothing before it, or an unresolvable path, is wide.
          if (source === null) wide = true;
          else notePath(source);
          source = null;
        } else if (verb === 'Add File' || verb === 'Delete File') source = null;
        else if (!PATCH_PLAIN.has(line)) wide = true; // a directive this does not know
      }
    }
  }

  return {
    feed(update) {
      const u = update as {
        sessionUpdate?: string;
        toolCallId?: string;
        kind?: string;
        rawInput?: unknown;
        locations?: unknown;
        content?: unknown;
        _meta?: { claudeCode?: { toolName?: unknown } };
      } | null;
      if (!u || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return;
      const id = typeof u.toolCallId === 'string' && u.toolCallId ? u.toolCallId : null;
      const metaName = u._meta?.claudeCode?.toolName;
      const name =
        typeof metaName === 'string' && metaName
          ? metaName
          : typeof u.kind === 'string'
            ? KIND_AS_TOOL[u.kind]
            : undefined;
      if (id && name) {
        if (!names.has(id) && names.size >= MAX_TOOLS) {
          const oldest = names.keys().next().value;
          if (oldest !== undefined) {
            names.delete(oldest);
            // its arguments may never have arrived, and now nothing will say so
            if (pending.delete(oldest)) wide = true;
          }
        }
        names.set(id, name);
      }
      const input = isRecord(u.rawInput) ? u.rawInput : null;
      const hasInput = input !== null && Object.keys(input).length > 0;
      // An update that names no tool but carries a `command` is a shell call all the same.
      const tool =
        name ??
        (id ? names.get(id) : undefined) ??
        (input && 'command' in input ? 'Bash' : undefined);
      if (!tool) {
        // A status update for a call it never saw says nothing; a call (or an update with arguments)
        // that names no tool is an unknown one.
        if (u.sessionUpdate === 'tool_call' || hasInput) wide = true;
        return;
      }
      if (DELEGATING_TOOLS.has(tool)) {
        wide = true;
        return;
      }
      if (NON_READING_TOOLS.has(tool)) {
        // An edit that does not open a file may still MOVE one (the bytes travel with no read).
        if (PATCHING_TOOLS.has(tool)) judgePatch(u.rawInput, u.locations, u.content);
        return;
      }
      const isShell = SHELL_TOOL_RE.test(tool);
      if (!isShell && !READ_TOOLS.has(tool)) {
        // Not a file tool, not a shell, not known to open nothing: unknown. An unlisted name that carries
        // a `command` is a shell all the same (an adapter that names its shell tool its own way).
        if (!(hasInput && 'command' in (input as Record<string, unknown>))) {
          wide = true;
          return;
        }
      }
      if (!hasInput) {
        // The call announcing itself before its arguments stream in: not a read yet, but a read of unknown
        // shape if they never come (`take()` counts what is still pending).
        if (id) {
          if (pending.size >= MAX_TOOLS) wide = true;
          else pending.add(id);
        } else wide = true;
        return;
      }
      if (id) pending.delete(id);
      if (isShell || (!READ_TOOLS.has(tool) && 'command' in (input as Record<string, unknown>)))
        judgeShell(input as Record<string, unknown>);
      else judgeRead(input as Record<string, unknown>, u.locations);
    },
    requeue(report) {
      for (const r of report.rels) {
        if (rels.size < MAX_FILES) rels.add(r);
        else wide = true;
      }
      if (report.wide) wide = true;
    },
    take() {
      if (pending.size > 0) {
        wide = true;
        pending.clear();
      }
      const out = { rels: [...rels], wide, turn };
      rels = new Set();
      wide = false;
      turn += 1;
      return out;
    },
    turn: () => turn,
  };
}
