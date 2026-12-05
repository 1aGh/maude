/**
 * SPECIMEN — components-cards · maude-v2
 *
 * AS SHIPPED:   three cards exist in the product, and this page shows only those.
 *               1. Home › Recent canvases (app, home.css `.home-card`): --bg-1, --radius-lg, --shadow-sm
 *                  plus a 0.5px edge, padding 8 / 8 / 12; a 96 px picture (--radius-md); the name
 *                  (--type-sm semibold); one meta line "project · when" (--type-xs, --fg-2); a 28 px pin
 *                  (`.home-pin`) that shows on hover or focus and stays, on --accent-muted, when pinned;
 *                  a "Made by AI" chip at the bottom left of the picture. No hover lift, no shadow change,
 *                  no selected ring, no faces, no More button, no size switch.
 *               2. Home starters (`.home-starter`): a one-row card with a 44 × 32 drawing.
 *               3. Site cards (site-v2.css `.ps-card`, `.ps-feat`): --bg-1, 1px --border-subtle,
 *                  --radius-lg, --shadow-sm, padding --space-5; icon tile 36 px on --accent-soft.
 *               Projects on Home are list rows inside one panel, not cards (see components-list).
 * DEMONSTRATES: .cd-card (= .home-card) · .cd-pin (= .home-pin) · .chip--spark on --bg-2 ·
 *               .cd-starter (= .home-starter) · .cd-ps-card / .cd-ps-feat (= the site's .ps-card / .ps-feat).
 * COMPOSITION:  the Recent canvases shelf six across · the card with numbered anatomy · the five states
 *               the app draws · the starters · the site's start cards and one feature card · right / wrong.
 * COPY VOICE:   the user's canvases — "Studio site · 2 min ago", never paths or hashes.
 * A11Y:         the card's main area is one button (name + meta are its label); the pin is a second
 *               button beside it, named "Pin Homepage" / "Unpin Homepage".
 * NOTES:        Colour lives in the picture — the card itself stays neutral.
 */
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-cards.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

type Art = "home" | "onb" | "price" | "mobile" | "brand" | "board";
type Canvas = { name: string; art?: Art; meta: string; pinned?: boolean; ai?: boolean };

/* Home › Recent canvases: one meta line, "project · when". */
const CANVASES: Canvas[] = [
  { name: "Homepage", art: "home", meta: "Studio site · 2 min ago", pinned: true },
  { name: "Pricing", art: "price", meta: "Studio site · 1 hour ago" },
  { name: "Onboarding", art: "onb", meta: "Studio site · yesterday", ai: true },
  { name: "Mobile — detail", art: "mobile", meta: "Studio site · yesterday" },
  { name: "Brand moodboard", art: "board", meta: "Alligators brand · 28 Sep", ai: true },
  { name: "Game-day poster", art: "brand", meta: "Alligators brand · 26 Sep" },
];

/* Home › the starters under the question (home-starters.js, verbatim). */
const STARTERS: { title: string; detail: string; art: Art }[] = [
  { title: "A pricing page", detail: "with a yearly toggle", art: "price" },
  { title: "Three logo ideas", detail: "for a new brand", art: "brand" },
  { title: "Bring my existing brand", detail: "logo, colours, fonts", art: "board" },
];

/* maude.sh › Docs: the four start cards (docs-doors.tsx START, verbatim). */
const START: { title: string; body: string; d: string }[] = [
  { title: "Make your first canvas", body: "Ask AI for a draft, or draw it.", d: "M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11" },
  { title: "Invite your team", body: "One Share button, three roles.", d: "M6 7.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5zM2 13c.4-2 2-3 4-3s3.600 1 4 3M11 7.250a1.750 1.750 0 1 0 0-3.500M12 10.250c1.200.300 1.900 1.200 2.100 2.750" },
  { title: "Bring your design system", body: "Colours, type, components.", d: "M2.5 2.5h4.500v4.500h-4.500zM9 2.5h4.500v4.500H9zM2.5 9h4.500v4.500h-4.500zM9 9h4.500v4.500H9z" },
  { title: "Export anything", body: "PNG, PDF, video, or code.", d: "M8 9.5v-7M5.250 5.250L8 2.5l2.750 2.750M3 10v2a1.500 1.500 0 0 0 1.500 1.500h7A1.500 1.500 0 0 0 13 12v-2" },
];

