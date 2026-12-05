/**
 * SPECIMEN — components-toast-menu · maude-v2
 *
 * DEMONSTRATES: (1) THE MENU as shipped — the project menu `.sh-pm` under the project pill:
 *   252 wide (a submenu 272), --bg-2, --radius-lg, 4 px padding, --shadow-lg + the 0.5 px island
 *   edge, no blur · rows `.sh-pm-row` 28 px on --radius-md, --type-sm, a 16 px column for the tick,
 *   the label, then a key cap or a › · hover / open = --accent-muted · separator 1 px
 *   --border-subtle, inset 8 px · Diagnostics rows say their state in a word with a dot.
 *   Keyboard: ↑ ↓ move, Home / End, → opens a submenu, ← or esc steps back.
 *   (2) The other shipped menus and how each differs from it. (3) THE TOAST — the sonner pill
 *   `.maude-notice` from notifications.tsx: min 40 px high, --bg-2, --radius-lg, --shadow-md + the
 *   island edge, --type-sm, a 16 px glyph coloured by kind, one inline action in --accent-text, a ×
 *   that shows on hover or focus. (4) The canvas context menu `.dc-context-menu`.
 * COMPOSITION: the open menu over a slice of the app, every submenu live · the list of shipped
 *   menus · the toast kinds on a stage above the toolbar, then each variant · the context menu.
 * COPY VOICE: the app's own labels and key order (⌥⇧⌘); status in words ("Up to date").
 * NOTES: a toast sits bottom-centre above the canvas toolbar; it moves to top-centre when the
 *   caller says so, when the video timeline is in the dock, or while a toolbar popover is open.
 *   It stays 5 s, or 10 s with an action or for error / warning / undo. Max width 640.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import "./_layout.css";
import "./components-toast-menu.css";
import { Mark, SpecimenHeader } from "./_specimen-controls";

/* ─── Icons — copied verbatim from iconography.tsx GLYPHS (16 grid, 1.5 rounded stroke) ── */
const G: Record<string, ReactNode> = {
  submenu: <path d="M6 4.5l3.5 3.5L6 11.5" />,
  chevron: <path d="M5 6.5l3 3 3-3" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  home: <path d="M2.5 7.25L8 2.75l5.5 4.5v5.25a1 1 0 0 1-1 1h-2.75V10h-3.5v3.5H3.5a1 1 0 0 1-1-1z" />,
  history: <path d="M2.75 8A5.25 5.25 0 1 0 4.3 4.3M4.3 1.8v2.5h2.5M8 5.25V8l2 1.5" />,
  share: (<><path d="M8 9.5v-7M5.25 5.25L8 2.5l2.75 2.75" /><path d="M5 7.5h-.5A1.5 1.5 0 0 0 3 9v3a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 13 12V9a1.5 1.5 0 0 0-1.5-1.5H11" /></>),
  export: (<><path d="M8 2.5V10M5.25 7.25L8 10l2.75-2.75" /><path d="M2.75 10.5V12a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5v-1.5" /></>),
  file: (<><path d="M4 2.5h5.25l2.75 2.75v8.25H4z" /><path d="M9 2.5v3h3" /></>),
  edit: (<><path d="M9.5 3.5l2 2L6 11l-2.75.75L4 9z" /><path d="M3 13.5h10" /></>),
  view: (<><path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z" /><circle cx="8" cy="8" r="1.75" /></>),
  help: (<><circle cx="8" cy="8" r="5.75" /><path d="M6.4 6.4a1.7 1.7 0 0 1 3.2.6c0 1.2-1.6 1.4-1.6 2.5M8 11.4h.01" /></>),
  pulse: <path d="M1.75 8.5h2.5l1.5-4 2.5 7.5 1.75-5.5 1 2h3.25" />,
  settings: (<><path d="M2.5 5h4.5M10 5h3.5M2.5 11h1.5M7 11h6.5" /><circle cx="8.5" cy="5" r="1.5" /><circle cx="5.5" cy="11" r="1.5" /></>),
  "panel-right": (<><rect x="2" y="3" width="12" height="10" rx="2.5" /><path d="M10 3v10" /></>),
  done: (<><circle cx="8" cy="8" r="5.75" /><path d="M5.5 8.25l1.75 1.75 3.25-3.75" /></>),
  problem: (<><path d="M8 2.75l5.75 10H2.25z" /><path d="M8 6.75v2.5M8 11h.01" /></>),
  select: <path d="M3.5 2.5l9 4.5-4 1.3-1.5 4.2z" />,
  hand: <path d="M5.5 9V4.5a1 1 0 0 1 2 0V8M7.5 7.5V3.5a1 1 0 0 1 2 0V8M9.5 8V4.5a1 1 0 0 1 2 0v5c0 2.5-1.7 4-4 4h-.6c-1.3 0-2.3-.6-3-1.6L2.4 9.3a1 1 0 0 1 1.6-1.2l1.5 1.7" />,
  frame: <path d="M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" />,
  shape: (<><rect x="2.5" y="2.5" width="7" height="7" rx="1.5" /><circle cx="10.25" cy="10.25" r="3.5" /></>),
  pen: (<><path d="M10.25 3.25l2.5 2.5L6 12.5l-3.25.75.75-3.25z" /><path d="M8.75 4.75l2.5 2.5" /></>),
  text: <path d="M3.5 4.5V3h9v1.5M8 3v10M6.25 13h3.5" />,
  sticky: (<><path d="M4 2.5h8A1.5 1.5 0 0 1 13.5 4v5L9 13.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5z" /><path d="M13.5 9h-3A1.5 1.5 0 0 0 9 10.5v3" /></>),
  comment: <path d="M5 2.5h6A2.5 2.5 0 0 1 13.5 5v8.5H5A2.5 2.5 0 0 1 2.5 11V5A2.5 2.5 0 0 1 5 2.5z" />,
  image: (<><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.5" r="1.25" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></>),
  component: (<><path d="M8 1.75l2.25 2.25L8 6.25 5.75 4z" /><path d="M8 9.75l2.25 2.25L8 14.25 5.75 12z" /><path d="M4 5.75l2.25 2.25L4 10.25 1.75 8z" /><path d="M12 5.75l2.25 2.25L12 10.25 9.75 8z" /></>),
  reload: <path d="M3 7.25a5 5 0 0 1 8.6-3L13 5.5M13 2.5v3h-3" />,
  trash: (<><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" /></>),
  x: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
};
function Ic({ id, size = 16 }: { id: string; size?: number }) {
  return (
    <svg className="tm-ic" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {G[id]}
    </svg>
  );
}

/** Edit toolbar order, left → right. */
const TOOLBAR = ["select", "hand", "frame", "shape", "pen", "text", "image", "component"];

/* ─── Menu keyboard model (WAI-ARIA menu) ──────────────────────────────────── */
function ownItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"],[role="menuitemcheckbox"]')).filter(
    (el) => el.closest('[role="menu"]') === menu,
  );
}
function focusFirst(menu: HTMLElement | null) {
  if (menu) ownItems(menu)[0]?.focus();
}
type MenuKeys = { onClose?: () => void; onBack?: () => void; onOpenSub?: (row: HTMLElement) => void };
/** ↑ ↓ move (wrapping) · Home / End · → opens a submenu · ← / esc step back · esc on the top level closes. */
function menuKeyDown(e: KeyboardEvent<HTMLElement>, k: MenuKeys) {
  const items = ownItems(e.currentTarget);
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length].focus(); };
  if (e.key === "ArrowDown") go(i + 1);
  else if (e.key === "ArrowUp") go(i < 0 ? items.length - 1 : i - 1);
  else if (e.key === "Home") go(0);
  else if (e.key === "End") go(items.length - 1);
  else if (e.key === "ArrowRight" && i >= 0 && items[i].getAttribute("aria-haspopup") === "menu" && k.onOpenSub) { e.preventDefault(); k.onOpenSub(items[i]); }
  else if (e.key === "ArrowLeft" && k.onBack) { e.preventDefault(); k.onBack(); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); (k.onBack ?? k.onClose)?.(); }
}

