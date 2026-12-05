/**
 * SPECIMEN — components-shortcuts-overlay · maude-v2
 *
 * DEMONSTRATES: the "?" sheet as shipped — `.so-overlay.so-overlay--v2` on `.sh-scrim`: up to
 *   880 wide, --bg-1, 1 px --border-default, --radius-lg, --shadow-lg, 24 px padding · header:
 *   the title (display, --type-lg), the "Find a shortcut" field (--bg-2, --radius-md, max 280)
 *   and a 24 px × · groups flow down three columns, each under a --type-xs semibold heading
 *   with a hairline · rows `.so-pair`: label --type-sm --fg-1, key caps at the right, one cap
 *   per chord, "or" between two ways · the Advanced fold (keys for Advanced panels, the tool
 *   keys in each mode, keys that moved) · a sticky footer: "close with esc" and the key count.
 * COMPOSITION: the live sheet over a slice of the app (type to filter, open Advanced, esc
 *   closes, ? opens) · the empty answer · the facts.
 * COPY VOICE: the app's group names and labels, from the action registry (actions/help.ts).
 * NOTES: the rows here are a part of each group; the app lists every bound action. In a
 *   browser a row shows its menu path in place of keys the browser keeps for itself.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import "./_layout.css";
import "./components-shortcuts-overlay.css";
import { SpecimenHeader } from "./_specimen-controls";

type Row = { label: string; keys: string[]; alt?: string[] };
type Group = { title: string; rows: Row[]; note?: string };

/** HELP_GROUPS order (actions/help.ts). */
const GROUPS: Group[] = [
  { title: "Edit tools", rows: [
    { label: "Select", keys: ["V"] }, { label: "Hand", keys: ["H"] }, { label: "Frame", keys: ["F"] },
    { label: "Shape", keys: ["R"] }, { label: "Pen", keys: ["P"] }, { label: "Text", keys: ["T"] },
    { label: "Image", keys: ["I"] }, { label: "Component", keys: ["⇧I"] },
  ] },
  { title: "Preview tools", note: "From Edit, the key switches to Preview", rows: [
    { label: "Sticky", keys: ["N"] }, { label: "Comment", keys: ["C"] }, { label: "Marker", keys: ["M"] },
    { label: "Arrow", keys: ["A"] }, { label: "Stickers", keys: ["E"] }, { label: "Section", keys: ["S"] },
  ] },
  { title: "File", rows: [
    { label: "New canvas", keys: ["⌘N"] }, { label: "New project…", keys: ["⇧⌘N"] },
    { label: "Export…", keys: ["⇧⌘E"] }, { label: "Handoff to production", keys: ["⇧⌘H"] },
  ] },
  { title: "Tabs and windows", rows: [
    { label: "Show Home", keys: ["⌘T"] }, { label: "Close tab", keys: ["⌘W"] },
    { label: "Show all tabs", keys: ["⇧⌘\\"] }, { label: "Pick a tab", keys: ["⌘1"], alt: ["⌘9"] },
  ] },
  { title: "Finding a canvas", rows: [
    { label: "Search", keys: ["⌘K"] }, { label: "Search canvases", keys: ["/"] },
    { label: "Open project…", keys: ["⌘O"] }, { label: "Version history", keys: ["⌥⌘H"] },
  ] },
  { title: "Canvas", rows: [
    { label: "Zoom in", keys: ["⌘+"] }, { label: "Zoom out", keys: ["⌘−"] },
    { label: "Zoom to fit", keys: ["⌘0"] }, { label: "Actual size", keys: ["⇧0"] },
  ] },
  { title: "Panels and AI", rows: [
    { label: "Hide panels", keys: ["⌘\\"] }, { label: "Ask AI", keys: ["⌘/"] },
    { label: "Comments", keys: ["⇧⌘M"] }, { label: "Settings…", keys: ["⌘,"] },
  ] },
  { title: "Objects", rows: [
    { label: "Undo", keys: ["⌘Z"] }, { label: "Redo", keys: ["⇧⌘Z"] }, { label: "Copy", keys: ["⌘C"] },
    { label: "Duplicate", keys: ["⌘D"] }, { label: "Lock", keys: ["⇧⌘L"] }, { label: "Rename", keys: ["↵"] },
  ] },
  { title: "Timeline", rows: [{ label: "Play or pause", keys: ["space"] }] },
  { title: "Present", rows: [{ label: "Next artboard", keys: ["→"], alt: ["space"] }, { label: "Leave Present", keys: ["esc"] }] },
];

/** The Advanced fold: keys of panels kept under Advanced, with the menu path each has. */
const ADVANCED: { label: string; path: string; keys: string }[] = [
  { label: "Inspector", path: "View › Inspector", keys: "⇧⌘I" },
  { label: "Annotations", path: "View › Annotations", keys: "⇧P" },
  { label: "Reload canvas", path: "Diagnostics › Reload canvas", keys: "⌘R" },
];
const MODES = [
  { key: "V", edit: "Select", preview: "Select" },
  { key: "R", edit: "Shape, a design one", preview: "Shape, an annotation" },
  { key: "N", edit: "Sticky, in Preview", preview: "Sticky" },
];
const MOVED = [
  { was: "Actual size ⌘1", now: "⇧0", note: "⌘1–9 pick a tab" },
  { was: "Search canvases ⌘/", now: "/", note: "⌘/ asks AI" },
  { was: "N new board", now: "⌘N", note: "N is Sticky" },
];

