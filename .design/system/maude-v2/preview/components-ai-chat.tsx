/**
 * SPECIMEN — components-ai-chat · maude-v2
 *
 * DEMONSTRATES: the AI chat panel, piece by piece — .chat-bar (spark, chat name, running count) · .chat-box
 *               the field (.ai-clip attach, .ai-scope-chip, .chat-input, .chat-send 28 px) with .ai-ach
 *               attachment chips, the .ai-am-menu attach menu and the .chat-cmd-menu slash commands ·
 *               .chat-msg--user (--bg-4 bubble, right, max 86 %) and .ai-sent thumbnails · the AI answer
 *               .ai-result (line, Before → After, .ai-act chips, .ai-fold steps, .ai-followup chips) ·
 *               .ai-working (spark-muted row with Stop) · .ai-stopped · .ai-nc cards: permission
 *               ("needs you"), problem (failed), .ai-wait · .ai-runs the run list · .chat-tool rows.
 * COMPOSITION:  one assembled panel that really sends (type, Enter, AI works, then answers; Stop works) ·
 *               the field in six states · messages · the four run states side by side and the run list ·
 *               the permission card, inside and outside the project · tool rows as Advanced shows them.
 * COPY VOICE:   what people ask of a canvas — "Make the hero headline shorter", "Tidy up the spacing".
 * NOTES:        Vermilion (--spark) is AI working; azure (--accent) is AI needing you. Stop lives in the
 *               working row, not in the field. Cards sit in the chat — never a modal. Tool rows and the
 *               "Thinking" fold are the monospace layer: off unless Advanced › Show each step is on.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import "./_layout.css";
import "./components-ai-chat.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

function Ic({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
const P = {
  send: <path d="M8 13V3.5M4 7.2 8 3.2l4 4" />,
  clip: <path d="M8 3.5v9M3.5 8h9" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />,
  chev: <path d="M6 4l4 4-4 4" />,
  down: <path d="M4 6l4 4 4-4" />,
  help: <><circle cx="8" cy="8" r="6" /><path d="M6.4 6.3a1.7 1.7 0 0 1 3.3.5c0 1.1-1.7 1.4-1.7 2.5M8 11.4v.1" /></>,
  warn: <><path d="M8 2.5 14 13H2z" /><path d="M8 6.5v3M8 11.3v.1" /></>,
  check: <path d="M3 8.4 6.4 11.8 13 4.6" />,
  undo: <path d="M3.5 8a4.5 4.5 0 1 0 1.4-3.3M3.5 2.5v2.6h2.6" />,
  compare: <><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" /><path d="M8 2v12" /></>,
  file: <><path d="M4 2.5h5l3 3v8H4z" /><path d="M9 2.5v3h3" /></>,
  folder: <path d="M2.5 4.5h4l1.2 1.5h5.8v6.5h-11z" />,
  image: <><rect x="2.5" y="3" width="11" height="10" rx="1.5" /><path d="m3 11 3.2-3 2.6 2.4L11 8.5l2.4 2.3" /></>,
  shot: <path d="M2.5 6V3.5H5M11 3.5h2.5V6M13.5 10v2.5H11M5 12.5H2.5V10" />,
  drop: <path d="M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10" />,
  clock: <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.2l2 1.3" /></>,
  copy: <><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></>,
  list: <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.1M2.5 8h.1M2.5 12h.1" />,
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
};

/* ─── Shipped pieces ─────────────────────────────────────────────────────── */
function Working({ text, step, clock, onStop }: { text: string; step?: string; clock?: string; onStop?: () => void }) {
  return (
    <div className="ai-working">
      <span className="ai-working-spark" aria-hidden="true"><Spark size={14} /></span>
      <span className="ai-working-txt">
        <span className="ai-working-main">{text}</span>
        {step || clock ? <span className="ai-step">{step}{step && clock ? " · " : ""}{clock ? <span className="ai-working-clock">{clock}</span> : null}</span> : null}
      </span>
      <button type="button" className="btn btn--ghost btn--sm ai-stop" aria-label="Stop" onClick={onStop}><Ic size={12}>{P.stop}</Ic>Stop</button>
    </div>
  );
}

