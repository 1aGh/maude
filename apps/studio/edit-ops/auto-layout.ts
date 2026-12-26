// edit-ops/auto-layout.ts — `object.auto-layout` (⇧A) and `object.free-layout` (Direction › Free).
//
// A person draws by hand: every object is placed freely (`position: absolute`). Add auto layout is the step from
// "where I put it" to "how it is arranged": the frame becomes a flex row or column that looks as it did — the
// direction, the gap and the padding are read off the places the objects have, the order in the code becomes the
// order on the page, and the objects give up their `left` / `top`. The other way round, Free writes down the place
// every object has now, so taking the layout off moves nothing.
//
//   object.auto-layout
//     targets   [frame, child…]                        a frame gets the layout, its children in any order
//               [object…] with `params.wrap: true`     loose objects get a new frame first (`object.frame`)
//     params    kids   [{ x, y, w, h, free }]          per child: its box counted from the frame's padding box, px
//               frame  { w, h }                        the frame's inner size
//               direction?  'row' | 'column' | 'grid'  asked for in the inspector; absent = read off the places
//               items       (wrap only) S2.7's boxes, one per target — what `object.frame` takes
//               padding?    (wrap only) px on every side: one object wrapped gets room around it, as a button does
//   object.free-layout
//     targets   [frame, child…]   params  kids, frame  as above
//
// One write, one ⌘Z each. The frame keeps its own size and place.

import MagicString from 'magic-string';

import { readAttributeState } from '../canvas-edit.ts';
import { walkIdElements } from '../element-ids.ts';
import { inlinePosition, refuse, writeStyle } from './constraints.ts';
import { objectFrame } from './frame.ts';
import { siblingModel } from './siblings.ts';
import type { EditOp, ElementRef, ResolvedEditOp } from './types.ts';
import type { CssPatch } from './words-css.ts';

const px = (n: number) => `${Math.round(n)}px`;
const LIMIT = 1_000_000;

export interface KidBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** placed freely now (else the frame's layout or the text flow arranges it) */
  free: boolean;
}
export type AutoDirection = 'row' | 'column' | 'grid';
export interface AutoLayout {
  direction: AutoDirection;
  gap: number;
  padding: { top: number; right: number; bottom: number; left: number };
  /** `align-items`, or null for the default */
  align: 'center' | 'flex-end' | 'flex-start' | null;
  /** grid only */
  columns: number;
  /** the kids' indexes in reading order */
  order: number[];
}

const median = (v: number[]): number => {
  if (v.length === 0) return 0;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
/** The free space between neighbours along one axis (negative = they overlap). */
const gapsAlong = (k: readonly KidBox[], axis: 'x' | 'y'): number[] => {
  const size = axis === 'x' ? 'w' : 'h';
  const s = [...k].sort((a, b) => a[axis] - b[axis]);
  return s.slice(1).map((b, i) => b[axis] - ((s[i] as KidBox)[axis] + (s[i] as KidBox)[size]));
};
const spread = (v: number[]): number => Math.max(...v) - Math.min(...v);

/** Row or column, as the objects stand: the axis on which none of them overlap; a tie goes to the longer spread. */
export function directionOf(kids: readonly KidBox[]): 'row' | 'column' {
  if (kids.length < 2) return 'column';
  const clear = (axis: 'x' | 'y') => gapsAlong(kids, axis).every((g) => g >= -1);
  const [row, column] = [clear('x'), clear('y')];
  if (row !== column) return row ? 'row' : 'column';
  return spread(kids.map((k) => k.x + k.w / 2)) > spread(kids.map((k) => k.y + k.h / 2))
    ? 'row'
    : 'column';
}

/** The layout that draws `kids` as they stand in a frame of `frame`'s inner size. Pure. */
export function autoLayoutOf(
  kids: readonly KidBox[],
  frame: { w: number; h: number },
  asked?: AutoDirection
): AutoLayout {
  const direction = asked ?? directionOf(kids);
  const idx = kids.map((_, i) => i);
  const at = (i: number) => kids[i] as KidBox;
  const main = direction === 'column' ? 'y' : 'x';
  const cross = main === 'x' ? 'y' : 'x';
  const crossSize = cross === 'x' ? 'w' : 'h';
  let order: number[];
  let columns = 1;
  let gap: number;
  if (direction === 'grid') {
    // rows first: an object starts a new row when it begins below the middle of the row's first one
    const byY = [...idx].sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x);
    const rows: number[][] = [];
    for (const i of byY) {
      const row = rows[rows.length - 1];
      const head = row ? at(row[0] as number) : null;
      if (row && head && at(i).y < head.y + head.h / 2) row.push(i);
      else rows.push([i]);
    }
    for (const r of rows) r.sort((a, b) => at(a).x - at(b).x);
    order = rows.flat();
    columns = Math.max(1, ...rows.map((r) => r.length));
    if (rows.length === kids.length && kids.length > 1) columns = Math.min(2, kids.length);
    const across = rows.flatMap((r) => gapsAlong(r.map(at), 'x'));
    gap = Math.max(0, median(across));
  } else {
    order = [...idx].sort((a, b) => at(a)[main] - at(b)[main] || at(a)[cross] - at(b)[cross]);
    gap = Math.max(0, median(gapsAlong(kids, main)));
  }
  const left = Math.max(0, Math.min(...kids.map((k) => k.x)));
  const top = Math.max(0, Math.min(...kids.map((k) => k.y)));
  // the far sides stay as roomy as the near ones, unless the objects really reach closer to the edge
  const right = Math.max(0, frame.w - Math.max(...kids.map((k) => k.x + k.w)));
  const bottom = Math.max(0, frame.h - Math.max(...kids.map((k) => k.y + k.h)));
  const padding = {
    top: Math.round(top),
    left: Math.round(left),
    right: Math.round(Math.min(left, right)),
    bottom: Math.round(Math.min(top, bottom)),
  };
  let align: AutoLayout['align'] = null;
  if (direction !== 'grid') {
    const starts = spread(kids.map((k) => k[cross]));
    const mids = spread(kids.map((k) => k[cross] + k[crossSize] / 2));
    const ends = spread(kids.map((k) => k[cross] + k[crossSize]));
    // never the default `stretch`: an object keeps the size it was drawn at
    align =
      kids.length < 2 || (starts <= mids && starts <= ends)
        ? 'flex-start'
        : mids <= ends
          ? 'center'
          : 'flex-end';
  }
  return { direction, gap: Math.round(gap), padding, align, columns, order };
}

