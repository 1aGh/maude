// inspector/layers.jsx — moved verbatim out of client/app.jsx (Maude v2 plan V2-0.2, move-only split).

import { useState } from 'react';
import { StIcon } from '../shell/icons.jsx';
import { LayerRowTools } from '../v2/inspector/layers-row-tools.jsx';
import { LayerSlotRow } from '../v2/inspector/layers-slot.jsx';
import { tagLabel } from '../v2/left-panel/advanced-model.js';
import { useViewPref, VIEW_PREF_KEYS } from '../v2/left-panel/view-prefs.js';

// ---------- Inspector panel (display-only) ----------
//
// T6 (Plan C) — right-dock Inspect / Layers / CSS tabs per `.design/ui/Studio.tsx`
// InspectorPanel. DISPLAY-ONLY: reads the live `selected` payload from the
// inspector bridge (`bounds`, `tag`, `classes`, `dom_path`, `html`). The
// mockup's live-CSS-knob WRITEBACK is Phase 12 (needs a canvas-origin write
// bridge, DDR-054) — the CSS tab shows markup read-only + keeps that callout, so
// it never implies functionality it lacks (the exact reason DDR-096 deferred it).
// ---------- Layers tree row (Phase 12 Task 4) ----------
// Phase 12.3 (W3.1) — map a LayerNode `type` (classified in canvas-shell) to a
// type-distinct icon, matching the Studio.tsx layers design.
export const LAYER_TYPE_ICON = {
  button: 'button',
  heading: 'type',
  text: 'type',
  input: 'input',
  form: 'input',
  image: 'image',
  link: 'link',
  list: 'list',
  nav: 'layers',
  box: 'box',
  shape: 'square',
  path: 'pen',
  // feature-4 T7 — synthetic group row (unstamped wrapper with stamped kids).
  group: 'folder',
};

// Optimistic layers-tree reorder — move the node with `draggedId` relative to
// `refId` (before / after a sibling, or inside-end as a last child). Pure: clones
// the node array and returns a new one, so React re-renders. Ids are distinct
// here (repeated/list nodes can't be dragged), so first-match-by-id is safe.
// Returns the input unchanged if either node isn't found (the HMR rebuild will
// reconcile).
export function moveLayerNode(nodes, draggedId, refId, position) {
  if (!Array.isArray(nodes) || draggedId === refId) return nodes;
  const clone = JSON.parse(JSON.stringify(nodes));
  let dragged = null;
  const remove = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].id === draggedId) {
        dragged = arr[i];
        arr.splice(i, 1);
        return true;
      }
      if (arr[i].children && remove(arr[i].children)) return true;
    }
    return false;
  };
  remove(clone);
  if (!dragged) return nodes;
  const insert = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].id === refId) {
        if (position === 'inside-start' || position === 'inside-end') {
          arr[i].children = arr[i].children || [];
          if (position === 'inside-start') arr[i].children.unshift(dragged);
          else arr[i].children.push(dragged);
        } else {
          arr.splice(position === 'before' ? i : i + 1, 0, dragged);
        }
        return true;
      }
      if (arr[i].children && insert(arr[i].children)) return true;
    }
    return false;
  };
  return insert(clone) ? clone : nodes;
}

