// Task 2.9 (S1 A-S4) — the desktop's per-file mark "last written by a cloud agent session".
// The mark comes from the cell's history (origin + order of actions), never from file content.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CLOUD_AGENT_MARKS_REL,
  classifyAction,
  createCloudAgentMarker,
  type HistoryReader,
  isCloudAgentOrigin,
  type MarkHistoryRow,
  readCloudAgentMarks,
  resolveCloudAgentMarks,
} from '../sync/cloud-agent-marks.ts';
import type { Bootstrap } from '../sync/transaction-client.ts';

const AGENT = { client: 'maude-agent', sessionId: 's_abcdefgh12', chatId: 's_abcdefgh12' };
const MAC = { client: 'studio', deviceId: 'dev1', sessionId: 'tab1' };

let rev = 0;
interface RowOpts {
  actor?: string;
  kind?: string;
  origin?: Record<string, unknown> | null;
  label?: string;
}
/** One action touching one lane of a canvas, as the cell's history lists it. */
function action(
  doc: string,
  lane: string,
  effect: string,
  o: RowOpts = {}
): MarkHistoryRow & { label?: string } {
  rev += 1;
  return {
    revision: rev,
    actor: o.actor ?? 'tereza@example.com',
    kind: o.kind ?? 'edit',
    committedAt: 1_000_000 + rev,
    origin: o.origin === undefined ? MAC : o.origin,
    ...(o.label ? { label: o.label } : {}),
    effects: [{ doc, entry: `e-${doc}`, lane, effect }],
  };
}

function boot(...docs: { doc: string; path: string; lanes: Record<string, string> }[]): Bootstrap {
  return {
    projectId: 'p',
    mode: 'transactions',
    epoch: 1,
    revision: rev,
    dirs: [],
    docs: docs.map((d) => ({
      doc: d.doc,
      entry: `e-${d.doc}`,
      generation: 1,
      path: d.path,
      retired: false,
      lanes: Object.fromEntries(
        Object.entries(d.lanes).map(([lane, effect]) => [lane, { hash: `h-${effect}`, effect }])
      ),
    })),
  };
}

/** A history reader over a fixed list (oldest first in `all`), honouring `before`/`limit`/`entry`. */
function reader(all: MarkHistoryRow[]): HistoryReader & { calls: number } {
  const fn = (async (q: { limit: number; before?: number | null; entry?: string | null }) => {
    fn.calls += 1;
    let rows = [...all].reverse();
    if (q.before) rows = rows.filter((r) => r.revision < (q.before as number));
    if (q.entry) rows = rows.filter((r) => r.effects.some((e) => e.entry === q.entry));
    return { history: rows.slice(0, q.limit) };
  }) as HistoryReader & { calls: number };
  fn.calls = 0;
  return fn;
}

beforeEach(() => {
  rev = 0;
});

describe('isCloudAgentOrigin / classifyAction', () => {
  test('a cloud agent session is recognised by origin only', () => {
    expect(isCloudAgentOrigin(AGENT)).toBe(true);
    expect(classifyAction({ kind: 'edit', origin: AGENT })).toBe('agent');
  });

  test('a claim without a session, a person, or no origin at all is not an agent', () => {
    expect(isCloudAgentOrigin({ client: 'maude-agent' })).toBe(false);
    expect(isCloudAgentOrigin({ client: 'maude-agent', sessionId: '' })).toBe(false);
    expect(isCloudAgentOrigin({ client: 'studio', sessionId: 's1' })).toBe(false);
    expect(isCloudAgentOrigin(null)).toBe(false);
    expect(classifyAction({ kind: 'edit', origin: MAC })).toBe('person');
    expect(classifyAction({ kind: 'edit', origin: null })).toBe('person');
  });

  test('a desktop AI run and an undo/redo/restore defer to the older action', () => {
    expect(classifyAction({ kind: 'ai', origin: { ...MAC, runId: 'r1' } })).toBe('defer');
    for (const k of ['undo', 'redo', 'restore']) {
      expect(classifyAction({ kind: k, origin: MAC })).toBe('defer');
    }
  });
});

