// editing/element-marquee.tsx — drag over the empty part of an artboard to select the objects the box touches.
//
// The artboard marquee (artboard-marquee.tsx) starts on empty CANVAS and takes whole artboards. This one starts on an
// artboard, where nothing but its page is under the pointer, and takes the objects on it — the first thing anyone who
// has used a design tool tries. The rule for who gets the drag:
//   · the artboard is selected already (a click, its name)   its drag moves it, as before
//   · the artboard holds no objects                          the same: there is nothing to select
//   · otherwise                                              this marquee; ⇧ adds to the selection
//
// The press itself is left to everyone else (it selects the artboard, closes menus, ends a text edit). Only once the
// pointer has really moved does this take the drag over, before the artboard's own drag sees the move.

import { useEffect, useRef, useState } from 'react';
import { canvasModeStore } from '../bridge/canvas-mode-store.ts';
import { crossedDragThreshold, isPageHit, pageRootOf } from '../input-router.tsx';
import { isReadOnlyCanvas } from '../read-only-mode.ts';
import { useSelectionSet } from '../use-selection-set.tsx';
import { useToolModeOptional } from '../use-tool-mode.tsx';
import { selectionOf } from './object-actions.ts';
import { isLockedDom } from './selection.tsx';

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The objects of an artboard at the level a click selects: directly on its page. */
export function topObjects(body: Element): Element[] {
  const root = pageRootOf(body);
  const host = root ?? body;
  return Array.from(host.querySelectorAll('[data-cd-id]')).filter((el) => {
    const up = el.parentElement?.closest('[data-cd-id]') ?? null;
    return root ? up === root : !up || !body.contains(up);
  });
}

export const touches = (b: Box, r: Box): boolean =>
  r.left <= b.right && r.right >= b.left && r.top <= b.bottom && r.bottom >= b.top;

/** What the box takes: the visible, unlocked objects it touches, in page order. */
export function marqueeHits(body: Element, box: Box): Element[] {
  return topObjects(body).filter((el) => {
    if (isLockedDom(el)) return false;
    const r = el.getBoundingClientRect();
    return (r.width > 0 || r.height > 0) && touches(box, r);
  });
}

export function ElementMarquee({ readOnly = false }: { readOnly?: boolean }) {
  const selSet = useSelectionSet();
  const tool = useToolModeOptional()?.tool;
  const live = useRef({ selSet, tool });
  live.current = { selSet, tool };
  const [box, setBox] = useState<Box | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined' || readOnly) return undefined;
    let press: {
      id: number;
      x: number;
      y: number;
      body: Element;
      add: boolean;
      on: boolean;
      before: typeof selSet.selected;
    } | null = null;

    const boxAt = (e: PointerEvent, p: { x: number; y: number }): Box => ({
      left: Math.min(p.x, e.clientX),
      top: Math.min(p.y, e.clientY),
      right: Math.max(p.x, e.clientX),
      bottom: Math.max(p.y, e.clientY),
    });

    const down = (e: PointerEvent) => {
      press = null;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      if (live.current.tool !== 'move' || isReadOnlyCanvas()) return;
      if (canvasModeStore(window).get().mode === 'preview') return;
      if (!isPageHit(e.target, e.clientX, e.clientY)) return;
      const body = (e.target as Element).closest('.dc-artboard-body');
      const artboard = body?.closest('[data-dc-screen]')?.getAttribute('data-dc-screen');
      if (!body || !artboard) return;
      const before = live.current.selSet.selected;
      if (before.some((s) => !s.id && s.artboardId === artboard)) return;
      if (topObjects(body).length === 0) return;
      press = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        body,
        add: e.shiftKey,
        on: false,
        before,
      };
    };
    const move = (e: PointerEvent) => {
      const p = press;
      if (!p || e.pointerId !== p.id) return;
      if (!p.on) {
        if (!crossedDragThreshold(p.x, p.y, e.clientX, e.clientY)) return;
        p.on = true;
        // the press selected the artboard; this turned out not to be about the artboard
        if (p.add) live.current.selSet.replace(p.before);
        else live.current.selSet.clear();
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      setBox(boxAt(e, p));
    };
    const up = (e: PointerEvent) => {
      const p = press;
      if (!p || e.pointerId !== p.id) return;
      press = null;
      if (!p.on) return;
      setBox(null);
      const hits = marqueeHits(p.body, boxAt(e, p)).map(selectionOf);
      if (hits.length === 0) return;
      if (p.add) live.current.selSet.add(hits);
      else live.current.selSet.replace(hits);
    };
    const cancel = () => {
      press = null;
      setBox(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !press?.on) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel();
    };
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [readOnly]);

  if (!box) return null;
  return (
    <div
      className="dc-cv-marquee"
      data-testid="edit-element-marquee"
      aria-hidden="true"
      style={{
        display: 'block',
        left: box.left,
        top: box.top,
        width: box.right - box.left,
        height: box.bottom - box.top,
      }}
    />
  );
}
ElementMarquee.displayName = 'ElementMarquee';
