// editing/group-resize.ts — the eight squares around several selected objects resize them together (Figma's group box).
//
// Every object keeps its place and its share of the box: drag a corner and the gaps grow with the objects. ⇧ keeps the
// proportions, ⌥ grows from the middle, esc puts everything back. An object that is as big as its words (a text) or as
// thin as a line keeps that side and only moves. Several objects of different frames work too: each counts in its own.
//
// One `object.move` edit-op with `boxes`: one write, one row in the history, one ⌘Z.

import { boxSize } from '../box-size.ts';
import type { EditOpResult } from '../edit-ops/types.ts';
import { isReadOnlyCanvas } from '../read-only-mode.ts';
import type { Selection } from '../use-selection-set.tsx';
import { type ObjectTarget, objectTargets, placementOf, worldScaleOf } from './arrange.ts';
import type { EditOpAsk } from './edit-op.ts';
import { isLockedDom } from './selection.tsx';

/** Which side of the box a square is on: -1 the near one, 1 the far one, 0 neither. */
export interface Grip {
  x: -1 | 0 | 1;
  y: -1 | 0 | 1;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MIN = 4; // screen px: a box never turns inside out

/** The box after the pointer went (dx, dy) with this square. Screen px. Pure. */
export function resizedBox(
  box: Rect,
  grip: Grip,
  dx: number,
  dy: number,
  mods: { shift: boolean; alt: boolean }
): Rect {
  const both = mods.alt ? 2 : 1;
  let sx = grip.x === 0 || box.width === 0 ? 1 : (box.width + grip.x * dx * both) / box.width;
  let sy = grip.y === 0 || box.height === 0 ? 1 : (box.height + grip.y * dy * both) / box.height;
  if (mods.shift) {
    // the side that went further leads; an edge takes the other axis along
    const s = grip.x === 0 ? sy : grip.y === 0 ? sx : Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy;
    sx = s;
    sy = s;
  }
  const width = Math.max(MIN, box.width * sx);
  const height = Math.max(MIN, box.height * sy);
  const at = (g: -1 | 0 | 1, near: number, size: number, next: number) =>
    mods.alt || g === 0 ? near + (size - next) / 2 : g === -1 ? near + size - next : near;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return {
    left: r(at(grip.x, box.left, box.width, width)),
    top: r(at(grip.y, box.top, box.height, height)),
    width: r(width),
    height: r(height),
  };
}

export interface GroupItem {
  target: ObjectTarget;
  /** its box on screen before the drag */
  rect: Rect;
  /** screen px per its own px */
  k: number;
  left: number;
  top: number;
  /** its own size, and what `width` / `height` leave out of it (padding, border) */
  w: number;
  h: number;
  insetW: number;
  insetH: number;
  /** the side follows the box; else it is as big as its content */
  sizesW: boolean;
  sizesH: boolean;
}

export interface NextBox {
  left: number;
  top: number;
  width: number | null;
  height: number | null;
}

/** Where an object goes when the box `from` becomes `to`: its own px, whole. Pure. */
export function nextBox(i: GroupItem, from: Rect, to: Rect): NextBox {
  const sx = from.width > 0 ? to.width / from.width : 1;
  const sy = from.height > 0 ? to.height / from.height : 1;
  // an object that keeps its size keeps its middle in the box
  const x = i.sizesW
    ? to.left + (i.rect.left - from.left) * sx
    : to.left + (i.rect.left + i.rect.width / 2 - from.left) * sx - i.rect.width / 2;
  const y = i.sizesH
    ? to.top + (i.rect.top - from.top) * sy
    : to.top + (i.rect.top + i.rect.height / 2 - from.top) * sy - i.rect.height / 2;
  return {
    left: Math.round(i.left + (x - i.rect.left) / i.k),
    top: Math.round(i.top + (y - i.rect.top) / i.k),
    width: i.sizesW && sx !== 1 ? Math.max(1, Math.round(i.w * sx)) : null,
    height: i.sizesH && sy !== 1 ? Math.max(1, Math.round(i.h * sy)) : null,
  };
}

const px = (v: string): number => Number.parseFloat(v) || 0;

/** The selection as items, or null when a drag of these squares could not do what it shows. */
export function groupItems(selected: readonly Selection[], doc: Document): GroupItem[] | null {
  if (selected.length < 2 || isReadOnlyCanvas() || selected.some((s) => !s.id)) return null;
  const targets = objectTargets(selected, doc);
  if (targets.length !== selected.length) return null;
  const out: GroupItem[] = [];
  for (const target of targets) {
    const el = target.el;
    const cs = getComputedStyle(el);
    const at = placementOf(cs);
    if (!at || isLockedDom(el)) return null;
    const r = el.getBoundingClientRect();
    const { w, h } = boxSize(el);
    const inner = cs.boxSizing !== 'border-box';
    const own = (v: string) => /^\d+(\.\d+)?px$/.test(v);
    const path = el.getAttribute('data-shape') === 'path';
    out.push({
      target,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      k: worldScaleOf(el),
      ...at,
      w,
      h,
      insetW: inner
        ? px(cs.paddingLeft) +
          px(cs.paddingRight) +
          px(cs.borderLeftWidth) +
          px(cs.borderRightWidth)
        : 0,
      insetH: inner
        ? px(cs.paddingTop) +
          px(cs.paddingBottom) +
          px(cs.borderTopWidth) +
          px(cs.borderBottomWidth)
        : 0,
      sizesW: path || own(el.style.width),
      sizesH: path || (own(el.style.height) && px(el.style.height) > 0),
    });
  }
  return out;
}

export const unionOf = (rects: readonly Rect[]): Rect => {
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  return {
    left,
    top,
    width: Math.max(...rects.map((r) => r.left + r.width)) - left,
    height: Math.max(...rects.map((r) => r.top + r.height)) - top,
  };
};

export function groupResizeAsk(items: readonly GroupItem[], next: readonly NextBox[]): EditOpAsk {
  return {
    op: 'object.move',
    targets: items.map((i) => i.target.ref),
    params: {
      boxes: items.map((i, n) => {
        const b = next[n] as NextBox;
        return {
          from: { left: Math.round(i.left), top: Math.round(i.top), w: i.w, h: i.h },
          left: b.left,
          top: b.top,
          ...(b.width === null ? {} : { width: Math.max(1, b.width - i.insetW) }),
          ...(b.height === null ? {} : { height: Math.max(1, b.height - i.insetH) }),
        };
      }),
    },
  };
}

type Kept = Pick<CSSStyleDeclaration, 'left' | 'top' | 'right' | 'bottom' | 'width' | 'height'>;
const KEYS = ['left', 'top', 'right', 'bottom', 'width', 'height'] as const;

/** Start resizing from a press on a square. `run` writes; the objects follow the pointer until then. */
export function startGroupResize(
  e: PointerEvent,
  grip: Grip,
  items: GroupItem[],
  run: (ask: EditOpAsk) => Promise<EditOpResult>,
  done: (ok: boolean) => void
): void {
  e.preventDefault();
  e.stopPropagation();
  const from = unionOf(items.map((i) => i.rect));
  const before: Kept[] = items.map((i) => {
    const s = i.target.el.style;
    return Object.fromEntries(KEYS.map((k) => [k, s[k]])) as unknown as Kept;
  });
  let next: NextBox[] | null = null;
  const show = (to: Rect) => {
    next = items.map((i) => nextBox(i, from, to));
    items.forEach((i, n) => {
      const b = next?.[n] as NextBox;
      const el = i.target.el;
      if (el.getAttribute('data-shape') === 'path') el.setAttribute('preserveAspectRatio', 'none');
      el.style.left = `${b.left}px`;
      el.style.top = `${b.top}px`;
      if (b.width !== null || b.height !== null) {
        // pinned to both sides the far edge would win over the size
        el.style.right = 'auto';
        el.style.bottom = 'auto';
      }
      if (b.width !== null) el.style.width = `${Math.max(1, b.width - i.insetW)}px`;
      if (b.height !== null) el.style.height = `${Math.max(1, b.height - i.insetH)}px`;
    });
  };
  const back = () => {
    items.forEach((i, n) => {
      for (const k of KEYS) i.target.el.style[k] = before[n]?.[k] ?? '';
    });
  };
  const off = () => {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', key, true);
  };
  const move = (m: PointerEvent) => {
    m.preventDefault();
    m.stopPropagation();
    show(
      resizedBox(from, grip, m.clientX - e.clientX, m.clientY - e.clientY, {
        shift: m.shiftKey,
        alt: m.altKey,
      })
    );
  };
  const cancel = () => {
    off();
    back();
    done(false);
  };
  const key = (k: KeyboardEvent) => {
    if (k.key !== 'Escape') return;
    k.preventDefault();
    k.stopImmediatePropagation();
    cancel();
  };
  const up = (u: PointerEvent) => {
    u.preventDefault();
    u.stopPropagation();
    off();
    const same = !next?.some((b, n) => {
      const i = items[n] as GroupItem;
      return (
        b.left !== Math.round(i.left) ||
        b.top !== Math.round(i.top) ||
        b.width !== null ||
        b.height !== null
      );
    });
    if (!next || same) {
      back();
      return done(false);
    }
    void run(groupResizeAsk(items, next)).then((r) => {
      if (!r.ok) back();
      done(r.ok);
    });
  };
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', key, true);
}