function Ic({ d, size = 16 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
const PIN = "M6 2.5h4M7 2.5v3.5L4.5 8.5h7L9 6V2.5M8 8.5v5";

/** What is on the canvas, drawn small — the only place a card carries colour. */
function Thumb({ art, children }: { art?: Art; children?: ReactNode }) {
  return (
    <span className={`cd-thumb ${art ? `cd-art--${art}` : "cd-thumb--empty"}`}>
      {art ? <><i /><i /><i /><i /></> : null}
      {children}
    </span>
  );
}

/** The Home card (.home-card): a button with the picture, the name and one meta line; the pin sits beside it. */
function Card({ c, state }: { c: Canvas; state?: "hover" }) {
  return (
    <div className="cd-card" data-state={state}>
      <button className="cd-card-main" type="button">
        <span className="cd-pic">
          <Thumb art={c.art} />
          {c.ai ? <span className="chip chip--spark cd-ai"><Spark size={9} color="currentColor" />Made by AI</span> : null}
        </span>
        <strong>{c.name}</strong>
        <span className="cd-meta">{c.meta}</span>
      </button>
      <button className="icon-btn cd-pin" type="button" aria-pressed={c.pinned ? "true" : "false"} aria-label={`${c.pinned ? "Unpin" : "Pin"} ${c.name}`} title={c.pinned ? "Unpin" : "Pin"}>
        <Ic d={PIN} size={14} />
      </button>
    </div>
  );
}

const STATES: { k: string; note: string; c: Canvas; state?: "hover" }[] = [
  { k: "Rest", note: "Picture, name, one line: the project and when.", c: CANVASES[3] },
  { k: "Pointing at it", note: "The pin appears top right. The card does not move or change colour.", state: "hover", c: CANVASES[3] },
  { k: "Pinned", note: "The pin stays, on the soft accent fill.", c: CANVASES[0] },
  { k: "Made by AI", note: "A chip at the bottom left of the picture, in the spark text colour.", c: CANVASES[2] },
  { k: "No picture yet", note: "The picture slot is a plain grey well until the first one is made.", c: { name: "Untitled", meta: "Studio site · just now" } },
];

export default function ComponentsCards() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Cards"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>The picture first, the name second, one line under it.</h1>
          <p className="lede">
            You find a canvas by what's on it, so the Home card leads with its picture. Below it, the name,
            then the project and when you last opened it. The only control is the pin, and it waits until
            you point at the card.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Corners</dt><dd>card 14 › picture 10</dd></div>
          <div><dt>Padding</dt><dd>8 · 8 · 12</dd></div>
          <div><dt>Picture</dt><dd>96 px high</dd></div>
          <div><dt>Surface</dt><dd>--bg-1 · small shadow · hairline edge</dd></div>
        </dl>

        <h2 data-no>Home<span className="h2-aside">app · Recent canvases, six across</span></h2>
        <div className="stage cd-hero">
          <p className="cd-shelf-h">Recent canvases</p>
          <ul className="cd-cards">
            {CANVASES.map((c, i) => <li key={c.name}><Card c={c} state={i === 1 ? "hover" : undefined} /></li>)}
          </ul>
        </div>
        <p className="cd-hero-cap">
          Homepage is pinned, so its pin stays. Pricing is shown as if you were pointing at it. Onboarding
          and Brand moodboard were made by AI.
        </p>

        <h2 data-no>Anatomy<span className="h2-aside">one card, every part named</span></h2>
        <div className="cd-anat">
          <div className="cd-anat-stage">
            <div className="cd-anat-card">
              <Card c={{ ...CANVASES[2], pinned: true }} />
              <span className="cd-n cd-n--1">1</span>
              <span className="cd-n cd-n--2">2</span>
              <span className="cd-n cd-n--3">3</span>
              <span className="cd-n cd-n--4">4</span>
              <span className="cd-n cd-n--5">5</span>
            </div>
          </div>
          <ol className="cd-anat-key">
            <li><span className="cd-n">1</span><div><strong>Picture</strong><span>The canvas as it looks, 96 px high, corner 10 inside the card's 14, with a hairline edge.</span></div></li>
            <li><span className="cd-n">2</span><div><strong>Pin</strong><span>A 28 px icon button on its own solid chip, 12 px in from the top right. Hidden until you point or tab in; stays when pinned.</span></div></li>
            <li><span className="cd-n">3</span><div><strong>Made by AI</strong><span>A chip at the bottom left of the picture, only on canvases the AI made.</span></div></li>
            <li><span className="cd-n">4</span><div><strong>Name</strong><span>One line, semibold, small. Long names end with an ellipsis. The whole card is the button that opens it.</span></div></li>
            <li><span className="cd-n">5</span><div><strong>Project and when</strong><span>“Studio site · 2 min ago”, one line in the third text colour.</span></div></li>
          </ol>
        </div>

        <h2 data-no>States<span className="h2-aside">the five the app draws</span></h2>
        <div className="cd-states">
          {STATES.map((s) => (
            <figure className="cd-state" key={s.k}>
              <div className="cd-state-slot"><Card c={s.c} state={s.state} /></div>
              <figcaption><strong>{s.k}</strong><span>{s.note}</span></figcaption>
            </figure>
          ))}
        </div>

        <h2 data-no>Starters<span className="h2-aside">app · Home, under the question</span></h2>
        <div className="stage cd-starters-stage">
          <div className="cd-starters" role="group" aria-label="Ways to start">
            {STARTERS.map((s) => (
              <button className="cd-starter" type="button" key={s.title}>
                <span className={`cd-starter-art cd-art--${s.art}`} aria-hidden="true"><i /><i /><i /><i /></span>
                <span className="cd-starter-t"><strong>{s.title}</strong><span>{s.detail}</span></span>
              </button>
            ))}
          </div>
        </div>
        <p className="cd-hero-cap">
          A small card in one row: a 44 × 32 drawing, a title and a short second line. Same surface as the
          canvas card. Pointing at it lightens the fill one step; a click fills the question, it does not send.
        </p>

        <h2 data-no>On the site<span className="h2-aside">maude.sh · the same card, bigger padding, a 1 px edge</span></h2>
        <div className="cd-site">
          <div className="cd-site-start">
            {START.map((s) => (
              <a className="cd-ps-card" href="#" key={s.title} onClick={(e) => e.preventDefault()}>
                <span className="cd-ps-ico"><Ic d={s.d} size={16} /></span>
                <b>{s.title}</b>
                <span className="cd-ps-small">{s.body}</span>
              </a>
            ))}
          </div>
          <article className="cd-ps-card cd-ps-feat">
            <div className="cd-ps-feat-pic" aria-hidden="true">
              <span className="cd-ps-paper"><Thumb art="brand" /></span>
            </div>
            <div className="cd-ps-feat-txt">
              <h3 className="cd-ps-h3"><span className="cd-ps-ico"><Ic d="M4.5 6V2.5h7V6M4.5 11.5h-1A1.5 1.5 0 0 1 2 10V7.5A1.5 1.5 0 0 1 3.5 6h9A1.5 1.5 0 0 1 14 7.5V10a1.5 1.5 0 0 1-1.5 1.5h-1M4.5 9.5h7v4h-7z" size={14} /></span>Print-ready</h3>
              <p className="cd-ps-small">Flyers, posters and business cards, exported as PDFs a print shop will accept.</p>
            </div>
          </article>
        </div>
        <p className="cd-hero-cap">
          Left: the four start cards on the Docs page. Right: a feature card from the home page — a 180 px
          picture, then an icon tile, a display-face title and one small paragraph.
        </p>

        <h2 data-no>Right and wrong</h2>
        <div className="cd-compare">
          <figure className="cd-case">
            <div className="cd-case-slot"><Card c={CANVASES[0]} /></div>
            <figcaption><strong className="cd-ok">Right</strong> The picture, the name, the project and a plain time. Everything technical waits under Advanced in the canvas's own panel.</figcaption>
          </figure>
          <figure className="cd-case">
            <div className="cd-case-slot">
              <article className="cd-card cd-wrong">
                <div className="cd-card-main">
                  <span className="cd-pic"><span className="cd-thumb cd-wrong-thumb"><span className="cd-wrong-stamp">IDLE</span></span></span>
                  <strong className="cd-wrong-mono">ui/homepage.tsx</strong>
                  <span className="cd-meta cd-wrong-mono">a3f9c21 · main · 2026-10-05T19:42</span>
                </div>
              </article>
            </div>
            <figcaption><strong className="cd-bad">Wrong</strong> A file path for a name, a commit and a branch for a time, a status stamp on the picture. Nobody recognises their work from this.</figcaption>
          </figure>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · cards</span>
        <span>Home card · starters · site cards — the three that ship</span>
      </footer>
    </>
  );
}
