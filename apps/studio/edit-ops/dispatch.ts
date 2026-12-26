// edit-ops/dispatch.ts — the one edit-op dispatcher (S2.1; contract S2-edit-ops.md §3).
//
// `dispatchEditOp` runs ONE request against ONE file: parse → resolve → expectRev → stamp every
// target (V2-1.4 rule 3) → AI holds (409 held-by-ai) → locks (409 locked) → the op's pure writer →
// one write. IO is the caller's (routes/edit.ts): `read` / `write` / `heldByAi` / `actionFor` are
// deps, so the order is testable without a server.
//
// The op table is APPEND-ONLY: each S2/S3 slice adds one `edit-ops/<op>.ts` and one line to
// `EDIT_OPS` below. An op id is the registry action id that runs it.

import { createHash } from 'node:crypto';

import { CanvasEditError, ensureStamped, writeIdsInArtboard } from '../canvas-edit.ts';
import { type IdElement, walkIdElements } from '../element-ids.ts';
import { moduleRefusal } from '../imported-module-ids.ts';
import { alignOps } from './align.ts';
import { artboardResize } from './artboard-resize.ts';
import { artboardTrash } from './artboard-trash.ts';
import { objectAutoLayout, objectFreeLayout } from './auto-layout.ts';
import { CLEAR_LINK_OP } from './clear-link.ts';
import { CLIP_OPS } from './clip/index.ts';
import { CLIPBOARD_OPS } from './clipboard.ts';
import { shapeCombineOps } from './combine.ts';
import { objectConstrain } from './constraints.ts';
import { artboardConvertKind } from './convert-kind.ts';
import { objectSetCornerRadius } from './corner-radius.ts';
import { imageCrop } from './crop.ts';
import { componentDetach } from './detach-instance.ts';
import { distributeOps } from './distribute.ts';
import { dsInstanceUpdate } from './ds-instance-update.ts';
import { dsUseNearest } from './ds-use-nearest.ts';
import { artboardDuplicate, artboardDuplicateAtWidth } from './duplicate-at-width.ts';
import { objectFrame } from './frame.ts';
import { artboardSetGuides } from './guides.ts';
import { objectHide } from './hide.ts';
import { imagePlace, imageReplace } from './image-fit.ts';
import { componentInsert } from './insert-component.ts';
import { artboardInsertPreset } from './insert-preset.ts';
import { artboardDraw, objectInsertShape } from './insert-shape.ts';
import { hasLayoutChange } from './layout-patch.ts';
import { objectLock } from './lock.ts';
import { makeComponent } from './make-component.ts';
import { objectMove } from './move.ts';
import { opLabel } from './op-label.ts';
import { objectInsertPath, pathEdit } from './path.ts';
import { photoEveryUse } from './photo-every-use.ts';
import { photoUseEdit } from './photo-use.ts';
import { objectPlaceFreely } from './place-freely.ts';
import { artboardSetPrint, artboardSetPrintGuides } from './print.ts';
import type { ReferenceLanes } from './references.ts';
import { assetRelink } from './relink.ts';
import { objectOpacity, objectRemove } from './remove.ts';
import { reorderOps } from './reorder.ts';
import { componentReset } from './reset-overrides.ts';
import { revertSource, WRITE_ID_RE, type WriteLog } from './revert.ts';
import { objectRotate } from './rotate.ts';
import { artboardSetSafeZones } from './safe-zones.ts';
import { layoutSetGap } from './set-gap.ts';
import { elementSetId } from './set-id.ts';
import { SET_LINK_OP } from './set-link.ts';
import { elementStamp } from './stamp.ts';
import { componentSwapVariant } from './swap-variant.ts';
import { textSet, textSetLanguage } from './text-copy.ts';
import { textDetachStyle } from './text-detach.ts';
import { textResetStyle, textSetCase, textUseStyle } from './text-style-ops.ts';
import {
  type ClipScope,
  EDIT_OP_STATUS,
  type EditCtx,
  type EditOp,
  type EditOpCode,
  type EditOpOutput,
  type EditOpResult,
  type ElementRef,
  type IdRename,
  type LayoutPatch,
  parseEditOpRequest,
  REVERT_OP,
} from './types.ts';
import { objectUnframe } from './unframe.ts';
import {
  objectBringForward,
  objectBringFront,
  objectSendBack,
  objectSendBackward,
} from './z-order.ts';

