/**
 * @file       use-selection-set.tsx — Phase 4.1 multi-selection store
 * @scope      apps/studio/use-selection-set.tsx
 * @purpose    Multi-element selection state for canvas-shell. The canvas
 *             input router calls `replace()` / `add()` / `clear()`;
 *             the provider debounces and posts up to the dev-server shell
 *             through the existing `__design_selected` window.parent channel
 *             so `_active.json` reflects the current selection set.
 *
 * Schema migration. `_active.json#selected` historically holds
 *     selected: SelectedElement | null
 * Phase 4.1 widens to
 *     selected: SelectedElement | SelectedElement[] | null
 * Writer: emits a single object when N === 1 (back-compat with downstream
 * tools that still read the legacy shape — `/design:edit`, handoff). Emits an
 * array when N > 1. Reader (this hook on rehydrate) accepts all three.
 */

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

// ─────────────────────────────────────────────────────────────────────────────
// Types

/**
 * Minimal Selection shape that travels through the parent postMessage channel.
 * Mirrors `SelectedElement` from inspect.ts but the canvas router computes it
 * client-side and the inspector overlay's enrichment fields (html excerpt,
 * dom_path, classes...) are filled in by the router right before the message
 * is posted.
 */
export interface Selection {
  /** Canvas file path — designRel-prefixed (e.g. `.design/ui/Foo.tsx`). */
  file?: string;
  /** Stable `data-cd-id` anchor when present. v2-grade only. */
  id?: string;
  /** CSS-selector fallback path (always present). */
  selector: string;
  /** Artboard host (`data-dc-screen`) — for scoping multi-edits in future. */
  artboardId?: string | null;
  /**
   * Occurrence index of this element among `querySelectorAll(selector)`.
   * data-cd-id is stamped per SOURCE element, so a component rendered N times
   * (a list row, or a reusable used twice) yields N DOM nodes with the SAME
   * id+artboard selector. The index disambiguates which instance — resolvers
   * use `querySelectorAll(selector)[index]`. Absent/0 → first match.
   */
  index?: number;
  /** Snapshot fields filled by the router from `resolveHoverTarget`. */
  tag?: string;
  classes?: string;
  text?: string;
  dom_path?: string[];
  bounds?: { x: number; y: number; w: number; h: number } | null;
  /** Stage D4 tail — WORLD-unit size (`offsetWidth`/`offsetHeight`, unaffected by
   *  the `.dc-world` zoom transform, unlike `bounds` which is the SCREEN rect).
   *  The Inspector's artboard-resize fields need the true JSX-authored size to
   *  pre-fill correctly regardless of zoom. */
  worldW?: number;
  worldH?: number;
  /**
   * S2.3 (via S2.1) — the element's box in WORLD px for the Position / Size / Constraints rows:
   * offsetLeft/Top/Width/Height (untransformed by the `.dc-world` zoom) and the offset parent's
   * client size (what a constraint is measured against). Absent for a non-HTML element.
   */
  geometry?: { x: number; y: number; w: number; h: number; parentW: number; parentH: number };
  /** P8 c10 (14 ed-lay-auto) — an auto-layout frame's children: how many, of what kind, how wide ("3 frames, each Fills the width."). */
  kids?: import('./editing/kids-summary.ts').KidsSummary;
  /** How many children of a frame are placed freely (absent = none): what decides that Direction adds an auto layout. */
  freeKids?: number;
  /** The element holds objects (stamped children): Free then has places to write down. */
  holdsObjects?: true;
  /** S2.12 — the style a text object wears, what that style computes to, what the object overrides. */
  textInfo?: import('./edit-ops/text-style.ts').TextInfo;
  html?: string;
  /** Comment drops only — the annotation the click landed on, and the click's
   *  world point (comment-anchor.ts). */
  annotationId?: string;
  world?: { x: number; y: number };
  /** Phase 12.2 — authored inline-style values (knob pre-fill) + resolved computed (placeholder hint). */
  authored?: Record<string, string>;
  computed?: Record<string, string>;
  /** Phase 12.3 — authored inline-style props OUTSIDE the curated knob set, so the
   *  panel can surface a custom CSS property the user added (e.g. `letter-spacing`). */
  customStyles?: Record<string, string>;
  /** r3 — the inline `background` shorthand as written (a `var()` one has no longhands in `authored`). */
  declared?: Record<string, string>;
  /** Phase 12.3 — custom HTML attributes on the element (data-, aria-, role, title…),
   *  so the panel reflects a custom attribute the user added via the escape hatch. */
  attrs?: Record<string, string>;
  /** Stage M — the PARENT element's resolved `display` + `flex-direction`, captured
   *  at selection time (the shell can't reach the cross-origin iframe to read them
   *  later). Drives the Fixed/Hug/Fill sizing control: "Fill" is `flex-grow:1` on a
   *  flex child's MAIN axis, `align-self:stretch` on its cross axis, else `100%`. Also
   *  gates the flex-child (align-self / flex-grow…) rows so they don't show on a
   *  block child. Absent for a detached node / no parent. */
  parentDisplay?: string;
  parentFlexDirection?: string;
  /** the flex parent's `align-items` (dom-selection.ts) */
  parentAlign?: string;
  /** feature-photo-editor (Task 14) — set at selection resolution when the hit is
   *  a content-addressed photo. `artboard-img` = an `<img src="assets/<sha8>.<ext>">`
   *  authored in artboard TSX; `annotation-image` is threaded separately (the
   *  annotation model has no data-cd-id, so it never rides this DOM-selection
   *  path — see app.jsx's `edit-annotation-photo-request` handler). Absent for a
   *  non-photo element or an `<img>` whose src isn't content-addressed. */
  photoKind?: 'artboard-img' | 'annotation-image';
  /** The resolved `assets/<sha8>.<ext>` source, when `photoKind` is set — the key
   *  the Photo tab passes to `/_api/photo-edit`. */
  photoAsset?: string;
}

