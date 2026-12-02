// agent-mode/reads.ts — which design-root files the agent OPENED this turn (cloud-cell agent, Task 2.8).
//
// The sidecar watches the agent's streamed tool calls (the same `readPathsOf` the desktop bridge's
// audience gate uses, acp/audience.ts: Read / Grep / NotebookRead paths and locations, and any path a
// shell command names) and, at the end of a turn, reports them to the cell with its agent token
// (`POST /api/agent/reads`). The cell keeps them per session: they are the audit's "what could have
// steered this write", and they decide the cross-canvas copy hold at the proposals door
// (apps/hub/src/write-provenance.mjs, the heuristic and its limits are written there).
//
// EVIDENCE, NOT A BOUNDARY, AND FAIL CLOSED (S2 B1 c). This sees what the sidecar can name. A shell
// command is resolved to files only when it is CONFIDENTLY classifiable: one plain command word out of a
// short list of file readers, whose arguments are bare paths (`cat .design/ui/a.tsx`). Every other shape
// — an argv array, a quote, a variable, a pipe, a redirect, a glob, `cd`, a script, a command word not on
// the list — "may have read any canvas" and is reported as a WIDE read, which the cell counts as every
// canvas (and, the cell's record being the whole session, keeps counting). A session that reported
// nothing is wide too. An agent that hides a read from this tracker only widens what the cell holds.

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { readPathsOf, shellPathWords } from '../acp/audience.ts';

/** ACP `kind` → the Claude tool name `readPathsOf` knows (for an agent that sends no tool name). */
const KIND_AS_TOOL: Readonly<Record<string, string>> = Object.freeze({
  read: 'Read',
  search: 'Grep',
  execute: 'Bash',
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
/** Tools whose own paths `readPathsOf` resolves: a `command` key on them is not a shell. */
const PATH_TOOLS = new Set(['Read', 'Grep', 'NotebookRead']);
/** Tools that run other tools out of the tracker's sight: a sub-agent's reads are not streamed here. */
const DELEGATING_TOOLS = new Set(['Task', 'Agent']);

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

export function createReadTracker(opts: { work: string; design: string }): ReadTracker {
  const { work, design } = opts;
  const names = new Map<string, string>();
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

  return {
    feed(update) {
      const u = update as {
        sessionUpdate?: string;
        toolCallId?: string;
        kind?: string;
        rawInput?: unknown;
        locations?: unknown;
        _meta?: { claudeCode?: { toolName?: unknown } };
      } | null;
      if (!u || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return;
      const id = typeof u.toolCallId === 'string' ? u.toolCallId : null;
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
          if (oldest !== undefined) names.delete(oldest);
        }
        names.set(id, name);
      }
      const input = u.rawInput as Record<string, unknown> | null | undefined;
      // An update that names no tool but carries a `command` is a shell call all the same.
      const tool =
        name ??
        (id ? names.get(id) : undefined) ??
        (input && typeof input === 'object' && 'command' in input ? 'Bash' : undefined);
      if (!tool || !input) return;
      if (DELEGATING_TOOLS.has(tool)) wide = true;
      let found: ReturnType<typeof readPathsOf> = [];
      try {
        found = readPathsOf(tool, u, work, [design], kindOf);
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
      // A shell call is only as good as the tracker's reading of it. An empty `rawInput` is the call
      // announcing itself before its arguments stream in: not a read yet.
      const isShell = SHELL_TOOL_RE.test(tool) || (!PATH_TOOLS.has(tool) && 'command' in input);
      if (isShell && Object.keys(input).length > 0 && !shellReadsAreNamed(input.command))
        wide = true;
    },
    requeue(report) {
      for (const r of report.rels) {
        if (rels.size < MAX_FILES) rels.add(r);
        else wide = true;
      }
      if (report.wide) wide = true;
    },
    take() {
      const out = { rels: [...rels], wide, turn };
      rels = new Set();
      wide = false;
      turn += 1;
      return out;
    },
    turn: () => turn,
  };
}
