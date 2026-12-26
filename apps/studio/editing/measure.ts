// editing/measure.ts — what the canvas measures for the structural ops that keep objects where they are on the page:
// Frame selection, Remove frame, Add auto layout, Free (edit-ops/{frame,unframe,auto-layout}.ts say what they do with
// it). A fact only the rendered canvas has; the numbers are the frame's own px, never screen px.

import { boxParent, boxSize } from '../box-size.ts';
import type { ElementRef } from '../edit-ops/types.ts';
import { borderPx, measureTargets, worldScaleOf } from './arrange.ts';
import { refOfElement } from './object-actions.ts';

export type Asked =
  | { ok: true; targets: ElementRef[]; params?: Record<string, unknown> }
  | { ok: false; message: string };

const SKIP = '.dgn-pin, .dc-cv-halo, .dc-cv-group-bbox';
const free = (el: Element): boolean => /absolute|fixed/.test(getComputedStyle(el).position);
const kidsOf = (el: Element): HTMLElement[] =>
  (Array.from(el.children) as HTMLElement[]).filter((k) => !k.matches(SKIP));

/** The corner of `el`'s padding box on screen: what an object placed freely in it counts from. */
function cornerOf(el: HTMLElement): { x: number; y: number; k: number } {
  const k = worldScaleOf(el);
  const r = el.getBoundingClientRect();
  return { x: r.left + borderPx(el, 'left') * k, y: r.top + borderPx(el, 'top') * k, k };
}

/** An object's box counted from `from`, with its own margin taken off (that is where `left` / `top` point). */
function boxFrom(el: HTMLElement, from: { x: number; y: number; k: number }) {
  const cs = getComputedStyle(el);
  if (free(el) && boxParent(el)) {
    const now = cornerOf(boxParent(el) as HTMLElement);
    return {
      x: (Number.parseFloat(cs.left) || 0) + (now.x - from.x) / from.k,
      y: (Number.parseFloat(cs.top) || 0) + (now.y - from.y) / from.k,
      ...boxSize(el),
      free: true,
    };
  }
  const r = el.getBoundingClientRect();
  return {
    x: (r.left - from.x) / from.k - (Number.parseFloat(cs.marginLeft) || 0),
    y: (r.top - from.y) / from.k - (Number.parseFloat(cs.marginTop) || 0),
    w: r.width / from.k,
    h: r.height / from.k,
    free: false,
  };
}

/** The params of `object.frame` for these objects: their boxes when all are placed freely, else what arranges them. */
export function frameParams(
  els: ReadonlyArray<{ ref: ElementRef; el: HTMLElement }>
): Record<string, unknown> | undefined {
  if (els.length === 0) return undefined;
  const m = measureTargets(els);
  if (m.ok) return { items: m.items };
  const parent = els[0]?.el.parentElement;
  const cs = parent ? getComputedStyle(parent) : null;
  if (cs?.display.includes('flex') && !cs.flexDirection.startsWith('column'))
    return { layout: { direction: 'row', gap: Number.parseFloat(cs.columnGap) || 0 } };
  return undefined;
}

/** `object.unframe`: the frames placed freely bring their children along, measured from what will hold them. */
export function unframeAsk(frames: ReadonlyArray<{ ref: ElementRef; el: HTMLElement }>): Asked {
  const targets = frames.map((f) => f.ref);
  if (!frames.every((f) => free(f.el) && f.el.offsetParent)) return { ok: true, targets };
  const kids: Array<{ ref: ElementRef; box: ReturnType<typeof boxFrom> }> = [];
  for (const f of frames) {
    const from = cornerOf(f.el.offsetParent as HTMLElement);
    for (const k of kidsOf(f.el)) {
      const ref = refOfElement(k);
      // something here has no address of its own: leave the places to the writer's plain rule
      if (!ref) return { ok: true, targets };
      kids.push({ ref, box: boxFrom(k, from) });
    }
  }
  return {
    ok: true,
    targets: [...targets, ...kids.map((k) => k.ref)],
    params: {
      frames: targets.length,
      kids: kids.map(({ box: b }) => ({ left: b.x, top: b.y, w: b.w, h: b.h, free: b.free })),
    },
  };
}

export const NOTHING_INSIDE = 'Put something in the frame first.';
export const NOT_ARRANGEABLE =
  'Something in this frame comes from code, so it can’t be arranged here.';

