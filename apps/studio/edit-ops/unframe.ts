// edit-ops/unframe.ts — `object.unframe` (⇧⌘G): remove a frame, keep what is inside (S2.6).
//
// The frame's children take its place, in order, at the frame's indentation; the frame's own
// attributes (its style, class, id) go with it — that is what removing a frame means, and ⌘Z
// brings it back. Applicable to a plain element (a lowercase tag, not a component) that sits
// directly in a parent and holds only objects (no loose text, no `{expressions}`). Anything else is
// refused with "Remove frame works on a frame of objects." — the menu greys the row for the same
// cases, but the server is the authority. Frame then unframe is byte-identical.
//
// A frame placed freely leaves its objects where they are on the page: the canvas then sends the children as targets
// after the frames (`params.frames` = how many are frames) and `params.kids`, one measured `{ left, top, w, h, free }`
// per child counted from what will hold it, and they are written as placed freely there. A child the frame arranged
// (`free: false`) also keeps the size it had.

import MagicString from 'magic-string';

import { CanvasEditError } from '../canvas-edit.ts';
import { walkIdElements } from '../element-ids.ts';
import { writeStyle } from './constraints.ts';
import { lineIndent, reindent, siblingModel } from './siblings.ts';
import type { EditOp, ElementRef, ResolvedEditOp } from './types.ts';

const NOT_FRAME = 'Remove frame works on a frame of objects.';

const px = (n: number) => `${Math.round(n)}px`;

/** The frames of the request: all targets, or the first `params.frames` when their children come along (`kids`). */
function framesOf(req: ResolvedEditOp): ElementRef[] {
  const n = req.params.frames;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= req.targets.length
    ? req.targets.slice(0, n)
    : req.targets;
}

/** The children of the placed frames written where they stand; the source unchanged when nothing was measured. */
function keepPlaces(source: string, req: ResolvedEditOp): string {
  const kids = req.targets.slice(framesOf(req).length);
  const boxes = req.params.kids;
  if (kids.length === 0 || !Array.isArray(boxes) || boxes.length !== kids.length) return source;
  let out = source;
  kids.forEach((kid, i) => {
    const b = (boxes[i] && typeof boxes[i] === 'object' ? boxes[i] : {}) as Record<string, unknown>;
    const ok = [b.left, b.top, b.w, b.h].every(
      (x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 1_000_000
    );
    if (!ok) return;
    out = writeStyle(out, req, kid, {
      position: 'absolute',
      left: px(b.left as number),
      top: px(b.top as number),
      right: null,
      bottom: null,
      ...(b.free === true
        ? {}
        : { width: `${Math.ceil(b.w as number)}px`, height: `${Math.ceil(b.h as number)}px` }),
    });
  });
  return out;
}

export const objectUnframe: EditOp = {
  id: 'object.unframe',
  apply(given, req) {
    const source = keepPlaces(given, req);
    const err = (message: string, id = '') =>
      new CanvasEditError(message, { canvas: req.file, id });
    const walk = walkIdElements(source, req.file);
    if (!walk.ok) throw err('This canvas does not parse.');
    if (req.targets.length === 0) throw err(NOT_FRAME);
    const kept = req.targets.slice(framesOf(req).length).map((t) => ({ ...t }));
    const model = siblingModel(source, req.file);
    const spans: Array<{ start: number; end: number; text: string }> = [];
    for (const t of framesOf(req)) {
      const el = walk.elements.find((e) => e.id === t.element);
      if (!el || !/^[a-z][a-z0-9]*$/.test(el.tag) || !model.at.has(el.start))
        throw err(NOT_FRAME, t.element);
      const inside = model.byParent.get(el.start);
      if (!inside || inside.kids.length === 0 || !inside.pure) throw err(NOT_FRAME, t.element);
      const indent = lineIndent(source, el.start);
      const text = inside.kids
        .map((k) => {
          const kidIndent = lineIndent(source, k.start);
          const remove = kidIndent.startsWith(indent) ? kidIndent.slice(indent.length) : '';
          return reindent(source.slice(k.start, k.end), remove, '');
        })
        .join(`\n${indent}`);
      spans.push({ start: el.start, end: el.end, text });
    }
    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++)
      if ((spans[i] as { start: number }).start < (spans[i - 1] as { end: number }).end)
        throw err('Remove one frame at a time when they sit inside each other.');
    const s = new MagicString(source);
    for (const sp of spans) s.overwrite(sp.start, sp.end, sp.text);
    return { source: s.toString(), ...(kept.length ? { created: kept } : {}) };
  },
};
