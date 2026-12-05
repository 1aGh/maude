/**
 * SPECIMEN — components-dialogs · maude-v2
 *
 * DEMONSTRATES: the four dialog shells the app ships, each under its own class name:
 *               (1) the kit dialog — --bg-2 · --radius-xl · 24 px padding · --shadow-lg + the 0.5 px
 *               island edge · title --type-md semibold · body --type-sm --fg-1 · buttons right
 *               (.gi-dialog, .dsr-dialog, .ai-conn-sheet); (2) the Share sheet (.v2sh-sheet) — the same
 *               material, 440 wide, anchored under the Share cluster with no veil; (3) the bar dialog
 *               (.sh-dialog) — 540 wide, --bg-1, 1 px border, --radius-lg, a header bar with a display-font
 *               title and a footer bar; (4) the small asks (.island.nd-dialog, .v2sh-confirm) — 380 wide.
 * COMPOSITION:  the kit dialog as a yes/no ask, the Connect sheet and the design-system review sheet ·
 *               the Share sheet under its button · the bar dialog as the sync consent · the small asks ·
 *               a list of which shipped dialog uses which shell · three rules.
 * COPY VOICE:   the title asks with the verb of the primary button ("Move “Onboarding” to the trash?" →
 *               Move to trash); the other button is Cancel; the body says what happens to the work.
 * WHEN SCAFFOLDED: universal (default-on).
 * NOTES:        Every surface here is opaque — no blur. Veils: --bg-0 at 72 % under the kit dialog,
 *               --canvas-bg at 72 % under the review and Connect sheets, --bg-0 at 62 % (dialog 12vh from
 *               the top) under the bar dialog, --scrim under the small asks. Open motion is sh-pop
 *               (--dur-route, 4 px rise + 0.985 scale).
 */
import "./_layout.css";
import "./components-dialogs.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

function X({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
    </svg>
  );
}
function Caret() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}
function Check({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}
function LinkIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M7 9.2a2.6 2.6 0 0 0 3.7 0l2.1-2.1a2.6 2.6 0 0 0-3.7-3.7l-.8.8" />
      <path d="M9 6.8a2.6 2.6 0 0 0-3.7 0L3.2 8.9a2.6 2.6 0 0 0 3.7 3.7l.8-.8" />
    </svg>
  );
}
function People() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <circle cx="6" cy="6" r="2.2" /><path d="M2 13c.4-2.2 2-3.4 4-3.4s3.6 1.2 4 3.4" /><circle cx="11.4" cy="6.6" r="1.6" /><path d="M11.6 9.8c1.4.2 2.2 1.2 2.4 2.8" />
    </svg>
  );
}

const USES: { name: string; cls: string; note: string }[] = [
  { name: "Quit while AI works", cls: ".gi-dialog", note: "Kit dialog, 380 wide. Veil --bg-0 at 72 %." },
  { name: "Create a project", cls: ".cp-dialog", note: "Kit dialog material; its own body layout." },
  { name: "Update canvases with …?", cls: ".dsr-dialog", note: "Kit dialog, 640 wide, scrolls inside. Veil --canvas-bg at 72 %." },
  { name: "Connect your Claude account?", cls: ".ai-conn-sheet", note: "Kit dialog with --shadow-md. Centred over a --canvas-bg veil, or inline in the AI chat panel." },
  { name: "Share", cls: ".v2sh-sheet", note: "Kit material, 440 wide, top-right under the Share cluster. No veil; a click outside closes it." },
  { name: "Ask AI to generate", cls: ".sh-dialog", note: "Bar dialog, 540 wide, mono labels beside each select." },
  { name: "Report a bug", cls: ".sh-dialog", note: "Bar dialog; the body scrolls." },
  { name: "Rename, sync consent", cls: ".sh-dialog", note: "Bar dialog with a footer bar." },
  { name: "Settings", cls: ".sh-dialog.is-settings", note: "Bar dialog at 760 wide with a tab rail." },
  { name: "Name a canvas, Move to the trash?", cls: ".island.nd-dialog", note: "Small ask on the island material, 380 wide, title --type-base." },
  { name: "Remove a person from Share", cls: ".v2sh-confirm", note: "Small ask, --bg-1 with a 1 px border, title --type-md." },
];

