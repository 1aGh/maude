/**
 * SPECIMEN — components-status · maude-v2
 *
 * AS SHIPPED:   The app tells state in five places, all small:
 *               1. the status word in the Share cluster (`.sh-saved`, share-cluster.css) — a 16 px
 *                  icon and ONE word, next to the faces: Saved · Syncing… · Offline — kept on this
 *                  Mac · Local project · Not saved (save-status.js WORDS, verbatim). Offline tints
 *                  the word --status-warn-text, Not saved --status-error-text; the only actions
 *                  are Retry and Compare (`.sh-share-act`). A person who cannot edit sees
 *                  "Can view" / "Can comment" in the same slot. There is NO dot on the project pill.
 *               2. the status word with a dot (`.k-sw`, `.dg-word`, `.sh-pm-status`): a 7 px dot
 *                  and a word in --type-xs --fg-1; green, warn, error, info (busy) or grey (off).
 *               3. the chip (`.chip`, 22 px, --radius-sm, --bg-3; `--accent` and `--spark` tints).
 *               4. the progress bar (`.dg-bar`, 6 px, --bg-3 track, --accent fill) and the ring
 *                  on the Exports icon while an export runs.
 *               5. the AI's face in the cluster: the spark, never a letter.
 * DEMONSTRATES: .ss-word (the cluster word, five kinds + access) · .ss-sw (dot + word) · .chip ·
 *               .ss-bar and .ss-ring · the one menu's Diagnostics submenu, whose rows end in a
 *               dot + word.
 * COMPOSITION:  hero = a state scrubber over a slice of the app: pick a state and watch only the
 *               cluster change · the six words · dot + word · chips · progress · shown vs
 *               operated · the ladder (shown → said → asked) · Menu › Diagnostics.
 * COPY VOICE:   the app's own words, exact. Never a code, a port or a stamp.
 * NOTES:        State is shown, not operated: the word is a quiet button that opens
 *               Diagnostics › Sync, nothing more. Removed from this page because the app does not
 *               draw them: the sync dot on the project pill, "Saving…" beside the artboard name,
 *               the "Connection lost" sentence under the pill, the badge on the folded AI chat.
 */
import { useState } from "react";
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-status.css";
import { Mark, Spark, SpecimenHeader } from "./_specimen-controls";

type State = "saved" | "syncing" | "offline" | "local" | "notsaved" | "access";
type Tone = "" | "warn" | "error" | "access";

const ICON: Record<string, ReactNode> = {
  cloud: <path d="M4.5 12.5h7a3 3 0 0 0 .5-5.96A4 4 0 0 0 4.3 7.2 2.7 2.7 0 0 0 4.5 12.5z" />,
  sync: <><path d="M13 8a5 5 0 0 1-8.6 3.5M3 8a5 5 0 0 1 8.6-3.5" /><path d="M11.75 2v2.75H9M4.25 14v-2.75H7" /></>,
  offline: <><path d="M4.5 12.5h7a3 3 0 0 0 .5-5.96A4 4 0 0 0 4.3 7.2 2.7 2.7 0 0 0 4.5 12.5z" /><path d="M2.5 2.5l11 11" /></>,
  laptop: <><rect x="3" y="3.5" width="10" height="7" rx="1.5" /><path d="M1.5 12.5h13" /></>,
  problem: <><path d="M8 2.5l6 10.5H2z" /><path d="M8 6.5v3M8 11.25v.01" /></>,
};

/** save-status.js WORDS and accessStatus — the words are the product's, exact. */
const STATES: { id: State; label: string; word: string; icon?: string; tone: Tone; action?: string; hover: string; means: string }[] = [
  { id: "saved", label: "Saved", word: "Saved", icon: "cloud", tone: "", hover: "Opens Diagnostics › Sync", means: "Everything is kept, and shared if the project is linked." },
  { id: "syncing", label: "Syncing", word: "Syncing…", icon: "sync", tone: "", hover: "Opens Diagnostics › Sync", means: "Changes are still on their way out." },
  { id: "offline", label: "Offline", word: "Offline — kept on this Mac", icon: "offline", tone: "warn", hover: "Under Share: Invites send when this Mac is online.", means: "No network. Nothing to fix; it syncs when you're back." },
  { id: "local", label: "Local", word: "Local project", icon: "laptop", tone: "", hover: "Opens Diagnostics › Sync", means: "Nothing is linked, so nothing can be syncing or offline." },
  { id: "notsaved", label: "Not saved", word: "Not saved", icon: "problem", tone: "error", action: "Retry", hover: "Retry, or Compare when two versions wait", means: "A write failed, or two versions wait for you. The only word that asks." },
  { id: "access", label: "Can comment", word: "Can comment", tone: "access", action: "Ask to edit", hover: "—", means: "You cannot edit this project. Ask to edit replaces Share." },
];

