/**
 * SPECIMEN — illustration · maude-v2
 *
 * STATUS: Built in the design system. The app and the site still draw the older spot art
 *   (apps/studio/client/v2/empty/spot-art.jsx, assets/organic/spot-*.svg) — MOTION.md §7 is the plan.
 * DEMONSTRATES: the pencil engine ./_pencil (Illo · PencilDefs · line · strokes · block · hatch · sparkle ·
 *   TEMPO · ORDER) and the eight scenes of ./_illo-scenes (SCENES · scene) · --fg-0 as the ink ·
 *   --palette-1..6 as the colour · --spark as the AI's mark · --bg-1 as the paper.
 * COMPOSITION: the eight scenes as a set (title + the feeling) · the five craft rules of the line, ruled
 *   on the left and drawn on the right · one scene taken apart by stage · three sizes and where each is
 *   used · light and dark from the same drawing · do / don't.
 * COPY VOICE: plain; each scene's line is the empty-state copy it is drawn for.
 * NOTES: every drawing is deterministic (seeded), so a capture matches the page. <PencilDefs /> is
 *   mounted once here; any page that shows an <Illo> needs it. The written spec is ../MOTION.md §2;
 *   how a scene builds, sounds and answers is the motion specimen.
 *
 * ANIMATION SAFETY: nothing on this page moves by itself. The hero scenes answer the pointer
 *   (`illo--alive`: a short transform on one object, --dur-spring · --ease-spring), off with reduced motion.
 */
import type { ReactNode } from "react";
import "./_layout.css";
import "./illustration.css";
import { SpecimenHeader } from "./_specimen-controls";
import { Illo, ORDER, PencilDefs, TEMPO, block, box, curve, hatch, line, seg, sparkle, strokes } from "./_pencil";
import type { Part, Stage } from "./_pencil";
import { SCENES, scene } from "./_illo-scenes";

const raw = (el: ReactNode): Part => ({ stage: "contour", len: 0, el });
const INK = "var(--illo-ink)";

