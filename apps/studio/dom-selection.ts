/**
 * @file       dom-selection.ts — selection-from-DOM helpers (leaf module)
 * @scope      apps/studio/dom-selection.ts
 * @purpose    Pure DOM → Selection builders shared by the canvas chrome
 *             (canvas-shell.tsx) and the shell-owned comment mount layer
 *             (canvas-comment-mount.tsx). Lives in its own leaf module — no
 *             React, no canvas-lib import — so both consumers can lift the
 *             same `hoverTargetToSelection` / `deriveFile` logic without a
 *             cycle and without bundling the heavy DesignCanvas tree into the
 *             lite comment mount.
 */

import { boxParent, boxPlace, boxSize } from './box-size.ts';
import { clientToWorld } from './comment-anchor.ts';
import { parsePathD, pointCount } from './edit-ops/path-model.ts';
import type { TextInfo } from './edit-ops/text-style.ts';
import {
  DECLARED_LINES,
  declaredBackgroundOk,
  declaredLineOk,
} from './editing/declared-background.ts';
import { type KidsSummary, summarizeKids } from './editing/kids-summary.ts';
import { getPenPoint, penPointAttr } from './editing/pen/point-store.ts';
import { probeTextInfo } from './editing/type-role.ts';
import type { HoverTarget } from './input-router.tsx';
import { currentCanvasFile } from './shell-canvas-file.ts';
import type { Selection } from './use-selection-set.tsx';

/**
 * Canvas file path for the current page. Under the mount harness the page is
 * `/_canvas-shell.html?canvas=<rel>&designRel=<root>`; for legacy `.html`
 * mocks it's the served file path itself.
 */
export function deriveFile(): string | undefined {
  return currentCanvasFile() ?? undefined;
}

export function realClasses(el: Element | null): string {
  if (!el) return '';
  return (el.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/)
    .filter((c) => c && !c.startsWith('dgn-') && !c.startsWith('dc-cv-'))
    .join(' ');
}

// Display values that sit in a line of text; every other value (block, flex, grid, list-item,
// table…) starts a new line in rendered text, so it is a word boundary. '' is what a detached
// element reports — no layout information, so no boundary is invented.
const INLINE_DISPLAY = /^$|^(inline|contents|ruby|ruby-text)$|^inline-/;

/**
 * The text of `el` as it reads when rendered — for an element whose contents are NOT rendered yet,
 * where `innerText` is '' (Chromium: a `content-visibility: auto` board before its first rendering
 * update — the window a select-by-id can land in right after a soft-reload remount — or one scrolled
 * out of view). `textContent` alone glues block neighbours together ("HeroCharacterization…"), so the
 * same selection read different depending on whether it landed before or after the first paint.
 * Walks the tree instead: a space at every block boundary and `<br>`, nothing for `display:none`.
 */
function unrenderedText(el: Element): string {
  let out = '';
  const walk = (n: Node): void => {
    if (n.nodeType === 3) {
      out += n.nodeValue ?? '';
      return;
    }
    if (n.nodeType !== 1) return;
    const e = n as Element;
    const tag = e.nodeName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') return;
    if (tag === 'BR') {
      out += ' ';
      return;
    }
    const display = getComputedStyle(e).display;
    if (display === 'none' && e !== el) return; // the root keeps its text (textContent before)
    const block = !INLINE_DISPLAY.test(display);
    if (block) out += ' ';
    for (let c = e.firstChild; c; c = c.nextSibling) walk(c);
    if (block) out += ' ';
  };
  walk(el);
  return out;
}

export function shortText(el: Element | null, max: number): string {
  if (!el) return '';
  const raw = (el as HTMLElement).innerText || (el.textContent ? unrenderedText(el) : '');
  const t = raw.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function cssPath(el: Element | null): string {
  if (!el) return '';
  const path: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.nodeType === 1 && path.length < 8) {
    const dscEl = cur.getAttribute?.('data-dc-element');
    if (dscEl) {
      path.unshift(`[data-dc-element="${dscEl}"]`);
      break;
    }
    const dscSc = cur.getAttribute?.('data-dc-screen');
    if (dscSc) {
      path.unshift(`[data-dc-screen="${dscSc}"]`);
      break;
    }
    let sel = cur.nodeName.toLowerCase();
    if (cur.id) {
      sel = `#${cur.id}`;
      path.unshift(sel);
      break;
    }
    const cls = realClasses(cur).split(/\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) sel += `.${cls.join('.')}`;
    let sib = 1;
    let n: Element | null = cur.previousElementSibling;
    while (n) {
      sib++;
      n = n.previousElementSibling;
    }
    sel += `:nth-child(${sib})`;
    path.unshift(sel);
    cur = cur.parentElement;
  }
  return path.join(' > ');
}

