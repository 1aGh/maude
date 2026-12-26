// editing/paste-bar.tsx — a copy from Figma arrives as Figma's exact picture, with a bar under it (S2.15; artboard ed-edge-paste).
//
//   Paste     ⌘V with a Figma copy on the clipboard (editing/figma-paste.ts recognises it) is claimed here, ahead of the
//             annotation layer's media intake, so Figma's HTML never lands as text. If the clipboard also holds a picture
//             (Copy as PNG, ⇧⌘C) it is imported through the asset import and placed with `image.place` — one edit-op, one
//             undo step — carrying `data-source="figma"` (+ the frame's name when Figma says it).
//   The bar   "Pasted from Figma as an image of “Hero / v3”." under the picture. "Make editable" is NOT offered until
//             S8.17's Figma import lands (`MAKE_EDITABLE_READY`, below): it would promise layers nobody can build yet.
//   Layers    ⌘C in Figma: no picture, but the scene itself. It goes to the shell (`figma-layers`), which has the studio
//             make a canvas of it — frames as artboards, layers as layers.
//   No picture   … and a scene too large to hand over: the bar says so and offers "Paste as picture", which
//             asks the clipboard again for an image (a permission the page may not have — then it says what to do).
//
// Never claims text stays editable on import (CONTRACT: figma-arrives-as-an-exact-picture). Esc or any other selection
// closes the bar.

import { useCallback, useEffect, useRef, useState } from 'react';
import { uploadAsset } from '../asset-upload.ts';
import { postToShell } from '../bridge/dgn-protocol.ts';
import { showCanvasToast } from '../canvas-notifications.tsx';
import type { ElementRef } from '../edit-ops/types.ts';
import { frameCaf, frameRaf } from '../frame-clock.ts';
import { isEditableTarget } from '../input-router.tsx';
import { isEmbedCanvas, isReadOnlyCanvas } from '../read-only-mode.ts';
import { type Selection, useSelectionSet } from '../use-selection-set.tsx';
import { useToolModeOptional } from '../use-tool-mode.tsx';
import { useUndoStackOptional } from '../use-undo-stack.tsx';
import { elementOfRef } from './crop-mode.tsx';
import type { EditOpAsk } from './edit-op.ts';
import {
  AS_PICTURE_VERB,
  COPY_AS_PNG_LINE,
  type FigmaPaste,
  figmaScene,
  NO_PICTURE_LINE,
  parseFigmaPaste,
  pastedLine,
} from './figma-paste.ts';
import { isPhoto } from './finder-drop-model.ts';
import { PLACE_ACTION, runDrop } from './image-drop.tsx';
import { selectWhenRendered } from './object-actions.ts';
import { refsOf } from './object-ops.ts';

/**
 * Make editable converts one pasted frame into layers. It needs S8.17 (`/_api/figma/*`, Figma Dev Mode on a paid seat),
 * which is not built yet, so the bar offers only "Paste as picture". S8.17 flips this with the registry action
 * `figma.make-editable` becoming visible; the button below then runs it.
 */
export const MAKE_EDITABLE_READY = false;

export const OUTSIDE_LINE = 'Click inside an artboard to paste there.';

/** The first picture a clipboard holds as a file or an item. */
export function imageFromClipboard(cd: DataTransfer | null | undefined): File | null {
  if (!cd) return null;
  for (const f of Array.from(cd.files ?? [])) if (f.type.startsWith('image/')) return f;
  for (const it of Array.from(cd.items ?? [])) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) return f;
    }
  }
  return null;
}

export interface PasteTarget {
  targets: ElementRef[];
  artboard: string | null;
}

/** Where a pasted picture goes: the selected frame, the selected artboard, or the artboard under the middle of the view. */
export function pasteTarget(
  selected: readonly Selection[],
  doc: Document = document
): PasteTarget | null {
  if (selected.length === 1) {
    const ref = refsOf(selected)[0];
    if (ref) {
      // a picture cannot hold one: it goes to its artboard
      const el = elementOfRef(ref, doc);
      return el?.tagName === 'IMG'
        ? { targets: [], artboard: ref.artboard }
        : { targets: [ref], artboard: ref.artboard };
    }
    const board = (selected[0] as Selection).artboardId;
    if (board) return { targets: [], artboard: board };
  }
  const hit = doc.elementsFromPoint?.(window.innerWidth / 2, window.innerHeight / 2) ?? [];
  for (const h of hit) {
    const a = h.closest?.('[data-dc-screen]')?.getAttribute('data-dc-screen');
    if (a) return { targets: [], artboard: a };
  }
  const first = doc.querySelector('[data-dc-screen]')?.getAttribute('data-dc-screen');
  return first ? { targets: [], artboard: first } : null;
}