/* ─── Menu model — CONTRACT §1, exactly ────────────────────────────────────── */
type Tone = "ok" | "warn" | "error";
type Entry =
  | { sep: true }
  | { fold: string; items: Entry[] }
  | { group: string; items: Entry[] }
  | { label: string; keys?: string; check?: boolean; isNew?: boolean; status?: { tone: Tone; word: string }; mono?: string; danger?: boolean };

const SEP: Entry = { sep: true };

const SUBMENUS: Record<string, Entry[]> = {
  File: [
    { label: "New canvas", keys: "⌘N" },
    { fold: "New artboard", items: [{ label: "Desktop" }, { label: "Laptop" }, { label: "Tablet" }, { label: "Mobile" }, { label: "A4" }, { label: "Letter" }, { label: "Video" }] },
    { label: "New project…", keys: "⇧⌘N" }, { label: "Open project…", keys: "⌘O" }, SEP,
    { label: "Duplicate canvas" }, { label: "Rename canvas" }, { label: "Move to…" }, SEP,
    { label: "Import from Figma…" }, { label: "Import a brand…" }, { label: "Assemble clips into a video" }, SEP,
    { label: "Export…", keys: "⇧⌘E" }, { label: "Handoff to production", keys: "⇧⌘H" }, { label: "Close canvas" },
  ],
  Edit: [
    { label: "Undo", keys: "⌘Z" }, { label: "Redo", keys: "⇧⌘Z" }, SEP,
    { label: "Cut", keys: "⌘X" }, { label: "Copy", keys: "⌘C" }, { label: "Paste", keys: "⌘V" }, SEP,
    { label: "Select all", keys: "⌘A" }, { label: "Deselect all", keys: "esc" }, { label: "Select all annotations", keys: "⇧⌘A" },
  ],
  View: [
    { label: "Hide panels", keys: "⌘\\" }, { label: "Comments", keys: "⇧⌘M" }, { label: "Annotations", keys: "⇧P", check: true }, { label: "Presentation mode" }, SEP,
    { label: "Zoom in", keys: "⌘+" }, { label: "Zoom out", keys: "⌘−" }, { label: "Zoom to fit", keys: "⌘0" }, { label: "Actual size", keys: "⌘1" }, SEP,
    { fold: "Advanced", items: [
      { label: "Layers as a panel" }, { label: "Inspector", keys: "⇧⌘I" }, { label: "Open inspector on select", check: true }, { label: "Timeline", keys: "⇧⌘T" },
      { label: "Minimap" }, { label: "Zoom controls" }, { label: "Print guides" }, { label: "Hidden files" }, { label: "Pin panels to the side" },
    ] },
  ],
  Help: [
    { label: "Keyboard shortcuts", keys: "?" }, { label: "Help and guides", keys: "F1" }, { label: "What's new" }, SEP,
    { label: "Take the tour" }, { label: "Watch the intro" }, { label: "How sharing works" }, SEP,
    { label: "Report a bug…" },
  ],
  Diagnostics: [
    { label: "Sync", status: { tone: "ok", word: "Up to date" } },
    { label: "Server", status: { tone: "ok", word: "Running" } },
    { label: "AI setup", status: { tone: "ok", word: "Ready" } }, SEP,
    { label: "Logs" }, { label: "Reload canvas", keys: "⌘R" }, { label: "Check AI setup again" }, SEP,
    { fold: "Advanced", items: [
      { label: "Address", mono: "localhost:4402" }, { label: "Process", mono: "29598" },
      { label: "Project folder", mono: "~/Studio site" }, { label: "Resync now" }, { label: "Download all" },
    ] },
  ],
};