/** One `domPath()` hop: the tag, plus the anchor attribute / id / first two authored classes. */
function hopLabel(cur: Element): string {
  let label = cur.nodeName.toLowerCase();
  const dEl = cur.getAttribute?.('data-dc-element');
  const dSc = cur.getAttribute?.('data-dc-screen');
  if (dEl) label += `[data-dc-element="${dEl}"]`;
  else if (dSc) label += `[data-dc-screen="${dSc}"]`;
  else if (cur.id) label += `#${cur.id}`;
  const cls = realClasses(cur).split(/\s+/).filter(Boolean).slice(0, 2);
  if (cls.length && !dEl && !dSc) label += `.${cls.join('.')}`;
  return label;
}

export function domPath(el: Element | null): string[] {
  const hops: string[] = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && hops.length < 8) {
    hops.unshift(hopLabel(cur));
    cur = cur.parentElement;
  }
  return hops;
}

/**
 * A real, unique selector for an element that carries no `data-cd-id`: the artboard, then one
 * `:nth-child` step per ancestor down to the element (`[data-dc-screen="a"] > div:nth-child(2) > span:nth-child(1)`).
 * Position is what identifies it, so identical siblings and a card repeated in a list each get their own
 * path, and it re-resolves to the same element on reload (#151). No depth cap: a capped path would lose
 * its artboard root and match elsewhere. Null when the element is the artboard itself or lies outside it.
 */
export function elementPathSelector(el: Element | null, artboardId: string | null): string | null {
  if (!el || !artboardId) return null;
  const steps: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.nodeType === 1) {
    if (cur.getAttribute?.('data-dc-screen') === artboardId) {
      if (steps.length === 0) return null; // the artboard itself
      return `[data-dc-screen="${artboardId}"] > ${steps.join(' > ')}`;
    }
    let pos = 1;
    for (let n = cur.previousElementSibling; n; n = n.previousElementSibling) pos++;
    // SVG names such as `foreignObject` are case-sensitive in a selector; `*` is always safe.
    const name = cur.localName;
    steps.unshift(`${name === name.toLowerCase() ? name : '*'}:nth-child(${pos})`);
    cur = cur.parentElement;
  }
  return null; // not inside that artboard
}

export function cssEscape(s: string): string {
  // Minimal CSS.escape polyfill — only handles chars actually present in
  // pipeline-stamped IDs (alphanumerics + `-` + `_`).
  return s.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}

/**
 * Build the wire-shape `Selection` for a resolved hover target. `file`
 * defaults to `deriveFile()`; the comment mount layer passes it explicitly
 * so all three consumers (router, overlay, mount) agree on the same key.
 */
/**
 * The artboard-scoped data-cd-id selector. A component shared across artboards
 * carries the SAME data-cd-id in each, so a bare `[data-cd-id="…"]` resolves
 * (via querySelector) to the FIRST artboard. Prefixing the hit's artboard makes
 * the anchor per-instance. Shared by EVERY selector builder + resolver so they
 * can't drift (the original fix only patched one of ~8 sites).
 */
export function scopedCdSelector(cdId: string, artboardId?: string | null): string {
  return artboardId
    ? `[data-dc-screen="${artboardId}"] [data-cd-id="${cdId}"]`
    : `[data-cd-id="${cdId}"]`;
}

/**
 * Occurrence index of `el` among `doc.querySelectorAll(selector)`. Even with an
 * artboard-scoped data-cd-id selector, a component repeated WITHIN one artboard
 * (a list row, or a reusable used twice) produces several matches — the index
 * is the only thing that makes the anchor truly unique per DOM instance.
 */
export function selectorIndex(doc: Document, selector: string, el: Element | null): number {
  if (!el) return 0;
  try {
    const all = doc.querySelectorAll(selector);
    for (let i = 0; i < all.length; i++) {
      if (all[i] === el) return i;
    }
  } catch {
    /* malformed selector */
  }
  return 0;
}

/**
 * GLOBAL occurrence index of `el` among EVERY node in the document that shares
 * its `data-cd-id` — the DOM instance index the server-side reused-component
 * usage resolver (`resolveUsageId`) expects, in source order. Distinct from a
 * `Selection.index` (which counts within an artboard-SCOPED selector). Used to
 * route a whole-instance move/resize per-occurrence (Stage H3) so it stays local
 * to the dragged instance. Matches the reorder drag's own snapshot occurrence.
 */
export function globalCdOccurrence(doc: Document, cdId: string, el: Element | null): number {
  if (!cdId || !el) return 0;
  return selectorIndex(doc, `[data-cd-id="${cssEscape(cdId)}"]`, el);
}

/**
 * Resolve a stored Selection to its live element, artboard-scoped. Prefers the
 * id+artboardId scoped selector (the robust path), then the stored `selector`
 * (already scoped for recent selections; a legacy fallback for old comments).
 * Every halo / pin / toolbar / spacing-handle resolver routes through this so a
 * shared component anchors to the instance the user actually clicked.
 */