/** The `image.place` ask for a pasted picture. */
export function askForPaste(
  asset: string,
  paste: FigmaPaste,
  target: PasteTarget,
  natural: { w: number; h: number } | null,
  at?: { x: number; y: number } | null
): EditOpAsk {
  const params: Record<string, unknown> = {
    asset,
    mode: 'loose',
    from: paste.name ? { name: paste.name } : {},
  };
  if (target.artboard) params.artboard = target.artboard;
  if (natural) params.natural = natural;
  // onto an artboard (no frame selected): ON its page at the paste point, not a new section under it (14 ed-edge-paste)
  if (at && target.targets.length === 0) params.at = at;
  return { op: PLACE_ACTION, targets: target.targets, params };
}

/**
 * The paste point in the artboard's own px: the middle of the view, kept inside the artboard, the picture centred on it
 * (so a picture pasted over the hero lands over the hero). null when the artboard is not on screen.
 */
export function pastePoint(
  artboard: string | null,
  natural: { w: number; h: number } | null,
  doc: Document = document
): { x: number; y: number } | null {
  if (!artboard) return null;
  const body = doc.querySelector<HTMLElement>(`[data-dc-screen="${artboard}"] .dc-artboard-body`);
  if (!body || !(body.offsetWidth > 0)) return null;
  const r = body.getBoundingClientRect();
  if (!(r.width > 0)) return null;
  const k = r.width / body.offsetWidth;
  const view = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  const x = (Math.min(Math.max(view.x, r.left), r.right) - r.left) / k;
  const y = (Math.min(Math.max(view.y, r.top), r.bottom) - r.top) / k;
  const w = natural ? Math.min(natural.w, body.offsetWidth) : 0;
  const h = natural ? natural.h : 0;
  // in the middle of what the person looks at, but all of it on the artboard when it fits there
  const keep = (v: number, side: number, max: number) =>
    Math.max(0, Math.round(Math.min(v - side / 2, Math.max(0, max - side))));
  return { x: keep(x, w, body.offsetWidth), y: keep(y, h, body.offsetHeight) };
}

/** The picture a paste carries, or null: files first (Finder, a browser), then the image items a screenshot makes. */
export function pastedPicture(data: DataTransfer | null | undefined): File | null {
  const file = Array.from(data?.files ?? []).find(isPhoto);
  if (file) return file;
  for (const it of Array.from(data?.items ?? []))
    if (it.kind === 'file' && it.type.startsWith('image/')) return it.getAsFile();
  return null;
}

/**
 * Where a pasted picture goes: the one selected frame when it is empty (the picture fills it), else the artboard of
 * the selection or the one in view. Never into a text, a drawn shape or a frame that has things in it.
 */
export function pictureTarget(
  selected: readonly Selection[],
  doc: Document = document
): PasteTarget | null {
  const t = pasteTarget(selected, doc);
  const ref = t?.targets[0];
  if (!t || !ref) return t;
  const el = elementOfRef(ref, doc);
  const holds =
    !!el &&
    /^(DIV|SECTION|FIGURE|ARTICLE|HEADER|FOOTER|MAIN|ASIDE)$/.test(el.tagName) &&
    !el.hasAttribute('data-shape') &&
    el.childElementCount === 0 &&
    !(el.textContent ?? '').trim();
  return holds ? t : { targets: [], artboard: t.artboard };
}

/** A picture larger than its artboard comes in at the size that fits; a smaller one at its own. */
export function fitToArtboard(
  natural: { w: number; h: number } | null,
  artboard: string | null,
  doc: Document = document
): { w: number; h: number } | null {
  if (!artboard) return natural;
  const body = doc.querySelector<HTMLElement>(
    `[data-dc-screen="${CSS.escape(artboard)}"] .dc-artboard-body`
  );
  if (!natural || !body?.offsetWidth) return natural;
  const k = Math.min(1, body.offsetWidth / natural.w, (body.offsetHeight || natural.h) / natural.h);
  return { w: Math.max(1, Math.round(natural.w * k)), h: Math.max(1, Math.round(natural.h * k)) };
}

async function naturalSizeOf(file: Blob): Promise<{ w: number; h: number } | null> {
  try {
    if (typeof createImageBitmap !== 'function') return null;
    const bmp = await createImageBitmap(file);
    const out = { w: bmp.width, h: bmp.height };
    bmp.close?.();
    return out.w > 0 && out.h > 0 ? out : null;
  } catch {
    return null;
  }
}

