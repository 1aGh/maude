// client/v2/ai/cloud-chat/cloud-chat-model.js — the browser AI chat of a Maude Cloud project (plan
// feature-cloud-cell-agent-byok, Task 2.5). PURE: no DOM, no React, no fetch. The store (cloud-chat-store.js)
// does the I/O and calls these; the panel (CloudChatPanel.jsx) draws what they return.
//
//   takeTicketFromHash(hash)       the control plane's hand-off: `#agent-ticket=…&agent-provider=…` → { ticket,
//                                  provider, rest } | null. `rest` is the fragment WITHOUT our two keys, so the
//                                  shell can put the address bar back exactly (history.replaceState) at once.
//   cloudChatLinks(cloud, loc)     where the Start button goes (the control plane's /agent/start, a top-level
//                                  page) and where the key lives (/account/ai-keys), or null when this cell has
//                                  no control plane to hand off to (a self-hosted workspace).
//   viewOf(state)                  which of the panel's faces shows: loading · off · viewer · start · live · ended.
//   reduceFrame(state, frame)      the sidecar's frames (the `/_ws/acp` set + hello / checkout / writeback) →
//                                  the transcript, the pending questions, the held deletions.
//   endNoteFor(code, reason)       a WebSocket close of the relay (4000–4005, 1009 …) in the person's words.
//   startRefusalNote(reason)       a refusal of POST /_api/agent/start in the person's words.
//   aiAuthorLabel(user)            "<name>'s AI": how the project's history names this person's AI.
//   parseMarkdown(text)            a SMALL markdown subset as plain data: image-free, links http(s) only.
//
// Words (CONTRACT §3 voice): plain, no jargon, no "agent", "relay", "token", "ticket" in anything a person reads.

