// editing/free-drag.tsx — moving objects placed freely, the way a design tool does it.
//
// Take hold of an object (it need not be selected first) or of any object of a selection, and move: one object or
// twenty go together, under the pointer, exactly as they look — nothing tilts, nothing reflows. Edges and middles
// catch those of the neighbours and of the frame, with the line drawn; ⇧ keeps one axis, ⌘ lets go of the catching,
// ⌥ at the drop leaves the originals and drops copies. Dropped over another frame that places things freely, the
// objects belong to that frame from then on (and stay where they were dropped). esc puts everything back.
//
// Everything is ONE `object.move` edit-op: one write, one row in the history, one ⌘Z.
//
// An object the layout arranges (a flex child, a paragraph in the flow) is not this file's: `ReorderDrag`
// (canvas-shell.tsx) moves it among its siblings. `freeDragTakes` is how that listener knows to stand back.

import { useEffect, useRef, useState } from 'react';
import { boxParent } from '../box-size.ts';
import { canvasModeStore } from '../bridge/canvas-mode-store.ts';
import { showCanvasToast } from '../canvas-notifications.tsx';
import { resolveSelectionEl } from '../dom-selection.ts';
import { setElementDragActive } from '../drag-state.ts';
import type { EditOpResult, ElementRef } from '../edit-ops/types.ts';
import { crossedDragThreshold, resolveHoverTarget } from '../input-router.tsx';
import { isReadOnlyCanvas } from '../read-only-mode.ts';
import type { Selection } from '../use-selection-set.tsx';
import { useSelectionSet } from '../use-selection-set.tsx';
import { useToolModeOptional } from '../use-tool-mode.tsx';
import { borderPx, worldScaleOf } from './arrange.ts';
import { type Container, containerAt, localFrame } from './draw-tools.tsx';
import { type EditOpAsk, runEditOp } from './edit-op.ts';
import {
  type Delta,
  moveBy,
  outermost,
  type Rect,
  type SnapGuide,
  unionOf,
} from './free-drag-model.ts';
import { refOfElement, selectionOf, selectWhenRendered } from './object-actions.ts';
import { isLockedDom } from './selection.tsx';

const CHROME = '.dgn-pin, .dc-cv-halo, .dc-cv-group-bbox';

export const isFree = (el: Element, win: Window = window): boolean => {
  const p = win.getComputedStyle(el).position;
  return p === 'absolute' || p === 'fixed';
};

/** A frame that places things freely: no flex or grid, and nothing in it but objects placed freely (or nothing). */
export function placesFreely(
  el: Element,
  except: ReadonlySet<Element> = new Set(),
  win: Window = window
): boolean {
  const d = win.getComputedStyle(el).display;
  if (/flex|grid/.test(d)) return false;
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType === 3 && (n.textContent ?? '').trim()) return false;
    if (n.nodeType !== 1) continue;
    const kid = n as Element;
    if (except.has(kid) || kid.matches(CHROME)) continue;
    if (!isFree(kid, win)) return false;
  }
  return true;
}

/** The selected objects as elements, or null when the selection is not made of objects only. */
function selectedEls(doc: Document, selected: readonly Selection[]): HTMLElement[] | null {
  const out: HTMLElement[] = [];
  for (const s of selected) {
    if (!s.id) return null;
    const el = resolveSelectionEl(doc, s) as HTMLElement | null;
    if (el) out.push(el);
  }
  return out;
}

/** The object `target` belongs to at this level: what a plain click there would select. */
export function pressedObject(
  doc: Document,
  e: { clientX: number; clientY: number }
): HTMLElement | null {
  const hit = resolveHoverTarget(doc, e.clientX, e.clientY, { deep: false });
  return hit?.cdId ? (hit.el as HTMLElement) : null;
}

/**
 * What a press at `e` would move: every object of the selection when the press is on one of them, else the one object
 * under the pointer. Null when that is not this gesture's (an artboard, a locked object, one the layout arranges).
 */
export function freeDragTakes(
  doc: Document,
  e: { target: EventTarget | null; clientX: number; clientY: number },
  selected: readonly Selection[],
  win: Window = window
): HTMLElement[] | null {
  const t = e.target;
  if (!(t instanceof Node)) return null;
  const mine = selectedEls(doc, selected) ?? [];
  const onSelected = mine.some((el) => el.contains(t));
  let els: HTMLElement[];
  if (onSelected) els = outermost(mine);
  else {
    const el = pressedObject(doc, e);
    if (!el) return null;
    els = [el];
  }
  if (els.length === 0) return null;
  if (els.some((el) => !isFree(el, win) || isLockedDom(el) || !refOfElement(el))) return null;
  return els;
}