type Top = { label: string; keys?: string; sub?: boolean } | { sep: true };
const TOP: Top[] = [
  { label: "Back to Home" }, { sep: true },
  { label: "File", sub: true }, { label: "Edit", sub: true },
  { label: "View", sub: true }, { label: "Help", sub: true }, { sep: true },
  { label: "Version history", keys: "⌥⌘H" }, { label: "Share…" }, { label: "Export…", keys: "⇧⌘E" }, { sep: true },
  { label: "Diagnostics", sub: true }, { label: "Settings…", keys: "⌘," },
];

function MenuEntries({ items, initialFold = null }: { items: Entry[]; initialFold?: string | null }) {
  const [openFold, setOpenFold] = useState<string | null>(initialFold);
  return (
    <>
      {items.map((e, i) => {
        if ("sep" in e) return <div className="tm-sep" key={i} role="separator" />;
        if ("group" in e) {
          return (
            <div key={i} role="group" aria-label={e.group} className="tm-group">
              <span className="tm-group-hd" aria-hidden="true">{e.group}</span>
              <MenuEntries items={e.items} />
            </div>
          );
        }
        if ("fold" in e) {
          const open = openFold === e.fold;
          return (
            <div key={i} className="tm-fold">
              <button type="button" role="menuitem" tabIndex={-1} className="row-item tm-item tm-fold-btn" aria-expanded={open} onClick={() => setOpenFold(open ? null : e.fold)}>
                <span className="tm-check" />
                <span className="tm-label">{e.fold}</span>
                <span className={`tm-fold-chev${open ? " is-open" : ""}`}><Ic id="submenu" size={12} /></span>
              </button>
              {open ? <div className="tm-fold-body" role="group" aria-label={e.fold}><MenuEntries items={e.items} /></div> : null}
            </div>
          );
        }
        return (
          <button
            type="button"
            tabIndex={-1}
            className={`row-item tm-item${e.danger ? " is-danger" : ""}`}
            role={e.check !== undefined ? "menuitemcheckbox" : "menuitem"}
            aria-checked={e.check !== undefined ? e.check : undefined}
            key={i}
          >
            <span className="tm-check">{e.check ? <Ic id="check" size={14} /> : null}</span>
            <span className="tm-label">{e.label}</span>
            {e.status ? <span className={`tm-status tm-status--${e.status.tone}`}><span className="tm-status-dot" aria-hidden="true" />{e.status.word}</span> : null}
            {e.mono ? <span className="tm-mono mono">{e.mono}</span> : null}
            {e.keys ? <span className="kbd tm-keys">{e.keys}</span> : null}
          </button>
        );
      })}
    </>
  );
}