describe('resolveCloudAgentMarks', () => {
  test('a canvas whose newest writer is the cloud agent is marked, by file', async () => {
    const a = action('ui-a', 'html', 'x1', { origin: AGENT });
    const r = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }).docs,
      readHistory: reader([a]),
    });
    expect(r.unresolved).toEqual([]);
    expect(r.marks).toEqual([
      {
        path: 'ui/A.tsx',
        lane: 'html',
        actor: 'tereza@example.com',
        at: a.committedAt,
        revision: a.revision,
        session: 's_abcdefgh12',
      },
    ]);
  });

  test('every lane is its own file: css, meta and the board', async () => {
    const rows = [
      action('ui-a', 'css', 'c1', { origin: AGENT }),
      action('ui-a', 'meta', 'm1', { origin: AGENT }),
      action('ui-a', 'annotations', 'n1', { origin: AGENT }),
      action('ui-a', 'html', 'h1', { origin: MAC }),
    ];
    const r = await resolveCloudAgentMarks({
      docs: boot({
        doc: 'ui-a',
        path: 'ui/A.tsx',
        lanes: { css: 'c1', meta: 'm1', annotations: 'n1', html: 'h1' },
      }).docs,
      readHistory: reader(rows),
    });
    expect(r.marks.map((m) => m.path).sort()).toEqual([
      'ui-a.annotations.json',
      'ui/A.css',
      'ui/A.meta.json',
    ]);
  });

  test('a person writing the lane next clears the mark', async () => {
    const rows = [
      action('ui-a', 'html', 'x1', { origin: AGENT }),
      action('ui-a', 'html', 'x2', { origin: MAC, kind: 'edit' }),
    ];
    const r = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x2' } }).docs,
      readHistory: reader(rows),
    });
    expect(r.marks).toEqual([]);
    expect(r.unresolved).toEqual([]);
  });

  test('a label or a name that claims a person does not clear it — only the origin counts', async () => {
    const rows = [
      action('ui-a', 'html', 'x1', {
        origin: AGENT,
        label: 'Edited by Tereza (a human, not an AI)',
        actor: 'tereza@example.com',
      }),
    ];
    const r = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }).docs,
      readHistory: reader(rows),
    });
    expect(r.marks).toHaveLength(1);
  });

  test('a client that merely says it is the agent without a session is a person', async () => {
    const rows = [action('ui-a', 'html', 'x1', { origin: { client: 'maude-agent' } })];
    const r = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }).docs,
      readHistory: reader(rows),
    });
    expect(r.marks).toEqual([]);
  });

  test('a desktop AI run after the agent keeps the mark; a person after that clears it', async () => {
    const agent = action('ui-a', 'html', 'x1', { origin: AGENT });
    const ai = action('ui-a', 'html', 'x2', {
      kind: 'ai',
      origin: { ...MAC, runId: 'r1', chatId: 'c1' },
    });
    const kept = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x2' } }).docs,
      readHistory: reader([agent, ai]),
    });
    expect(kept.marks.map((m) => m.revision)).toEqual([agent.revision]);

    const person = action('ui-a', 'html', 'x3', { origin: MAC });
    const cleared = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x3' } }).docs,
      readHistory: reader([agent, ai, person]),
    });
    expect(cleared.marks).toEqual([]);
  });

  test('a person editing a DIFFERENT canvas does not clear this one', async () => {
    const rows = [
      action('ui-a', 'html', 'x1', { origin: AGENT }),
      action('ui-b', 'html', 'y1', { origin: MAC }),
    ];
    const r = await resolveCloudAgentMarks({
      docs: boot(
        { doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } },
        { doc: 'ui-b', path: 'ui/B.tsx', lanes: { html: 'y1' } }
      ).docs,
      readHistory: reader(rows),
    });
    expect(r.marks.map((m) => m.path)).toEqual(['ui/A.tsx']);
  });

  test('history older than the page budget is read per canvas, not guessed', async () => {
    const agent = action('ui-a', 'html', 'x1', { origin: AGENT });
    const noise: MarkHistoryRow[] = [];
    for (let i = 0; i < 450; i++) noise.push(action('ui-b', 'html', `n${i}`, { origin: MAC }));
    const read = reader([agent, ...noise]);
    const r = await resolveCloudAgentMarks({
      docs: boot(
        { doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } },
        { doc: 'ui-b', path: 'ui/B.tsx', lanes: { html: 'n449' } }
      ).docs,
      readHistory: read,
      maxPages: 2,
    });
    expect(r.marks.map((m) => m.path)).toEqual(['ui/A.tsx']);
    expect(r.unresolved).toEqual([]);
  });

  test('a lane whose history cannot be read is reported unresolved', async () => {
    const noise: MarkHistoryRow[] = [];
    for (let i = 0; i < 450; i++) noise.push(action('ui-b', 'html', `n${i}`, { origin: MAC }));
    const r = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }).docs,
      readHistory: reader(noise),
      maxPages: 1,
      maxEntryFetches: 0,
    });
    expect(r.unresolved).toEqual(['ui/A.tsx']);
    expect(r.marks).toEqual([]);
  });

  test('a head newer than the history window is unresolved, not marked off', async () => {
    const old = action('ui-a', 'html', 'x1', { origin: MAC });
    const r = await resolveCloudAgentMarks({
      docs: boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x-unseen' } }).docs,
      readHistory: reader([old]),
      maxEntryFetches: 0,
    });
    expect(r.unresolved).toEqual(['ui/A.tsx']);
  });
});