const CSS_TEXT = `
.ed-pastebar {
  position: fixed;
  z-index: 9;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border-radius: 10px;
  background: var(--bg-3, #222);
  color: var(--fg-0, #fff);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
  font: 500 12px/16px var(--maude-chrome-font, system-ui, sans-serif);
  white-space: nowrap;
}
.ed-pastebar button {
  font: inherit;
  padding: 3px 10px;
  border: 0;
  border-radius: 7px;
  background: var(--maude-hud-accent, #4a7bff);
  color: var(--maude-hud-accent-fg, #fff);
  cursor: pointer;
}
`.trim();

function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById('ed-pastebar-css')) return;
  const s = document.createElement('style');
  s.id = 'ed-pastebar-css';
  s.textContent = CSS_TEXT;
  document.head.appendChild(s);
}

/**
 * Does the "Pasted from Figma…" line stay? It belongs to the picture just placed, so it closes when something else is
 * selected — but only once the picture HAS been selected: the bar opens the moment the write answers, before the canvas
 * has re-rendered and `selectWhenRendered` moved the selection off the paste target (G5: the bar closed itself the
 * instant it opened). Clearing the selection keeps it.
 */
export function placedBarFollows(
  mine: string,
  selectedKey: string,
  seen: boolean
): { stays: boolean; seen: boolean } {
  if (selectedKey === mine) return { stays: true, seen: true };
  return { stays: !seen || selectedKey === '[]', seen };
}

type Placed = { line: string; ref: ElementRef };
type Bar = ({ kind: 'placed' } & Placed) | { kind: 'layers'; paste: FigmaPaste };

const MEMORY = Symbol.for('maude.pasteBar.v1');
/**
 * The line under a placed picture, kept on the canvas DOCUMENT: the write that placed the picture reloads the canvas
 * module, which remounts this bar and drops its state — the line opened and vanished before anyone read it (G5).
 * Same idea as the undo-mode store: a soft swap keeps the document, so a Symbol.for slot on the window survives it.
 */
export function placedBarMemory(win: Window = window): {
  recall(): Placed | null;
  remember(p: Placed | null): void;
} {
  const slot = win as unknown as Record<symbol, Placed | null | undefined>;
  return {
    recall: () => slot[MEMORY] ?? null,
    remember: (p) => {
      slot[MEMORY] = p;
    },
  };
}

