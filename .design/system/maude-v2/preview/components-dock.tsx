/**
 * SPECIMEN — components-dock · maude-v2
 *
 * DEMONSTRATES: the chrome around a canvas — the window's tab bar (.strip / .tab: project square, name,
 *               account badge, AI state mark, resting ring, "N more") · .sh-pill the project pill and its
 *               menu (.sh-pm) · .sh-share the share cluster (account chip, .sh-faces, the one-word save
 *               status, .sh-modes Edit / Preview / Present, Comments · Exports · Hide panels, Share) ·
 *               .dc-theme-pill the canvas theme pill (design system name, Light / Dark, the file path) ·
 *               .dc-tool-palette the toolbar in Edit, Preview and Viewing · .sh-zoomundo undo · redo · zoom.
 * COMPOSITION:  one window with everything in its place (the toolbar and the mode switch are live) · then
 *               each piece on its own with its states.
 * COPY VOICE:   real project and canvas names, the app's own tooltips and status words.
 * NOTES:        Everything floats over the canvas with a 16 px gap; pills are 40 px high. The toolbar is the
 *               rounder one (--radius-xl, 40 px slots; 48 px in Preview). An armed tool is --accent-muted —
 *               Share is the only solid azure in the chrome. The tab bar is the app window, not the canvas:
 *               --bg-3 row, the active tab a --canvas-bg pill. The theme pill is the one island that is
 *               still frosted (--island-bg + blur) because it is drawn inside the canvas.
 */
import { useState } from "react";
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-dock.css";
import { Mark, Spark, SpecimenHeader } from "./_specimen-controls";

