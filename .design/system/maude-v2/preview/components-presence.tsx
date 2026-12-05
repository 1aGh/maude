/**
 * SPECIMEN — components-presence · maude-v2
 *
 * DEMONSTRATES: who is on the canvas with you — .sh-faces the face stack in the share cluster (24 px, 6 px
 *               overlap, three faces then "+N"; you · a person · following · idle · AI) · .sh-pmenu the menu
 *               on a face (Follow, Go to, Bring everyone here) · .sh-plist "N on <canvas>" people list ·
 *               .dc-cursor live cursors with name tags (idle, editing, AI) and .dc-peer-selection · .cm-pin
 *               comment pins (author's colour and initial, reply count, resolved, detached, open) ·
 *               .cm-thread the comment thread and .cm-composer the new-comment card with @ mentions.
 * COMPOSITION:  one live scene — an artboard with cursors, a selection, pins; click a pin to open its
 *               thread, reply and resolve; click a face to follow · then each piece with its states.
 * COPY VOICE:   real names and the app's own lines: "5 on Pricing", "you + 4", "On Desktop · Can edit".
 * NOTES:        A person keeps one colour everywhere — face, cursor, selection, pin, avatar — taken from
 *               the object palette (--object-*), with dark ink on it. AI is always --spark. A pin is a
 *               28 px drop with a squared bottom-left corner that points at the spot. Threads are --bg-2
 *               cards, --radius-lg, 320 px; nothing here is a modal.
 */
import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import "./_layout.css";
import "./components-presence.css";
import { Spark, SpecimenHeader } from "./_specimen-controls";