function Word({ s, bare }: { s: (typeof STATES)[number]; bare?: boolean }) {
  return (
    <span className={`ss-word${s.tone ? ` ss-word--${s.tone}` : ""}${bare ? " ss-word--bare" : ""}`}>
      {s.icon ? (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICON[s.icon]}</svg>
      ) : null}
      <span>{s.word}</span>
    </span>
  );
}

/** The pill's mark is decoration next to the project name — hidden from the accessibility tree. */
function PillMark({ size }: { size: number }) {
  return <span className="ss-mark" aria-hidden="true"><Mark size={size} title="" /></span>;
}

/** Dot + word (`.k-sw` in the kit; the same drawing as `.dg-word` and `.sh-pm-status`). */
const SW: { tone: string; word: string; where: string }[] = [
  { tone: "ok", word: "Up to date", where: "Green: fine, nothing to do." },
  { tone: "busy", word: "Checking…", where: "Info blue: working on it." },
  { tone: "warn", word: "3 to review", where: "Warn: wants a look, nothing is lost." },
  { tone: "error", word: "Couldn't connect", where: "Error: it failed." },
  { tone: "off", word: "Off", where: "Grey: switched off, or not known yet." },
];

/** The one menu's top level — CONTRACT §1, in order (static picture, no menu roles). */
const TOP = ["Back to Home", "|", "File ›", "Edit ›", "View ›", "Help ›", "|", "Version history|⌥⌘H", "Share…", "Export…|⇧⌘E", "|", "Diagnostics ›", "Settings…|⌘,"];
/** Menu › Diagnostics — status words, then actions, then Advanced (closed). */
const DIAG: { label: string; word?: string; keys?: string }[] = [
  { label: "Sync", word: "Up to date" }, { label: "Server", word: "Running" }, { label: "AI setup", word: "Ready" },
  { label: "|" }, { label: "Logs" }, { label: "Reload canvas", keys: "⌘R" }, { label: "Check AI setup again" },
  { label: "|" }, { label: "Advanced ›" },
];