/** THE op table. Append one line per writer (S2.2 element.set-id, S2.6 object.frame, S3.0 links…). */
export const EDIT_OPS: readonly EditOp[] = [
  // S2.6 — the object menu: frame / unframe, z-order, lock, hide
  objectFrame,
  objectUnframe,
  objectBringFront,
  objectBringForward,
  objectSendBackward,
  objectSendBack,
  objectLock,
  objectHide,
  // S2.2b — the inspector's Element id field: renames the id and every durable reference to it
  elementSetId,
  // S4.11 — an arrow to an unnamed element: name it first (the stamp is the write; Q12)
  elementStamp,
  // S2.7 — the align bar and the rotate handle
  ...alignOps,
  ...distributeOps,
  objectRotate,
  artboardResize, // S2.8 artboard.resize
  // S2.10 — ⌘D / ⌥-drag / the artboard menu: a copy beside its source, in one write
  artboardDuplicate,
  artboardDuplicateAtWidth,
  // S7.22 — Safe zones: which platform's own interface covers the artboard (the `safeZones` prop)
  artboardSetSafeZones,
  // S7.25 — Change kind makes a copy: a fixed size becomes a print beside the original (or in place)
  artboardConvertKind,
  // S7.23 — the print inspector: paper, millimetres, bleed, margin and the artboard's own guides switch
  artboardSetPrint,
  artboardSetPrintGuides,
  artboardSetGuides,
  // S2.11 — Place freely, constraints, reorder (earlier / later / to a slot)
  objectPlaceFreely,
  objectConstrain,
  // a drag of objects placed freely (into another frame too), and the way in and out of an auto layout
  objectMove,
  objectRemove,
  objectOpacity,
  objectAutoLayout,
  objectFreeLayout,
  makeComponent,
  ...reorderOps,
  // S2.11c — ⌥ "every gap at once": one gap value over several auto layouts, one write
  layoutSetGap,
  // S3.10a — a click's destination: `data-cd-link` (S3-links-format §3)
  SET_LINK_OP,
  CLEAR_LINK_OP,
  // S2.10b — ⌫ / "Move to trash" on an artboard: one `kind: 'trash'` action on an op-log home
  artboardTrash,
  // S2.12 — text in place, styles and the Czech ties
  textSet,
  textSetLanguage,
  textSetCase,
  textUseStyle,
  textResetStyle,
  textDetachStyle,
  // S2.13 — the Frame / Shape tools' drag, the corner dot's drag
  objectInsertShape,
  artboardDraw,
  objectSetCornerRadius,
  // S2.14 — the Pen's finished path, a point drag, and Combine shapes (union · subtract · intersect · exclude)
  objectInsertPath,
  pathEdit,
  ...shapeCombineOps,
  // S8.19c — Relink… on a missing picture: every reference to the old file, one write
  assetRelink,
  // S7.6 — every clip verb (clip-ops.ts appliers) + the video ops, artboard-scoped
  ...CLIP_OPS,
  // S2.16 — ⇧I: a linked instance from the design system
  componentInsert,
  // S2.15 — images: a tile dropped / placed, Replace…, Fill · Fit · Crop · Tile
  imagePlace,
  imageReplace,
  imageCrop,
  // S8.15 — one use of a picture points at its own edit (data-photo-edit), or back at every use
  photoUseEdit,
  photoEveryUse,
  // S2.17 — an instance: swap its variant / component, take its overrides back, break the link
  componentSwapVariant,
  componentReset,
  componentDetach,
  // S10.8 — an instance on a left-out canvas takes the current look
  dsInstanceUpdate,
  dsUseNearest,
  // S7.20 — the F size picker's tile: a whole artboard of a preset's kind, in one write
  artboardInsertPreset,
  // V2-clipboard-objects — Cut / Copy / Paste of objects and artboards (copy is a read; the bytes stay here)
  ...CLIPBOARD_OPS,
];

export interface AiHoldHit {
  /** a run of this Mac's person (Stop is in the AI chat) — else a member's */
  mine: boolean;
}

