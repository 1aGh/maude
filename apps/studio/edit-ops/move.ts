// edit-ops/move.ts — `object.move`: one drag of one or more objects placed freely.
//
// The person takes hold of the selection and lets go somewhere else. Whatever the drag was — one object or ten, a
// copy (⌥), a drop into another frame — it is ONE write, one row in the history and one ⌘Z.
//
// params
//   by      { dx, dy }        how far everything moved, world px
//   to      [{ left, top }]   per moved target: its `left` / `top` in the px of the frame it ends in (what the canvas
//                             measured). Used where the file does not say a pixel `left` / `top` of its own.
//   into    'frame' | 'artboard' | absent   the drop changed the parent. 'frame': the LAST target is the frame;
//                             'artboard': `params.artboard` names the artboard. The objects go to the end of it (on
//                             top), in their source order, and take `to` as it is.
//   relativeParent  true      that frame is `position: static`: it gets `position: relative`
//   copy    true              the originals stay; the copies take the new places and come back in `created`. A `to`
//                             of null: that object is arranged by its layout, so its copy just follows it there
//
//   boxes  [{ from: { left, top, w, h }, left, top, width?, height? }]  the eight squares around several objects
//          (editing/group-resize.ts): each target's own new place and, where the side follows the box, its size, px.
//          Instead of `by` and `to`; nothing else of the above goes with it.
//
// Pins survive a move inside the same frame: an object kept 64 from the RIGHT edge (`right: 64px`, no `left`) is moved
// by changing `right`, so it still keeps its distance in every size of the frame.

import MagicString from 'magic-string';
import { parseSync } from 'oxc-parser';

import { applyDuplicateElement, readAttributeState, spanWithFraming } from '../canvas-edit.ts';
import { walkIdElements } from '../element-ids.ts';
import { inlinePosition, refuse, writeStyle } from './constraints.ts';
import { appendChild } from './insert-shape.ts';
import { resizePath } from './path-resize.ts';
import type { EditOp, ElementRef, ResolvedEditOp } from './types.ts';
import type { CssPatch } from './words-css.ts';

const LIMIT = 1_000_000;
const px = (n: number) => `${Math.round(n)}px`;
const UNKNOWN = 'The canvas did not say where it goes; try again.';

const num = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMIT;
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const PX = /^-?\d+(\.\d+)?(px)?$/;
/** The pixels an inline `left` / `right` … says, or null when it says nothing or something else (`50%`). */
function pxOf(source: string, req: ResolvedEditOp, t: ElementRef, prop: string): number | null {
  const s = readAttributeState(req.file, source, t.element, `style.${prop}`, t.occurrence);
  if (s.kind !== 'literal') return null;
  const v = s.value.trim();
  return PX.test(v) ? Number.parseFloat(v) : null;
}
const says = (source: string, req: ResolvedEditOp, t: ElementRef, prop: string): boolean =>
  readAttributeState(req.file, source, t.element, `style.${prop}`, t.occurrence).kind !== 'absent';

/** The style of one axis after a move of `d`: the edges it is kept by all move, the rest stays unsaid. */
function axisPatch(
  source: string,
  req: ResolvedEditOp,
  t: ElementRef,
  near: 'left' | 'top',
  far: 'right' | 'bottom',
  d: number,
  to: number
): CssPatch {
  if (Math.round(d) === 0) return {};
  const n = pxOf(source, req, t, near);
  const f = pxOf(source, req, t, far);
  if (n === null && f !== null && !says(source, req, t, near)) return { [far]: px(f - d) };
  const out: CssPatch = { [near]: px(n === null ? to : n + d) };
  if (f !== null) out[far] = px(f - d);
  return out;
}

/** The style of an object that changed its frame: the new place, no pin of the old frame. */
const placedPatch = (to: { left: number; top: number }): CssPatch => ({
  position: 'absolute',
  left: px(to.left),
  top: px(to.top),
  right: null,
  bottom: null,
});

/** Take the elements out of the source and put them, in source order, at the end of the container. */
function moveInto(
  source: string,
  req: ResolvedEditOp,
  ids: readonly string[],
  into: { element?: string; artboard?: string }
): string {
  const walk = walkIdElements(source, req.file);
  if (!walk.ok) return refuse(req, 'This canvas does not parse; fix it before editing.');
  const moved = ids
    .map((id) => walk.elements.find((e) => e.id === id))
    .filter((e): e is NonNullable<typeof e> => !!e)
    .sort((a, b) => a.start - b.start);
  if (moved.length !== ids.length) return refuse(req, 'One of the objects is not on this canvas.');
  const boxOf = (w: Extract<ReturnType<typeof walkIdElements>, { ok: true }>) =>
    into.element
      ? w.elements.find((e) => e.id === into.element)
      : w.elements.find((e) => e.tag === 'DCArtboard' && e.artboard === into.artboard);
  const box = boxOf(walk);
  if (!box) return refuse(req, 'That frame is not on this canvas.');
  for (const m of moved)
    if (box.start >= m.start && box.end <= m.end)
      return refuse(req, 'An object can’t go inside itself.');
  const s = new MagicString(source);
  const texts: string[] = [];
  for (const m of moved) {
    texts.push(source.slice(m.start, m.end));
    const own = /^\s*$/.test(source.slice(source.lastIndexOf('\n', m.start - 1) + 1, m.start));
    const [rs] = spanWithFraming(source, m.start, m.end);
    s.remove(own ? rs : m.start, m.end);
  }
  let out = s.toString();
  for (const text of texts) {
    const again = walkIdElements(out, req.file);
    const parent = again.ok ? boxOf(again) : undefined;
    if (!parent) return refuse(req, 'That frame is not on this canvas.');
    out = appendChild(out, parent, text, req);
  }
  if (parseSync('move.tsx', out, { sourceType: 'module' }).errors?.length)
    return refuse(req, 'That move would break the canvas; nothing was written.');
  return out;
}