/** feature-photo-editor — pull the content-addressed `assets/<sha8>.<ext>` out of
 *  an image src (relative, absolute, or embedded in an outerHTML excerpt). Returns
 *  null for a non-content-addressed src (external URL, SVG icon, data: URI) — those
 *  aren't editable by the sidecar-keyed photo pipeline. Exported so both the
 *  selection resolver and the Inspector's fallback derivation share one regex. */
export function photoAssetFromString(s: string | null | undefined): string | null {
  if (!s) return null;
  const m = /assets\/[0-9a-f]{8}\.[a-z0-9]+/i.exec(s);
  return m ? m[0] : null;
}

interface SelectionSetValue {
  selected: Selection[];
  replace: (s: Selection | Selection[]) => void;
  add: (s: Selection | Selection[]) => void;
  remove: (s: Selection) => void;
  toggle: (s: Selection) => void;
  clear: () => void;
  /**
   * The shell putting ITS selection back (`select-by-id`: the post-reload restore ladder, the halo / artboard
   * resync, a place that selects what it made). Yields — returns false, changes nothing — when it would undo a
   * local pick the shell has not heard yet (see RESTORE_YIELD_MS). True when applied.
   */
  replaceFromShell: (s: Selection | Selection[]) => boolean;
  addFromShell: (s: Selection | Selection[]) => boolean;
  /** The selection as of the last change — `selected` lags a render (read it in a store listener). */
  peek: () => Selection[];
  /**
   * 2.0.7 (decision `v2-207-pages-stale-selection`) — keep only what `keep` passes (Pages turned away from the
   * artboard the rest was on). Not a pick: a pick from the shell right after still lands; only a replay of exactly
   * what was dropped (a restore rung queued before the shell heard) yields, for RESTORE_YIELD_MS.
   */
  drop: (keep: (s: Selection) => boolean) => void;
}

const SelectionSetContext = createContext<SelectionSetValue | null>(null);

let livePeek: (() => Selection[]) | null = null;
/** What is selected on this canvas right now, for code that runs ABOVE the provider: the camera is DesignCanvas's own
 *  hook, and the provider is mounted inside it, so its context read there is always empty. */
export function liveSelection(): Selection[] {
  return livePeek?.() ?? [];
}

// ─────────────────────────────────────────────────────────────────────────────
// Identity. Prefer `id` (data-cd-id stable anchor); fall back to selector.

function selectionKey(s: Selection): string {
  return s.id ? `id:${s.id}` : `sel:${s.selector}`;
}