export interface DispatchDeps {
  /** designRoot-relative path of an existing canvas `.tsx` for `file`, or null */
  resolve(file: string): string | null;
  read(rel: string): string | null;
  /** one write: announce the base, write the bytes, snapshot `before` */
  write(rel: string, before: string, after: string, label: string, rowLine?: string): Promise<void>;
  /** V2-1.15 §4 #13 — a live AI run holds this element (S5.4's `heldByAi`) */
  heldByAi(rel: string, element: string): AiHoldHit | null;
  /** S2.10 — an op's positions into the layout lane (`meta.layout.artboards[]`); absent = not written */
  writeLayout?(rel: string, patch: LayoutPatch): Promise<void>;
  /** the kernel action a write became, when the runtime already knows it */
  actionFor?(rel: string, after: string): string | null;
  /** S2.10b — a live AI run holds this ARTBOARD (its lease, V2-1.15): ops that change it whole refuse */
  heldArtboard?(rel: string, artboard: string): AiHoldHit | null;
  /**
   * S2.10b — an op-log home lands the write as ONE project action: the source and the op's layout
   * lane together, with the op's kind / label / origin. Null = no such home here (a legacy link, no
   * link): the ordinary `writeLayout` + `write` path runs. A refusal writes nothing.
   */
  land?(plan: LandPlan): Promise<LandOutcome | null>;
  /** is there a regular file at this designRoot-relative path (S8.19c — the relink target must exist) */
  exists?(rel: string): boolean;
  log: WriteLog;
  /** S2.2b — the comments + board of a canvas; an id rename moves its references here. Without
   *  it a rename that has references to move is refused (never a half-rename). */
  references?: ReferenceLanes;
  /** the op table (tests pass their own); default `EDIT_OPS` */
  ops?: readonly EditOp[];
  /** what the server knows about a canvas beyond its bytes (its meta); ops read it as `req.ctx` */
  ctx?(rel: string): EditCtx;
  /** V2-8.9 L1 — this request's clipboard owner + sight (routes/edit.ts); ops read it as `req.clipScope` */
  clipScope?: ClipScope;
  /**
   * #151 T2.3b — the imported module (design-root-relative path) an element id lives in, asked only once
   * the id is not in the canvas file: such an element is selectable but edit-read-only, and the refusal
   * names the file. Absent = the plain "not on this canvas".
   */
  moduleOf?(rel: string, id: string): string | null;
}

/** Ops about a frame AND what is in it: for a component both are in its definition. */
const IN_MAIN = new Set([
  'object.auto-layout',
  'object.free-layout',
  'object.unframe',
  'text.set',
  'object.insert-shape',
  'component.insert',
]);
/** Ops that move, copy, wrap or remove the object itself. */
const STRUCTURAL = /^object\.(?:frame|auto-layout|remove|move|reorder|bring|send|make-component)/;

/** What `land` is asked to make one action of. */
export interface LandPlan {
  rel: string;
  before: string;
  after: string;
  layout?: LayoutPatch;
  /** the op's action; absent = `kind: 'edit'` with a label from the op id */
  action?: EditOpOutput['action'];
  /** the snapshot reason (`pre-<op>`) */
  reason: string;
}

export type LandOutcome =
  | { ok: true; actionId: string | null; queued?: true }
  | { ok: false; code: EditOpCode; message: string };

/** The file's revision: the first 16 hex of SHA-256 of its bytes. */
export function revOf(source: string): string {
  return createHash('sha256').update(source).digest('hex').slice(0, 16);
}

const refuse = (code: EditOpCode, message: string): EditOpResult => ({ ok: false, code, message });

/** A name for messages: the authored id when it reads as one, else "This object". */
const said = (id: string) =>
  /^[a-z][a-z0-9-]*$/.test(id) && !/^[0-9a-f]{8}$/.test(id) ? id : 'This object';

/**
 * The lock lookup (S2-edit-ops §3 rule 6): the first of `ids` whose element carries the SHARED lock
 * (`data-cd-locked` in the source) refuses the write with 409 `locked`, else null. The one check every
 * element write asks — this dispatcher and `POST /_api/edit-css` (p8-lock-reasons). A per-user padlock
 * (view.json) is not in the source and never refuses here.
 */
export function lockedRefusal(
  elements: readonly IdElement[],
  ids: readonly string[]
): (EditOpResult & { ok: false }) | null {
  for (const id of ids) {
    if (elements.find((x) => x.id === id)?.locked)
      return { ok: false, code: 'locked', message: `${said(id)} is locked · ⇧⌘L unlocks` };
  }
  return null;
}

export const STALE_MESSAGE = 'The canvas changed underneath; try again.';
export const REVERT_STALE_MESSAGE = 'Someone changed this since — undo skipped.';

/** An op this build has no writer for. 404 (not 400): a client probing a newer op hears "not in this
 *  version" — S2.2's id field says exactly that until `element.set-id` lands. */
export const UNKNOWN_OP_MESSAGE = 'This edit is not available in this version.';

