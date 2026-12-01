// Plan feature-cloud-cell-agent-byok, Task 2.9 (S1 A-S4, chain C3) — the desktop hop of the trifecta.
//
// A cloud agent session writes canvases into the project; the file plane and the accepted-revisions
// link carry them to every member's Mac, where the desktop AI may have web on and the Mac's files.
// The cloud design contained the agent's egress; this is where that containment would otherwise be
// undone one hop later. So a Mac keeps a MARK per file whose newest writer was a cloud agent session,
// and the desktop chat reads the marks to tell the agent what it is about to read.
//
// WHERE THE MARK COMES FROM — the cell's own record, never the file.
//   Each lane of a canvas document has a head `effect` in the project bootstrap; the action that made
//   that effect is in the cell's history, with the envelope origin the cell stored (`origin.client`,
//   `origin.sessionId`) and the actor. The mark is derived from that and from nothing else: a body that
//   says "written by Tereza" changes nothing, a comment, label or file name changes nothing.
//
// WHEN IT CLEARS — a person writes the lane next.
//   Walking the lane's actions newest first: an agent session's action marks it; a person's action
//   clears it; a desktop AI run's action (kind `ai`, not a cloud session) and an undo / redo / restore
//   do not decide — what such an action wrote still derives from what came before it, so the walk goes
//   on to the older action. Running out of history without a verdict leaves the mark OFF only when the
//   cell said the history is complete; otherwise the lane is "unresolved" and is looked up per canvas.
//
// WHAT IT TRUSTS — one predicate, `isCloudAgentOrigin`.
//   Today the cell stores the origin the sender declared (`client: 'maude-agent'` + a session id, set
//   by agent-mode/checkout.ts). A write the agent made with its own tools, without that origin, reads as
//   a person's. That is the hub-side half of Task 2.8 (the cell stamps the channel from the token, not
//   from the body); when it lands, this predicate is the one place to extend (see the hand-back).
//
// WHERE IT LIVES — `<designRoot>/_untrusted/cloud-agent.json`, beside the INDEX the sync already keeps
//   for every synced file. `_untrusted/` is per-machine runtime state: never synced (`isRuntimeStateRel`),
//   ignored by git, and not a path the desktop AI may write. The ACP side reads it per turn
//   (`acp/cloud-agent-provenance.ts`).

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { canvasSlugFromRel } from '../canvas-slug.ts';
import type { Bootstrap } from './transaction-client.ts';

/** The marks file, designRoot-relative. */
export const CLOUD_AGENT_MARKS_REL = '_untrusted/cloud-agent.json';

/** The lanes whose bytes a desktop agent reads as context (comments are read through their own verb). */
const MARKED_LANES = ['html', 'css', 'meta', 'annotations'] as const;
type MarkedLane = (typeof MARKED_LANES)[number];

/** How far to read: pages of the cell's history, then one canvas at a time. */
const PAGE = 200;
const MAX_PAGES = 5;
const MAX_ENTRY_FETCHES = 30;
const ENTRY_WINDOW = 100;

export interface CloudAgentMark {
  /** The file, designRoot-relative, posix. */
  path: string;
  lane: MarkedLane;
  /** The actor the cell recorded (a person's account — the agent acts as them). Display only. */
  actor: string;
  /** When the cell committed the write (ms). */
  at: number;
  /** The cell revision of that write. */
  revision: number;
  /** The agent session that made it (`origin.sessionId`), when the cell kept one. */
  session?: string;
  /** The agent acted for this Mac's own account ("your AI"), not a teammate. */
  mine?: true;
}

export interface CloudAgentMarksFile {
  v: 1;
  updatedAt: number;
  hub?: string;
  /** False when some lane could not be resolved this pass (cell unreachable, history too long). */
  complete: boolean;
  marks: CloudAgentMark[];
}

