/**
 * SPECIMEN — components-callout · maude-v2
 *
 * DEMONSTRATES: (1) THE CALLOUT as shipped — `.sh-callout` in the `.sh-callouts` stack, top
 *               centre under the pill row, up to 560 wide: --bg-2, --radius-lg, --shadow-lg + the
 *               0.5 px island edge, --type-sm · a 28 px round --bg-3 plate with the glyph in the
 *               tone's text colour (a warn or error plate adds a 1 px ring) · title, then a --type-xs
 *               --fg-2 detail · one small primary action · a × unless the action is "Got it" ·
 *               the Advanced fold for the raw facts. (2) THE TOUR STEP `.mdcc-tour__card`.
 *               (3) The inline notices: the banner `.v2ac-banner`, the chat mode notice
 *               `.ai-modebar`, the hint line `.v2sh-hint`, the legacy `.callout`.
 * COMPOSITION:  the stack over a slice of the app · the four tones · the fold open · the tour
 *               step on its spot · the inline notices with where each is used.
 * COPY VOICE:   the app's own sentences (callouts.jsx, collab-tour.js).
 * WHEN SCAFFOLDED: universal (default-on).
 * NOTES:        A callout stays while it is true and at most three stack. There is no AI-tone
 *               callout in the app; AI speaks in the chat panel.
 */
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-callout.css";
import { Mark, SpecimenHeader } from "./_specimen-controls";

type Tone = "ok" | "info" | "warn" | "error";

const TONE_GLYPH: Record<Tone, ReactNode> = {
  ok: <><circle cx="8" cy="8" r="5.75" /><path d="M5.5 8.25l1.75 1.75 3.25-3.75" /></>,
  info: <><circle cx="8" cy="8" r="5.75" /><path d="M8 7.25v3.5M8 5.25h.01" /></>,
  warn: <><path d="M8 2.75l5.75 10H2.25z" /><path d="M8 6.75v2.5M8 11h.01" /></>,
  error: <><path d="M8 2.75l5.75 10H2.25z" /><path d="M8 6.75v2.5M8 11h.01" /></>,
};

function Callout({ tone, title, detail, action, close = true, children }: { tone: Tone; title: string; detail?: string; action?: string; close?: boolean; children?: ReactNode }) {
  return (
    <div className={`sh-callout sh-callout--${tone}${children ? " sh-callout--fold" : ""}`} role={tone === "error" ? "alert" : "status"}>
      <span className="sh-callout-ic" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{TONE_GLYPH[tone]}</svg>
      </span>
      <span className="sh-callout-t">{title}{detail ? <span>{detail}</span> : null}</span>
      {action ? <button type="button" className="btn btn--sm btn--primary">{action}</button> : null}
      {close ? <button type="button" className="sh-callout-x" aria-label="Dismiss" title="Dismiss">×</button> : null}
      {children}
    </div>
  );
}

const TONES: { tone: Tone; name: string; el: ReactNode }[] = [
  { tone: "ok", name: "Good news · --status-success-text", el: <Callout tone="ok" title="Maude updated" detail="Restart to use the new version. Your work is saved." action="Restart now" /> },
  { tone: "info", name: "For your information · --status-info", el: <Callout tone="info" title="You can look at this project, not change it." action="Got it" close={false} /> },
  { tone: "warn", name: "Needs a look · --status-warn-text, with a ring", el: <Callout tone="warn" title="“Pricing” changed in two places" detail="Kept your newer version. The other one is saved in Version history." /> },
  { tone: "error", name: "Did not happen · --status-error-text, with a ring", el: <Callout tone="error" title="2 canvases not syncing" detail="The cloud refused them. Your edits are kept on this Mac." /> },
];