export function statusOf(r: EditOpResult): number {
  if (r.ok) return 200;
  return r.code === 'invalid' && r.message === UNKNOWN_OP_MESSAGE ? 404 : EDIT_OP_STATUS[r.code];
}

export async function dispatchEditOp(raw: unknown, deps: DispatchDeps): Promise<EditOpResult> {
  const parsed = parseEditOpRequest(raw);
  if (!parsed.ok) return refuse('invalid', parsed.message);
  const req = parsed.req;
  const isRevert = req.op === REVERT_OP;
  const op = isRevert ? null : (deps.ops ?? EDIT_OPS).find((o) => o.id === req.op);
  if (!isRevert && !op) return refuse('invalid', UNKNOWN_OP_MESSAGE);

  const rel = deps.resolve(req.file);
  if (!rel) return refuse('invalid', 'That canvas is not in this project.');
  const current = deps.read(rel);
  if (current === null) return refuse('invalid', 'That canvas is not in this project.');
  if (req.expectRev !== undefined && req.expectRev !== revOf(current))
    return refuse('stale', STALE_MESSAGE);

  if (isRevert) {
    const writeId = req.params?.writeId;
    if (typeof writeId !== 'string' || !WRITE_ID_RE.test(writeId))
      return refuse('invalid', 'Nothing to undo.');
    const rec = deps.log.get(writeId);
    // A forgotten write (restart, rotated) and a change on the same bytes are both "stale": the
    // honest answer is that this step can't be undone here any more.
    if (!rec) return refuse('stale', REVERT_STALE_MESSAGE);
    if (rec.file !== rel) return refuse('invalid', 'That undo belongs to another canvas.');
    const next = revertSource(rec, current);
    if (next === null) return refuse('stale', REVERT_STALE_MESSAGE);
    // Undoing an id rename renames its references back too — one step (S2.2b). The inverse is a
    // rename, not old bytes: a comment pinned to the new id since then moves with the element.
    const back = rec.renamed ? { from: rec.renamed.to, to: rec.renamed.from } : undefined;
    if (back) {
      const w = walkIdElements(next, rel);
      if (!w.ok || w.elements.filter((e) => e.id === back.to).length !== 1)
        return refuse('stale', REVERT_STALE_MESSAGE);
      const gate = await renameGate(rel, back, deps);
      if (gate)
        return !gate.ok && gate.code === 'invalid' ? refuse('stale', REVERT_STALE_MESSAGE) : gate;
    }
    return commit(rel, current, next, [], undefined, 'pre-edit-op-revert', deps, back);
  }

  // Stamp every target in this write (V2-1.4 rule 3): an op never sees a computed id.
  let source = current;
  const refs: ElementRef[] = [];
  let asked = '';
  try {
    // an instance of a component: the `<Card/>` drawn at that place of that artboard, stamped like any object
    const places =
      IN_MAIN.has(req.op) && req.params?.wrap !== true
        ? req.targets.map((t) => t.element)
        : writeIdsInArtboard(
            rel,
            source,
            req.targets.map((t) => ({
              id: t.element,
              artboard: t.artboard,
              index: t.occurrence ?? 0,
            })),
            req.op === 'object.reorder-to',
            STRUCTURAL.test(req.op)
          );
    const stamped = new Map<string, string>();
    for (const [i, t] of req.targets.entries()) {
      asked = t.element;
      const at = places[i] ?? t.element;
      // the same object named twice (a copy of itself, next to itself) was stamped the first time
      const key = `${at}#${at === t.element ? (t.occurrence ?? 0) : 0}`;
      const st = stamped.has(key)
        ? { source, id: stamped.get(key) as string }
        : ensureStamped(rel, source, at, at === t.element ? t.occurrence : undefined);
      stamped.set(key, st.id);
      source = st.source;
      refs.push(
        t.occurrence && at === t.element
          ? { ...t, element: st.id }
          : { artboard: t.artboard, element: st.id }
      );
    }
  } catch (e) {
    if (e instanceof CanvasEditError) {
      const module = deps.moduleOf?.(rel, asked) ?? null;
      return refuse(
        'invalid',
        module ? moduleRefusal(module) : 'One of the objects is not on this canvas.'
      );
    }
    throw e;
  }
  const walk = walkIdElements(source, rel);
  if (!walk.ok) return refuse('invalid', 'This canvas does not parse; fix it before editing.');
  for (const r of refs) {
    const el = walk.elements.find((x) => x.id === r.element);
    if (!el || (el.artboard !== null && el.artboard !== r.artboard))
      return refuse('invalid', 'One of the objects is not on this canvas.');
  }
  // V2-clipboard-objects — a read (copy) writes nothing: no hold, lock or lease can refuse it, and the
  // stamps above stay in memory (the copy drops every id anyway).
  if ((op as EditOp).read) {
    let out: EditOpOutput;
    try {
      out = (op as EditOp).apply(source, {
        file: rel,
        op: req.op,
        targets: refs,
        params: req.params ?? {},
        // V2-8.9 L1: a copy keeps its text on the requester's own shelf
        ...(deps.clipScope ? { clipScope: deps.clipScope } : {}),
        // #122: a copy resolves the imports it carries
        readFile: deps.read,
      });
    } catch (e) {
      if (e instanceof CanvasEditError) return refuse('invalid', e.message);
      throw e;
    }
    return {
      ok: true,
      actionId: null,
      writeId: '',
      rev: revOf(current),
      refs: [],
      ...(out.detail && Object.keys(out.detail).length ? { detail: out.detail } : {}),
    };
  }
  // AI holds are enforced; a person's hold is advisory and never checked here (Q10, DDR-120).
  for (const r of refs) {
    const hold = deps.heldByAi(rel, r.element);
    if (hold)
      return refuse(
        'held-by-ai',
        `${said(r.element)} is AI's until it's done${hold.mine ? ' · Stop in the AI chat' : ''}`
      );
  }
  // An artboard-scoped op (S7.6 clip / video ops): the artboard must exist before anything is held or locked.
  const scoped = (op as EditOp).scope === 'artboard';
  const ab = req.params?.artboard;
  const board =
    scoped && typeof ab === 'string'
      ? walk.elements.find((x) => x.tag === 'DCArtboard' && x.artboard === ab)
      : undefined;
  if (scoped) {
    if (ab !== undefined && (typeof ab !== 'string' || !ab))
      return refuse('invalid', 'The edit names no video.');
    if (typeof ab === 'string' && !board)
      return refuse('invalid', 'That video is not on this canvas.');
  }
  // S2.10b — an op that changes artboards whole (resize, copy, trash, and S7.6's clip / video ops) respects
  // the run's artboard lease. ONE check for all of them (v2-lead-artboard-hold-one-check): an op declares the
  // artboards it edits; an artboard-scoped op with no artboard named edits every one of the file's.
  if (deps.heldArtboard) {
    const boards = [
      ...((op as EditOp).artboards?.({
        file: rel,
        op: req.op,
        targets: refs,
        params: req.params ?? {},
      }) ?? []),
    ];
    if (scoped && typeof ab !== 'string')
      for (const x of walk.elements)
        if (x.tag === 'DCArtboard' && x.artboard) boards.push(x.artboard);
    for (const a of boards) {
      const hold = deps.heldArtboard(rel, a);
      if (hold)
        return refuse(
          'held-by-ai',
          `${said(a)} is AI's until it's done${hold.mine ? ' · Stop in the AI chat' : ''}`
        );
    }
  }
  if (board?.locked && (op as EditOp).locked !== 'allow')
    return refuse('locked', `${said(ab as string)} is locked · ⇧⌘L unlocks`);
  if ((op as EditOp).locked !== 'allow') {
    const lock = lockedRefusal(
      walk.elements,
      refs.map((r) => r.element)
    );
    if (lock) return lock;
  }
  let out: EditOpOutput;
  try {
    out = (op as EditOp).apply(source, {
      file: rel,
      op: req.op,
      targets: refs,
      params: req.params ?? {},
      ...(deps.exists ? { exists: deps.exists } : {}),
      ...(deps.ctx ? { ctx: deps.ctx(rel) } : {}),
      ...(deps.clipScope ? { clipScope: deps.clipScope } : {}),
      // #122: a cross-canvas paste checks every import it adds against the C4 import rule
      readFile: deps.read,
    });
  } catch (e) {
    if (e instanceof CanvasEditError) return refuse('invalid', e.message);
    throw e;
  }
  if (out.renamed) {
    const gate = await renameGate(rel, out.renamed, deps);
    if (gate) return gate;
  }
  // S2.24 G3 — what the history row says: the op's own words when it has them, else the table's (op-label.ts)
  const rowLine = out.action?.label ?? opLabel(req.op, req.params, req.targets);
  // S2.10b — an op that writes source + layout, on an op-log home: ONE action (one ⌘Z, one history row).
  if (deps.land && out.source !== current && hasLayoutChange(out.layout)) {
    const landed = await deps.land({
      rel,
      before: current,
      after: out.source,
      ...(out.layout ? { layout: out.layout } : {}),
      action: out.action ?? { kind: 'edit', label: rowLine },
      reason: `pre-${req.op}`,
    });
    if (landed) {
      if (!landed.ok) return refuse(landed.code, landed.message);
      // The op log undoes it; a legacy revert record would undo it a second way.
      const res: EditOpResult = {
        ok: true,
        actionId: landed.actionId,
        writeId: landed.actionId || landed.queued ? '' : deps.log.add(rel, current, out.source),
        rev: revOf(out.source),
        refs,
      };
      if (landed.queued) res.queued = true;
      if (out.created?.length) res.created = out.created;
      if (out.detail && Object.keys(out.detail).length) res.detail = out.detail;
      return res;
    }
  }
  // S2.10 — the layout lane goes first: an entry for an artboard that never got written is inert, while a
  // written artboard with no entry would flash at its default-grid slot before it moved. A `remove` waits
  // for an op-log home (types.ts LayoutPatch): here the entry stays and the source revert restores all.
  if (out.layout && !out.layout.remove && out.source !== current && deps.writeLayout)
    await deps.writeLayout(rel, out.layout);
  const res = await commit(
    rel,
    current,
    out.source,
    refs,
    out.created,
    `pre-${req.op}`,
    deps,
    out.renamed,
    rowLine
  );
  if (res.ok && out.detail && Object.keys(out.detail).length) res.detail = out.detail;
  return res;
}