// Void / self-closing tags can't hold children → not a nest target. Everything
// else (div, section, span, …) can be nested into (matches "drop into any div").
export const LAYER_VOID_TAGS = new Set([
  'img',
  'input',
  'br',
  'hr',
  'area',
  'base',
  'col',
  'embed',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Can a row be dropped INTO this one? Not a void tag, not a drawn shape, and never a text: it holds words. */
export const canNestInto = (node) =>
  !LAYER_VOID_TAGS.has(node?.tag) &&
  node?.type !== 'text' &&
  node?.type !== 'heading' &&
  node?.type !== 'image' &&
  node?.type !== 'shape' &&
  node?.type !== 'path' &&
  node?.type !== 'input';

/** A layer's name as typed ("Karta nabídky"), without what would break out of the attribute or a selector on it. */
export const layerName = (raw) =>
  String(raw ?? '')
    .normalize('NFC')
    .replace(/["'`\\<>{}\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();

export function LayerRow({
  node,
  depth,
  selectedId,
  selectedIndex,
  selectedAlso,
  collapsed,
  hiddenOverride,
  onToggle,
  onSelect,
  onHover,
  onToggleVisibility,
  onReorder,
  onRowPointerDown,
  dragState,
  // feature-4 T7a/b/c — component map (purple ◇/◆), locked keys + toggle,
  // dblclick rename (writes data-dc-element via edit-attr).
  componentMap,
  lockedKeys,
  onToggleLock,
  onRename,
}) {
  const key = `${node.id}:${node.index}`;
  // S11.9 — Layers › Advanced › Show tags and ids: the tag and id after the name (the person's own view)
  const [showTags] = useViewPref(VIEW_PREF_KEYS.tags);
  const hasKids = node.children && node.children.length > 0;
  const isCollapsed = collapsed.has(key);
  // feature-4 T7 — a synthetic group row (unstamped wrapper) is a pure
  // structural stand-in: NOT selectable (no data-cd-id to address in source),
  // NOT draggable, NO eye toggle. Clicking it just expands/collapses.
  const isSynthetic = !!node.synthetic;
  // feature-4 T7a — purple instance rows: this element renders through an
  // instantiated component. `root` = the component's own frame root (◆).
  const inst = !isSynthetic && componentMap ? componentMap[node.id] : null;
  // feature-4 T7b — locked layers can't be selected/dragged on the canvas.
  // S2.6 — lock is shared (`data-cd-locked`, the tree's `locked`); `lockedKeys` carries the old
  // per-user locks until V2-2.14 migrates them.
  const isLocked = !isSynthetic && (!!node.locked || !!lockedKeys?.has(key));
  // feature-4 T7c — inline rename (dblclick the label).
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  // Match the specific INSTANCE (id + occurrence index), not every element that
  // shares this source id — otherwise a `.map`ed element highlights all its
  // clones at once. Fall back to id-only when the selection carries no index.
  const isSel =
    !isSynthetic &&
    ((node.id === selectedId && (selectedIndex == null || node.index === selectedIndex)) ||
      // P8 c8 (14 ed-obj-multi): "Layers shows the same selection" — every object of a multi-selection is lit
      (selectedAlso?.some(
        (s) => s?.id === node.id && (s.index == null || node.index === s.index)
      ) ??
        false));
  const isHidden = hiddenOverride?.has(key) ? hiddenOverride.get(key) : !!node.hidden;
  // A shared data-cd-id (reused component instance) IS reorderable now — the
  // server maps the occurrence index to the parent <Component> usage — so these
  // are no longer greyed/blocked. A `.map()`ed single-usage element still can't
  // split; that move is refused server-side and reverts. A LOCKED row never
  // drags (feature-4 T7b).
  const canDrag = !!onReorder && !isSynthetic && !isLocked;
  const commitRename = () => {
    setRenaming(false);
    const v = layerName(renameDraft);
    if (!v || v === (node.dcElement ?? '')) return;
    onRename?.(node, v);
  };
  // Phase 12.1 — the row being dragged FLOATS with the cursor (same model as the
  // in-canvas drag): a transform follows the pointer, its layout box stays
  // reserved (empty slot at the origin), and pointer-events:none lets the row
  // under the pointer be hit-tested. A blue divider (rendered by the tree) marks
  // where it drops — indented to show the depth it will nest at (Figma-style).
  const isDragging = dragState?.key === key;
  const dragStyle = isDragging
    ? {
        transform: `translate(${dragState.dx}px, ${dragState.dy}px)`,
        opacity: 0.9,
        zIndex: 20,
        position: 'relative',
        pointerEvents: 'none',
        cursor: 'grabbing',
        boxShadow: '0 6px 18px rgba(0, 0, 0, 0.28)',
      }
    : null;
  return (
    <>
      <div
        className={
          'sh-layer sh-layer--row' +
          (isSel ? ' is-sel' : '') +
          (isHidden ? ' is-hidden' : '') +
          (isSynthetic ? ' is-group' : '') +
          (inst ? ' is-instance' : '') +
          (isLocked ? ' is-locked' : '') +
          (dragState?.target?.into === key ? ' is-nest-target' : '')
        }
        style={{ paddingLeft: 6 + depth * 14, ...dragStyle }}
        role="treeitem"
        aria-selected={isSynthetic ? undefined : isSel}
        aria-expanded={hasKids ? !isCollapsed : undefined}
        aria-grabbed={canDrag ? isDragging : undefined}
        aria-level={depth + 1}
        // S11.18 (a11y): the tree container is the one tab stop (it drives the arrows from the selection); a row is
        // reached by click or by the arrows, so the stops no longer scale with the layers
        tabIndex={-1}
        title={
          isSynthetic
            ? `${node.tag} · group (unstamped wrapper)`
            : `${node.tag} · ${node.type}${onRename ? ' · F2 to rename' : ''}`
        }
        data-layer-key={key}
        onClick={() => (isSynthetic ? hasKids && onToggle(key) : onSelect(node))}
        onMouseEnter={() => !isSynthetic && onHover(node)}
        onMouseLeave={() => onHover(null)}
        onPointerDown={canDrag ? (e) => onRowPointerDown(e, node, key) : undefined}
        onKeyDown={(e) => {
          // Enter/Space select (or, for a synthetic group, toggle); ↑/↓ (+
          // modifiers) are handled at the tree container (selection-driven —
          // survives the HMR re-render).
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (isSynthetic) hasKids && onToggle(key);
            else onSelect(node);
          } else if (e.key === 'F2' && onRename && !isSynthetic) {
            // a11y fix (review fan-out, 2026-07-21) — dblclick was the ONLY
            // entry point into rename, a keyboard-only user had no way to
            // reach it at all (WCAG 2.1.1). F2 is the conventional rename key
            // (Explorer/Finder/most tree UIs); mirrors the dblclick handler's
            // own pre-fill.
            e.preventDefault();
            setRenameDraft(node.dcElement || node.label || '');
            setRenaming(true);
          }
        }}
      >
        {hasKids ? (
          <button
            type="button"
            className="sh-layer-caret"
            tabIndex={-1}
            aria-label={isCollapsed ? 'Expand' : 'Collapse'}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(key);
            }}
          >
            <StIcon name={isCollapsed ? 'submenu' : 'chevron'} size={12} />
          </button>
        ) : (
          <span className="sh-layer-caret" aria-hidden="true" />
        )}
        {inst ? (
          // feature-4 T7a — Figma vocabulary: ◆ the component's own frame root,
          // ◇ an inner member of an instance. Purple via .is-instance CSS.
          <span className="sh-layer-inst-glyph" aria-hidden="true">
            {inst.root ? '◆' : '◇'}
          </span>
        ) : (
          <StIcon name={LAYER_TYPE_ICON[node.type] || 'box'} size={12} className="sh-layer-ticon" />
        )}
        {renaming ? (
          <input
            className="sh-layer-rename"
            value={renameDraft}
            autoFocus
            aria-label={`Rename ${node.label}`}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setRenameDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onBlur={commitRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') commitRename();
              else if (e.key === 'Escape') setRenaming(false);
            }}
          />
        ) : (
          <span
            className="sh-layer-label"
            onDoubleClick={
              onRename && !isSynthetic
                ? (e) => {
                    // feature-4 T7c — dblclick rename. Pre-fill from the raw
                    // data-dc-element (kebab) when set, else the display label.
                    e.stopPropagation();
                    setRenameDraft(node.dcElement || node.label || '');
                    setRenaming(true);
                  }
                : undefined
            }
          >
            {node.label}
          </span>
        )}
        {showTags && tagLabel(node) ? (
          <span className="sh-layer-tag" data-testid="layer-tag">
            {tagLabel(node)}
          </span>
        ) : null}
        {/* gate-b-polish3 — the type word is developer chrome: a component instance names its component, and
            Layers › Advanced › Show tags and ids brings the type back (the row's tooltip always says it) */}
        {inst || showTags ? (
          <span className="sh-layer-type">{inst ? inst.component : node.type}</span>
        ) : null}
        {!isSynthetic ? (
          <LayerRowTools
            node={node}
            isLocked={isLocked}
            hideRefused={!!node.locked}
            isHidden={isHidden}
            tabbable={isSel}
            onToggleLock={onToggleLock}
            onToggleVisibility={onToggleVisibility}
          />
        ) : null}
      </div>
      {hasKids && !isCollapsed
        ? node.children.map((c, ci) =>
            // S2.11b — the numbered slot a lifted card would land in (drawn from a copy of the tree)
            c.slot ? (
              <LayerSlotRow key="__slot__" node={c} depth={depth + 1} />
            ) : (
              <LayerRow
                key={`${c.id}:${c.index}`}
                node={c}
                depth={depth + 1}
                selectedId={selectedId}
                selectedIndex={selectedIndex}
                selectedAlso={selectedAlso}
                collapsed={collapsed}
                hiddenOverride={hiddenOverride}
                onToggle={onToggle}
                onSelect={onSelect}
                onHover={onHover}
                onToggleVisibility={onToggleVisibility}
                onReorder={onReorder}
                onRowPointerDown={onRowPointerDown}
                dragState={dragState}
                componentMap={componentMap}
                lockedKeys={lockedKeys}
                onToggleLock={onToggleLock}
                onRename={onRename}
              />
            )
          )
        : null}
    </>
  );
}