/* ─── Hero: the one menu ─────────────────────────────────────────────────── */
function OneMenu() {
  const [open, setOpen] = useState(true);
  const [sub, setSub] = useState<string>("Diagnostics");
  const [focusSub, setFocusSub] = useState(false);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const mainRef = useRef<HTMLDivElement | null>(null);
  const subRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLElement | null>>({});
  const [subTop, setSubTop] = useState(0);

  useLayoutEffect(() => {
    const row = rowRefs.current[sub];
    if (row && mainRef.current) setSubTop(row.offsetTop - 4);
  }, [sub, open]);

  useEffect(() => {
    if (focusSub) { focusFirst(subRef.current); setFocusSub(false); }
  }, [focusSub, sub]);

  function close() {
    setOpen(false);
    pillRef.current?.focus();
  }
  function openAndFocus() {
    setOpen(true);
    window.requestAnimationFrame(() => focusFirst(mainRef.current));
  }

  return (
    <div className="stage tm-hero">
      <div className="tm-hero-board" aria-hidden="true">
        <span className="tm-hero-img" />
        <strong>Homepage</strong>
        <span>Hero, pricing and footer.</span>
      </div>
      <div className="sticky sticky--lilac tm-hero-st" aria-hidden="true">Mobile first</div>

      <button
        type="button"
        ref={pillRef}
        className="island tm-pill"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="tm-project-menu"
        onClick={(e) => (open ? setOpen(false) : e.detail === 0 ? openAndFocus() : setOpen(true))}
        onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); openAndFocus(); } }}
      >
        <span className="tm-pill-mark" aria-hidden="true"><Mark size={22} title="" /></span>
        <span className="tm-pill-name">Studio site</span>
        <span className="tm-pill-sep" aria-hidden="true">/</span>
        <span className="tm-vh">, </span>
        <span className="tm-pill-canvas">Homepage</span>
        <span className="tm-vh">, Project menu</span>
        <Ic id="chevron" size={14} />
      </button>

      <div className="island tm-tr" aria-hidden="true">
        <span className="tm-av tm-av-sky">T</span>
        <span className="tm-av tm-av-green">J</span>
        <span className="btn btn--primary btn--sm tm-share">Share</span>
      </div>

      {open ? (
        <div className="tm-menus">
          <div
            className="tm-menu tm-main"
            id="tm-project-menu"
            role="menu"
            aria-label="Project menu"
            ref={mainRef}
            onKeyDown={(e) => menuKeyDown(e, {
              onClose: close,
              onOpenSub: (row) => { const l = row.dataset.label ?? ""; setSub(l); setFocusSub(true); },
            })}
          >
            {TOP.map((t, i) => {
              if ("sep" in t) return <div className="tm-sep" key={i} role="separator" />;
              const active = sub === t.label && t.sub;
              return (
                <button
                  type="button"
                  key={t.label}
                  data-label={t.label}
                  ref={(el) => { rowRefs.current[t.label] = el; }}
                  className={`row-item tm-item tm-top${active ? " is-open" : ""}`}
                  role="menuitem"
                  tabIndex={i === 0 ? 0 : -1}
                  aria-haspopup={t.sub ? "menu" : undefined}
                  aria-expanded={t.sub ? !!active : undefined}
                  onMouseEnter={() => t.sub && setSub(t.label)}
                  onFocus={() => t.sub && setSub(t.label)}
                  onClick={() => { if (t.sub) { setSub(t.label); setFocusSub(true); } }}
                >
                  <span className="tm-check" />
                  <span className="tm-label">{t.label}</span>
                  {t.keys ? <span className="kbd tm-keys">{t.keys}</span> : null}
                  {t.sub ? <span className="tm-sub-chev"><Ic id="submenu" size={12} /></span> : null}
                </button>
              );
            })}
          </div>

          <div
            className="tm-menu tm-sub"
            role="menu"
            aria-label={sub}
            ref={subRef}
            style={{ marginTop: subTop }}
            key={sub}
            onKeyDown={(e) => menuKeyDown(e, { onBack: () => rowRefs.current[sub]?.focus() })}
          >
            <MenuEntries items={SUBMENUS[sub] ?? []} />
          </div>
        </div>
      ) : null}

      <p className="tm-native">Keys: ↑ ↓ to move, → to open a submenu, ← or esc to step back. The macOS menu bar has the same items.</p>
    </div>
  );
}