function Result({ line, steps, state, followUps = [], ba }: { line: string; steps?: string[]; state?: "undone"; followUps?: string[]; ba?: boolean }) {
  const [undone, setUndone] = useState(state === "undone");
  return (
    <div className="ai-result">
      <p className="ai-result-line">{line}</p>
      {ba && !undone ? (
        <span className="ai-ba">
          <span className="ai-ba-pic"><span className="ai-ba-img" /><span className="ai-ba-l">Before</span></span>
          <span aria-hidden="true">→</span>
          <span className="ai-ba-pic"><span className="ai-ba-img aic-thumb-a" /><span className="ai-ba-l">After</span></span>
        </span>
      ) : null}
      {undone ? (
        <span className="ai-result-acts">
          <span className="ai-result-state">Undone.</span>
          <button type="button" className="chip ai-act" onClick={() => setUndone(false)}><Ic size={12}>{P.undo}</Ic>Redo</button>
        </span>
      ) : (
        <span className="ai-result-acts">
          <button type="button" className="chip ai-act" onClick={() => setUndone(true)}><Ic size={12}>{P.undo}</Ic>Undo</button>
          <button type="button" className="chip ai-act"><Spark size={10} />Keep going</button>
          <button type="button" className="chip ai-act"><Ic size={12}>{P.compare}</Ic>Compare</button>
        </span>
      )}
      {steps?.length ? (
        <details className="ai-fold">
          <summary className="ai-fold-sum"><span className="ai-fold-ch"><Ic size={10}>{P.chev}</Ic></span>{steps.length} steps</summary>
          <ol className="ai-fold-list">{steps.map((s) => <li key={s}>{s}</li>)}</ol>
        </details>
      ) : null}
      {followUps.length && !undone ? (
        <span className="ai-followups">
          {followUps.map((f) => <button key={f} type="button" className="chip ai-followup"><Spark size={10} />{f}</button>)}
        </span>
      ) : null}
    </div>
  );
}

function UserMsg({ children, thumbs }: { children: ReactNode; thumbs?: boolean }) {
  return (
    <div className="chat-msg chat-msg--user">
      {thumbs ? (
        <span className="ai-sent">
          <span className="ai-sent-img aic-thumb-b" role="img" aria-label="moodboard.png" />
          <span className="ai-sent-img" role="img" aria-label="brief.pdf"><Ic size={18}>{P.file}</Ic></span>
        </span>
      ) : null}
      <p className="chat-bubble">{children}</p>
    </div>
  );
}

function Header({ title = "Pricing page", running = 0, open }: { title?: string; running?: number; open?: boolean }) {
  return (
    <div className="chat-bar chat-bar--v2">
      <span className="chat-hd-spark" aria-hidden="true"><Spark size={14} /></span>
      <span className="chat-hd-title">{title}</span>
      {running ? (
        <button type="button" className="chat-hd-count" data-open={open ? "true" : undefined} aria-label={`${running} chats running`} title={`${running} chats running`}>
          <Spark size={10} /><b>{running}</b><Ic size={10}>{P.down}</Ic>
        </button>
      ) : null}
      <button type="button" className="icon-btn aic-hd-btn" aria-label="New chat" title="New chat"><Ic>{P.plus}</Ic></button>
      <button type="button" className="icon-btn aic-hd-btn" aria-label="All chats" title="All chats"><Ic>{P.list}</Ic></button>
    </div>
  );
}

type BoxProps = {
  value?: string;
  onChange?: (v: string) => void;
  onSend?: () => void;
  scope?: string | null;
  chips?: ReactNode;
  multi?: boolean;
  focus?: boolean;
  menu?: "attach" | "slash" | null;
  still?: boolean;
  rows?: number;
};

