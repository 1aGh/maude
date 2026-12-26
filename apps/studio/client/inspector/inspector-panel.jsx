// inspector/inspector-panel.jsx — moved verbatim out of client/app.jsx (Maude v2 plan V2-0.2, move-only split).

import { useEffect, useMemo, useRef, useState } from 'react';
import { trackRecordableWrite } from './css-knobs.jsx';
import { canNestInto, LayerRow } from './layers.jsx';
import { StIcon } from '../shell/icons.jsx';
import { shellToast } from '../shell/util.js';
import { PhotoKnobs } from '../photo-knobs.jsx';
import { PhotoSection } from '../v2/photo/photo-section.jsx';
import { ColorPicker } from './color-picker.jsx';
import { renameElementId } from '../v2/inspector/element-id.js';
import { useEmptyArtboard } from '../v2/empty/empty-hint-store.js';
import { LayersEmpty } from '../v2/empty/layers-empty.jsx';
import { useDsAdvanced } from '../v2/ds/advanced.jsx';
import { useDsTruthCards } from '../v2/ds/truth-card.jsx';
import { InspectorFrame } from '../v2/inspector/frame.jsx';
import { isArtboardSelection, kindChipOf } from '../v2/inspector/kinds/index.js';
import { useLayersSlot, withSlot } from '../v2/inspector/layers-slot.jsx';
import { isFilterKind } from '../v2/kinds/kind-filter-model.js';
import { useKindFilter } from '../v2/kinds/kind-filter-store.js';
import { artboardCounts } from '../v2/kinds/layers-kind-model.js';
import { LayersAdvanced } from '../v2/left-panel/layers-advanced.jsx';
import { ArtboardLayers, currentBoard, treeOfBoard } from '../v2/layers/artboard-layers.jsx';
import { timelineSelectionElement, useTimelineSelection } from '../v2/timeline/selection.js';
import '../v2/inspector/sections/index.js'; // S2.3: the Position · Size · Layout bodies register themselves

/** gate-b-polish3 — the tree's keys, in the README's key names (⌥, not Alt). */
export const LAYERS_KEYS_HINT = 'Drag or ↑/↓ to select · ⌥↑/↓ moves · ⌥⇧↑/↓ moves across';

// feature-photo-editor (Task 13/14) — derive the content-addressed photo asset a
// DOM selection points at (an artboard `<img src="assets/<sha8>.<ext>">`). Prefers
// the `photoAsset` the resolver stamped (dom-selection.ts), falling back to a scan
// of the selection's src/html for a selection that reached the panel via a code
// path predating that field. Returns null for a non-photo element.
export const PHOTO_ASSET_RE = /assets\/[0-9a-f]{8}\.[a-z0-9]+/i;

// Simplifier fix (review fan-out, 2026-07-21) — reuse PHOTO_ASSET_RE's own
// source for the global-match variant instead of re-inlining the pattern, so
// the two can never drift apart (e.g. an extension-charset fix landing in one
// and not the other).
export const PHOTO_ASSET_RE_G = new RegExp(PHOTO_ASSET_RE.source, 'gi');

/**
 * S8.15 — does the Photo tab edit ONE use? An artboard picture the canvas names (`data-cd-id`) and resolved as the
 * picture itself (`photoAsset` is stamped only on an `<img>`): yes. An annotation image, or a picture without an id,
 * keeps the v1 every-use knobs.
 */
export function isPhotoPerUse(photoTarget, el) {
  return photoTarget?.kind === 'artboard-img' && !!el?.id && !!el?.photoAsset;
}

/**
 * 12 · ia-photo-inspector: a placed photo opens on its Photo card. A picture pasted from Figma is Figma's exact
 * picture, not a photo to retouch — 14 · ed-edge-paste draws its Image card (From Figma · W · H · Fit), so that is
 * where it opens; Photo stays one click away on the seg.
 */
export function opensOnPhotoCard({ layersOnly, photoPerUse, el, picked, selKey }) {
  return (
    !layersOnly &&
    !!photoPerUse &&
    (el?.tag || '').toLowerCase() === 'img' &&
    el?.attrs?.['data-source'] !== 'figma' &&
    picked !== selKey
  );
}

