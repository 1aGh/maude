// edit-ops/insert-shape.ts — `object.insert-shape` and `artboard.draw` (S2.13, ed-shape: "R draws a rectangle").
//
// The Frame (F) and Shape (R, and More: Line · Ellipse · Polygon) tools draw by dragging; the drag ends in ONE of
// these ops, so a drawing is one write and one undo step. Everything written is plain TSX a v1 peer reads as it
// always did: a `<div>` with an inline style and a fresh readable `data-cd-id` ("frame", "rectangle", "ellipse-2").
// A shape additionally carries `data-shape="rectangle|ellipse|line|polygon"` — an inert data attribute, the one
// thing the inspector and the selection read to say "Shape" (a frame has none).
//
//   object.insert-shape  params { kind: 'frame' | 'rectangle' | 'ellipse' | 'line' | 'polygon',
//                                 artboard, rect?: { x, y, w, h }, line?: { x1, y1, x2, y2 }, sides?: 3..12,
//                                 relativeParent?: true }
//     targets[0]  the frame the drawing goes into (absent = the artboard `artboard` itself). `rect` / `line` are
//                 in that container's own px (what the canvas measures from its box). `relativeParent: true`
//                 (the canvas saw the container is `position: static`) gives it `position: relative` so the
//                 numbers mean what they say — as Place freely does.
//   artboard.draw        params { rect: { x, y, w, h } }  (world px, an empty stretch of the canvas)
//     A new Fixed size artboard (`kind="digital"` `fixed`) of that size, its place in the layout lane.
//
// Colours are neutral role tokens with a literal fallback (TD3): a frame `var(--bg-1, …)` with a hairline border, a
// shape `var(--bg-3, …)`, a line's stroke `var(--fg-1, …)`, a text `var(--fg-0, …)` — see SHAPE_FILL below.
// Refused (nothing written): a rect under 1 px or past 10 000, a parent the file computes, a self-closing
// component parent that is not a plain element.
//
// Same result by hand: `canvas-tsx.md` § "Draw a frame or a shape".

import MagicString from 'magic-string';
import { parseSync } from 'oxc-parser';

import { applyInsertArtboard, applySetArtboardKind, TEXT_FONT_FALLBACK } from '../canvas-edit.ts';
import { generateElementId, type IdElement, usedIds, walkIdElements } from '../element-ids.ts';
import { ARTBOARD_ID_RE } from './artboard-resize.ts';
import { inlinePosition, refuse, writeStyle } from './constraints.ts';
import { polygonClip } from './polygon.ts';
import { lineIndent } from './siblings.ts';
import { slotCss } from './slot-defaults.ts';
import { ROLE_CLASS_RE } from './text-style.ts';
import type { EditOp, EditOpOutput, ElementRef, ResolvedEditOp } from './types.ts';

export const SHAPE_KINDS = ['frame', 'rectangle', 'ellipse', 'line', 'polygon'] as const;
export type DrawnKind = (typeof SHAPE_KINDS)[number];

/**
 * What a new object is made of (TD3, Michal's UX-audit decision `v2-michal-ux-audit-td-decisions`, F02): a NEUTRAL
 * role token with a fixed literal fallback behind it — never `--accent` (the accent is a signal, not a default) and
 * never `currentColor` (it inherits whatever the parent says, white text included). The literal is what a canvas
 * with no design system sees: its artboard is `var(--bg-0, #ffffff)`, so every fallback differs from white, and a
 * frame (a container whose surface may be close to the artboard's) also gets a hairline border, so no fresh object
 * disappears after deselect, in either theme, with or without a system. ds-check exempts a literal that sits in a
 * role token's fallback (`ds/canvas-check.ts` `roleFallbackSpans`). The literals are the Inspector's slot defaults
 * (`slot-defaults.ts`), so a drawn shape and an Inspector "+" paint are one colour. Supersedes r1 #8's `currentColor` fallback.
 */
export const SHAPE_FILL = slotCss('fill');
export const FRAME_FILL = slotCss('background');
export const FRAME_BORDER = slotCss('border');
export const LINE_STROKE = slotCss('stroke');
export const TEXT_COLOR = slotCss('text');
/** What a text or a line is drawn with where its own colour could not be seen (a dark artboard; the canvas says so). */
export const LIGHT_INK = slotCss('gradientEnd');