const TICKET_RE = /^mat_[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/;
const PROVIDER_RE = /^[a-z][a-z0-9-]{1,23}$/;
const PROJECT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const TICKET_KEY = 'agent-ticket';
export const PROVIDER_KEY = 'agent-provider';
export const DEFAULT_PROVIDER = 'anthropic';
export const PROVIDER_LABEL = Object.freeze({
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
});

/** The most items the transcript keeps in memory (older ones fall off the top, like the native feed's window). */
export const MAX_ITEMS = 600;

const clean = (v, max = 200) =>
  String(v ?? '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control range IS what is stripped
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, max);

// ───────────────────────────────────────────────────────────────── the hand-off fragment

/**
 * Read (and take out) the control plane's hand-off from `location.hash`.
 * @param {string} hash `location.hash`
 * @returns {{ ticket: string, provider: string, rest: string } | null}
 */
export function takeTicketFromHash(hash) {
  if (typeof hash !== 'string' || !hash.includes(TICKET_KEY)) return null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const ticket = params.get(TICKET_KEY);
  if (ticket === null) return null;
  const provider = params.get(PROVIDER_KEY);
  params.delete(TICKET_KEY);
  params.delete(PROVIDER_KEY);
  const rest = params.toString();
  return {
    ticket: TICKET_RE.test(ticket) ? ticket : '',
    provider: provider && PROVIDER_RE.test(provider) ? provider : DEFAULT_PROVIDER,
    rest: rest ? `#${rest}` : '',
  };
}

// ───────────────────────────────────────────────────────────────── where Start and the key live

const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost');

/**
 * The two control-plane doors of this cell, from what `/_config` already says about it (`cfg.cloud`):
 * `projectUrl` is `<control plane>/projects/<id>`, `dashboardUrl` the control plane's own page. The control
 * plane's origin is taken from those and must be https (loopback excepted, for a local cell).
 * @param {{dashboardUrl?: string, projectUrl?: string} | null | undefined} cloud
 * @param {{origin: string, hostname: string}} loc the cell's own location
 * @returns {{ controlOrigin: string, projectId: string, startUrl: (provider?: string) => string, keysUrl: string } | null}
 */
export function cloudChatLinks(cloud, loc) {
  const raw = cloud?.projectUrl || cloud?.dashboardUrl;
  if (typeof raw !== 'string' || !raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) return null;
  let projectId = '';
  const m = /^\/projects\/([^/]+)\/?$/.exec(u.pathname);
  if (m && PROJECT_RE.test(m[1])) projectId = m[1];
  else {
    // the cell's own host is `<project>.<zone>`
    const first = String(loc?.hostname ?? '').split('.')[0];
    if (PROJECT_RE.test(first) && String(loc.hostname).split('.').length >= 3) projectId = first;
  }
  if (!projectId || !loc?.origin) return null;
  const controlOrigin = u.origin;
  return {
    controlOrigin,
    projectId,
    startUrl: (provider = DEFAULT_PROVIDER) => {
      const q = new URLSearchParams({
        project: projectId,
        provider: PROVIDER_RE.test(provider) ? provider : DEFAULT_PROVIDER,
        return: loc.origin,
      });
      return `${controlOrigin}/agent/start?${q.toString()}`;
    },
    keysUrl: `${controlOrigin}/account/ai-keys`,
  };
}

/** "<name>'s AI" — the label the project's history gives a person's AI (the hub writes `<account>'s AI`). */
export function aiAuthorLabel(user) {
  const who = String(user ?? '').trim();
  const name = (who.includes('@') ? who.slice(0, who.indexOf('@')) : who).trim();
  return name ? `${name}’s AI` : 'Your AI';
}

// ───────────────────────────────────────────────────────────────── which face the panel shows

export const INITIAL_CHAT = Object.freeze({
  /** `GET /_api/agent/status`, or null until it answers. */
  status: null,
  /** The status call itself failed (offline, a proxy error): not "off", unknown. */
  statusFailed: false,
  /** none | starting (ticket → /start) | connecting (socket) | open | closed */
  conn: 'none',
  sessionId: null,
  provider: DEFAULT_PROVIDER,
  /** A refusal of start, as a note. */
  startNote: null,
  /** Why the socket closed, as { note, reconnect, restart } — the transcript stays on screen. */
  end: null,
  checkout: null,
  agent: null,
  running: false,
  items: [],
  perms: [],
  elicits: [],
  /** key → { key, kind: 'delete' | 'instruction' | 'cross-canvas', rel, step: 'ask' | 'asking' | 'ready' | 'sending' | 'sent' | 'kept' | 'done' | 'failed', description, sources? } — a deletion's key is its file */
  held: {},
  lastSeq: 0,
  changed: 0,
  failed: 0,
  /** The page was opened by the control plane's hand-off (a Start came back): the shell opens the panel for it. */
  landed: false,
  /** `{ provider }` while a hand-off ticket from the URL waits for the person's click (B-1: never auto-start); else null. */
  handoff: null,
  /** Prompts remembered for a reload, not yet placed among replayed updates: [{ afterSeq, text }]. */
  pendingPrompts: [],
  nextId: 1,
});

/**
 * loading · off · linkGuests · viewer · start · live · ended.
 *   off     the cell has agents switched off (the default) — a quiet note, nothing to press
 *   linkGuests  agents on, but the project has a canvas-only audience, so the AI is off (DDR-253 amendment)
 *   viewer  agents on, but this person cannot edit (Design Decision 3)
 *   start   can start: the Start card (the key note + the hand-off button)
 *   live    a session is connecting or open (while the ticket is still being redeemed the Start card shows,
 *           its button saying "Starting…")
 *   ended   it closed; the transcript stays and says why
 */
export function viewOf(state) {
  const s = state.status;
  if (!s) return state.statusFailed ? 'off' : 'loading';
  if (!s.enabled) return 'off';
  // A canvas-only audience turns the AI off for everyone; say that, not "only people who can edit".
  if (!s.canSummon && s.blocked === 'link-guests') return 'linkGuests';
  if (!s.canSummon) return 'viewer';
  if (state.conn === 'connecting' || state.conn === 'open') return 'live';
  if (state.conn === 'closed' && state.end) return 'ended';
  return 'start';
}

// ───────────────────────────────────────────────────────────────── the person's words

export const NOTES = Object.freeze({
  off: 'The AI is not switched on for Cloud projects yet. Maude Desktop has it today.',
  viewer: 'Only people who can edit start the AI here.',
  // DDR-253 amendment (2026-12-02): no cloud AI in a project with a canvas-only audience.
  linkGuests:
    'The AI can’t run in this project while it’s shared by link with people outside it. Use the AI in the desktop app. If you remove the link to use it here, check what the AI changed before you share again.',
  unreachable: 'The AI could not be reached. Check your connection and try again.',
  keyNeeded: (provider) =>
    `The AI uses your own ${PROVIDER_LABEL[provider] ?? 'provider'} key, saved in your Maude account. Your provider bills you directly.`,
  noLinks:
    'Starting the AI needs this project’s Maude Cloud account page, which this workspace has no link to.',
  desktopOnlyAdvanced: 'The AI’s advanced settings are in the Maude desktop app.',
  screenshots: 'Screenshots from the AI come in a later update; Maude Desktop has them today.',
});

/** The line for a place the AI is not (a desktop-only row, a browser tab on a desktop server). */
export const CLOUD_CHAT_DESKTOP_ONLY = 'AI chat is in the Maude desktop app.';

/**
 * What `ai.chat` does in a tab that is not the desktop app, from the store's state: open the panel (it carries
 * the empty states) when the cell has the AI on, otherwise say where it lives.
 * @returns {{ open: boolean, say: string | null }}
 */
export function cloudChatOpenPlan(state) {
  const s = state?.status;
  if (!s) return { open: false, say: CLOUD_CHAT_DESKTOP_ONLY };
  if (!s.enabled) return { open: false, say: NOTES.off };
  return { open: true, say: null };
}

/** A refusal of POST /_api/agent/start (`{ok:false, reason}`). */
export function startRefusalNote(reason) {
  switch (reason) {
    case 'role':
      return NOTES.viewer;
    case 'no-key':
      return 'No key is saved for this provider yet. Add it in Account › AI keys, then start again.';
    case 'bad-ticket':
    case 'ticket-provider':
    case 'bad-provider':
    case 'bad-request':
    case 'used':
    case 'expired':
    case 'unknown':
    case 'ticket-mismatch':
    case 'provider-mismatch':
      return 'That start link ran out. Start the AI again.';
    case 'rate-limited':
      return 'That was a lot of starts in a short time. Wait a minute and try again.';
    case 'cross-origin':
      return 'The AI can only be started from this project’s own page.';
    case 'killed':
    case 'unavailable':
    case 'handout-unavailable':
      return 'The AI is not available right now. Try again in a little while.';
    case 'no-access':
      return NOTES.viewer;
    case 'link-guests':
      return NOTES.linkGuests;
    case 'already-running':
      return 'Your AI is already running here.';
    case 'no-session':
      return 'Sign in to the project again, then start the AI.';
    default:
      return 'The AI could not start right now. Try again in a little while.';
  }
}

/**
 * A close of `/_ws/agent` (agent-relay/relay.ts): 4000 stopped (reason: stopped | revoked | role-changed),
 * 4001 opened in another tab, 4002 the AI's side dropped, 4003 role changed, 4004 no such session, 4005 the
 * key could not be refreshed, 1009 a message too large, 1011/1013 the relay itself.
 * @returns {{ note: string, reconnect: boolean, restart: boolean }}
 */
export function endNoteFor(code, reason = '') {
  const r = clean(reason, 40);
  // Ended because a canvas-only audience appeared (relay.ts: 4003 from a frame or the lookup, 4000 otherwise).
  if ((code === 4000 || code === 4003) && r === 'link-guests')
    return { note: NOTES.linkGuests, reconnect: false, restart: false };
  if (code === 4000) {
    if (r === 'revoked')
      return {
        note: 'Your AI key was replaced or removed, so the session ended. Start again to use the new one.',
        reconnect: false,
        restart: true,
      };
    if (r === 'role-changed') return endNoteFor(4003);
    return { note: 'The AI session ended.', reconnect: false, restart: true };
  }
  if (code === 4001)
    return {
      note: 'The AI is open in another tab, so this one let go.',
      reconnect: true,
      restart: false,
    };
  if (code === 4002)
    return {
      note: 'The AI lost its connection. It may still be working: reconnect to see.',
      reconnect: true,
      restart: true,
    };
  if (code === 4003)
    return {
      note: 'You can no longer edit this project, so the AI session ended.',
      reconnect: false,
      restart: false,
    };
  if (code === 4004)
    return { note: 'That AI session is over. Start it again.', reconnect: false, restart: true };
  if (code === 4005)
    return {
      note: 'Your AI key could not be checked, so the session ended. Start again.',
      reconnect: false,
      restart: true,
    };
  if (code === 1009)
    return { note: 'That message was too large to send.', reconnect: true, restart: false };
  return {
    note: 'The connection to the AI broke. Reconnect to carry on.',
    reconnect: true,
    restart: true,
  };
}

const HELD_WORDS = Object.freeze({
  'code-module': 'is code, and code is the owner’s to change',
  'not-writable': 'is not something the AI may change',
  symlink: 'is a link the AI may not follow',
  oversize: 'is too large for the AI to save',
  'no-doc-prefix': 'is outside the project’s design files',
  'orphan-sidecar': 'belongs to a file that is gone',
});

// ───────────────────────────────────────────────────────────────── the transcript

const push = (state, item) => {
  const items = [...state.items, { ...item, id: state.nextId }];
  return {
    ...state,
    items: items.length > MAX_ITEMS ? items.slice(items.length - MAX_ITEMS) : items,
    nextId: state.nextId + 1,
  };
};
const note = (state, text, tone = 'info') => push(state, { kind: 'note', tone, text });

/** A prompt the person typed (live), or one remembered for a reload. */
export function withUserPrompt(state, text) {
  return push(state, { kind: 'user', text: String(text) });
}

function weave(state, seq) {
  let s = state;
  const rest = [];
  for (const p of state.pendingPrompts) {
    if (p.afterSeq < seq) s = withUserPrompt(s, p.text);
    else rest.push(p);
  }
  return rest.length === state.pendingPrompts.length && s === state
    ? state
    : { ...s, pendingPrompts: rest };
}

function onUpdate(state, frame) {
  const u = frame.update;
  if (!u || typeof u !== 'object') return state;
  let s = state;
  if (typeof frame.seq === 'number') s = { ...weave(s, frame.seq), lastSeq: frame.seq };
  switch (u.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = u.content?.type === 'text' ? String(u.content.text ?? '') : '';
      if (!text) return s;
      const last = s.items[s.items.length - 1];
      if (last?.kind === 'agent')
        return {
          ...s,
          items: [...s.items.slice(0, -1), { ...last, text: last.text + text }],
        };
      return push(s, { kind: 'agent', text });
    }
    case 'tool_call': {
      const callId = clean(u.toolCallId, 80);
      const title = clean(u.title || u.kind || 'tool', 160);
      return push(s, { kind: 'tool', callId, title, status: clean(u.status || 'pending', 20) });
    }
    case 'tool_call_update': {
      const callId = clean(u.toolCallId, 80);
      const items = s.items.map((it) =>
        it.kind === 'tool' && it.callId === callId
          ? {
              ...it,
              status: u.status ? clean(u.status, 20) : it.status,
              title: u.title ? clean(u.title, 160) : it.title,
            }
          : it
      );
      return { ...s, items };
    }
    default:
      return s;
  }
}