const SLASH = [
  { name: "design:edit", note: "Apply feedback to the active canvas in place", group: "design" },
  { name: "design:critic", note: "Review the active canvas with the critic panel", group: "design" },
  { name: "design:export", note: "Export a canvas to images, documents or slides", group: "design" },
  { name: "flow:plan", note: "Create a feature implementation plan", group: "flow" },
];

function Box({ value = "", onChange, onSend, scope = "Hero", chips, multi, focus, menu, still, rows = 1 }: BoxProps) {
  const [open, setOpen] = useState<"attach" | "slash" | null>(menu ?? null);
  const ti = still ? { tabIndex: -1 } : {};
  return (
    <div className="chat-composer">
      <div className={`chat-box${multi ? " chat-box--multi" : ""}${focus ? " is-focus" : ""}`}>
        {chips ? <div className="ai-ask-chips-wrap"><div className="ai-ask-chips">{chips}</div></div> : null}
        <span className="ai-clip-wrap">
          <button type="button" className={`icon-btn ai-clip${open === "attach" ? " is-pressed" : ""}`} aria-label="Attach" title="Attach" aria-expanded={open === "attach"} {...ti} onClick={() => !still && setOpen(open === "attach" ? null : "attach")}>
            <Ic>{P.clip}</Ic>
          </button>
          {open === "attach" ? (
            <div className="ai-am-menu" role="menu" aria-label="Attach">
              {[
                ["Attach files…", P.file, ""],
                ["Choose a folder…", P.folder, ""],
                ["From Assets", P.image, ""],
                ["Paste a screenshot", P.shot, "⌘V"],
              ].map(([l, ic, k]) => (
                <button key={l as string} type="button" role="menuitem" className="ai-scope-item ai-am-item" {...ti}>
                  <span className="ai-am-ic"><Ic>{ic as ReactNode}</Ic></span>{l as string}
                  {k ? <span className="ai-am-keys">{k as string}</span> : null}
                </button>
              ))}
              <hr className="ai-scope-sep" />
              <span className="ai-scope-item ai-am-item" aria-disabled="true"><span className="ai-am-ic"><Ic>{P.drop}</Ic></span>Or drag files here</span>
            </div>
          ) : null}
        </span>
        {scope !== null ? (
          <span className={`ai-scope${scope ? "" : " ai-scope--none"}`}>
            <button type="button" className="ai-scope-chip" {...ti} title={scope ? `AI will change ${scope}` : "Nothing selected — AI works on the whole canvas"}>
              <span className="ai-scope-dot" aria-hidden="true">●</span>
              <span className="ai-scope-text">{scope || "Whole canvas"}</span>
            </button>
          </span>
        ) : null}
        <span className="chat-input-wrap">
          <textarea className="chat-input" rows={rows} placeholder="Ask AI…" aria-label="Ask AI" value={value} readOnly={!onChange} {...ti}
            onChange={(e) => onChange?.(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend?.(); } }}
          />
        </span>
        <button type="button" className="chat-send" aria-label="Send message" disabled={value.trim() === ""} {...ti} onClick={onSend}><Ic>{P.send}</Ic></button>
      </div>
      {open === "slash" ? (
        <div className="chat-cmd-menu" role="listbox" aria-label="Slash commands">
          <div className="chat-cmd-group" role="presentation">Slash commands</div>
          {SLASH.map((c, i) => (
            <button key={c.name} type="button" role="option" aria-selected={i === 0} className={`chat-cmd-item${i === 0 ? " is-active" : ""}`} {...ti}>
              <span className={`chat-cmd-name chat-cmd-name--${c.group}`}>/{c.name}</span>
              <span className="chat-cmd-desc">{c.note}</span>
            </button>
          ))}
          <button type="button" role="option" aria-selected={false} className="chat-cmd-item chat-cmd-item--more" {...ti}>
            <span className="chat-cmd-name">More…</span><span className="chat-cmd-desc">22 more commands</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

const FileChip = ({ name, meta, cls = "", icon = P.file }: { name: string; meta: string; cls?: string; icon?: ReactNode }) => (
  <span className={`ai-ach ${cls}`}>
    <span className="ai-ach-ic"><Ic>{icon}</Ic></span>
    <span className="ai-att-txt"><span className="ai-att-n">{name}</span><span className="ai-att-m">{meta}</span></span>
    <button type="button" className="ai-ach-x" aria-label={`Remove ${name}`} tabIndex={-1}><Ic size={8}>{P.x}</Ic></button>
  </span>
);
const ImgChip = () => (
  <span className="ai-ach ai-ach--img">
    <span className="ai-ach-thumb aic-thumb-b" role="img" aria-label="moodboard.png" />
    <button type="button" className="ai-ach-x" aria-label="Remove moodboard.png" tabIndex={-1}><Ic size={8}>{P.x}</Ic></button>
  </span>
);

/* ─── The assembled panel — it really sends ──────────────────────────────── */
type Turn = { q: string; state: "working" | "done" | "stopped" };

function LivePanel() {
  const [text, setText] = useState("");
  const [turns, setTurns] = useState<Turn[]>([{ q: "Make the hero headline shorter and move the button under it.", state: "done" }]);
  const [secs, setSecs] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const busy = turns[turns.length - 1]?.state === "working";

  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  const finish = (state: "done" | "stopped") => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    setTurns((t) => t.map((x, i) => (i === t.length - 1 ? { ...x, state } : x)));
  };
  const send = () => {
    const q = text.trim();
    if (!q || busy) return;
    setText("");
    setSecs(0);
    setTurns((t) => [...t.slice(-1), { q, state: "working" }]);
    let n = 0;
    timer.current = setInterval(() => {
      n += 1;
      setSecs(n);
      if (n >= 4) finish("done");
    }, 1000);
  };
  const STEP = ["Reading Hero", "Reading Hero", "Changing 2 layers", "Checking the result", "Checking the result"];

  return (
    <div className="island aic-island">
      <Header running={busy ? 1 : 0} />
      <div className="chat-feed">
        <p className="ai-day-rule">Today</p>
        {turns.map((t, i) => (
          <div key={`${i}-${t.q}`} style={{ display: "contents" }}>
            <UserMsg thumbs={i === 0 && turns.length === 1}>{t.q}</UserMsg>
            {t.state === "working" ? <Working text="Working on Hero" step={STEP[secs]} clock={`0:0${secs}`} onStop={() => finish("stopped")} /> : null}
            {t.state === "done" ? (
              <Result
                line={i === 0 && turns.length === 1 ? "Done — the headline is one line now and the button sits under it." : "Done — I changed Hero. Have a look."}
                ba={i === 0 && turns.length === 1}
                steps={["Read Hero", "Shortened the headline to 6 words", "Moved “Start free” under the headline", "Checked the spacing"]}
                followUps={["Do the same on Phone", "Try a bolder headline"]}
              />
            ) : null}
            {t.state === "stopped" ? (
              <div className="ai-stopped">
                <p className="ai-stopped-rule"><span className="ai-stopped-line">Stopped — nothing after this was changed</span></p>
                <div className="ai-stopped-actions"><button type="button" className="btn btn--sm">Keep going</button></div>
              </div>
            ) : null}
          </div>
        ))}
      </div>
      <Box value={text} onChange={setText} onSend={send} />
    </div>
  );
}

/* ─── Small frames ───────────────────────────────────────────────────────── */
function Cell({ title, note, children, cls = "" }: { title: string; note: string; children: ReactNode; cls?: string }) {
  return (
    <figure className="aic-cell">
      <div className={`aic-box ${cls}`}>{children}</div>
      <figcaption><strong>{title}</strong><span>{note}</span></figcaption>
    </figure>
  );
}

function Permission({ outside }: { outside?: boolean }) {
  const [always, setAlways] = useState(false);
  return (
    <div className={`ai-nc ai-nc-perm${outside ? " ai-nc-perm--outside" : ""}`} role="group" aria-label={outside ? "AI asks — a file outside this project" : "AI asks first"}>
      <p className="ai-nc-t">
        <span className="ai-nc-ic ai-nc-ic--ask" aria-hidden="true"><Ic>{P.help}</Ic></span>
        <span className="ai-nc-tt">{outside ? "Change a file outside this project?" : "Change 3 artboards in Pricing?"}</span>
        {outside ? null : <span className="ai-nc-more">+1 more waiting</span>}
      </p>
      {outside ? (
        <div className="ai-nc-d">
          <p>AI wants to write to:</p>
          <ul className="ai-nc-paths"><li>~/Documents/brand/colours.css</li></ul>
          <p className="ai-nc-fine">This project is ~/Projects/studio-site. Edits inside it never ask.</p>
        </div>
      ) : (
        <span className="ai-nc-will">
          <span className="ai-nc-will-th aic-thumb-a" /><span className="ai-nc-will-th" /><span className="ai-nc-will-th aic-thumb-b" />
          <span className="ai-nc-will-names">Desktop, Tablet, Phone</span>
        </span>
      )}
      <span className="ai-nc-a">
        {outside ? null : (
          <label className="ai-nc-check">
            <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
            <span className="ai-nc-box" aria-hidden="true">{always ? <Ic size={10}>{P.check}</Ic> : null}</span>
            Always for this canvas
          </label>
        )}
        <button type="button" className="btn btn--sm btn--danger ai-nc-decline">Not now</button>
        <button type="button" className="btn btn--sm btn--primary">{outside ? "Allow once" : "Change them"}</button>
      </span>
    </div>
  );
}

function Problem() {
  const [open, setOpen] = useState(false);
  return (
    <div className="ai-nc ai-nc-prob" role="alert">
      <p className="ai-nc-t">
        <span className="ai-nc-ic ai-nc-ic--prob" aria-hidden="true"><Ic>{P.warn}</Ic></span>
        <span className="ai-nc-tt">Couldn't finish — the connection dropped. Nothing was changed.</span>
      </p>
      <p className="ai-nc-d">Your text is still in the box.</p>
      <button type="button" className="ai-nc-adv" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="ai-nc-adv-ch" aria-hidden="true"><Ic size={10}>{P.chev}</Ic></span>Advanced
      </button>
      {open ? <p className="ai-nc-d ai-nc-raw">socket closed (1006) after 42 s</p> : null}
      <span className="ai-nc-a"><button type="button" className="btn btn--sm btn--primary">Try again</button></span>
    </div>
  );
}

function RunRow({ state, title, where, word, current }: { state: "working" | "needs" | "done" | "waiting"; title: string; where: string; word: string; current?: boolean }) {
  const icon = state === "working" ? <Spark size={12} /> : state === "needs" ? <Ic size={12}>{P.help}</Ic> : state === "done" ? <Ic size={12}>{P.check}</Ic> : <Ic size={12}>{P.clock}</Ic>;
  return (
    <button type="button" role="menuitem" className="ai-run" aria-current={current ? "true" : undefined}>
      <span className={`ai-run-ic ai-run-ic--${state}`} aria-hidden="true">{icon}</span>
      <span className="ai-run-txt"><span className="ai-run-title">{title}</span><span className="ai-run-where">{where}</span></span>
      <span className={`ai-run-word ai-run-word--${state}`}>{word}</span>
    </button>
  );
}

export default function ComponentsAiChat() {
  return (
    <div className="aic">
      <SpecimenHeader crumbs={["Components", "AI chat"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>Ask in a sentence. Watch it work. Undo it in a click.</h1>
          <p className="lede">
            The AI chat panel is an island on the right of the canvas. You write in the field, AI shows one
            warm row while it works, and the answer arrives as a sentence with the things you can do next.
            When AI needs you, a card appears in the chat — never a dialog over the app.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Field</dt><dd>.chat-box · 36 px, --radius-lg</dd></div>
          <div><dt>Send</dt><dd>28 px azure · Enter</dd></div>
          <div><dt>Working</dt><dd>--spark-muted row, Stop inside</dd></div>
          <div><dt>Cards</dt><dd>.ai-nc · --bg-2, --radius-md</dd></div>
        </dl>

        <h2 data-no>The panel<span className="h2-aside">type something and press Enter</span></h2>
        <div className="stage aic-stage">
          <LivePanel />
          <div className="aic-hero-notes">
            <p><strong>Header.</strong> The spark, the chat's name in SF Rounded, and — only while something runs — a count that opens the run list.</p>
            <p><strong>You.</strong> Your words sit right, on <code>--bg-4</code>, at most 86 % wide. Anything you attached shows above them as 56 px tiles.</p>
            <p><strong>AI.</strong> No bubble around a result: one sentence at <code>--type-base</code>, then Undo · Keep going · Compare, the steps folded away, and follow-ups marked with a spark.</p>
            <p><strong>Working.</strong> One row on <code>--spark-muted</code> — what it is on, the step, the clock, and Stop. The field stays free so you can write the next thing.</p>
          </div>
        </div>

        <h2 data-no>The field<span className="h2-aside">.chat-box in every state</span></h2>
        <div className="aic-grid">
          <Cell title="Empty" note="Placeholder “Ask AI…”. Send is grey until there is something to send.">
            <Box still />
          </Cell>
          <Cell title="Focused, typed" note="A 3 px --accent-tint halo and a 1 px focus ring. Send turns azure.">
            <Box still focus value="Tidy up the spacing" />
          </Cell>
          <Cell title="Nothing selected" note="The scope chip goes grey: AI works on the whole canvas.">
            <Box still scope="" value="Add a testimonials section" />
          </Cell>
          <Cell title="Long text" note="The text takes the full width; attach, scope and Send drop to a row under it.">
            <Box still multi rows={3} value={"Make the pricing table easier to compare: line the prices up, shorten the feature names and mark the plan most teams pick."} />
          </Cell>
          <Cell title="Attachments" note="40 px chips above the text: a picture is its thumbnail, a file is icon, name and size. A chip still uploading is azure; one that failed has a warn ring.">
            <Box still value="Use these as the mood" chips={<><ImgChip /><FileChip name="brief.pdf" meta="PDF · 240 KB" /><FileChip name="logo.svg" meta="Uploading…" cls="ai-ach--wait" icon={P.image} /><FileChip name="reel.mov" meta="Too big — 2 GB" cls="ai-ach--error" /></>} />
          </Cell>
          <Cell title="Attach menu" note="The + opens it above the field. 232 px, --bg-2, 1 px border, --radius-sm." cls="aic-box--tall">
            <Box still menu="attach" />
          </Cell>
          <Cell title="Slash commands" note="Type / and the list opens over the field. Command names are mono; design commands azure, flow commands vermilion." cls="aic-box--tall">
            <Box still menu="slash" value="/des" focus />
          </Cell>
          <Cell title="Suggestions" note="Before the first message: chips above the field. The first one is the lead." cls="aic-box--top">
            <div className="ai-suggest-chips">
              <button type="button" className="chip ai-chip ai-sugg-lead" tabIndex={-1}>Make a first draft</button>
              <button type="button" className="chip ai-chip" tabIndex={-1}>Tidy up the spacing</button>
              <button type="button" className="chip ai-chip" tabIndex={-1}>List what changed</button>
            </div>
            <Box still />
          </Cell>
          <Cell title="A command, sent" note="The command keeps its azure pill inside the bubble." cls="aic-box--top">
            <UserMsg><span className="chat-cmd-pill">/design:critic</span> focus on the pricing table</UserMsg>
          </Cell>
        </div>

        <h2 data-no>Messages<span className="h2-aside">yours right, AI's left</span></h2>
        <div className="aic-grid aic-grid--2">
          <Cell title="Your message" note="--bg-4, --radius-md, padding 8 × 12, --type-base. Hover shows Copy." cls="aic-box--top">
            <div className="chat-msg chat-msg--user">
              <span className="chat-msg-actions is-shown"><button type="button" className="chat-msg-action" aria-label="Copy" title="Copy"><Ic size={12}>{P.copy}</Ic></button></span>
              <p className="chat-bubble">Can you explain why the columns are uneven?</p>
            </div>
            <UserMsg thumbs>Match this mood.</UserMsg>
          </Cell>
          <Cell title="AI answers in words" note="When AI only talks — no change on the canvas — the answer is a --bg-3 bubble." cls="aic-box--top">
            <div className="chat-msg chat-msg--assistant">
              <p className="chat-bubble">The grid has <strong>three columns</strong> but the middle card is set to <code>span 2</code>. Want me to make them equal?</p>
            </div>
          </Cell>
          <Cell title="AI changed something" note="The result: a sentence, Before → After, what you can do, the steps folded, follow-ups." cls="aic-box--top">
            <Result line="Done — the three cards are the same width now." ba steps={["Read Pricing · Desktop", "Set each card to span 1", "Checked Tablet and Phone"]} followUps={["Mark the middle plan as most popular"]} />
          </Cell>
          <Cell title="Undone" note="Undo swaps the chips for “Undone.” and Redo. Try it on the card to the left." cls="aic-box--top">
            <Result line="Done — the three cards are the same width now." state="undone" />
          </Cell>
        </div>

        <h2 data-no>A run, in its four states<span className="h2-aside">working · done · failed · needs you</span></h2>
        <div className="aic-grid aic-grid--2">
          <Cell title="Working" note="Vermilion. The spark pulses; the second line is the current step and the clock." cls="aic-box--top">
            <Working text="Working on Pricing · Desktop" step="Changing 4 layers" clock="0:12" />
          </Cell>
          <Cell title="Done" note="No colour — the sentence and its chips are the result." cls="aic-box--top">
            <Result line="Done — the prices line up and the feature names are shorter." />
          </Cell>
          <Cell title="Failed" note="A card with a red warning disc: what happened, what is safe, the raw message under Advanced, and Try again." cls="aic-box--top">
            <Problem />
          </Cell>
          <Cell title="Needs you" note="Azure. AI asks before a bigger change: what will change, Not now, and the verb." cls="aic-box--top">
            <Permission />
          </Cell>
          <Cell title="Stopped" note="A rule across the feed with the reason, and Keep going under it." cls="aic-box--top">
            <div className="ai-stopped">
              <p className="ai-stopped-rule"><span className="ai-stopped-line">Stopped when the app quit · 6 Oct, 18:12</span></p>
              <div className="ai-stopped-actions"><button type="button" className="btn btn--sm">Keep going</button></div>
            </div>
          </Cell>
          <Cell title="Waiting its turn" note="Another chat is changing the same canvas. This one starts when that one is done." cls="aic-box--top">
            <div className="ai-wait" role="status">
              <p className="ai-wait-t"><span className="ai-wait-ic" aria-hidden="true"><Ic>{P.clock}</Ic></span><span className="ai-wait-tt">Waiting for “Hero copy” to finish</span></p>
              <p className="ai-wait-d">Both chats change Pricing. This one starts by itself.</p>
              <span className="ai-wait-a"><button type="button" className="btn btn--sm">Start anyway</button></span>
            </div>
          </Cell>
        </div>

        <h2 data-no>The run list<span className="h2-aside">the count in the header opens it</span></h2>
        <div className="stage aic-stage">
          <div className="ai-runs" role="menu" aria-label="Chats running">
            <span className="ai-runs-group">Yours</span>
            <RunRow state="needs" title="Pricing page" where="Pricing" word="Needs you" current />
            <RunRow state="working" title="Hero copy" where="Homepage" word="Working" />
            <RunRow state="waiting" title="Footer links" where="Homepage" word="Waiting" />
            <RunRow state="done" title="Icon set" where="Icons" word="Done" />
            <span className="ai-runs-group">On this canvas</span>
            <RunRow state="working" title="Tereza — Onboarding flow" where="Pricing" word="View only" />
            <span className="ai-runs-sep" aria-hidden="true" />
            <button type="button" role="menuitem" className="ai-run ai-run-all">
              <span className="ai-run-ic" aria-hidden="true"><Ic size={12}>{P.list}</Ic></span>
              <span className="ai-run-txt"><span className="ai-run-title">All chats</span></span>
              <span className="ai-run-word">12</span>
            </button>
          </div>
          <div className="aic-hero-notes">
            <p><strong>320 px, --bg-2, --radius-md.</strong> Rows are 40 px: a 22 px state disc, the chat's name, the canvas it is on, and one word on the right.</p>
            <p><strong>The word carries the state.</strong> Working is vermilion, Needs you is azure and semibold, Waiting and Done are quiet.</p>
            <p>The same marks ride on a project's tab: a spark while AI works there, an azure “?” when it needs you, a green dot when it is done.</p>
          </div>
        </div>

        <h2 data-no>The permission card<span className="h2-aside">AI asks first</span></h2>
        <div className="aic-grid aic-grid--2">
          <Cell title="Inside the project" note="The tiles are the artboards that will change. “Always for this canvas” gets its own line so the two buttons never wrap." cls="aic-box--top">
            <Permission />
          </Cell>
          <Cell title="A file outside the project" note="The path in mono, where the project ends, and no “Always” — outside files ask every time." cls="aic-box--top">
            <Permission outside />
          </Cell>
        </div>

        <h2 data-no>Each step, when you ask for it<span className="h2-aside">Advanced › Show each step AI takes</span></h2>
        <div className="aic-grid">
          <Cell title="Tool row — running" note="Mono, --type-xs. The tool's name in azure, the file, and a pulsing vermilion dot." cls="aic-box--top">
            <div className="chat-tool"><div className="chat-tool-hd" style={{ borderBottom: 0 }}><b>Edit</b><span className="chat-tool-path">Pricing.tsx</span><span className="chat-tool-dot chat-tool-dot--run" /></div></div>
          </Cell>
          <Cell title="Tool row — done" note="A green dot, “done”, and what was passed in." cls="aic-box--top">
            <div className="chat-tool">
              <div className="chat-tool-hd"><b>Edit</b><span className="chat-tool-path">Pricing.tsx</span><span className="chat-tool-dot chat-tool-dot--done" /></div>
              <div className="chat-tool-body"><div className="chat-tool-line">done</div><pre className="chat-tool-detail">gridTemplateColumns: "repeat(3, 1fr)"</pre></div>
            </div>
          </Cell>
          <Cell title="Tool row — failed" note="“failed” in the error colour, with the message." cls="aic-box--top">
            <div className="chat-tool">
              <div className="chat-tool-hd"><b>Read</b><span className="chat-tool-path">tokens.css</span><span className="chat-tool-dot chat-tool-dot--done" /></div>
              <div className="chat-tool-body"><div className="chat-tool-line del">failed</div><pre className="chat-tool-detail">No such file</pre></div>
            </div>
          </Cell>
          <Cell title="Several steps, folded" note="Two or more in a row fold into one line." cls="aic-box--top">
            <details className="chat-toolgroup"><summary className="chat-toolgroup-sum">Ran 4 tools</summary></details>
          </Cell>
          <Cell title="Thinking" note="A fold with a vermilion spark; open it to read along." cls="aic-box--top">
            <details className="chat-think" open>
              <summary className="chat-think-sum"><span className="chat-think-spark"><Spark size={10} /></span>Thinking</summary>
              <div className="chat-think-body">The middle card spans two columns. Setting all three to one column keeps the gap at 24.</div>
            </details>
          </Cell>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · AI chat</span>
        <span>client/v2/ai — Composer · Feed · Result · Working · PermissionCard · RunList</span>
      </footer>
    </div>
  );
}