const MAX_PX = 10_000;
const DEFAULT_SIDES = 6;

const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (n: number, places = 2): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};
const px = (n: number) => `${Math.round(n)}px`;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function boxOf(req: ResolvedEditOp, raw: unknown): Box {
  if (!isRec(raw) || !num(raw.x) || !num(raw.y) || !num(raw.w) || !num(raw.h))
    return refuse(req, 'The canvas did not say where you drew; try again.');
  if (Math.abs(raw.x) > MAX_PX || Math.abs(raw.y) > MAX_PX)
    return refuse(req, 'That is too far from the artboard.');
  if (raw.w < 1 || raw.h < 1 || raw.w > MAX_PX || raw.h > MAX_PX)
    return refuse(req, 'Drag a little further to draw it.');
  return { x: raw.x, y: raw.y, w: raw.w, h: raw.h };
}

export { polygonClip };

type Style = Array<[string, string]>;

function styleFor(req: ResolvedEditOp, kind: DrawnKind): { style: Style; shape: string | null } {
  const p = req.params;
  if (kind === 'line') {
    const l = p.line;
    if (!isRec(l) || !num(l.x1) || !num(l.y1) || !num(l.x2) || !num(l.y2))
      return refuse(req, 'The canvas did not say where you drew; try again.');
    if ([l.x1, l.y1, l.x2, l.y2].some((n) => Math.abs(n as number) > MAX_PX))
      return refuse(req, 'That is too far from the artboard.');
    const dx = l.x2 - l.x1;
    const dy = l.y2 - l.y1;
    const len = Math.hypot(dx, dy);
    if (len < 1) return refuse(req, 'Drag a little further to draw it.');
    const deg = round((Math.atan2(dy, dx) * 180) / Math.PI);
    const style: Style = [
      ['position', 'absolute'],
      ['left', px(l.x1)],
      ['top', px(l.y1)],
      ['width', px(len)],
      ['height', '0'],
      ['borderTop', `2px solid ${req.params.light === true ? LIGHT_INK : LINE_STROKE}`],
    ];
    if (deg !== 0) {
      style.push(['transform', `rotate(${deg}deg)`], ['transformOrigin', '0 0']);
    }
    return { style, shape: 'line' };
  }
  const b = boxOf(req, p.rect);
  const style: Style = [
    ['position', 'absolute'],
    ['left', px(b.x)],
    ['top', px(b.y)],
    ['width', px(b.w)],
    ['height', px(b.h)],
    ['background', kind === 'frame' ? FRAME_FILL : SHAPE_FILL],
  ];
  if (kind === 'frame')
    style.push(['border', `1px solid ${FRAME_BORDER}`], ['boxSizing', 'border-box']);
  if (kind === 'ellipse') style.push(['borderRadius', '50%']);
  if (kind === 'polygon') {
    const sides = p.sides === undefined ? DEFAULT_SIDES : p.sides;
    if (!Number.isInteger(sides) || (sides as number) < 3 || (sides as number) > 12)
      return refuse(req, 'A polygon has 3 to 12 sides.');
    style.push(['clipPath', polygonClip(sides as number)]);
  }
  return { style, shape: kind === 'frame' ? null : kind };
}

const styleText = (style: Style): string =>
  `{{ ${style.map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')} }}`;

/** `child` as the last child of `parent` (a self-closing parent opens up). Shared with the Pen's path (path.ts). */
export function appendChild(
  source: string,
  parent: IdElement,
  child: string,
  req: ResolvedEditOp
): string {
  const s = new MagicString(source);
  const indent = lineIndent(source, parent.start);
  const unit = indent.includes('\t') ? '\t' : '  ';
  const text = source.slice(parent.start, parent.end);
  if (text.endsWith('/>')) {
    // a self-closing parent opens up: `<div … />` → `<div …>\n  <child />\n</div>`
    if (!/^[a-z]/.test(parent.tag) && parent.tag !== 'DCArtboard')
      return refuse(req, 'Draw inside a frame, not a component.');
    s.overwrite(
      parent.end - 2,
      parent.end,
      `>\n${indent}${unit}${child}\n${indent}</${parent.tag}>`
    );
  } else {
    // from the last character of the parent, never one past it: a neighbour's closing tag may start right there
    const close = source.lastIndexOf('</', parent.end - 1);
    const own = /^\s*$/.test(source.slice(source.lastIndexOf('\n', close - 1) + 1, close));
    if (own) s.appendLeft(source.lastIndexOf('\n', close - 1), `\n${indent}${unit}${child}`);
    else s.appendLeft(close, child);
  }
  return s.toString();
}