export function PasteBar({ readOnly }: { readOnly?: boolean }) {
  ensureStyles();
  const selSet = useSelectionSet();
  const undo = useUndoStackOptional();
  const tm = useToolModeOptional();
  const live = useRef({ selSet, undo });
  live.current = { selSet, undo };
  const memory = typeof window === 'undefined' ? null : placedBarMemory(window);
  const [bar, setBarState] = useState<Bar | null>(() => {
    const kept = memory?.recall();
    return kept ? { kind: 'placed', ...kept } : null;
  });
  const setBar = useCallback(
    (next: Bar | null) => {
      memory?.remember(next?.kind === 'placed' ? { line: next.line, ref: next.ref } : null);
      setBarState(next);
    },
    [memory]
  );
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const editChrome = (!tm || tm.mode === 'edit') && !isEmbedCanvas();

  const place = useCallback(
    async (file: Blob, paste: FigmaPaste) => {
      const target = pasteTarget(live.current.selSet.selected);
      if (!target) return void showCanvasToast(OUTSIDE_LINE, 'info');
      const up = await uploadAsset(file);
      if (!('path' in up)) {
        showCanvasToast(
          `Nothing pasted — ${up.error || 'that picture could not be brought in'}.`,
          'error'
        );
        return;
      }
      const natural = await naturalSizeOf(file);
      const result = await runDrop(
        askForPaste(up.path, paste, target, natural, pastePoint(target.artboard, natural)),
        {
          toast: (m, kind) => showCanvasToast(m, kind === 'error' ? 'error' : 'info'),
          record: (rec) => live.current.undo?.record(rec),
          select: (refs) => selectWhenRendered(refs, (s) => live.current.selSet.replace(s)),
        }
      );
      const made = result.ok ? result.created?.[0] : undefined;
      if (made) setBar({ kind: 'placed', line: pastedLine(paste.name), ref: made });
    },
    [setBar]
  );

  const placePicture = useCallback(async (file: File, target: PasteTarget) => {
    const up = await uploadAsset(file);
    if (!('path' in up)) {
      showCanvasToast(
        `Nothing pasted — ${up.error || 'that picture could not be brought in'}.`,
        'error'
      );
      return;
    }
    const natural = fitToArtboard(await naturalSizeOf(file), target.artboard);
    const at = pastePoint(target.artboard, natural);
    const ask: EditOpAsk = target.targets.length
      ? { op: PLACE_ACTION, targets: target.targets, params: { asset: up.path, mode: 'fill' } }
      : {
          op: PLACE_ACTION,
          targets: [],
          params: {
            asset: up.path,
            mode: 'loose',
            artboard: target.artboard,
            ...(natural ? { natural } : {}),
            ...(at ? { at } : {}),
          },
        };
    await runDrop(ask, {
      toast: (m, kind) => showCanvasToast(m, kind === 'error' ? 'error' : 'info'),
      record: (rec) => live.current.undo?.record(rec),
      select: (refs) => selectWhenRendered(refs, (s) => live.current.selSet.replace(s)),
    });
  }, []);

  // the paste itself — claimed ahead of the media intake and the board's own paste
  useEffect(() => {
    if (typeof document === 'undefined' || readOnly || !editChrome) return undefined;
    const onPaste = (e: ClipboardEvent) => {
      if (isReadOnlyCanvas() || isEditableTarget(e.target)) return;
      const html = e.clipboardData?.getData('text/html');
      const paste = parseFigmaPaste(html);
      if (!paste) {
        // A screenshot, a picture copied in a browser or in Finder: in Edit it is a picture of the design, on the
        // artboard in view. (It used to become an annotation — a pale picture Edit cannot even select.) With no
        // artboard on the canvas there is nothing to put it on, and it stays the board's as before.
        const pic = pastedPicture(e.clipboardData);
        const target = pic ? pictureTarget(live.current.selSet.selected) : null;
        if (!pic || !target) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        void placePicture(pic, target);
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      const file = imageFromClipboard(e.clipboardData);
      if (file) void place(file, paste);
      else {
        // layers, no picture: the studio reads them itself; the bar is for a copy it cannot take
        const scene = figmaScene(html);
        if (scene) postToShell(window, 'figma-layers', { scene, name: paste.name });
        else setBar({ kind: 'layers', paste });
      }
    };
    document.addEventListener('paste', onPaste, true);
    return () => document.removeEventListener('paste', onPaste, true);
  }, [readOnly, editChrome, place, placePicture, setBar]);

  const asPicture = useCallback(
    async (paste: FigmaPaste) => {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const type = item.types.find((t) => t.startsWith('image/'));
          if (type) {
            const blob = await item.getType(type);
            setBar(null);
            return void (await place(blob, paste));
          }
        }
      } catch {
        /* no permission, or no clipboard API in this frame — say what to do below */
      }
      showCanvasToast(COPY_AS_PNG_LINE, 'info');
    },
    [place, setBar]
  );

  // esc closes it; so does selecting something else
  const placedRef = bar?.kind === 'placed' ? bar.ref : null;
  useEffect(() => {
    if (!bar) return undefined;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBar(null);
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [bar, setBar]);
  const selectedKey = JSON.stringify(refsOf(selSet.selected));
  const seenPlaced = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new picture starts unseen
  useEffect(() => {
    seenPlaced.current = false;
  }, [placedRef]);
  useEffect(() => {
    if (!placedRef) return;
    const next = placedBarFollows(JSON.stringify([placedRef]), selectedKey, seenPlaced.current);
    seenPlaced.current = next.seen;
    if (!next.stays) setBar(null);
  }, [placedRef, selectedKey, setBar]);

  // under the picture, following it while the view moves
  useEffect(() => {
    if (!placedRef) {
      setAt(null);
      return undefined;
    }
    let raf = 0;
    const tick = () => {
      const el = elementOfRef(placedRef);
      if (el) {
        const r = el.getBoundingClientRect();
        setAt((a) =>
          a && a.left === r.left && a.top === r.bottom + 14
            ? a
            : { left: r.left, top: r.bottom + 14 }
        );
      }
      raf = frameRaf(tick);
    };
    raf = frameRaf(tick);
    return () => frameCaf(raf);
  }, [placedRef]);

  if (!bar) return null;
  if (bar.kind === 'layers') {
    return (
      <div
        className="ed-pastebar"
        data-testid="edit-paste-bar"
        data-state="layers"
        role="status"
        style={{ left: '50%', bottom: 96, transform: 'translateX(-50%)' }}
      >
        <span>{NO_PICTURE_LINE}</span>
        <button
          type="button"
          data-testid="edit-paste-as-picture"
          onClick={() => void asPicture(bar.paste)}
        >
          {AS_PICTURE_VERB}
        </button>
      </div>
    );
  }
  if (!at) return null;
  return (
    <div
      className="ed-pastebar"
      data-testid="edit-paste-bar"
      data-state="placed"
      role="status"
      style={{ left: at.left, top: at.top }}
    >
      <span>{bar.line}</span>
      {MAKE_EDITABLE_READY ? (
        <button type="button" data-testid="edit-paste-make-editable">
          Make editable
        </button>
      ) : null}
    </div>
  );
}