/* ─── The other shipped menus ───────────────────────────────────────────── */
const MENUS: { name: string; cls: string; diff: string }[] = [
  { name: "Project menu", cls: ".sh-pm", diff: "The reference. 252 wide, submenu 272, rows 28 px, --radius-lg, --shadow-lg." },
  { name: "Present ⌄ menu", cls: ".sh-mode-menu", diff: "The same rows, 352 wide, with a --type-xs semibold heading and a note at the right of a row." },
  { name: "Avatar menu", cls: ".sh-pmenu", diff: "Min 236 wide, 6 px padding, rows 32 px on --radius-sm, hover --bg-3. A face and a name at the top." },
  { name: "Role menu in Share", cls: ".v2sh-menu", diff: "296 wide. Each row has a second line that says what the role may do. The tick is --accent-text; the checked row is --bg-3." },
  { name: "Sort menu in Canvases", cls: ".cv-menu", diff: "260 wide, --radius-md, --shadow-md. Rows on --radius-xs, hover --bg-4, a 14 px tick in --accent." },
  { name: "Inspector dropdowns", cls: ".insp-menu", diff: "Min 168 wide, --radius-md, --shadow-md. Rows 28 px at --type-xs, hover --bg-3; the picked row is --accent text." },
  { name: "Canvas context menu", cls: ".dc-context-menu", diff: "Drawn inside the canvas. Min 268 wide (292 on an element), rows 28 px on --radius-sm with the keys at the right as plain text." },
];