/**
 * S2.22 — a frame that lives outside this artboard's own JSX is a component several artboards share: a drawing in
 * it would appear in every one of them. The edit-op addresses source, not one instance, so it does not guess; it
 * says what happened, that nothing was written, and the one verb (CONTRACT §4).
 */
export const SHARED_FRAME_LINE =
  'That frame is shared by several artboards, so a drawing would appear in all of them. Nothing was drawn. Detach it to draw on this artboard only.';

/**
 * r2-text-tool (UX audit U01 · D1 · A1 · GD-10) — Edit's Text (T) clicked on an artboard: a text where the pointer
 * acted. `at` is the click in the container's own px; the text is the system's body style (`role: 't-body'`, sent
 * only when the canvas saw that rule) or, without one, the body font token with the system UI sans behind it —
 * never the browser's default serif.
 */
function textChild(req: ResolvedEditOp, id: string): string {
  const at = req.params.at;
  if (!isRec(at) || !num(at.x) || !num(at.y))
    return refuse(req, 'The canvas did not say where you clicked; try again.');
  if (Math.abs(at.x) > MAX_PX || Math.abs(at.y) > MAX_PX)
    return refuse(req, 'That is too far from the artboard.');
  const role = req.params.role;
  if (role !== undefined && (typeof role !== 'string' || !ROLE_CLASS_RE.test(role)))
    return refuse(req, 'That text style is not one of this system’s styles.');
  const style: Style = [
    ['position', 'absolute'],
    ['left', px(at.x)],
    ['top', px(at.y)],
    ['margin', '0'],
    // as wide as its words: near the edge of its frame the browser would break the line on its own
    ['width', 'max-content'],
  ];
  // a system body style carries its own font and colour; without one, the neutral text role + the body font
  const light = req.params.light === true;
  if (!role)
    style.push(['color', light ? LIGHT_INK : TEXT_COLOR], ['fontFamily', TEXT_FONT_FALLBACK]);
  else if (light) style.push(['color', LIGHT_INK]);
  const cls = role ? ` className="${role}"` : '';
  return `<p data-cd-id="${id}"${cls} style=${styleText(style)}>Text</p>`;
}

export const objectInsertShape: EditOp = {
  id: 'object.insert-shape',
  apply(source, req) {
    const kind = req.params.kind;
    if (kind === 'text') return insertText(source, req);
    if (typeof kind !== 'string' || !(SHAPE_KINDS as readonly string[]).includes(kind))
      return refuse(req, 'Pick Frame, Rectangle, Ellipse, Line or Polygon.');
    const artboard = req.params.artboard;
    if (typeof artboard !== 'string' || !ARTBOARD_ID_RE.test(artboard))
      return refuse(req, 'That artboard is not on this canvas.');
    const walk = walkIdElements(source, req.file);
    if (!walk.ok) return refuse(req, 'This canvas does not parse; fix it before editing.');

    const parentRef: ElementRef | undefined = req.targets[0];
    const parent = parentRef
      ? walk.elements.find((e) => e.id === parentRef.element)
      : walk.elements.find((e) => e.tag === 'DCArtboard' && e.artboard === artboard);
    if (!parent) return refuse(req, 'That frame is not on this canvas.');
    if (parent.artboard !== artboard) return refuse(req, SHARED_FRAME_LINE);

    const { style, shape } = styleFor(req, kind as DrawnKind);
    const id = generateElementId({ tag: 'div', dcElement: kind }, usedIds(walk.elements));
    const attrs = [`data-cd-id="${id}"`, ...(shape ? [`data-shape="${shape}"`] : [])];
    const child = `<div ${attrs.join(' ')} style=${styleText(style)} />`;

    let out = appendChild(source, parent, child, req);
    const check = parseSync('draw.tsx', out, { sourceType: 'module' });
    if (check.errors?.length)
      return refuse(req, 'That drawing would break the canvas; nothing was written.');

    // A frame the artboard does not place (position: static) needs `position: relative` for the numbers to mean
    // what they say (the artboard body already is relative).
    if (parentRef && req.params.relativeParent === true) {
      const pos = inlinePosition(out, req, parentRef);
      if (!pos || pos === 'static') out = writeStyle(out, req, parentRef, { position: 'relative' });
    }
    return { source: out, created: [{ artboard, element: id }] };
  },
};

