// routes/edit.ts — `POST /_api/edit-op` (S2.1; contract client/v2/contracts/S2-edit-ops.md).
//
// The ONE dispatch route for S2's structural writes and S3's links: the op name is the registry
// action id, the writers are pure (`edit-ops/<op>.ts`), the order of refusals is the dispatcher's
// (`edit-ops/dispatch.ts`). MAIN ORIGIN ONLY — in neither canvas allowlist; the untrusted canvas
// iframe asks through the shell (`dgn:'edit-op'`, client/hooks/use-canvas-bridge.jsx) and the
// shell pins `file` to the active canvas. `readOnly: 'refused'`: a viewer, a Can comment session
// and a format-gated project get the read-only gate's 403 before this handler runs (minRole edit).
//
// One request = one file write = one kernel action (V2-1.5). Writes to one file are serialized.
//
// S2.10b — on an op-log home (`ctx.syncControl.current().proposeLanes`: the local home, or a hub link in
// accepted mode) the source AND the op's layout lane are ONE proposal, so a copy with its place, or an
// artboard moved to the trash with its entry, is one action / one ⌘Z / one Version history row — the
// pattern of routes/annotations.ts `proposerFor` and api.ts `moveArtboardsWithRider`:
//   - accepted mode: the project decides first; a refusal writes nothing; then the files are written raw
//     (no per-lane hooks, which would propose each lane on its own);
//   - the local home: the ordinary writes, then the proposal records both lanes as one action.
// An op that writes no layout keeps the ordinary source path (watcher / source-written import). Elsewhere
// (a legacy link, no link) nothing changes: one write, one legacy revert record.
//
// S2.10c — an artboard moved to the trash takes its annotations with it (S1-trash.md §2): the board's
// members (annotations/artboard-members.ts) are the action's THIRD lane, so ⌘Z brings them back with
// the board and the Trash's Restore (the S1.13 splice) does too. Only where the trash is one action:
// on a legacy link they stay where they are, as the layout entry does (a member left behind is inert).

import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { frameSubjectOf } from '../access/frame.ts';
import type { Access } from '../access/scope.ts';
import type { RunRegistry } from '../ai/runs.ts';
import { saveHold, withSaveRequest } from '../ai/save-hold.ts';
import { artboardMembers } from '../annotations/artboard-members.ts';
import { canonicalAnnotations } from '../annotations/board-text.ts';
import { type Op as AnnotationOp, applyOps } from '../annotations/ops.ts';
import { parseBoard, serializeBoard } from '../annotations/schema.ts';
import type { LaneChange, LanesOutcome } from '../api.ts';
import { ownComponents } from '../canvas-edit.ts';
import { canvasSlugFromRel } from '../canvas-slug.ts';
import { listPickerComponents, systemForPicker } from '../ds/component-list.ts';
import { instanceInfoFor, pickerItems } from '../ds/instance-info.ts';
import { CLIP_EDIT_VERBS } from '../edit-ops/clip/index.ts';
import {
  dispatchEditOp,
  type LandOutcome,
  type LandPlan,
  STALE_MESSAGE,
  statusOf,
} from '../edit-ops/dispatch.ts';
import {
  hasLayoutChange,
  type LayoutEntry,
  layoutEntriesOf,
  mergeLayout,
  nextMetaText,
} from '../edit-ops/layout-patch.ts';
import type { ReferenceLanes } from '../edit-ops/references.ts';
import { createWriteLog, type WriteLog } from '../edit-ops/revert.ts';
import { type ClipScope, type EditOp, type LayoutPatch, MAX_BODY } from '../edit-ops/types.ts';
import { moduleOwningId } from '../imported-module-ids.ts';
import { sourceHold, type WriteHold } from '../sync/write-hold.ts';
import { isWorkspaceMode } from '../workspace-mode.ts';
import { heldByAi } from './agent.ts';
import { createPhotoEveryUseRoutes, type PhotoEveryUseDeps } from './photo-every-use.ts';
import type { RouteSpec } from './table.ts';