function Ic({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
const P = {
  view: <><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></>,
  arrow: <path d="M3 8h10M9 4l4 4-4 4" />,
  people: <><circle cx="6" cy="6" r="2.2" /><path d="M2 13a4 4 0 0 1 8 0M11 4.2a2.2 2.2 0 0 1 0 4M12 13a4 4 0 0 0-1.5-3.1" /></>,
  check: <path d="M3 8.4 6.4 11.8 13 4.6" />,
  reopen: <path d="M3.5 8a4.5 4.5 0 1 0 1.4-3.3M3.5 2.5v2.6h2.6" />,
  send: <path d="M8 13V3.5M4 7.2 8 3.2l4 4" />,
  more: <path d="M4 8h.1M8 8h.1M12 8h.1" />,
};

type Person = { id: string; name: string; initials: string; tone: string; where: string; role: string; idle?: boolean };
const PEOPLE: Person[] = [
  { id: "tn", name: "Tereza Nováková", initials: "TN", tone: "var(--object-coral)", where: "On Desktop", role: "Can edit" },
  { id: "jb", name: "Jonas Berg", initials: "JB", tone: "var(--object-green)", where: "In Comments", role: "Can comment" },
  { id: "ak", name: "Aiko Kimura", initials: "AK", tone: "var(--object-lilac)", where: "On Phone", role: "Can edit" },
  { id: "lm", name: "Leo Marsh", initials: "LM", tone: "var(--object-yellow)", where: "Away 12 min", role: "Can view", idle: true },
];
const YOU = { name: "Michal Dvořák", initials: "MD", tone: "var(--object-sky)" };
const tone = (t: string) => ({ "--face-tone": t }) as CSSProperties;
const first = (n: string) => n.split(" ")[0];

/* ─── Faces ──────────────────────────────────────────────────────────────── */
function Faces({ people, following, onFace, agent, more, onMore, you = true }: { people: Person[]; following?: string | null; onFace?: (p: Person) => void; agent?: boolean; more?: number; onMore?: () => void; you?: boolean }) {
  return (
    <ul className="sh-faces" aria-label="People here">
      {you ? (
        <li className="sh-face-li"><button type="button" className="sh-face is-you" style={tone(YOU.tone)} title={`${YOU.name} · Account`} aria-label={`${YOU.name} — this project's account`}>{YOU.initials}</button></li>
      ) : null}
      {people.map((p) => (
        <li key={p.id} className="sh-face-li">
          <button type="button" className={`sh-face${following === p.id ? " is-following" : ""}${p.idle ? " is-idle" : ""}`} style={tone(p.tone)} title={`${p.name} · ${following === p.id ? "Stop following" : "Follow"} ${first(p.name)}`} aria-label={`${following === p.id ? "Stop following" : "Follow"} ${first(p.name)}`} aria-pressed={following === p.id} onClick={() => onFace?.(p)}>
            {p.initials}
          </button>
        </li>
      ))}
      {agent ? <li className="sh-face is-agent" title="AI" aria-label="AI"><Spark size={12} /></li> : null}
      {more ? (
        <li className="sh-face-li"><button type="button" className="sh-face sh-face--more" aria-label={`${more} more here`} title={`${more} more here`} onClick={onMore}>+{more}</button></li>
      ) : null}
    </ul>
  );
}

function FaceMenu({ p, following, onFollow }: { p: Person; following?: boolean; onFollow?: () => void }) {
  return (
    <div className="sh-pmenu island" role="menu" aria-label={p.name}>
      <div className="sh-pmenu-hd">
        <span className="sh-pface sh-pface--lg" style={tone(p.tone)} aria-hidden="true">{p.initials}</span>
        <span className="sh-pmenu-who"><strong>{p.name}</strong><em>{p.where} · {p.role}</em></span>
      </div>
      <hr className="sh-pmenu-sep" />
      <button type="button" role="menuitem" className="sh-pmenu-row" onClick={onFollow}><span className="sh-pmenu-ic"><Ic>{P.view}</Ic></span>{following ? `Stop following ${first(p.name)}` : `Follow ${first(p.name)}`}</button>
      <button type="button" role="menuitem" className="sh-pmenu-row"><span className="sh-pmenu-ic"><Ic>{P.arrow}</Ic></span>Go to Desktop</button>
      <hr className="sh-pmenu-sep" />
      <button type="button" role="menuitem" className="sh-pmenu-row"><span className="sh-pmenu-ic"><Ic>{P.people}</Ic></span>Bring everyone here</button>
    </div>
  );
}

function PeopleList({ people, current }: { people: Person[]; current?: string }) {
  return (
    <div className="sh-pmenu sh-plist island" role="group" aria-label="People here">
      <p className="sh-plist-h"><span>{people.length + 1} on Pricing</span><span>you + {people.length}</span></p>
      <ul className="sh-plist-rows">
        {people.map((p) => (
          <li key={p.id}>
            <button type="button" className={`sh-plist-row${p.idle ? " is-idle" : ""}`} aria-current={current === p.id ? "true" : undefined}>
              <span className="sh-pface" style={tone(p.tone)} aria-hidden="true">{p.initials}</span>
              <span className="sh-plist-name">{p.name}</span>
              <em>{p.where}</em>
            </button>
          </li>
        ))}
      </ul>
      <hr className="sh-pmenu-sep" />
      <button type="button" className="sh-pmenu-row">Bring everyone here</button>
    </div>
  );
}

/* ─── Cursors ────────────────────────────────────────────────────────────── */
function Cursor({ name, color, idle, editing, agent, style }: { name: string; color: string; idle?: boolean; editing?: boolean; agent?: boolean; style?: CSSProperties }) {
  return (
    <div className={`dc-cursor${editing ? " dc-cursor--editing" : ""}${idle ? " dc-cursor--idle" : ""}${agent ? " dc-cursor--agent" : ""}`} style={{ ...style, ["--cursor-tone" as string]: color }}>
      <svg className="dc-cursor-arrow" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 3 L20 11.5 L12.5 13 L10 21 Z" fill="currentColor" /></svg>
      <div className="dc-cursor-label">
        {idle ? name[0] : name}
        {editing && !idle ? <span className="dc-cursor-edit-mark" aria-hidden="true">✎</span> : null}
      </div>
    </div>
  );
}

/* ─── Pins and threads ───────────────────────────────────────────────────── */
type Reply = { who: string; initials: string; tone?: string; ai?: boolean; when: string; text: ReactNode };
type ThreadT = { id: string; where: string; chip?: string; root: Reply; replies: Reply[]; resolved?: boolean };

function Pin({ letter, color, n, resolved, detached, open, onClick, label, style }: { letter: string; color: string; n?: number; resolved?: boolean; detached?: boolean; open?: boolean; onClick?: () => void; label: string; style?: CSSProperties }) {
  return (
    <button type="button" className="cm-pin" data-resolved={resolved ? "true" : "false"} data-detached={detached ? "true" : "false"} data-focused={open ? "true" : "false"} aria-expanded={open} aria-label={label} style={{ ...style, ["--cm-pin-tone" as string]: color }} onClick={onClick}>
      {letter}
      {n && n > 1 ? <span className="cm-pin__n" aria-hidden="true">{n}</span> : null}
    </button>
  );
}

function Av({ r }: { r: Reply }) {
  return <span className={`cm-av${r.ai ? " cm-av--ai" : ""}`} style={r.tone ? ({ "--cm-av-tone": r.tone } as CSSProperties) : undefined} aria-hidden="true">{r.ai ? <Spark size={10} /> : r.initials[0]}</span>;
}

function Thread({ t, onClose, onResolve, onReply, still }: { t: ThreadT; onClose?: () => void; onResolve?: () => void; onReply?: (text: string) => void; still?: boolean }) {
  const [text, setText] = useState("");
  const ti = still ? { tabIndex: -1 } : {};
  const send = () => { if (text.trim()) { onReply?.(text.trim()); setText(""); } };
  return (
    <div className="cm-thread" role="dialog" aria-label={`Comment by ${t.root.who}`}>
      <div className="cm-thread__head">
        <div className="cm-thread__head-row">
          <span className="cm-thread__where">{t.where}</span>
          <span className="cm-thread__head-end">
            <span className="cm-thread__actions">
              <button type="button" className="cm-btn cm-btn--ghost" {...ti} onClick={onResolve}>
                <Ic size={13}>{t.resolved ? P.reopen : P.check}</Ic>{t.resolved ? "Reopen" : "Resolve"}
              </button>
            </span>
            <button type="button" className="cm-thread__close" aria-label="Close thread" title="Close · esc" {...ti} onClick={onClose}>×</button>
          </span>
        </div>
        {t.chip ? <span className="cm-chip">{t.chip}</span> : null}
      </div>
      <div className="cm-msg cm-msg--root">
        <Av r={t.root} />
        <div className="cm-msg__main">
          <div className="cm-msg__head"><span className="cm-thread__author">{t.root.who}</span><span className="cm-thread__time">{t.root.when}</span></div>
          <div className="cm-thread__body">{t.root.text}</div>
        </div>
      </div>
      {t.replies.map((r, i) => (
        <div className="cm-msg cm-thread__reply" key={i}>
          <Av r={r} />
          <div className="cm-msg__main">
            <div className="cm-thread__reply-head"><span className="cm-thread__reply-author">{r.who}</span><span className="cm-thread__reply-time">{r.when}</span></div>
            <div className="cm-thread__reply-body">{r.text}</div>
          </div>
        </div>
      ))}
      <div className="cm-thread__reply-form cm-thread__reply-form--field">
        <textarea className="cm-thread__reply-textarea" rows={1} placeholder="Reply…" aria-label="Reply" value={text} {...ti} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <div className="cm-thread__reply-actions">
          <button type="button" className="cm-btn cm-btn--primary cm-thread__send" aria-label="Send" disabled={!text.trim()} {...ti} onClick={send}><Ic size={13}>{P.send}</Ic></button>
        </div>
      </div>
    </div>
  );
}

const T1: ThreadT = {
  id: "t1",
  where: "Pricing · Desktop",
  root: { who: "Tereza Nováková", initials: "TN", tone: "var(--object-coral)", when: "10:42", text: <>Can the headline be one line? It wraps on my screen. <strong>@Michal</strong></> },
  replies: [{ who: "Jonas Berg", initials: "JB", tone: "var(--object-green)", when: "10:51", text: "Agree — six words would do it." }],
};
const T2: ThreadT = {
  id: "t2",
  where: "Pricing · Desktop",
  chip: "Start free",
  root: { who: "Jonas Berg", initials: "JB", tone: "var(--object-green)", when: "Yesterday", text: "This button is hard to see on the grey." },
  replies: [],
};

/* ─── The live scene ─────────────────────────────────────────────────────── */
function Scene() {
  const [threads, setThreads] = useState<ThreadT[]>([T1, T2]);
  const [open, setOpen] = useState<string | null>("t1");
  const [following, setFollowing] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const t = threads.find((x) => x.id === open);
  const patch = (id: string, f: (x: ThreadT) => ThreadT) => setThreads((all) => all.map((x) => (x.id === id ? f(x) : x)));
  const who = PEOPLE.find((p) => p.id === following);
  const menuFor = PEOPLE.find((p) => p.id === menu);
  return (
    <>
      <p className="prs-live" role="status">
        {who ? <>Following <strong>{first(who.name)}</strong> — your view moves with theirs. Click the face again to stop.</> : <>Click a face to open its menu, a pin to open its thread. Reply and Resolve work.</>}
      </p>
      <div className="stage prs-scene">
        <div className="prs-board">
          <span className="prs-board-label">Desktop · 1440 × 900</span>
          <b>Simple pricing for small teams</b>
          <i /><i style={{ width: "70%" }} />
          <span className="prs-cta">Start free</span>
        </div>

        <div className="dc-peer-selection prs-abs" style={{ left: 77, top: 105, width: 414, height: 40, ["--cursor-tone" as string]: "var(--object-coral)" }}>
          <div className="dc-peer-selection__label">Tereza Nováková</div>
        </div>
        <Cursor name="Tereza Nováková" color="var(--object-coral)" editing style={{ left: 420, top: 150 }} />
        <Cursor name="Aiko Kimura" color="var(--object-lilac)" style={{ left: 300, top: 300 }} />
        <Cursor name="Leo Marsh" color="var(--object-yellow)" idle style={{ left: 120, top: 330 }} />
        <Cursor name="AI" color="var(--spark)" agent editing style={{ left: 230, top: 228 }} />

        {threads.map((x, i) => (
          <Pin key={x.id} letter={x.root.initials[0]} color={x.root.tone as string} n={x.replies.length + 1} resolved={x.resolved} open={open === x.id}
            label={`Comment ${i + 1} by ${x.root.who}`} onClick={() => setOpen(open === x.id ? null : x.id)}
            style={{ position: "absolute", left: i === 0 ? 478 : 170, top: i === 0 ? 70 : 224 }} />
        ))}

        <div className="prs-abs island prs-cluster" style={{ right: 16, top: 16 }}>
          <span className="sh-faces-host">
            <Faces people={PEOPLE.slice(0, 2)} following={following} agent more={2} onFace={(p) => setMenu(menu === p.id ? null : p.id)} onMore={() => setMenu(menu === "all" ? null : "all")} />
          </span>
          <span className="sh-saved">Saved</span>
        </div>
        {menuFor ? (
          <div className="prs-abs" style={{ right: 16, top: 68, zIndex: 3 }}>
            <FaceMenu p={menuFor} following={following === menuFor.id} onFollow={() => { setFollowing(following === menuFor.id ? null : menuFor.id); setMenu(null); }} />
          </div>
        ) : null}
        {menu === "all" ? <div className="prs-abs" style={{ right: 16, top: 68, zIndex: 3 }}><PeopleList people={PEOPLE} /></div> : null}

        {t && !menu ? (
          <div className="prs-abs" style={{ right: 16, top: 76 }}>
            <Thread
              key={t.id}
              t={t}
              onClose={() => setOpen(null)}
              onResolve={() => { patch(t.id, (x) => ({ ...x, resolved: !x.resolved })); if (!t.resolved) setOpen(null); }}
              onReply={(text) => patch(t.id, (x) => ({ ...x, replies: [...x.replies, { who: YOU.name, initials: YOU.initials, tone: YOU.tone, when: "now", text }] }))}
            />
          </div>
        ) : null}
      </div>
    </>
  );
}

function Cell({ title, note, children, cls = "", grow }: { title: string; note: string; children: ReactNode; cls?: string; grow?: boolean }) {
  return (
    <figure className={`prs-cell${grow ? " prs-cell--grow" : ""}`}>
      <div className={`prs-box ${cls}`}>{children}</div>
      <figcaption><strong>{title}</strong><span>{note}</span></figcaption>
    </figure>
  );
}
const Island = ({ children }: { children: ReactNode }) => <span className="island prs-cluster">{children}</span>;

export default function ComponentsPresence() {
  return (
    <div className="prs">
      <SpecimenHeader crumbs={["Components", "Presence and comments"]} />
      <main className="specimen">
        <section className="specimen-title">
          <h1>You can see who is here, where they are, and what they said.</h1>
          <p className="lede">
            Faces in the corner, cursors with names on the canvas, and pins where someone left a comment. Each
            person keeps one colour across all three, so a glance at a cursor tells you whose pin it is.
            AI is the vermilion one.
          </p>
        </section>

        <dl className="specimen-meta">
          <div><dt>Face</dt><dd>24 px · three, then +N</dd></div>
          <div><dt>Cursor</dt><dd>15 px arrow · 10 px name tag</dd></div>
          <div><dt>Pin</dt><dd>28 px drop · author's initial</dd></div>
          <div><dt>Thread</dt><dd>320 px · --bg-2 · --radius-lg</dd></div>
        </dl>

        <h2 data-no>Together on a canvas<span className="h2-aside">live — faces, pins, reply, resolve</span></h2>
        <Scene />

        <h2 data-no>Faces<span className="h2-aside">.sh-faces, inside the share cluster</span></h2>
        <div className="prs-row">
          <Cell title="You and two others" note="24 px circles in SF Rounded, dark ink on the person's colour, overlapping by 6 px with a 2 px ring of the island behind. You come first.">
            <Island><Faces people={PEOPLE.slice(0, 2)} /></Island>
          </Cell>
          <Cell title="Following" note="A second ring in that person's colour. Click the face again to stop.">
            <Island><Faces people={PEOPLE.slice(0, 2)} following="tn" /></Island>
          </Cell>
          <Cell title="Away" note="Someone idle fades to 55 % and loses their colour.">
            <Island><Faces people={[PEOPLE[0], PEOPLE[3]]} /></Island>
          </Cell>
          <Cell title="AI is here" note="A --spark face with the spark glyph, while AI works on this canvas.">
            <Island><Faces people={PEOPLE.slice(0, 1)} agent /></Island>
          </Cell>
          <Cell title="A crowd" note="Three faces, then “+8” on grey. It opens the people list.">
            <Island><Faces you={false} people={PEOPLE.slice(0, 3)} more={8} /></Island>
          </Cell>
          <Cell title="Just you" note="One face. No count, no list.">
            <Island><Faces people={[]} /></Island>
          </Cell>
        </div>

        <h2 data-no>Who is here<span className="h2-aside">the menu on a face · the list behind “+N”</span></h2>
        <div className="prs-row">
          <Cell title="A person's menu" note="236 px island. A 32 px face, the name, where they are and what they may do; then Follow, Go to their artboard, and Bring everyone here.">
            <FaceMenu p={PEOPLE[0]} />
          </Cell>
          <Cell title="N on this canvas" note="“5 on Pricing” on the left, “you + 4” on the right. Rows are 34 px: face, name, where. People who are away sit at 60 %. Alone, the heading reads “Just you on Pricing”.">
            <PeopleList people={PEOPLE} current="tn" />
          </Cell>
        </div>

        <h2 data-no>Live cursors<span className="h2-aside">.dc-cursor</span></h2>
        <div className="prs-row">
          <Cell cls="prs-box--cursor" title="A person" note="A plain 15 px arrow in their colour with a soft shadow; the name hangs below-right in a pill, 10 px medium, dark ink.">
            <Cursor name="Tereza Nováková" color="var(--object-coral)" />
          </Cell>
          <Cell cls="prs-box--cursor" title="Editing" note="The arrow pulses slowly and the tag gains a pencil.">
            <Cursor name="Aiko Kimura" color="var(--object-lilac)" editing />
          </Cell>
          <Cell cls="prs-box--cursor" title="Idle" note="Smaller, 85 %, and the tag shrinks to the initial.">
            <Cursor name="Leo Marsh" color="var(--object-yellow)" idle />
          </Cell>
          <Cell cls="prs-box--cursor" title="AI" note="Vermilion, with light text — the only tag that is not dark ink.">
            <Cursor name="AI" color="var(--spark)" agent editing />
          </Cell>
          <Cell cls="prs-box--sel" title="What they have selected" note="A 2 px outline in their colour with the name on a tab above the top-left corner.">
            <div className="dc-peer-selection" style={{ left: 30, top: 44, width: 150, height: 40, ["--cursor-tone" as string]: "var(--object-green)" }}>
              <div className="dc-peer-selection__label">Jonas Berg</div>
            </div>
          </Cell>
        </div>

        <h2 data-no>Comment pins<span className="h2-aside">.cm-pin</span></h2>
        <div className="prs-row">
          <Cell title="Open comment" note="A 28 px drop in the author's colour with their initial. The squared bottom-left corner points at the spot.">
            <Pin letter="T" color="var(--object-coral)" label="Comment 1 by Tereza Nováková" />
            <Pin letter="J" color="var(--object-green)" label="Comment 2 by Jonas Berg" />
            <Pin letter="A" color="var(--object-lilac)" label="Comment 3 by Aiko Kimura" />
          </Cell>
          <Cell title="With replies" note="A small dark count at the top right: the number of messages.">
            <Pin letter="T" color="var(--object-coral)" n={3} label="Comment 1 by Tereza Nováková, 3 messages" />
          </Cell>
          <Cell title="Thread open" note="A 1 px ink outline around the pin whose thread is showing.">
            <Pin letter="J" color="var(--object-green)" open label="Comment 2 by Jonas Berg" />
          </Cell>
          <Cell title="Resolved" note="Loses its colour and drops to 60 %.">
            <Pin letter="A" color="var(--object-lilac)" resolved label="Comment 3 by Aiko Kimura, resolved" />
          </Cell>
          <Cell title="Lost its element" note="The thing it pointed at is gone: a dashed azure edge until someone re-attaches it.">
            <Pin letter="L" color="var(--object-yellow)" detached label="Comment 4 by Leo Marsh (detached)" />
          </Cell>
        </div>

        <h2 data-no>Comment thread<span className="h2-aside">.cm-thread · .cm-composer</span></h2>
        <div className="prs-row">
          <Cell title="A thread" note="Where it sits, Resolve and ×, then the messages — a 20 px avatar, name, time, words; a mention is azure. The reply field is --bg-3 with a 26 px Send.">
            <Thread still t={T1} />
          </Cell>
          <Cell title="AI replied, then resolved" note="AI's avatar is the spark on --spark. A resolved thread offers Reopen.">
            <Thread still t={{ ...T2, resolved: true, replies: [{ who: "AI", initials: "AI", ai: true, when: "Yesterday", text: "Done — the button is azure on white now, contrast 5.2 : 1." }] }} />
          </Cell>
          <Cell title="New comment" note="330 px. Where the pin will go, ×, the element's chip, and one field. Typing @ opens the people list under it.">
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="cm-composer" role="dialog" aria-label="New comment">
                <div className="cm-composer__head">
                  <span className="cm-composer__where">Pricing · Desktop</span>
                  <button type="button" className="cm-thread__close" aria-label="Cancel" tabIndex={-1}>×</button>
                </div>
                <span className="cm-chip cm-composer__chip">Start free</span>
                <div className="cm-composer__field is-focus">
                  <textarea className="cm-composer__textarea" rows={1} placeholder="Add a comment — @ mentions someone" aria-label="Add a comment" defaultValue="Make this bigger? @te" tabIndex={-1} />
                  <button type="button" className="cm-btn cm-btn--primary cm-composer__send" aria-label="Send" tabIndex={-1}><Ic size={13}>{P.send}</Ic></button>
                </div>
              </div>
              <ul className="cm-mention-popup" role="listbox" aria-label="Mention suggestions">
                <li className="cm-mention-popup__item" role="option" aria-selected="true"><span className="cm-mention-popup__name">@tereza</span><span className="cm-mention-popup__role">Can edit</span></li>
                <li className="cm-mention-popup__item" role="option" aria-selected="false"><span className="cm-mention-popup__name">@terry</span><span className="cm-mention-popup__role">Can view</span></li>
              </ul>
            </div>
          </Cell>
        </div>
      </main>
      <footer className="specimen-ft">
        <span>maude-v2 · presence and comments</span>
        <span>presence/faces.jsx · cursors-overlay.tsx · comments-overlay.tsx</span>
      </footer>
    </div>
  );
}