export const ID_HELD_BY_REFERENCE_MESSAGE =
  'Not renamed: a comment or an arrow of a removed object still uses that id; pick another.';
export const RENAME_SPLIT_MESSAGE =
  'Not renamed: comments or arrows point at this object, and this project can’t move them in one undo step yet.';

/**
 * S2.2b — may this rename go ahead? The new id must not be held by an AI run or by a durable
 * reference (a detached comment / arrow of a removed element would land on this one — V2-1.4
 * §4.2); the old id's references must be movable as ONE undo step. Null = go.
 */
async function renameGate(
  rel: string,
  r: IdRename,
  deps: DispatchDeps
): Promise<EditOpResult | null> {
  const ai = deps.heldByAi(rel, r.to);
  if (ai)
    return refuse(
      'held-by-ai',
      `${said(r.to)} is AI's until it's done${ai.mine ? ' · Stop in the AI chat' : ''}`
    );
  const lanes = deps.references;
  if (!lanes) return refuse('invalid', RENAME_SPLIT_MESSAGE);
  const taken = await lanes.count(rel, r.to);
  if (!taken.ok) return refuse('invalid', taken.message);
  if (taken.comments + taken.board > 0) return refuse('invalid', ID_HELD_BY_REFERENCE_MESSAGE);
  const held = await lanes.count(rel, r.from);
  if (!held.ok) return refuse('invalid', held.message);
  if (held.comments + held.board > 0 && !lanes.oneStep())
    return refuse('invalid', RENAME_SPLIT_MESSAGE);
  return null;
}