export function photoAssetOfSelection(el) {
  if (!el || Array.isArray(el)) return null;
  // V2-8.5 C2 (08 · ak-web-hug) — a whole artboard is never a photo, however many pictures it holds
  if (isArtboardSelection(el)) return null;
  if (el.photoAsset) return el.photoAsset;
  const html = el.html || '';
  // feature-4 regression fix (2026-07-20) — the select tool's bare click now
  // picks the TOP-LEVEL container, so a photo selection often arrives as the
  // WRAPPER around the <img>, not the <img> itself. When the selection's
  // subtree contains EXACTLY ONE content-addressed image, offer the Photo tab
  // for it (ambiguous multi-photo containers stay photo-less — drill/⌘-click
  // to pick one).
  if ((el.tag || '').toLowerCase() !== 'img') {
    const imgs = [...new Set(html.match(PHOTO_ASSET_RE_G) || [])];
    const tagged = [...new Set([...html.matchAll(/data-photo-asset="([^"]+)"/g)].map((m) => m[1]))];
    if (tagged.length === 1) return tagged[0];
    if (tagged.length === 0 && imgs.length === 1 && /<img/i.test(html)) return imgs[0];
    return null;
  }
  // Once an edit is baked, the element's LIVE src is a `data:` URL (canvas-lib's
  // PhotoPreviewBridge swaps it in directly) — it never matches PHOTO_ASSET_RE,
  // so a REPLAYED/serialized selection (a WS resync, or the persisted
  // `_active.json` restored on boot) that arrives without the dedicated
  // `photoAsset` field would otherwise permanently lose the Photo tab for any
  // already-edited photo. The element still carries the `data-photo-asset` tag
  // the bridge stamped, and that DOES survive into an outerHTML snapshot — check
  // it before falling back to the plain assets/<sha8> src scan.
  const tagged = /data-photo-asset="([^"]+)"/.exec(html);
  if (tagged) return tagged[1];
  const m = PHOTO_ASSET_RE.exec(`${el.attrs?.src || ''} ${html}`);
  return m ? m[0] : null;
}