/** The part of a history row this module reads. */
export interface MarkHistoryRow {
  revision: number;
  actor: string;
  kind: string;
  committedAt: number;
  origin?: Record<string, unknown> | null;
  effects: { doc: string | null; entry?: string | null; lane: string; effect?: string }[];
}

export type HistoryReader = (q: {
  limit: number;
  before?: number | null;
  entry?: string | null;
}) => Promise<{ history: MarkHistoryRow[] }>;

/**
 * Was this action made by a cloud agent session? The ONE predicate. It reads the stored envelope
 * origin and nothing else — not the label, not the content, not the actor (the agent acts as a person).
 */
export function isCloudAgentOrigin(origin: unknown): boolean {
  if (!origin || typeof origin !== 'object') return false;
  const o = origin as Record<string, unknown>;
  return o.client === 'maude-agent' && typeof o.sessionId === 'string' && o.sessionId.length > 0;
}

export type ActionClass = 'agent' | 'person' | 'defer';

/** Neither made nor cleared by a person's own hand: it re-applies or derives from older content. */
const DEFERRING_KINDS = new Set(['undo', 'redo', 'restore']);

/**
 * `agent` marks, `person` clears, `defer` goes on to the older action. A desktop AI run is a deferral:
 * it read the marked file, so what it wrote is still derived from it.
 */
export function classifyAction(a: Pick<MarkHistoryRow, 'kind' | 'origin'>): ActionClass {
  if (isCloudAgentOrigin(a.origin)) return 'agent';
  if (a.kind === 'ai' || DEFERRING_KINDS.has(a.kind)) return 'defer';
  return 'person';
}

interface LaneHead {
  doc: string;
  entry: string;
  path: string;
  lane: MarkedLane;
  effect: string | null;
}

type Verdict = { mark: CloudAgentMark | null } | { unresolved: true };

const touches = (row: MarkHistoryRow, h: LaneHead): boolean =>
  row.effects.some((e) => e.lane === h.lane && (e.entry ? e.entry === h.entry : e.doc === h.doc));

/** A lane's verdict from the actions that touched it, newest first. `more`: the list stops short of the start. */
function walk(h: LaneHead, rows: readonly MarkHistoryRow[], more: boolean): Verdict {
  const chain = rows.filter((r) => touches(r, h));
  if (chain.length === 0) return more ? { unresolved: true } : { mark: null };
  // The newest action must be the one that made the head; otherwise the list is older than the head.
  const first = chain[0] as MarkHistoryRow;
  if (h.effect) {
    const named = first.effects.some((e) => e.lane === h.lane && e.effect !== undefined);
    if (named && !first.effects.some((e) => e.lane === h.lane && e.effect === h.effect)) {
      return { unresolved: true };
    }
  }
  for (const r of chain) {
    const c = classifyAction(r);
    if (c === 'person') return { mark: null };
    if (c === 'agent') {
      return {
        mark: {
          path: '',
          lane: h.lane,
          actor: r.actor,
          at: r.committedAt,
          revision: r.revision,
          ...(typeof r.origin?.sessionId === 'string' ? { session: r.origin.sessionId } : {}),
        },
      };
    }
  }
  return more ? { unresolved: true } : { mark: null };
}

/** The file a lane of the canvas at `rel` lives in, designRoot-relative. */
export function laneFile(rel: string, lane: MarkedLane): string {
  const body = /\.(tsx|html)$/i;
  if (lane === 'html') return rel;
  if (lane === 'css') return rel.replace(body, '.css');
  if (lane === 'meta') return rel.replace(body, '.meta.json');
  return `${canvasSlugFromRel(rel, '')}.annotations.json`;
}

function headsOf(docs: Bootstrap['docs']): LaneHead[] {
  const out: LaneHead[] = [];
  for (const d of docs) {
    if (d.retired || typeof d.path !== 'string' || !d.entry) continue;
    for (const lane of MARKED_LANES) {
      const head = d.lanes?.[lane];
      if (!head) continue;
      out.push({
        doc: d.doc,
        entry: d.entry,
        path: d.path,
        lane,
        effect: typeof head.effect === 'string' ? head.effect : null,
      });
    }
  }
  return out;
}