async function commit(
  rel: string,
  before: string,
  after: string,
  refs: ElementRef[],
  created: ElementRef[] | undefined,
  label: string,
  deps: DispatchDeps,
  renamed?: IdRename,
  rowLine?: string
): Promise<EditOpResult> {
  if (after === before)
    return {
      ok: true,
      actionId: null,
      writeId: deps.log.add(rel, before, after),
      rev: revOf(after),
      refs,
    };
  await deps.write(rel, before, after, label, rowLine);
  let moved: { comments: number; board: number } | undefined;
  if (renamed && deps.references) {
    try {
      moved = await deps.references.rename(rel, renamed);
    } catch {
      // Never a half-rename: put back what moved, then the source (only if nobody wrote since).
      try {
        await deps.references.rename(rel, { from: renamed.to, to: renamed.from });
      } catch {
        /* the lanes refused twice — the source still goes back; refs left on the new id detach */
      }
      if (deps.read(rel) === after) await deps.write(rel, after, before, `${label}-rollback`);
      return refuse(
        'invalid',
        'Not renamed: the comments or the board could not be updated; nothing changed.'
      );
    }
  }
  const writeId = deps.log.add(rel, before, after, renamed);
  const res: EditOpResult = {
    ok: true,
    actionId: deps.actionFor?.(rel, after) ?? null,
    writeId,
    rev: revOf(after),
    refs,
  };
  if (created?.length) res.created = created;
  if (moved && res.ok) res.moved = moved;
  return res;
}
