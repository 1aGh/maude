/**
 * SPECIMEN — components-command-palette · maude-v2
 *
 * DEMONSTRATES: Search (⌘K) exactly as shipped — `.sh-palette.sh-palette--search` on `.sh-scrim`:
 *   620 wide, 12vh from the top, --bg-2, 1 px --border-default, --radius-lg, --shadow-lg, no blur ·
 *   the field at --type-md with the search glyph in --accent-text and an esc key · rows 36 px on
 *   --radius-md · the active row --accent-muted + semibold · a canvas row wears a 32 × 22 picture,
 *   every other row a 24 px --bg-3 glyph tile · the where-path chip (22 px, --bg-3) · Ask AI last,
 *   pinned to the foot, the only tile in --accent · the footer with the key hints and the count.
 * A11Y: combobox input → listbox → role="option" rows; the count is a polite live region.
 * COMPOSITION: the palette with a query typed · two more states side by side (nothing typed with
 *   the close-match note, and no match) · three facts.
 * COPY VOICE: the app's own words — the placeholder "Search canvases, actions, or ask AI…", group
 *   titles Canvases · Actions · Tools · Settings, the footer "N results".
 * NOTES: opens with sh-pop (--dur-route). The veil is --bg-0 at 62 %. In the app the list scrolls
 *   at min(480px, 62vh).
 */
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-command-palette.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

