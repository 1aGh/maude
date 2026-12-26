// editing/gone-selection.tsx — a selection lets go of what is no longer on the canvas.
//
// ⌘Z of "Added a frame", a teammate's delete or the AI rewriting an artboard takes away the very object that is
// selected. The halo went with it, but the selection stayed: the Inspector kept showing a frame that is not there,
// with fields that write nowhere. A reload takes a moment and puts the same object back under a new node, so an
// object counts as gone only when two looks in a row do not find it. An artboard that stands as a picture (off
// screen) has no objects to find, and says nothing about them.

import { useEffect, useRef } from 'react';
import { STILL_ATTR } from '../artboard-still.ts';
import { resolveSelectionEl } from '../dom-selection.ts';
import { type Selection, useSelectionSet } from '../use-selection-set.tsx';

/** Between two looks, ms: longer than a canvas takes to come back from a write. */
export const LOOK_MS = 700;

/** Is `s` missing from a canvas that could show it? */
export function isGone(s: Selection, doc: Document): boolean {
  if (!s.artboardId) return false;
  const board = doc.querySelector(`[data-dc-screen="${CSS.escape(s.artboardId)}"]`);
  // no artboard at all is a canvas that is still being drawn, or one that cannot be: nothing is known about it
  if (!board) return doc.querySelector('[data-dc-screen]') !== null;
  if (!s.id || board.hasAttribute(STILL_ATTR)) return false;
  return resolveSelectionEl(doc, s) === null;
}

const keyOf = (s: Selection) => `${s.artboardId ?? ''}/${s.id ?? ''}#${s.index ?? 0}`;

export function GoneSelection(): null {
  const selSet = useSelectionSet();
  const live = useRef(selSet);
  live.current = selSet;
  const some = selSet.selected.length > 0;

  useEffect(() => {
    if (!some || typeof document === 'undefined') return undefined;
    let missed = new Set<string>();
    const timer = setInterval(() => {
      if (document.hidden) return;
      const { selected, replace, clear } = live.current;
      const gone = selected.filter((s) => isGone(s, document));
      const twice = new Set(gone.map(keyOf).filter((k) => missed.has(k)));
      missed = new Set(gone.map(keyOf));
      if (twice.size === 0) return;
      const left = selected.filter((s) => !twice.has(keyOf(s)));
      if (left.length) replace(left);
      else clear();
    }, LOOK_MS);
    return () => clearInterval(timer);
  }, [some]);

  return null;
}