/**
 * Which files the cell's agent sessions wrote last. Pure over `readHistory`: pages the project's
 * history newest first until every lane head has a verdict (or the page budget ends), then asks per
 * canvas for the rest, up to a cap. A lane that still has no verdict is reported, never guessed off.
 */
export async function resolveCloudAgentMarks(input: {
  docs: Bootstrap['docs'];
  readHistory: HistoryReader;
  /** This Mac's own actor (`bootstrap.you.actor`): marks the agent made for it say "your AI". */
  you?: string | null;
  maxPages?: number;
  maxEntryFetches?: number;
}): Promise<{ marks: CloudAgentMark[]; unresolved: string[] }> {
  const heads = headsOf(input.docs);
  const verdicts = new Map<LaneHead, Verdict>();
  if (heads.length === 0) return { marks: [], unresolved: [] };

  let rows: MarkHistoryRow[] = [];
  let more = false;
  let before: number | null = null;
  for (let page = 0; page < (input.maxPages ?? MAX_PAGES); page++) {
    const got: MarkHistoryRow[] = (await input.readHistory({ limit: PAGE, before })).history;
    rows = rows.concat(got);
    more = got.length >= PAGE;
    const last: MarkHistoryRow | undefined = got[got.length - 1];
    if (!more || !last) break;
    before = last.revision;
    let allDecided = true;
    for (const h of heads) {
      const v = walk(h, rows, true);
      if ('unresolved' in v) {
        allDecided = false;
        break;
      }
    }
    if (allDecided) break;
  }
  for (const h of heads) verdicts.set(h, walk(h, rows, more));

  let fetches = 0;
  const perEntry = new Map<string, MarkHistoryRow[]>();
  for (const h of heads) {
    const v = verdicts.get(h) as Verdict;
    if (!('unresolved' in v)) continue;
    if (fetches >= (input.maxEntryFetches ?? MAX_ENTRY_FETCHES) && !perEntry.has(h.entry)) continue;
    let list = perEntry.get(h.entry);
    if (!list) {
      fetches += 1;
      list = (await input.readHistory({ limit: ENTRY_WINDOW, entry: h.entry })).history;
      perEntry.set(h.entry, list);
    }
    verdicts.set(h, walk(h, list, list.length >= ENTRY_WINDOW));
  }

  const marks: CloudAgentMark[] = [];
  const unresolved: string[] = [];
  for (const [h, v] of verdicts) {
    if ('unresolved' in v) unresolved.push(laneFile(h.path, h.lane));
    else if (v.mark) {
      marks.push({
        ...v.mark,
        path: laneFile(h.path, h.lane),
        ...(input.you && v.mark.actor === input.you ? { mine: true as const } : {}),
      });
    }
  }
  marks.sort((a, b) => b.at - a.at || a.path.localeCompare(b.path));
  return { marks, unresolved };
}

// ---------------------------------------------------------------------------------- the marks file

