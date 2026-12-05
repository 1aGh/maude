/**
 * SPECIMEN — components-wizard · maude-v2
 *
 * DEMONSTRATES: .chat-elicit — the question wizard AI opens in the chat when it asks several things
 *               (ElicitationPrompt.jsx): "Question N of M" + who asked, the question chip and text, radio /
 *               checkbox / free-text answers, "Other — type your own answer", Back · Next · Submit · Skip ·
 *               Cancel · .ai-nc.ai-nc-choice — the single question (ChoiceCard.jsx), where a row IS the
 *               answer, with colour discs, "Something else…" and the answered (settled) card.
 * COMPOSITION:  anatomy with numbered parts · a live three-question wizard that really steps Back / Next and
 *               ends in the list of what was sent · every state the shipped card has (first, middle, last,
 *               required and unanswered, Other open, add-your-own on a multi-select, a credential-shaped
 *               ask, one question with its own headline) · the single ChoiceCard, live and answered.
 * COPY VOICE:   the questions AI really asks before it designs — who it is for, which screens, what to call it.
 * NOTES:        The wizard sits in the chat between the feed and the field — never a modal. One question at
 *               a time; Enter goes Next (Submit on the last), Esc cancels. Next and Submit are disabled until
 *               a required question has an answer — there is no error text. After Submit the card closes;
 *               the app has no "sending" state and no summary screen (the list here shows what AI receives).
 *               The wizard keeps the older card look (--radius-sm, 2 px accent edge, mono meta); the single
 *               question uses the newer .ai-nc card.
 */
import { useState } from "react";
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-wizard.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