/** Edit toolbar glyphs, left → right (CONTRACT §2) — copied verbatim from iconography.tsx GLYPHS. */
const TOOLBAR = [
  { name: "Select", d: <path d="M3.5 2.5l9 4.5-4 1.3-1.5 4.2z" /> },
  { name: "Hand", d: <path d="M5.5 9V4.5a1 1 0 0 1 2 0V8M7.5 7.5V3.5a1 1 0 0 1 2 0V8M9.5 8V4.5a1 1 0 0 1 2 0v5c0 2.5-1.7 4-4 4h-.6c-1.3 0-2.3-.6-3-1.6L2.4 9.3a1 1 0 0 1 1.6-1.2l1.5 1.7" /> },
  { name: "Frame", d: <path d="M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" /> },
  { name: "Shape", d: <><rect x="2.5" y="2.5" width="7" height="7" rx="1.5" /><circle cx="10.25" cy="10.25" r="3.5" /></> },
  { name: "Pen", d: <><path d="M10.25 3.25l2.5 2.5L6 12.5l-3.25.75.75-3.25z" /><path d="M8.75 4.75l2.5 2.5" /></> },
  { name: "Text", d: <path d="M3.5 4.5V3h9v1.5M8 3v10M6.25 13h3.5" /> },
  { name: "Image", d: <><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.5" r="1.25" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></> },
  { name: "Component", d: <><path d="M8 1.75l2.25 2.25L8 6.25 5.75 4z" /><path d="M8 9.75l2.25 2.25L8 14.25 5.75 12z" /><path d="M4 5.75l2.25 2.25L4 10.25 1.75 8z" /><path d="M12 5.75l2.25 2.25L12 10.25 9.75 8z" /></> },
  { name: "More", d: <g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="12.5" cy="8" r="1.1" /></g> },
];

export default function ComponentsStatus() {
  const [state, setState] = useState<State>("saved");
  const cur = STATES.find((s) => s.id === state) ?? STATES[0];

  return (
    <>
      <SpecimenHeader crumbs={["Components", "Status"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>State is shown, not operated.</h1>
          <p className="lede">
            Status lives in small places: one word next to the faces, a dot with a word in menus
            and sheets, a chip, a thin bar. There's nothing to press to make it go. When Maude
            needs you, the word says so and offers one action. The full detail is one menu away,
            in Diagnostics.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Cluster word</dt><dd>16 px icon · --type-xs · --fg-2</dd></div>
          <div><dt>Offline · Not saved</dt><dd>warn text · error text</dd></div>
          <div><dt>Dot + word</dt><dd>7 px dot · --type-xs · --fg-1</dd></div>
          <div><dt>Chip · bar</dt><dd>22 px · 6 px</dd></div>
        </dl>

        {/* ── Hero: the scrubber ─────────────────────────────────────────── */}
        <h2 data-no>One word next to the faces<span className="h2-aside">app · the Share cluster · pick a state</span></h2>
        <div className="ss-scrub">
          <span className="seg" role="group" aria-label="Project state">
            {STATES.map((s) => (
              <button key={s.id} type="button" aria-pressed={state === s.id} onClick={() => setState(s.id)}>{s.label}</button>
            ))}
          </span>
          <span className="ss-scrub-hover">{cur.means}</span>
        </div>
        <div className={`stage ss-hero ss-hero--${state}`}>
          <div className="ss-ab-label">Pricing</div>
          <div className="ss-board">
            <div className="ss-plans">
              <div className="ss-plan"><b>Free</b><span>For trying it out</span></div>
              <div className="ss-plan"><b>Pro</b><span>For working designers</span></div>
              <div className="ss-plan"><b>Team</b><span>For studios</span></div>
            </div>
          </div>
          <div className="sticky sticky--yellow ss-st">Annual toggle first?</div>

          <button type="button" className="island ss-pill" aria-haspopup="menu" aria-expanded="false">
            <PillMark size={22} />
            <span>Studio site</span>
            <span className="ss-vh">, Project menu</span>
            <span className="ss-caret" aria-hidden="true">⌄</span>
          </button>

          <div className="island ss-tr">
            <span className="ss-faces" role="img" aria-label="Here now: you, AI editing, Tereza">
              <span className="ss-face">M</span>
              <span className="ss-face ss-face--ai"><Spark size={12} color="var(--spark)" /></span>
              <span className="ss-face">T</span>
            </span>
            <span role="status"><Word s={cur} /></span>
            {cur.action && state !== "access" ? <button className="ss-act" type="button">{cur.action}</button> : null}
            <button className="icon-btn" type="button" aria-label="Hide panels">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2.5" /><path d="M10 3v10" /></svg>
            </button>
            <button className="btn btn--primary" type="button">{state === "access" ? "Ask to edit" : "Share"}</button>
          </div>

          <div className="island ss-ai-fold">
            <button className="icon-btn" type="button" aria-label="Open the AI chat panel">
              <Spark size={16} color="var(--spark)" />
            </button>
          </div>

          <div className="island dock ss-dock" role="toolbar" aria-label="Toolbar">
            {TOOLBAR.map((t, i) => (
              <button key={t.name} className="icon-btn" type="button" aria-pressed={t.name === "More" ? undefined : i === 0} aria-label={t.name}>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{t.d}</svg>
              </button>
            ))}
          </div>
        </div>
        <p className="ss-hero-cap">
          The canvas never moves and no banner pushes your work down. The word is a quiet button:
          a click opens Diagnostics › Sync. The AI shows as a face with the spark while it edits.
        </p>

        {/* ── Vocabulary ─────────────────────────────────────────────────── */}
        <h2 data-no>The six words<span className="h2-aside">what each looks like and what it means</span></h2>
        <div className="ss-sigs">
          {STATES.map((s) => (
            <div className="ss-sig" key={s.id}>
              <div className="ss-sig-demo">
                <span className="ss-sig-pill">
                  <Word s={s} bare />
                  {s.action && s.id !== "access" ? <span className="ss-act">{s.action}</span> : null}
                </span>
              </div>
              <strong>{s.word}</strong>
              <span>{s.means}</span>
              <dl>
                <div><dt>Colour</dt><dd>{s.tone === "warn" ? "--status-warn-text" : s.tone === "error" ? "--status-error-text" : s.tone === "access" ? "--fg-1, medium" : "--fg-2"}</dd></div>
                <div><dt>Hover</dt><dd>{s.hover}</dd></div>
              </dl>
            </div>
          ))}
        </div>

        {/* ── Dot + word ─────────────────────────────────────────────────── */}
        <h2 data-no>A dot and a word<span className="h2-aside">app · Diagnostics rows, import sheets, the design system panel</span></h2>
        <div className="ss-row3">
          <div className="island island--pad ss-swlist">
            {SW.map((w) => (
              <div className="ss-swrow" key={w.tone}>
                <span className={`ss-sw ss-sw--${w.tone}`}><i aria-hidden="true" />{w.word}</span>
                <span className="ss-swnote">{w.where}</span>
              </div>
            ))}
          </div>
          <p className="ss-note">
            A 7 px dot and a word in the smallest size. The word always carries the meaning; the
            dot only repeats it in colour, so nothing depends on colour alone. A plain value, such
            as a version number, has no dot.
          </p>
        </div>

        {/* ── Chips ──────────────────────────────────────────────────────── */}
        <h2 data-no>Chips<span className="h2-aside">app · 22 px, a label that is not pressed</span></h2>
        <div className="ss-row3">
          <div className="island island--pad ss-chips">
            <span className="chip">Draft</span>
            <span className="chip chip--accent">Pricing · Pro card</span>
            <span className="chip chip--spark"><Spark size={10} color="currentColor" />Made by AI</span>
          </div>
          <p className="ss-note">
            Plain on the control fill; the accent tint marks what you selected for the AI; the spark
            tint marks what the AI made. Medium weight, small corners, no border.
          </p>
        </div>

        {/* ── Progress ───────────────────────────────────────────────────── */}
        <h2 data-no>Progress<span className="h2-aside">app · a 6 px bar, and a ring on the Exports icon</span></h2>
        <div className="ss-row3">
          <div className="island island--pad ss-prog">
            <div className="ss-prog-row">
              <span>Sending 12 of 40 canvases</span>
              <span className="ss-bar" role="progressbar" aria-valuemin={0} aria-valuemax={40} aria-valuenow={12} aria-label="Sending canvases"><i /></span>
            </div>
            <div className="ss-prog-row ss-prog-row--ring">
              <span>Exporting Pricing.pdf</span>
              <span className="icon-btn ss-ringbtn" role="img" aria-label="Exports, 60 percent">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 10V2.75M5.25 5.25L8 2.5l2.75 2.75M3 10.5v1.75A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25V10.5" /></svg>
                <svg className="ss-ring" viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="15" /><circle cx="18" cy="18" r="15" className="ss-ring-v" strokeDasharray="56.5 100" /></svg>
              </span>
            </div>
          </div>
          <p className="ss-note">
            The bar is for work with a known end, in a sheet. The ring wraps the Exports icon in
            the Share cluster while an export runs, so you can keep working and still see it move.
          </p>
        </div>

        {/* ── Shown vs operated ──────────────────────────────────────────── */}
        <h2 data-no>Shown, not operated<span className="h2-aside">the same facts, before and after</span></h2>
        <div className="ss-compare">
          <figure className="ss-case">
            <div className="stage ss-mini">
              <div className="ss-mini-board" />
              <div className="island ss-mini-pill"><PillMark size={20} /><span>Studio site</span></div>
              <div className="island ss-mini-word"><Word s={STATES[0]} /></div>
            </div>
            <figcaption><strong className="ss-ok">Right</strong> One word next to the faces. A click opens the detail. The canvas keeps the whole window.</figcaption>
          </figure>
          <figure className="ss-case">
            <div className="stage ss-mini">
              <div className="ss-mini-board" />
              <div className="ss-oldbar" aria-hidden="true">
                <span className="ss-stamp">IDLE</span>
                <span className="ss-stamp">CANVAS</span>
                <span className="ss-chip-old">● live</span>
                <span className="ss-chip-old">⟳ hub sync</span>
                <span className="ss-chip-old">:4402</span>
                <span className="ss-chip-old">main</span>
                <span className="ss-chip-old">12 artboards</span>
              </div>
            </div>
            <figcaption><strong className="ss-bad">Wrong</strong> A docked bar of stamps and buttons. Seven things to read, two to click, none about your design.</figcaption>
          </figure>
        </div>

        {/* ── Escalation ────────────────────────────────────────────────── */}
        <h2 data-no>Shown → said → asked<span className="h2-aside">louder only when it has to be</span></h2>
        <div className="ss-ladder">
          <div className="ss-rung">
            <span className="ss-rung-n">1</span>
            <div className="ss-rung-demo"><span className="ss-sig-pill"><Word s={STATES[0]} bare /></span></div>
            <strong>Shown</strong>
            <span>A quiet word in the third text colour. You notice it if you look. Saved, Syncing…, Local project.</span>
          </div>
          <div className="ss-rung">
            <span className="ss-rung-n">2</span>
            <div className="ss-rung-demo"><span className="ss-sig-pill"><Word s={STATES[2]} bare /></span></div>
            <strong>Said</strong>
            <span>The word takes the warn colour and says where your work is. Still nothing to press.</span>
          </div>
          <div className="ss-rung">
            <span className="ss-rung-n">3</span>
            <div className="ss-rung-demo"><span className="ss-sig-pill"><Word s={STATES[4]} bare /><span className="ss-act">Compare</span></span></div>
            <strong>Asked</strong>
            <span>Only when the choice is yours to make: the error colour and one text button, Retry or Compare.</span>
          </div>
        </div>

        {/* ── Diagnostics pointer ───────────────────────────────────────── */}
        <h2 data-no>Where the full detail lives<span className="h2-aside">Menu › Diagnostics</span></h2>
        <div className="ss-diag">
          <div
            className="stage ss-diag-stage"
            role="img"
            aria-label="The one menu open on the project pill, with its Diagnostics submenu: Sync, Up to date; Server, Running; AI setup, Ready; Logs; Reload canvas; Check AI setup again; Advanced."
          >
            <div className="island ss-diag-pill"><PillMark size={22} /><span>Studio site</span><span className="ss-caret">⌄</span></div>
            <div className="ss-menus">
              <div className="ss-menu">
                {TOP.map((t, i) => {
                  if (t === "|") return <div className="ss-menu-sep" key={i} />;
                  const [label, keys] = t.split("|");
                  const sub = label.endsWith(" ›");
                  return (
                    <div className={`row-item${label === "Diagnostics ›" ? " ss-menu-diag" : ""}`} aria-current={label === "Diagnostics ›" ? "true" : undefined} key={i}>
                      {sub ? label.slice(0, -2) : label}
                      {keys ? <span className="ss-menu-k">{keys}</span> : null}
                      {sub ? <span className="ss-menu-k">›</span> : null}
                    </div>
                  );
                })}
              </div>
              <div className="ss-menu ss-menu--sub">
                {DIAG.map((d, i) =>
                  d.label === "|" ? (
                    <div className="ss-menu-sep" key={i} />
                  ) : (
                    <div className="row-item" key={i}>
                      {d.label}
                      {d.word ? <span className="ss-menu-k ss-sw ss-sw--ok"><i aria-hidden="true" />{d.word}</span> : null}
                      {d.keys ? <span className="ss-menu-k">{d.keys}</span> : null}
                    </div>
                  ),
                )}
              </div>
            </div>
          </div>
          <div className="ss-diag-side">
            <p>Diagnostics is a submenu of the one menu — Menu › Diagnostics, or type its name into Search with ⌘K. It is never part of the default view, and nothing on the canvas links to it except the menu.</p>
            <p>Status comes first, in words. Ports, the project folder and the process sit one more step down, under Advanced. Report a bug lives in Menu › Help.</p>
            <p>The old status bar's facts all moved here. None were removed — they just stopped standing between you and your work.</p>
          </div>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · status</span>
        <span>A word, a dot and a word, a chip, a bar</span>
      </footer>
    </>
  );
}
