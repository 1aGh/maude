// editing/selection-keys.tsx — the keys that act on the whole selection: ⌫, ⌘D, the arrows and a number for opacity.
//
// One selected object has had these since v1 (use-keyboard-discipline.tsx); with two or more, every one of them did
// nothing. Here the same keys take all the selected objects, each press one write and one ⌘Z (a burst of arrows is one
// too). The number keys work on one object as well: 5 is 50 %, 4 then 5 is 45 %, 0 is 100 %, 0 0 is 0 %.
//
// The chords come from the action registry (`object.remove`, `object.duplicate`, `object.nudge`, `object.opacity`), so
// they follow the person's "Single-key shortcuts" switch and the mode like every other key.

import { useEffect, useRef } from 'react';
import { canvasKeyIndex, resolveCanvasKey } from '../actions/canvas-keys.ts';
import { canvasModeStore, canvasSingleKeys } from '../bridge/canvas-mode-store.ts';
import { showCanvasToast } from '../canvas-notifications.tsx';
import type { EditOpResult, ElementRef } from '../edit-ops/types.ts';
import { isEditableTarget } from '../input-router.tsx';
import { isReadOnlyCanvas } from '../read-only-mode.ts';
import { type Selection, useSelectionSet } from '../use-selection-set.tsx';
import { useToolModeOptional } from '../use-tool-mode.tsx';
import { type ObjectTarget, objectTargets, placementOf } from './arrange.ts';
import { type EditOpAsk, runEditOp } from './edit-op.ts';
import { shiftInline } from './free-drag.tsx';
import { outermost } from './free-drag-model.ts';
import { selectWhenRendered } from './object-actions.ts';
import { DUPLICATE_OFFSET } from './reorder-slot.tsx';

const KEYS = canvasKeyIndex([
  'object.remove',
  'object.duplicate',
  'object.nudge',
  'object.opacity',
]);

/** How long a second digit still belongs to the first, and arrows to one step in the history (ms). */
export const DIGIT_MS = 600;
export const BURST_MS = 450;

/** The opacity a digit means, given the one typed just before it (null = none): 0..1. */
export function opacityOf(digit: number, before: number | null): number {
  if (before !== null) return (before * 10 + digit) / 100;
  return digit === 0 ? 1 : digit / 10;
}

const STEP: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The selected objects without the ones that sit inside another selected one. */
function whole(selected: readonly Selection[]): ObjectTarget[] {
  const all = objectTargets(selected, document);
  const keep = new Set(outermost(all.map((t) => t.el)));
  return all.filter((t) => keep.has(t.el));
}