/* ─── Toasts — the sonner pill (.maude-notice, notifications.tsx) ───────── */
type Kind = "info" | "success" | "error" | "warning" | "undo";
const KIND_ICON: Partial<Record<Kind, string>> = { success: "done", error: "problem", warning: "problem", undo: "reload" };

function Notice({ kind = "info", icon, title, summary, action, close = false }: { kind?: Kind; icon?: string; title: string; summary?: string; action?: string; close?: boolean }) {
  const glyph = icon ?? KIND_ICON[kind];
  return (
    <div className="maude-notice" data-kind={kind} data-close={close || undefined} role={kind === "error" ? "alert" : "status"}>
      {glyph ? <span className={`maude-notice-ic maude-notice-ic--${glyph}`} aria-hidden="true"><Ic id={glyph} /></span> : null}
      <div className="maude-notice-txt">
        <div className="maude-notice-title">{title}</div>
        {summary ? <div className="maude-notice-summary">{summary}</div> : null}
      </div>
      {action ? <button type="button" className="maude-notice-action">{action}</button> : null}
      <button type="button" className="maude-notice-close" aria-label="Dismiss notification">×</button>
    </div>
  );
}

const NOTICES: { name: string; note: string; el: ReactNode }[] = [
  { name: "Info", note: "No glyph. Stays 5 s.", el: <Notice title="Link copied" /> },
  { name: "Success", note: "The done glyph in --status-success-text.", el: <Notice kind="success" title="Exported Homepage.png" action="Show in Finder" /> },
  { name: "Error or warning", note: "The problem glyph in --status-error-text. Stays 10 s.", el: <Notice kind="error" title="Couldn't export Pricing" summary="A font isn't on this Mac." action="Try again" /> },
  { name: "Undo", note: "One slot, reused: each ⌘Z replaces the last.", el: <Notice kind="undo" title="Undid: move artboard" action="Redo" /> },
  { name: "A named glyph", note: "Trash, tab and link toasts wear that glyph in --fg-1, not the kind's colour.", el: <Notice kind="success" icon="trash" title="Moved “Onboarding” to the trash" action="Undo" /> },
  { name: "Hover or focus", note: "The × shows only then. The toast pauses while it does.", el: <Notice title="Link copied" close /> },
];

/* ─── Context menu on an artboard (context-menu.tsx) ────────────────────── */
const CTX: Entry[] = [
  { label: "Rename", keys: "↵" }, { label: "Duplicate", keys: "⌘D" }, SEP,
  { label: "Fit just this artboard" }, { label: "Reset position" }, SEP,
  { label: "Add comment", keys: "C" }, { label: "Hide" }, { label: "Lock", keys: "⇧⌘L" },
];

function ContextDemo() {
  const [pos, setPos] = useState<{ x: number; y: number } | null>({ x: 330, y: 118 });
  const [focusMenu, setFocusMenu] = useState(false);
  const boardRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusMenu && pos) { focusFirst(menuRef.current); setFocusMenu(false); }
  }, [focusMenu, pos]);

  function openAt(x: number, y: number, r: DOMRect) {
    setPos({ x: Math.min(x, r.width - 250), y: Math.min(y, r.height - 500) });
    setFocusMenu(true);
  }
  function onCtx(e: MouseEvent<HTMLDivElement>) {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    openAt(e.clientX - r.left, e.clientY - r.top, r);
  }
  function openFromBoard() {
    const stage = boardRef.current?.closest(".tm-ctx-stage") as HTMLElement | null;
    const b = boardRef.current;
    if (!stage || !b) return;
    openAt(b.offsetLeft + b.offsetWidth - 40, b.offsetTop + 40, stage.getBoundingClientRect());
  }
  function close() {
    setPos(null);
    boardRef.current?.focus();
  }

  return (
    <div className="stage tm-ctx-stage" onContextMenu={onCtx} onClick={() => setPos(null)}>
      <button
        type="button"
        ref={boardRef}
        className="tm-ctx-board"
        aria-haspopup="menu"
        aria-expanded={!!pos}
        onClick={(e) => { e.stopPropagation(); if (pos) setPos(null); else openFromBoard(); }}
        onKeyDown={(e) => { if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) { e.preventDefault(); openFromBoard(); } }}
      >
        <span className="tm-ctx-label">Pricing · <span className="tm-num">1440 × 900</span></span>
        <span className="tm-ctx-art" aria-hidden="true"><span /><span /><span /></span>
      </button>
      <p className="tm-ctx-hint">Right-click anywhere on this canvas, or focus the artboard and press ⇧F10. esc closes.</p>
      {pos ? (
        <div
          className="tm-menu tm-ctx"
          role="menu"
          aria-label="Artboard menu"
          ref={menuRef}
          style={{ left: Math.max(pos.x, 8), top: Math.max(pos.y, 8) }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => menuKeyDown(e, { onClose: close })}
        >
          <MenuEntries items={CTX} />
        </div>
      ) : null}
    </div>
  );
}

