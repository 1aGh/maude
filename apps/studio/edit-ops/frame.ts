// edit-ops/frame.ts — `object.frame` (⌥⌘G, ⌘G in Edit): wrap the selection in a new frame (S2.6).
//
// "Frame · stacked ↓": a plain `<div>` with `display: flex; flex-direction: column`, placed where the
// first selected object was, holding the selected objects in their source order (objects that were
// not side by side are gathered into it). Every selected object keeps its id (it moves, it is not
// rewritten); the new frame gets a NEW readable id ("frame", "frame-2", …), returned in `created` so
// the canvas selects it. Only direct children of one JSX parent can be framed together — an object
// in a repeat or a condition, objects in different parents, an artboard: refused with a plain line.
//
// Objects placed freely (`position: absolute` — everything a person draws by hand) keep their places: the canvas then
// sends `params.items` (S2.7's measured boxes, one per target) and the frame is placed freely too, exactly around
// them, with each object's `left` / `top` counted from the new frame. Nothing moves on the page. Without `items` the
// frame is the stacked one above; `params.layout` (`{ direction, gap }`, what the parent does with them now) keeps a
// row a row instead of turning it into a column.

import MagicString from 'magic-string';

import { CanvasEditError, spanWithFraming } from '../canvas-edit.ts';
import { generateElementId, usedIds, walkIdElements } from '../element-ids.ts';
import { parseItems } from './arrange.ts';
import { writeStyle } from './constraints.ts';
import { lineIndent, reindent, type SiblingGroup, siblingModel } from './siblings.ts';
import type { EditOp, ResolvedEditOp } from './types.ts';

export const FRAME_STYLE = "style={{ display: 'flex', flexDirection: 'column' }}";

const px = (n: number) => `${Math.round(n)}px`;

/** The frame around objects placed freely: its own box, and the source with every object counted from it. */
function placedFrame(
  source: string,
  req: ResolvedEditOp
): { source: string; style: string } | null {
  if (!Array.isArray(req.params.items)) return null;
  const items = parseItems(req, 1, 'something to frame');
  const x = Math.min(...items.map((i) => i.x));
  const y = Math.min(...items.map((i) => i.y));
  const right = Math.max(...items.map((i) => i.x + i.w));
  const bottom = Math.max(...items.map((i) => i.y + i.h));
  const head = items[0] as (typeof items)[number];
  // `left` / `top` and the visual box differ for a turned object: the distance between them is the same for the frame
  const left = Math.round(head.left + (x - head.x));
  const top = Math.round(head.top + (y - head.y));
  let out = source;
  req.targets.forEach((t, i) => {
    const it = items[i] as (typeof items)[number];
    out = writeStyle(out, req, t, {
      left: px(it.left - left),
      top: px(it.top - top),
      right: null,
      bottom: null,
    });
  });
  const css = `position: 'absolute', left: '${left}px', top: '${top}px', width: '${px(right - x)}', height: '${px(bottom - y)}'`;
  return { source: out, style: `style={{ ${css} }}` };
}

/** The frame that goes on doing what the parent's layout does with the objects now. */
function layoutStyle(raw: unknown): string {
  const l = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (l?.direction !== 'row') return FRAME_STYLE;
  const gap =
    typeof l.gap === 'number' && Number.isFinite(l.gap) && l.gap > 0 && l.gap <= 10_000
      ? `, gap: '${px(l.gap)}'`
      : '';
  return `style={{ display: 'flex'${gap} }}`;
}

const NOT_BESIDE = 'Frame works on objects that sit side by side in the same place.';

export const objectFrame: EditOp = {
  id: 'object.frame',
  apply(given, req) {
    const err = (message: string, id = '') =>
      new CanvasEditError(message, { canvas: req.file, id });
    if (req.targets.length === 0) throw err('Select something to frame.');
    const placed = placedFrame(given, req);
    const source = placed?.source ?? given;
    const walk = walkIdElements(source, req.file);
    if (!walk.ok) throw err('This canvas does not parse.');
    const model = siblingModel(source, req.file);
    const picked = new Set<number>();
    let group: SiblingGroup | null = null;
    let artboard = req.targets[0]?.artboard ?? '';
    for (const t of req.targets) {
      const el = walk.elements.find((e) => e.id === t.element);
      if (!el) throw err(NOT_BESIDE, t.element);
      if (el.tag === 'DCArtboard' || el.tag === 'DCSection')
        throw err('An artboard is not framed; frame what is inside it.', t.element);
      const hit = model.at.get(el.start);
      if (!hit) throw err(NOT_BESIDE, t.element);
      if (group && hit.group !== group) throw err(NOT_BESIDE, t.element);
      group = hit.group;
      picked.add(hit.index);
      artboard = t.artboard;
    }
    if (!group) throw err(NOT_BESIDE);
    const siblings = group.kids;
    const kids = [...picked]
      .sort((a, b) => a - b)
      .map((i) => siblings[i] as { start: number; end: number });
    const first = kids[0] as { start: number; end: number };
    const indent = lineIndent(source, first.start);
    const unit = indent.includes('\t') ? '\t' : '  ';
    const id = generateElementId({ tag: 'div', dcElement: 'frame' }, usedIds(walk.elements));
    const inner = kids
      .map((k) => `\n${indent}${unit}${reindent(source.slice(k.start, k.end), '', unit)}`)
      .join('');
    const style = placed?.style ?? layoutStyle(req.params.layout);
    const wrapper = `<div data-cd-id="${id}" ${style}>${inner}\n${indent}</div>`;
    const s = new MagicString(source);
    s.overwrite(first.start, first.end, wrapper);
    for (const k of kids.slice(1)) {
      // a child on its own line goes with its line break; one that shares a line goes alone
      const [rs] = spanWithFraming(source, k.start, k.end);
      const own = /^\s*$/.test(source.slice(source.lastIndexOf('\n', k.start - 1) + 1, k.start));
      s.remove(own ? rs : k.start, k.end);
    }
    return { source: s.toString(), created: [{ artboard, element: id }] };
  },
};