/** One value when all four sides agree, else the four in CSS order. */
export function paddingCss(p: AutoLayout['padding']): string | null {
  const v = [p.top, p.right, p.bottom, p.left];
  if (v.every((n) => n === 0)) return null;
  return v.every((n) => n === v[0]) ? px(v[0] as number) : v.map(px).join(' ');
}

const PADDING_OFF: CssPatch = {
  'padding-top': null,
  'padding-right': null,
  'padding-bottom': null,
  'padding-left': null,
};

const UNKNOWN = 'The canvas did not say where the objects are; try again.';
const fin = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMIT;

function boxesOf(req: ResolvedEditOp, n: number): KidBox[] {
  const raw = req.params.kids;
  if (!Array.isArray(raw) || raw.length !== n) return refuse(req, UNKNOWN);
  return raw.map((r) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    if (!fin(o.x) || !fin(o.y) || !fin(o.w) || !fin(o.h)) return refuse(req, UNKNOWN);
    return { x: o.x, y: o.y, w: o.w, h: o.h, free: o.free === true };
  });
}
function innerOf(req: ResolvedEditOp): { w: number; h: number } {
  const f = req.params.frame;
  const o = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
  if (!fin(o.w) || !fin(o.h)) return refuse(req, UNKNOWN);
  return { w: o.w, h: o.h };
}

/** Put the frame's children in `order` (indexes into `kids`). Unchanged when they already are. */
function reordered(
  source: string,
  req: ResolvedEditOp,
  frame: ElementRef,
  kids: readonly ElementRef[],
  order: readonly number[]
): string {
  const walk = walkIdElements(source, req.file);
  if (!walk.ok) return refuse(req, 'This canvas does not parse; fix it before editing.');
  const model = siblingModel(source, req.file);
  const box = walk.elements.find((e) => e.id === frame.element);
  const group = box ? model.byParent.get(box.start) : undefined;
  const spans = kids.map((k) => walk.elements.find((e) => e.id === k.element));
  // children that come from a repeat or a condition cannot be put in another order in the code: they keep theirs
  if (!group || spans.some((e) => !e || model.at.get(e.start)?.group !== group)) return source;
  const slots = (spans as Array<{ start: number; end: number }>)
    .map((e) => ({ start: e.start, end: e.end }))
    .sort((a, b) => a.start - b.start);
  const s = new MagicString(source);
  order.forEach((k, i) => {
    const from = spans[k] as { start: number; end: number };
    const slot = slots[i] as { start: number; end: number };
    if (from.start !== slot.start)
      s.overwrite(slot.start, slot.end, source.slice(from.start, from.end));
  });
  return s.toString();
}

