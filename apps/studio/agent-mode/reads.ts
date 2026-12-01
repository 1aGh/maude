// agent-mode/reads.ts — which design-root files the agent OPENED this turn (cloud-cell agent, Task 2.8).
//
// The sidecar watches the agent's streamed tool calls (the same `readPathsOf` the desktop bridge's
// audience gate uses, acp/audience.ts: Read / Grep / NotebookRead paths and locations, and any path a
// shell command names) and, at the end of a turn, reports them to the cell with its agent token
// (`POST /api/agent/reads`). The cell keeps them per session: they are the audit's "what could have
// steered this write", and they decide the cross-canvas copy hold at the proposals door
// (apps/hub/src/write-provenance.mjs, the heuristic and its limits are written there).
//
// EVIDENCE, NOT A BOUNDARY. This sees what the sidecar can name. A shell command that reads files in a
// way a regex cannot resolve (`find … | xargs`, a script, a glob) is reported as a WIDE read, which the
// cell counts as every canvas; a session that reported nothing is wide too. An agent that hides a read
// from this tracker only widens what the cell holds.

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { readPathsOf } from '../acp/audience.ts';

/** ACP `kind` → the Claude tool name `readPathsOf` knows (for an agent that sends no tool name). */
const KIND_AS_TOOL: Readonly<Record<string, string>> = Object.freeze({
  read: 'Read',
  search: 'Grep',
  execute: 'Bash',
});

/** Shell shapes a path regex cannot resolve to files: a read the tracker reports as WIDE. */
const UNRESOLVABLE_SHELL_RE =
  /(?:^|[\s;&|(])(?:find|xargs|rg|ag|ack|python3?|node|bun|deno|perl|ruby|php)\b|\bgrep\s+(?:-[A-Za-z]*[rR]|--recursive)|\$\(|`|[*?]/;

const MAX_FILES = 2_000;
const MAX_TOOLS = 512;

export interface ReadReport {
  rels: string[];
  wide: boolean;
}

export interface ReadTracker {
  /** Feed every streamed session update. */
  feed(update: unknown): void;
  /** The reads since the last call, and start a new turn. */
  take(): ReadReport & { turn: number };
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
      const tool = name ?? (id ? names.get(id) : undefined);
      if (!tool || !u.rawInput) return;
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
      const cmd = (u.rawInput as { command?: unknown }).command;
      if (tool === 'Bash' && typeof cmd === 'string' && UNRESOLVABLE_SHELL_RE.test(cmd))
        wide = true;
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
