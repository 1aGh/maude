// client/v2/ai/cloud-chat/cloud-chat-store.js — the browser AI chat's state + its I/O (plan
// feature-cloud-cell-agent-byok, Task 2.5). One store per page; every call goes to the cell's OWN main origin
// (`/_api/agent/*`, `/_ws/agent`, apps/studio/agent-relay/relay.ts), never to the control plane except by a
// top-level navigation (`beginHandoff`).
//
// THE START HAND-OFF (owner decision 2026-12-01).
//   Start ──top-level navigation──► <control plane>/agent/start?project=…&provider=…&return=<this origin>
//   the page's CSRF form ──303──► <this origin>/#agent-ticket=<single-use ticket>&agent-provider=…
//   `boot()` reads the FRAGMENT, clears it from the address bar in the same synchronous step (history.replaceState),
//   posts it to /_api/agent/start and opens the socket. The ticket is never put in a query, a log or a Referer.
//
// SAME TAB, on purpose. A new tab would leave this shell open beside the one that receives the ticket; the
// ticket would reach only the new one, and a person has ONE AI session per project (the relay refuses a second),
// so two shells of one project would fight over it. Navigating the tab we are in comes back to exactly one shell,
// and the cell keeps everything the person had (it autosaves on the server).
//
// WHAT THIS DOES NOT DO (D-N3, the panel is not drivable by canvas code): it listens to NO `message` event and
// NO shell event (`maude:ai-send`, ask-AI bridges); the only things that can send a prompt are this store's own
// `send()` (the composer's button) and nothing else. A deletion or a held instruction file / cross-canvas write goes out only from
// `confirmHeld` (`confirmDelete`), which the card's confirm button alone calls, with a nonce the cell minted for the cell's own description of it.
//
// TESTS inject `fetch`, `WebSocket`, `location`, `history` and `storage`; nothing here reads a global at import.

import { useEffect, useSyncExternalStore } from 'react';
import {
  aiAuthorLabel,
  cloudChatLinks,
  DEFAULT_PROVIDER,
  endNoteFor,
  INITIAL_CHAT,
  NOTES,
  reduceFrame,
  startRefusalNote,
  takeTicketFromHash,
  withUserPrompt,
} from './cloud-chat-model.js';

const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PROMPTS_KEY = 'maude.cloud-chat.prompts.';
const MAX_PROMPT = 8000;