export function resolveSelectionEl(
  doc: Document,
  sel: { id?: string | null; selector?: string | null; artboardId?: string | null; index?: number }
): Element | null {
  const at = (selector: string): Element | null => {
    try {
      const all = doc.querySelectorAll(selector);
      if (!all.length) return null;
      const i = sel.index && sel.index > 0 && sel.index < all.length ? sel.index : 0;
      return all[i] ?? all[0];
    } catch {
      return null;
    }
  };
  if (sel.id) {
    const el = at(scopedCdSelector(sel.id, sel.artboardId));
    if (el) return el;
  }
  if (sel.selector) return at(sel.selector);
  return null;
}

/**
 * Every element a change to the component of `cdId` shows on: the like instances when `cdId` is an instance (each may
 * carry an id of its own), else every node drawn from the same element of the file.
 */
export function likeElements(doc: Document, cdId: string): Element[] {
  const same = Array.from(doc.querySelectorAll(scopedCdSelector(cssEscape(cdId))));
  const name = same[0]?.getAttribute('data-cd-comp');
  const topOf = (el: Element) => !el.parentElement?.closest(`[data-cd-comp="${name}"]`);
  if (!name || !same[0] || !topOf(same[0])) return same;
  return Array.from(doc.querySelectorAll(`[data-cd-comp="${name}"]`)).filter(topOf);
}

/**
 * Length of the trailing run `a` and `b` share, walked from the end. `domPath()`
 * hops carry no positional (nth-child) info, so a shared suffix survives a
 * sibling insertion/removal anywhere earlier in the tree — exactly the DDR-019
 * `data-cd-id` renumbering case this fallback exists for.
 */
function matchingSuffixLength(a: string[], b: string[]): number {
  let n = 0;
  const max = Math.min(a.length, b.length);
  for (let i = 1; i <= max; i++) {
    if (a[a.length - i] !== b[b.length - i]) break;
    n++;
  }
  return n;
}

/**
 * Best-effort structural fallback for when a stored `data-cd-id` selector no
 * longer identifies the intended element. A canvas rewrite (`/design:edit`
 * regenerating JSX) renumbers `data-cd-id` — it's an AST-position fingerprint,
 * not a stable identity (DDR-019) — so the id can end up on an unrelated
 * element, or on none at all. This scores every stamped element in the
 * artboard by how much of its live `domPath()` matches the STORED path
 * (as a trailing run) plus authored-class overlap, and requires the leaf tag
 * to match. Returns null when nothing scores above zero (no plausible match —
 * the caller should treat the target as gone).
 */