function onWriteback(state, frame) {
  let s = state;
  const outcomes = Array.isArray(frame.outcomes) ? frame.outcomes.slice(0, 50) : [];
  let changed = 0;
  let failed = 0;
  const held = { ...s.held };
  for (const o of outcomes) {
    const what = typeof o?.what === 'string' ? o.what : '';
    if (o?.status === 'accepted') {
      if (what.startsWith('delete:')) {
        const rel = what.slice('delete:'.length);
        if (held[rel]) held[rel] = { ...held[rel], step: 'done' };
      }
      changed += 1;
    } else if (what.startsWith('delete:')) {
      const rel = what.slice('delete:'.length);
      if (held[rel]) held[rel] = { ...held[rel], step: 'failed' };
      failed += 1;
    } else failed += 1;
  }
  s = { ...s, held, changed: s.changed + changed, failed: s.failed + failed };
  return foldHeld(s, frame.held);
}

/** Held-card key: a deletion is keyed by its file; the other holds by `<kind>:<file>` (one file can be both). */
export const heldKey = (kind, rel) => (kind === 'delete' ? rel : `${kind}:${rel}`);

const cleanList = (v, max = 40) =>
  Array.isArray(v)
    ? v
        .filter((x) => typeof x === 'string' && x)
        .slice(0, max)
        .map((x) => clean(x, 512))
    : [];