interface Item {
  el: HTMLElement;
  prevStyle: string | null;
  left: number;
  top: number;
  /** its box before the drag, world px counted from the screen's origin */
  box: Rect;
  /** screen place of the corner its `left` / `top` count from */
  origin: { x: number; y: number };
}
interface Drag {
  pointerId: number;
  startX: number;
  startY: number;
  els: HTMLElement[];
  wasSelected: boolean;
  dragging: boolean;
  items: Item[];
  k: number;
  start: Rect;
  parent: HTMLElement | null;
  into: Container | null;
  by: Delta;
}

/** The corner an absolutely placed object counts from: the padding box of what holds it. */
function originOf(el: HTMLElement): { x: number; y: number } {
  const holder = boxParent(el) ?? (el.closest('.dc-artboard-body') as HTMLElement);
  const k = worldScaleOf(el);
  const r = holder.getBoundingClientRect();
  return { x: r.left + borderPx(holder, 'left') * k, y: r.top + borderPx(holder, 'top') * k };
}

const worldRect = (r: DOMRect, k: number): Rect => ({
  x: r.left / k,
  y: r.top / k,
  w: r.width / k,
  h: r.height / k,
});

/** Where the drop goes: the deepest frame under the pointer that places things freely; null = it stays in its own. */
export function dropFrameAt(
  doc: Document,
  x: number,
  y: number,
  moving: readonly HTMLElement[],
  parent: HTMLElement | null,
  win: Window = window
): Container | null {
  const c = containerAt(doc, x, y);
  // a drawn shape is not a frame: an object dropped on it lies on it, beside it in the layers
  if (c?.frame && c.el.hasAttribute('data-shape')) return null;
  if (!c || c.el === parent || moving.some((m) => m === c.el || m.contains(c.el))) return null;
  // one source element drawn several times (a repeat, a shared component) cannot take an object for one place only
  if (c.frame && (refOfElement(c.el)?.occurrence ?? 0) > 0) return null;
  return placesFreely(c.el, new Set(moving), win) ? c : null;
}

const CSS_TEXT = `
.ed-move-line { position: fixed; pointer-events: none; z-index: 7; background: var(--guide, var(--guide-magenta, #ff24bd)); }
.ed-move-into { position: fixed; pointer-events: none; z-index: 5; box-sizing: border-box; border: 2px solid var(--maude-hud-accent, #0d99ff); border-radius: 2px; }
.ed-move-tag {
  position: fixed; pointer-events: none; z-index: 8; padding: 1px 6px; border-radius: 3px; transform: translateX(-50%);
  background: var(--maude-hud-accent); color: var(--maude-hud-accent-fg);
  font: 500 11px/16px var(--maude-chrome-font-body, system-ui, -apple-system, sans-serif);
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
`;

interface View {
  guides: SnapGuide[];
  k: number;
  into: DOMRect | null;
  tag: { x: number; y: number; text: string } | null;
}

/** The one ask a drop ends in. Exported for tests. */
export function moveAsk(
  refs: ElementRef[],
  by: Delta,
  to: Array<{ left: number; top: number }>,
  into: { ref: ElementRef | null; artboard: string; relativeParent: boolean } | null,
  copy: boolean
): EditOpAsk {
  const params: Record<string, unknown> = { by, to };
  if (copy) params.copy = true;
  if (!into) return { op: 'object.move', targets: refs, params };
  if (into.ref) {
    params.into = 'frame';
    if (into.relativeParent) params.relativeParent = true;
    return { op: 'object.move', targets: [...refs, into.ref], params };
  }
  params.into = 'artboard';
  params.artboard = into.artboard;
  return { op: 'object.move', targets: refs, params };
}

/** Move `el`'s own inline style by `by`, along the edges it is kept by (what the writer does to the file). */
export function shiftInline(el: HTMLElement, at: { left: number; top: number }, by: Delta): void {
  const axis = (near: 'left' | 'top', far: 'right' | 'bottom', d: number, now: number) => {
    if (d === 0) return;
    const f = /^-?\d+(\.\d+)?px$/.test(el.style[far]) ? Number.parseFloat(el.style[far]) : null;
    if (f !== null) el.style[far] = `${Math.round(f - d)}px`;
    if (el.style[near] || f === null) el.style[near] = `${Math.round(now + d)}px`;
  };
  axis('left', 'right', by.dx, at.left);
  axis('top', 'bottom', by.dy, at.top);
}