export function resolveByDomPath(
  doc: Document,
  opts: { artboardId?: string | null; tag?: string; classes?: string; dom_path?: string[] }
): Element | null {
  const storedPath = opts.dom_path;
  const wantTag = (opts.tag || '').toLowerCase();
  if (!storedPath || storedPath.length === 0 || !wantTag) return null;
  let scope: ParentNode = doc;
  if (opts.artboardId) {
    const artboard = doc.querySelector(`[data-dc-screen="${opts.artboardId}"]`);
    if (artboard) scope = artboard;
  }
  const wantClasses = (opts.classes || '').split(/\s+/).filter(Boolean);
  let best: Element | null = null;
  let bestScore = 0;
  // EVERY element of that tag, stamped or not (#151: an element with no `data-cd-id` was never found).
  // A match needs the leaf hop to agree (suffix >= 1), so the cheap one-hop label rejects most
  // candidates before the full ancestor walk; this runs per frame for an unresolved pin.
  const leaf = storedPath[storedPath.length - 1];
  for (const el of Array.from((scope as Document | Element).getElementsByTagName(wantTag))) {
    if (hopLabel(el) !== leaf) continue;
    const suffix = matchingSuffixLength(domPath(el), storedPath);
    if (suffix === 0) continue;
    const liveClasses = realClasses(el).split(/\s+/).filter(Boolean);
    const overlap = wantClasses.filter((c) => liveClasses.includes(c)).length;
    const score = suffix * 10 + overlap;
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

/**
 * Phase 12.2 — style maps for the CSS-knob properties. `authored` is what the
 * element sets INLINE (React renders `style={{padding:8}}` → `style="padding:8px"`),
 * so the knob pre-fills the EDITABLE source value and is blank when unset — not
 * the noisy resolved default (`656.003px`, `rgb(0,0,0)`). `computed` is the
 * resolved value, shown only as a faint placeholder hint. Empty for a detached
 * node / SSR.
 */
// Phase 12.3 (W2.2 fix) — EVERY property the CSS panel has a control for, so each
// reads back into `authored` (pre-fills the right control) and is excluded from
// `customStyles`. The earlier short list omitted the box-model LONGHANDS
// (`padding-top`, `margin-left`, …) + the Layout/border longhands, so a value the
// panel wrote (e.g. an alt-scrub `padding-top`) fell through to customStyles and
// the box-model widget showed it as a "custom CSS property" instead of in the box.
const KNOB_PROPS = [
  // Layout
  'display',
  'flex-direction',
  'flex-wrap',
  'align-items',
  'justify-content',
  'gap',
  // Stage M — flex-CHILD props (sizing mode Fill + the Auto-layout child rows).
  // Shown only when the PARENT is flex (Selection.parentDisplay); captured here so
  // they round-trip. `flex` shorthand is listed for customStyles-exclusion only.
  'flex',
  'flex-grow',
  'flex-shrink',
  'flex-basis',
  'align-self',
  // Typography
  'font-family',
  'color',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
  'text-align',
  // Spacing — shorthand (for customStyles exclusion + whole-side authoring) AND
  // the 8 longhands the box-model widget actually reads/writes.
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  // Size
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  // Appearance
  'background-color',
  'border-radius',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-left-radius',
  'border-bottom-right-radius',
  'border-width',
  'border-style',
  'border-color',
  'box-shadow',
  'opacity',
  // a shadow and a blur by hand (sections/effects.jsx), a polygon's sides (kinds/shape.jsx)
  'text-shadow',
  'filter',
  'clip-path',
  // feature-element-editing-robustness Stage B — promotes DDR-104 §3's OUT-list
  // into curated rows (superseded by the Stage-G DDR). Adding them here captures
  // their authored/computed values for the new panel controls AND moves them out
  // of the Advanced "customStyles" hatch (a canvas that carried one as a raw
  // custom prop now surfaces it in its curated row instead).
  // Position + stacking
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'z-index',
  // Transform
  'transform',
  'transform-origin',
  // Typography (extra)
  'font-style',
  'text-transform',
  'text-decoration',
  'white-space',
  // Overflow
  'overflow',
  // P8 c10 (14 ed-pen) — a Pen path / line draws a stroke: the Stroke row and its Ends row read these
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  // Media framing
  'object-fit',
  'aspect-ratio',
  'object-position',
] as const;

// Phase 12.3 — HTML attributes the custom-attribute hatch may have written, so a
// just-added `data-*`/`aria-*`/`role`/`title` round-trips back into a panel row.
// Excludes the structural ones the panel manages elsewhere (style, class,
// data-cd-id pipeline anchor, the data-dc-* canvas chrome markers).
const ATTR_SKIP = /^(style|class|data-cd-id|data-dc-|data-dcid$)/;

export function styleMapsFor(el: Element | null): {
  authored: Record<string, string>;
  computed: Record<string, string>;
  customStyles: Record<string, string>;
  attrs: Record<string, string>;
  declared?: Record<string, string>;
  parentDisplay?: string;
  parentFlexDirection?: string;
  /** the parent's `align-items`: does it stretch this object across? */
  parentAlign?: string;
} {
  if (!el || typeof window === 'undefined' || !window.getComputedStyle) {
    return { authored: {}, computed: {}, customStyles: {}, attrs: {} };
  }
  try {
    const inline = (el as HTMLElement).style;
    const cs = window.getComputedStyle(el as HTMLElement);
    const authored: Record<string, string> = {};
    const computed: Record<string, string> = {};
    const knob = new Set<string>(KNOB_PROPS as readonly string[]);
    // Curated knob props: authored value (knob pre-fill) + computed (placeholder).
    for (const p of KNOB_PROPS) {
      const a = inline.getPropertyValue(p);
      if (a) authored[p] = a.trim();
      const c = cs.getPropertyValue(p);
      if (c) computed[p] = c.trim();
    }
    // Every OTHER authored inline property → customStyles, so the panel can show
    // a custom CSS property the user added that no curated row covers. EXCLUDE
    // the panel-managed FAMILIES wholesale: setting `border`/`border-radius` (or
    // their 3-way shorthands) makes the CSSOM expand them to the per-side
    // longhands — `border-top-width`, `border-left-color`, … — which the panel
    // controls but can't enumerate in the knob set. Without the family guard they
    // leak into "custom CSS properties" (the same class of bug fixed for spacing).
    const MANAGED_FAMILY = /^(margin|padding|border|outline)(-|$)/;
    const customStyles: Record<string, string> = {};
    for (let i = 0; i < inline.length; i++) {
      const p = inline.item(i);
      if (!p || knob.has(p) || MANAGED_FAMILY.test(p)) continue;
      const v = inline.getPropertyValue(p);
      if (v) customStyles[p] = v.trim();
    }
    // Custom HTML attributes (the escape-hatch surface).
    const attrs: Record<string, string> = {};
    for (const a of Array.from((el as HTMLElement).attributes)) {
      if (ATTR_SKIP.test(a.name)) continue;
      attrs[a.name] = a.value;
    }
    // S2.14 — a Pen path says how many points it has ("Pen · 4 points"): computed from its `d`, never stored.
    if (el.tagName.toLowerCase() === 'svg' && el.getAttribute('data-shape') === 'path') {
      const d = el.querySelector('path')?.getAttribute('d');
      if (d) {
        try {
          attrs['data-dc-pen-points'] = String(pointCount(parsePathD(d)));
        } catch {
          /* arcs: no count */
        }
      }
      // 14 ed-pen — the point being edited (the Point card): set by the Pen's point editing, never stored in the file
      const point = penPointAttr(getPenPoint(el));
      if (point) attrs['data-dc-pen-point'] = point;
    }
    // Dogfood follow-up (print artboards) — ATTR_SKIP deliberately hides the
    // engine's own `data-dc-*` plumbing from the generic "custom HTML
    // attributes" panel, but for a whole-ARTBOARD selection those attributes
    // ARE the payload: DCArtboard's readBackAttrs (canvas-lib.tsx) stamps
    // data-dc-kind / data-dc-print / data-dc-fixed / data-dc-bg / … on the
    // <article> precisely so the Inspector's ArtboardKnobs can pre-fill its
    // Kind picker, paper preset, Hug/Fixed toggle, and Style fields. With
    // the blanket skip, every one of those readbacks silently fell back to
    // its default ('digital', screen presets, Hug, empty Bg) no matter what
    // the artboard actually was — the root cause of the "Kind shows Digital
    // on a print artboard" family of bugs. Allow data-dc-* through for the
    // artboard element itself; ordinary elements keep the filter (their
    // panel is CssKnobs, which never reads these).
    if ((el as HTMLElement).hasAttribute('data-dc-screen')) {
      for (const a of Array.from((el as HTMLElement).attributes)) {
        if (a.name.startsWith('data-dc-') && a.name !== 'data-dcid') {
          attrs[a.name] = a.value;
        }
      } // V2-8.5 C8 (08 ak-web-widths) — the Height row's note compares this page with its other widths.
      const longest = webLongestOf(el as HTMLElement);
      if (longest) attrs['data-dc-web-longest'] = String(longest);
    }
    // Stage M — parent's layout context (for the Fixed/Hug/Fill sizing control +
    // flex-child row gating). Read here because the shell can't reach the
    // cross-origin iframe to compute it after selection.
    const parent = (el as HTMLElement).parentElement;
    const parentDisplay = parent ? window.getComputedStyle(parent).display : '';
    const parentFlexDirection =
      parent && (parentDisplay === 'flex' || parentDisplay === 'inline-flex')
        ? window.getComputedStyle(parent).flexDirection
        : '';
    // r3 — the inline `background` shorthand as written. A browser cannot expand a `var()` shorthand into longhands
    // (a freshly drawn shape is `background: var(--bg-3, #d4d4d8)`), so `authored` has no colour for it; the Fill row
    // reads this when `authored` has none. Never a knob prop: listing it there would make the gradient patch's
    // `background: null` wipe a colour the longhand write then skips as "already present".
    const declared: Record<string, string> = {};
    const bgShorthand = inline.getPropertyValue('background').trim();
    // #168 F4: only a capped colour / var() / gradient shape is reported (the shell checks it again)
    if (declaredBackgroundOk(bgShorthand)) declared.background = bgShorthand;
    for (const p of DECLARED_LINES) {
      const v = inline.getPropertyValue(p).trim();
      if (declaredLineOk(v)) declared[p] = v;
    }
    return {
      authored,
      computed,
      customStyles,
      attrs,
      declared,
      parentDisplay,
      parentFlexDirection,
      ...(parentFlexDirection && parent
        ? { parentAlign: window.getComputedStyle(parent).alignItems }
        : {}),
    };
  } catch {
    return { authored: {}, computed: {}, customStyles: {}, attrs: {} };
  }
}

/** Has it a box to read: any HTML element, or the `<svg>` of a drawn path. */
const measured = (el: Element | null | undefined): el is Element =>
  !!el && (el instanceof HTMLElement || el.tagName.toLowerCase() === 'svg');

/** World-px box of `el` and its offset parent's client size (S2.3's Position / Size rows). */
export function worldGeometry(el: Element): {
  x: number;
  y: number;
  w: number;
  h: number;
  parentW: number;
  parentH: number;
} {
  const parent = boxParent(el);
  const at = boxPlace(el);
  const size = boxSize(el);
  return {
    x: Math.round(at.x),
    y: Math.round(at.y),
    w: Math.round(size.w),
    h: Math.round(size.h),
    parentW: Math.round(parent?.clientWidth ?? 0),
    parentH: Math.round(parent?.clientHeight ?? 0),
  };
}

const DS_TOKEN_RE = /^--[A-Za-z0-9_-]{1,128}$/;
const DS_MASTER_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/** `[data-ds-token="--accent"]` / `[data-ds-master="Button"]` for a Design system board element, else null. Only
 *  names that pass the go-to patterns (client/v2/ds/go-to.js), so nothing here can close the attribute selector. */
export function dsAnchorOf(el: Element): string | null {
  const token = el.getAttribute?.('data-ds-token');
  if (token && DS_TOKEN_RE.test(token)) return `[data-ds-token="${token}"]`;
  const master = el.getAttribute?.('data-ds-master');
  if (master && DS_MASTER_RE.test(master)) return `[data-ds-master="${master}"]`;
  return null;
}

export function hoverTargetToSelection(target: HoverTarget, file?: string): Selection {
  const el = target.el;
  const rect =
    el && (el as HTMLElement).getBoundingClientRect
      ? (el as HTMLElement).getBoundingClientRect()
      : null;
  // `cdId` is the hit element's OWN data-cd-id (deep mode); resolver never
  // climbs to an ancestor. Falls back to cssPath of the hit when no stable
  // anchor exists.
  const cdId = target.cdId;
  // P8 round 7 (13 · ds-edit-colour) — a token / component master the Design system canvas draws has no data-cd-id
  // (the board renders it), so it is named by its own attribute inside its section, and it carries NO artboard:
  // "no id + an artboard" means a whole-artboard pick everywhere (its eight handles, Delete, ⌘C), and a swatch is
  // not one. Selected, it is the swatch: the selection ring sits on it.
  const ds = !cdId && el ? dsAnchorOf(el) : null;
  // Selector resolution order:
  //   1. data-cd-id anchor — stable pipeline-stamped id (preferred). SCOPED by
  //      the hit's artboard (`[data-dc-screen=…] [data-cd-id=…]`) — a component
  //      shared across artboards carries the SAME data-cd-id in each, so an
  //      unscoped `[data-cd-id]` selector resolves (via querySelector) to the
  //      FIRST artboard's instance and the pin/select lands on the wrong board.
  //      Prefixing the artboard makes the anchor per-instance.
  //   2. data-dc-screen — chrome click promoted to whole-artboard select
  //      (T24.5 G8 multi-artboard gesture).
  //   3. cssPath of the hit — last-resort path string.
  const selector = cdId
    ? scopedCdSelector(cdId, target.artboardId)
    : ds
      ? target.artboardId
        ? `[data-dc-screen="${target.artboardId}"] ${ds}`
        : ds
      : target.artboardId
        ? `[data-dc-screen="${target.artboardId}"]`
        : cssPath(el);
  // Disambiguate repeated instances within the same artboard (list rows, a
  // reusable used twice) — the index is which `querySelectorAll(selector)`
  // match this element is. cssPath is already unique, so 0 there.
  const index = cdId && typeof document !== 'undefined' ? selectorIndex(document, selector, el) : 0;
  return {
    file: file ?? deriveFile(),
    id: cdId ?? undefined,
    selector,
    artboardId: ds ? null : target.artboardId,
    index,
    tag: el?.tagName.toLowerCase() ?? '',
    classes: realClasses(el),
    text: shortText(el, 240),
    dom_path: domPath(el),
    bounds: rect
      ? {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        }
      : null,
    // WORLD-unit size — `offsetWidth`/`offsetHeight` are the element's own local
    // pixel box, unaffected by an ancestor's `.dc-world` zoom transform (unlike
    // `bounds`, which is the SCREEN rect and lies at any zoom other than 100%).
    // The Inspector's artboard-resize fields (Stage D4 tail) need the true
    // JSX-authored width/height to pre-fill correctly regardless of zoom.
    worldW: measured(el) ? Math.round(artboardWorldW(el as HTMLElement)) : undefined,
    worldH: measured(el) ? Math.round(artboardWorldH(el as HTMLElement)) : undefined,
    // S2.3 (via S2.1) — world-px box + the offset parent's client size (Position / Size /
    // Constraints). Layout px, so zoom-independent like worldW/worldH.
    geometry: measured(el) ? worldGeometry(el) : undefined,
    html: el ? (el.outerHTML ?? '').slice(0, 4000) : '',
    // feature-photo-editor (Task 14) — flag a content-addressed artboard `<img>`
    // so the Inspector can offer the Photo tab. Only a real `assets/<sha8>.<ext>`
    // src qualifies (an external URL / SVG icon / data: URI has no sidecar).
    // `data-photo-asset` (stamped by canvas-lib's PhotoPreviewBridge the first
    // time it bakes an edit into this element) is checked FIRST — once an edit
    // is applied, the live `src` is a `data:` URL (the baked composite), which
    // no longer matches the asset regex. Without this, an already-edited photo
    // would lose its Photo tab the moment you select it (the exact regression
    // this fixes — the bridge's own direct-src-swap made the element's `src`
    // stop being a reliable asset key).
    ...(() => {
      if (el?.tagName?.toLowerCase() !== 'img') return {};
      // The canvas iframe is untrusted content (DDR-054) — an authored `<img
      // data-photo-asset="...">` is attacker-controllable, so the tag is only
      // trusted when it actually has the `assets/<sha8>.<ext>` shape (security
      // review finding: an unshaped value would ride unbounded into
      // `_active.json`/the WS broadcast via inspect.ts's `enrich()`).
      const assetRe = /assets\/[0-9a-f]{8}\.[a-z0-9]+/i;
      const tagged = (el as HTMLElement).getAttribute?.('data-photo-asset');
      if (tagged && assetRe.test(tagged))
        return { photoKind: 'artboard-img' as const, photoAsset: tagged };
      const src = (el as HTMLImageElement).getAttribute?.('src') || '';
      const m = assetRe.exec(src);
      return m ? { photoKind: 'artboard-img' as const, photoAsset: m[0] } : {};
    })(),
    ...styleMapsFor(el),
    // S2.12 — the style a text object wears and what it overrides, measured in the canvas
    ...textInfoFor(el),
    // P8 c10 (14 ed-lay-auto) — an auto-layout frame's children, for "3 frames, each Fills the width."
    ...kidsFor(el),
  };
}

/** The children of a flex frame, summarised (count, shared kind, one width sizing word); nothing for anything else. */
function kidsFor(el: Element | null): {
  kids?: KidsSummary;
  freeKids?: number;
  holdsObjects?: true;
} {
  if (!el || typeof window === 'undefined' || !window.getComputedStyle || !el.children?.length)
    return {};
  try {
    const cs = window.getComputedStyle(el as HTMLElement);
    const display = cs.display;
    // how many children are placed freely: a direction then has to take their places off first (Add auto layout)
    const placed = Array.from(el.children).filter((c) =>
      /absolute|fixed/.test(window.getComputedStyle(c).position)
    ).length;
    const holds = !!el.querySelector(':scope > [data-cd-id]');
    const free = {
      ...(placed > 0 ? { freeKids: placed } : {}),
      ...(holds ? { holdsObjects: true as const } : {}),
    };
    if (display !== 'flex' && display !== 'inline-flex') return free;
    const facts = Array.from(el.children)
      .filter((c): c is HTMLElement => c instanceof HTMLElement)
      .map((c) => {
        const inline = c.style;
        const grow = inline.getPropertyValue('flex-grow').trim();
        return {
          tag: c.tagName.toLowerCase(),
          width: inline.getPropertyValue('width').trim(),
          // a class-styled child grows by its computed flex-grow
          flexGrow: grow || window.getComputedStyle(c).flexGrow || '',
          alignSelf: inline.getPropertyValue('align-self').trim(),
        };
      });
    const kids = summarizeKids(
      { display, flexDirection: cs.flexDirection, alignItems: cs.alignItems },
      facts
    );
    return kids ? { kids, ...free } : free;
  } catch {
    return {};
  }
}

/** `textInfo` for an element that holds text or wears a style; nothing for a box. */
function textInfoFor(el: Element | null): { textInfo?: TextInfo } {
  if (!el || el.children.length > 0) return {};
  if (!(el.textContent ?? '').trim() && !el.getAttribute('class')) return {};
  const info = probeTextInfo(el);
  return info ? { textInfo: info } : {};
}

/**
 * The Selection a COMMENT anchors to for the element under a click (comment-tool click, right-click
 * "Add comment"). `hoverTargetToSelection` plus the two things an element comment needs to stay put (#151):
 *
 *   - an element with no `data-cd-id` inside an artboard gets a real path selector
 *     (`elementPathSelector`) instead of the artboard's own selector. The artboard selector resolves to the
 *     artboard, the stored tag (`span`) then disagrees with it, and the anchor could never resolve.
 *     Selection itself keeps the artboard-only selector: "no id + an artboard" means a whole-artboard
 *     pick to the halo, Delete and copy, and a comment must not change that.
 *   - the click's WORLD point, so a pin whose element is hard to find follows pan and zoom rather than
 *     drifting with the screen `bounds` of the moment it was made.
 */
export function commentSelectionFor(
  target: { el: Element | null; cdId?: string | null; artboardId?: string | null },
  clientX: number,
  clientY: number,
  file?: string
): Selection {
  const sel = hoverTargetToSelection(
    { el: target.el, cdId: target.cdId ?? null, artboardId: target.artboardId ?? null } as never,
    file
  );
  const el = target.el;
  if (el && !target.cdId && target.artboardId && !dsAnchorOf(el)) {
    const path = elementPathSelector(el, target.artboardId);
    if (path) {
      sel.selector = path;
      sel.index = 0;
    }
  }
  const world = clientToWorld(clientX, clientY);
  return world ? { ...sel, world } : sel;
}

/**
 * Build the comment-composer Selection for a right-click "Add comment"
 * (context-menu.tsx's `element` / `artboard-chrome` / `world` targets share
 * this one builder). When an element was under the cursor, delegates to
 * `hoverTargetToSelection` — the exact anchor a comment-tool CLICK on that
 * same element would produce, so a menu-driven comment and a drop-comment
 * pin resolve identically. When there wasn't (empty canvas background, or an
 * artboard's chrome/border rather than its body), returns a FLOATING
 * selection pinned to the click point — the same shape
 * canvas-comment-mount.tsx's `dropComment` uses for its own no-target
 * fallback (issue-90).
 */
export function buildComposeSelection(
  target: { el: Element | null; cdId?: string | null; artboardId?: string | null },
  clientX: number,
  clientY: number,
  file?: string
): Selection {
  if (target.el) return commentSelectionFor(target, clientX, clientY, file);
  const world = clientToWorld(clientX, clientY);
  return {
    file: file ?? deriveFile(),
    selector: '',
    artboardId: target.artboardId ?? null,
    index: 0,
    tag: '',
    classes: '',
    text: '',
    dom_path: [],
    bounds: { x: clientX - 12, y: clientY - 12, w: 24, h: 24 },
    html: '',
    ...(world ? { world } : {}),
  };
}

/**
 * Open the in-place comment composer for `selection`, anchored at
 * `(clientX, clientY)`. The single choke point for the two-part signal every
 * "add a comment here" affordance must send: `cm:open-composer` is what
 * ACTUALLY opens the composer (`comments-overlay.tsx`'s own listener); the
 * `comment-compose` postMessage is a secondary mirror so the parent shell's
 * StatusBar/sidebar reflect the target too. A caller that only sends the
 * second half opens nothing — canvas-shell.tsx's context-menu "Add comment"
 * did exactly that until issue-90.
 */
export function openCommentComposer(selection: Selection, clientX: number, clientY: number): void {
  if (typeof document !== 'undefined') {
    try {
      document.dispatchEvent(
        new CustomEvent('cm:open-composer', { detail: { selection, clientX, clientY } })
      );
    } catch {
      /* CustomEvent unsupported — fall through */
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.parent.postMessage({ dgn: 'comment-compose', selection }, '*');
    } catch {
      /* parent detached */
    }
  }
}

/** The design surface of an artboard frame: its body, the box the name tag and the resize handles measure. */
function artboardBody(el: HTMLElement): HTMLElement | null {
  if (!el.hasAttribute('data-dc-screen')) return null;
  const body = Array.from(el.children).find((c) => c.classList.contains('dc-artboard-body')) as
    | HTMLElement
    | undefined;
  return body && body.offsetWidth ? body : null;
}

/**
 * World-unit width of a selected element. An artboard reads its design surface (S2.22 G1: the declared 1440,
 * not the frame with its border), so the Preset row matches and a write-back never grows the board.
 */
export function artboardWorldW(el: HTMLElement): number {
  return artboardBody(el)?.offsetWidth ?? boxSize(el).w;
}

/**
 * V2-8.5 C8 (08 ak-web-widths: "2185 now — the longest of the three.") — how many web pages stand in this one's
 * section when it is the TALLEST of them, else null. The same page at 1440 / 834 / 390 sits side by side in one
 * section, each at its own width and each fitting its content; a board that is fixed, or a section whose web boards
 * share a width (separate pages, not widths of one), has nothing to compare. Read at selection time, so it never goes
 * stale when a sibling grows.
 */
export function webLongestOf(el: HTMLElement): number | null {
  const isWeb = (b: Element) =>
    b.getAttribute('data-dc-kind') === 'web' && b.getAttribute('data-dc-fixed') !== 'true';
  if (!el.hasAttribute('data-dc-screen') || !isWeb(el)) return null;
  const scope = el.closest('[data-dc-section]') ?? el.ownerDocument;
  const pages = Array.from(scope.querySelectorAll('[data-dc-screen]')).filter(
    isWeb
  ) as HTMLElement[];
  if (pages.length < 2 || !pages.includes(el)) return null;
  const widths = new Set(pages.map((b) => Math.round(artboardWorldW(b))));
  if (widths.size !== pages.length) return null;
  const mine = artboardWorldH(el);
  return pages.every((b) => b === el || artboardWorldH(b) < mine) ? pages.length : null;
}

/**
 * World-unit height of a selected element. A FIXED artboard's frame is its
 * label strip + the declared body (V2-2.8 "fixed artboard loses 24 px"), so the
 * label is taken back out: the Inspector's Height field keeps showing the
 * number it always showed, never the label on top of it.
 */
export function artboardWorldH(el: HTMLElement): number {
  const body = artboardBody(el);
  if (body) return body.offsetHeight;
  if (el.getAttribute('data-dc-fixed') !== 'true' || !el.hasAttribute('data-dc-screen')) {
    return boxSize(el).h;
  }
  const label = Array.from(el.children).find((c) => c.classList.contains('dc-artboard-label')) as
    | HTMLElement
    | undefined;
  return el.offsetHeight - (label ? label.offsetHeight : 0);
}