function Ic({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
const P: Record<string, ReactNode> = {
  home: <path d="M2.5 7.5 8 3l5.5 4.5V13h-3.5V9.5H6V13H2.5z" />,
  x: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
  down: <path d="M4 6l4 4 4-4" />,
  right: <path d="M6 4l4 4-4 4" />,
  select: <path d="M3.5 2.5 12.5 7 8.6 8.4 7 12.5z" />,
  hand: <path d="M5.5 8V4a1 1 0 0 1 2 0v3-4a1 1 0 0 1 2 0v4-3a1 1 0 0 1 2 0v5.5a4 4 0 0 1-4 4H8a4 4 0 0 1-3.3-1.8L3 9.5a1 1 0 0 1 1.7-1z" />,
  frame: <path d="M5 2v12M11 2v12M2 5h12M2 11h12" />,
  shape: <><rect x="2.5" y="6.5" width="7" height="7" rx="1" /><circle cx="10.5" cy="5.5" r="3" /></>,
  pen: <path d="M3 13l.6-2.6L10.8 3.2a1.2 1.2 0 0 1 1.7 0l.3.3a1.2 1.2 0 0 1 0 1.7L5.6 12.4z" />,
  text: <path d="M3.5 4.5v-1h9v1M8 3.5v9M6.5 12.5h3" />,
  image: <><rect x="2.5" y="3" width="11" height="10" rx="1.5" /><path d="m3 11 3.2-3 2.6 2.4L11 8.5l2.4 2.3" /></>,
  component: <path d="M8 2.5 10.5 5 8 7.5 5.5 5zM8 8.5 10.5 11 8 13.5 5.5 11zM5 5.5 7.5 8 5 10.5 2.5 8zM11 5.5 13.5 8 11 10.5 8.5 8z" />,
  more: <path d="M4 8h.1M8 8h.1M12 8h.1" />,
  comment: <path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5A1.5 1.5 0 0 1 11.5 11H7l-3 2.5V11A1.5 1.5 0 0 1 3 9.5z" />,
  marker: <path d="M9.5 3 13 6.5 7 12.5H3.5V9zM3 14h10" />,
  arrow: <path d="M3 13 13 3M7 3h6v6" />,
  sticker: <><path d="M8 2.5a5.5 5.5 0 1 0 5.5 5.5L8 13.5z" /><path d="M13.5 8H10a2 2 0 0 0-2 2v3.5" /></>,
  section: <><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" /><path d="M2.5 6.5h11" /></>,
  undo: <path d="M3.5 8a4.5 4.5 0 1 0 1.4-3.3M3.5 2.5v2.6h2.6" />,
  redo: <path d="M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.5 2.5v2.6H9.9" />,
  bug: <><rect x="5" y="5.5" width="6" height="7.5" rx="3" /><path d="M6.5 5.5a1.5 1.5 0 0 1 3 0M2.5 9H5M11 9h2.5M3 5.5l2 1.5M13 5.5 11 7M3 13l2-1.5M13 13l-2-1.5" /></>,
  exports: <path d="M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10" />,
  panels: <><rect x="2.5" y="3" width="11" height="10" rx="1.5" /><path d="M6 3v10M10.5 3v10" /></>,
  edit: <path d="M3.5 2.5 12.5 7 8.6 8.4 7 12.5z" />,
  preview: <><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></>,
  present: <path d="M5 3.5v9l7-4.5z" />,
  sun: <><circle cx="8" cy="8" r="3" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /></>,
  moon: <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" />,
  ds: <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="2.25" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><path d="M9 11.2h4.5" /></>,
  file: <><path d="M4 2.5h5l3 3v8H4z" /><path d="M9 2.5v3h3" /></>,
  help: <><circle cx="8" cy="8" r="6" /><path d="M6.4 6.3a1.7 1.7 0 0 1 3.3.5c0 1.1-1.7 1.4-1.7 2.5M8 11.4v.1" /></>,
  gear: <><circle cx="8" cy="8" r="2" /><path d="M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.8 3.8l1 1M11.2 11.2l1 1M3.8 12.2l1-1M11.2 4.8l1-1" /></>,
};

/* ─── Tab bar ────────────────────────────────────────────────────────────── */
type TabT = { name: string; initial: string; tone: string; acct?: [string, string]; dot?: "done" | "needs-you" | "working"; resting?: boolean; on?: boolean; hover?: boolean };

function Tab({ t }: { t: TabT }) {
  return (
    <div className={`tab${t.resting ? " resting" : ""}${t.hover ? " is-hover" : ""}`} role="tab" aria-selected={t.on ? "true" : "false"} tabIndex={-1} title={t.resting ? `${t.name} — resting, opens in a second` : t.name}>
      <span className="close" role="button" aria-label={`Close ${t.name}`}><Ic size={10}>{P.x}</Ic></span>
      <span className="sq" data-tone={t.tone} aria-hidden="true">{t.initial}</span>
      <span className="name">{t.name}</span>
      {t.acct ? <span className="acct" data-tone={t.acct[1]} role="img" aria-label={`Account: ${t.acct[0]}`}>{t.acct[0][0]}</span> : null}
      {t.dot ? <span className={`dot ${t.dot}`} aria-label={t.dot === "needs-you" ? "AI needs you" : t.dot === "working" ? "AI is working" : "Done"}>{t.dot === "needs-you" ? "?" : t.dot === "working" ? "✦" : ""}</span> : t.resting ? <span className="rest" role="img" aria-label="Resting" /> : null}
    </div>
  );
}

function Strip({ tabs, more, homeOn }: { tabs: TabT[]; more?: number; homeOn?: boolean }) {
  return (
    <div className="strip" role="tablist" aria-label="Open projects">
      <span className="lights" aria-hidden="true"><i /><i /><i /></span>
      <button type="button" className="home" role="tab" aria-selected={homeOn ? "true" : "false"} aria-label="Home" title="Home" tabIndex={-1}><Ic size={14}>{P.home}</Ic></button>
      <div className="tabs">{tabs.map((t) => <Tab key={t.name} t={t} />)}</div>
      {more ? <button type="button" className="more" tabIndex={-1} title="Show All Tabs ⇧⌘\">{more} more <Ic size={10}>{P.down}</Ic></button> : null}
    </div>
  );
}

const TABS: TabT[] = [
  { name: "Studio site", initial: "S", tone: "sky", on: true, acct: ["Work", "sky"] },
  { name: "Brand refresh", initial: "B", tone: "coral", dot: "working" },
  { name: "Onboarding", initial: "O", tone: "green", dot: "needs-you", acct: ["Personal", "yellow"] },
  { name: "Icon set", initial: "I", tone: "lilac", dot: "done" },
  { name: "Old landing", initial: "O", tone: "grey", resting: true },
];

/* ─── Project pill ───────────────────────────────────────────────────────── */
function Pill({ open, folded, canvas = "Pricing" }: { open?: boolean; folded?: boolean; canvas?: string | null }) {
  return (
    <div className="sh-pill island" data-open={open ? "true" : undefined} data-folded={folded ? "true" : undefined}>
      <button type="button" className="sh-pill-btn" aria-haspopup="menu" aria-expanded={open} aria-label={`Studio site${canvas ? ` / ${canvas}` : ""} — menu`}>
        <span className="sh-pill-mark"><Mark size={20} /></span>
        {folded ? null : (
          <>
            <span className="sh-pill-name">Studio site</span>
            {canvas ? <><span className="sh-pill-sep" aria-hidden="true">/</span><span className="sh-pill-canvas">{canvas}</span></> : null}
          </>
        )}
        <span className="sh-pill-caret" aria-hidden="true"><Ic size={14}>{P.down}</Ic></span>
      </button>
      {open ? (
        <div className="sh-pm-root">
          <div className="sh-pm" role="menu" aria-label="Project menu">
            <button type="button" role="menuitem" className="sh-pm-row"><span className="sh-pm-ic"><Ic size={14}>{P.home}</Ic></span><span className="sh-pm-lab">Back to Home</span></button>
            <hr className="sh-pm-sep" />
            {["File", "Edit", "View"].map((s, i) => (
              <button key={s} type="button" role="menuitem" className="sh-pm-row" aria-haspopup="menu" aria-expanded={i === 2 ? "true" : undefined}>
                <span className="sh-pm-ic" /><span className="sh-pm-lab">{s}</span><span className="sh-pm-ch"><Ic size={12}>{P.right}</Ic></span>
              </button>
            ))}
            <hr className="sh-pm-sep" />
            <button type="button" role="menuitem" className="sh-pm-row"><span className="sh-pm-ic"><Ic size={14}>{P.panels}</Ic></span><span className="sh-pm-lab">Hide panels</span><span className="kbd">⌘.</span></button>
            <button type="button" role="menuitem" className="sh-pm-row"><span className="sh-pm-ic"><Ic size={14}>{P.gear}</Ic></span><span className="sh-pm-lab">Settings…</span><span className="kbd">⌘,</span></button>
            <button type="button" role="menuitem" className="sh-pm-row" aria-haspopup="menu"><span className="sh-pm-ic"><Ic size={14}>{P.help}</Ic></span><span className="sh-pm-lab">Help</span><span className="sh-pm-ch"><Ic size={12}>{P.right}</Ic></span></button>
            <hr className="sh-pm-sep" />
            <button type="button" role="menuitem" className="sh-pm-row sh-pm-row--adv" aria-haspopup="menu"><span className="sh-pm-ic" /><span className="sh-pm-lab">Advanced</span><span className="sh-pm-ch"><Ic size={12}>{P.right}</Ic></span></button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ─── Share cluster ──────────────────────────────────────────────────────── */
type Mode = "edit" | "preview" | "present";
const MODE_TIP: Record<Mode, string> = { edit: "Edit — click selects and edits", preview: "Preview — the design is live", present: "Present" };

function Modes({ mode, setMode }: { mode: Mode; setMode?: (m: Mode) => void }) {
  return (
    <span className="sh-modes" role="group" aria-label="Mode">
      {(["edit", "preview"] as const).map((m) => (
        <button key={m} type="button" className="sh-mode-b" aria-pressed={mode === m} aria-label={MODE_TIP[m]} title={MODE_TIP[m]} onClick={() => setMode?.(m)}><Ic>{P[m]}</Ic></button>
      ))}
      <button type="button" className="sh-mode-b sh-mode-b--menu" aria-pressed={mode === "present"} aria-label="Present" title="Present" onClick={() => setMode?.("present")}>
        <Ic>{P.present}</Ic><span className="sh-mode-ch"><Ic size={10}>{P.down}</Ic></span>
      </button>
    </span>
  );
}

type Status = { word: string; tone?: "warn" | "error"; access?: boolean; act?: string };

function Share({ mode = "edit", setMode, status = { word: "Saved" }, comments = 3, exporting, commentsOn, compact, lean, tip, faces = true }: { lean?: boolean; mode?: Mode; setMode?: (m: Mode) => void; status?: Status; comments?: number; exporting?: number; commentsOn?: boolean; compact?: boolean; tip?: string; faces?: boolean }) {
  return (
    <div className="sh-share island" data-cluster={compact ? "compact" : undefined}>
      {compact ? null : (
        <>
          {lean ? null : (
            <span className="sh-acct">
              <button type="button" className="sh-acct-chip" aria-label="Work — this project's account"><span className="sh-acct-face" data-tone="sky">W</span><span className="sh-acct-name">Work</span></button>
            </span>
          )}
          {faces ? (
            <ul className="sh-faces" aria-label="People here">
              <li className="sh-face" style={{ ["--face-tone" as string]: "var(--object-coral)" }} title="Tereza Nováková">TN</li>
              <li className="sh-face" style={{ ["--face-tone" as string]: "var(--object-green)" }} title="Jonas Berg">JB</li>
            </ul>
          ) : null}
          <span className={`sh-saved${status.access ? "" : " sh-saved--btn"}${status.tone ? ` sh-saved--${status.tone}` : ""}`} data-status={status.access ? "access" : undefined} role="status">{status.word}</span>
          {status.act ? <button type="button" className="sh-share-act">{status.act}</button> : null}
        </>
      )}
      <Modes mode={mode} setMode={setMode} />
      <button type="button" className={`sh-share-ic${commentsOn ? " is-on" : ""}`} aria-label={`Comments — ${comments} open`} title="Comments">
        <Ic>{P.comment}</Ic>{comments ? <span className="sh-share-count">{comments}</span> : null}
      </button>
      {exporting != null ? (
        <button type="button" className="sh-share-ic sh-ex" aria-label={`Exports — ${exporting}%`} title={`Exports — ${exporting}%`}>
          <Ic size={14}>{P.exports}</Ic>
          <svg className="sh-ex-ring" viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="14" /><circle className="sh-ex-ring-v" cx="18" cy="18" r="14" strokeDasharray={`${(exporting / 100) * 88} 88`} /></svg>
        </button>
      ) : null}
      <button type="button" className="sh-share-ic" aria-label="Hide panels" title="Hide panels ⌘."><Ic>{P.panels}</Ic></button>
      <span className="sh-tipwrap">
        <button type="button" className="btn btn--primary btn--sm sh-share-btn" aria-disabled={tip ? "true" : undefined}>Share</button>
        {tip ? <span className="sh-tip" role="tooltip">{tip}</span> : null}
      </span>
    </div>
  );
}

/* ─── Theme pill ─────────────────────────────────────────────────────────── */
function ThemePill({ both = true, named = true, path = true }: { both?: boolean; named?: boolean; path?: boolean }) {
  const [mode, setMode] = useState<"light" | "dark">("light");
  return (
    <div className="dc-theme-pill" role="group" aria-label="Canvas theme">
      <div className="dc-theme-pill-row">
        {named ? (
          <>
            <span className="dc-theme-pill-ic" aria-hidden="true"><Ic size={14}>{P.ds}</Ic></span>
            <span className="dc-theme-pill-text"><span className="dc-theme-pill-title">Studio v3</span></span>
          </>
        ) : null}
        <fieldset className="dc-theme-pill-seg" aria-label="Show every artboard in">
          {(["light", "dark"] as const).map((m) => (
            <button key={m} type="button" className="dc-theme-pill-b dc-theme-pill-b--ic" aria-pressed={mode === m} aria-label={m === "light" ? "Light" : "Dark"} disabled={!both && mode !== m} title={!both && mode !== m ? "This canvas has no Dark" : m === "light" ? "Light" : "Dark"} onClick={() => setMode(m)}>
              <Ic size={14}>{m === "light" ? P.sun : P.moon}</Ic>
            </button>
          ))}
        </fieldset>
      </div>
      {path ? <button type="button" className="dc-theme-pill-path" title="Copy the path">ui/Pricing.tsx</button> : null}
    </div>
  );
}

/* ─── Toolbar ────────────────────────────────────────────────────────────── */
type Slot = { id: string; label: string; key?: string; icon?: string; sep?: boolean; note?: boolean };
const EDIT: Slot[] = [
  { id: "select", label: "Select", key: "V" }, { id: "hand", label: "Hand", key: "H" }, { id: "s1", label: "", sep: true },
  { id: "frame", label: "Artboard / Frame", key: "F" }, { id: "shape", label: "Shape", key: "R" }, { id: "pen", label: "Pen", key: "P" },
  { id: "text", label: "Text", key: "T" }, { id: "image", label: "Image", key: "I" }, { id: "component", label: "Component", key: "⇧I" },
  { id: "s2", label: "", sep: true }, { id: "more", label: "More" },
];
const PREVIEW: Slot[] = [
  { id: "select", label: "Select", key: "V" }, { id: "hand", label: "Hand", key: "H" }, { id: "s1", label: "", sep: true },
  { id: "sticky", label: "Sticky", key: "N", note: true }, { id: "comment", label: "Comment", key: "C" }, { id: "marker", label: "Marker", key: "M" },
  { id: "arrow", label: "Arrow", key: "A" }, { id: "shape", label: "Shape", key: "R" }, { id: "text", label: "Text", key: "T" },
  { id: "s2", label: "", sep: true }, { id: "sticker", label: "Stickers", key: "E" }, { id: "section", label: "Section", key: "S" },
];
const VIEWING: Slot[] = [{ id: "hand", label: "Hand", key: "H" }, { id: "comment", label: "Comment", key: "C" }];

function Toolbar({ slots, mode, initial = "select", sticky, hover }: { slots: Slot[]; mode: "edit" | "preview" | "viewing"; initial?: string; sticky?: string; hover?: string }) {
  const [tool, setTool] = useState(initial);
  return (
    <div className="dc-tool-palette" role="toolbar" aria-label="Canvas tools" data-mode={mode}>
      <div className="dc-tb-body">
        {slots.map((s) =>
          s.sep ? <span key={s.id} className="dc-tp-sep" /> : (
            <span key={s.id} className="dc-tp-slot">
              <button type="button" className={`dc-tp-b${hover === s.id ? " is-hover" : ""}`} aria-pressed={tool === s.id} data-sticky={sticky === s.id ? "true" : undefined} aria-label={`${s.label}${s.key ? ` (${s.key})` : ""}`} title={`${s.label}${s.key ? ` (${s.key})` : ""}`} onClick={() => setTool(s.id)}>
                {s.note ? <span className="dc-tp-note" aria-hidden="true" /> : <Ic>{P[s.id]}</Ic>}
                <span className="dc-tp-sticky-badge" aria-hidden="true" />
              </button>
            </span>
          )
        )}
      </div>
    </div>
  );
}

/* ─── Undo · zoom ────────────────────────────────────────────────────────── */
function ZoomUndo({ full = true, pct = 100 }: { full?: boolean; pct?: number }) {
  const [z, setZ] = useState(pct);
  const NEXT: Record<number, number> = { 50: 100, 100: 200, 200: 50, 64: 100 };
  return (
    <div className={`sh-zoomundo island${full ? "" : " is-zoom-only"}`}>
      {full ? (
        <>
          <button type="button" className="icon-btn" aria-label="Undo" title="Undo ⌘Z"><Ic>{P.undo}</Ic></button>
          <button type="button" className="icon-btn" aria-label="Redo" title="Redo ⇧⌘Z" disabled><Ic>{P.redo}</Ic></button>
          <span className="sh-zoomundo-div" aria-hidden="true" />
        </>
      ) : null}
      <button type="button" className="btn btn--ghost btn--sm sh-zoomundo-pct" aria-label={`Zoom ${z}% — click to change`} title="Zoom to fit ⇧1" onClick={() => setZ(NEXT[z] ?? 100)}>{z}%</button>
      {full ? (
        <>
          <span className="sh-zoomundo-div" aria-hidden="true" />
          <button type="button" className="icon-btn" aria-label="Report a bug" title="Report a bug"><Ic>{P.bug}</Ic></button>
        </>
      ) : null}
    </div>
  );
}

function Cell({ title, note, children, grow, cls = "" }: { title: string; note: string; children: ReactNode; grow?: boolean; cls?: string }) {
  return (
    <figure className={`dk-cell${grow ? " dk-cell--grow" : ""}`}>
      <div className={`dk-box ${cls}`}>{children}</div>
      <figcaption><strong>{title}</strong><span>{note}</span></figcaption>
    </figure>
  );
}

function Window() {
  const [mode, setMode] = useState<Mode>("edit");
  return (
    <div className="dk-window">
      <Strip tabs={TABS.slice(0, 4)} more={2} />
      <div className="dk-canvas">
        <div className="dk-board"><span className="dk-board-label">Desktop · 1440 × 900</span><i /><i /><i /><i /></div>
        <div className="dk-tl"><Pill /></div>
        <div className="dk-tc"><ThemePill /></div>
        <div className="dk-tr"><Share lean mode={mode} setMode={setMode} /></div>
        <div className="dk-bl"><ZoomUndo pct={64} /></div>
        <div className="dk-bc">
          {mode === "preview" ? <Toolbar key="p" slots={PREVIEW} mode="preview" /> : mode === "present" ? null : <Toolbar key="e" slots={EDIT} mode="edit" />}
        </div>
      </div>
    </div>
  );
}

export default function ComponentsDock() {
  return (
    <div className="dk">
      <SpecimenHeader crumbs={["Components", "Canvas chrome"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Five small islands around the canvas, and one row of tabs above it.</h1>
          <p className="lede">
            Where you are sits top left, who is here and Share top right, the canvas theme top centre, the
            tools bottom centre, undo and zoom bottom left. Each is a 40 px pill floating 16 px from the
            edge. Above them all, the window's own tab bar holds one tab per open project.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Pills</dt><dd>40 px high · 16 px from the edge</dd></div>
          <div><dt>Toolbar</dt><dd>40 px slots · --radius-xl</dd></div>
          <div><dt>Tab bar</dt><dd>38 px · --bg-3</dd></div>
          <div><dt>Solid azure</dt><dd>Share, and nothing else</dd></div>
        </dl>

        <h2 data-no>Everything in its place<span className="h2-aside">switch the mode top right — the toolbar follows</span></h2>
        <Window />

        <h2 data-no>Tab bar<span className="h2-aside">one tab per open project · Home is pinned first</span></h2>
        <div className="dk-row">
          <Cell grow cls="dk-box--flush" title="Tabs and their marks" note="Each tab: the project's coloured square, its name, an account badge when it is not the default account, and one state mark — a vermilion spark while AI works there, an azure “?” when it needs you, a green dot when it is done, a ring when the tab is resting.">
            <Strip tabs={TABS} />
          </Cell>
        </div>
        <div className="dk-row">
          <Cell grow cls="dk-box--flush" title="Hover" note="The × takes the square's place on hover; the active tab always shows it, on the left.">
            <Strip tabs={[{ ...TABS[0], on: false, hover: true }, { ...TABS[3], on: true, dot: undefined }]} />
          </Cell>
          <Cell grow cls="dk-box--flush" title="Home, and more tabs than fit" note="Home is an icon-only first slot. Tabs that do not fit collect under “N more”.">
            <Strip homeOn tabs={[{ ...TABS[0], on: false }, TABS[1]]} more={6} />
          </Cell>
        </div>

        <h2 data-no>Project pill<span className="h2-aside">top left · the whole app menu lives behind it</span></h2>
        <div className="dk-row">
          <Cell title="At rest" note="The mark in azure, the project in semibold, “/”, the canvas in --fg-1 medium, a caret.">
            <Pill />
          </Cell>
          <Cell title="No canvas open" note="Just the project.">
            <Pill canvas={null} />
          </Cell>
          <Cell title="Folded" note="When the left panel is folded away the pill is the mark and the caret.">
            <Pill folded />
          </Cell>
          <Cell cls="dk-box--menu" title="Open" note="The pill lifts to --bg-2. The menu is 252 px, --radius-lg, rows 28 px with an --accent-muted hover; submenus open to the right. Advanced is the last, smaller row.">
            <Pill open />
          </Cell>
        </div>

        <h2 data-no>Share cluster<span className="h2-aside">top right</span></h2>
        <div className="dk-row">
          <Cell grow title="The whole cluster" note="Account · the people here · one word for the save state · the mode switch · Comments (with the open count) · Hide panels · Share.">
            <Share />
          </Cell>
          <Cell grow title="Exporting, Comments open" note="An export in progress adds a button with a ring that fills. An open panel's button is --accent-muted.">
            <Share exporting={62} commentsOn status={{ word: "Syncing…" }} />
          </Cell>
        </div>
        <div className="dk-row">
          <Cell title="Offline" note="Warn-coloured words; nothing is lost.">
            <Share faces={false} comments={0} status={{ word: "Offline — kept on this Mac", tone: "warn" }} tip="You're offline — sharing waits until you're back" />
          </Cell>
          <Cell title="Not saved" note="Error-coloured words and one action beside them.">
            <Share faces={false} comments={0} status={{ word: "Not saved", tone: "error", act: "Try again" }} />
          </Cell>
          <Cell title="You can only comment" note="The slot says what you may do instead of the save state.">
            <Share faces={false} status={{ word: "Can comment", access: true }} />
          </Cell>
          <Cell title="Narrow window" note="Account, faces and status step aside; the modes, the buttons and Share stay.">
            <Share compact />
          </Cell>
        </div>

        <h2 data-no>Canvas theme pill<span className="h2-aside">top centre, inside the canvas</span></h2>
        <div className="dk-row">
          <Cell title="Design system, Light / Dark, path" note="The design system's name with its tile, the two themes as sun and moon, and the canvas file in mono under them — click it to copy.">
            <ThemePill />
          </Cell>
          <Cell title="Only a Light" note="The missing theme is disabled at 40 %; its tooltip says “This canvas has no Dark”.">
            <ThemePill both={false} />
          </Cell>
          <Cell title="No design system, no room" note="Without a design system the switch stands alone; in a narrow gap the path line is dropped.">
            <ThemePill named={false} path={false} />
          </Cell>
        </div>

        <h2 data-no>Toolbar<span className="h2-aside">bottom centre · it changes with the mode</span></h2>
        <div className="dk-row">
          <Cell grow title="Edit" note="Select · Hand | Artboard / Frame · Shape · Pen · Text · Image · Component | More. 40 px slots, 18 px icons, 4 px apart, 8 px padding.">
            <Toolbar slots={EDIT} mode="edit" hover="pen" />
          </Cell>
        </div>
        <div className="dk-row">
          <Cell grow title="Preview" note="The drawing-on-top tools: Sticky, Comment, Marker, Arrow, Shape, Text, Stickers, Section. Slots grow to 48 px with 22 px icons.">
            <Toolbar slots={PREVIEW} mode="preview" initial="comment" />
          </Cell>
        </div>
        <div className="dk-row">
          <Cell title="Viewing" note="For people who can only look and comment.">
            <Toolbar slots={VIEWING} mode="viewing" initial="hand" />
          </Cell>
          <Cell title="Armed, and kept armed" note="An armed tool is --accent-muted. Double-click keeps it armed after use: a 1 px azure ring and a dot.">
            <Toolbar slots={EDIT.slice(3, 7)} mode="edit" initial="shape" sticky="shape" />
          </Cell>
        </div>

        <h2 data-no>Undo and zoom<span className="h2-aside">bottom left</span></h2>
        <div className="dk-row">
          <Cell title="Undo · redo · zoom · report a bug" note="32 px icon buttons, a hairline between the groups. The percentage is a ghost button with tabular numbers, at least 52 px wide. Click it here to step.">
            <ZoomUndo />
          </Cell>
          <Cell title="Zoom only" note="In Preview and for viewers there is nothing to undo — the pill is just the percentage.">
            <ZoomUndo full={false} pct={50} />
          </Cell>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · canvas chrome</span>
        <span>strip.html · project-pill · share-cluster · canvas-theme-pill · tool-palette · zoom-undo</span>
      </footer>
    </div>
  );
}