function Ic({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
const HELP = <><circle cx="8" cy="8" r="6" /><path d="M6.4 6.3a1.7 1.7 0 0 1 3.3.5c0 1.1-1.7 1.4-1.7 2.5M8 11.4v.1" /></>;
const PEN = <path d="M3 13l.6-2.6L10.8 3.2a1.2 1.2 0 0 1 1.7 0l.3.3a1.2 1.2 0 0 1 0 1.7L5.6 12.4z" />;

/* ─── The wizard's questions ─────────────────────────────────────────────── */
type Opt = { value: string; label: string; description?: string };
type Q = {
  id: string;
  kind: "single" | "multi" | "text";
  title?: string;
  description: string;
  options?: Opt[];
  custom?: boolean;
  required?: boolean;
  secret?: boolean;
};

const QUESTIONS: Q[] = [
  {
    id: "audience",
    kind: "single",
    title: "Audience",
    description: "Who is the pricing page for?",
    required: true,
    custom: true,
    options: [
      { value: "teams", label: "Small teams", description: "5 to 20 people, one person pays" },
      { value: "solo", label: "Freelancers", description: "one seat, monthly" },
      { value: "schools", label: "Schools", description: "a yearly licence per class" },
    ],
  },
  {
    id: "screens",
    kind: "multi",
    title: "Screens",
    description: "Which screens should I draw?",
    required: true,
    custom: true,
    options: [
      { value: "desktop", label: "Desktop", description: "1440 wide" },
      { value: "tablet", label: "Tablet" },
      { value: "phone", label: "Phone", description: "390 wide" },
    ],
  },
  { id: "name", kind: "text", title: "Name", description: "What should the canvas be called?" },
];

type Answers = Record<string, string | string[]>;

function answered(q: Q, a: Answers) {
  const c = a[`${q.id}_custom`];
  if (typeof c === "string" && c.trim() !== "") return true;
  const v = a[q.id];
  return q.kind === "multi" ? Array.isArray(v) && v.length > 0 : typeof v === "string" && v !== "";
}

function answerText(q: Q, a: Answers) {
  const c = typeof a[`${q.id}_custom`] === "string" ? (a[`${q.id}_custom`] as string).trim() : "";
  const label = (v: string) => q.options?.find((o) => o.value === v)?.label ?? v;
  if (q.kind === "multi") {
    const picked = (Array.isArray(a[q.id]) ? (a[q.id] as string[]) : []).map(label);
    return [...picked, ...(c ? [c] : [])].join(", ") || "—";
  }
  if (c) return c;
  const v = a[q.id];
  return typeof v === "string" && v ? label(v) : "—";
}

function Question({ q, a, set, otherOpen, setOther, name, frozen }: { q: Q; a: Answers; set: (id: string, v: string | string[]) => void; otherOpen: boolean; setOther: (v: boolean) => void; name: string; frozen?: boolean }) {
  const cid = `${q.id}_custom`;
  const custom = (a[cid] as string) || "";
  const sel = Array.isArray(a[q.id]) ? (a[q.id] as string[]) : [];
  const ro = frozen ? { tabIndex: -1 } : {};
  return (
    <fieldset className="chat-elicit-question">
      <legend className="chat-elicit-question-hd">
        {q.title ? <span className="chat-elicit-question-chip">{q.title}</span> : null}
        {q.description}
      </legend>
      {q.kind === "single" ? (
        <div className="chat-elicit-options">
          {q.options!.map((o) => (
            <label key={o.value} className="chat-elicit-option">
              <input type="radio" name={name} {...ro} checked={!otherOpen && a[q.id] === o.value} onChange={() => { set(q.id, o.value); set(cid, ""); setOther(false); }} />
              <span className="chat-elicit-option-body">
                <span>{o.label}{o.description ? <span className="chat-elicit-option-desc"> — {o.description}</span> : null}</span>
              </span>
            </label>
          ))}
          {q.custom ? (
            <label className="chat-elicit-option chat-elicit-option--other">
              <input type="radio" name={name} {...ro} checked={otherOpen} onChange={() => { set(q.id, ""); setOther(true); }} />
              <span className="chat-elicit-option-body"><span>Other — type your own answer</span></span>
            </label>
          ) : null}
          {q.custom && otherOpen ? (
            <input type="text" className="chat-elicit-text chat-elicit-custom chat-elicit-custom--inline" placeholder="Type your own answer…" aria-label="Your own answer" {...ro} value={custom} onChange={(e) => set(cid, e.target.value)} />
          ) : null}
        </div>
      ) : null}
      {q.kind === "multi" ? (
        <div className="chat-elicit-options">
          {q.options!.map((o) => (
            <label key={o.value} className="chat-elicit-option">
              <input type="checkbox" {...ro} checked={sel.includes(o.value)} onChange={(e) => set(q.id, e.target.checked ? [...sel, o.value] : sel.filter((v) => v !== o.value))} />
              <span className="chat-elicit-option-body">
                <span>{o.label}{o.description ? <span className="chat-elicit-option-desc"> — {o.description}</span> : null}</span>
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {q.kind === "text" ? (
        <input type={q.secret ? "password" : "text"} className="chat-elicit-text" aria-label={q.description} {...ro} value={(a[q.id] as string) || ""} onChange={(e) => set(q.id, e.target.value)} />
      ) : null}
      {q.kind === "multi" && q.custom ? (
        otherOpen ? (
          <div className="chat-elicit-custom-wrap">
            <input type="text" className="chat-elicit-text chat-elicit-custom" placeholder="Type your own answer…" aria-label="Your own answer" {...ro} value={custom} onChange={(e) => set(cid, e.target.value)} />
            <p className="chat-elicit-custom-note">Added to your selections above.</p>
          </div>
        ) : (
          <button type="button" className="chat-elicit-custom-toggle" {...ro} onClick={() => setOther(true)}>Add your own answer to your selections?</button>
        )
      ) : null}
      {q.secret ? (
        <p className="chat-elicit-secret-warning">This looks like it's asking for a password, key, or other credential — Maude never needs your real ones here.</p>
      ) : null}
    </fieldset>
  );
}

/** The shipped card. `frozen` = a still for the state grid (nothing changes, nothing takes focus). */
function Wizard({ questions, start = 0, initial = {}, initialOther = [], message, attribution = "Requested by the tool call above", frozen, onDone, name }: { questions: Q[]; start?: number; initial?: Answers; initialOther?: string[]; message?: string; attribution?: string; frozen?: boolean; onDone?: (a: Answers | null, how: string) => void; name: string }) {
  const [a, setA] = useState<Answers>(initial);
  const [other, setOtherIds] = useState<string[]>(initialOther);
  const [step, setStep] = useState(start);
  const wizard = questions.length > 1;
  const q = wizard ? questions[step] : questions[0];
  const set = (id: string, v: string | string[]) => { if (!frozen) setA((p) => ({ ...p, [id]: v })); };
  const setOther = (id: string) => (v: boolean) => { if (!frozen) setOtherIds((p) => (v ? [...new Set([...p, id])] : p.filter((x) => x !== id))); };
  const canAdvance = !q.required || answered(q, a);
  const canSubmit = questions.filter((x) => x.required).every((x) => answered(x, a));
  const last = !wizard || step === questions.length - 1;
  const ro = frozen ? { tabIndex: -1 } : {};
  const go = (n: number) => { if (!frozen) setStep(n); };
  return (
    <div
      className="chat-elicit"
      role="group"
      aria-label="Input requested"
      onKeyDown={(e) => {
        if (frozen) return;
        if (e.key === "Escape") onDone?.(null, "cancel");
        else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
          e.preventDefault();
          if (last) { if (canSubmit) onDone?.(a, "accept"); }
          else if (canAdvance) go(step + 1);
        }
      }}
    >
      <div className="chat-elicit-hd">
        {message ? <b>{message}</b> : null}
        <div className="chat-elicit-meta">
          {wizard ? <span>Question {step + 1} of {questions.length}</span> : null}
          <span className="chat-elicit-attribution">{attribution}</span>
        </div>
      </div>
      <Question q={q} a={a} set={set} otherOpen={other.includes(q.id)} setOther={setOther(q.id)} name={`${name}-${q.id}`} frozen={frozen} />
      <div className="chat-elicit-actions">
        {wizard && step > 0 ? <button type="button" className="btn" {...ro} onClick={() => go(step - 1)}>Back</button> : null}
        {last ? (
          <button type="button" className="btn btn--primary" {...ro} disabled={!canSubmit} onClick={() => !frozen && onDone?.(a, "accept")}>Submit</button>
        ) : (
          <button type="button" className="btn btn--primary" {...ro} disabled={!canAdvance} onClick={() => go(step + 1)}>Next</button>
        )}
        <span className="chat-elicit-actions-spacer" />
        <button type="button" className="btn" {...ro} title="Let Claude continue without an answer" onClick={() => !frozen && onDone?.(null, "decline")}>Skip</button>
        <button type="button" className="btn btn--danger" {...ro} title="Stop this question — the action it was part of is aborted too" onClick={() => !frozen && onDone?.(null, "cancel")}>Cancel</button>
      </div>
    </div>
  );
}

/* ─── Live example ───────────────────────────────────────────────────────── */
function LiveWizard() {
  const [done, setDone] = useState<{ a: Answers | null; how: string } | null>(null);
  const [run, setRun] = useState(0);
  return (
    <div className="stage wz-stage">
      <div className="wz-live">
        <div className="island wz-panel">
          <p className="wz-panel-hd"><Spark size={12} color="var(--spark)" /> AI chat panel</p>
          <p className="wz-said">Make a pricing page for the studio site.</p>
          {done ? (
            <div className="wz-sent" role="status">
              <p className="wz-sent-t">
                {done.how === "accept" ? "Sent to AI — the card closes" : done.how === "decline" ? "Skipped — AI goes on without an answer" : "Cancelled — the step it was part of stops too"}
              </p>
              {done.a ? (
                <dl>
                  {QUESTIONS.map((q) => (
                    <div key={q.id} style={{ display: "contents" }}>
                      <dt>{q.title}</dt>
                      <dd>{answerText(q, done.a as Answers)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              <div className="wz-sent-a">
                <button type="button" className="btn btn--sm" onClick={() => { setDone(null); setRun(run + 1); }}>Ask again</button>
              </div>
            </div>
          ) : (
            <Wizard key={run} questions={QUESTIONS} name={`wz-live-${run}`} onDone={(a, how) => setDone({ a, how })} />
          )}
        </div>
        <div className="wz-side">
          <ol className="wz-steps" aria-label="The three questions">
            {QUESTIONS.map((q, i) => (
              <li key={q.id}>
                <strong>{i + 1} · {q.title}</strong>
                <span>{q.kind === "single" ? "pick one, or type your own" : q.kind === "multi" ? "tick any, add your own" : "free text, optional"}</span>
              </li>
            ))}
          </ol>
          <p><strong>Try it.</strong> Next stays off until the first two questions have an answer; the third is optional, so Submit is ready as soon as you reach it.</p>
          <p><strong>Enter</strong> goes to the next question and submits on the last one. <strong>Esc</strong> cancels. Back keeps everything you already answered.</p>
          <p><strong>Skip</strong> lets AI carry on without an answer. <strong>Cancel</strong> stops the question and the step it belonged to.</p>
        </div>
      </div>
    </div>
  );
}

/* ─── Anatomy ────────────────────────────────────────────────────────────── */
function Tag({ n }: { n: number }) {
  return <span className="wz-tag" aria-hidden="true">{n}</span>;
}

function Anatomy() {
  return (
    <div className="stage wz-stage">
      <div className="wz-anat">
        <div className="island wz-panel" style={{ paddingLeft: "var(--space-6)", paddingRight: "var(--space-3)" }}>
          <div className="chat-elicit" role="group" aria-label="The wizard, labelled">
            <div className="chat-elicit-hd wz-marked">
              <Tag n={1} />
              <div className="chat-elicit-meta">
                <span>Question 2 of 3</span>
                <span className="chat-elicit-attribution">Requested by the tool call above</span>
              </div>
            </div>
            <fieldset className="chat-elicit-question">
              <legend className="chat-elicit-question-hd wz-marked">
                <Tag n={2} />
                <span className="chat-elicit-question-chip">Screens</span>
                Which screens should I draw?
              </legend>
              <div className="chat-elicit-options wz-marked">
                <Tag n={3} />
                {[["Desktop", "1440 wide", true], ["Tablet", "", false], ["Phone", "390 wide", true]].map(([l, d, on]) => (
                  <label key={l as string} className="chat-elicit-option">
                    <input type="checkbox" tabIndex={-1} checked={on as boolean} readOnly />
                    <span className="chat-elicit-option-body"><span>{l}{d ? <span className="chat-elicit-option-desc"> — {d}</span> : null}</span></span>
                  </label>
                ))}
              </div>
              <span className="wz-marked" style={{ display: "flex" }}>
                <Tag n={4} />
                <button type="button" className="chat-elicit-custom-toggle" tabIndex={-1}>Add your own answer to your selections?</button>
              </span>
            </fieldset>
            <div className="chat-elicit-actions wz-marked">
              <Tag n={5} />
              <button type="button" className="btn" tabIndex={-1}>Back</button>
              <button type="button" className="btn btn--primary" tabIndex={-1}>Next</button>
              <span className="chat-elicit-actions-spacer" />
              <button type="button" className="btn" tabIndex={-1}>Skip</button>
              <button type="button" className="btn btn--danger" tabIndex={-1}>Cancel</button>
            </div>
          </div>
        </div>
        <ol className="wz-legend">
          <li><Tag n={1} /><span><strong>Progress and who asked.</strong> “Question 2 of 3”, then the source, in <code>--font-mono</code> at <code>--type-xs</code>. A single question shows its own headline here instead of a count.</span></li>
          <li><Tag n={2} /><span><strong>The question.</strong> A short chip (accent on <code>--bg-3</code>, 10 px caps) and the full sentence at <code>--type-sm</code>.</span></li>
          <li><Tag n={3} /><span><strong>The answers.</strong> Real radios or checkboxes with <code>accent-color</code>, labels at <code>--type-xs</code>, the hint after a dash in <code>--fg-2</code>.</span></li>
          <li><Tag n={4} /><span><strong>Your own answer.</strong> On pick-one it is the last radio, “Other”. On tick-any it is a link that opens a field and adds to the ticks.</span></li>
          <li><Tag n={5} /><span><strong>Actions.</strong> Back (from the second question) and Next or Submit on the left; Skip and Cancel pushed to the right.</span></li>
          <li><span /><span>The card: <code>--bg-2</code>, 1 px <code>--border-default</code>, a 2 px <code>--accent</code> left edge, <code>--radius-sm</code>, padding 8 × 12.</span></li>
        </ol>
      </div>
    </div>
  );
}

/* ─── States ─────────────────────────────────────────────────────────────── */
function State({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <figure className="wz-state">
      <div className="wz-state-box">{children}</div>
      <figcaption><strong>{title}</strong><span>{note}</span></figcaption>
    </figure>
  );
}

const KEY_Q: Q[] = [{ id: "key", kind: "text", description: "", secret: true, required: true }];
const ONE_Q: Q[] = [{ id: "grid", kind: "single", description: "", required: true, options: [{ value: "12", label: "12 columns", description: "the site's grid" }, { value: "8", label: "8 columns" }] }];

function States() {
  return (
    <div className="wz-states">
      <State title="First question" note="No Back yet. Next is off until an answer is picked — the question is required.">
        <Wizard frozen questions={QUESTIONS} name="wz-s1" />
      </State>
      <State title="Answered" note="One radio on; Next turns azure.">
        <Wizard frozen questions={QUESTIONS} initial={{ audience: "teams" }} name="wz-s2" />
      </State>
      <State title="Other, typed" note="Picking Other clears the radios above it and opens a field under the label.">
        <Wizard frozen questions={QUESTIONS} initial={{ audience: "", audience_custom: "Agencies with clients" }} initialOther={["audience"]} name="wz-s3" />
      </State>
      <State title="Middle question" note="Back appears. Ticks can be combined.">
        <Wizard frozen questions={QUESTIONS} start={1} initial={{ audience: "teams", screens: ["desktop", "phone"] }} name="wz-s4" />
      </State>
      <State title="Tick any, plus your own" note="The link became a field; what you type is added to the ticks, not swapped for them.">
        <Wizard frozen questions={QUESTIONS} start={1} initial={{ audience: "teams", screens: ["desktop"], screens_custom: "Watch" }} initialOther={["screens"]} name="wz-s5" />
      </State>
      <State title="Last question" note="Next becomes Submit. This one is optional, so Submit is ready with the field empty.">
        <Wizard frozen questions={QUESTIONS} start={2} initial={{ audience: "teams", screens: ["desktop"] }} name="wz-s6" />
      </State>
      <State title="Required, not answered" note="Submit is disabled; the card shows no error text. Skip and Cancel always work.">
        <Wizard frozen questions={QUESTIONS} start={2} initial={{}} name="wz-s7" />
      </State>
      <State title="One question, its own headline" note="No count and no Back. The headline is the question; the source sits under it.">
        <Wizard frozen questions={ONE_Q} message="Which grid should the page use?" initial={{ grid: "12" }} name="wz-s8" />
      </State>
      <State title="Asks for a password or key" note="The field is masked and a warning sits under it. The source line says when no step in the chat asked for it.">
        <Wizard frozen questions={KEY_Q} message="Enter your Figma API key" attribution="Requested by a connected tool (not tied to a visible step)" initial={{ key: "figd_4Hq2xR9" }} name="wz-s9" />
      </State>
    </div>
  );
}

/* ─── ChoiceCard ─────────────────────────────────────────────────────────── */
const COLOURS = [
  { value: "azure", label: "Azure", hint: "the accent the site already uses", sw: "var(--accent)" },
  { value: "coral", label: "Coral", hint: "warmer, closer to the logo", sw: "var(--object-coral)" },
  { value: "green", label: "Green", hint: "", sw: "var(--object-green)" },
];

function Choice({ picked, onPick, settled }: { picked: string | null; onPick?: (v: string) => void; settled?: boolean }) {
  const [other, setOther] = useState(false);
  const [text, setText] = useState("");
  const hit = COLOURS.some((c) => c.label === picked);
  const Row = settled ? "span" : "button";
  return (
    <div className={`ai-nc ai-nc-choice${settled ? " ai-nc-choice--settled" : ""}`} role="group" aria-label={settled ? "AI asked a question — answered" : "AI asks a question"}>
      <p className="ai-nc-t">
        <span className="ai-nc-ic ai-nc-ic--ask" aria-hidden="true"><Ic size={14}>{HELP}</Ic></span>
        <span className="ai-nc-tt">Which colour should the “Start free” button be?</span>
      </p>
      <div className="ai-nc-opts">
        {COLOURS.map((c) => (
          <Row key={c.value} {...(settled ? {} : { type: "button" as const, onClick: () => onPick?.(c.label) })} className="ai-nc-opt" aria-current={settled && c.label === picked ? "true" : undefined}>
            <span className="ai-nc-sw" style={{ background: c.sw }} aria-hidden="true" />
            <span className="ai-nc-opt-t">{c.label}{c.hint ? <span className="ai-nc-opt-h">{c.hint}</span> : null}</span>
          </Row>
        ))}
        <Row {...(settled ? {} : { type: "button" as const, onClick: () => setOther(true), "aria-expanded": other })} className="ai-nc-opt ai-nc-opt--other" aria-current={settled && picked && !hit ? "true" : undefined}>
          <span className="ai-nc-sw ai-nc-sw--none" aria-hidden="true"><Ic size={12}>{PEN}</Ic></span>
          <span className="ai-nc-opt-t">{settled && picked && !hit ? picked : "Something else…"}</span>
        </Row>
      </div>
      {other && !settled ? (
        <input
          type="text"
          className="ai-nc-input"
          placeholder="Type your own answer, then press Enter"
          aria-label="Your own answer"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && text.trim()) onPick?.(text.trim()); }}
        />
      ) : null}
    </div>
  );
}

function ChoiceCards() {
  const [picked, setPicked] = useState<string | null>(null);
  return (
    <div className="wz-two">
      <State title={picked ? "Answered — the card stays, read only" : "Live — a row is the answer"} note={picked ? "The picked row keeps a 1 px azure ring; the others fade to --fg-2." : "No Send and no Skip. Click a row, or pick Something else… and press Enter. Esc declines."}>
        <div className="ai-nc-slot">
          <Choice key={picked ?? "open"} picked={picked} onPick={setPicked} settled={picked !== null} />
          {picked ? <div style={{ display: "flex", justifyContent: "flex-end" }}><button type="button" className="btn btn--sm" onClick={() => setPicked(null)}>Ask again</button></div> : null}
        </div>
      </State>
      <State title="Answered with their own words" note="What was typed takes the place of “Something else…” and wears the ring.">
        <div className="ai-nc-slot">
          <Choice picked="Black, like the footer" settled />
        </div>
      </State>
    </div>
  );
}

export default function ComponentsWizard() {
  return (
    <div className="wz">
      <SpecimenHeader crumbs={["Components", "Question wizard"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>When AI can't guess, it asks — one question at a time.</h1>
          <p className="lede">
            Several questions arrive as a small wizard in the chat: answer, Next, answer, Submit. A single
            pick-one question is lighter still — the rows are the answers. Neither is a dialog; the canvas
            and the rest of the app stay usable the whole time.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Wizard</dt><dd>.chat-elicit · 2+ questions, any type</dd></div>
          <div><dt>Single question</dt><dd>.ai-nc-choice · rows 36 px</dd></div>
          <div><dt>Keys</dt><dd>Enter next / submit · Esc cancel</dd></div>
          <div><dt>Where</dt><dd>in the chat, above the field</dd></div>
        </dl>

        <h2 data-no>Anatomy<span className="h2-aside">the wizard card, part by part</span></h2>
        <Anatomy />

        <h2 data-no>Three questions, live<span className="h2-aside">Back and Next really step</span></h2>
        <LiveWizard />

        <h2 data-no>Every state<span className="h2-aside">stills of the shipped card</span></h2>
        <States />

        <h2 data-no>One question: the choice card<span className="h2-aside">pick-one only — everything else is the wizard</span></h2>
        <ChoiceCards />

        <h2 data-no>Rules</h2>
        <div className="wz-rules">
          <p><strong>Which card?</strong>Exactly one pick-one question gets the choice card. Several questions, tick-any, free text or anything that looks like a credential gets the wizard.</p>
          <p><strong>Never a modal.</strong>Both cards sit between the feed and the field. Nothing dims, nothing blocks the canvas.</p>
          <p><strong>Say who asked.</strong>The wizard never claims a question is “from Claude” — it names the step that asked, or says a connected tool did.</p>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · question wizard</span>
        <span>ElicitationPrompt.jsx · ChoiceCard.jsx</span>
      </footer>
    </div>
  );
}