export function SelectionKeys({
  readOnly = false,
  run = runEditOp,
}: {
  readOnly?: boolean;
  run?: (ask: EditOpAsk) => Promise<EditOpResult>;
}) {
  const selSet = useSelectionSet();
  const tool = useToolModeOptional()?.tool ?? 'move';
  const live = useRef({ selSet, tool, run });
  live.current = { selSet, tool, run };

  useEffect(() => {
    if (typeof document === 'undefined' || readOnly) return undefined;
    let digit: { value: number; at: number } | null = null;
    let burst: {
      items: Array<ObjectTarget & { left: number; top: number }>;
      dx: number;
      dy: number;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;

    const ask = async (a: EditOpAsk): Promise<EditOpResult> => {
      const r = await live.current.run(a);
      if (!r.ok) showCanvasToast(r.message || 'That did not go through.', 'error');
      return r;
    };
    // the inspector reads what changed off the selection: say it again, on whatever the canvas shows by then
    const again = (refs: ElementRef[]) =>
      selectWhenRendered(refs, (s) => live.current.selSet.replace(s));

    const settle = () => {
      const b = burst;
      burst = null;
      if (!b || (b.dx === 0 && b.dy === 0)) return;
      const by = { dx: b.dx, dy: b.dy };
      void ask({
        op: 'object.move',
        targets: b.items.map((i) => i.ref),
        params: {
          by,
          to: b.items.map((i) => ({ left: i.left + by.dx, top: i.top + by.dy })),
        },
      }).then((r) => {
        if (r.ok) again(b.items.map((i) => i.ref));
        else
          for (const i of b.items)
            shiftInline(i.el, placedNow(i.el, i), { dx: -by.dx, dy: -by.dy });
      });
    };

    const nudge = (e: KeyboardEvent, targets: ObjectTarget[]): boolean => {
      const step = STEP[e.key];
      if (!step) return false;
      const placed = targets.map((t) => ({ t, at: placementOf(getComputedStyle(t.el)) }));
      if (!placed.every((p) => p.at)) return false;
      const n = e.shiftKey ? 10 : 1;
      const same =
        burst &&
        burst.items.length === targets.length &&
        burst.items.every((i, k) => i.el === targets[k]?.el);
      if (burst && !same) {
        clearTimeout(burst.timer);
        settle();
      }
      if (!burst)
        burst = {
          items: placed.map((p) => ({ ...p.t, ...(p.at as { left: number; top: number }) })),
          dx: 0,
          dy: 0,
          timer: setTimeout(settle, BURST_MS),
        };
      const by = { dx: step[0] * n, dy: step[1] * n };
      for (const p of placed) shiftInline(p.t.el, p.at as { left: number; top: number }, by);
      burst.dx += by.dx;
      burst.dy += by.dy;
      clearTimeout(burst.timer);
      burst.timer = setTimeout(settle, BURST_MS);
      return true;
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isReadOnlyCanvas()) return;
      if (live.current.tool === 'browse' || live.current.tool === 'inspect') return;
      const typing = isEditableTarget(e.target);
      const selected = live.current.selSet.selected;
      if (typing || selected.length === 0 || selected.some((s) => !s.id)) return;
      const mode = canvasModeStore(window).get().mode ?? undefined;
      const id = resolveCanvasKey(KEYS, e, typing, mode, canvasSingleKeys(), 'object');
      if (!id) return;
      const targets = whole(selected);
      if (targets.length === 0) return;
      const refs: ElementRef[] = targets.map((t) => t.ref);
      if (id === 'object.opacity') {
        const m = /^Digit(\d)$/.exec(e.code) ?? /^Numpad(\d)$/.exec(e.code) ?? /^(\d)$/.exec(e.key);
        if (!m) return;
        e.preventDefault();
        const n = Number(m[1]);
        const before = digit && Date.now() - digit.at < DIGIT_MS ? digit.value : null;
        const value = opacityOf(n, before);
        digit = before === null ? { value: n, at: Date.now() } : null;
        for (const t of targets) t.el.style.opacity = value === 1 ? '' : String(value);
        void ask({ op: 'object.opacity', targets: refs, params: { value } }).then((r) => {
          if (r.ok) again(refs);
        });
        return;
      }
      // one object: use-keyboard-discipline.tsx answers
      if (targets.length < 2 && selected.length < 2) return;
      if (id === 'object.nudge') {
        if (nudge(e, targets)) e.preventDefault();
      } else if (id === 'object.remove') {
        e.preventDefault();
        void ask({ op: 'object.remove', targets: refs }).then((r) => {
          if (r.ok) live.current.selSet.clear();
        });
      } else if (id === 'object.duplicate') {
        e.preventDefault();
        void ask({
          op: 'object.move',
          targets: refs,
          params: {
            copy: true,
            by: { dx: DUPLICATE_OFFSET, dy: DUPLICATE_OFFSET },
            to: targets.map((t) => {
              const at = placementOf(getComputedStyle(t.el));
              return at
                ? { left: at.left + DUPLICATE_OFFSET, top: at.top + DUPLICATE_OFFSET }
                : null;
            }),
          },
        }).then((r) => {
          if (r.ok && r.created?.length)
            selectWhenRendered(r.created, (s) => live.current.selSet.replace(s));
        });
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (burst) {
        clearTimeout(burst.timer);
        settle();
      }
    };
  }, [readOnly]);

  return null;
}
SelectionKeys.displayName = 'SelectionKeys';

const placedNow = (el: Element, fallback: { left: number; top: number }) =>
  placementOf(getComputedStyle(el)) ?? fallback;
