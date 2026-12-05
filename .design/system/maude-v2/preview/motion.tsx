/**
 * SPECIMEN — motion · maude-v2
 *
 * The written spec is ../MOTION.md — this page shows it and must not contradict it.
 *
 * DEMONSTRATES: --dur-flip · --dur-soft · --dur-panel · --dur-route · --dur-spring ·
 *               --ease-out · --ease-in-out · --ease-spring · the reduced-motion contract ·
 *               the illustration build (./_pencil: Illo play · schedule · total · TEMPO · BUDGET · ORDER).
 * COMPOSITION:  every part is tagged with its status —
 *   Chrome motion (Shipped): a panel folding into its icon, every token with its live value and a
 *     live demo on that token, the three eases drawn from the tokens, the five rules, the drift
 *     found in the app's styles, and what reduced motion does.
 *   The illustration build (Built in the design system): one scene that builds, with Replay and the
 *     stage timeline; the six stages with tempo and budget read from the engine.
 *   The score (Built / Specified): the seven beats, the feeling table, each scene's punchline.
 *   Orchestration with GSAP (Specified): CSS vs GSAP, the timeline code, the label timeline.
 *     `gsap` is not a dependency — nothing here imports it.
 *   Sound (Specified): the six sounds; each Play button synthesises it with Web Audio, on click only.
 *   Haptics (Specified, not built): the three patterns and the rules.
 * COPY VOICE:   plain; says what ships, what is built here and what is only written down.
 *
 * TOOLING (DDR-049): the duration demos are <MotionDemo role> from @maude/canvas-lib; the fold drives
 * canvas-lib's `motion` export with values read from the tokens. The spring row and the ease runners
 * are CSS transitions that name the tokens (motion.css). No keyframe rules in this file or in
 * motion.css; the build's keyframes belong to the engine (./_pencil.css).
 *
 * ANIMATION SAFETY: every demo sits in a clipped stage (overflow: hidden). Transform + opacity only.
 *   The drawing builds once and then idles (boil + pointer answers).
 *
 * REDUCED MOTION: <ReducedMotionToggle> flips data-reduced-motion on <html>; motion.css collapses every
 *   --dur-* to 1 ms (the ONE allowed set of !important overrides), the loops stop, MotionDemo tiles
 *   render at rest and the drawing is shown built. Sound is not muted by reduced motion
 *   (MOTION.md §5 rule 6) — it only ever starts on a click.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import "./_layout.css";
import "./illustration.css";
import "./motion.css";
import { MotionDemo, useMotionTokens, useReducedMotion, motion } from "@maude/canvas-lib";
import { Mark, SpecimenHeader, ReducedMotionToggle } from "./_specimen-controls";
import { BUDGET, Illo, ORDER, PencilDefs, TEMPO, schedule, total } from "./_pencil";
import type { Part, Stage } from "./_pencil";
import { SCENES } from "./_illo-scenes";

/* ─── Status ─────────────────────────────────────────────────────────────── */

type Status = "shipped" | "built" | "spec";
const STATUS: Record<Status, string> = { shipped: "Shipped", built: "Built in the design system", spec: "Specified" };
const St = ({ s, children }: { s: Status; children?: ReactNode }) => <span className={`st st--${s}`}>{children ?? STATUS[s]}</span>;

/* ─── Token readers ──────────────────────────────────────────────────────── */

type Bezier = [number, number, number, number];
type Stop = { v: number; p: number };

const FALLBACK_OUT: Bezier = [0.25, 0.8, 0.25, 1];
const FALLBACK_IN_OUT: Bezier = [0.45, 0, 0.2, 1];
const FALLBACK_SPRING = "linear(0, 0.24 8%, 0.62 19%, 0.93 32%, 1.045 45%, 1.03 57%, 0.997 74%, 1)";

function bezierOf(raw: string | undefined, fallback: Bezier): Bezier {
  const m = /cubic-bezier\(([^)]+)\)/.exec(raw ?? "");
  if (!m) return fallback;
  const n = m[1].split(",").map((s) => Number.parseFloat(s.trim()));
  return n.length === 4 && n.every(Number.isFinite) ? (n as Bezier) : fallback;
}

/** Parses a CSS linear() easing into stops (missing percentages spread evenly, per spec). */
function stopsOf(raw: string): Stop[] {
  const m = /linear\((.*)\)/s.exec(raw);
  if (!m) return stopsOf(FALLBACK_SPRING);
  const pts = m[1].split(",").map((chunk) => {
    const [v, p] = chunk.trim().split(/\s+/);
    return { v: Number.parseFloat(v), p: p ? Number.parseFloat(p) / 100 : Number.NaN };
  });
  if (pts.length < 2 || pts.some((s) => !Number.isFinite(s.v))) return stopsOf(FALLBACK_SPRING);
  if (!Number.isFinite(pts[0].p)) pts[0].p = 0;
  if (!Number.isFinite(pts[pts.length - 1].p)) pts[pts.length - 1].p = 1;
  for (let i = 1; i < pts.length - 1; i++) {
    if (Number.isFinite(pts[i].p)) continue;
    let j = i;
    while (!Number.isFinite(pts[j].p)) j++;
    const a = pts[i - 1].p;
    const b = pts[j].p;
    for (let k = i; k < j; k++) pts[k].p = a + ((b - a) * (k - i + 1)) / (j - i + 1);
  }
  return pts;
}

function msOf(raw: string, fallback: number) {
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return raw.endsWith("ms") ? n : raw.endsWith("s") ? n * 1000 : n;
}