/** The container half of `object.insert-shape` shared by a drawing and a text: the artboard, or the frame in it. */
function parentFor(source: string, req: ResolvedEditOp): { parent: IdElement; used: Set<string> } {
  const artboard = req.params.artboard;
  if (typeof artboard !== 'string' || !ARTBOARD_ID_RE.test(artboard))
    return refuse(req, 'That artboard is not on this canvas.');
  const walk = walkIdElements(source, req.file);
  if (!walk.ok) return refuse(req, 'This canvas does not parse; fix it before editing.');
  const parentRef: ElementRef | undefined = req.targets[0];
  const parent = parentRef
    ? walk.elements.find((e) => e.id === parentRef.element)
    : walk.elements.find((e) => e.tag === 'DCArtboard' && e.artboard === artboard);
  if (!parent) return refuse(req, 'That frame is not on this canvas.');
  if (parent.artboard !== artboard) return refuse(req, SHARED_FRAME_LINE);
  return { parent, used: usedIds(walk.elements) };
}

function insertText(source: string, req: ResolvedEditOp): EditOpOutput {
  const artboard = req.params.artboard as string;
  const { parent, used } = parentFor(source, req);
  const id = generateElementId({ tag: 'p', dcElement: 'text' }, used);
  let out = appendChild(source, parent, textChild(req, id), req);
  const check = parseSync('text.tsx', out, { sourceType: 'module' });
  if (check.errors?.length)
    return refuse(req, 'That text would break the canvas; nothing was written.');
  const parentRef: ElementRef | undefined = req.targets[0];
  if (parentRef && req.params.relativeParent === true) {
    const pos = inlinePosition(out, req, parentRef);
    if (!pos || pos === 'static') out = writeStyle(out, req, parentRef, { position: 'relative' });
  }
  return { source: out, created: [{ artboard, element: id }] };
}

// ── a Fixed size artboard on empty canvas ─────────────────────────────────────────────────────

const MIN_DRAWN = 64;
const MAX_DRAWN = 8192;

export const artboardDraw: EditOp = {
  id: 'artboard.draw',
  apply(source, req) {
    const b = boxOf(req, req.params.rect);
    const w = Math.max(MIN_DRAWN, Math.min(MAX_DRAWN, Math.round(b.w)));
    const h = Math.max(MIN_DRAWN, Math.min(MAX_DRAWN, Math.round(b.h)));
    const walk = walkIdElements(source, req.file);
    if (!walk.ok) return refuse(req, 'This canvas does not parse; fix it before editing.');
    const taken = new Set(
      walk.elements.filter((e) => e.tag === 'DCArtboard' && e.artboard).map((e) => e.artboard)
    );
    let n = taken.size + 1;
    while (taken.has(`artboard-${n}`)) n++;
    const id = `artboard-${n}`;
    {
      const made = applyInsertArtboard(req.file, source, {
        id,
        label: `Artboard ${n}`,
        width: w,
        height: h,
      });
      let out = applySetArtboardKind(req.file, made.source, id, 'digital').source;
      // `fixed`: the drawn height is the height (not a floor the content may grow past)
      const tag = new RegExp(`<DCArtboard\\b[^>]*\\bid="${id}"[^>]*?(?=>)`).exec(out);
      if (tag && !/\bfixed\b/.test(tag[0])) {
        const at = (tag.index ?? 0) + tag[0].length;
        out = `${out.slice(0, at)} fixed${out.slice(at)}`;
      }
      return {
        source: out,
        created: [{ artboard: id, element: id }],
        layout: { set: [{ id, x: Math.round(b.x), y: Math.round(b.y) }] },
      };
    }
  },
};