/** The canvas's own components, by name; [] when the file cannot be read. */
function ownComponentsOf(file: string): string[] {
  try {
    return ownComponents(file, readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** How long a hub proposal is awaited before the answer says `queued` (as S4.7 / S2.9b). */
const ANSWER_WAIT_MS = 8_000;

/** The op-log home's half the route uses (`SyncRuntime.proposeLanes`, the local home's). */
export interface EditLanesRuntime {
  proposeLanes?(
    slug: string,
    lanes: LaneChange[],
    o: {
      kind: string;
      label: string;
      origin?: { trashed?: Array<{ artboard: string; label?: string }> };
    }
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string; actionId?: string }> | null;
  acceptedMode?(): boolean;
}

export interface EditRouteDeps {
  /** S11.17 — a write the full disk refused waits here (default: the studio's one hold) */
  hold?: WriteHold;
  designRoot: string;
  /** `.design` — a `file` may carry it as a prefix */
  designRel: string;
  repoRoot: string;
  /** `activity:suppress` / `activity:unsuppress` on the studio bus (the base announcement) */
  emit(event: string, payload?: unknown): void;
  /** the pre-op snapshot for /design:rollback (best effort) */
  snapshot?(rel: string, before: string, reason: string): Promise<unknown>;
  /** THE run registry — AI holds (V2-1.15 §4 #13) */
  runs?: RunRegistry;
  /** accepted-revisions mode: the action a write became, by repo-relative path + bytes */
  actionFor?(repoRel: string, after: string): string | null;
  /** S2.2b — comments + board of a canvas (`createReferenceLanes`): `element.set-id` moves its
   *  references there. Absent = a rename with references to move is refused. */
  references?: ReferenceLanes;
  /**
   * S2.10 — the layout lane's own reader / writer (`api.loadCanvasMeta` / `api.patchCanvasMeta`, which
   * fire the `onMetaChanged` hook and the cell announce like a drag does). `file` is repo-relative
   * (`.design/ui/Foo.tsx`). Absent: an op's positions are not written and the source still is.
   */
  meta?: {
    load(file: string): Promise<Record<string, unknown> | null>;
    patch(file: string, patch: Record<string, unknown>): Promise<unknown>;
    /**
     * S2.10b — write the versioned `.meta.json` text (`api.writeCanvasMetaText`). `hooks: false` skips
     * the `onMetaChanged` hook (an accepted-mode action already carries the lane); the announce runs.
     */
    writeText?(
      file: string,
      nextText: string,
      baseText: string | null,
      o: { hooks: boolean }
    ): Promise<unknown>;
  };
  /** S2.10b — `ctx.syncControl.current()`: the hub runtime, the local home, or null. */
  control?: () => EditLanesRuntime | null | undefined;
  /**
   * S2.10c — the canvas's annotation board (`api.readBoard` / `api.applyAnnotationOps`): an artboard
   * moved to the trash takes its members along. `apply` with `hooks: false` writes the file only (an
   * accepted-mode action already carries the lane); `hooks: true` is the canvas op path (a live room's
   * replica, the change hooks). Absent: the board file beside the canvas, read and written directly.
   */
  board?: {
    read(file: string): Promise<{ ok: true; text: string | null } | { ok: false; error: string }>;
    apply(file: string, ops: readonly AnnotationOp[], o: { hooks: boolean }): Promise<unknown>;
  };
  /** tests only: the clock `last_modified` is stamped with */
  now?: () => Date;
  /**
   * The session's access (http.ts `accessOf`). `GET /_api/ds/components` is minRole edit: without it
   * the route refuses everyone (fail closed — a hidden row is never the only gate).
   */
  access?: (req: Request) => Access;
  /** tests only: an op table instead of `EDIT_OPS` */
  ops?: readonly EditOp[];
  log?: WriteLog;
  /**
   * S8.15 — Apply to every use (`routes/photo-every-use.ts`): its per-canvas writes go through THIS route's
   * serialized writer, so each canvas lands one action like any edit-op. Absent: the route answers 404.
   */
  photoEveryUse?: Omit<PhotoEveryUseDeps, 'runEditOp'>;
}

/** designRoot-relative `.tsx` path of an existing canvas inside the design root, or null. */
export function resolveCanvasRel(
  designRoot: string,
  designRel: string,
  file: string
): string | null {
  let p = file.replace(/\\/g, '/').replace(/^\/+/, '');
  const dr = designRel.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
  if (dr && p.startsWith(`${dr}/`)) p = p.slice(dr.length + 1);
  if (!p.endsWith('.tsx')) p = `${p}.tsx`;
  if (p.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  // Runtime state is never a canvas (DDR-115: `_history/`, `_draw/`, …).
  if (p.startsWith('_')) return null;
  try {
    const root = realpathSync(designRoot);
    const real = realpathSync(path.join(designRoot, ...p.split('/')));
    if (!real.startsWith(root + path.sep) || !statSync(real).isFile()) return null;
    return path.relative(root, real).split(path.sep).join('/');
  } catch {
    return null;
  }
}

/** A home's refusal, in the dispatcher's words. */
function refusalOf(code: string | undefined): LandOutcome {
  if (code === 'forbidden' || code === 'not-in-scope')
    return { ok: false, code: 'forbidden', message: 'You can look here; ask to edit.' };
  if (code === 'base-conflict' || code === 'stale')
    return { ok: false, code: 'stale', message: STALE_MESSAGE };
  if (code === 'lease-fenced')
    return { ok: false, code: 'held-by-ai', message: "This artboard is AI's until it's done" };
  return { ok: false, code: 'invalid', message: 'That edit did not go through; try again.' };
}

/** The legacy `/_api/clip-edit` body (`{canvas, artboardId?, stableId, contentHash?, verb, …}`) as
 *  an edit-op request, or null when its verb has no op. Every other key rides along as a param. */
export function clipEditToEditOp(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { canvas, artboardId, verb, ...rest } = body as Record<string, unknown>;
  const op = typeof verb === 'string' ? CLIP_EDIT_VERBS.get(verb) : undefined;
  if (!op) return null;
  const params: Record<string, unknown> = { ...rest };
  if (typeof artboardId === 'string' && artboardId) params.artboard = artboardId;
  return { file: canvas, op, targets: [], params };
}

export function createEditRoutes(deps: EditRouteDeps): RouteSpec[] {
  const log = deps.log ?? createWriteLog();
  const chains = new Map<string, Promise<unknown>>();
  const abs = (rel: string) => path.join(deps.designRoot, ...rel.split('/'));
  /** An op's positions → `meta.layout.artboards[]`, merged with what is there (other layout keys stay). */
  const writeLayout = async (rel: string, patch: LayoutPatch): Promise<void> => {
    const meta = deps.meta;
    if (!meta) return;
    const file = path.posix.join(deps.designRel.replace(/\\/g, '/'), rel);
    const layout = ((await meta.load(file)) ?? {}).layout;
    const rec = layout && typeof layout === 'object' && !Array.isArray(layout) ? layout : {};
    await meta.patch(file, {
      layout: { ...rec, artboards: mergeLayout(layoutEntriesOf(layout), patch) },
    });
  };
  const readText = (rel: string): string | null => {
    try {
      return readFileSync(abs(rel), 'utf8');
    } catch {
      return null;
    }
  };
  const hold = deps.hold ?? sourceHold();
  /** The canvas source as this lane sees it: the held bytes while the disk is full (S11.17), else disk. */
  const readSource = (rel: string): string | null => {
    // p8-a1-save-hold — a person's save held behind an AI interpreter call is what the file WILL hold
    const waiting = saveHold().read(abs(rel));
    if (waiting !== undefined) return waiting;
    const held = hold.read(abs(rel));
    if (held !== undefined) return typeof held === 'string' ? held : new TextDecoder().decode(held);
    try {
      return readFileSync(abs(rel), 'utf8');
    } catch {
      return null;
    }
  };
  /**
   * The source write every path shares: announce the base, the bytes, the /design:rollback snapshot.
   * S11.17 — a full disk HOLDS the bytes (sync/write-hold.ts) instead of failing the edit; `announce`
   * then runs when they land, not now. Resolves true when the bytes are on disk.
   * S2.20b — `rowLine` (with `announce`): the bytes are said BEFORE they land too (`source-writing`, the
   * local home's note), so a ⌘Z or the watcher arriving before `announce` (the snapshot is written in
   * between) finds the person's edit, never an `outside` change (p8-e2e-fix-r9).
   */
  const writeSource = async (
    rel: string,
    before: string,
    after: string,
    label: string,
    announce?: () => void,
    rowLine?: string,
    /** p8-a1-save-hold — false: an action the home records itself (`land`), never held */
    mayHold = true
  ): Promise<boolean> => {
    // p8-a1-save-hold — a person's save to a file a running interpreter call names waits until the
    // call is done (+ settle) and lands as theirs (ai/save-hold.ts); nothing is said now
    if (mayHold && saveHold().holds(abs(rel))) {
      saveHold().hold(abs(rel), after, { base: before, label: rowLine ?? label });
      return false;
    }
    // written straight through: what is held for the file is in `after` already (it was read through)
    if (!mayHold) saveHold().drop(abs(rel));
    deps.emit('activity:suppress', rel);
    if (announce)
      // p8-e2e-fix-r12: with the bytes it replaces, so the local home can chain two writes said before one read
      deps.emit('source-writing', {
        rel,
        content: after,
        base: before,
        ...(rowLine ? { label: rowLine } : {}),
      });
    let landed: boolean;
    try {
      landed = !(await hold.put(abs(rel), after, announce ? { onLanded: announce } : {})).held;
    } catch (e) {
      deps.emit('activity:unsuppress', rel);
      // F5: the bytes never landed — take the early note back, or a later outside write of the
      // same bytes within WRITE_NOTE_MS would be recorded as the person's edit
      if (announce) deps.emit('source-write-failed', { rel, content: after });
      throw e;
    }
    try {
      await deps.snapshot?.(rel, before, label);
    } catch {
      /* snapshot best-effort */
    }
    return landed;
  };
  // S2.10c — the board (header). Without `deps.board`: `<designRoot>/<slug>.annotations.json` directly.
  const boardAbs = (slug: string) => path.join(deps.designRoot, `${slug}.annotations.json`);
  const readBoard = async (
    file: string,
    slug: string
  ): Promise<{ ok: true; text: string | null } | { ok: false; error: string }> => {
    if (deps.board) return deps.board.read(file);
    let raw: string;
    try {
      raw = readFileSync(boardAbs(slug), 'utf8');
    } catch {
      return { ok: true, text: null };
    }
    const text = canonicalAnnotations(raw);
    return text === null ? { ok: false, error: 'not a board' } : { ok: true, text };
  };
  const applyBoard = async (
    file: string,
    slug: string,
    ops: readonly AnnotationOp[],
    hooks: boolean
  ) => {
    if (deps.board) return void (await deps.board.apply(file, ops, { hooks }));
    const read = await readBoard(file, slug);
    if (!read.ok) return;
    const els = read.text ? parseBoard(read.text).elements : [];
    const r = applyOps(new Map(els.map((e) => [e.id, e])), ops);
    if (r.touched.size) await Bun.write(boardAbs(slug), serializeBoard([...r.state.values()]));
  };
  /** The members of the trashed artboards out of the board: the lane, and the ops that make it. */
  const boardWithout = async (file: string, slug: string, artboards: string[]) => {
    const read = await readBoard(file, slug);
    // An unreadable board is never rewritten (it would erase it): its members stay behind.
    if (!read.ok || !read.text) return null;
    const els = parseBoard(read.text).elements;
    const gone = artboardMembers(els, artboards);
    if (!gone.size) return null;
    const ops: AnnotationOp[] = [...gone].map((id) => ({ op: 'delete', id }));
    const r = applyOps(new Map(els.map((e) => [e.id, e])), ops);
    return { before: read.text, after: serializeBoard([...r.state.values()]), ops };
  };
  /** S2.10b — one action on an op-log home (header); null = no such home, the legacy path runs. */
  const land = async (p: LandPlan): Promise<LandOutcome | null> => {
    const rt = deps.control?.();
    if (!rt?.proposeLanes) return null;
    // A hub runtime answers `acceptedMode`; one that is not in it is a legacy link (the local home
    // has no such mode: it is always an op log).
    const accepted = rt.acceptedMode?.();
    if (accepted === false) return null;
    const metaRel = p.rel.replace(/\.tsx$/i, '.meta.json');
    const metaBefore = hasLayoutChange(p.layout) ? readText(metaRel) : null;
    const metaAfter = hasLayoutChange(p.layout)
      ? nextMetaText(metaBefore, p.layout, (deps.now ?? (() => new Date()))())
      : null;
    const lanes: LaneChange[] = [
      { lane: 'html', text: p.after, baseText: p.before },
      ...(metaAfter !== null
        ? [{ lane: 'meta' as const, text: metaAfter, baseText: metaBefore ?? '{}' }]
        : []),
    ];
    const action = p.action ?? { kind: 'edit' as const, label: 'Edit canvas' };
    const o = {
      kind: action.kind,
      label: action.label,
      ...(action.trashed?.length ? { origin: { trashed: action.trashed } } : {}),
    };
    const slug = canvasSlugFromRel(p.rel, deps.designRel);
    const file = path.posix.join(deps.designRel.replace(/\\/g, '/'), p.rel);
    const writeMeta = async (hooks: boolean) => {
      if (metaAfter === null) return;
      if (deps.meta?.writeText) await deps.meta.writeText(file, metaAfter, metaBefore, { hooks });
      else await Bun.write(abs(metaRel), metaAfter);
    };
    // S2.10c — a trashed artboard's annotations leave in the same action.
    const board =
      action.kind === 'trash' && action.trashed?.length
        ? await boardWithout(
            file,
            slug,
            action.trashed.map((t) => t.artboard)
          )
        : null;
    if (board) lanes.push({ lane: 'annotations', text: board.after, baseText: board.before });
    const writeBoard = async (hooks: boolean) => {
      if (board) await applyBoard(file, slug, board.ops, hooks);
    };
    if (accepted === true) {
      // The project decides first: a refused action leaves both files as they are.
      const pending = rt.proposeLanes(slug, lanes, o);
      if (!pending) return null; // the runtime does not carry this canvas: the ordinary path
      const answer = await Promise.race<LanesOutcome>([
        pending,
        new Promise<LanesOutcome>((resolve) =>
          setTimeout(() => resolve({ status: 'accepted', queued: true }), ANSWER_WAIT_MS)
        ),
      ]);
      if (answer.status !== 'accepted') return refusalOf(answer.code);
      await writeMeta(false);
      await writeBoard(false);
      // The write is complete: the projection reads these bytes now (they ARE the accepted
      // source, so nothing is proposed again) instead of holding its doc→file writer for a
      // watcher event — without it, the next accepted change (this action's ⌘Z) never reached
      // this Mac's disk. Held by a full disk (S11.17): said when the bytes land.
      const written = () => deps.emit('source-written', { rel: p.rel, content: p.after });
      if (await writeSource(p.rel, p.before, p.after, p.reason, written, undefined, false))
        written();
      return answer.queued
        ? { ok: true, actionId: null, queued: true }
        : { ok: true, actionId: answer.actionId ?? null };
    }
    // The local home records what the disk became; the watcher's echo then finds it recorded.
    await writeMeta(true);
    await writeBoard(true);
    await writeSource(p.rel, p.before, p.after, p.reason, undefined, undefined, false);
    const answer = await rt.proposeLanes(slug, lanes, o);
    // Written either way: an unrecorded write is an ordinary write with its legacy revert record.
    return { ok: true, actionId: answer?.status === 'accepted' ? (answer.actionId ?? null) : null };
  };
  /** S2.10b — an AI run's lease on the artboard (V2-1.15 §5.2), as `heldByAi` reads element holds. */
  const heldArtboard = (rel: string, artboard: string) => {
    const runs = deps.runs;
    if (!runs) return null;
    const holder = runs.holderOf({ canvas: runs.canvasKey(rel), artboard });
    if (!holder) return null;
    return { mine: runs.live().some((r) => r.runId === holder.runId) };
  };
  const serialized = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const prev = chains.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    chains.set(key, next);
    // the caller gets the write's error; this bookkeeping branch must not leave it unhandled (F5)
    next
      .finally(() => {
        if (chains.get(key) === next) chains.delete(key);
      })
      .catch(() => {});
    return next;
  };

  /** `meta.dsRev` of a canvas (V2-1.6): the server's word on "left out", never the request's */
  const dsRevOf = (rel: string): string | null => {
    try {
      const m = JSON.parse(readFileSync(abs(rel.replace(/\.tsx$/i, '.meta.json')), 'utf8'));
      return typeof m?.dsRev === 'string' && m.dsRev ? m.dsRev : null;
    } catch {
      return null;
    }
  };

  /** `meta.layout.artboards` of a canvas, as the layout lane holds it (the boards the canvas places by hand) */
  const layoutOf = (rel: string): unknown => {
    try {
      const m = JSON.parse(readFileSync(abs(rel.replace(/\.tsx$/i, '.meta.json')), 'utf8'));
      return Array.isArray(m?.layout?.artboards) ? m.layout.artboards : undefined;
    } catch {
      return undefined;
    }
  };

  /** S2.17 — the variants the canvas's design system gives a component: the server's reading, per request. */
  const variantsOf = (rel: string) => {
    let items: ReturnType<typeof pickerItems> | null = null;
    return (component: string): readonly string[] | null => {
      items ??= pickerItems(deps.designRoot, systemForPicker(deps.designRoot, abs(rel)));
      const it = items.get(component);
      return it ? it.variants.map((v) => v.key) : null;
    };
  };

  const run = (body: unknown, clipScope?: ClipScope) => {
    const file = (body as { file?: unknown } | null)?.file;
    const key =
      typeof file === 'string'
        ? (resolveCanvasRel(deps.designRoot, deps.designRel, file) ?? '')
        : '';
    return serialized(key, () =>
      dispatchEditOp(body, {
        resolve: (f) => resolveCanvasRel(deps.designRoot, deps.designRel, f),
        // #151 T2.3b — an element of an imported module is selectable but edit-read-only: say which file
        moduleOf: (rel, id) => moduleOwningId(abs(rel), deps.designRoot, id),
        // S11.17 — through the hold: an edit made while the disk is full builds on the held bytes
        read: readSource,
        // S2.23 (G4): say what the source became, like api.ts does for the studio's other writes — the
        // local home then records it as the person's `edit` (a ⌘Z step), not an `outside` row the undo
        // stack leaves out; an accepted home proposes it without waiting for the watcher's quiet window.
        // S11.17: a held write is said once, when it lands.
        write: async (rel, before, after, label, rowLine) => {
          // S2.24 G3: `label` names the history row the local home records for this write
          const written = () =>
            deps.emit('source-written', {
              rel,
              content: after,
              base: before,
              ...(rowLine ? { label: rowLine } : {}),
            });
          if (await writeSource(rel, before, after, label, written, rowLine)) written();
        },
        writeLayout,
        land,
        exists: (rel) => {
          // a regular file inside the design root (a symlink is not one — `to` is a copy, not a pointer)
          try {
            const target = abs(rel);
            const back = path.relative(deps.designRoot, target);
            if (back.startsWith('..') || path.isAbsolute(back)) return false;
            return lstatSync(target).isFile();
          } catch {
            return false;
          }
        },
        heldByAi: (rel, element) => (deps.runs ? heldByAi(deps.runs, rel, element) : null),
        heldArtboard,
        actionFor: (rel, after) =>
          deps.actionFor?.(
            path.relative(deps.repoRoot, abs(rel)).split(path.sep).join('/'),
            after
          ) ?? null,
        log,
        ctx: (rel) => ({
          dsRev: dsRevOf(rel),
          layout: layoutOf(rel),
          variantsOf: variantsOf(rel),
          designRel: deps.designRel,
        }),
        ...(deps.references ? { references: deps.references } : {}),
        ...(deps.ops ? { ops: deps.ops } : {}),
        ...(clipScope ? { clipScope } : {}),
      })
    );
  };

  /**
   * V2-8.9 defender L1 / attacker L3 — whose clipboard this request uses: the cell member the proxy
   * vouched for (`frameSubjectOf`, the frame key's own rule), '' on a desktop whatever the headers say;
   * and what that session sees now (a paste re-checks the clip's canvas). No access → sees nothing.
   */
  const clipScopeOf = (req: Request): ClipScope => {
    const access = deps.access?.(req);
    return {
      subject: isWorkspaceMode() ? (frameSubjectOf(req.headers) ?? '') : '',
      sees: (canvas) => access?.seesCanvas(canvas) ?? false,
    };
  };

  return [
    {
      method: 'POST',
      path: '/_api/edit-op',
      origin: 'main',
      readOnly: 'refused',
      handle: async (req) => {
        if (Number(req.headers.get('content-length')) > MAX_BODY)
          return json(413, { ok: false, code: 'invalid', message: 'That edit is too large.' });
        const text = await req.text();
        if (text.length > MAX_BODY)
          return json(413, { ok: false, code: 'invalid', message: 'That edit is too large.' });
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return json(400, { ok: false, code: 'invalid', message: 'The edit is not readable.' });
        }
        // p8-a1-save-hold — the studio page's save (a browser write) may wait behind an AI call
        const result = await withSaveRequest(req, () => run(body, clipScopeOf(req)));
        return json(statusOf(result), result);
      },
    },
    {
      // S7.6 — the legacy clip-verb door, kept as an ALIAS of the dispatcher (S7-slices Q2): the
      // old body shape, the same bytes as `clip.<verb>` through /_api/edit-op, the same refusals.
      // No `seq` any more: undo is the project's (V2-1.5), the timeline-local revert is retired.
      method: 'POST',
      path: '/_api/clip-edit',
      origin: 'main',
      readOnly: 'refused',
      handle: async (req) => {
        const text = await req.text();
        if (text.length > 16 * 1024) return json(413, { ok: false, error: 'body too large' });
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return json(400, { ok: false, error: 'body required' });
        }
        const mapped = clipEditToEditOp(body);
        if (!mapped) {
          const verb = (body as { verb?: unknown } | null)?.verb;
          return json(400, { ok: false, error: `unknown clip verb "${String(verb ?? '')}"` });
        }
        const r = await withSaveRequest(req, () => run(mapped));
        if (!r.ok) return json(statusOf(r), { ok: false, code: r.code, error: r.message });
        return json(200, {
          ok: true,
          ...(r.detail ?? {}),
          actionId: r.actionId,
          writeId: r.writeId,
          rev: r.rev,
        });
      },
    },
    {
      // ⇧I — what the Component picker lists (S2.16; Q14: S2 keeps this route in this file). A read of
      // the design system, but it exists to ADD to a canvas, so it is minRole edit: a viewer and a
      // Can comment session are refused here, not merely shown no panel.
      method: 'GET',
      path: '/_api/ds/components',
      origin: 'main',
      readOnly: 'allowed',
      handle: (req) => {
        const file = new URL(req.url).searchParams.get('file');
        const rel = file ? resolveCanvasRel(deps.designRoot, deps.designRel, file) : null;
        const access = deps.access?.(req);
        if (!access?.can('edit', rel))
          return json(403, {
            ok: false,
            code: 'forbidden',
            message: 'Only people who can edit can place components.',
          });
        return json(
          200,
          listPickerComponents(
            deps.designRoot,
            systemForPicker(deps.designRoot, rel ? abs(rel) : null),
            rel ? ownComponentsOf(abs(rel)) : []
          )
        );
      },
    },
    {
      // S2.17 — what the inspector's Instance blocks show: is this object an instance of a design-system
      // component, which one, its variants, what it overrides. Read from the TSX and the canvas's own
      // system. Anyone who can see the canvas may ask (it is what the canvas already draws); the ops it
      // leads to are minRole edit and judged by the dispatcher.
      method: 'GET',
      path: '/_api/edit-instance',
      origin: 'main',
      readOnly: 'allowed',
      handle: (req) => {
        const q = new URL(req.url).searchParams;
        const file = q.get('file');
        const id = q.get('id');
        const rel = file ? resolveCanvasRel(deps.designRoot, deps.designRel, file) : null;
        if (!rel || !id || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id))
          return json(400, { ok: false, code: 'invalid', message: 'Select an object first.' });
        const access = deps.access?.(req);
        if (!access?.can('read', rel))
          return json(403, {
            ok: false,
            code: 'forbidden',
            message: 'You can’t see this canvas.',
          });
        let source: string;
        try {
          source = readFileSync(abs(rel), 'utf8');
        } catch {
          return json(404, { ok: false, code: 'invalid', message: 'That canvas is not here.' });
        }
        try {
          return json(
            200,
            instanceInfoFor(
              source,
              rel,
              id,
              deps.designRoot,
              systemForPicker(deps.designRoot, abs(rel))
            )
          );
        } catch {
          return json(200, { ok: true, instance: null }); // a canvas that does not parse has no instances
        }
      },
    },
    // S8.15 — after the edit routes (callers take the first spec as /_api/edit-op)
    ...createPhotoEveryUseRoutes(() => deps.photoEveryUse, run),
  ];
}