/** A frame's children for `object.auto-layout` / `object.free-layout`, in page order. */
export function frameKids(frame: { ref: ElementRef; el: HTMLElement }): Asked {
  const from = cornerOf(frame.el);
  const kids = kidsOf(frame.el);
  if (kids.length === 0) return { ok: false, message: NOTHING_INSIDE };
  const refs = kids.map(refOfElement);
  const seen = new Set(refs.map((r) => r?.element));
  if (refs.some((r) => !r) || seen.size !== refs.length || (frame.ref.occurrence ?? 0) > 0)
    return { ok: false, message: NOT_ARRANGEABLE };
  return {
    ok: true,
    targets: [frame.ref, ...(refs as ElementRef[])],
    params: {
      frame: { w: frame.el.clientWidth, h: frame.el.clientHeight },
      kids: kids.map((k) => boxFrom(k, from)),
    },
  };
}

/** A frame lays things out: it holds objects, not words, and is not a drawn shape or a picture. */
export const canHoldLayout = (el: HTMLElement): boolean =>
  kidsOf(el).length > 0 &&
  !el.hasAttribute('data-shape') &&
  !Array.from(el.childNodes).some((n) => n.nodeType === 3 && !!n.textContent?.trim());

/** Room around ONE object wrapped by Add auto layout, px (what a design tool gives a button). */
export const WRAP_PADDING = 10;

/** `object.auto-layout`: a frame gets the layout; loose objects (or one text) get a frame that has it. */
export function autoLayoutAsk(
  els: ReadonlyArray<{ ref: ElementRef; el: HTMLElement }>,
  direction?: string
): Asked {
  const asked = direction ? { direction } : {};
  const only = els.length === 1 ? els[0] : undefined;
  if (only && canHoldLayout(only.el)) {
    const k = frameKids(only);
    return k.ok ? { ...k, params: { ...k.params, ...asked } } : k;
  }
  const m = measureTargets(els);
  if (!m.ok) {
    // the layout they are in arranges them already: a frame around them goes on doing the same
    return { ok: false, message: 'These are in an auto layout already. ⌘G frames them.' };
  }
  const x = Math.min(...m.items.map((i) => i.x));
  const y = Math.min(...m.items.map((i) => i.y));
  return {
    ok: true,
    targets: els.map((e) => e.ref),
    params: {
      wrap: true,
      items: m.items,
      frame: {
        w: Math.max(...m.items.map((i) => i.x + i.w)) - x,
        h: Math.max(...m.items.map((i) => i.y + i.h)) - y,
      },
      kids: m.items.map((i) => ({ x: i.x - x, y: i.y - y, w: i.w, h: i.h, free: true })),
      ...(only ? { padding: WRAP_PADDING } : {}),
      ...asked,
    },
  };
}

/** `object.free-layout`: every child keeps the place the layout gave it. */
export function freeLayoutAsk(frame: { ref: ElementRef; el: HTMLElement }): Asked {
  const k = frameKids(frame);
  if (!k.ok) return k;
  const cs = getComputedStyle(frame.el);
  return {
    ...k,
    params: {
      ...k.params,
      // with its children placed freely nothing holds an auto-sized frame open
      hold: !frame.el.style.height || !frame.el.style.width,
      ...(cs.position === 'static' ? { relativeParent: true } : {}),
    },
  };
}

/**
 * What becomes of `moved` when Layers puts it before / after / inside `ref`: the point it keeps on the page when the
 * frame it lands in places things freely, `'flow'` when that frame arranges them, undefined when nothing changes.
 */
export function placeAfterMove(
  moved: HTMLElement,
  ref: HTMLElement,
  position: string
): { left: number; top: number } | 'flow' | undefined {
  const holder = position.startsWith('inside') ? ref : ref.parentElement;
  const now = moved.parentElement;
  if (!holder || holder === now) return undefined;
  const cs = getComputedStyle(holder);
  if (/flex|grid/.test(cs.display)) return free(moved) ? 'flow' : undefined;
  const others = kidsOf(holder).filter((k) => k !== moved);
  const loose = others.length === 0 || others.every(free);
  if (!loose) return free(moved) ? 'flow' : undefined;
  if (!free(moved) && others.length === 0) return undefined; // an empty frame takes it as it is
  const box = boxFrom(moved, cornerOf(holder));
  return { left: Math.round(box.x), top: Math.round(box.y) };
}