function arrange(
  source: string,
  req: ResolvedEditOp,
  frame: ElementRef,
  kids: readonly ElementRef[],
  layout: AutoLayout
): string {
  const grid = layout.direction === 'grid';
  let out = writeStyle(source, req, frame, {
    ...PADDING_OFF,
    display: grid ? 'grid' : 'flex',
    'flex-direction': layout.direction === 'column' ? 'column' : null,
    'grid-template-columns': grid ? `repeat(${layout.columns}, max-content)` : null,
    'align-items': layout.align,
    gap: layout.gap > 0 ? px(layout.gap) : null,
    padding: paddingCss(layout.padding),
  });
  for (const k of kids)
    out = writeStyle(out, req, k, {
      position: null,
      left: null,
      top: null,
      right: null,
      bottom: null,
      // a row must not squeeze an object that was drawn at a size of its own
      ...(grid ? {} : { 'flex-shrink': '0' }),
    });
  return reordered(out, req, frame, kids, layout.order);
}

const ASKED: readonly unknown[] = ['row', 'column', 'grid'];

export const objectAutoLayout: EditOp = {
  id: 'object.auto-layout',
  apply(source, req) {
    const asked = ASKED.includes(req.params.direction)
      ? (req.params.direction as AutoDirection)
      : undefined;
    if (req.params.wrap === true) {
      const framed = objectFrame.apply(source, req);
      const made = framed.created?.[0];
      if (!made) return refuse(req, 'Select something to arrange.');
      const layout = autoLayoutOf(boxesOf(req, req.targets.length), innerOf(req), asked);
      const pad = req.params.padding;
      if (fin(pad) && pad >= 0 && pad <= 1000)
        layout.padding = { top: pad, right: pad, bottom: pad, left: pad };
      let out = arrange(framed.source, req, made, req.targets, layout);
      // a new frame hugs what it holds, so adding to it or taking away re-sizes it
      out = writeStyle(out, req, made, { width: null, height: null });
      if (fin(pad) && pad > 0) {
        // the room goes around the object, which itself stays where it was
        const px0 = (prop: 'left' | 'top'): number | null => {
          const at = readAttributeState(req.file, out, made.element, `style.${prop}`);
          return at.kind === 'literal' ? Number.parseFloat(at.value) : null;
        };
        const [l, t] = [px0('left'), px0('top')];
        if (l !== null && t !== null)
          out = writeStyle(out, req, made, { left: px(l - pad), top: px(t - pad) });
      }
      return { source: out, created: [made] };
    }
    const [frame, ...kids] = req.targets;
    if (!frame || kids.length === 0) return refuse(req, 'Put something in the frame first.');
    const boxes = boxesOf(req, kids.length);
    return { source: arrange(source, req, frame, kids, autoLayoutOf(boxes, innerOf(req), asked)) };
  },
};

export const objectFreeLayout: EditOp = {
  id: 'object.free-layout',
  apply(source, req) {
    const [frame, ...kids] = req.targets;
    if (!frame) return refuse(req, 'Select a frame first.');
    const boxes = kids.length ? boxesOf(req, kids.length) : [];
    const inner = kids.length ? innerOf(req) : null;
    let out = source;
    kids.forEach((k, i) => {
      const b = boxes[i] as KidBox;
      out = writeStyle(out, req, k, {
        position: 'absolute',
        left: px(b.x),
        top: px(b.y),
        right: null,
        bottom: null,
        'flex-shrink': null,
        // rounded up: a line of text cut by a fraction of a pixel would wrap
        ...(b.free ? {} : { width: `${Math.ceil(b.w)}px`, height: `${Math.ceil(b.h)}px` }),
      });
    });
    out = writeStyle(out, req, frame, {
      ...PADDING_OFF,
      display: null,
      'flex-direction': null,
      'flex-wrap': null,
      'justify-content': null,
      'align-items': null,
      'grid-template-columns': null,
      gap: null,
      padding: null,
      // nothing is left in the flow to hold the frame open, so its size is written down (its border comes on top)
      ...(inner && req.params.hold === true ? { width: px(inner.w), height: px(inner.h) } : {}),
    });
    const pos = inlinePosition(out, req, frame);
    if (kids.length && req.params.relativeParent === true && (!pos || pos === 'static'))
      out = writeStyle(out, req, frame, { position: 'relative' });
    return { source: out };
  },
};