/** The same thing, ruled (left) and drawn (right) — MOTION.md §2 "The line itself". */
const CRAFT: { title: string; text: string; parts: Part[] }[] = [
  {
    title: "Pressure",
    text: "A line is a filled ribbon, not a stroke: it lands light, settles, and lifts off thin.",
    parts: [
      raw(<line x1="14" y1="58" x2="96" y2="34" stroke={INK} strokeWidth="2" />),
      line(curve([[130, 58], [150, 30], [172, 62], [194, 44], [212, 34]]), { w: 4.2, seed: 3, press: "stroke" }),
    ],
  },
  {
    title: "The hand",
    text: "Slow drift across the line, never jitter on every point. Lines that matter are gone over twice.",
    parts: [
      raw(<line x1="14" y1="46" x2="96" y2="46" stroke={INK} strokeWidth="2" />),
      line(seg([130, 46], [212, 44]), { w: 2.6, seed: 8, amp: 1.5, twice: true }),
    ],
  },
  {
    title: "Corners",
    text: "A box is four strokes. Each one overshoots; none meets the next exactly.",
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

const STAGE_NOTE: Record<Stage, { name: string; role: string }> = {
  construction: { name: "1 · Construction", role: "The dot grid, dabbed in. Sets the place." },
  colour: { name: "2 · Colour", role: "Flat blocks, one object at a time. The first read." },
  contour: { name: "3 · Contour", role: "The outline of each object, at the speed of a hand." },
  detail: { name: "4 · Detail", role: "Handwriting, creases, small things." },
  hatch: { name: "5 · Hatch", role: "Shading. The objects get weight." },
  accent: { name: "6 · Accent", role: "The one mark the scene is about." },
};

const SIZES: { w: number; name: string; where: string; pick: "comment" | "canvas" | "ai" }[] = [
  { w: 160, name: "160 px · app panel", where: "Comments, Assets, the Canvases search, Search (⌘K). Under the picture: one line and one action.", pick: "comment" },
  { w: 240, name: "240 px · empty state", where: "A new canvas and a new project, centred on the canvas above the situation line.", pick: "canvas" },
  { w: 480, name: "480 px · site and marketing", where: "A page header, a post, a cover. The native size of every scene — here the scene is the picture.", pick: "ai" },
];

/** A scene with one mark too many — used only by the "don't" tiles. */
const withSpark = (): Part[] => [...scene("canvas"), ...sparkle(404, 70, 20, { seed: 91, w: 3 }), ...sparkle(432, 108, 8, { seed: 95, w: 2 })];
const offPalette = (): Part[] => [
  block(box(140, 80, 200, 150, -3), "var(--status-error)", { seed: 2, dx: 4, dy: 4.5 }),
  ...strokes(box(140, 80, 200, 150, -3), { seed: 60, over: 3 }),
];
const onPalette = (): Part[] => [
  block(box(140, 80, 200, 150, -3), "var(--palette-5)", { seed: 2, dx: 4, dy: 4.5 }),
  ...strokes(box(140, 80, 200, 150, -3), { seed: 60, over: 3 }),
];

export default function Illustration() {
  const apart = scene("canvas");
  return (
    <>
      <PencilDefs />
      <SpecimenHeader crumbs={["Brand", "Illustration"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>One hand, eight moments.</h1>
          <p className="lede">
            The cast is the product's own — the sheet, sticky notes, the pencil, cursors, the spark. Each scene is
            drawn in pencil on a 480 × 320 sheet, sits on a ground, and is about one feeling.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Status</dt><dd><span className="st st--built">Built in the design system</span></dd></div>
          <div><dt>In the app and on the site</dt><dd>Not yet — they draw the older spots</dd></div>
          <div><dt>Source</dt><dd>preview/_pencil · preview/_illo-scenes</dd></div>
          <div><dt>Spec</dt><dd>MOTION.md §2</dd></div>
        </dl>

        <h2 data-no>The set<span className="h2-aside">eight scenes · hover an object</span></h2>
        <div className="ill-grid ill-grid--4">
          {SCENES.map((s) => (
            <figure key={s.name} className="ill-fig">
              <Illo parts={s.build()} title={s.title} className="illo--alive" width="100%" />
              <figcaption>
                <strong>{s.title}</strong>
                <span>{s.feeling}</span>
                <code>scene("{s.name}")</code>
              </figcaption>
            </figure>
          ))}
        </div>

        <h2 data-no>The line<span className="h2-aside">five things a hand does that a shape does not</span></h2>
        <p>
          These are rules of the drawing code, so a new scene gets them without anyone redrawing by feel. Ruled on
          the left, drawn on the right.
        </p>
        <div className="ill-grid ill-grid--3">
          {CRAFT.map((m, i) => (
            <div key={m.title} className="ill-tile">
              <div className="ill-demo"><Illo parts={m.parts} w={230} h={90} width="100%" /></div>
              <div className="ill-demo-cap"><span>ruled</span><span>drawn</span></div>
              <h3>{i + 1} · {m.title}</h3>
              <p>{m.text}</p>
            </div>
          ))}
          <div className="ill-tile">
            <h3>What stays fixed</h3>
            <ul>
              <li>Token colours only. The ink is <code>--fg-0</code>; colour is the sticky palette.</li>
              <li>The spark is the AI's. It appears only where the AI did something.</li>
              <li>The same seed draws the same picture, in the app and in an export.</li>
              <li>Both themes come from the same drawing.</li>
            </ul>
          </div>
        </div>

        <h2 data-no>One scene, taken apart<span className="h2-aside">Empty canvas · every mark has a stage</span></h2>
        <p>
          A scene is an ordered list of marks, in the order a person would draw them. The stage says when a mark is
          drawn and at what tempo; that order is also the animation (see Motion).
        </p>
        <div className="ill-grid ill-grid--6">
          {ORDER.map((stage) => (
            <div key={stage} className="ill-stage">
              <Illo parts={apart} only={[stage]} width="100%" />
              <b>{STAGE_NOTE[stage].name}</b>
              <span>{STAGE_NOTE[stage].role}</span>
              <code>{TEMPO[stage].pxs ? `${TEMPO[stage].pxs} px/s` : `${TEMPO[stage].min} ms each`}</code>
            </div>
          ))}
        </div>

        <h2 data-no>Sizes<span className="h2-aside">one drawing, three widths</span></h2>
        <div className="ill-sizes">
          {SIZES.map((s) => (
            <figure key={s.w} className="ill-size">
              <div className="ill-size-box"><Illo parts={scene(s.pick)} width={s.w} /></div>
              <figcaption style={{ width: Math.max(s.w, 200) }}>
                <strong>{s.name}</strong>
                <span>{s.where}</span>
              </figcaption>
            </figure>
          ))}
        </div>
        <p>
          The drawing scales as a whole; line weight is never re-set per size. Below 160 px use a glyph from the icon
          family instead.
        </p>

        <h2 data-no>Light and dark<span className="h2-aside">the same drawing</span></h2>
        <div className="ill-grid ill-grid--2">
          {(["light", "dark"] as const).map((theme) => (
            <div key={theme} className="ds ill-theme" data-theme={theme}>
              <Illo parts={scene("done")} width="100%" title={`All done, ${theme} theme`} />
              <span>{theme === "light" ? "Light — the ink is the text colour, the palette as on a sticky note." : "Dark — the ink turns light; the palette keeps its own dark ink for handwriting."}</span>
            </div>
          ))}
        </div>

        <h2 data-no>Do and don't</h2>
        <div className="ill-grid ill-grid--3">
          <figure className="ill-rule">
            <div className="ill-demo"><Illo parts={onPalette()} width="100%" /></div>
            <figcaption><strong className="ill-ok">Do</strong>Fill from the sticky palette, <code>--palette-1</code> to <code>--palette-6</code>.</figcaption>
          </figure>
          <figure className="ill-rule">
            <div className="ill-demo"><Illo parts={scene("ai")} width="100%" /></div>
            <figcaption><strong className="ill-ok">Do</strong>The spark where the AI acted: it made the draft on this sheet.</figcaption>
          </figure>
          <figure className="ill-rule">
            <div className="ill-demo"><Illo parts={scene("image")} width="100%" /></div>
            <figcaption><strong className="ill-ok">Do</strong>One punchline per scene. Here it is the tape; everything else is quiet.</figcaption>
          </figure>
          <figure className="ill-rule">
            <div className="ill-demo"><Illo parts={offPalette()} width="100%" /></div>
            <figcaption><strong className="ill-bad">Don't</strong>Use a status colour, an accent or any colour typed by hand. A drawing never signals an error.</figcaption>
          </figure>
          <figure className="ill-rule">
            <div className="ill-demo"><Illo parts={withSpark()} width="100%" /></div>
            <figcaption><strong className="ill-bad">Don't</strong>Add the spark as decoration. Nobody asked the AI anything on an empty canvas.</figcaption>
          </figure>
          <figure className="ill-rule">
            <div className="ill-demo"><Illo parts={[...scene("done"), ...sparkle(96, 70, 18, { seed: 77, w: 3 })]} width="100%" /></div>
            <figcaption><strong className="ill-bad">Don't</strong>Give a scene a second punchline. The tick already says it.</figcaption>
          </figure>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · illustration — built in the design system, not yet in the app</span>
        <span>preview/_pencil · preview/_illo-scenes · MOTION.md</span>
      </footer>
    </>
  );
}