/**
 * Fold the `held` rows of a `writeback` or the standing `hold` frame into cards. A deletion, a loaded-on-
 * confirm instruction file and a cross-canvas write each get a card (the cell's own words are fetched later);
 * the other kinds are one quiet note in OUR words. A row the sidecar lists again while its card is `done`,
 * `failed` or `sent` re-opens it (still held = still needs the person); a `kept` card stays kept.
 */
function foldHeld(state, rows) {
  let s = state;
  for (const h of (Array.isArray(rows) ? rows : []).slice(0, 200)) {
    const rel = typeof h?.rel === 'string' ? clean(h.rel, 512) : '';
    if (!rel) continue;
    if (h.kind === 'delete' || h.kind === 'instruction' || h.kind === 'cross-canvas') {
      const key = heldKey(h.kind, rel);
      const cur = s.held[key];
      if (!cur || cur.step === 'done' || cur.step === 'failed' || cur.step === 'sent') {
        const card = { key, kind: h.kind, rel, step: 'ask', description: null };
        if (h.kind === 'cross-canvas') {
          card.sources = cleanList(h.sources);
          card.destinations = cleanList(h.destinations);
        }
        s = { ...s, held: { ...s.held, [key]: card } };
      }
    } else if (HELD_WORDS[h.kind]) {
      s = note(s, `${rel} ${HELD_WORDS[h.kind]}, so it was left as it was.`);
    }
  }
  return s;
}