export function InspectorPanel({
  /** E4 — `inspector-panel` / `layers-panel`, so one parity spec can assert
   *  both shells show them. Undefined elsewhere; the attribute simply absent. */
  testId,
  selected: selectedFromCanvas,
  onClose,
  layersTree,
  // feature-4 T7a — { [cdId]: { component, root, usages } } for purple rows.
  componentMap,
  // feature-4 T7b — locked layer keys (`"<id>:<index>"`) + toggle.
  lockedKeys,
  onToggleLock,
  // S2.6 — the eye: `object.hide` (shared, in the TSX) run by the canvas.
  onToggleHide,
  // feature-4 detach-component — clone-definition detach for a shared instance.
  onDetachInstance,
  // S10.8 — the shell runs a registry action for the Inspector (`ds.review-update`, `ds.go-to`)
  onShellAction,
  canvasFile,
  onSelectLayer,
  onHoverLayer,
  onReorderLayer,
  layersBusyRef,
  cfg,
  onOptimistic,
  onRecordEdit,
  onRunAction,
  onReplaceMedia,
  onResizeArtboard,
  onSetArtboardHug,
  onSetArtboardStyle,
  onSetArtboardKind,
  onSetArtboardPrint,
  onDuplicateArtboard,
  onUndoRedo,
  editScope,
  tab: tabProp,
  onTabChange,
  width,
  resizing,
  // feature-photo-editor (Task 13/15) — the Photo tab + its live-preview /
  // bg-removal / undo channels. `photoSel` is the annotation-image target
  // (threaded up separately since the annotation model has no DOM selection);
  // an artboard `<img>` target is derived from `selected` instead.
  photoSel,
  photoRev,
  onPhotoEdit,
  onPhotoRemoveBackground,
  onPhotoRecordEdit,
  onPhotoUndoRedo,
  // feature-configurable-panel-docking — when true this instance IS the standalone
  // Layers panel: it forces the Layers view and hides the tab bar (the tab strip
  // lives on the dock slot instead). `hideLayersTab` drops the inline Layers tab
  // when Layers has been split into its own panel.
  layersOnly = false,
  hideLayersTab = false,
  // V2-4.8b — the open canvas's artboard count (was the status bar's "N artboards"), shown in the
  // standalone Layers panel's header; undefined elsewhere.
  artboardCount,
  // S7.24b — the Layers header slot: a node drawn above the Layers view (the kind chips, v2/kinds/LayersKindFilter)
  layersHeader = null,
  // gate-b-polish3 — the open canvas's artboards ({ id, label, kind }), its name, and how a row selects one
  layersBoards = null,
  layersCanvasName = '',
  // 2.0.7 fix (decision `v2-207-layers-current`) — the artboard the person is on (`artboardInView`: the page in
  // Pages, else the selection's artboard on this canvas); Layers marks it and draws only its tree under it
  layersArtboard = null,
  onSelectArtboard,
  // S11.9 — Layers › Advanced › Select by selector: posts `select-by-selector {selector}` to the open canvas.
  onSelectBySelector,
  // S2.2 — the element-id rename (registry `element.set-id`); defaults to the dispatch route's client.
  onRenameElementId = renameElementId,
}) {
  // S7.10 — a clip selected on the Timeline takes this panel (07 · ve-select: "clip select → right inspector"); a
  // canvas selection hands it back (TimelineHost listens for it and releases the clip). The standalone Layers panel
  // keeps the canvas's own selection.
  const tlSel = useTimelineSelection();
  const tlEl = useMemo(
    () => (layersOnly ? null : timelineSelectionElement(tlSel)),
    [tlSel, layersOnly]
  );
  const selected = tlEl ?? selectedFromCanvas;
  // Tab is controllable from the parent (the guided tour drives it to 'css' /
  // 'layers' so a spotlight step lands on a real row) but falls back to local
  // state for normal use. A user click both updates local state and notifies the
  // parent, so the two stay in lockstep whichever owns it.
  // S11.2 — the artboard the canvas says is empty (Layers says so in the kit's words)
  const emptyBoard = useEmptyArtboard();
  // S10.11 — a Design system canvas whose files changed outside the app (or in two places) says so here
  const dsTruth = useDsTruthCards();
  // S10.19 — …and shows the system itself (Advanced, Check the system) when nothing else is waiting
  const dsSystem = useDsAdvanced();
  const [tabState, setTabState] = useState('inspect');
  // S8.15 — what the Image section's Adjust… / ✦ Remove background asked Photo for on the way in
  const [photoIntent, setPhotoIntent] = useState(null);
  const tab = layersOnly ? 'layers' : (tabProp ?? tabState);
  const setTab = (t) => {
    setTabState(t);
    onTabChange?.(t);
  };
  const [collapsed, setCollapsed] = useState(() => new Set());
  // Phase 12.3 (W3.1) — per-layer visibility toggle. Persists via /_api/edit-css
  // (property 'display', mirroring CssKnobs' commit/reset) and is undoable via
  // the same edit-source command (see the undo/redo coverage RCA:
  // .ai/logs/rca/issue-undo-redo-coverage-gaps.md). Keyed by `${id}:${index}`;
  // holds only OPTIMISTIC overrides (either direction) over the tree-reported
  // `node.hidden` (the authoritative source value) so a first render of an
  // already-hidden element shows the correct eye-icon state without a click.
  const [hiddenOverride, setHiddenOverride] = useState(() => new Map());
  // feature-4 T7 — auto-reveal the selected row: expand any collapsed ancestor
  // group + scroll it into view, so a canvas selection is never hidden behind a
  // collapsed wrapper (a Figma layers-panel expectation). Runs whenever the
  // selection or the (HMR-refreshed) tree changes.
  useEffect(() => {
    const sel = Array.isArray(selected) ? selected[0] : selected;
    const selId = sel?.id;
    if (!selId || !layersTree?.nodes) return;
    const selIdx = sel.index;
    let matchedKey = null;
    const ancestorKeys = [];
    (function find(nodes, trail) {
      for (const n of nodes || []) {
        const k = `${n.id}:${n.index}`;
        if (!n.synthetic && n.id === selId && (selIdx == null || n.index === selIdx)) {
          matchedKey = k;
          ancestorKeys.push(...trail);
          return true;
        }
        if (n.children && n.children.length && find(n.children, [...trail, k])) return true;
      }
      return false;
    })(layersTree.nodes, []);
    if (!matchedKey) return;
    if (ancestorKeys.length) {
      setCollapsed((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const k of ancestorKeys) if (next.delete(k)) changed = true;
        return changed ? next : prev;
      });
    }
    requestAnimationFrame(() => {
      try {
        document
          .querySelector(`.sh-layer--row[data-layer-key="${matchedKey}"]`)
          ?.scrollIntoView({ block: 'nearest' });
      } catch {
        /* selector edge case — non-fatal */
      }
    });
  }, [selected, layersTree]);
  const isNodeHidden = (node) => {
    const key = `${node.id}:${node.index}`;
    return hiddenOverride.has(key) ? hiddenOverride.get(key) : !!node.hidden;
  };
  // Phase 12.1 (DDR-138) — drag-to-reorder state (lifted so every row sees the
  // same drop target) + an aria-live announcement for keyboard moves.
  const [dragState, setDragState] = useState(null);
  const [reorderMsg, setReorderMsg] = useState('');
  // feature-4 T7c — Layers-panel rename: writes `data-dc-element` (the label's
  // top-priority source in `layerLabel`) via the existing /_api/edit-attr lane
  // + records undo through the same source-edit channel CssKnobs uses. The
  // HMR reload re-posts the tree with the new label.
  const renameLayer = (node, value) => {
    if (!canvasFile || !node?.id) return;
    trackRecordableWrite(
      fetch('/_api/edit-attr', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ canvas: canvasFile, id: node.id, attr: 'data-dc-element', value }),
      })
        .then((r) => r.json().catch(() => ({})))
        .then((j) => {
          if (!j.ok) return;
          onRecordEdit?.({
            op: 'attr',
            canvas: canvasFile,
            id: node.id,
            key: 'data-dc-element',
            before: node.dcElement ?? null,
            after: value,
          });
        })
        .catch(() => {})
    );
  };
  const handleReorder = onReorderLayer
    ? (dragged, ref, position) => {
        // Gate keyboard + drop moves while a prior reorder is still landing — the
        // write churns positional ids, so acting on the stale tree would misfire.
        if (layersBusyRef?.current) return;
        // feature-4 T7 — a synthetic group row (unstamped wrapper) has no
        // data-cd-id to address in source, so it can be neither dragged nor a
        // drop target. Abort silently rather than post an unresolvable refId
        // that would optimistically move then revert (a visible flicker).
        if (dragged?.synthetic || ref?.synthetic) return;
        const verb =
          position === 'before'
            ? `before ${ref.label}`
            : position === 'after'
              ? `after ${ref.label}`
              : `into ${ref.label}`;
        setReorderMsg(`Moved ${dragged.label} ${verb}`);
        // Pass occurrence indices so a reused-component instance maps to its
        // parent <Component> usage server-side (same-id instances are distinct).
        onReorderLayer(dragged.id, ref.id, position, {
          idIndex: dragged.index,
          refIndex: ref.index,
          fromLayers: true,
        });
      }
    : undefined;
  // Flatten the VISIBLE tree (respecting collapse) with each node's depth,
  // parent, siblings, and index — the basis for keyboard nav + moves.
  const flattenVisibleLayers = () => {
    const flat = [];
    (function walk(nodes, depth, parentNode) {
      (nodes || []).forEach((n, i) => {
        flat.push({ node: n, depth, parentNode, siblings: nodes, pos: i });
        if (n.children && n.children.length && !collapsed.has(`${n.id}:${n.index}`))
          walk(n.children, depth + 1, n);
      });
    })(layersTree?.nodes, 0, null);
    return flat;
  };
  // The keyboard cursor is the SELECTED element (NOT DOM focus, which the HMR
  // re-render churns). ↑/↓ move the selection through the flattened tree;
  // Alt+↑/↓ reorder within the parent; Alt+Shift+↑/↓ reorder across the parent
  // boundary (out at first/last, into an adjacent open container). After a move
  // the reorder re-selects the moved element (movedId), so the cursor follows
  // and the next press keeps working — the fix for "Alt+arrow works once".
  const onTreeKeyDown = (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (!el) return;
    const flat = flattenVisibleLayers();
    const i = flat.findIndex((f) => f.node.id === el.id && f.node.index === el.index);
    if (i < 0) return;
    const dir = e.key === 'ArrowDown' ? 1 : -1;
    const cur = flat[i];
    if (!e.altKey) {
      const t = flat[i + dir];
      if (t) {
        e.preventDefault();
        onSelectLayer?.(t.node);
      }
      return;
    }
    if (!handleReorder || !Array.isArray(cur.siblings)) return;
    e.preventDefault();
    const expanded = (n) =>
      n && n.children && n.children.length && !collapsed.has(`${n.id}:${n.index}`);
    if (!e.shiftKey) {
      // Within-parent reorder; stop at the first/last sibling.
      if (dir < 0 && cur.pos > 0) handleReorder(cur.node, cur.siblings[cur.pos - 1], 'before');
      else if (dir > 0 && cur.pos < cur.siblings.length - 1)
        handleReorder(cur.node, cur.siblings[cur.pos + 1], 'after');
      return;
    }
    // Cross-parent reorder (flattened traversal).
    if (dir > 0) {
      const next = cur.siblings[cur.pos + 1];
      if (next) handleReorder(cur.node, next, expanded(next) ? 'inside-start' : 'after');
      else if (cur.parentNode) handleReorder(cur.node, cur.parentNode, 'after');
    } else {
      const prev = cur.siblings[cur.pos - 1];
      if (prev) handleReorder(cur.node, prev, expanded(prev) ? 'inside-end' : 'before');
      else if (cur.parentNode) handleReorder(cur.node, cur.parentNode, 'before');
    }
  };
  // Pointer-based drag-to-reorder in the Layers tree — same model as the
  // in-canvas drag: the row FLOATS with the cursor (transform, slot reserved), a
  // blue divider (or nest ring) marks the drop, and the move commits only on
  // release. Same-origin shell, so it's all local (no dgn bus).
  const layerDragRef = useRef(null);
  const layerTreeRef = useRef(null);
  // S2.11b — the slot a lifted card would land in, drawn in the tree too
  const layersSlot = useLayersSlot();
  const startLayerDrag = (e, node, key) => {
    if (!handleReorder || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    if (layersBusyRef?.current) return; // a prior reorder is still landing (ids churning)
    const startX = e.clientX;
    const startY = e.clientY;
    // Forbid dropping a node into itself or its own subtree.
    const forbidden = new Set([key]);
    (function walk(n) {
      (n.children || []).forEach((c) => {
        forbidden.add(`${c.id}:${c.index}`);
        walk(c);
      });
    })(node);
    // Flatten the VISIBLE tree (respecting collapse) with depth. The drop is
    // computed dnd-kit-tree style: a GAP between rows + a DEPTH from the pointer's
    // X — so you can nest into any container (even an empty one) and the divider
    // INDENTS to show it's going into that nested list (Figma-style).
    const INDENT = 14;
    const BASE = 6;
    const flat = [];
    (function walk(nodes, depth) {
      (nodes || []).forEach((n) => {
        const k = `${n.id}:${n.index}`;
        flat.push({ node: n, key: k, id: n.id, depth, tag: n.tag });
        if (n.children && n.children.length && !collapsed.has(k)) walk(n.children, depth + 1);
      });
    })(layersTree?.nodes, 0);
    const flatByKey = new Map(flat.map((it) => [it.key, it]));
    let started = false;
    const onMove = (ev) => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        started = true;
      }
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      let target = null;
      // Visible rows in DOM (== flat) order, minus the dragged one (its rect is
      // floated, so it's meaningless for gap math).
      const rows = [].slice
        .call(document.querySelectorAll('.sh-layer--row[data-layer-key]'))
        .map((el) => ({
          rect: el.getBoundingClientRect(),
          it: flatByKey.get(el.getAttribute('data-layer-key')),
        }))
        .filter((r) => r.it && r.it.key !== key);
      if (rows.length) {
        const rowLeft = rows[0].rect.left;
        const rowRight = rows[0].rect.right;
        // On the middle of a row that can hold it, the layer goes INTO that row (Figma's ring); the gaps between
        // rows are for order. Without this, "into the frame" was a guess about how far right the pointer is.
        const over = rows.find(({ rect }) => {
          const y = (ev.clientY - rect.top) / rect.height;
          return y > 0.28 && y < 0.72;
        });
        const into =
          over && canNestInto(over.it.node) && !forbidden.has(over.it.key) ? over.it : null;
        if (into) {
          const next = {
            key,
            node,
            dx,
            dy,
            target: { refId: into.id, position: 'inside-end', node: into.node, into: into.key },
          };
          layerDragRef.current = next;
          setDragState(next);
          return;
        }
        // Gap = index of the first row whose vertical midpoint is below the pointer.
        let gap = rows.length;
        for (let i = 0; i < rows.length; i++) {
          if (ev.clientY < rows[i].rect.top + rows[i].rect.height / 2) {
            gap = i;
            break;
          }
        }
        const prev = rows[gap - 1]?.it || null;
        const nextIt = rows[gap]?.it || null;
        // Depth from pointer X. Clamp between the row below (min) and one level
        // under the row above (max, if it can hold children).
        const raw = Math.round((ev.clientX - rowLeft - BASE) / INDENT);
        const maxDepth = prev ? prev.depth + (canNestInto(prev.node) ? 1 : 0) : 0;
        const minDepth = nextIt ? nextIt.depth : 0;
        const depth = Math.max(minDepth, Math.min(raw, maxDepth));
        // Resolve (prev, depth) → { refId, position, refNode, targetDepth }.
        let refIt = null;
        let position = 'before';
        let targetDepth = 0;
        if (!prev) {
          if (nextIt) {
            refIt = nextIt;
            position = 'before';
            targetDepth = nextIt.depth;
          }
        } else if (depth > prev.depth) {
          refIt = prev; // nest as prev's FIRST child
          position = 'inside-start';
          targetDepth = prev.depth + 1;
        } else if (depth === prev.depth) {
          refIt = prev;
          position = 'after';
          targetDepth = prev.depth;
        } else {
          for (let i = gap - 1; i >= 0; i--) {
            if (rows[i].it.depth === depth) {
              refIt = rows[i].it;
              break;
            }
          }
          if (!refIt) refIt = prev;
          position = 'after';
          targetDepth = depth;
        }
        // Guard: no self, no dragged-subtree, no repeated (list) target.
        // forbidden already holds the dragged node's own key + its subtree, so a
        // different INSTANCE of the same reused component (same id, other key) is
        // still a valid target.
        if (refIt && refIt.key !== key && !forbidden.has(refIt.key)) {
          const y = prev ? rows[gap - 1].rect.bottom : rows[0].rect.top;
          const left = rowLeft + BASE + targetDepth * INDENT;
          target = {
            refId: refIt.id,
            position,
            node: refIt.node,
            y,
            left,
            w: Math.max(24, rowRight - left),
          };
        }
      }
      const next = { key, node, dx, dy, target };
      layerDragRef.current = next;
      setDragState(next);
    };
    const teardown = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey, true);
    };
    // Swallow the click that trails a drag so it doesn't also select a row.
    const suppressClick = () => {
      const sup = (ce) => {
        ce.preventDefault();
        ce.stopImmediatePropagation();
        document.removeEventListener('click', sup, true);
      };
      document.addEventListener('click', sup, true);
      setTimeout(() => document.removeEventListener('click', sup, true), 300);
    };
    const onUp = () => {
      teardown();
      const d = layerDragRef.current;
      layerDragRef.current = null;
      setDragState(null);
      if (started && d?.target) {
        suppressClick();
        handleReorder(d.node, d.target.node, d.target.position);
      }
    };
    // Esc — abort the drag: the row snaps back, nothing commits.
    const onKey = (ke) => {
      if (ke.key !== 'Escape') return;
      ke.preventDefault();
      ke.stopImmediatePropagation();
      teardown();
      layerDragRef.current = null;
      setDragState(null);
      if (started) suppressClick();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey, true);
  };
  const toggleCollapse = (key) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const toggleVisibility = (node) => {
    const key = `${node.id}:${node.index}`;
    const wasHidden = isNodeHidden(node);
    const willHide = !wasHidden;
    setHiddenOverride((prev) => new Map(prev).set(key, willHide));
    onOptimistic?.({
      id: node.id,
      artboardId: layersTree?.artboardId ?? null,
      index: node.index,
      prop: 'display',
      value: willHide ? 'none' : null,
    });
    if (!node.id) return;
    onToggleHide?.(node, willHide);
  };
  // `selected` may be a single element, an array (multi-select), or null.
  const el = Array.isArray(selected) ? selected[0] : selected;
  // gate-b-polish3 (08 · ak-mixed-fit / 14) — the Layers tab by artboard: every artboard a row (kind glyph +
  // label), the tree of the one you are in nested under it. No artboard list known → the tree alone.
  // 2.0.7 fix (decision `v2-207-layers-current`): the marked row is the artboard you are on, and only THAT artboard's
  // tree is drawn under it — a tree that is late or for another artboard leaves the row busy until its own lands.
  const markedBoard = currentBoard({
    boards: layersBoards ?? [],
    onBoard: layersArtboard,
    selectedArtboard: el?.artboardId ?? null,
    treeArtboard: layersTree?.artboardId ?? emptyBoard?.artboardId ?? null,
  });
  const layersShown = treeOfBoard(layersTree, markedBoard);
  const layersPending = !!markedBoard && !layersShown;
  // 2.0.7 (decision `v2-207-pages-stale-selection`) — the selection's own layer path (the fallback for an empty
  // tree) may be drawn under the marked row only when the selection is on that artboard: under "NOVÝ v3 · A1" it
  // drew a path ending in another artboard (`article[data-dc-screen="spine-home-entry"]`).
  const selOnMarked = !markedBoard || el?.artboardId === markedBoard;
  const byArtboard = (inner) => (
    <ArtboardLayers
      boards={layersBoards}
      canvasName={layersCanvasName}
      count={artboardCount}
      current={markedBoard}
      pending={layersPending}
      onPick={onSelectArtboard}
    >
      {inner}
    </ArtboardLayers>
  );
  // feature-photo-editor (Task 13) — resolve the Photo-tab target. Priority: an
  // annotation-image threaded up (`photoSel`, no DOM selection) → a Photo-ONLY
  // panel; else a content-addressed artboard `<img>` selection → Photo alongside
  // the normal tabs.
  const photoTarget = photoSel
    ? { asset: photoSel.asset, kind: 'annotation-image' }
    : (() => {
        const a = photoAssetOfSelection(el);
        return a ? { asset: a, kind: 'artboard-img' } : null;
      })();
  const photoOnly = photoTarget?.kind === 'annotation-image';
  // S8.15 — an artboard picture with an id is edited one use at a time (the v2 Photo section); an annotation
  // image, or a picture the canvas cannot name, keeps the v1 every-use knobs.
  const photoPerUse = isPhotoPerUse(photoTarget, el);
  // Cmd+Z / Cmd+Shift+Z (or Cmd+Y) while focus is still inside a Photo-tab
  // slider — mirrors `onKnobKeyDown` above for the same reason: the window-
  // level shortcut listener bails out whenever `document.activeElement` is an
  // `<input>` (native text-undo would otherwise win), so a commit-then-Cmd+Z
  // with the slider still focused needs its own forwarder here.
  const onPhotoKnobKeyDown = (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'z') {
      e.preventDefault();
      onPhotoUndoRedo?.(e.shiftKey ? 'redo' : 'undo');
    } else if (k === 'y') {
      e.preventDefault();
      onPhotoUndoRedo?.('redo');
    }
  };
  // An annotation-image has no element tabs; force Photo. Otherwise honor the
  // requested tab, but drop off a stale 'photo' tab when the new selection isn't
  // photo-eligible — onto CSS, the editing tab a fresh selection opens on (Stage
  // C). Landing on read-only Inspect meant that after touching a sticker, the
  // next element you clicked showed facts instead of the controls to change it.
  // S2.2 — Inspect and CSS were one idea twice: both open the Inspector frame (its Advanced fold carries what
  // each showed), so a tab id the tour or a saved state still names lands on the frame.
  // V2-8.5 C2 (12 · ia-photo-inspector) — a placed photo opens on its Photo card; the viewer's own pick of a view
  // (the seg below) holds for that selection only.
  const selKey = `${el?.id ?? ''}:${el?.index ?? 0}:${el?.selector ?? ''}`;
  const [picked, setPicked] = useState(null);
  // 05 es-filter: a kind filter that matches no artboard of this canvas leaves the kit's block alone under the chips —
  // the layer tree waits until the filter is cleared (the artboards are only dimmed, never hidden, on the canvas).
  const [kindFilter] = useKindFilter();
  const layersKindNone = useMemo(() => {
    const counts = artboardCounts(layersBoards);
    return (
      counts.all > 0 && isFilterKind(kindFilter) && kindFilter !== 'all' && counts[kindFilter] === 0
    );
  }, [layersBoards, kindFilter]);
  const opensOnPhoto = opensOnPhotoCard({ layersOnly, photoPerUse, el, picked, selKey });
  const effTab = photoOnly
    ? 'photo'
    : opensOnPhoto
      ? 'photo'
      : tab === 'photo' && !photoTarget
        ? 'css'
        : tab === 'inspect'
          ? 'css'
          : tab;
  // V2-8.5 C2 — the inspector is a card (14 Editing `.k-insp`): no title row, no close button (the corner icon is
  // the way back) and no tab strip. Two views of one selection — the element's rows and the Photo card — are a
  // `.seg` that exists only where both apply (12 · ia-photo-inspector: a photo opens on Photo).
  const tabBtn = (id, label) => (
    <button
      type="button"
      className="k-seg-b"
      data-testid={`inspector-view-${id}`}
      aria-pressed={effTab === id}
      onClick={() => {
        setPicked(selKey);
        setTab(id);
      }}
    >
      {label}
    </button>
  );
  const showViews = !layersOnly && !photoOnly && !!photoTarget;
  const showTabs = layersOnly ? false : !hideLayersTab;
  return (
    <aside
      className={
        'sh-rpanel' + (layersOnly ? '' : ' sh-rpanel--insp') + (resizing ? ' is-resizing' : '')
      }
      style={width ? { width, flexBasis: width } : undefined}
      aria-label={layersOnly ? 'Layers' : 'Inspector'}
      data-tour="inspector"
      data-testid={testId}
    >
      {showViews ? (
        <div className="sh-rp-views" data-tour="inspector-tabs">
          {/* biome-ignore lint/a11y/useSemanticElements: a two-view segmented control, not a form fieldset */}
          <span className="seg k-in-seg" role="group" aria-label="Inspector view">
            {tabBtn('css', kindChipOf(selected) || 'Object')}
            {tabBtn('photo', 'Photo')}
          </span>
        </div>
      ) : null}
      {showTabs && !showViews ? (
        <div className="sh-rp-tabs" data-tour="inspector-tabs">
          <button
            type="button"
            className={'sh-rp-tab' + (effTab === 'css' ? ' is-active' : '')}
            onClick={() => setTab('css')}
          >
            Inspector
          </button>
          <button
            type="button"
            className={'sh-rp-tab' + (effTab === 'layers' ? ' is-active' : '')}
            onClick={() => setTab('layers')}
          >
            Layers
          </button>
        </div>
      ) : null}
      {/* S11.18: the edit-scope strip (Stage H, INV-3: "Shared · Card · edits N places", Detach) is retired from
          the header. Inspector > Advanced > Used in says the same and keeps Detach (v2/inspector/advanced-rows-default.jsx,
          `adv-used-in`, `adv-detach`); `editScope` and `onDetachInstance` still reach it through the frame below. */}
      <div className="sh-rp-body">
        {effTab === 'layers' ? layersHeader : null}
        {effTab === 'layers' && layersKindNone ? null : effTab === 'photo' &&
          photoTarget &&
          photoPerUse ? (
          <PhotoSection
            key={`${photoTarget.asset}:${el.id}:${el.index ?? 0}`}
            asset={photoTarget.asset}
            el={el}
            canvasFile={canvasFile}
            intent={photoIntent}
            onIntentUsed={() => setPhotoIntent(null)}
            ColorPicker={ColorPicker}
            StIcon={StIcon}
            onPreview={(edit, use) => onPhotoEdit?.(photoTarget.asset, edit, use)}
            onRemoveBackground={onPhotoRemoveBackground}
            onReplaceMedia={onReplaceMedia}
            onRecordEdit={onRecordEdit}
            onRunAction={onRunAction}
          />
        ) : effTab === 'photo' && photoTarget ? (
          <div onKeyDown={onPhotoKnobKeyDown}>
            <PhotoKnobs
              key={`${photoTarget.asset}:${photoRev ?? 0}`}
              asset={photoTarget.asset}
              ColorPicker={ColorPicker}
              StIcon={StIcon}
              onEdit={(edit) => onPhotoEdit?.(photoTarget.asset, edit)}
              onRemoveBackground={onPhotoRemoveBackground}
              onRecordEdit={(before, after) =>
                onPhotoRecordEdit?.(photoTarget.asset, before, after)
              }
            />
          </div>
        ) : effTab === 'layers' &&
          emptyBoard &&
          layersShown?.artboardId === emptyBoard.artboardId &&
          !layersShown?.nodes?.length ? (
          byArtboard(<LayersEmpty artboard={emptyBoard.label} />)
        ) : effTab === 'layers' && layersPending ? (
          // the artboard you are on is marked; its own tree is on its way (never another artboard's in its place)
          byArtboard(null)
        ) : effTab === 'layers' &&
          layersBoards?.length &&
          (!el || !selOnMarked) &&
          !layersShown?.nodes?.length ? (
          // the marked artboard's tree is empty: nothing under its row (never another artboard's path in its place)
          byArtboard(null)
        ) : !el && !(effTab === 'layers' && layersShown?.nodes?.length) && (dsTruth || dsSystem) ? (
          // c7 · 13 truth shots: a waiting review is the whole empty place — the system block (Which way changes flow,
          // Advanced) is what it shows when nothing else is waiting (advanced.jsx header)
          <>{dsTruth || dsSystem}</>
        ) : !el && !(effTab === 'layers' && layersShown?.nodes?.length) ? (
          <div className="sh-rp-empty">
            {/* <p> wrapper — sh-rp-empty is a flex column, bare text nodes +
                kbd would stack as stretched flex items. */}
            <p>Click an object on the canvas to see its properties here.</p>
          </div>
        ) : effTab === 'layers' ? (
          byArtboard(
            layersShown?.nodes?.length ? (
              <>
                {/* gate-b-polish3 — the key strip is no longer default chrome (README: no dev chrome in the
                    default view); the same words ride on the tree as its tooltip and its accessible description. */}
                {/* Keyboard nav/move handled at the container (tabIndex=0), driven
                    by the SELECTION not row focus — survives the HMR re-render. */}
                <div
                  role="tree"
                  aria-label="Artboard layers"
                  title={handleReorder ? LAYERS_KEYS_HINT : undefined}
                  aria-description={handleReorder ? LAYERS_KEYS_HINT : undefined}
                  tabIndex={0}
                  ref={layerTreeRef}
                  onKeyDown={onTreeKeyDown}
                >
                  {withSlot(layersShown.nodes, layersSlot).map((n, ni) => (
                    <LayerRow
                      key={`${n.id}:${n.index}`}
                      node={n}
                      depth={0}
                      selectedId={el?.id}
                      selectedIndex={el?.index}
                      selectedAlso={Array.isArray(selected) ? selected.slice(1) : undefined}
                      collapsed={collapsed}
                      hiddenOverride={hiddenOverride}
                      onToggle={toggleCollapse}
                      onSelect={(node) => {
                        onSelectLayer?.(node);
                        layerTreeRef.current?.focus();
                      }}
                      onHover={(node) => onHoverLayer?.(node)}
                      onToggleVisibility={toggleVisibility}
                      onReorder={handleReorder}
                      onRowPointerDown={startLayerDrag}
                      dragState={dragState}
                      componentMap={componentMap}
                      lockedKeys={lockedKeys}
                      onToggleLock={onToggleLock}
                      onRename={renameLayer}
                    />
                  ))}
                </div>
                {dragState?.target && !dragState.target.into ? (
                  <div
                    className="sh-layer-divider"
                    aria-hidden="true"
                    style={{
                      left: dragState.target.left,
                      top: dragState.target.y - 1,
                      width: dragState.target.w,
                    }}
                  />
                ) : null}
                <div className="sr-only" role="status" aria-live="polite">
                  {reorderMsg}
                </div>
              </>
            ) : el && selOnMarked && Array.isArray(el.dom_path) && el.dom_path.length ? (
              el.dom_path.map((node, i) => (
                <div
                  key={i}
                  className={'sh-layer' + (i === el.dom_path.length - 1 ? ' is-sel' : '')}
                  style={{ paddingLeft: 8 + i * 12 }}
                >
                  <StIcon name="square" size={13} />
                  {node}
                </div>
              ))
            ) : (
              <div className="sh-rp-empty">
                Select an element (⌘-click in the canvas) to see its layer tree.
              </div>
            )
          )
        ) : (
          <InspectorFrame
            selected={selected}
            layersTree={layersTree}
            cfg={cfg}
            canvasFile={canvasFile}
            onOptimistic={onOptimistic}
            onRecordEdit={onRecordEdit}
            onRunAction={onRunAction}
            onReplaceMedia={onReplaceMedia}
            // S2.15 — Adjust… / Remove background hand off to the Photo tab (only for a photo the panel can edit)
            onOpenPhoto={
              photoTarget && !photoOnly
                ? (intent) => {
                    setPhotoIntent(typeof intent === 'string' ? intent : null);
                    setPicked(selKey);
                    setTab('photo');
                  }
                : undefined
            }
            // S8.15 — "Edits apply to this use only" is true only where Photo edits one use
            photoPerUse={photoPerUse}
            onUndoRedo={onUndoRedo}
            onRenameElementId={async (req) => {
              const r = await onRenameElementId(req);
              // S2.2b — a legacy link / unlinked project undoes through the edit-op revert
              // (`revert {writeId}` restores the source AND the moved references); an op-log
              // project's ⌘Z binds to the action instead.
              if (r?.ok && r.writeId && r.actionId == null)
                onRecordEdit?.({ op: 'edit-op', writeId: r.writeId, label: 'Rename id' });
              return r;
            }}
            onResizeArtboard={onResizeArtboard}
            onSetArtboardHug={onSetArtboardHug}
            onSetArtboardStyle={onSetArtboardStyle}
            onSetArtboardKind={onSetArtboardKind}
            onSetArtboardPrint={onSetArtboardPrint}
            onDuplicateArtboard={onDuplicateArtboard}
            // S11.8 — › Advanced › Used in: "Shared · 4 places" + Detach
            editScope={editScope}
            onDetachInstance={onDetachInstance}
            onShellAction={onShellAction}
            // S2.1 — a crumb selects that level (ref null = the artboard) through the Layers path
            onSelectCrumb={(ref) =>
              onSelectLayer?.({ id: ref?.element, index: ref?.occurrence ?? 0 })
            }
          />
        )}
      </div>
      {/* S11.9 — the standalone Layers panel's Advanced: tags and ids, counts, select by selector, element id */}
      {layersOnly ? (
        <LayersAdvanced
          tree={layersTree}
          artboardCount={artboardCount}
          elementId={el?.id ?? null}
          onSelectBySelector={onSelectBySelector}
          toast={shellToast}
        />
      ) : null}
    </aside>
  );
}