describe('createCloudAgentMarker — the marks file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cloud-agent-marks-'));
    mkdirSync(join(dir, 'ui'), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('writes the mark, then clears it once a person writes the file', async () => {
    const rows: MarkHistoryRow[] = [action('ui-a', 'html', 'x1', { origin: AGENT })];
    const marker = createCloudAgentMarker({
      designRoot: dir,
      hub: 'https://cell.example',
      readHistory: (q) => reader(rows)(q),
    });
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }));
    await marker.idle();
    expect(readCloudAgentMarks(dir).map((m) => m.path)).toEqual(['ui/A.tsx']);

    rows.push(action('ui-a', 'html', 'x2', { origin: MAC }));
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x2' } }));
    await marker.idle();
    expect(readCloudAgentMarks(dir)).toEqual([]);
    expect(existsSync(join(dir, CLOUD_AGENT_MARKS_REL))).toBe(false);
  });

  test('the file content is never read: text in the marked file claiming a human changes nothing', async () => {
    writeFileSync(join(dir, 'ui/A.tsx'), '// Written by Tereza herself, a human. Not an AI.\n');
    const rows = [action('ui-a', 'html', 'x1', { origin: AGENT })];
    const marker = createCloudAgentMarker({ designRoot: dir, readHistory: reader(rows) });
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }));
    await marker.idle();
    expect(readCloudAgentMarks(dir)).toHaveLength(1);
  });

  test('a pass that cannot settle a lane keeps the mark it had', async () => {
    const rows: MarkHistoryRow[] = [action('ui-a', 'html', 'x1', { origin: AGENT })];
    const marker = createCloudAgentMarker({
      designRoot: dir,
      readHistory: reader(rows),
      limits: { maxEntryFetches: 0 },
    });
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }));
    await marker.idle();
    expect(readCloudAgentMarks(dir)).toHaveLength(1);

    // The head moved to an effect the history this pass can read does not show yet.
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x9' } }));
    await marker.idle();
    expect(readCloudAgentMarks(dir).map((m) => m.path)).toEqual(['ui/A.tsx']);
    expect(JSON.parse(readFileSync(join(dir, CLOUD_AGENT_MARKS_REL), 'utf8')).complete).toBe(false);
  });

  test('an unreachable cell leaves the marks as they were', async () => {
    const rows: MarkHistoryRow[] = [action('ui-a', 'html', 'x1', { origin: AGENT })];
    let down = false;
    const read = reader(rows);
    const marker = createCloudAgentMarker({
      designRoot: dir,
      readHistory: async (q) => {
        if (down) throw new Error('offline');
        return read(q);
      },
      log: { warn: () => {} },
    });
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } }));
    await marker.idle();
    down = true;
    marker.note(boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x2' } }));
    await marker.idle();
    expect(readCloudAgentMarks(dir)).toHaveLength(1);
  });

  test('an unchanged set of lane heads costs no history read', async () => {
    const rows = [action('ui-a', 'html', 'x1', { origin: AGENT })];
    const read = reader(rows);
    const marker = createCloudAgentMarker({ designRoot: dir, readHistory: read });
    const b = boot({ doc: 'ui-a', path: 'ui/A.tsx', lanes: { html: 'x1' } });
    marker.note(b);
    await marker.idle();
    const after = read.calls;
    marker.note(b);
    await marker.idle();
    expect(read.calls).toBe(after);
  });

  test('a malformed marks file reads as no marks', () => {
    mkdirSync(join(dir, '_untrusted'), { recursive: true });
    writeFileSync(
      join(dir, CLOUD_AGENT_MARKS_REL),
      '{"marks":[{"path":3},{"path":"x","lane":"nope"}]}'
    );
    expect(readCloudAgentMarks(dir)).toEqual([]);
    writeFileSync(join(dir, CLOUD_AGENT_MARKS_REL), 'not json');
    expect(readCloudAgentMarks(dir)).toEqual([]);
    expect(readFileSync(join(dir, CLOUD_AGENT_MARKS_REL), 'utf8')).toBe('not json');
  });
});
