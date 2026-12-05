/**
 * SPECIMEN — components-tables · maude-v2
 *
 * AS SHIPPED:   Maude has no data table component. Version history, Exports, Canvases and Layers are
 *               lists (see components-list). What ships as a real <table> is small and read-only:
 *               1. the role matrix in Share › Advanced (app, `.v2sh-mx`, share.css);
 *               2. the compare table on the site's Maude Cloud page (`.ps-compare`, site-v2.css).
 *               What ships as "label on the left, value on the right" is not a table either:
 *               3. the Advanced rows of a panel (`.lp-adv-row`, 28 px, key --fg-1, value --fg-0);
 *               4. the inspector's property rows (`.insp-cp-row`, 32 px, a 92 px label column).
 *               This specimen shows those four and nothing else. The earlier Version history and
 *               Exports tables were removed: the app never drew them as tables.
 * DEMONSTRATES: .tb-mx (role matrix: --type-xs semibold cells, 32 px rows, 0.5px --border-subtle
 *               rules, ticks and dashes in --fg-1 as drawn today) · .tb-compare (site: --bg-1 body,
 *               --bg-0 header, 1px --border-subtle, --radius-lg, the last column head in --accent-text)
 *               · .tb-kv (Advanced rows) · .tb-prop (inspector property rows).
 * COMPOSITION:  each of the four in the surface it lives in, with the real words from the product.
 * COPY VOICE:   the app's own: "Can edit", "Can comment", "Can view"; the site's compare rows verbatim.
 * NOTES:        No sorting, no selection, no row hover, no sticky header — none of the shipped tables
 *               has them. If a data table is ever needed, design it first; do not copy this page.
 */
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-tables.css";
import { SpecimenHeader } from "./_specimen-controls";