/**
 * Fold one frame from the sidecar (through the relay) into the chat. Unknown frames change nothing.
 * `label` is "<name>'s AI" (for the result line).
 */
export function reduceFrame(state, frame, { label = 'Your AI' } = {}) {
  if (!frame || typeof frame !== 'object') return state;
  switch (frame.t) {
    case 'hello':
      return {
        ...state,
        agent: frame.agent && typeof frame.agent === 'object' ? clean(frame.agent.label, 40) : null,
        checkout: frame.checkout?.state ?? state.checkout,
      };
    case 'checkout': {
      const s = { ...state, checkout: frame.state ?? state.checkout };
      return frame.state === 'failed'
        ? note(s, 'The project could not be copied for the AI. Stop it and start again.', 'error')
        : s;
    }
    case 'attached': {
      // after a replay: prompts the person typed after the last replayed update belong at the end
      let s = { ...state, running: !!frame.running };
      for (const p of state.pendingPrompts) s = withUserPrompt(s, p.text);
      return { ...s, pendingPrompts: [] };
    }
    case 'update':
      return onUpdate(state, frame);
    case 'writeback':
      return onWriteback(state, frame);
    case 'hold':
      // the standing list: sent when the checkout fills and again whenever a person attaches
      return foldHeld(state, frame.held);
    case 'permission-request': {
      if (typeof frame.id !== 'string' || !frame.id) return state;
      if (state.perms.some((p) => p.id === frame.id)) return state;
      return { ...state, perms: [...state.perms, frame] };
    }
    case 'elicitation-request': {
      if (typeof frame.id !== 'string' || !frame.id) return state;
      return { ...state, elicits: [...state.elicits, { id: frame.id }] };
    }
    case 'elicitation-resolved':
      return { ...state, elicits: state.elicits.filter((e) => e.id !== frame.id) };
    case 'turn-end': {
      let s = { ...state, running: false };
      if (frame.stopReason === 'cancelled') s = note(s, 'Stopped.');
      else if (frame.reason === 'refused')
        s = note(s, 'The AI’s provider declined to answer that.', 'error');
      if (s.changed > 0)
        s = push(s, {
          kind: 'result',
          text: `${label} changed ${s.changed} ${s.changed === 1 ? 'thing' : 'things'}. It is in Version history, and you can undo it there.`,
        });
      if (s.failed > 0)
        s = note(
          s,
          `${s.failed} ${s.failed === 1 ? 'change' : 'changes'} could not be saved, usually because someone else changed the same thing. Ask the AI to try again.`,
          'error'
        );
      return { ...s, changed: 0, failed: 0 };
    }
    case 'error': {
      let s = state;
      if (frame.code === 'apply-delete-refused' || frame.code === 'apply-hold-refused') {
        const want = frame.code === 'apply-hold-refused' ? 'hold' : 'delete';
        const held = { ...s.held };
        for (const k of Object.keys(held))
          if (held[k].step === 'sending' && (held[k].kind === 'delete') === (want === 'delete'))
            held[k] = { ...held[k], step: 'ask' };
        s = { ...s, held };
      }
      return note(s, clean(frame.message, 300) || 'Something went wrong.', 'error');
    }
    default:
      return state;
  }
}