/** `boxes`: every target gets its own place and size (several objects resized together). */
function applyBoxes(source: string, req: ResolvedEditOp, raw: unknown[]): string {
  if (raw.length === 0 || raw.length !== req.targets.length) return refuse(req, UNKNOWN);
  let out = source;
  req.targets.forEach((t, i) => {
    const b = rec(raw[i]);
    const from = rec(b.from);
    if (![b.left, b.top, from.left, from.top, from.w, from.h].every(num))
      return refuse(req, UNKNOWN);
    const size = (v: unknown): number | null => {
      if (v === undefined) return null;
      if (!num(v) || v < 1) return refuse(req, UNKNOWN);
      return v;
    };
    const w = size(b.width);
    const h = size(b.height);
    const near = { left: b.left as number, top: b.top as number };
    const axis = (
      n: 'left' | 'top',
      f: 'right' | 'bottom',
      grown: number,
      at: { left: number; top: number }
    ): CssPatch => {
      const d = near[n] - at[n];
      const far = pxOf(out, req, t, f);
      const patch: CssPatch = axisPatch(out, req, t, n, f, d, near[n]);
      // kept by the far edge: that distance changes by the move and by what the object grew
      if (far !== null && Math.round(d + grown) !== 0) patch[f] = px(far - d - grown);
      return patch;
    };
    const at = { left: from.left as number, top: from.top as number };
    const place: CssPatch = {
      ...axis('left', 'right', w === null ? 0 : w - (from.w as number), at),
      ...axis('top', 'bottom', h === null ? 0 : h - (from.h as number), at),
    };
    const sized = {
      ...(w === null ? {} : { width: px(w) }),
      ...(h === null ? {} : { height: px(h) }),
    };
    const path = resizePath(req.file, out, { id: t.element, occurrence: t.occurrence }, sized);
    if (path !== null) out = path;
    out = writeStyle(out, req, t, path === null ? { ...place, ...sized } : place);
  });
  return out;
}

export const objectMove: EditOp = {
  id: 'object.move',
  apply(source, req) {
    const p = req.params;
    if (Array.isArray(p.boxes)) return { source: applyBoxes(source, req, p.boxes) };
    const by = rec(p.by);
    const toFrame = p.into === 'frame';
    const toBoard = p.into === 'artboard';
    const frame = toFrame ? req.targets[req.targets.length - 1] : undefined;
    const moved = toFrame ? req.targets.slice(0, -1) : req.targets;
    const inFlow = Array.isArray(p.to) ? p.to.map((t) => p.copy === true && t === null) : [];
    const to = Array.isArray(p.to)
      ? p.to.map((t, i) => (inFlow[i] ? { left: 0, top: 0 } : rec(t)))
      : [];
    if (moved.length === 0) return refuse(req, 'Select something to move.');
    if (!num(by.dx) || !num(by.dy) || to.length !== moved.length) return refuse(req, UNKNOWN);
    if (!to.every((t) => num(t.left) && num(t.top))) return refuse(req, UNKNOWN);
    const places = to as unknown as Array<{ left: number; top: number }>;
    if (toBoard && (typeof p.artboard !== 'string' || !p.artboard)) return refuse(req, UNKNOWN);

    let out = source;
    let refs: ElementRef[] = [...moved];
    const copy = p.copy === true;
    if (copy) {
      // the copies are made first; each sits right after its original and is then moved like any object
      refs = [];
      for (const t of moved) {
        const dup = applyDuplicateElement(req.file, out, t.element, t.occurrence);
        out = dup.source;
        if (!dup.newId) return refuse(req, 'That object can’t be copied here.', t.element);
        refs.push({ artboard: t.artboard, element: dup.newId });
      }
    }
    const reparent = toFrame || toBoard;
    refs.forEach((t, i) => {
      if (inFlow[i] && !reparent) return;
      const place = places[i] as { left: number; top: number };
      const patch: CssPatch = reparent
        ? placedPatch(place)
        : {
            ...axisPatch(out, req, t, 'left', 'right', by.dx as number, place.left),
            ...axisPatch(out, req, t, 'top', 'bottom', by.dy as number, place.top),
          };
      out = writeStyle(out, req, t, patch);
    });
    if (reparent) {
      out = moveInto(
        out,
        req,
        refs.map((r) => r.element),
        frame ? { element: frame.element } : { artboard: p.artboard as string }
      );
      if (frame && p.relativeParent === true) {
        const pos = inlinePosition(out, req, frame);
        if (!pos || pos === 'static') out = writeStyle(out, req, frame, { position: 'relative' });
      }
    }
    const board = frame?.artboard ?? (toBoard ? (p.artboard as string) : null);
    const after = refs.map((r) => ({ artboard: board ?? r.artboard, element: r.element }));
    return { source: out, ...(copy || reparent ? { created: after } : {}) };
  },
};