function sessionStore() {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function createCloudChatStore(deps = {}) {
  const env = () => ({
    fetch: deps.fetch ?? globalThis.fetch?.bind(globalThis),
    WebSocket: deps.WebSocket ?? globalThis.WebSocket,
    location: deps.location ?? globalThis.location,
    history: deps.history ?? globalThis.history,
    storage: deps.storage === undefined ? sessionStore() : deps.storage,
  });

  let state = INITIAL_CHAT;
  const subs = new Set();
  let ws = null;
  let ctx = { cloud: null, user: null };
  let booted = false;
  /** The control plane's ticket from the URL fragment, held until the person clicks Start (B-1). Never in state. */
  let pendingTicket = null;

  const emit = () => {
    for (const fn of [...subs]) fn();
  };
  const set = (next) => {
    // always a MERGE: an updater may return just the keys it changes
    state = { ...state, ...(typeof next === 'function' ? next(state) : next) };
    emit();
  };
  const label = () => aiAuthorLabel(ctx.user);

  // ── persistence of what the person typed (the sidecar replays only the AI's side)
  const promptsOf = (sid) => {
    try {
      const raw = env().storage?.getItem(PROMPTS_KEY + sid);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list)
        ? list
            .filter((p) => p && typeof p.text === 'string' && Number.isFinite(p.afterSeq))
            .slice(-200)
        : [];
    } catch {
      return [];
    }
  };
  const rememberPrompt = (sid, afterSeq, text) => {
    try {
      const list = [...promptsOf(sid), { afterSeq, text: text.slice(0, MAX_PROMPT) }];
      env().storage?.setItem(PROMPTS_KEY + sid, JSON.stringify(list.slice(-200)));
    } catch {
      /* private window / quota: the chat still works */
    }
  };
  const forgetPrompts = (sid) => {
    try {
      env().storage?.removeItem(PROMPTS_KEY + sid);
    } catch {
      /* nothing to forget */
    }
  };

  // ── the cell's own routes
  async function call(path, { method = 'GET', body } = {}) {
    const { fetch: f } = env();
    if (!f) return { ok: false, status: 0, body: null };
    try {
      const res = await f(path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { ok: res.ok, status: res.status, body: json };
    } catch {
      return { ok: false, status: 0, body: null };
    }
  }

  async function refreshStatus() {
    const r = await call('/_api/agent/status');
    const b = r.body;
    if (!r.ok || !b || typeof b.enabled !== 'boolean') {
      set({ statusFailed: true });
      return null;
    }
    const status = {
      enabled: b.enabled,
      canSummon: b.enabled && b.canSummon === true,
      // The cell's one fixed reason a person who could start the AI cannot (DDR-253 amendment).
      ...(b.blocked === 'link-guests' ? { blocked: 'link-guests' } : {}),
      session:
        b.session && typeof b.session.sessionId === 'string' && SID_RE.test(b.session.sessionId)
          ? {
              sessionId: b.session.sessionId,
              provider: typeof b.session.provider === 'string' ? b.session.provider : null,
            }
          : null,
    };
    set({ status, statusFailed: false });
    return status;
  }

  // ── the socket
  function send(frame) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function wsUrl(sid) {
    const loc = env().location;
    return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/_ws/agent?sid=${encodeURIComponent(sid)}`;
  }

  function onFrame(frame) {
    if (frame?.t === 'elicitation-request' && typeof frame.id === 'string') {
      // A form from the AI: the browser panel cannot draw it yet, so it is declined, out loud.
      send({ t: 'elicitation-response', id: frame.id, action: 'decline' });
      set((s) =>
        reduceFrame(
          reduceFrame(s, {
            t: 'error',
            message: 'The AI asked a question this panel cannot show yet, so it was skipped.',
          }),
          { t: 'elicitation-resolved', id: frame.id }
        )
      );
      return;
    }
    set((s) => reduceFrame(s, frame, { label: label() }));
    if (frame?.t === 'writeback' || frame?.t === 'hold') describePending();
  }

  function connect(sid, provider) {
    if (!SID_RE.test(String(sid))) return;
    const { WebSocket: WS } = env();
    if (!WS) return;
    if (ws) {
      const old = ws;
      ws = null;
      try {
        old.close(1000, 'replaced');
      } catch {
        /* closed */
      }
    }
    // The AI's side replays from `lastSeq`; what the person typed is placed among it from storage.
    const fresh = state.sessionId !== sid;
    set((s) => ({
      ...(fresh ? { ...INITIAL_CHAT, status: s.status, landed: s.landed } : s),
      sessionId: sid,
      provider: provider || s.provider,
      conn: 'connecting',
      end: null,
      startNote: null,
      pendingPrompts: fresh || s.items.length === 0 ? promptsOf(sid) : s.pendingPrompts,
    }));
    let sock;
    try {
      sock = new WS(wsUrl(sid));
    } catch {
      set({ conn: 'closed', end: endNoteFor(1011) });
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      set({ conn: 'open' });
      send({ t: 'attach', seq: state.lastSeq });
    };
    sock.onmessage = (ev) => {
      if (ws !== sock || typeof ev.data !== 'string') return;
      let frame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      onFrame(frame);
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      set({
        conn: 'closed',
        running: false,
        end: endNoteFor(ev?.code, ev?.reason),
        perms: [],
        elicits: [],
      });
      // the session may be gone (a stop, a revoked key); the next status tells the panel
      void refreshStatus();
    };
    sock.onerror = () => {
      /* onclose follows and says it */
    };
  }

  // ── start: the ticket from the control plane's hand-off
  async function startWithTicket({ ticket, provider }) {
    if (!ticket) {
      set({ startNote: startRefusalNote('bad-ticket'), conn: 'none' });
      return;
    }
    set({ conn: 'starting', startNote: null, end: null, provider });
    const r = await call('/_api/agent/start', { method: 'POST', body: { ticket, provider } });
    const b = r.body;
    if (r.ok && b?.ok === true && SID_RE.test(String(b.sessionId))) {
      void refreshStatus();
      connect(b.sessionId, typeof b.provider === 'string' ? b.provider : provider);
      return;
    }
    const reason = typeof b?.reason === 'string' ? b.reason : r.status === 0 ? 'offline' : '';
    if (reason === 'already-running' && SID_RE.test(String(b?.sessionId))) {
      connect(b.sessionId, provider);
      return;
    }
    set({
      conn: 'none',
      startNote: reason === 'offline' ? NOTES.unreachable : startRefusalNote(reason),
    });
    void refreshStatus();
  }

  // ── held things (a deletion, an instruction file, a cross-canvas write): the cell's words, then the
  // person's click, then a nonce. The body NAMES the action; the description is the cell's, never the AI's.
  const askBody = (h) => (h.kind === 'delete' ? { rel: h.rel } : { action: h.kind, rel: h.rel });
  function describePending() {
    for (const h of Object.values(state.held)) {
      if (h.step !== 'ask') continue;
      set((s) => ({ held: { ...s.held, [h.key]: { ...s.held[h.key], step: 'asking' } } }));
      void (async () => {
        const r = await call('/_api/agent/confirm', { method: 'POST', body: askBody(h) });
        const description = typeof r.body?.description === 'string' ? r.body.description : null;
        set((s) =>
          s.held[h.key]
            ? {
                held: {
                  ...s.held,
                  [h.key]: {
                    ...s.held[h.key],
                    step: r.ok && description ? 'ready' : 'failed',
                    description,
                  },
                },
              }
            : s
        );
      })();
    }
  }

  const api = {
    getState: () => state,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },

    /** The cell's `cfg.cloud` and who is signed in (for "<name>'s AI" and the control-plane links). */
    configure({ cloud, user }) {
      const changed = ctx.cloud !== (cloud ?? null) || ctx.user !== (user ?? null);
      ctx = { cloud: cloud ?? null, user: user ?? null };
      if (changed) emit();
    },

    /** Idempotent. Reads the hand-off from the fragment FIRST (and clears it), then asks the cell. */
    async boot() {
      if (booted) return;
      booted = true;
      const { location: loc, history: hist } = env();
      let handoff = null;
      try {
        handoff = takeTicketFromHash(loc?.hash ?? '');
        if (handoff) {
          set({ landed: true });
          // Out of the address bar before anything else runs: it is a credential for two minutes.
          hist?.replaceState?.(
            hist.state ?? null,
            '',
            `${loc.pathname}${loc.search}${handoff.rest}`
          );
        }
      } catch {
        /* a frozen history: the ticket is still used once below */
      }
      const status = await refreshStatus();
      if (!status?.enabled || !status.canSummon) return;
      if (handoff) {
        // B-1: NEVER start from the fragment. A link is not consent: a ticket someone else minted would
        // run this person's prompts on that person's provider account. The ticket waits (in memory only)
        // for the one click on the Start card, and the relay still checks it is this person's.
        if (!handoff.ticket) {
          set({ startNote: startRefusalNote('bad-ticket'), conn: 'none' });
          return;
        }
        pendingTicket = { ticket: handoff.ticket, provider: handoff.provider };
        set({ handoff: { provider: handoff.provider }, provider: handoff.provider });
        return;
      }
      if (status.session) connect(status.session.sessionId, status.session.provider);
    },

    /** The ONE click on the Start card that came back from the control plane: redeem the held ticket. */
    async startHandoff() {
      const held = pendingTicket;
      pendingTicket = null;
      set({ handoff: null });
      if (!held) return false;
      await startWithTicket(held);
      return true;
    },

    /** "Not now" on the hand-off card: the ticket is dropped, the plain Start card stays. */
    dismissHandoff() {
      pendingTicket = null;
      set({ handoff: null });
    },

    refreshStatus,

    /** The Start button: this tab goes to the control plane's page (top-level, never an iframe). */
    beginHandoff(provider = DEFAULT_PROVIDER) {
      const { location: loc } = env();
      const links = cloudChatLinks(ctx.cloud, loc);
      if (!links) {
        set({ startNote: NOTES.noLinks });
        return false;
      }
      loc.assign(links.startUrl(provider));
      return true;
    },

    links() {
      return cloudChatLinks(ctx.cloud, env().location);
    },

    /** A prompt from the composer. False when it cannot go (closed socket, a turn running, nothing typed). */
    sendPrompt(text) {
      const t = String(text ?? '').trim();
      if (!t || state.conn !== 'open' || state.running) return false;
      const sid = state.sessionId;
      const ok = send({ t: 'prompt', text: t.slice(0, MAX_PROMPT) });
      if (!ok) return false;
      if (sid) rememberPrompt(sid, state.lastSeq, t);
      set((s) => ({ ...withUserPrompt(s, t.slice(0, MAX_PROMPT)), running: true }));
      return true;
    },

    cancel() {
      send({ t: 'cancel' });
    },

    respondPermission(id, decision) {
      send({ t: 'permission-response', id, decision });
      set((s) => ({ perms: s.perms.filter((p) => p.id !== id) }));
    },

    /** End the session for good (the relay writes the AI's work back first). */
    async stop() {
      const sid = state.sessionId;
      await call('/_api/agent/stop', { method: 'POST', body: {} });
      if (ws) {
        const old = ws;
        ws = null;
        try {
          old.close(1000, 'stopped');
        } catch {
          /* closed */
        }
      }
      if (sid) forgetPrompts(sid);
      set((s) => ({
        conn: 'closed',
        running: false,
        perms: [],
        elicits: [],
        end: endNoteFor(4000, 'stopped'),
        status: s.status ? { ...s.status, session: null } : s.status,
      }));
    },

    /** After a drop: look again, and attach to the session if it still lives. */
    async reconnect() {
      const status = await refreshStatus();
      if (status?.session) connect(status.session.sessionId, status.session.provider);
      else set({ conn: 'closed', end: endNoteFor(4004) });
    },

    /** Leave the ended view for the Start card. */
    dismissEnd() {
      set({ ...INITIAL_CHAT, status: state.status, landed: state.landed });
    },

    /**
     * ONLY the confirm button of a held card calls this (Delete, Load it, Save it). `key` is the card's key:
     * a deletion's file, else `<kind>:<file>`. It echoes the cell's own description for a nonce, then sends
     * `apply-delete` or `apply-hold` with it — nothing else in this store can.
     */
    async confirmHeld(key) {
      const h = state.held[key];
      if (!h || h.step !== 'ready' || !h.description || state.conn !== 'open') return false;
      const fail = () =>
        set((s) => ({ held: { ...s.held, [key]: { ...s.held[key], step: 'failed' } } }));
      set((s) => ({ held: { ...s.held, [key]: { ...s.held[key], step: 'sending' } } }));
      const r = await call('/_api/agent/confirm', {
        method: 'POST',
        body: { ...askBody(h), description: h.description },
      });
      if (!r.ok || typeof r.body?.nonce !== 'string') {
        fail();
        return false;
      }
      const sent = send(
        h.kind === 'delete'
          ? { t: 'apply-delete', rel: h.rel, nonce: r.body.nonce }
          : { t: 'apply-hold', kind: h.kind, rel: h.rel, nonce: r.body.nonce }
      );
      if (!sent) fail();
      // a hold has no outcome row the card can follow: it settles at "sent" until the AI lists it again
      else if (h.kind !== 'delete')
        set((s) =>
          s.held[key]?.step === 'sending'
            ? { held: { ...s.held, [key]: { ...s.held[key], step: 'sent' } } }
            : s
        );
      return sent;
    },

    /** ONLY the Delete button of a held-deletion card calls this. */
    confirmDelete(rel) {
      return api.confirmHeld(rel);
    },

    /** Leave a held thing as it was: nothing is sent, the cell's nonce is never minted. */
    keepHeld(key) {
      set((s) =>
        s.held[key] ? { held: { ...s.held, [key]: { ...s.held[key], step: 'kept' } } } : s
      );
    },

    keepDelete(rel) {
      api.keepHeld(rel);
    },
  };
  return api;
}

/** The page's one store. */
export const cloudChat = createCloudChatStore();

export function useCloudChat(store = cloudChat) {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

/**
 * Mount once in the shell: in a Cloud tab (not the desktop app) hand the store the cell's `cfg.cloud` and let it
 * boot — read the Start hand-off from the fragment, ask the cell whether the AI is on, re-attach to a live session.
 */
export function useCloudChatBoot(cfg, store = cloudChat) {
  const cloud = cfg?.cloud ?? null;
  useEffect(() => {
    if (!cloud || (typeof window !== 'undefined' && window.__TAURI__)) return;
    store.configure({ cloud, user: cloud.user ?? null });
    void store.boot();
  }, [cloud, store]);
}

/** Is the browser AI on in this cell (the flag), whatever this person may do? */
export const cloudChatEnabled = (state) => state?.status?.enabled === true;