// ───────────────────────────────────────────────────────────────── markdown (a small, safe subset)

/**
 * Blocks: paragraph · code (fenced) · list (ordered or not) · heading (drawn as a strong paragraph).
 * Inline: text · code · strong · em · link (http / https only; the text is what shows).
 * An image (`![alt](url)`) is NEVER an image: its alt text shows, plain (A-N4 — a picture is a request to a
 * stranger's server). Raw HTML is plain text. A bare URL is not linked.
 * @returns {Array<{type:'p'|'code'|'ul'|'ol', inline?: any[], text?: string, items?: any[][]}>}
 */
export function parseMarkdown(text) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const blocks = [];
  let para = [];
  const flush = () => {
    if (para.length) blocks.push({ type: 'p', inline: parseInline(para.join(' ')) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```/.exec(line);
    if (fence) {
      flush();
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: 'p', strong: true, inline: parseInline(heading[1]) });
      continue;
    }
    const li = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      flush();
      const ordered = /\d/.test(li[1]);
      const items = [parseInline(li[2])];
      while (i + 1 < lines.length) {
        const next = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i + 1]);
        if (!next || /\d/.test(next[1]) !== ordered) break;
        items.push(parseInline(next[2]));
        i += 1;
      }
      blocks.push({ type: ordered ? 'ol' : 'ul', items });
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return blocks;
}

/** http / https, no userinfo — the only links the chat draws. */
export function safeHref(raw) {
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

const INLINE_RE =
  /(!?)\[([^\]\n]{0,300})\]\(([^)\s]{1,2000})(?:\s+"[^"\n]*")?\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|(?<![*\w])\*([^*\n]+)\*(?!\*)|__([^_\n]+)__/g;

function parseInline(src) {
  const out = [];
  let at = 0;
  const text = String(src);
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > at) out.push({ type: 'text', text: text.slice(at, m.index) });
    at = m.index + m[0].length;
    if (m[3] !== undefined) {
      if (m[1] === '!') {
        // never an image: the alt text, plain
        if (m[2]) out.push({ type: 'text', text: m[2] });
      } else {
        const href = safeHref(m[3]);
        out.push(
          href ? { type: 'link', href, text: m[2] || href } : { type: 'text', text: m[2] || m[0] }
        );
      }
    } else if (m[4] !== undefined) out.push({ type: 'code', text: m[4] });
    else if (m[5] !== undefined || m[7] !== undefined)
      out.push({ type: 'strong', text: m[5] ?? m[7] });
    else if (m[6] !== undefined) out.push({ type: 'em', text: m[6] });
  }
  if (at < text.length) out.push({ type: 'text', text: text.slice(at) });
  return out;
}