function dedupe(list: Selection[]): Selection[] {
  const out: Selection[] = [];
  const seen = new Set<string>();
  for (const s of list) {
    const k = selectionKey(s);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider

const POST_DEBOUNCE_MS = 50; // mirrors canvas-lib's SETTLE/PUBLISH cadence

/**
 * r2-first-canvas-inspector — how long a local pick outranks a selection the shell sends back. A pick reaches the
 * shell only after the 50 ms debounce, a postMessage and the shell's render; until then every restore rung
 * (selection-scope.js, rungs 250…5000 ms after a reload) still carries the OLD selection, and applying it replaced
 * the fresh pick and cancelled its post — the shell never heard it (a ⌘-click on an element right after picking its
 * artboard left the artboard selected and no Inspector). Far below any deliberate follow-up: a later rung, or a
 * Layers click, still lands.
 */
export const RESTORE_YIELD_MS = 500;

const sameKeys = (a: Selection[], b: Selection[]): boolean =>
  a.length === b.length && a.every((x, i) => selectionKey(x) === selectionKey(b[i] as Selection));

/** A selection the shell sends would change a local pick made `RESTORE_YIELD_MS` ago or less → the pick wins. */
export function yieldsToLocalPick(
  localAt: number,
  current: Selection[],
  next: Selection[],
  now = Date.now()
): boolean {
  return now - localAt < RESTORE_YIELD_MS && !sameKeys(next, current);
}

/**
 * 2.0.7 — a selection the shell sends that only brings back what a page turn just dropped (every item was among the
 * dropped, `RESTORE_YIELD_MS` ago or less) is a restore rung queued before the shell heard → it yields. Anything
 * else — a Layers pick of another layer, of the artboard itself — lands at once.
 */
export function replaysDroppedSelection(
  dropped: { at: number; sel: Selection[] },
  incoming: Selection[],
  now = Date.now()
): boolean {
  if (now - dropped.at >= RESTORE_YIELD_MS || incoming.length === 0) return false;
  const gone = new Set(dropped.sel.map(selectionKey));
  return incoming.every((s) => gone.has(selectionKey(s)));
}

/**
 * S2.1 (S2-edit-ops.md §7) — `editing/selection.tsx` adds `refs` / `crumbs` / `kind` to every
 * `select-set` post. A registry (not an import) so this leaf provider never imports the editing
 * layer; absent = the v1 payload.
 */
type SelectionDescriber = (next: Selection[]) => Record<string, unknown> | null;
let selectionDescriber: SelectionDescriber | null = null;
export function setSelectionDescriber(fn: SelectionDescriber | null): void {
  selectionDescriber = fn;
}
function describeForShell(next: Selection[]): Record<string, unknown> | null {
  if (!selectionDescriber || next.length === 0) return null;
  try {
    return selectionDescriber(next);
  } catch {
    return null; // a describer fault never costs the selection itself
  }
}

export function SelectionSetProvider({
  children,
  /** Override the postMessage destination (used in tests). */
  postTarget,
}: {
  children: ReactNode;
  postTarget?: { postMessage: (msg: unknown, targetOrigin: string) => void } | null;
}) {
  const [selected, setSelected] = useState<Selection[]>([]);
  // the selection as of the last change (state lags a render) and when the canvas itself last changed it
  const currentRef = useRef<Selection[]>([]);
  const localAtRef = useRef(Number.NEGATIVE_INFINITY);
  // what `drop` took away last, and when (a replay of it inside the yield window is a stale restore)
  const droppedRef = useRef<{ at: number; sel: Selection[] }>({
    at: Number.NEGATIVE_INFINITY,
    sel: [],
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPostRef = useRef<(() => void) | null>(null);

  const post = useCallback(
    (next: Selection[]) => {
      if (timerRef.current) clearTimeout(timerRef.current);
      pendingPostRef.current = () => {
        timerRef.current = null;
        pendingPostRef.current = null;
        const target = postTarget ?? (typeof window !== 'undefined' ? window.parent : null);
        if (!target) return;
        // Wire shape: single object for N=1 (back-compat), array for N>1, null for empty.
        const payload: Selection | Selection[] | null =
          next.length === 0 ? null : next.length === 1 ? (next[0] ?? null) : next;
        try {
          target.postMessage(
            { dgn: 'select-set', selection: payload, ...describeForShell(next) },
            '*'
          );
        } catch {
          /* iframe likely cross-origin or detached */
        }
      };
      timerRef.current = setTimeout(() => pendingPostRef.current?.(), POST_DEBOUNCE_MS);
    },
    [postTarget]
  );

  // Soft HMR replaces this provider too. Deliver the last local selection
  // before the replacement's loaded handshake, so the shell can reselect it.
  // Cancelling silently loses a click made inside the 50 ms debounce window.
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      pendingPostRef.current?.();
    },
    []
  );

  const apply = useCallback(
    (next: Selection[]) => {
      currentRef.current = next;
      setSelected(next);
      post(next);
    },
    [post]
  );

  const replace = useCallback(
    (s: Selection | Selection[]) => {
      localAtRef.current = Date.now();
      apply(dedupe(Array.isArray(s) ? s : [s]));
    },
    [apply]
  );

  const replaysDropped = useCallback(
    (incoming: Selection[]) => replaysDroppedSelection(droppedRef.current, incoming),
    []
  );

  const replaceFromShell = useCallback(
    (s: Selection | Selection[]) => {
      const next = dedupe(Array.isArray(s) ? s : [s]);
      if (yieldsToLocalPick(localAtRef.current, currentRef.current, next)) return false;
      if (replaysDropped(next)) return false;
      apply(next);
      return true;
    },
    [apply, replaysDropped]
  );

  const addFromShell = useCallback(
    (s: Selection | Selection[]) => {
      const incoming = Array.isArray(s) ? s : [s];
      const next = dedupe([...currentRef.current, ...incoming]);
      if (yieldsToLocalPick(localAtRef.current, currentRef.current, next)) return false;
      if (replaysDropped(incoming)) return false;
      apply(next);
      return true;
    },
    [apply, replaysDropped]
  );

  const peek = useCallback(() => currentRef.current, []);
  useEffect(() => {
    livePeek = peek;
    return () => {
      if (livePeek === peek) livePeek = null;
    };
  }, [peek]);

  const drop = useCallback(
    (keep: (s: Selection) => boolean) => {
      const cur = currentRef.current;
      const next = cur.filter(keep);
      if (next.length === cur.length) return;
      droppedRef.current = { at: Date.now(), sel: cur.filter((s) => !keep(s)) };
      apply(next);
    },
    [apply]
  );

  const add = useCallback(
    (s: Selection | Selection[]) => {
      const incoming = Array.isArray(s) ? s : [s];
      localAtRef.current = Date.now();
      setSelected((prev) => {
        const next = dedupe([...prev, ...incoming]);
        currentRef.current = next;
        post(next);
        return next;
      });
    },
    [post]
  );

  const remove = useCallback(
    (s: Selection) => {
      const k = selectionKey(s);
      localAtRef.current = Date.now();
      setSelected((prev) => {
        const next = prev.filter((x) => selectionKey(x) !== k);
        currentRef.current = next;
        post(next);
        return next;
      });
    },
    [post]
  );

  const toggle = useCallback(
    (s: Selection) => {
      const k = selectionKey(s);
      localAtRef.current = Date.now();
      setSelected((prev) => {
        const next = prev.some((x) => selectionKey(x) === k)
          ? prev.filter((x) => selectionKey(x) !== k)
          : [...prev, s];
        currentRef.current = next;
        post(next);
        return next;
      });
    },
    [post]
  );

  const clear = useCallback(() => {
    localAtRef.current = Date.now();
    apply([]);
  }, [apply]);

  const value = useMemo<SelectionSetValue>(
    () => ({
      selected,
      replace,
      add,
      remove,
      toggle,
      clear,
      replaceFromShell,
      addFromShell,
      peek,
      drop,
    }),
    [selected, replace, add, remove, toggle, clear, replaceFromShell, addFromShell, peek, drop]
  );

  return <SelectionSetContext.Provider value={value}>{children}</SelectionSetContext.Provider>;
}

/**
 * Mount a `SelectionSetProvider` only when none exists above us. The shell-
 * owned comment mount layer provides one so both the lite comment router and
 * `CanvasShell` share a single selection set. Hook called unconditionally;
 * only the returned tree branches (hook rules).
 */
export function MaybeSelectionSetProvider({ children }: { children: ReactNode }) {
  const outer = useContext(SelectionSetContext);
  if (outer) return <>{children}</>;
  return <SelectionSetProvider>{children}</SelectionSetProvider>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Hooks

export function useSelectionSet(): SelectionSetValue {
  const ctx = useContext(SelectionSetContext);
  if (!ctx) {
    throw new Error('useSelectionSet must be used inside <SelectionSetProvider>');
  }
  return ctx;
}

export function useSelectionSetOptional(): SelectionSetValue | null {
  return useContext(SelectionSetContext);
}

// ─────────────────────────────────────────────────────────────────────────────
// Wire-shape helpers — exported for tests and inspect.ts back-compat reader.

/** Convert any inbound shape to an array. */
export function normalizeSelectedRead(
  raw: Selection | Selection[] | null | undefined
): Selection[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) return dedupe(raw);
  return [raw];
}

/** Convert internal array back to the wire shape (writer). */
export function denormalizeSelectedWrite(list: Selection[]): Selection | Selection[] | null {
  if (list.length === 0) return null;
  if (list.length === 1) return list[0] ?? null;
  return list;
}
