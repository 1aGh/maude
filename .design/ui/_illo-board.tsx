/**
 * _illo-board — the content of canvas "17 Illustrations": today's map, the proposal, the animation spike.
 * The canvas file holds only the artboards; everything drawn inside them lives here.
 * The drawings come from system/maude-v2/preview/_pencil + _illo-scenes.
 */
// Like the other v2 canvases: the installed app's capture path does not inject maude-v2 for a ui canvas.
import "../system/maude-v2/colors_and_type.css";
import "../system/maude-v2/preview/_components.css";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Illo, ORDER, TEMPO, block, box, curve, hatch, line, schedule, seg, strokes, total } from "../system/maude-v2/preview/_pencil";
import type { Part, Stage } from "../system/maude-v2/preview/_pencil";
import { SCENES, scene } from "../system/maude-v2/preview/_illo-scenes";
import type { SceneName } from "../system/maude-v2/preview/_illo-scenes";

/* ═══ Today: the art as it ships ═══════════════════════════════════════════════ */

const ORGANIC = "/.design/system/maude-v2/assets/organic";

/** The eight spots the app draws today (apps/studio/client/v2/empty/spot-art.jsx) and where each one shows. */
const TODAY: { file: string; name: string; where: string; ds: "old file" | "missing"; used: boolean }[] = [
  { file: "spot-empty-canvas", name: "canvas", where: "A new canvas", ds: "old file", used: true },
  { file: "spot-ai-ready", name: "ai", where: "A new project (lands with the spring)", ds: "old file", used: true },
  { file: "spot-no-results", name: "none", where: "Canvases search, ⌘K", ds: "old file", used: true },
  { file: "spot-comment", name: "comment", where: "Comments, none yet", ds: "missing", used: true },
  { file: "spot-image", name: "image", where: "Assets, nothing imported", ds: "missing", used: true },
  { file: "spot-done", name: "done", where: "Comments, all resolved", ds: "missing", used: true },
  { file: "spot-offline", name: "offline", where: "Built, on no screen", ds: "missing", used: false },
  { file: "spot-trash", name: "trash", where: "Built, on no screen", ds: "missing", used: false },
];

/** A shipped spot, inlined so its token fills follow the theme (as an <img> the token-only files draw black). */
function OldSpot({ file }: { file: string }) {
  const [svg, setSvg] = useState("");
  useEffect(() => {
    let live = true;
    fetch(`${ORGANIC}/${file}.svg`).then((r) => (r.ok ? r.text() : "")).then((t) => { if (live) setSvg(t); }).catch(() => {});
    return () => { live = false; };
  }, [file]);
  return <div className="il-old" dangerouslySetInnerHTML={{ __html: svg }} />;
}

const Yes = ({ children = "yes" }: { children?: ReactNode }) => <span className="il-yes">{children}</span>;
const No = ({ children = "no" }: { children?: ReactNode }) => <span className="il-no">{children}</span>;
const Warn = ({ children }: { children: ReactNode }) => <span className="il-warn">{children}</span>;