/** Edit toolbar glyphs, left → right (CONTRACT §2) — copied verbatim from iconography.tsx GLYPHS. */
const TOOLBAR = [
  <path d="M3.5 2.5l9 4.5-4 1.3-1.5 4.2z" />,
  <path d="M5.5 9V4.5a1 1 0 0 1 2 0V8M7.5 7.5V3.5a1 1 0 0 1 2 0V8M9.5 8V4.5a1 1 0 0 1 2 0v5c0 2.5-1.7 4-4 4h-.6c-1.3 0-2.3-.6-3-1.6L2.4 9.3a1 1 0 0 1 1.6-1.2l1.5 1.7" />,
  <path d="M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" />,
  <><rect x="2.5" y="2.5" width="7" height="7" rx="1.5" /><circle cx="10.25" cy="10.25" r="3.5" /></>,
  <><path d="M10.25 3.25l2.5 2.5L6 12.5l-3.25.75.75-3.25z" /><path d="M8.75 4.75l2.5 2.5" /></>,
  <path d="M3.5 4.5V3h9v1.5M8 3v10M6.25 13h3.5" />,
  <><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.5" r="1.25" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></>,
  <><path d="M8 1.75l2.25 2.25L8 6.25 5.75 4z" /><path d="M8 9.75l2.25 2.25L8 14.25 5.75 12z" /><path d="M4 5.75l2.25 2.25L4 10.25 1.75 8z" /><path d="M12 5.75l2.25 2.25L12 10.25 9.75 8z" /></>,
  <g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="12.5" cy="8" r="1.1" /></g>,
];

function Keys({ keys, alt = [] }: { keys: string[]; alt?: string[] }) {
  return (
    <span className="so-combos">
      {keys.map((k) => <span className="kbd" key={k}>{k}</span>)}
      {alt.map((a) => <span className="so-alt" key={a}><span className="so-or">or</span><span className="kbd">{a}</span></span>)}
    </span>
  );
}

function Hi({ text, q }: { text: string; q: string }) {
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark className="so-mark">{text.slice(at, at + q.length)}</mark>{text.slice(at + q.length)}</>;
}

