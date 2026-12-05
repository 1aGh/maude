/**
 * SPECIMEN — textures · maude-v2
 *
 * The organic layer seeded by the draw engine from the maude-v2 palette: two
 * full-bleed backgrounds (with dark twins) and a pattern sheet (canvas dots, frost
 * grain, sticky confetti). Assets live in system/maude-v2/assets/organic/ and are
 * referenced by their real repo path (RELATIVE-URL SAFETY). Backgrounds swap with the theme.
 *
 * ILLUSTRATIONS moved to their own specimen (./illustration.tsx): the hand-drawn scenes of
 * ./_illo-scenes, drawn by ./_pencil. This page only points there and shows three of them.
 * They are built in the design system; the app still draws the older spots
 * (assets/organic/spot-*.svg — three of those files carry hard-coded colours and are no
 * longer shown here).
 */
import "./_layout.css";
import "./illustration.css";
import "./textures.css";
import { SpecimenHeader } from "./_specimen-controls";
import { Illo, PencilDefs } from "./_pencil";
import { SCENES } from "./_illo-scenes";

const A = "/.design/system/maude-v2/assets/organic";

/** Three of the eight scenes — the full set is the illustration specimen. */
const SHOWN = SCENES.filter((s) => s.name === "canvas" || s.name === "none" || s.name === "ai");

export default function Textures() {
  return (
    <>
      <PencilDefs />
      <SpecimenHeader crumbs={["Brand", "Textures"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Quiet light behind the work, a little play at the edges.</h1>
          <p className="lede">
            Backgrounds for the site and the first-run moments, patterns for surfaces that need a grain, and small
            drawings for empty states. All of them are drawn from the same palette as the app, and all of them stay
            low enough that text and canvases sit on top without a fight.
          </p>
        </section>

        <h2 data-no>Backgrounds<span className="h2-aside">full-bleed · the site, Home, onboarding</span></h2>
        <div className="tx-bgs">
          <figure className="tx-bg">
            <div className="tx-bg-frame">
              <img className="tx-light" src={`${A}/backgrounds.svg`} alt="" />
              <img className="tx-dark" src={`${A}/backgrounds-dark.svg`} alt="" />
              <div className="tx-bg-content">
                <strong>What shall we make?</strong>
                <span>Light glass — a faint azure glow through frosted bands.</span>
              </div>
            </div>
            <figcaption><code>backgrounds.svg</code> · <code>backgrounds-dark.svg</code></figcaption>
          </figure>
          <figure className="tx-bg">
            <div className="tx-bg-frame">
              <img className="tx-light" src={`${A}/backgrounds-2.svg`} alt="" />
              <img className="tx-dark" src={`${A}/backgrounds-2-dark.svg`} alt="" />
              <div className="tx-bg-content">
                <strong>Good morning, Studio site.</strong>
                <span>Canvas morning — object colours drift at the edges. No spark: AI hasn't done anything here.</span>
              </div>
            </div>
            <figcaption><code>backgrounds-2.svg</code> · <code>backgrounds-2-dark.svg</code></figcaption>
          </figure>
        </div>
        <p>
          The centre stays calm so a headline or a prompt can sit on it. On narrow screens the edges crop away and only
          the quiet middle remains — that is intended.
        </p>

        <h2 data-no>Patterns<span className="h2-aside">seamless tiles · dots, frost grain, sticky confetti</span></h2>
        <div className="tx-patterns">
          <img src={`${A}/patterns.svg`} alt="Pattern sheet: canvas dots, frost grain and sticky confetti, each in light and dark." />
        </div>
        <p>
          Use the tiles by id (<code>mv2-pattern-dots-light</code>, <code>mv2-pattern-grain-dark</code>,
          <code> mv2-pattern-confetti-light</code> …). Confetti belongs to empty states and celebrations only — never
          behind a canvas you're working on.
        </p>

        <h2 data-no>Illustrations<span className="h2-aside">see the Illustration specimen</span><span className="st st--built">Built in the design system</span></h2>
        <p>
          Drawings for empty states and for the site are no longer flat spot files. They are eight hand-drawn scenes,
          built in stages, with one punchline each — documented in <code>preview/illustration</code>, and how they
          build in <code>preview/motion</code>. Three of them:
        </p>
        <div className="ill-grid ill-grid--3">
          {SHOWN.map((s) => (
            <figure key={s.name} className="ill-fig">
              <Illo parts={s.build()} title={s.title} width="100%" />
              <figcaption>
                <strong>{s.title}</strong>
                <span>{s.line}</span>
              </figcaption>
            </figure>
          ))}
        </div>
        <p>
          The app still draws the older spots today (<code>assets/organic/spot-*.svg</code>); the scenes replace
          them when the app adopts the pencil engine.
        </p>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · textures — seeded by the draw engine from the DS palette</span>
        <span>assets/organic/</span>
      </footer>
    </>
  );
}