function swallowClick(): void {
  const stop = (e: MouseEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    done();
  };
  const done = () => {
    document.removeEventListener('click', stop, true);
    clearTimeout(t);
  };
  const t = setTimeout(done, 350);
  document.addEventListener('click', stop, true);
}

export function FreeDrag({
  readOnly = false,
  run = runEditOp,
}: {
  readOnly?: boolean;
  run?: (ask: EditOpAsk) => Promise<EditOpResult>;
}) {
  const selSet = useSelectionSet();
  const tool = useToolModeOptional()?.tool;
  const live = useRef({ selSet, tool, run });
  live.current = { selSet, tool, run };
  const [view, setView] = useState<View | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined' || readOnly) return undefined;
    let drag: Drag | null = null;

    const restore = (d: Drag) => {
      for (const i of d.items) {
        if (i.prevStyle === null) i.el.removeAttribute('style');
        else i.el.setAttribute('style', i.prevStyle);
      }
    };
    const stop = () => {
      drag = null;
      setElementDragActive(false);
      setView(null);
    };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || drag) return;
      if (live.current.tool !== 'move' || isReadOnlyCanvas()) return;
      if (canvasModeStore(window).get().mode === 'preview') return;
      const t = e.target as Element | null;
      if (!t?.closest?.('.dc-artboard-body') || t.closest('[contenteditable]')) return;
      const selected = live.current.selSet.selected;
      const els = freeDragTakes(document, e, selected);
      if (!els) return;
      const wasSelected = els.length > 1 || selectedHas(selected, els[0] as HTMLElement);
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        els,
        wasSelected,
        dragging: false,
        items: [],
        k: 1,
        start: { x: 0, y: 0, w: 0, h: 0 },
        parent: null,
        into: null,
        by: { dx: 0, dy: 0 },
      };
      // a press on one of several must not narrow the selection before it is known to be a click
      if (els.length > 1) {
        e.preventDefault();
        e.stopImmediatePropagation();
      } else if (e.altKey) e.stopPropagation(); // the artboard's own ⌥-drag must not take it too
    };

    const lift = (d: Drag) => {
      d.dragging = true;
      setElementDragActive(true);
      if (!d.wasSelected) live.current.selSet.replace(d.els.map(selectionOf));
      const head = d.els[0] as HTMLElement;
      d.k = worldScaleOf(head);
      d.items = d.els.map((el) => {
        const cs = getComputedStyle(el);
        return {
          el,
          prevStyle: el.getAttribute('style'),
          left: Number.parseFloat(cs.left) || 0,
          top: Number.parseFloat(cs.top) || 0,
          box: worldRect(el.getBoundingClientRect(), d.k),
          origin: originOf(el),
        };
      });
      d.start = unionOf(d.items.map((i) => i.box)) as Rect;
      const parents = new Set(d.els.map((el) => holderOf(el)));
      d.parent = parents.size === 1 ? ([...parents][0] ?? null) : null;
      for (const i of d.items) {
        i.el.style.transition = 'none';
        i.el.style.pointerEvents = 'none'; // so the frame beneath answers
        i.el.style.willChange = 'translate';
        i.el.style.zIndex = '9990'; // over whatever it is carried across
      }
    };

    const onMove = (e: PointerEvent) => {
      const d = drag;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.dragging) {
        if (!crossedDragThreshold(d.startX, d.startY, e.clientX, e.clientY)) return;
        lift(d);
      }
      d.into = dropFrameAt(document, e.clientX, e.clientY, d.els, d.parent);
      const holder = d.into?.el ?? d.parent;
      const moving = new Set<Element>(d.els);
      const others: Rect[] = [];
      if (holder)
        for (const kid of Array.from(holder.children)) {
          if (moving.has(kid) || !kid.hasAttribute('data-cd-id')) continue;
          const r = kid.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) others.push(worldRect(r, d.k));
        }
      const { by, guides } = moveBy({
        start: d.start,
        raw: { dx: (e.clientX - d.startX) / d.k, dy: (e.clientY - d.startY) / d.k },
        shift: e.shiftKey,
        loose: e.metaKey || e.ctrlKey,
        others,
        frame: holder ? worldRect(holder.getBoundingClientRect(), d.k) : null,
        scale: d.k,
      });
      d.by = by;
      for (const i of d.items) i.el.style.translate = `${by.dx}px ${by.dy}px`;
      const head = d.items[0] as Item;
      const box = d.start;
      const at = d.into ? localFrame(d.into).origin : head.origin;
      const x = head.left + by.dx + (head.origin.x - at.x) / d.k;
      const y = head.top + by.dy + (head.origin.y - at.y) / d.k;
      setView({
        guides,
        k: d.k,
        into: d.into ? d.into.el.getBoundingClientRect() : null,
        tag: {
          x: (box.x + by.dx + box.w / 2) * d.k,
          y: (box.y + by.dy + box.h) * d.k + 30, // under the selection's own name tag
          text:
            d.items.length === 1
              ? `X ${Math.round(x)} · Y ${Math.round(y)}`
              : `${d.items.length} objects`,
        },
      });
    };

    const onUp = (e: PointerEvent) => {
      const d = drag;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.dragging) {
        // a click on one of several: now it is one
        if (d.els.length > 1) {
          const el = pressedAmong(d.els, e);
          if (el) live.current.selSet.replace([selectionOf(el)]);
        }
        stop();
        return;
      }
      swallowClick();
      const { by, into } = d;
      restore(d);
      stop();
      if (by.dx === 0 && by.dy === 0 && !into) return;
      const refs = d.items.map((i) => refOfElement(i.el)).filter((r): r is ElementRef => !!r);
      if (refs.length !== d.items.length) return;
      const newOrigin = into ? localFrame(into).origin : null;
      const to = d.items.map((i) => {
        const o = newOrigin ?? i.origin;
        return {
          left: Math.round(i.left + by.dx + (i.origin.x - o.x) / d.k),
          top: Math.round(i.top + by.dy + (i.origin.y - o.y) / d.k),
        };
      });
      const copy = e.altKey;
      const frame = into?.frame ? refOfElement(into.el) : null;
      const ask = moveAsk(
        refs,
        by,
        to,
        into
          ? {
              ref: frame,
              artboard: into.artboard,
              relativeParent: !!frame && getComputedStyle(into.el).position === 'static',
            }
          : null,
        copy
      );
      // shown at once; the canvas then draws the file
      if (!copy) for (const i of d.items) shiftInline(i.el, i, by);
      void live.current.run(ask).then((r) => {
        if (!r.ok) {
          restore(d);
          showCanvasToast(r.message || 'That did not go through.', 'error');
          return;
        }
        const replace = (s: Selection[]) => live.current.selSet.replace(s);
        // the inspector reads the place off the selection, so an object that only moved is selected again too
        selectWhenRendered(r.created?.length ? r.created : refs, replace);
      });
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !drag?.dragging) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      restore(drag);
      swallowClick();
      stop();
    };
    const onCancel = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (drag.dragging) restore(drag);
      stop();
    };

    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    return () => {
      if (drag?.dragging) restore(drag);
      if (drag) setElementDragActive(false);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [readOnly]);

  if (!view) return null;
  return (
    <>
      <style>{CSS_TEXT}</style>
      {view.into ? (
        <div
          className="ed-move-into"
          data-testid="edit-move-into"
          aria-hidden="true"
          style={{
            left: view.into.left,
            top: view.into.top,
            width: view.into.width,
            height: view.into.height,
          }}
        />
      ) : null}
      {view.guides.map((g) => (
        <div
          key={`${g.axis}:${g.pos}`}
          className="ed-move-line"
          data-testid="edit-move-guide"
          data-axis={g.axis}
          aria-hidden="true"
          style={
            g.axis === 'x'
              ? {
                  left: g.pos * view.k,
                  top: g.from * view.k,
                  width: 1,
                  height: (g.to - g.from) * view.k,
                }
              : {
                  left: g.from * view.k,
                  top: g.pos * view.k,
                  width: (g.to - g.from) * view.k,
                  height: 1,
                }
          }
        />
      ))}
      {view.tag ? (
        <div
          className="ed-move-tag"
          data-testid="edit-move-tag"
          aria-hidden="true"
          style={{ left: view.tag.x, top: view.tag.y }}
        >
          {view.tag.text}
        </div>
      ) : null}
    </>
  );
}
FreeDrag.displayName = 'FreeDrag';

const selectedHas = (selected: readonly Selection[], el: HTMLElement): boolean =>
  selected.some((s) => !!s.id && resolveSelectionEl(document, s) === el);

/** The frame an object sits in, as the drop looks for one: the nearest named frame, else the artboard's body. */
function holderOf(el: HTMLElement): HTMLElement | null {
  const up = el.parentElement?.closest('[data-cd-id], .dc-artboard-body');
  return (up as HTMLElement | null) ?? null;
}

function pressedAmong(els: readonly HTMLElement[], e: PointerEvent): HTMLElement | null {
  const under = document.elementsFromPoint(e.clientX, e.clientY);
  for (const u of under) {
    const hit = els.find((el) => el.contains(u));
    if (hit) return hit;
  }
  return null;
}