/* ─── Hero: the live sheet ───────────────────────────────────────────────── */
function Sheet() {
  const [open, setOpen] = useState(true);
  const [q, setQ] = useState("");
  const [adv, setAdv] = useState(false);
  const showRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const [moveFocus, setMoveFocus] = useState<"show" | "search" | null>(null);

  // Focus follows the sheet: closing hands it to "Show", opening hands it to the search field.
  useEffect(() => {
    if (moveFocus === "show") showRef.current?.focus();
    if (moveFocus === "search") searchRef.current?.focus();
    if (moveFocus) setMoveFocus(null);
  }, [moveFocus, open]);

  function close() {
    const hadFocus = !!sheetRef.current?.contains(document.activeElement);
    setOpen(false);
    if (hadFocus) setMoveFocus("show");
  }
  function show() { setOpen(true); setMoveFocus("search"); }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA");
      if (e.key === "Escape" && sheetRef.current?.contains(t)) { close(); return; }
      if (!typing && e.key === "?") show();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const needle = q.trim().toLowerCase();
  const visible = useMemo(() => GROUPS
    .map((g) => ({ ...g, rows: g.rows.filter((r) => !needle || r.label.toLowerCase().includes(needle) || g.title.toLowerCase().includes(needle)) }))
    .filter((g) => g.rows.length), [needle]);
  const count = visible.reduce((n, g) => n + g.rows.length, 0);

  return (
    <div className="stage so-hero">
      <div className="so-bg" aria-hidden="true">
        <div className="so-board"><span className="so-board-img" /><strong>Onboarding</strong><span>Three steps, one screen each.</span></div>
        <div className="sticky sticky--green so-st1">Fewer steps?</div>
        <div className="sticky sticky--sky so-st2">Use Tereza's photos</div>
        <div className="island so-pill"><span className="so-pill-dot" />Onboarding</div>
        <div className="island dock so-dock">
          {/* toolbar order (CONTRACT §2) — glyphs verbatim from iconography.tsx */}
          {TOOLBAR.map((d, i) => (
            <span className={`icon-btn${i === 0 ? " so-dock-on" : ""}`} key={i}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">{d}</svg></span>
          ))}
        </div>
      </div>

      {open ? <div className="sh-scrim" aria-hidden="true" onClick={close} /> : null}

      {open ? (
        <section ref={sheetRef} className="so-overlay so-overlay--v2" role="dialog" aria-modal="false" aria-label="Keyboard shortcuts">
          <div className="so-overlay-hd">
            <h3 className="so-title">Keyboard shortcuts</h3>
            <label className="so-find">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25l3.25 3.25" /></svg>
              <input ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a shortcut" aria-label="Find a shortcut" />
            </label>
            <button type="button" className="so-close" aria-label="Close" onClick={close}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </div>

          {count ? null : <p className="so-none">Nothing called “{q.trim()}”. Try another word.</p>}
          <div className="so-columns so-columns--3">
            {visible.map((g) => (
              <section className="so-section" key={g.title}>
                <h4 className="so-section-hd">{g.title}</h4>
                {g.note ? <p className="so-note">{g.note}</p> : null}
                <dl className="so-list">
                  {g.rows.map((r) => (
                    <div className="so-pair" key={r.label}>
                      <dt><Hi text={r.label} q={q.trim()} /></dt>
                      <dd><Keys keys={r.keys} alt={r.alt} /></dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>

          {needle ? null : (
            <div className="so-adv" data-open={adv || undefined}>
              <button type="button" className="so-adv-btn" aria-expanded={adv} onClick={() => setAdv((a) => !a)}>
                <span className="so-adv-ch" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round"><path d="M6 4.5l3.5 3.5L6 11.5" /></svg></span>
                Advanced
                <span className="so-adv-count">{ADVANCED.length} keys · {MOVED.length} moved</span>
              </button>
              {adv ? (
                <div className="so-adv-body">
                  {ADVANCED.map((r) => (
                    <div className="so-pair so-pair--adv" key={r.label}>
                      <span className="so-adv-label">{r.label}</span>
                      <span className="so-adv-path">{r.path}</span>
                      <Keys keys={[r.keys]} />
                    </div>
                  ))}
                  <h4 className="so-sub">Tool keys in each mode</h4>
                  <table className="so-modes">
                    <thead><tr><th scope="col">Key</th><th scope="col">In Edit</th><th scope="col">In Preview</th></tr></thead>
                    <tbody>
                      {MODES.map((m) => (
                        <tr key={m.key}><th scope="row"><span className="kbd">{m.key}</span></th><td>{m.edit}</td><td>{m.preview}</td></tr>
                      ))}
                    </tbody>
                  </table>
                  <h4 className="so-sub">Keys and tools that moved</h4>
                  <ul className="so-moved">
                    {MOVED.map((m) => (
                      <li className="so-mv" key={m.was}><span className="so-mv-was">{m.was}</span><span className="so-mv-now">{m.now}</span><span className="so-mv-note">{m.note}</span></li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          )}

          <div className="so-overlay-ft">
            <span>close with <span className="kbd">esc</span></span>
            <span className="so-count" role="status">{count} keys</span>
          </div>
        </section>
      ) : (
        <button type="button" ref={showRef} className="btn so-show" onClick={show}>Show the sheet <span className="kbd">?</span></button>
      )}
    </div>
  );
}

export default function ComponentsShortcutsOverlay() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Shortcuts sheet"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>The shortcuts sheet</h1>
          <p className="lede">
            Press ? and every key is on one sheet over the canvas, grouped by what you are doing.
            Type to find one. Esc closes it.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Opens with</dt><dd>? · Help › Keyboard shortcuts</dd></div>
          <div><dt>Sheet</dt><dd><span className="mono">.so-overlay--v2</span> · up to 880 wide</dd></div>
          <div><dt>Surface</dt><dd>--bg-1 · --radius-lg · --shadow-lg</dd></div>
          <div><dt>Columns</dt><dd>three, groups flow down</dd></div>
        </dl>

        <h2 data-no>The sheet<span className="h2-aside">type to find a key, open Advanced, press esc</span></h2>
        <Sheet />

        <h2 data-no>Nothing found</h2>
        <div className="stage so-none-stage">
          <div className="so-overlay so-overlay--v2 so-overlay--static">
            <div className="so-overlay-hd">
              <h3 className="so-title">Keyboard shortcuts</h3>
              <span className="so-find"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25l3.25 3.25" /></svg><span className="so-find-v">crop</span></span>
              <span className="so-close" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg></span>
            </div>
            <p className="so-none">Nothing called “crop”. Try another word.</p>
            <div className="so-overlay-ft"><span>close with <span className="kbd">esc</span></span><span className="so-count">0 keys</span></div>
          </div>
        </div>

        <div className="so-facts">
          <div><strong>A row</strong>The label is --type-sm in --fg-1; the keys sit at the right edge. One cap holds a whole chord (⇧⌘E). Two ways to do it are joined by “or”. Hover is --bg-2.</div>
          <div><strong>A group</strong>A --type-xs semibold heading in --fg-2 over a hairline. A note under it is --type-xs. Groups never break across columns.</div>
          <div><strong>Advanced</strong>A fold at the end: keys of panels kept under Advanced with their menu path, the tool keys in each mode, and the keys that moved.</div>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · shortcuts sheet</span>
        <span>From dialogs/shortcuts-overlay.jsx, search.css and actions/help.ts</span>
      </footer>
    </>
  );
}