export function NowApp() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">Eight spots ship in the app. The design system shows three, from older files.</h2>
        <p className="t-body">Every spot is assembled by the draw engine from rect, circle and line on a 240 × 160 sheet. They are tidy and on brand, and they read as icons enlarged: one stroke width, perfect corners, no weight, no hand. Two of the eight were built and never placed on a screen.</p>
      </div>
      <div className="il-grid il-grid--4">
        {TODAY.map((t) => (
          <figure key={t.name} className="il-fig">
            <OldSpot file={t.file} />
            <figcaption>
              <strong className="t-label">{t.name}</strong>
              <span className="t-caption">{t.used ? t.where : <Warn>{t.where}</Warn>}</span>
              <span className="t-caption">Design system: {t.ds === "missing" ? <No>not shown</No> : <Warn>an older file with hex colours</Warn>}</span>
            </figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

export function NowMap() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">Three places, three sets of art</h2>
        <p className="t-body">The app has the spots. The site has its own hero pieces, animated in CSS, and none of the spots. The design system documents a third of the app and nothing of the site.</p>
      </div>
      <table className="il-table t-body-sm">
        <thead>
          <tr><th>What</th><th>App</th><th>Site</th><th>Design system</th><th>Motion today</th></tr>
        </thead>
        <tbody>
          <tr><td>Spots: canvas, ai, none</td><td><Yes /></td><td><No /></td><td><Warn>3 older SVG files, hex mixed with tokens</Warn></td><td>Notes land on the spring, 48 ms apart, once</td></tr>
          <tr><td>Spots: comment, image, done</td><td><Yes /></td><td><No /></td><td><No>not in the specimen</No></td><td>None</td></tr>
          <tr><td>Spots: offline, trash</td><td><Warn>built, unused</Warn></td><td><No /></td><td><No /></td><td>None</td></tr>
          <tr><td>Sticky confetti</td><td><Yes>Comments, all done</Yes></td><td><No /></td><td><Yes>pattern sheet</Yes></td><td>None</td></tr>
          <tr><td>Hero: stickies and cursors</td><td><No /></td><td><Yes /></td><td><No /></td><td>CSS loops 7–11 s; one sticky can be dragged</td></tr>
          <tr><td>Product shot (an AI run)</td><td><No /></td><td><Yes /></td><td><No /></td><td>Scripted CSS keyframes, Replay</td></tr>
          <tr><td>Design ↔ file wipe</td><td><No /></td><td><Yes /></td><td><No /></td><td>Range slider</td></tr>
          <tr><td>Docs diagrams, app preview</td><td><No /></td><td><Yes /></td><td><No /></td><td>Static</td></tr>
          <tr><td>Two-layer collaboration diagram</td><td><Yes>tour step</Yes></td><td><No /></td><td><No /></td><td>Static</td></tr>
          <tr><td>Question wizard (one question at a time)</td><td><Yes>AI chat</Yes></td><td><No /></td><td><No>no specimen</No></td><td>None</td></tr>
          <tr><td>Sound, haptics</td><td><No>none</No></td><td><No>none</No></td><td><No>not described</No></td><td>—</td></tr>
        </tbody>
      </table>
      <div className="il-grid il-grid--3">
        <div className="il-tile"><h3 className="t-subheading">One source, drifted</h3><p className="t-body-sm">The spots are generated from one script, but the three files the design system shows were not regenerated with the rest. The Empty States canvas carries a hand copy of six.</p></div>
        <div className="il-tile"><h3 className="t-subheading">No shared vocabulary of motion</h3><p className="t-body-sm">The app has one spring. The site has its own keyframes with literal seconds. Nothing says how an illustration should arrive, wait, or answer.</p></div>
        <div className="il-tile"><h3 className="t-subheading">Nothing for marketing</h3><p className="t-body-sm">A 240 × 160 spot has no larger form. There is no scene that carries a post, a cover or a page header.</p></div>
      </div>
    </div>
  );
}

/* ═══ The proposal ═════════════════════════════════════════════════════════════ */

export function SetBoard() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">One hand, eight moments</h2>
        <p className="t-body">The cast stays the product's own — the sheet, stickies, the pencil, cursors, the spark. What changes is how it is drawn. Every scene is twice the old size, has a ground to sit on, and is about one feeling.</p>
      </div>
      <div className="il-grid il-grid--4">
        {SCENES.map((s) => (
          <figure key={s.name} className="il-fig">
            <Illo parts={s.build()} title={s.title} width="100%" />
            <figcaption>
              <strong className="t-label">{s.title}</strong>
              <span className="t-caption">{s.feeling}</span>
            </figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

const raw = (el: ReactNode): Part => ({ stage: "contour", len: 0, el });
const INK = "var(--illo-ink)";

/** The same thing, ruled (left) and drawn (right). */
const MARKS: { title: string; text: string; parts: Part[] }[] = [
  {
    title: "Pressure",
    text: "A line is a ribbon, not a stroke: it lands light, settles, and lifts off thin.",
    parts: [
      raw(<line x1="14" y1="58" x2="96" y2="34" stroke={INK} strokeWidth="2" />),
      line(curve([[130, 58], [150, 30], [172, 62], [194, 44], [212, 34]]), { w: 4.2, seed: 3, press: "stroke" }),
    ],
  },
  {
    title: "The hand",
    text: "Slow drift across the line, never a jitter on every point. Lines that matter are gone over twice.",
    parts: [
      raw(<line x1="14" y1="46" x2="96" y2="46" stroke={INK} strokeWidth="2" />),
      line(seg([130, 46], [212, 44]), { w: 2.6, seed: 8, amp: 1.5, twice: true }),
    ],
  },
  {
    title: "Corners",
    text: "A box is four strokes. Each one overshoots; none of them meets the next exactly.",
    parts: [raw(<rect x="24" y="22" width="62" height="46" fill="none" stroke={INK} strokeWidth="2" />), ...strokes(box(140, 22, 62, 46, -3), { seed: 12, over: 4 })],
  },
  {
    title: "Shade",
    text: "Weight comes from hatching: uneven spacing, a flick at the end, stopping short of the edge.",
    parts: [
      raw(<rect x="24" y="22" width="62" height="46" fill={INK} opacity="0.22" />),
      hatch(box(140, 22, 62, 46, -3), { seed: 5, gap: 5, opacity: 0.6 }),
      ...strokes(box(140, 22, 62, 46, -3), { seed: 40, over: 3 }),
    ],
  },
  {
    title: "Colour",
    text: "Flat colour sits under the line and a little off it, like the second plate of a print.",
    parts: [
      raw(<rect x="24" y="22" width="62" height="46" fill="var(--palette-1)" stroke={INK} strokeWidth="2" />),
      block(box(140, 22, 62, 46, -3), "var(--palette-1)", { seed: 2, dx: 4, dy: 4.5 }),
      ...strokes(box(140, 22, 62, 46, -3), { seed: 60, over: 3 }),
    ],
  },
];

export function CraftBoard() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">Five things a hand does that a shape does not</h2>
        <p className="t-body">They are rules of the drawing code (system/maude-v2/preview/_pencil), so every new scene gets them without anyone redrawing by feel. Ruled on the left, drawn on the right.</p>
      </div>
      <div className="il-grid il-grid--3">
        {MARKS.map((m) => (
          <div key={m.title} className="il-tile">
            <div className="il-demo"><Illo parts={m.parts} w={230} h={90} width="100%" /></div>
            <h3 className="t-subheading">{m.title}</h3>
            <p className="t-body-sm">{m.text}</p>
          </div>
        ))}
        <div className="il-tile">
          <h3 className="t-subheading">And what stays</h3>
          <ul className="t-body-sm">
            <li>Token colours only: ink is the text colour, colour is the sticky palette.</li>
            <li>The spark is the AI's. It appears only where the AI did something.</li>
            <li>Deterministic: the same seed draws the same picture, in the app and in a capture.</li>
            <li>Both themes, from the same drawing.</li>
          </ul>
        </div>
      </div>
      <div className="il-vs">
        <figure className="il-fig"><OldSpot file="spot-empty-canvas" /><figcaption><span className="t-caption">Today — 240 × 160, assembled from shapes</span></figcaption></figure>
        <span className="il-vs-arrow t-title">→</span>
        <figure className="il-fig"><Illo parts={scene("canvas")} width="100%" /><figcaption><span className="t-caption">Proposed — 480 × 320, drawn</span></figcaption></figure>
      </div>
    </div>
  );
}

export function UseBoard() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">One drawing, four places</h2>
        <p className="t-body">In the app it is small and quiet. On the site and in a post the same scene is the picture.</p>
      </div>
      <div className="il-hero">
        <div className="il-head">
          <h3>It is your canvas. Start with a line.</h3>
          <p>Design with a pencil, a sentence, or both. Everything you make is a file you own.</p>
          <div className="il-row"><button type="button" className="btn btn--primary">Download Maude</button><button type="button" className="btn">See how it works</button></div>
        </div>
        <Illo parts={scene("canvas")} className="illo--alive" width="100%" title="A sheet with a first pencil line" />
      </div>
      <div className="il-grid il-grid--3">
        <div className="il-row il-centre">
          <div className="il-panel">
            <Illo parts={scene("comment")} width={220} />
            <strong className="t-subheading">No comments yet</strong>
            <p className="t-body-sm">Select anything and press C to leave the first one.</p>
            <button type="button" className="btn btn--sm">Add a comment</button>
          </div>
        </div>
        <div className="il-post">
          <strong>All done. Every comment is resolved.</strong>
          <Illo parts={scene("done")} width="100%" />
        </div>
        <div className="il-dark ds" data-theme="dark">
          <Illo parts={scene("ai")} width="100%" />
          <strong className="t-subheading">AI is ready</strong>
          <p className="t-body-sm">The same drawing in the dark theme: the ink turns light, the paper turns to the raised surface.</p>
        </div>
      </div>
    </div>
  );
}