export default function ComponentsDialogs() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Dialogs"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Dialogs and sheets</h1>
          <p className="lede">
            The app ships four dialog shells. New work uses the kit dialog; the bar dialog is the older
            shell that Generate, Report a bug and Settings still use. Each is shown here with the class
            name it has in the app.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Kit dialog</dt><dd>--bg-2 · --radius-xl · 24 px</dd></div>
          <div><dt>Bar dialog</dt><dd>--bg-1 · 1 px border · --radius-lg</dd></div>
          <div><dt>Shadow</dt><dd>--shadow-lg, no blur</dd></div>
          <div><dt>Opens with</dt><dd>sh-pop · --dur-route</dd></div>
        </dl>

        {/* ── 1 · Kit dialog ───────────────────────────────────────────── */}
        <h2 data-no>The kit dialog<span className="h2-aside">.gi-dialog · title, one paragraph, buttons at the right</span></h2>
        <div className="stage dg-stage">
          <span className="dg-veil gi-scrim" aria-hidden="true" />
          <div className="gi-dialog ai-quit-dialog" role="dialog" aria-labelledby="dg-quit-t">
            <h3 id="dg-quit-t" className="ai-quit-title">Quit while AI is working?</h3>
            <p className="ai-quit-body">AI is still working on “Homepage”. If you quit now it stops, and what it has finished is kept.</p>
            <div className="ai-quit-actions">
              <button className="btn" type="button">Cancel</button>
              <button className="btn btn--primary" type="button">Quit</button>
            </div>
          </div>
        </div>

        <h3>The same material, as a sheet with content</h3>
        <div className="stage dg-stage dg-stage--stack">
          <span className="dg-veil ai-conn-veil" aria-hidden="true" />
          <div className="dg-col">
            <div className="ai-conn-sheet" role="dialog" aria-labelledby="dg-conn-t">
              <p className="ai-conn-t" id="dg-conn-t">Connect your Claude account?</p>
              <div className="ai-conn-b">
                <p>Connect your Claude account to let AI draft this.</p>
                <div className="ai-conn-opt">
                  <span className="ai-conn-ic" aria-hidden="true"><Spark size={16} /></span>
                  <span className="ai-conn-txt">
                    <strong>Claude Pro or Max</strong>
                    <span>Sign in through your browser. Claude Code is set up for you.</span>
                  </span>
                </div>
              </div>
              <div className="ai-conn-acts">
                <button className="btn" type="button">Cancel</button>
                <button className="btn btn--primary" type="button">Connect</button>
              </div>
            </div>
            <p className="dg-cap">Connect sheet · .ai-conn-sheet</p>
          </div>
          <div className="dg-col">
            <div className="dsr-dialog" role="dialog" aria-labelledby="dg-dsr-t">
              <h3 id="dg-dsr-t" className="dsr-title">Update canvases with the new Accent?</h3>
              <div className="dsr-body">
                <p className="dsr-sw-line">
                  <span className="dsr-sw-pair"><span className="dsr-chip dsr-chip--before" />→<span className="dsr-chip dsr-chip--after" /></span>
                  <b>Accent</b>
                  <span className="dsr-ok"><Check size={12} />Fine in Light and Dark</span>
                </p>
                <p className="dsr-head">
                  <span className="dg-tick"><Check /></span>
                  <b>2 of 3 canvases</b>
                  <span className="seg dsr-seg" role="group" aria-label="Show the canvases">
                    <button type="button" aria-pressed="false">Before</button>
                    <button type="button" aria-pressed="true">After</button>
                  </span>
                </p>
                <div className="dsr-list">
                  <span className="dsr-row"><span className="dg-tick"><Check /></span><span className="dsr-thumb" /><span className="dsr-name">Homepage</span><em className="dsr-count">12 places</em></span>
                  <span className="dsr-row"><span className="dg-tick"><Check /></span><span className="dsr-thumb" /><span className="dsr-name">Pricing</span><em className="dsr-count">7 places</em></span>
                  <span className="dsr-row" data-off="true"><span className="dg-tick" data-off="true"><Check /></span><span className="dsr-thumb" /><span className="dsr-name">Onboarding</span><em className="dsr-count">4 places</em></span>
                </div>
                <p className="dsr-fine">A canvas you leave out keeps its look. You can update it later.</p>
              </div>
              <div className="dsr-acts">
                <button className="btn" type="button">Cancel</button>
                <button className="btn btn--primary" type="button">Update 2 canvases</button>
              </div>
            </div>
            <p className="dg-cap">Design system review · .dsr-dialog (640 wide in the app)</p>
          </div>
        </div>

        {/* ── 2 · Share sheet ──────────────────────────────────────────── */}
        <h2 data-no>The Share sheet<span className="h2-aside">.v2sh-sheet · 440 wide, 64 px from the top, under the Share cluster, no veil</span></h2>
        <div className="stage dg-stage--share">
          <span className="dg-board-lab">Hero</span>
          <span className="dg-board" aria-hidden="true" />
          <div className="dg-cluster">
            <button className="btn btn--ghost" type="button">Present</button>
            <button className="btn btn--primary" type="button" aria-expanded="true">Share</button>
          </div>
          <div className="v2sh-sheet" role="dialog" aria-labelledby="dg-share-t">
            <div className="v2sh-hd">
              <h3 id="dg-share-t" className="v2sh-t">Share “Homepage”</h3>
              <button className="v2sh-x" type="button" aria-label="Close"><X /></button>
            </div>
            <p className="v2sh-sub-t">in Studio site</p>
            <div className="v2sh-seg" role="group" aria-label="Share">
              <button className="v2sh-seg-b" type="button" aria-pressed="true">This canvas</button>
              <button className="v2sh-seg-b" type="button" aria-pressed="false">Whole project</button>
            </div>
            <div className="v2sh-inv">
              <input className="input v2sh-inv-in" placeholder="Name or email" aria-label="Name or email" />
              <span className="v2sh-inv-role">Can edit<Caret /></span>
              <button className="btn btn--primary" type="button">Invite</button>
            </div>
            <div className="v2sh-ppl">
              <p className="v2sh-ppl-h"><span>People</span><span>3</span></p>
              <div className="v2sh-pp">
                <span className="sh-pface" style={{ background: "var(--object-sky)" }}>M</span>
                <span className="v2sh-pp-t"><span>Michal (you)</span><span className="v2sh-pp-s">michal@studio.example</span></span>
                <span className="v2sh-role v2sh-role--quiet">Owner</span>
              </div>
              <div className="v2sh-pp" data-hl="true">
                <span className="sh-pface" style={{ background: "var(--object-lilac)" }}>T</span>
                <span className="v2sh-pp-t"><span>Tereza</span><span className="v2sh-pp-s">tereza@studio.example</span></span>
                <button className="v2sh-role" type="button">Can edit<span className="v2sh-role-ch"><Caret /></span></button>
              </div>
              <div className="v2sh-pp">
                <span className="v2sh-pp-team"><People /></span>
                <span className="v2sh-pp-t"><span>Everyone in Studio site</span><span className="v2sh-pp-s">4 people</span></span>
                <button className="v2sh-role" type="button">Can comment<span className="v2sh-role-ch"><Caret /></span></button>
              </div>
            </div>
            <div className="v2sh-link">
              <span className="v2sh-link-ic"><LinkIcon /></span>
              <span className="v2sh-link-t">Anyone in Studio site with the link<span>Can comment</span></span>
              <button className="btn btn--sm" type="button">Copy link</button>
            </div>
          </div>
        </div>

        {/* ── 3 · Bar dialog ───────────────────────────────────────────── */}
        <h2 data-no>The bar dialog<span className="h2-aside">.sh-dialog · header bar, body, footer bar · sits 12vh from the top</span></h2>
        <div className="stage dg-stage dg-stage--top">
          <span className="dg-veil sh-scrim" aria-hidden="true" />
          <div className="sh-dialog" role="dialog" aria-label="This project syncs with design.studio.example">
            <div className="sh-dialog-hd">
              <span className="sh-dialog-title">This project syncs with design.studio.example</span>
              <button className="dg-x" type="button" aria-label="Close"><X /></button>
            </div>
            <div className="sh-dialog-bd">
              <p className="dg-consent">Studio site is linked to a team server. Syncing sends its canvases there and brings the team's changes to this Mac.</p>
              <div className="sh-dialog-row">
                <span className="sh-dialog-lbl">Sync</span>
                <span className="sh-select">Canvases and assets<Caret /></span>
              </div>
            </div>
            <div className="sh-dialog-ft">
              <button className="btn btn--ghost" type="button">Not now</button>
              <button className="btn btn--primary" type="button">Sync</button>
            </div>
          </div>
        </div>

        {/* ── 4 · Small asks ───────────────────────────────────────────── */}
        <h2 data-no>Small asks<span className="h2-aside">380 wide · a yes or no, or one field</span></h2>
        <div className="stage dg-stage dg-stage--pair">
          <span className="dg-veil nd-scrim" aria-hidden="true" />
          <div className="dg-col">
            <div className="nd-dialog" role="dialog" aria-labelledby="dg-nd-t">
              <h3 id="dg-nd-t" className="nd-title">Move “Onboarding” to the trash?</h3>
              <p className="nd-body">You can bring it back from the Trash.</p>
              <div className="nd-acts">
                <button className="btn" type="button">Cancel</button>
                <button className="btn btn--danger" type="button">Move to trash</button>
              </div>
            </div>
            <p className="dg-cap">.island.nd-dialog · island material, title --type-base</p>
          </div>
          <div className="dg-col">
            <div className="nd-dialog" role="dialog" aria-labelledby="dg-nd2-t">
              <h3 id="dg-nd2-t" className="nd-title">New canvas</h3>
              <label className="field">
                <span className="field-label">Name</span>
                <input className="input" defaultValue="Untitled" />
              </label>
              <div className="nd-acts">
                <button className="btn" type="button">Cancel</button>
                <button className="btn btn--primary" type="button">Create</button>
              </div>
            </div>
            <p className="dg-cap">The same shell with one field</p>
          </div>
        </div>
        <div className="stage dg-stage">
          <span className="dg-veil sh-scrim" aria-hidden="true" />
          <div className="dg-col">
            <div className="v2sh-confirm" role="dialog" aria-labelledby="dg-rm-t">
              <p className="v2sh-confirm-t" id="dg-rm-t">Remove Tereza from Homepage?</p>
              <div className="v2sh-confirm-b">
                <button className="btn" type="button">Cancel</button>
                <button className="btn btn--danger" type="button">Remove</button>
              </div>
            </div>
            <p className="dg-cap">.v2sh-confirm · Share's own ask: --bg-1, 1 px border, title --type-md</p>
          </div>
        </div>

        {/* ── Where each ships ─────────────────────────────────────────── */}
        <h2 data-no>Which dialog uses which shell</h2>
        <div className="dg-uses">
          {USES.map((u) => (
            <div className="dg-use" key={u.name}>
              <strong>{u.name}</strong>
              <code>{u.cls}</code>
              <span>{u.note}</span>
            </div>
          ))}
        </div>

        <div className="dg-rules">
          <div><strong>The title asks, the button answers</strong><span>The primary button repeats the title's verb. The other button is Cancel.</span></div>
          <div><strong>One primary</strong><span>Azure for the way forward. A destructive verb is .btn--danger: red words on the plain button, never a red fill.</span></div>
          <div><strong>Opaque, one plane up</strong><span>No blur on any dialog. The veil is a tint of the page behind, never black.</span></div>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · dialogs</span>
        <span>.gi-dialog · .v2sh-sheet · .sh-dialog · .nd-dialog</span>
      </footer>
    </>
  );
}