function Ic({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
const CHECK = <path d="M3.5 8.5l3 3 6-7" />;
const CHEVRON = <path d="M6.5 5l3 3-3 3" />;
const COPY = (<><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5v-2A1.5 1.5 0 0 0 9 2H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 10h1.5" /></>);

/* Share › Advanced — who can do what (share-model.js ROLE_MATRIX, verbatim). The number is how many
   roles, strongest first, may do it. */
const ROLES = ["Owner", "Can edit", "Can comment", "Can view"];
const MATRIX: [string, number][] = [
  ["Look", 4],
  ["Comment", 3],
  ["Download and export", 3],
  ["Draw annotations", 2],
  ["Change artboards", 2],
  ["Use AI on it", 2],
  ["Move to the trash", 2],
  ["Invite people", 1],
];

/* maude.sh › Maude Cloud — the compare table (site/app/(home)/cloud/page.tsx COMPARE, verbatim). */
const COMPARE: [string, string, string][] = [
  ["Who runs the server", "You, with one command", "We do"],
  ["Updates", "When you pull a new release", "Automatic"],
  ["Backups", "Your own backup target", "Included, with full history"],
  ["Your address", "Your own domain", "Its own address on Maude Cloud"],
  ["Leaving", "It's already yours", "One-click export, plus your GitHub copy"],
];

export default function ComponentsTables() {
  return (
    <>
      <SpecimenHeader crumbs={["Components", "Tables"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Maude has two small tables. Everything else is a list.</h1>
          <p className="lede">
            Version history, Exports, Canvases and Layers are lists of rows, not tables. A real table
            shows up twice: who can do what in Share, and the compare table on the Maude Cloud page.
            Both are read-only. Next to them sit two kinds of label-and-value rows.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Real tables</dt><dd>2 · both read-only</dd></div>
          <div><dt>Role matrix</dt><dd>32 px rows · 0.5 px rules</dd></div>
          <div><dt>Compare</dt><dd>12 / 16 padding · 1 px rules</dd></div>
          <div><dt>Label rows</dt><dd>Advanced 28 px · inspector 32 px</dd></div>
        </dl>

        <h2 data-no>Who can do what<span className="h2-aside">app · Share › Advanced</span></h2>
        <div className="tb-pair">
          <div className="island island--pad tb-sheet">
            <p className="island-title">Who can do what</p>
            <table className="tb-mx">
              <thead>
                <tr>
                  <th scope="col"><span className="tb-sr">What</span></th>
                  {ROLES.map((r) => <th key={r} scope="col">{r}</th>)}
                </tr>
              </thead>
              <tbody>
                {MATRIX.map(([what, n]) => (
                  <tr key={what}>
                    <th scope="row">{what}</th>
                    {ROLES.map((r, i) => (
                      <td key={r} className={i < n ? "tb-mx-yes" : "tb-mx-no"}>
                        {i < n ? <Ic>{CHECK}</Ic> : "—"}
                        <span className="tb-sr">{i < n ? "Yes" : "No"}</span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="tb-notes">
            <li><strong>Small type.</strong> Column heads and cells are the smallest text size, semibold, in the second text colour. The row name is one size up, regular, in the first.</li>
            <li><strong>Hairline rules.</strong> A 0.5 px line under every row, the header included. No fill, no zebra, no outer border.</li>
            <li><strong>A tick or a dash.</strong> Both in the second text colour, as the app draws them today. Screen readers hear “Yes” or “No”.</li>
            <li><strong>Nothing to click.</strong> No hover, no sorting, no selection.</li>
          </ul>
        </div>

        <h2 data-no>Self-host or Maude Cloud<span className="h2-aside">site · maude.sh › Maude Cloud</span></h2>
        <table className="tb-compare">
          <thead>
            <tr>
              <th scope="col"><span className="tb-sr">Question</span></th>
              <th scope="col">Self-host · free</th>
              <th scope="col">Maude Cloud</th>
            </tr>
          </thead>
          <tbody>
            {COMPARE.map(([q, a, b]) => (
              <tr key={q}>
                <td>{q}</td>
                <td>{a}</td>
                <td>{b}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="tb-cap">
          One rounded card on the panel surface with a 1 px edge. The header row sits on the page ground;
          the last column's head is in the accent text colour. The question column is 22 % wide, in the
          third text colour.
        </p>

        <h2 data-no>Label and value rows<span className="h2-aside">app · not tables, but where settings and facts line up</span></h2>
        <div className="tb-pair tb-pair--even">
          <figure className="tb-fig">
            <div className="island island--pad tb-panel">
              <p className="island-title">Canvases</p>
              <div className="tb-adv">
                <span className="tb-adv-btn"><span className="tb-adv-ch"><Ic size={12}>{CHEVRON}</Ic></span>Advanced</span>
                <div className="tb-kv-list">
                  <div className="tb-kv">
                    <span className="tb-kv-k">Show file names</span>
                    <span className="tb-kv-v"><button className="switch" type="button" role="switch" aria-checked="false" aria-label="Show file names" /></span>
                  </div>
                  <div className="tb-kv">
                    <span className="tb-kv-k">Show hidden files</span>
                    <span className="tb-kv-v"><button className="switch" type="button" role="switch" aria-checked="true" aria-label="Show hidden files" /></span>
                  </div>
                  <div className="tb-kv">
                    <span className="tb-kv-k">Open canvas</span>
                    <span className="tb-kv-v tb-kv-mono">ui/Homepage.tsx</span>
                  </div>
                  <div className="tb-kv">
                    <span className="tb-kv-k">Folder</span>
                    <span className="tb-kv-v">
                      <span className="tb-kv-mono">~/Projects/studio-site</span>
                      <button className="icon-btn k-icon-sm" type="button" aria-label="Copy the folder path"><Ic>{COPY}</Ic></button>
                    </span>
                  </div>
                  <div className="tb-kv">
                    <span className="tb-kv-k">Trash</span>
                    <span className="tb-kv-v">3 things <button className="btn btn--ghost btn--sm" type="button">Open</button></span>
                  </div>
                </div>
              </div>
            </div>
            <figcaption>
              <strong>Advanced rows · 28 px.</strong> The label never gives way; a long value clips instead.
              Label in the second text colour, value in the first, pushed to the right. Paths are in mono.
            </figcaption>
          </figure>

          <figure className="tb-fig">
            <div className="island island--pad tb-panel">
              <p className="island-title">Layout</p>
              <div className="tb-prop">
                <span className="tb-prop-dot is-set" aria-hidden="true" />
                <span className="tb-prop-k">Direction</span>
                <span className="seg" role="group" aria-label="Direction">
                  <button type="button" aria-pressed="true">Column</button>
                  <button type="button" aria-pressed="false">Row</button>
                </span>
              </div>
              <div className="tb-prop">
                <span className="tb-prop-dot is-set" aria-hidden="true" />
                <span className="tb-prop-k">Gap</span>
                <span className="tb-numf"><span className="tb-numf-k">G</span><span className="tb-numf-v">24</span></span>
              </div>
              <div className="tb-prop">
                <span className="tb-prop-dot" aria-hidden="true" />
                <span className="tb-prop-k">Padding</span>
                <span className="tb-numf"><span className="tb-numf-k">P</span><span className="tb-numf-v">32</span></span>
              </div>
              <div className="tb-prop is-unset">
                <span className="tb-prop-dot" aria-hidden="true" />
                <span className="tb-prop-k">Wrap</span>
                <select className="select" aria-label="Wrap" defaultValue="No wrap"><option>No wrap</option><option>Wrap</option></select>
              </div>
            </div>
            <figcaption>
              <strong>Inspector rows · 32 px.</strong> Three columns: a 14 px slot for the dot that marks
              a value you set, a 92 px label, then the control. A row you have not touched sits at half
              strength until you point at it.
            </figcaption>
          </figure>
        </div>

        <h2 data-no>Not tables</h2>
        <ul className="tb-notes tb-notes--wide">
          <li><strong>Version history</strong> is a list of versions grouped by day.</li>
          <li><strong>Exports</strong> is a list of jobs, each with its status in words.</li>
          <li><strong>Every shortcut</strong> (the “?” sheet) is columns of rows; see Shortcuts overlay.</li>
          <li><strong>Canvases and Layers</strong> are lists; see Lists.</li>
        </ul>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · tables</span>
        <span>Two read-only tables ship · no data table component</span>
      </footer>
    </>
  );
}