export function writeCloudAgentMarks(
  designRoot: string,
  marks: readonly CloudAgentMark[],
  o: { hub?: string; complete: boolean; now?: number }
): void {
  const file = path.join(designRoot, CLOUD_AGENT_MARKS_REL);
  try {
    if (marks.length === 0 && o.complete) {
      rmSync(file, { force: true });
      return;
    }
    const body: CloudAgentMarksFile = {
      v: 1,
      updatedAt: o.now ?? Date.now(),
      ...(o.hub ? { hub: o.hub } : {}),
      complete: o.complete,
      marks: [...marks],
    };
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(body)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch {
    /* best-effort — a failed mark write never reaches the sync path */
  }
}

/** The marks on disk, shape-checked. Anything malformed is dropped, never trusted. */
export function readCloudAgentMarks(designRoot: string): CloudAgentMark[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path.join(designRoot, CLOUD_AGENT_MARKS_REL), 'utf8'));
  } catch {
    return [];
  }
  const list = (raw as { marks?: unknown } | null)?.marks;
  if (!Array.isArray(list)) return [];
  const out: CloudAgentMark[] = [];
  for (const m of list.slice(0, 2000)) {
    if (!m || typeof m !== 'object') continue;
    const x = m as Record<string, unknown>;
    if (typeof x.path !== 'string' || !x.path || x.path.length > 512) continue;
    if (!(MARKED_LANES as readonly unknown[]).includes(x.lane)) continue;
    if (typeof x.actor !== 'string') continue;
    out.push({
      path: x.path,
      lane: x.lane as MarkedLane,
      actor: x.actor.slice(0, 200),
      at: Number.isFinite(x.at) ? (x.at as number) : 0,
      revision: Number.isSafeInteger(x.revision) ? (x.revision as number) : 0,
      ...(typeof x.session === 'string' ? { session: x.session.slice(0, 128) } : {}),
      ...(x.mine === true ? { mine: true as const } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------- the runtime

export interface CloudAgentMarker {
  /** A bootstrap was answered: recompute when a lane head moved. Never throws, never blocks. */
  note(b: Bootstrap): void;
  /** Settles once the pass in flight (and the one queued behind it) is done. Tests. */
  idle(): Promise<void>;
}

/**
 * Keeps the marks file current. A pass runs when the set of lane heads differs from the last pass's,
 * one at a time, with at most one queued behind it — a burst of bootstraps costs one extra pass.
 */
export function createCloudAgentMarker(opts: {
  designRoot: string;
  hub?: string;
  readHistory: HistoryReader;
  /** Read budget of one pass (tests tighten it). */
  limits?: { maxPages?: number; maxEntryFetches?: number };
  now?: () => number;
  log?: Pick<Console, 'warn'>;
}): CloudAgentMarker {
  let lastKey: string | null = null;
  let running: Promise<void> | null = null;
  let queued: Bootstrap | null = null;

  const keyOf = (b: Bootstrap): string =>
    headsOf(b.docs)
      .map((h) => `${h.doc}\0${h.lane}\0${h.effect ?? ''}`)
      .sort()
      .join('\n');

  async function pass(b: Bootstrap): Promise<void> {
    const key = keyOf(b);
    if (key === lastKey) return;
    try {
      const { marks, unresolved } = await resolveCloudAgentMarks({
        docs: b.docs,
        readHistory: opts.readHistory,
        you: b.you?.actor ?? null,
        ...opts.limits,
      });
      // A lane this pass could not settle keeps the mark it had: not knowing is not a person's edit.
      const open = new Set(unresolved);
      const kept = open.size
        ? readCloudAgentMarks(opts.designRoot).filter((m) => open.has(m.path))
        : [];
      writeCloudAgentMarks(opts.designRoot, [...marks, ...kept], {
        ...(opts.hub ? { hub: opts.hub } : {}),
        complete: unresolved.length === 0,
        ...(opts.now ? { now: opts.now() } : {}),
      });
      // An incomplete pass is retried on the next bootstrap even when no head moved.
      lastKey = unresolved.length === 0 ? key : null;
    } catch (err) {
      lastKey = null;
      opts.log?.warn(`[sync] cloud-agent marks not refreshed: ${(err as Error)?.message ?? err}`);
    }
  }

  function drive(b: Bootstrap): void {
    if (running) {
      queued = b;
      return;
    }
    running = pass(b).finally(() => {
      running = null;
      const next = queued;
      queued = null;
      if (next) drive(next);
    });
  }

  return {
    note: (b) => drive(b),
    async idle() {
      while (running) await running;
    },
  };
}