/* ═══ Spike: the build ══════════════════════════════════════════════════════════ */

const STAGE_NOTE: Record<Stage, { name: string; role: string }> = {
  construction: { name: "1 · Ground", role: "The dot grid, dabbed in fast. Sets the place before anything happens." },
  colour: { name: "2 · Colour", role: "Flat blocks settle from up-left, one object at a time. The first read of the scene." },
  contour: { name: "3 · Contour", role: "The pencil follows each outline at the speed of a hand. This is the long, calm part." },
  detail: { name: "4 · Detail", role: "Handwriting, creases, the small things. Quicker, lighter." },
  hatch: { name: "5 · Shade", role: "Hatching breathes in. The objects get weight and sit on the ground." },
  accent: { name: "6 · Accent", role: "After a held beat: the one mark the scene is about. It lands last and it lands hard." },
};

export function LayersBoard() {
  const parts = scene("canvas");
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">Every mark belongs to a stage and to an object</h2>
        <p className="t-body">The stage says when it is drawn and at what tempo. The object says what it moves with afterwards. Nothing else is needed to animate any scene.</p>
      </div>
      <div className="il-grid il-grid--6">
        {ORDER.map((stage) => (
          <div key={stage} className="il-stage">
            <Illo parts={parts} only={[stage]} width="100%" />
            <b className="t-label">{STAGE_NOTE[stage].name}</b>
            <span className="t-caption">{STAGE_NOTE[stage].role}</span>
            <span className="t-code">{TEMPO[stage].pxs ? `${TEMPO[stage].pxs} px/s` : `${TEMPO[stage].min} ms each`} · rest {TEMPO[stage].rest} ms</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Where each stage starts and ends on the clock of a scene. */
function spans(parts: Part[]) {
  const sch = schedule(parts);
  const end = total(parts);
  return ORDER.map((stage) => {
    const mine = sch.filter((_, i) => parts[i].stage === stage);
    if (!mine.length) return null;
    const from = Math.min(...mine.map((m) => m.at));
    const to = Math.max(...mine.map((m) => m.at + m.dur));
    return { stage, left: (from / end) * 100, width: ((to - from) / end) * 100 };
  }).filter((s): s is NonNullable<typeof s> => s !== null);
}

function Player({ name, punch }: { name: SceneName; punch: string }) {
  const [run, setRun] = useState(0);
  const s = SCENES.find((x) => x.name === name) ?? SCENES[0];
  const parts = s.build();
  return (
    <div className="il-tile">
      <div className="il-row">
        <h3 className="t-subheading">{s.title}</h3>
        <span className="chip">{(total(parts) / 1000).toFixed(1)} s</span>
        <button type="button" className="btn btn--sm" onClick={() => setRun((n) => n + 1)}>Replay</button>
      </div>
      <Illo key={run} parts={parts} play className="illo--alive illo--boil" width="100%" title={s.title} />
      <div className="il-track">
        {spans(parts).map((sp) => (
          <span key={sp.stage} className={`il-seg il-seg--${sp.stage} t-caption`} style={{ left: `${sp.left}%`, width: `${sp.width}%` }}>{sp.stage}</span>
        ))}
      </div>
      <p className="t-body-sm"><b>The feeling:</b> {s.feeling}. <b>The punchline:</b> {punch}</p>
    </div>
  );
}

export function PlayBoard() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-head">
        <h2 className="t-title">The build, the boil, the answer</h2>
        <p className="t-body">Lines are revealed along their own centre line, so a tapered stroke grows the way it was drawn. After the build the line keeps boiling and each object answers the pointer.</p>
      </div>
      <div className="il-grid il-grid--3">
        <Player name="canvas" punch="the pencil's first line on the sheet, and the three rays where it began." />
        <Player name="ai" punch="the spark — and the draft it leaves is in the spark's own colour." />
        <Player name="done" punch="the tick in one stroke, then confetti outward." />
      </div>
    </div>
  );
}

const BEATS: [string, string][] = [
  ["0 · Stillness", "The grid is there before anything else, 150–300 ms of almost nothing. Without the quiet, nothing after it reads as an arrival."],
  ["1 · Anticipation", "Colour settles first, without lines. The eye gets the shape of the scene and a question: what is it?"],
  ["2 · The work", "Contour, object by object, back to front, at 620 px of line a second. Long strokes take longer; a hand never draws everything at one speed."],
  ["3 · Release", "Detail and shading arrive quicker and overlap. The tempo rises, the scene gets heavy and real."],
  ["4 · The held beat", "260 ms of nothing before the accent. This pause is where the feeling is made."],
  ["5 · The punchline", "One mark, the reason for the scene: the tick, the spark, the pencil's first line. Drawn with pressure toward the end."],
  ["6 · Alive", "After the build the line boils (three takes of the paper, 7 fps) and each object answers the pointer on the spring. Nothing loops louder than that."],
];

const SCORE: { name: string; feeling: string; first: string; punch: string; alive: string; sound: string }[] = [
  { name: "Empty canvas", feeling: "Invitation", first: "The sheet", punch: "The pencil's first line, then three rays where it started", alive: "Pencil lifts on hover; notes tilt", sound: "Pencil on paper, one stroke" },
  { name: "AI is ready", feeling: "A small surprise", first: "The sheet, empty", punch: "The spark, then the draft appears in the spark's colour", alive: "Spark turns; cursor steps aside", sound: "A soft chime as the spark lands" },
  { name: "No results", feeling: "Curious, not sorry", first: "The lens", punch: "The question mark, written last", alive: "Lens follows the pointer a few px", sound: "None" },
  { name: "No comments yet", feeling: "About to talk", first: "The first bubble", punch: "The three dots in the second bubble, one by one", alive: "Bubbles lean toward each other", sound: "None" },
  { name: "No images", feeling: "Worth keeping", first: "The photo behind", punch: "The two pieces of tape, pressed on", alive: "Photo straightens on hover", sound: "Tape press, twice" },
  { name: "All done", feeling: "Relief, pride", first: "The pile, bottom up", punch: "The tick in one stroke, then confetti outward", alive: "Pile fans out on hover", sound: "A tick, then a breath" },
  { name: "Offline", feeling: "Calm, on its way", first: "The trail", punch: "The plane, drawn nose last", alive: "Plane drifts 10 px along its heading", sound: "None" },
  { name: "Trash", feeling: "Light, nothing lost", first: "The bin", punch: "The ball in the air and its arc", alive: "A ball hops on hover", sound: "Paper crumple, quiet" },
];

export function ScoreBoard() {
  return (
    <div className="il ds" data-theme="light">
      <div className="il-grid il-grid--2">
        <div className="il-head">
          <h2 className="t-title">Seven beats, the same in every scene</h2>
          <div>
            {BEATS.map(([b, text]) => (
              <div key={b} className="il-beat"><b className="t-label">{b}</b><span className="t-body-sm">{text}</span></div>
            ))}
          </div>
        </div>
        <div className="il-head">
          <h2 className="t-title">What each scene is about</h2>
          <table className="il-table t-body-sm">
            <thead><tr><th>Scene</th><th>Feeling</th><th>Drawn first</th><th>Punchline</th><th>Alive</th><th>Sound</th></tr></thead>
            <tbody>
              {SCORE.map((r) => (
                <tr key={r.name}><td>{r.name}</td><td>{r.feeling}</td><td>{r.first}</td><td>{r.punch}</td><td>{r.alive}</td><td>{r.sound}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
