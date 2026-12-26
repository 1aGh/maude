// editing/free-drag-model.ts — the arithmetic of dragging objects placed freely (Figma's move). Pure: rects and
// numbers in, numbers out; free-drag.tsx measures and draws.
//
//   · the whole selection moves by one delta; ⇧ keeps it on the axis it moved furthest along;
//   · the edges and middles of the moving box catch those of its neighbours and of the frame it is over (5 screen px,
//     whatever the zoom), and the lines that caught it are drawn; ⌘ held lets it go everywhere;
//   · the result is whole pixels, so what the inspector says is what the file holds.

import {
  computeSnap,
  type GuideLineCandidate,
  type Rect,
  type SnapGuide,
} from '../use-snap-guides.tsx';

export type { Rect, SnapGuide } from '../use-snap-guides.tsx';

/** How close (screen px) an edge has to come to catch. */
export const CATCH_PX = 5;

export interface Delta {
  dx: number;
  dy: number;
}

/** The smallest box around all of them; null for none. */
export function unionOf(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return {
    x,
    y,
    w: Math.max(...rects.map((r) => r.x + r.w)) - x,
    h: Math.max(...rects.map((r) => r.y + r.h)) - y,
  };
}

/** ⇧: only the axis the pointer went further along. */
export function lockAxis(d: Delta, shift: boolean): Delta {
  if (!shift) return d;
  return Math.abs(d.dx) >= Math.abs(d.dy) ? { dx: d.dx, dy: 0 } : { dx: 0, dy: d.dy };
}

/** The frame's edges and middles as lines the moving box can catch. */
export function frameLines(frame: Rect): GuideLineCandidate[] {
  const x = [frame.x, frame.x + frame.w / 2, frame.x + frame.w];
  const y = [frame.y, frame.y + frame.h / 2, frame.y + frame.h];
  return [
    ...x.map((pos) => ({ axis: 'x' as const, pos, from: frame.y, to: frame.y + frame.h })),
    ...y.map((pos) => ({ axis: 'y' as const, pos, from: frame.x, to: frame.x + frame.w })),
  ];
}

export interface MoveInput {
  /** the selection's box before the drag */
  start: Rect;
  /** the pointer's way since the press, in the same units */
  raw: Delta;
  shift: boolean;
  /** ⌘ — no catching */
  loose: boolean;
  others: readonly Rect[];
  frame: Rect | null;
  /** screen px per unit */
  scale: number;
}

/** How far the selection goes, in whole units, and the lines that caught it. */
export function moveBy(i: MoveInput): { by: Delta; guides: SnapGuide[] } {
  const free = lockAxis(i.raw, i.shift);
  const proposed: Rect = { ...i.start, x: i.start.x + free.dx, y: i.start.y + free.dy };
  const k = i.scale > 0 ? i.scale : 1;
  const hit = computeSnap(proposed, [...i.others], {
    gridSize: 0,
    tolerance: CATCH_PX / k,
    disabled: i.loose,
    guideLines: i.frame ? frameLines(i.frame) : [],
  });
  // a held axis stays held: nothing on it may catch
  const heldX = i.shift && free.dx === 0;
  const heldY = i.shift && free.dy === 0;
  const by = {
    dx: heldX ? 0 : Math.round(hit.x - i.start.x),
    dy: heldY ? 0 : Math.round(hit.y - i.start.y),
  };
  return {
    by,
    guides: hit.guides.filter((g) => !(g.axis === 'x' ? heldX : heldY)),
  };
}

/** Drop every element that sits inside another one of the list: the outer one carries it. */
export function outermost<T extends { contains(other: never): boolean }>(els: readonly T[]): T[] {
  return els.filter((el) => !els.some((o) => o !== el && o.contains(el as never)));
}