/* ─── Page ───────────────────────────────────────────────────────────────── */
export default function ComponentsToastMenu() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Menus & toasts"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Menus and toasts</h1>
          <p className="lede">
            The project menu opens under the project pill and holds everything: File, Edit, View and
            Help, then Version history, Share, Export, Diagnostics and Settings. A toast is one line
            above the toolbar with one action at most.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Menu</dt><dd><span className="mono">.sh-pm</span> · 252 wide · rows 28 px</dd></div>
          <div><dt>Menu surface</dt><dd>--bg-2 · --radius-lg · --shadow-lg</dd></div>
          <div><dt>Toast</dt><dd><span className="mono">.maude-notice</span> · min 40 px high</dd></div>
          <div><dt>Toast surface</dt><dd>--bg-2 · --radius-lg · --shadow-md</dd></div>
        </dl>

        <h2 data-no>The project menu<span className="h2-aside">hover, click, or use the arrow keys</span></h2>
        <OneMenu />

        <h2 data-no>The other menus<span className="h2-aside">same idea, small differences</span></h2>
        <div className="tm-menus-list">
          {MENUS.map((m) => (
            <div className="tm-menus-row" key={m.cls}>
              <strong>{m.name}</strong>
              <span className="mono">{m.cls}</span>
              <span>{m.diff}</span>
            </div>
          ))}
        </div>

        <h2 data-no>Toast<span className="h2-aside">bottom centre, above the toolbar</span></h2>
        <div className="stage tm-toast-stage">
          <div className="tm-ts-board" aria-hidden="true"><span className="tm-ts-img" /><span className="tm-ts-img tm-ts-img2" /><span className="tm-ts-img tm-ts-img3" /></div>
          <div className="tm-toast-slot"><Notice kind="success" title="Exported Homepage.png" action="Show in Finder" /></div>
          <div className="island dock tm-ts-dock" aria-hidden="true">
            {TOOLBAR.map((g, i) => <span className={`icon-btn${i === 0 ? " tm-ts-on" : ""}`} key={g}><Ic id={g} size={18} /></span>)}
          </div>
        </div>
        <div className="tm-notices">
          {NOTICES.map((n) => (
            <div className="tm-notice-cell" key={n.name}>
              {n.el}
              <p><strong>{n.name}.</strong> {n.note}</p>
            </div>
          ))}
        </div>
        <div className="tm-facts">
          <div><strong>Where</strong>Bottom centre, above the canvas toolbar. Top centre when the caller asks, when the video timeline is in the dock, or while a toolbar popover is open.</div>
          <div><strong>How long</strong>5 seconds. 10 seconds with an action, and for error, warning and undo.</div>
          <div><strong>Size</strong>As wide as its words, up to 640. The title wraps to three lines at most; a second line is --type-xs in --fg-1.</div>
        </div>

        <h2 data-no>Canvas context menu<span className="h2-aside">right-click an artboard</span></h2>
        <ContextDemo />
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · menus and toasts</span>
        <span>From project-pill.css, notifications.tsx and context-menu.tsx</span>
      </footer>
    </>
  );
}