/* ─── Icons — the maude-v2 family, 16-unit grid, 1.5 rounded stroke ───────── */
const GLYPH: Record<string, ReactNode> = {
  search: (<><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25l3.25 3.25" /></>),
  plus: <path d="M8 3v10M3 8h10" />,
  share: (<><path d="M8 9.5v-7M5.25 5.25L8 2.5l2.75 2.75" /><path d="M5 7.5h-.5A1.5 1.5 0 0 0 3 9v3a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 13 12V9a1.5 1.5 0 0 0-1.5-1.5H11" /></>),
  export: (<><path d="M8 2.5V10M5.25 7.25L8 10l2.75-2.75" /><path d="M2.75 10.5V12a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5v-1.5" /></>),
  comment: <path d="M5 2.5h6A2.5 2.5 0 0 1 13.5 5v8.5H5A2.5 2.5 0 0 1 2.5 11V5A2.5 2.5 0 0 1 5 2.5z" />,
  sticky: (<><path d="M4 2.5h8A1.5 1.5 0 0 1 13.5 4v5L9 13.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5z" /><path d="M13.5 9h-3A1.5 1.5 0 0 0 9 10.5v3" /></>),
  panels: (<><rect x="2" y="3" width="12" height="10" rx="2.5" /><path d="M10 3v10" /></>),
  history: <path d="M2.75 8A5.25 5.25 0 1 0 4.3 4.3M4.3 1.8v2.5h2.5M8 5.25V8l2 1.5" />,
  sync: <path d="M3 7.25a5 5 0 0 1 8.6-3L13 5.5M13 2.5v3h-3M13 8.75a5 5 0 0 1-8.6 3L3 10.5M3 13.5v-3h3" />,
  server: (<><rect x="2.5" y="2.75" width="11" height="4.25" rx="1.5" /><rect x="2.5" y="9" width="11" height="4.25" rx="1.5" /><path d="M5 4.9h.01M5 11.1h.01" /></>),
  logs: (<><path d="M4 2.5h5.25l2.75 2.75v8.25H4z" /><path d="M6 8h4M6 10.5h4" /></>),
  settings: (<><path d="M2.5 5h4.5M10 5h3.5M2.5 11h1.5M7 11h6.5" /><circle cx="8.5" cy="5" r="1.5" /><circle cx="5.5" cy="11" r="1.5" /></>),
  bug: <path d="M5.5 6.75a2.5 2.5 0 0 1 5 0v3a2.5 2.5 0 0 1-5 0zM8 6.75v5.5M2.75 8.5h2.75M10.5 8.5h2.75M3.5 4.75l2 1.25M12.5 4.75l-2 1.25M3.5 12.5l2-1.25M12.5 12.5l-2-1.25" />,
  branch: (<><circle cx="4.5" cy="3.75" r="1.25" /><circle cx="4.5" cy="12.25" r="1.25" /><circle cx="11.5" cy="5.75" r="1.25" /><path d="M4.5 5v6M11.5 7c0 2.5-3 2.5-7 4" /></>),
  eye: (<><path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z" /><circle cx="8" cy="8" r="1.75" /></>),
  print: (<><path d="M4.5 6V2.5h7V6M4.5 11.5h-1A1.5 1.5 0 0 1 2 10V7.5A1.5 1.5 0 0 1 3.5 6h9A1.5 1.5 0 0 1 14 7.5V10a1.5 1.5 0 0 1-1.5 1.5h-1" /><path d="M4.5 9.5h7v4h-7z" /></>),
  keys: (<><rect x="1.75" y="4" width="12.5" height="8" rx="2" /><path d="M4.5 6.75h.01M7 6.75h.01M9.5 6.75h.01M12 6.75h.01M5.25 9.5h5.5" /></>),
  /* toolbar glyphs — verbatim from iconography.tsx GLYPHS */
  select: <path d="M3.5 2.5l9 4.5-4 1.3-1.5 4.2z" />,
  hand: <path d="M5.5 9V4.5a1 1 0 0 1 2 0V8M7.5 7.5V3.5a1 1 0 0 1 2 0V8M9.5 8V4.5a1 1 0 0 1 2 0v5c0 2.5-1.7 4-4 4h-.6c-1.3 0-2.3-.6-3-1.6L2.4 9.3a1 1 0 0 1 1.6-1.2l1.5 1.7" />,
  frame: <path d="M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" />,
  shape: (<><rect x="2.5" y="2.5" width="7" height="7" rx="1.5" /><circle cx="10.25" cy="10.25" r="3.5" /></>),
  pen: (<><path d="M10.25 3.25l2.5 2.5L6 12.5l-3.25.75.75-3.25z" /><path d="M8.75 4.75l2.5 2.5" /></>),
  text: <path d="M3.5 4.5V3h9v1.5M8 3v10M6.25 13h3.5" />,
  image: (<><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.5" r="1.25" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></>),
  component: (<><path d="M8 1.75l2.25 2.25L8 6.25 5.75 4z" /><path d="M8 9.75l2.25 2.25L8 14.25 5.75 12z" /><path d="M4 5.75l2.25 2.25L4 10.25 1.75 8z" /><path d="M12 5.75l2.25 2.25L12 10.25 9.75 8z" /></>),
  file: (<><path d="M4 2.5h5.25l2.75 2.75v8.25H4z" /><path d="M9 2.5v3h3" /></>),
};

function Ic({ id, size = 16 }: { id: string; size?: number }) {
  return (
    <svg className="cp-ic" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {GLYPH[id]}
    </svg>
  );
}

/** Key caps for a shortcut string — each glyph its own cap ("⇧⌘E" → ⇧ ⌘ E). */
function Keys({ k }: { k: string }) {
  const caps = k.match(/[⌘⇧⌥⌃]|[^⌘⇧⌥⌃]+/g) ?? [];
  return (
    <span className="cp-keys">
      {caps.map((c, i) => <span className="kbd" key={i}>{c}</span>)}
    </span>
  );
}

/** One shipped row: a tile (picture for a canvas, glyph for the rest), the label, then meta / where / keys. */
function Row({ label, mark, icon, pic, meta, where, keys, active, dim }: { label: string; mark?: string; icon?: string; pic?: boolean; meta?: string; where?: string; keys?: string; active?: boolean; dim?: boolean }) {
  const at = mark ? label.toLowerCase().indexOf(mark.toLowerCase()) : -1;
  const text: ReactNode = at < 0 || !mark ? label : (
    <>{label.slice(0, at)}<mark className="sh-pal-mark">{label.slice(at, at + mark.length)}</mark>{label.slice(at + mark.length)}</>
  );
  return (
    <div className={`sh-pal-item${active ? " is-active" : ""}${dim ? " is-dim" : ""}`} role="option" aria-selected={!!active}>
      <span className={`sh-pal-icon${pic ? " sh-pal-icon--pic" : ""}`} aria-hidden="true"><Ic id={icon ?? "file"} size={pic ? 12 : 14} /></span>
      <span className="sh-pal-label">
        <span className="sh-pal-ltxt">{text}</span>
        {meta ? <span className="sh-pal-meta">{meta}</span> : null}
      </span>
      {where ? <span className="sh-pal-where">{where}</span> : null}
      {keys ? <span className="sh-pal-kbd"><Keys k={keys} /></span> : null}
    </div>
  );
}

function AskRow({ children }: { children: ReactNode }) {
  return (
    <div className="sh-pal-ask" role="presentation">
      <div className="sh-pal-item" role="option" aria-selected="false">
        <span className="sh-pal-icon sh-pal-icon--spark" aria-hidden="true"><Spark size={14} /></span>
        <span className="sh-pal-label"><span className="sh-pal-ltxt">{children}</span></span>
        <span className="sh-pal-kbd"><Keys k="⌘↵" /></span>
      </div>
    </div>
  );
}

function Field({ value }: { value: string }) {
  return (
    <div className="sh-pal-search">
      <Ic id="search" size={18} />
      <input defaultValue={value} placeholder="Search canvases, actions, or ask AI…" aria-label="Command search" role="combobox" aria-expanded="true" aria-controls="cp-list" />
      <span className="kbd">esc</span>
    </div>
  );
}

function Foot({ verb = "open", count }: { verb?: string; count: string }) {
  return (
    <div className="sh-pal-foot">
      <span className="sh-pal-hints">
        <span><span className="kbd">↑</span><span className="kbd">↓</span> move</span>
        <span><span className="kbd">↵</span> {verb}</span>
      </span>
      <span role="status" aria-live="polite">{count}</span>
    </div>
  );
}

export default function ComponentsCommandPalette() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Command palette"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Search, ⌘K</h1>
          <p className="lede">
            One field for canvases, artboards, actions, tools and settings. Each row that is not a
            canvas says where it lives in the menu. Ask AI is always the last row.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Class</dt><dd>.sh-palette--search</dd></div>
          <div><dt>Size</dt><dd>620 wide · rows 36 px</dd></div>
          <div><dt>Surface</dt><dd>--bg-2 · 1 px border · --radius-lg</dd></div>
          <div><dt>Shadow</dt><dd>--shadow-lg, no blur</dd></div>
          <div><dt>Active row</dt><dd>--accent-muted, semibold</dd></div>
        </dl>

        <h2 data-no>With a query<span className="h2-aside">“pri” typed · the first row is active</span></h2>
        <div className="stage cp-stage">
          <span className="sh-scrim" aria-hidden="true" />
          <div className="sh-palette sh-palette--search" role="dialog" aria-label="Command palette">
            <Field value="pri" />
            <div className="sh-pal-list" id="cp-list" role="listbox" aria-label="Results">
              <div className="sh-pal-group" role="presentation">Canvases</div>
              <Row label="Pricing" mark="pri" pic meta="ui · 4 artboards" active />
              <Row label="Pricing — mobile" mark="pri" pic meta="ui · 2 artboards" />
              <div className="sh-pal-group" role="presentation">Artboards</div>
              <Row label="Price table" mark="pri" icon="frame" meta="in Homepage" />
              <div className="sh-pal-group" role="presentation">Actions</div>
              <Row label="Export…" icon="export" where="Menu › File" keys="⇧⌘E" />
              <div className="sh-pal-group" role="presentation">Tools</div>
              <Row label="Print guides" mark="Pri" icon="print" where="Menu › View › Advanced" />
              <div className="sh-pal-group" role="presentation">Settings</div>
              <Row label="Private mode for AI" mark="Pri" icon="settings" where="Menu › Settings › Advanced" />
              <AskRow>Ask AI — find “pri” by what it looks like</AskRow>
            </div>
            <Foot count="6 results" />
          </div>
        </div>

        <h2 data-no>Other states</h2>
        <div className="cp-pair">
          <div>
            <div className="stage">
              <div className="sh-palette sh-palette--search">
                <Field value="" />
                <div className="sh-pal-list" role="listbox" aria-label="Results">
                  <div className="sh-pal-group" role="presentation">Recent</div>
                  <Row label="Homepage" pic meta="ui · 6 artboards" active />
                  <Row label="Onboarding" pic meta="ui · 3 artboards" />
                  <div className="sh-pal-group" role="presentation">Actions</div>
                  <Row label="New canvas" icon="plus" where="Menu › File" />
                  <Row label="Share…" icon="share" where="Menu" />
                  <Row label="Hide panels" icon="panels" where="Menu › View" keys="⌘\" />
                  <Row label="Keyboard shortcuts" icon="keys" where="Menu › Help" keys="?" />
                  <AskRow>Ask AI — describe what you want on the canvas</AskRow>
                </div>
                <Foot count="Type to search" />
              </div>
            </div>
            <p className="cp-cap">Nothing typed: recent canvases, then the actions.</p>
          </div>
          <div>
            <div className="stage">
              <div className="sh-palette sh-palette--search">
                <Field value="pricng" />
                <div className="sh-pal-note" role="status"><Ic id="search" size={14} /><span>Nothing matches exactly. <strong>Did you mean</strong> these?</span></div>
                <div className="sh-pal-list" role="listbox" aria-label="Results">
                  <div className="sh-pal-none">
                    <span className="cp-spot" aria-hidden="true"><Ic id="search" size={18} /></span>
                    <span className="sh-pal-txt">
                      <strong className="sh-pal-sit">Nothing called “pricng”</strong>
                      <span className="sh-pal-next">Try another word, or ask AI to find it.</span>
                    </span>
                  </div>
                  <div className="sh-pal-group" role="presentation">Canvases<span className="sh-pal-aside">close matches</span></div>
                  <Row label="Pricing" pic meta="ui · 4 artboards" active />
                  <AskRow>Ask AI to find “pricng” — it looks inside canvases too</AskRow>
                </div>
                <Foot count="0 results · 1 close" />
              </div>
            </div>
            <p className="cp-cap">A misspelling: the note (.sh-pal-note), the empty line (.sh-pal-none) and the close matches.</p>
          </div>
        </div>

        <div className="cp-facts">
          <div><strong>Canvas rows wear a picture</strong><span>32 × 22, --radius-sm. Every other row has a 24 px --bg-3 tile with a 14 px glyph. The tile does not change colour on the active row.</span></div>
          <div><strong>The where-path</strong><span>A 22 px chip in --bg-3 (--bg-2 on the active row) with the menu path, then the keys if the action has any.</span></div>
          <div><strong>Ask AI is last and stays in view</strong><span>Its row is pinned to the foot of the list above a hairline. Its tile is the only --accent one. ⌘↵ runs it from any row.</span></div>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · command palette</span>
        <span>.sh-scrim › .sh-palette.sh-palette--search</span>
      </footer>
    </>
  );
}