const INLINE: { cls: string; where: string; el: ReactNode }[] = [
  { cls: ".v2ac-banner", where: "Top centre of the canvas, when the canvas you are on was moved to the trash", el: <div className="island v2ac-banner"><span className="v2ac-banner-ic" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" /></svg></span><span className="v2ac-banner-t">Tereza moved Onboarding to the trash<span>You can keep looking. Your unsent changes stay with it.</span></span><button type="button" className="btn btn--sm btn--primary">Restore</button></div> },
  { cls: ".ai-modebar", where: "Above the thread in the AI chat panel, while AI may only suggest", el: <div className="ai-modebar"><span className="ai-modebar-t"><strong>AI is set to suggest only.</strong> The canvas won't change.</span><button type="button" className="btn btn--sm">Allow changes</button></div> },
  { cls: ".v2sh-hint", where: "Under a field in the Share sheet", el: <p className="v2sh-hint">Invites send when this Mac is online.</p> },
  { cls: ".callout", where: "The older bordered note, still used in Settings and Help", el: <div className="callout callout--warn"><strong>Sign in again.</strong> Your session ended, so sync is paused.</div> },
];

export default function ComponentsCallout() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Callouts"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Callouts</h1>
          <p className="lede">
            A callout is one floating line at the top of the canvas that says how your work is doing.
            It stays while it is true and offers one action at most.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Callout</dt><dd><span className="mono">.sh-callout</span> · up to 560 wide</dd></div>
          <div><dt>Surface</dt><dd>--bg-2 · --radius-lg · --shadow-lg</dd></div>
          <div><dt>Icon</dt><dd>28 px round, --bg-3</dd></div>
          <div><dt>Action</dt><dd>one small primary button</dd></div>
        </dl>

        <h2 data-no>In the app<span className="h2-aside">top centre, under the pill row</span></h2>
        <div className="stage co-hero">
          <div className="co-board" aria-hidden="true">
            <div className="co-board-img" />
            <div className="co-board-body"><strong>Homepage</strong><span>Hero, pricing and footer.</span></div>
          </div>
          <div className="island co-pill" aria-hidden="true"><Mark size={22} title="" /><span>Studio site</span><span className="co-pill-sep">/</span><span className="co-pill-canvas">Homepage</span></div>
          <div className="island co-tr" aria-hidden="true"><span className="btn btn--primary btn--sm">Share</span></div>
          <div className="sh-callouts">
            <Callout tone="warn" title="“Pricing” changed in two places" detail="Kept your newer version. The other one is saved in Version history." />
            <Callout tone="ok" title="Repo state changed" detail="Reload to pick up the new files." action="Reload" />
          </div>
        </div>

        <h2 data-no>Four tones<span className="h2-aside">the colour is on the glyph, the words stay ink</span></h2>
        <div className="co-tones">
          {TONES.map((t) => (
            <div className="co-tone" key={t.tone}>
              <div className="co-tone-demo">{t.el}</div>
              <span>{t.name}</span>
            </div>
          ))}
        </div>

        <h2 data-no>With the facts folded in<span className="h2-aside">Advanced keeps the raw detail</span></h2>
        <div className="stage co-fold-stage">
          <Callout tone="info" title="3 changes are waiting to reach the cloud." detail="They're safe on this Mac. The cloud is busy and asked to wait — the next try is in 40 seconds, by itself." action="Try now">
            <div className="sh-callout-fold">
              <span className="sh-callout-fold-hd"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 6.5l3 3 3-3" /></svg>Advanced</span>
              <div className="sh-callout-row"><span>Reply</span><span className="sh-callout-mono">429 · rate limited</span></div>
              <div className="sh-callout-row"><span>Next try</span><span className="sh-callout-mono">14:02:40</span></div>
              <div className="sh-callout-row sh-callout-row--sub"><span>Waiting · 3</span><button type="button" className="btn btn--ghost btn--sm">Copy</button></div>
              <div className="sh-callout-files sh-callout-mono"><span>ui/Homepage.tsx</span><span>ui/Pricing.tsx</span><span>ui/Pricing.meta.json</span></div>
              <p className="sh-callout-hint">A full compare is Resync now, in Menu › Diagnostics › Advanced.</p>
            </div>
          </Callout>
        </div>
        <div className="co-facts">
          <div><strong>Plate</strong>--bg-2 on --radius-lg with --shadow-lg and the 0.5 px island edge. Padding 8, with 12 before the icon.</div>
          <div><strong>Words</strong>The title is --type-sm in --fg-0. The detail under it is --type-xs in --fg-2.</div>
          <div><strong>Leaving</strong>The × dismisses. A callout whose action is “Got it” has no ×. At most three show at once.</div>
        </div>

        <h2 data-no>The tour step<span className="h2-aside">Help › Take the tour</span></h2>
        <div className="stage co-tour-stage">
          <div className="co-tour-scrim" aria-hidden="true" />
          <div className="island co-tour-target" aria-hidden="true"><span className="co-face co-face--sky">T</span><span className="co-face co-face--green">J</span></div>
          <div className="mdcc-tour__card" role="dialog" aria-label="Who is here">
            <div className="mdcc-tour__step">2 / 6</div>
            <div className="mdcc-tour__title">Who is here</div>
            <div className="mdcc-tour__body">Everyone in this canvas shows as a face, and their cursor moves on the canvas live. Pick a face to follow that person.</div>
            <div className="mdcc-tour__hint"><span className="mdcc-tour__hint-dot" aria-hidden="true" />Open any canvas from the sidebar to follow along.</div>
            <div className="mdcc-tour__actions">
              <button type="button" className="mdcc-tour__skip">Skip</button>
              <div className="mdcc-tour__nav"><button type="button" className="mdcc-tour__back">Back</button><button type="button" className="mdcc-tour__next">Next</button></div>
            </div>
          </div>
        </div>
        <div className="co-facts">
          <div><strong>Card</strong>--bg-2 with a 1 px --border-strong line, --radius-lg, --shadow-lg, 16 px padding.</div>
          <div><strong>Spot</strong>The control it is about gets a 2 px --accent ring; the rest is under --bg-0 at 55 %.</div>
          <div><strong>Words</strong>The step count in mono, a display title, a body in --fg-1, and a tinted line when you have to do something first.</div>
        </div>

        <h2 data-no>Inline notices<span className="h2-aside">inside a panel or a sheet</span></h2>
        <div className="co-inline">
          {INLINE.map((n) => (
            <div className="co-inline-cell" key={n.cls}>
              <div className="co-inline-demo">{n.el}</div>
              <span className="mono">{n.cls}</span>
              <span>{n.where}</span>
            </div>
          ))}
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · callouts</span>
        <span>From v2/shell/callouts.css, v2/help/help.css and v2/access/access.css</span>
      </footer>
    </>
  );
}
