/**
 * SPECIMEN — components-tooltips · maude-v2
 *
 * DEMONSTRATES: what ships. (1) The system tooltip — most controls carry `title=` ("Frame  F",
 *               "Ask AI ⌘/"). (2) The drawn bubble `.maude [data-tip]::after` — --bg-2, 1 px
 *               --border-default, --radius-sm, --shadow-md, --type-xs, 7 px from the control,
 *               500 ms delay, `data-tip-pos` top / left. (3) The dark tips — `.sh-tip`,
 *               `.tl-keytip`, `.sh-grip-tip` (--fg-0 fill, --bg-2 text, --radius-sm) and the
 *               larger `.v2ac-tip` (--radius-md, --type-sm, two lines).
 * COMPOSITION:  a toolbar with real titles to hover + the list of real title strings · the
 *               bubble in its three positions · the four dark tips with where each shows.
 * COPY VOICE:   the app's own strings.
 * WHEN SCAFFOLDED: universal (default-on).
 * NOTES:        There is no rich tooltip and no first-use hint bubble in the app; the tour step
 *               is in components-callout. No tooltip has an arrow.
 */
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-tooltips.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

type Tool = { id: string; label: string; key: string; d: ReactNode };

const I = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

/** The Edit toolbar, left → right (CONTRACT §2) — glyphs copied verbatim from iconography.tsx GLYPHS. */
const TOOLS: Tool[] = [
  { id: "select", label: "Select", key: "V", d: <path d="M3.5 2.5l9 4.5-4 1.3-1.5 4.2z" /> },
  { id: "hand", label: "Hand", key: "H", d: <path d="M5.5 9V4.5a1 1 0 0 1 2 0V8M7.5 7.5V3.5a1 1 0 0 1 2 0V8M9.5 8V4.5a1 1 0 0 1 2 0v5c0 2.5-1.7 4-4 4h-.6c-1.3 0-2.3-.6-3-1.6L2.4 9.3a1 1 0 0 1 1.6-1.2l1.5 1.7" /> },
  { id: "frame", label: "Frame", key: "F", d: <path d="M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" /> },
  { id: "shape", label: "Shape", key: "R", d: <><rect x="2.5" y="2.5" width="7" height="7" rx="1.5" /><circle cx="10.25" cy="10.25" r="3.5" /></> },
  { id: "pen", label: "Pen", key: "P", d: <><path d="M10.25 3.25l2.5 2.5L6 12.5l-3.25.75.75-3.25z" /><path d="M8.75 4.75l2.5 2.5" /></> },
  { id: "text", label: "Text", key: "T", d: <path d="M3.5 4.5V3h9v1.5M8 3v10M6.25 13h3.5" /> },
  { id: "image", label: "Image", key: "I", d: <><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.5" r="1.25" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></> },
  { id: "component", label: "Component", key: "⇧I", d: <><path d="M8 1.75l2.25 2.25L8 6.25 5.75 4z" /><path d="M8 9.75l2.25 2.25L8 14.25 5.75 12z" /><path d="M4 5.75l2.25 2.25L4 10.25 1.75 8z" /><path d="M12 5.75l2.25 2.25L12 10.25 9.75 8z" /></> },
  { id: "more", label: "More", key: "", d: <g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="12.5" cy="8" r="1.1" /></g> },
];

function ToolIcon({ t }: { t: Tool }) {
  return <svg viewBox="0 0 16 16" {...I} aria-hidden="true">{t.d}</svg>;
}

/** "Right panels" — iconography.tsx GLYPHS panel-right, verbatim. */
function PanelsIcon() {
  return (
    <svg viewBox="0 0 16 16" {...I} aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="2.5" /><path d="M10 3v10" />
    </svg>
  );
}

/** Real `title=` strings from the shell (corner-icons.jsx, mode-switch.jsx, share-cluster.jsx, dock.jsx). */
const TITLES = [
  { where: "A toolbar tool", says: "Frame  F" },
  { where: "The AI spark", says: "Ask AI ⌘/" },
  { where: "A panel icon while panels are hidden", says: "Canvases (⌘\\ shows all panels)" },
  { where: "A panel's hide button", says: "Hide Layers" },
  { where: "Share with no canvas open", says: "Open a canvas to share it" },
  { where: "The × on a callout", says: "Dismiss" },
];

const DARK = [
  { cls: ".sh-tip", where: "Under Share while this Mac is offline", el: <span className="sh-tip">Invites send when this Mac is online.</span> },
  { cls: ".tl-keytip", where: "Above Play in the timeline", el: <span className="tl-keytip">Play — tap <kbd className="kbd">space</kbd><span className="tl-keytip-dim">hold space and drag to pan</span></span> },
  { cls: ".sh-grip-tip", where: "Beside a panel's resize handle while it is held or focused", el: <span className="sh-grip-tip">Drag · double-click resets · ← → move 8</span> },
  { cls: ".v2ac-tip", where: "At the pointer when a view-only person tries to edit", el: <span className="v2ac-tip"><span className="v2ac-tip-t">You can look at Pricing, not change it.</span><span className="v2ac-tip-s">Ask to edit, top right, sends a request to its owner.</span></span> },
];

export default function ComponentsTooltips() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Tooltips"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Tooltips</h1>
          <p className="lede">
            Most controls in Maude name themselves with the system tooltip. A few small icon buttons
            use a drawn bubble, and four places show a dark tip that says more than a name.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Default</dt><dd>the system tooltip, <span className="mono">title=</span></dd></div>
          <div><dt>Bubble</dt><dd><span className="mono">[data-tip]</span> · --bg-2 · --radius-sm</dd></div>
          <div><dt>Dark tip</dt><dd>--fg-0 fill · --bg-2 text</dd></div>
          <div><dt>Shows</dt><dd>after 500 ms · fades on --dur-soft</dd></div>
        </dl>

        <h2 data-no>The system tooltip<span className="h2-aside">hover a tool and wait</span></h2>
        <div className="stage tt-sys">
          <div className="island dock tt-dock" role="toolbar" aria-label="Toolbar">
            {TOOLS.filter((t) => t.id !== "more").map((t) => (
              <button key={t.id} className="icon-btn" type="button" aria-pressed={t.id === "select"} aria-label={t.label} title={`${t.label}  ${t.key}`}>
                <ToolIcon t={t} />
              </button>
            ))}
          </div>
          <div className="island tt-ai-fold">
            <button className="icon-btn" type="button" aria-label="Ask AI" title="Ask AI ⌘/"><Spark size={16} color="var(--spark)" /></button>
          </div>
        </div>
        <div className="tt-titles">
          {TITLES.map((t) => (
            <div key={t.where}><span>{t.where}</span><strong>{t.says}</strong></div>
          ))}
        </div>

        <h2 data-no>The bubble<span className="h2-aside">small icon buttons in the panels</span></h2>
        <div className="stage tt-bub">
          <div className="island tt-bub-row">
            <span className="tt-bub-t">Canvases</span>
            <button className="icon-btn is-shown" type="button" aria-label="New folder" data-tip="New folder"><svg viewBox="0 0 16 16" {...I} aria-hidden="true"><path d="M2.5 4.5a1 1 0 0 1 1-1h2.75l1.5 1.5h4.75a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" /><path d="M8 7.5v3M6.5 9h3" /></svg></button>
            <button className="icon-btn" type="button" aria-label="Refresh tree" data-tip="Refresh tree · ⇧⌘R"><svg viewBox="0 0 16 16" {...I} aria-hidden="true"><path d="M3 7.25a5 5 0 0 1 8.6-3L13 5.5M13 2.5v3h-3" /></svg></button>
          </div>
          <div className="island tt-bub-row tt-bub-row--low">
            <span className="tt-bub-t">Assets</span>
            <button className="icon-btn is-shown" type="button" aria-label="Add files" data-tip="Add files…" data-tip-pos="top"><svg viewBox="0 0 16 16" {...I} aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg></button>
            <button className="icon-btn is-shown" type="button" aria-label="Generate an image" data-tip="Generate an image" data-tip-pos="left"><PanelsIcon /></button>
          </div>
        </div>
        <div className="tt-facts">
          <div><strong>Surface</strong>--bg-2 with a 1 px --border-default line, --radius-sm, --shadow-md. Text is --type-xs in --fg-0, one line.</div>
          <div><strong>Place</strong>7 px below the control, centred. <span className="mono">data-tip-pos="top"</span> puts it above; <span className="mono">"left"</span> puts it beside, for the bottom and right edges.</div>
          <div><strong>Timing</strong>Shows 500 ms after hover or keyboard focus, fades in on --dur-soft, and leaves at once.</div>
        </div>

        <h2 data-no>Dark tips<span className="h2-aside">when a name is not enough</span></h2>
        <div className="tt-dark">
          {DARK.map((d) => (
            <div className="tt-dark-cell" key={d.cls}>
              <div className="tt-dark-demo">{d.el}</div>
              <span className="mono">{d.cls}</span>
              <span>{d.where}</span>
            </div>
          ))}
        </div>
        <div className="tt-facts">
          <div><strong>Surface</strong>--fg-0 fill with --bg-2 text, --radius-sm, 4 × 8 padding, --type-xs medium. No arrow.</div>
          <div><strong>The view-only tip</strong>is larger: --radius-md, 8 × 12 padding, --type-sm, up to 280 wide, with a second line at 72 % opacity.</div>
          <div><strong>Keys</strong>A key inside a dark tip is an outlined cap in the tip's own text colour.</div>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · tooltips</span>
        <span>From floating-panels.css, share-cluster.css, timeline.css and access.css</span>
      </footer>
    </>
  );
}