/** --dur-spring + --ease-spring, re-read when the theme or the reduced-motion preview flips. */
function useSpringTokens() {
  const read = () => {
    if (typeof document === "undefined") return { ms: 420, stops: stopsOf(FALLBACK_SPRING) };
    const cs = getComputedStyle(document.documentElement);
    return {
      ms: msOf(cs.getPropertyValue("--dur-spring").trim(), 420),
      stops: stopsOf(cs.getPropertyValue("--ease-spring").trim() || FALLBACK_SPRING),
    };
  };
  const [snap, setSnap] = useState(read);
  useEffect(() => {
    setSnap(read());
    const obs = new MutationObserver(() => setSnap(read()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-reduced-motion"] });
    return () => obs.disconnect();
  }, []);
  return snap;
}

/** True when the OS asks for less motion OR the specimen toggle previews it. */
function useReducedPreview() {
  const os = useReducedMotion();
  const [attr, setAttr] = useState(false);
  useEffect(() => {
    const el = document.documentElement;
    const read = () => setAttr(el.dataset.reducedMotion === "true");
    read();
    const obs = new MutationObserver(read);
    obs.observe(el, { attributes: true, attributeFilter: ["data-reduced-motion"] });
    return () => obs.disconnect();
  }, []);
  return Boolean(os) || attr;
}

/** A two-state loop: holds `on` for onMs, off for offMs. Stops when `run` is false. */
function useLoop(onMs: number, offMs: number, run: boolean, startOn = true) {
  const [on, setOn] = useState(startOn);
  useEffect(() => {
    if (!run) return;
    const id = window.setTimeout(() => setOn((v) => !v), on ? onMs : offMs);
    return () => window.clearTimeout(id);
  }, [on, run, onMs, offMs]);
  return [on, setOn] as const;
}

/* ─── Icons (1.5px rounded stroke) ───────────────────────────────────────── */

function PanelsIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <rect x="2" y="3" width="12" height="10" rx="2.2" />
      <line x1="10" y1="3" x2="10" y2="13" />
    </svg>
  );
}
function PointerIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d="M4 3l9 4.5-4 1.2L8 13z" />
    </svg>
  );
}

/* The two toolbars, in CONTRACT §2 order — Edit (tools that make things inside artboards) and Preview
   (annotation only). Glyphs verbatim from iconography.tsx. The tool you're holding is muted azure
   (Share is the one solid azure). */
const GLYPH: Record<string, ReactNode> = {
  Select: <path d="M3.5 2.5l9 4.5-4 1.3-1.5 4.2z" />,
  Hand: <path d="M5.5 9V4.5a1 1 0 0 1 2 0V8M7.5 7.5V3.5a1 1 0 0 1 2 0V8M9.5 8V4.5a1 1 0 0 1 2 0v5c0 2.5-1.7 4-4 4h-.6c-1.3 0-2.3-.6-3-1.6L2.4 9.3a1 1 0 0 1 1.6-1.2l1.5 1.7" />,
  Frame: <path d="M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" />,
  Shape: <><rect x="2.5" y="2.5" width="7" height="7" rx="1.5" /><circle cx="10.25" cy="10.25" r="3.5" /></>,
  Pen: <><path d="M10.25 3.25l2.5 2.5L6 12.5l-3.25.75.75-3.25z" /><path d="M8.75 4.75l2.5 2.5" /></>,
  Text: <path d="M3.5 4.5V3h9v1.5M8 3v10M6.25 13h3.5" />,
  Image: <><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.5" r="1.25" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></>,
  Component: <><path d="M8 1.75l2.25 2.25L8 6.25 5.75 4z" /><path d="M8 9.75l2.25 2.25L8 14.25 5.75 12z" /><path d="M4 5.75l2.25 2.25L4 10.25 1.75 8z" /><path d="M12 5.75l2.25 2.25L12 10.25 9.75 8z" /></>,
  Sticky: <><path d="M4 2.5h8A1.5 1.5 0 0 1 13.5 4v5L9 13.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5z" /><path d="M13.5 9h-3A1.5 1.5 0 0 0 9 10.5v3" /></>,
  Comment: <path d="M5 2.5h6A2.5 2.5 0 0 1 13.5 5v8.5H5A2.5 2.5 0 0 1 2.5 11V5A2.5 2.5 0 0 1 5 2.5z" />,
  Marker: <><path d="M10.75 2.75l2.5 2.5-6 6-2.5-2.5z" /><path d="M4.75 8.75L3 13l4.25-1.75" /></>,
  Arrow: <path d="M3 13L13 3M7.5 3H13v5.5" />,
  Stickers: <><circle className="mo-stamp-disc" cx="8" cy="8" r="5.75" /><path d="M5.6 9.4a2.9 2.9 0 0 0 4.8 0" /><path d="M6.1 6.4h.01M9.9 6.4h.01" strokeWidth={2} /></>,
  Section: <><path d="M2.5 5V3.5a1 1 0 0 1 1-1H5M11 2.5h1.5a1 1 0 0 1 1 1V5M13.5 11v1.5a1 1 0 0 1-1 1H11M5 13.5H3.5a1 1 0 0 1-1-1V11" /><path d="M5.5 6h5" /></>,
};
const EDIT_TOOLS = ["Select", "Hand", "Frame", "Shape", "Pen", "Text", "Image", "Component"];
const PREVIEW_TOOLS = ["Hand", "Sticky", "Comment", "Marker", "Arrow", "Shape", "Text", "Stickers", "Section"];

const Glyph = ({ t }: { t: string }) => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{GLYPH[t]}</svg>
);

/** Preview's tools are the playful exception (kit Toolbar mode="annotate"): a size bigger, and each may wear the
 *  object colour of what it makes — the sticky's note, the marker's ink, the Stickers yellow disc. */
function AnnotateIcon({ t }: { t: string }) {
  if (t === "Sticky") return <span className="mo-ad-note" />;
  if (t === "Marker") return <span className="mo-ad-mk"><Glyph t={t} /><i className="mo-ad-ink" /></span>;
  return <span className={t === "Stickers" ? "mo-ad-stamp" : "mo-ad-ic"}><Glyph t={t} /></span>;
}

function Toolbar({ className, active = "Select", only, mode = "edit" }: { className: string; active?: string; only?: string[]; mode?: "edit" | "preview" }) {
  const set = mode === "preview" ? PREVIEW_TOOLS : EDIT_TOOLS;
  const tools = only ? set.filter((t) => only.includes(t)) : set;
  const preview = mode === "preview";
  return (
    <div className={`island dock mo-toolbar${preview ? " mo-adock" : ""} ${className}`} role="toolbar" aria-label={preview ? "Preview toolbar" : "Toolbar"}>
      {tools.map((t, i) => (
        <span className="mo-slot" key={t}>
          <button className={`icon-btn${preview ? " mo-ad-b" : ""}`} type="button" aria-pressed={t === active} aria-label={t}>
            {preview ? <AnnotateIcon t={t} /> : <Glyph t={t} />}
          </button>
          {preview && i === 0 && t === "Hand" ? <span className="divider-v" /> : null}
        </span>
      ))}
    </div>
  );
}

/* ─── Hero — the island folds into its icon ──────────────────────────────── */

const LAYERS = ["Hero", "Headline", "Photo", "Pricing", "Footer"];
const STEPS = [
  { t: "You press ⌘\\", d: "or the panels icon" },
  { t: "The panel folds into its icon", d: "--dur-panel · --ease-out" },
  { t: "A quiet note says how to get it back", d: "--dur-soft, after the fold" },
  { t: "Press again — it unfolds from the same spot", d: "same path, played back" },
];

function FoldHero() {
  const tokens = useMotionTokens();
  const reduced = useReducedPreview();
  const [open, setOpen] = useLoop(2800, 2000, !reduced);
  // Less motion: stop on the open state, so the panel rests visible; the button still toggles it.
  useEffect(() => {
    if (reduced) setOpen(true);
  }, [reduced, setOpen]);
  const panelS = (tokens.durations["--dur-panel"] ?? 220) / 1000;
  const softS = (tokens.durations["--dur-soft"] ?? 160) / 1000;
  const easeOut = bezierOf(tokens.easings["--ease-out"], FALLBACK_OUT);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);

  const active = open ? [3] : [0, 1, 2];

  return (
    <>
      <div className="stage mo-hero">
        <div className="mo-board">
          <div className="mo-board-img" />
          <div className="mo-board-body"><strong>We design calm software.</strong><span>A small studio in Brno.</span></div>
        </div>
        <div className="sticky sticky--yellow mo-hst1">Bigger photo in the hero?</div>
        <div className="sticky sticky--green mo-hst2">Move the CTA up</div>

        <div className="island mo-pill"><Mark size={22} /><span>Studio site</span></div>

        <div className="island mo-tr">
          <button
            className="icon-btn"
            type="button"
            aria-pressed={open}
            aria-label={open ? "Hide panels" : "Show panels"}
            aria-keyshortcuts="Meta+Backslash"
            onClick={() => setOpen((v) => !v)}
          >
            <PanelsIcon />
          </button>
          <button className="btn btn--primary" type="button">Share</button>
        </div>

        <motion.div
          className="island island--pad mo-panel"
          aria-hidden={!open}
          style={{ transformOrigin: "calc(100% - 84px) -28px" }}
          initial={false}
          animate={{ scale: open ? 1 : 0.12, opacity: open ? 1 : 0 }}
          transition={{ duration: reduced ? 0 : panelS, ease: easeOut }}
        >
          <p className="island-title">Layers</p>
          {LAYERS.map((l, i) => (
            <div className="row-item" key={l} aria-current={i === 0 ? "true" : undefined}>
              <span className={`thumb mo-th-${i % 4}`} />
              {l}
            </div>
          ))}
        </motion.div>

        <motion.div
          className="island mo-note"
          role="status"
          initial={false}
          animate={{ opacity: open ? 0 : 1, y: open ? 6 : 0 }}
          transition={{ duration: reduced ? 0 : softS, ease: easeOut, delay: open || reduced ? 0 : panelS }}
        >
          Panels hidden. Press <span className="kbd">⌘</span><span className="kbd">\</span> to bring them back.
        </motion.div>

        <Toolbar className="mo-dock" />
      </div>

      <ol className="mo-steps" aria-label="What happens">
        {STEPS.map((s, i) => (
          <li key={s.t} data-active={active.includes(i) ? "true" : undefined}>
            <strong>{s.t}</strong>
            <span>{s.d}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

/* ─── The tokens, each with a live demo ──────────────────────────────────── */

type Role = "flip" | "soft" | "panel" | "route";

const DURS: { tok: string; role?: Role; use: string; where: string }[] = [
  { tok: "--dur-flip", role: "flip", use: "Hover, press, a switch, a colour change", where: "buttons, rows, the theme switch" },
  { tok: "--dur-soft", role: "soft", use: "Tooltips, small fades, a menu opening", where: "with --ease-out, the most used pair in the app" },
  { tok: "--dur-panel", role: "panel", use: "Panels, sheets, the command palette", where: "panels enter and fold on --ease-out" },
  { tok: "--dur-route", role: "route", use: "Moving between views. Nothing in chrome is slower", where: "canvas switch, project tab" },
  { tok: "--dur-spring", use: "The one spring: a sticky note landing", where: "only with --ease-spring; the notes of an empty state" },
];

function Payload({ role }: { role: Role }) {
  if (role === "flip") return <span className="mo-pl-icon"><PointerIcon /></span>;
  if (role === "soft") return <span className="mo-pl-tip">Share</span>;
  if (role === "panel") return <span className="mo-pl-panel"><span className="mo-pl-line" /><span className="mo-pl-line mo-pl-line--short" /></span>;
  return <span className="mo-pl-board"><span /></span>;
}

function Tokens() {
  const tokens = useMotionTokens();
  const reduced = useReducedPreview();
  const spring = useSpringTokens(); // --dur-spring is an alias, so it is read from the computed style
  const [landed] = useLoop(1500, 500, !reduced);
  return (
    <div className="mo-tokens">
      {DURS.map((d) => (
        <div className="mo-token" key={d.tok}>
          <code>{d.tok}</code>
          <span className="mo-token-ms">{Math.round(d.role ? (tokens.durations[d.tok] ?? 0) : spring.ms)} ms</span>
          <span className="mo-token-use">{d.use}<small>{d.where}</small></span>
          <div className="mo-stage">
            {d.role ? (
              reduced ? (
                /* Less motion: the payload at rest — no remount, no last-keyframe freeze. */
                <div className="motion-demo" data-role={d.role}><div className="motion-demo__target"><Payload role={d.role} /></div></div>
              ) : (
                <MotionDemo role={d.role} loop="always"><Payload role={d.role} /></MotionDemo>
              )
            ) : (
              <span className="mo-pl-sticky" data-on={String(landed || reduced)}>Idea</span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

const RULES: [string, string][] = [
  ["Answer at once", "Feedback starts within one frame. Chrome motion ends within 280 ms."],
  ["Transform and opacity", "Never animate width, height, top or left."],
  ["One thing at a time", "A list staggers by 24–48 ms, to at most six rows."],
  ["Leave faster", "Exits use --dur-flip or --dur-soft."],
  ["Less motion", "Every duration collapses to 1 ms. Nothing is hidden, it just stops travelling."],
];

/** Checked against apps/studio/client and site/ on 2026-12-05. */
const DRIFT: { what: string; where: string; fix: string }[] = [
  { what: "An undefined token, --dur-fast", where: "client/v2/link-server/link-server.css — its 120 ms fallback and a bare `ease` are what run", fix: "--dur-flip · --ease-out" },
  { what: "Layout properties are animated", where: ".sh-sidebar in v2/shell/floating-panels.css moves width and flex-basis on --dur-panel · --ease-in-out; a section in inspector.css moves grid-template-rows", fix: "Rule 2: transform only. Floating panels already enter and fold on --ease-out" },
  { what: "Loops timed in literal seconds", where: "left-panel.css and export.css (1.2 s), help.css (1.4 s)", fix: "A multiple of a token, as empty.css does: calc(var(--dur-panel) * 6)" },
  { what: "The site's keyframes use literal seconds", where: "site/app/site-v2.css, 18 animations", fix: "Read the same tokens" },
];

/* ─── The build ──────────────────────────────────────────────────────────── */

type Span = { name: string; left: number; width: number; from: number };

/** Where each stage starts and ends on the clock of a scene (ms from `schedule`). */
function spans(parts: Part[], end: number): Span[] {
  const sch = schedule(parts);
  return ORDER.map((stage) => {
    const mine = sch.filter((_, i) => parts[i].stage === stage);
    if (!mine.length) return null;
    const from = Math.min(...mine.map((m) => m.at));
    const to = Math.max(...mine.map((m) => m.at + m.dur));
    return { name: stage as string, from, left: (from / end) * 100, width: ((to - from) / end) * 100 };
  }).filter((s): s is Span => s !== null);
}

const STAGE_WHAT: Record<Stage, string> = {
  construction: "The dot grid, dabbed in",
  colour: "Flat blocks settle from up-left, one object at a time",
  contour: "The outline of each object, at the speed of a hand",
  detail: "Handwriting, creases, small things",
  hatch: "Shading breathes in; objects get weight",
  accent: "The one mark the scene is about",
};

const PLAYABLE = ["canvas", "ai", "done"] as const;

function Player() {
  const reduced = useReducedPreview();
  const [run, setRun] = useState(0);
  const [name, setName] = useState<(typeof PLAYABLE)[number]>("canvas");
  const s = SCENES.find((x) => x.name === name) ?? SCENES[0];
  const parts = s.build();
  const end = total(parts);
  return (
    <div className="ill-player">
      <div className="ill-player-hd">
        <strong>{s.title}</strong>
        <span className="seg" role="group" aria-label="Scene">
          {PLAYABLE.map((n) => (
            <button key={n} type="button" aria-pressed={name === n} onClick={() => { setName(n); setRun((r) => r + 1); }}>
              {SCENES.find((x) => x.name === n)?.title}
            </button>
          ))}
        </span>
        <span className="chip">{(end / 1000).toFixed(1)} s</span>
        <button type="button" className="btn btn--sm" onClick={() => setRun((r) => r + 1)}>Replay</button>
      </div>
      <div className="ill-player-body">
        <Illo key={`${name}-${run}`} parts={parts} play={!reduced} className={reduced ? "" : "illo--alive illo--boil"} width="100%" title={s.title} />
        <div>
          <p><strong>The feeling.</strong> {s.feeling}.</p>
          <p>Lines are revealed along their own centre line, so a tapered stroke grows the way it was drawn. Colour settles, shading fades in. After the build the line keeps boiling and each object answers the pointer.</p>
          <p>With reduced motion the scene is simply there, finished.</p>
        </div>
      </div>
      <div className="ill-track" aria-hidden="true">
        {spans(parts, end).map((sp) => (
          <span key={sp.name} className={`ill-seg ill-seg--${sp.name}`} style={{ left: `${sp.left}%`, width: `${sp.width}%` }}>{sp.name}</span>
        ))}
      </div>
      <div className="ill-track-ms"><span>0 ms</span><span>{Math.round(end)} ms</span></div>
    </div>
  );
}

/* ─── The score ──────────────────────────────────────────────────────────── */

const BEATS: [string, string, string][] = [
  ["0 · Stillness", "150–300 ms of almost nothing; only the grid", "Without the quiet, nothing reads as an arrival"],
  ["1 · Anticipation", "Colour settles first, with no lines", "The eye gets a shape and a question"],
  ["2 · The work", "Contour, object by object, back to front, at one speed", "A hand never draws everything at once"],
  ["3 · Release", "Detail and shading arrive quicker and overlap", "The scene gets heavy and real"],
  ["4 · The held beat", "260 ms of nothing before the accent", "This pause is where the feeling is made"],
  ["5 · The punchline", "One mark, drawn slower and with pressure", "The reason for the scene"],
  ["6 · Alive", "The line boils (three takes, 7 fps); objects answer the pointer", "It stays a drawing, not a file"],
];

const FEELINGS: string[][] = [
  ["Invitation (empty canvas)", "Long", "Calm, even", "Normal", "Slow first line of the pencil"],
  ["Surprise (AI is ready)", "Short", "Quick", "Long", "Spark lands hard, then colour leaves it"],
  ["Relief (all done)", "Normal", "Calm", "Short", "The tick in one stroke, then confetti"],
  ["Calm (offline)", "Long", "Slow", "None", "The plane's trail, drawn last and slowly"],
];

const PUNCH: string[][] = [
  ["Empty canvas", "The pencil's first line, then three rays", "Pencil lifts on hover; notes tilt"],
  ["AI is ready", "The spark, then the draft in the spark's colour", "Spark turns; the cursor steps aside"],
  ["No results", "The question mark, written last", "The lens follows the pointer a few px"],
  ["No comments yet", "Three dots in the second bubble, one by one", "Bubbles lean toward each other"],
  ["No images", "Two pieces of tape, pressed on", "The photo straightens on hover"],
  ["All done", "The tick in one stroke, then confetti outward", "The pile fans out on hover"],
  ["Offline", "The plane, nose drawn last", "The plane drifts 10 px along its heading"],
  ["Trash", "The ball in the air and its arc", "A ball hops on hover"],
];

/* ─── GSAP (a spec — gsap is not imported anywhere) ──────────────────────── */

const TIMELINE_CODE = `const sch = schedule(parts);                      // the same numbers the CSS build uses
const tl = gsap.timeline({ paused: true, defaults: { ease: "power2.out" } });

ORDER.forEach((stage) => tl.addLabel(stage, firstAt(stage) / 1000));

parts.forEach((part, i) => {
  const at = sch[i].at / 1000, dur = sch[i].dur / 1000;
  if (part.d) tl.fromTo(mask(i), { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: dur, ease: "power1.inOut" }, at);
  else tl.from(node(i), { autoAlpha: 0, x: -5, y: -7, scale: 0.97, duration: dur }, at);
});

tl.addLabel("held", "accent-=0.26")               // beat 4: sound and haptics hang on these labels
  .addLabel("alive", ">")
  .call(() => startBoil(svg), [], "alive");`;

const GSAP_RULES: [string, string][] = [
  ["Labels are the contract.", "Sound, haptics and a parent timeline hang on labels, never on seconds."],
  ["One timeline per scene; a master timeline for a sequence.", "Scenes overlap by 300–500 ms so the page never stands still between two drawings."],
  ["Mood is timeScale, plus the two rests.", "Marketing plays at 0.85; an in-app answer at 1.25. Individual marks are not re-timed."],
  ["Scroll.", "ScrollTrigger scrubs between construction and accent; alive starts only when the scene is fully in view and stops when it leaves."],
  ["After the build,", "pointer answers are short tweens on the object, 420 ms on the spring. The boil is a stepped swap of three filters, not a tween."],
  ["Reduced motion:", "tl.progress(1) at once, no boil, pointer answers off."],
  ["Video:", "drive the timeline with tl.time(frame / fps) so an export is frame-exact."],
];

/** The eight labels on the clock of one scene: the six stages from `schedule`, `held` before the accent, `alive` at the end. */
function LabelTimeline() {
  const parts = SCENES[0].build();
  const built = total(parts);
  const end = built + 700; // room to show `alive` after the build
  const stages = spans(parts, end);
  const accent = stages.find((s) => s.name === "accent");
  const held = accent ? TEMPO.accent.rest : 0;
  const all: Span[] = [
    ...stages,
    ...(accent ? [{ name: "held", from: accent.from - held, left: ((accent.from - held) / end) * 100, width: (held / end) * 100 }] : []),
    { name: "alive", from: built, left: (built / end) * 100, width: 100 - (built / end) * 100 },
  ].sort((a, b) => a.from - b.from);
  return (
    <div className="mo-labels">
      <div className="mo-flags" aria-hidden="true">
        {all.map((sp, i) => <span key={sp.name} className="mo-flag" data-up={String(i % 2 === 1)} style={{ left: `${sp.left}%` }}>{sp.name}</span>)}
      </div>
      <div className="ill-track" role="img" aria-label={`Labels in order: ${all.map((s) => s.name).join(", ")}`}>
        {all.map((sp) => <span key={sp.name} className={`ill-seg ill-seg--${sp.name}`} style={{ left: `${sp.left}%`, width: `${sp.width}%` }} />)}
      </div>
      <div className="ill-track-ms"><span>0 ms</span><span>Empty canvas · built at {Math.round(built)} ms, then alive</span></div>
      <div className="mo-hang">
        <span><b>colour</b> paper.settle</span>
        <span><b>contour → detail</b> pencil.scratch</span>
        <span><b>held</b> the scratch stops</span>
        <span><b>accent</b> tick or chime.spark · the Land haptic</span>
        <span><b>alive</b> silent</span>
      </div>
    </div>
  );
}

/* ─── Sound — Web Audio, synthesised, quiet, on click only ───────────────── */

type SoundName = "pencil.scratch" | "paper.settle" | "tape.press" | "tick" | "chime.spark" | "crumple";

const SOUNDS: { name: SoundName; when: string; what: string; len: string }[] = [
  { name: "pencil.scratch", when: "contour → detail, while a line is being drawn", what: "Filtered noise, louder with line speed", len: "As long as the line" },
  { name: "paper.settle", when: "colour, once per object", what: "A soft low tap", len: "60 ms" },
  { name: "tape.press", when: "The tape in “No images”", what: "Two short clicks", len: "40 ms each" },
  { name: "tick", when: "accent in “All done”", what: "One dry tick, then a breath", len: "120 ms" },
  { name: "chime.spark", when: "accent where the AI did something", what: "Two soft notes, a fifth apart", len: "380 ms" },
  { name: "crumple", when: "“Trash”", what: "A short, quiet crumple", len: "200 ms" },
];

/** The voice gain. Two layers of a sound can add up to about 1.4, so 0.085 keeps every peak under
 *  −18 dBFS = 0.126 (MOTION.md §5 rule 2). Measured on this page: −28 … −20 dBFS. */
const PEAK = 0.085;

/** Builds one sound into `out` starting at `t`; returns its length in seconds. */
function synth(ctx: AudioContext, name: SoundName, out: GainNode, t: number): number {
  const noise = (len: number) => {
    const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    return src;
  };
  const filter = (type: BiquadFilterType, freq: number, q = 0.8) => {
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    return f;
  };
  /** A gain that follows [time offset, level] points, from silence back to silence. */
  const env = (points: [number, number][]) => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    for (const [at, level] of points) g.gain.linearRampToValueAtTime(Math.max(0.0001, level), t + at);
    g.connect(out);
    return g;
  };
  const burst = (at: number, len: number, type: BiquadFilterType, freq: number, level: number, q = 0.8) => {
    const n = noise(len + 0.02);
    n.connect(filter(type, freq, q)).connect(env([[at, 0.0001], [at + 0.003, level], [at + len, 0.0001]]));
    n.start(t + at);
    n.stop(t + at + len + 0.02);
  };
  const tone = (at: number, len: number, freq: number, level: number, to?: number, type: OscillatorType = "sine") => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t + at);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + at + len);
    o.connect(env([[at, 0.0001], [at + 0.006, level], [at + len, 0.0001]]));
    o.start(t + at);
    o.stop(t + at + len + 0.02);
  };

  switch (name) {
    case "pencil.scratch": {
      // One 620 ms line: graphite is band-passed noise; the level follows the speed of the hand.
      const len = 0.62;
      const n = noise(len);
      const band = filter("bandpass", 2600, 0.9);
      band.frequency.setValueAtTime(2200, t);
      band.frequency.linearRampToValueAtTime(3400, t + len * 0.5);
      band.frequency.linearRampToValueAtTime(2400, t + len);
      n.connect(band).connect(env([[0.04, 0.35], [0.18, 0.8], [0.3, 0.5], [0.42, 0.9], [0.55, 0.45], [len, 0.0001]]));
      n.start(t);
      n.stop(t + len);
      return len;
    }
    case "paper.settle":
      tone(0, 0.06, 120, 0.9, 70);
      burst(0, 0.04, "lowpass", 500, 0.35);
      return 0.07;
    case "tape.press":
      burst(0, 0.04, "highpass", 2400, 0.8);
      burst(0.11, 0.04, "highpass", 2000, 0.65);
      return 0.16;
    case "tick":
      tone(0, 0.018, 1900, 0.9, 1200, "triangle");
      burst(0, 0.012, "highpass", 3000, 0.5);
      burst(0.03, 0.09, "lowpass", 900, 0.12);
      return 0.13;
    case "chime.spark":
      tone(0, 0.3, 660, 0.7);
      tone(0.1, 0.28, 990, 0.6);
      return 0.38;
    default: {
      // crumple
      const len = 0.2;
      for (let i = 0; i < 9; i++) burst((i / 9) * len * (0.8 + Math.random() * 0.2), 0.018 + Math.random() * 0.02, "bandpass", 1400 + Math.random() * 3200, 0.3 + Math.random() * 0.5, 1.4);
      return len;
    }
  }
}

function Sounds() {
  const ctxRef = useRef<AudioContext | null>(null);
  const voice = useRef<{ out: GainNode; ends: number } | null>(null);
  const [playing, setPlaying] = useState<SoundName | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => () => { void ctxRef.current?.close(); }, []);

  const play = (name: SoundName) => {
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) { setFailed(true); return; }
      const ctx = ctxRef.current ?? new Ctor();
      ctxRef.current = ctx;
      void ctx.resume();
      const t = ctx.currentTime + 0.02;
      // One voice at a time: the new sound ducks the old one, it does not stack on it (rule 3).
      if (voice.current && voice.current.ends > ctx.currentTime) {
        voice.current.out.gain.cancelScheduledValues(ctx.currentTime);
        voice.current.out.gain.setTargetAtTime(0, ctx.currentTime, 0.01);
      }
      const out = ctx.createGain();
      out.gain.value = PEAK;
      out.connect(ctx.destination);
      const len = synth(ctx, name, out, t);
      voice.current = { out, ends: t + len };
      setPlaying(name);
      window.setTimeout(() => setPlaying((p) => (p === name ? null : p)), len * 1000 + 80);
    } catch {
      setFailed(true);
    }
  };

  return (
    <>
      <p className="mo-note-row">
        Nothing plays in the app or on the site today. The Play buttons are this page's own sketch of each sound,
        synthesised on click with Web Audio, at or under −18 dBFS.{failed ? " This browser gave no audio output." : ""}
      </p>
      <table className="ill-table">
        <thead><tr><th>Name</th><th>When (label)</th><th>What it is</th><th>Length</th><th>Hear it</th></tr></thead>
        <tbody>
          {SOUNDS.map((s) => (
            <tr key={s.name}>
              <td><code>{s.name}</code></td>
              <td>{s.when}</td>
              <td>{s.what}</td>
              <td className="num">{s.len}</td>
              <td>
                <button type="button" className="btn btn--sm mo-play" aria-pressed={playing === s.name} aria-label={`Play ${s.name}`} data-sound={s.name} onClick={() => play(s.name)}>
                  {playing === s.name ? "Playing" : "Play"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/* ─── Curves drawn from the live tokens ──────────────────────────────────── */

function Curve({ label, note, use, d, run, on }: { label: string; note: string; use: string; d: string; run: string; on: boolean }) {
  return (
    <figure className="mo-curve">
      <svg viewBox="-6 -18 112 126" aria-hidden="true">
        <rect x="0" y="0" width="100" height="100" rx="4" className="mo-curve-bg" />
        <path d="M0 0H100" className="mo-curve-one" />
        <path d="M0 100L100 0" className="mo-curve-diag" />
        <path d={d} className="mo-curve-path" />
      </svg>
      {/* a dot that travels on the token itself (a CSS transition, motion.css) */}
      <div className={`mo-run mo-run--${run}`} data-on={String(on)}><i /></div>
      <figcaption><code>{label}</code><span>{note}</span><span>{use}</span></figcaption>
    </figure>
  );
}

function Curves() {
  const tokens = useMotionTokens();
  const spring = useSpringTokens();
  const reduced = useReducedPreview();
  const [on] = useLoop(1100, 1100, !reduced);
  const cubic = (b: Bezier) => `M0 100C${b[0] * 100} ${100 - b[1] * 100} ${b[2] * 100} ${100 - b[3] * 100} 100 0`;
  const out = bezierOf(tokens.easings["--ease-out"], FALLBACK_OUT);
  const inOut = bezierOf(tokens.easings["--ease-in-out"], FALLBACK_IN_OUT);
  const springD = spring.stops.map((s, i) => `${i === 0 ? "M" : "L"}${(s.p * 100).toFixed(1)} ${(100 - s.v * 100).toFixed(1)}`).join(" ");
  const peak = Math.max(...spring.stops.map((s) => s.v));
  return (
    <div className="mo-curves">
      <Curve label="--ease-out" note={out.join(", ")} use="Everything that enters or answers the pointer, panels included." d={cubic(out)} run="out" on={on} />
      <Curve label="--ease-in-out" note={inOut.join(", ")} use="Something that moves from A to B and stays on screen. In the app: slow pulses and loops." d={cubic(inOut)} run="in-out" on={on} />
      <Curve label="--ease-spring" note={`peaks at ${peak.toFixed(3)}, then settles`} use="Only with --dur-spring." d={springD} run="spring" on={on} />
    </div>
  );
}

/* ─── Page ───────────────────────────────────────────────────────────────── */

export default function Motion() {
  return (
    <>
      <PencilDefs />
      <SpecimenHeader crumbs={["Foundations", "Motion"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Quiet chrome. Drawings that are drawn.</h1>
          <p className="lede">
            Panels, menus and rows move fast and stop. An illustration is different: it is built in the order a
            person would draw it, and sound and touch hang on the same beats. This page shows each layer and says
            which of them ship.
          </p>
        </section>

        <div className="mo-controls">
          <dl className="specimen-meta mo-meta">
            <div><dt>Chrome</dt><dd>120 · 160 · 220 · 280 ms</dd></div>
            <div><dt>The one spring</dt><dd>420 ms</dd></div>
            <div><dt>A drawing</dt><dd>about five seconds</dd></div>
            <div><dt>Spec</dt><dd>MOTION.md</dd></div>
          </dl>
          <div className="island mo-rm">
            <span>Preview</span>
            <ReducedMotionToggle />
          </div>
        </div>

        <table className="ill-table">
          <thead><tr><th>Layer</th><th>Runs on</th><th>Status</th><th>Where it stands</th></tr></thead>
          <tbody>
            <tr><td>Chrome motion</td><td>CSS tokens</td><td><St s="shipped" /></td><td>In the app and on the site</td></tr>
            <tr><td>Illustration build</td><td><code>preview/_pencil</code> + CSS</td><td><St s="built" /></td><td>Not yet in the app or on the site</td></tr>
            <tr><td>Orchestration</td><td>GSAP timeline</td><td><St s="spec" /></td><td><code>gsap</code> is not a dependency yet</td></tr>
            <tr><td>Sound</td><td>Web Audio</td><td><St s="spec" /></td><td>Nothing plays today</td></tr>
            <tr><td>Haptics</td><td>macOS trackpad, phone vibration</td><td><St s="spec" /></td><td>Nothing fires today</td></tr>
          </tbody>
        </table>

        {/* ── Chrome ────────────────────────────────────────────────────── */}
        <h2 data-no>Chrome motion<span className="h2-aside">panels, sheets, menus, rows, toasts</span><St s="shipped" /></h2>
        <p>
          Chrome is everything that is not a drawing. The move people see most: a panel folds into the icon that
          brings it back, on <code>--dur-panel</code> · <code>--ease-out</code>, and unfolds from the same spot. Try
          the panels icon, or press <span className="kbd">⌘</span> <span className="kbd">\</span>.
        </p>
        <FoldHero />

        <h3>Durations</h3>
        <p>Each row reads its value from the token and plays on it.</p>
        <Tokens />

        <h3>Eases</h3>
        <Curves />

        <h3>Five rules</h3>
        <ol className="mo-rules">
          {RULES.map(([t, text]) => <li key={t}><strong>{t}</strong><span>{text}</span></li>)}
        </ol>

        <h3>Known drift</h3>
        <p>Places where the shipped styles do not follow the tokens or the rules. They are to be fixed in code, not documented around.</p>
        <table className="ill-table">
          <thead><tr><th>What</th><th>Where</th><th>Should be</th></tr></thead>
          <tbody>
            {DRIFT.map((d) => <tr key={d.what}><td className="mo-wrap">{d.what}</td><td>{d.where}</td><td>{d.fix}</td></tr>)}
          </tbody>
        </table>
        <p>Chrome uses CSS and the <code>motion</code> package. GSAP is for drawings only.</p>

        <h3>Less motion</h3>
        <div className="mo-rm-grid">
          <div className="mo-rm-card"><strong>Durations collapse</strong><span>Every <code>--dur-*</code> becomes 1 ms, so panels still fold and menus still open — instantly.</span></div>
          <div className="mo-rm-card"><strong>Loops stop</strong><span>Nothing repeats. AI still says it's done; the variants are simply there, at rest.</span></div>
          <div className="mo-rm-card"><strong>Nothing is lost</strong><span>Every state change still happens and still reads. Motion explains; it never carries meaning alone.</span></div>
        </div>
        <p className="mo-rm-foot">Use the Preview switch at the top to see this page with less motion, without changing your Mac's settings.</p>

        {/* ── The build ─────────────────────────────────────────────────── */}
        <h2 data-no>The illustration build<span className="h2-aside">a scene is drawn, not faded in</span><St s="built" /></h2>
        <p>
          A scene is an ordered list of marks. Every mark has a stage, which says when it is drawn and at what tempo,
          and an object it belongs to, which is what moves afterwards. That order is the animation.
        </p>
        <Player />
        <table className="ill-table">
          <thead><tr><th>Stage</th><th>What it is</th><th>Tempo</th><th>Rest before</th><th>Budget</th></tr></thead>
          <tbody>
            {ORDER.map((stage, i) => (
              <tr key={stage}>
                <td>{i + 1} · <code>{stage}</code></td>
                <td>{STAGE_WHAT[stage]}</td>
                <td className="num">{TEMPO[stage].pxs ? `${TEMPO[stage].pxs} px/s` : `${TEMPO[stage].min} ms each`}</td>
                <td className="num">{TEMPO[stage].rest} ms</td>
                <td className="num">{BUDGET[stage]} ms</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          A line takes as long as its length divided by the tempo, so a long line is slow and a tick is quick. A stage
          with many marks draws them closer together instead of taking longer. The numbers above are read from the
          engine.
        </p>

        {/* ── The score ─────────────────────────────────────────────────── */}
        <h2 data-no>The score<span className="h2-aside">tempo is the feeling</span><St s="built" /></h2>
        <p>Every scene has the same seven beats. What changes is how long each lasts and what the punchline is.</p>
        <table className="ill-table">
          <thead><tr><th>Beat</th><th>What happens</th><th>Why</th></tr></thead>
          <tbody>{BEATS.map(([b, what, why]) => <tr key={b}><td>{b}</td><td>{what}</td><td>{why}</td></tr>)}</tbody>
        </table>

        <h3>Change the beats, not the drawing<St s="spec" /></h3>
        <p>The engine plays every scene on one tempo today. Timing the beats per feeling is written down, not built.</p>
        <table className="ill-table">
          <thead><tr><th>Feeling</th><th>Stillness</th><th>Work</th><th>Held beat</th><th>Punchline</th></tr></thead>
          <tbody>{FEELINGS.map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={`${i}-${c}`}>{c}</td>)}</tr>)}</tbody>
        </table>

        <h3>What each scene is about<St s="built" /></h3>
        <table className="ill-table">
          <thead><tr><th>Scene</th><th>Punchline</th><th>After the build</th></tr></thead>
          <tbody>{PUNCH.map((r) => <tr key={r[0]}>{r.map((c) => <td key={c}>{c}</td>)}</tr>)}</tbody>
        </table>

        {/* ── GSAP ──────────────────────────────────────────────────────── */}
        <h2 data-no>Orchestration with GSAP<span className="h2-aside">for drawings only</span><St s="spec" /></h2>
        <p>
          Two ways to play the same score. Both read <code>schedule(parts)</code>, which returns the start and the
          length of every mark in milliseconds. <code>gsap</code> is not installed; this part is the plan.
        </p>
        <table className="ill-table">
          <thead><tr><th /><th>CSS <St s="built" /></th><th>GSAP timeline <St s="spec" /></th></tr></thead>
          <tbody>
            <tr><td>How</td><td><code>--at</code> and <code>--for</code> on each mark, keyframes in <code>_pencil.css</code></td><td>One <code>gsap.timeline()</code> per scene</td></tr>
            <tr><td>Good for</td><td>Empty states in the app: play once, then idle</td><td>Site, marketing, anything tied to scroll, sound or another scene</td></tr>
            <tr><td>Scrub, reverse, pause</td><td>No</td><td>Yes</td></tr>
            <tr><td>Cost</td><td>Nothing</td><td><code>gsap</code> core, about 25 kB gzipped; free for commercial use</td></tr>
          </tbody>
        </table>
        <p>
          Use GSAP when the scene follows scroll, must be in step with sound, plays in a sequence with another scene,
          can be replayed or scrubbed, or is rendered frame by frame for video. Otherwise use the CSS build. Chrome
          never uses GSAP.
        </p>

        <h3>Shape of a scene timeline</h3>
        <pre className="mo-code"><code>{TIMELINE_CODE}</code></pre>

        <h3>The labels</h3>
        <p>Eight labels, the same in every scene. Sound, haptics and a parent timeline hang on them, never on seconds.</p>
        <LabelTimeline />
        <ol className="mo-list">
          {GSAP_RULES.map(([t, text]) => <li key={t}><strong>{t}</strong> {text}</li>)}
        </ol>

        {/* ── Sound ─────────────────────────────────────────────────────── */}
        <h2 data-no>Sound<span className="h2-aside">the pencil, the paper and one small reward</span><St s="spec" /></h2>
        <p>Quiet, short, and never the only signal.</p>
        <Sounds />
        <ol className="mo-list">
          <li><strong>Off by default in the app.</strong> One setting, “Sounds”, in Preferences. On the site, sound starts only after the visitor presses something that says it will play.</li>
          <li>Synthesised with Web Audio; no audio files to load. Peak no louder than −18 dBFS.</li>
          <li>One voice at a time per scene. A new sound ducks the scratch, it does not stack on it.</li>
          <li>Loops never make sound. The boil is silent.</li>
          <li>Sound never carries meaning alone: every sound has a visible mark at the same label.</li>
          <li>Reduced motion does not mute; the Sounds setting and the system mute do.</li>
        </ol>

        {/* ── Haptics ───────────────────────────────────────────────────── */}
        <h2 data-no>Haptics<span className="h2-aside">one tap, on the punchline</span><St s="spec">Specified · not built yet</St></h2>
        <p>One tap per scene at most. Haptics confirm; they never decorate. Nothing on this page fires one.</p>
        <table className="ill-table">
          <thead><tr><th>Pattern</th><th>Where</th><th>macOS trackpad</th><th>Phone (web)</th></tr></thead>
          <tbody>
            <tr><td>Land</td><td>The <code>accent</code> label of a scene</td><td><code>levelChange</code></td><td><code>vibrate(8)</code></td></tr>
            <tr><td>Snap</td><td>An object meets a guide or the grid on the canvas</td><td><code>alignment</code></td><td>—</td></tr>
            <tr><td>Refuse</td><td>An action that cannot happen (a drop on a locked canvas)</td><td><code>generic</code>, twice</td><td><code>vibrate([10, 40, 10])</code></td></tr>
          </tbody>
        </table>
        <ol className="mo-list">
          <li>On a Mac it goes through the shell (<code>NSHapticFeedbackManager</code>), so only the Mac app has it. Safari on iPhone has no vibration; nothing may depend on it.</li>
          <li>Never during a drag more often than once per 80 ms.</li>
          <li>Its own switch, “Haptic feedback”, separate from “Sounds”. On by default on a Mac, because the system already lets people turn trackpad feedback off.</li>
        </ol>

        <h2 data-no>What to build next</h2>
        <ol className="mo-list">
          <li>Replace the spot files in <code>assets/organic/</code> and the app's <code>spot-art.jsx</code> with the scenes, using the CSS build.</li>
          <li>Add <code>gsap</code> to the app and the site; write <code>sceneTimeline(parts)</code> next to <code>schedule()</code>.</li>
          <li>Put the “Empty canvas” scene in the site hero with a scroll-scrubbed timeline.</li>
          <li>A Web Audio module with the six sounds, and the “Sounds” setting.</li>
          <li>The shell command for haptics, and the three patterns.</li>
        </ol>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · motion — chrome ships; the build is in the design system; GSAP, sound and haptics are specified</span>
        <span>MOTION.md · MotionDemo from @maude/canvas-lib · preview/_pencil</span>
      </footer>
    </>
  );
}
