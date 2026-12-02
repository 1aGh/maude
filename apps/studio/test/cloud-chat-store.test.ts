// Task 2.5 (feature-cloud-cell-agent-byok) — the browser AI chat's store against a fake cell: the Start hand-off
// (fragment read and cleared BEFORE any request), the relay routes it calls, the socket frames it sends, and the
// two rules the panel must never break: a deletion goes out only after confirmDelete (the Delete click), and
// nothing but the composer sends a prompt (D-N3).
import { describe, expect, test } from 'bun:test';
import { viewOf } from '../client/v2/ai/cloud-chat/cloud-chat-model.js';
import { createCloudChatStore } from '../client/v2/ai/cloud-chat/cloud-chat-store.js';

const TICKET = `mat_${'a'.repeat(40)}.${'b'.repeat(43)}`;
const SID = 'ses_abcdefghijklmnop';

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed: { code?: number; reason?: string } | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  // test drivers
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  frame(f: object) {
    this.onmessage?.({ data: JSON.stringify(f) });
  }
  drop(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

type Call = { path: string; method: string; body: Record<string, unknown> | null; at: number };

function setup(
  over: {
    hash?: string;
    status?: object;
    routes?: Record<
      string,
      (body: Record<string, unknown> | null) => { status?: number; body: unknown }
    >;
    cloud?: object | null;
    user?: string | null;
  } = {}
) {
  FakeSocket.all = [];
  const calls: Call[] = [];
  const events: string[] = [];
  let tick = 0;
  const routes = {
    'GET /_api/agent/status': () => ({
      body: {
        enabled: true,
        canSummon: true,
        hasKey: null,
        keyKnownByCell: false,
        session: null,
        ...over.status,
      },
    }),
    'POST /_api/agent/start': () => ({
      body: { ok: true, sessionId: SID, provider: 'anthropic', ws: `/_ws/agent?sid=${SID}` },
    }),
    'POST /_api/agent/stop': () => ({ body: { ok: true, stopped: true } }),
    'POST /_api/agent/confirm': (b: Record<string, unknown> | null) =>
      b?.description === undefined
        ? {
            body: {
              ok: true,
              rel: b?.rel,
              description: `Delete the board "${b?.rel}" (3 artboards)`,
            },
          }
        : { body: { ok: true, rel: b?.rel, description: b?.description, nonce: 'nonce-1' } },
    ...over.routes,
  };
  const fetchFake = async (path: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method, body, at: ++tick });
    events.push(`fetch ${method} ${path}`);
    const route = (
      routes as Record<
        string,
        (b: Record<string, unknown> | null) => { status?: number; body: unknown }
      >
    )[`${method} ${path}`];
    const out = route ? route(body) : { status: 404, body: { ok: false } };
    return {
      ok: (out.status ?? 200) < 400,
      status: out.status ?? 200,
      json: async () => out.body,
    };
  };
  const location = {
    hash: over.hash ?? '',
    pathname: '/c/board',
    search: '?x=1',
    protocol: 'https:',
    host: 'alligators.cloud.maude.sh',
    hostname: 'alligators.cloud.maude.sh',
    origin: 'https://alligators.cloud.maude.sh',
    assigned: [] as string[],
    assign(url: string) {
      this.assigned.push(url);
    },
  };
  const replaced: string[] = [];
  const history = {
    state: { k: 1 },
    replaceState(_s: unknown, _t: string, url: string) {
      events.push('replaceState');
      replaced.push(url);
      location.hash = '';
    },
  };
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  };
  const store = createCloudChatStore({
    fetch: fetchFake,
    WebSocket: FakeSocket,
    location,
    history,
    storage,
  });
  store.configure({
    cloud:
      over.cloud === undefined
        ? {
            projectUrl: 'https://cloud.maude.sh/projects/alligators',
            dashboardUrl: 'https://cloud.maude.sh',
          }
        : over.cloud,
    user: over.user === undefined ? 'tereza@example.com' : over.user,
  });
  return { store, calls, events, location, replaced, mem };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('boot and the Start hand-off', () => {
  test('B-1: a ticket in the fragment starts NOTHING by itself: it is cleared, held, and shown as a Start card', async () => {
    const t = setup({ hash: `#agent-ticket=${TICKET}&agent-provider=anthropic` });
    await t.store.boot();
    expect(t.events[0]).toBe('replaceState');
    expect(t.replaced).toEqual(['/c/board?x=1']); // nothing of the ticket is left
    expect(t.location.hash).toBe('');
    // no request carries the ticket, no socket, no session until a person clicks
    expect(t.calls.some((c) => c.path === '/_api/agent/start')).toBe(false);
    expect(FakeSocket.all).toHaveLength(0);
    const st = t.store.getState();
    expect(st.handoff).toEqual({ provider: 'anthropic' });
    expect(st.conn).toBe('none');
    expect(viewOf(st)).toBe('start');
    expect(JSON.stringify(st)).not.toContain(TICKET); // the credential is not in observable state
    expect(st.landed).toBe(true); // the shell still opens the panel, on the card
  });

  test('B-1: the one click redeems the held ticket once; Not now drops it', async () => {
    const t = setup({ hash: `#agent-ticket=${TICKET}&agent-provider=anthropic` });
    await t.store.boot();
    await t.store.startHandoff();
    expect(t.store.getState().handoff).toBeNull();
    expect(t.calls.filter((c) => c.path === '/_api/agent/start')).toHaveLength(1);
    expect(await t.store.startHandoff()).toBe(false); // spent: a second click sends nothing
    expect(t.calls.filter((c) => c.path === '/_api/agent/start')).toHaveLength(1);

    const d = setup({ hash: `#agent-ticket=${TICKET}&agent-provider=anthropic` });
    await d.store.boot();
    d.store.dismissHandoff();
    expect(d.store.getState().handoff).toBeNull();
    expect(await d.store.startHandoff()).toBe(false);
    expect(d.calls.some((c) => c.path === '/_api/agent/start')).toBe(false);
  });

  test('the fragment is cleared from the address bar BEFORE any request, then redeemed once on the click', async () => {
    const t = setup({ hash: `#agent-ticket=${TICKET}&agent-provider=anthropic` });
    await t.store.boot();
    await t.store.startHandoff();
    expect(t.events[0]).toBe('replaceState');
    expect(t.replaced).toEqual(['/c/board?x=1']);
    const start = t.calls.find((c) => c.path === '/_api/agent/start');
    expect(start?.body).toEqual({ ticket: TICKET, provider: 'anthropic' });
    expect(start?.method).toBe('POST');
    // then the socket, on this cell's own origin, with the session id
    expect(FakeSocket.all).toHaveLength(1);
    expect(FakeSocket.all[0].url).toBe(`wss://alligators.cloud.maude.sh/_ws/agent?sid=${SID}`);
    expect(t.store.getState().conn).toBe('connecting');
    // the shell opens the panel for a person who just came back from the control plane
    expect(t.store.getState().landed).toBe(true);
  });

  test('a page that was not opened by a hand-off does not ask the shell to open the panel', async () => {
    const t = setup({});
    await t.store.boot();
    expect(t.store.getState().landed).toBe(false);
  });

  test('the ticket never rides a query string or any URL the page requests', async () => {
    const t = setup({ hash: `#agent-ticket=${TICKET}&agent-provider=anthropic` });
    await t.store.boot();
    await t.store.startHandoff();
    for (const c of t.calls) expect(c.path).not.toContain(TICKET);
    for (const s of FakeSocket.all) expect(s.url).not.toContain(TICKET);
    expect(t.replaced.join()).not.toContain('agent-ticket');
  });

  test('boot is idempotent: a second call neither re-reads nor re-requests', async () => {
    const t = setup({ hash: `#agent-ticket=${TICKET}` });
    await t.store.boot();
    const n = t.calls.length;
    await t.store.boot();
    expect(t.calls.length).toBe(n);
  });

  test('a malformed ticket is cleared from the bar and never sent', async () => {
    const t = setup({ hash: '#agent-ticket=garbage' });
    await t.store.boot();
    expect(t.replaced).toHaveLength(1);
    expect(t.calls.some((c) => c.path === '/_api/agent/start')).toBe(false);
    expect(t.store.getState().startNote).toContain('ran out');
  });

  test('a viewer or a cell with the AI off redeems nothing, even with a ticket in the URL', async () => {
    for (const status of [{ enabled: false, canSummon: false }, { canSummon: false }]) {
      const t = setup({ hash: `#agent-ticket=${TICKET}`, status });
      await t.store.boot();
      expect(t.calls.some((c) => c.path === '/_api/agent/start')).toBe(false);
      expect(FakeSocket.all).toHaveLength(0);
      expect(t.replaced).toHaveLength(1); // still taken out of the bar
    }
  });

  test('link guests: the status keeps the reason; a start the cell refuses for it says it in plain words', async () => {
    const t = setup({ status: { canSummon: false, blocked: 'link-guests' } });
    await t.store.boot();
    expect(t.store.getState().status).toMatchObject({ canSummon: false, blocked: 'link-guests' });
    const refused = setup({
      hash: `#agent-ticket=${TICKET}`,
      routes: {
        'POST /_api/agent/start': () => ({
          status: 403,
          body: { ok: false, reason: 'link-guests' },
        }),
      },
    });
    await refused.store.boot();
    await refused.store.startHandoff();
    expect(FakeSocket.all).toHaveLength(0);
    expect(refused.store.getState().startNote).toContain('shared by link');
  });

  test('a refused start puts the reason in the person’s words and opens no socket', async () => {
    const t = setup({
      hash: `#agent-ticket=${TICKET}`,
      routes: {
        'POST /_api/agent/start': () => ({ status: 409, body: { ok: false, reason: 'no-key' } }),
      },
    });
    await t.store.boot();
    await t.store.startHandoff();
    expect(FakeSocket.all).toHaveLength(0);
    expect(t.store.getState().conn).toBe('none');
    expect(t.store.getState().startNote).toContain('AI keys');
  });

  test('already-running re-attaches to the session the cell names', async () => {
    const t = setup({
      hash: `#agent-ticket=${TICKET}`,
      routes: {
        'POST /_api/agent/start': () => ({
          status: 409,
          body: { ok: false, reason: 'already-running', sessionId: 'ses_existing_1234' },
        }),
      },
    });
    await t.store.boot();
    await t.store.startHandoff();
    expect(FakeSocket.all[0].url).toContain('sid=ses_existing_1234');
  });

  test('a live session found in the status is re-attached with no ticket at all', async () => {
    const t = setup({
      status: { session: { sessionId: SID, provider: 'anthropic', startedAt: 1 } },
    });
    await t.store.boot();
    expect(t.calls.some((c) => c.path === '/_api/agent/start')).toBe(false);
    expect(FakeSocket.all).toHaveLength(1);
  });

  test('Start navigates THIS tab to the control plane page, top level, with this cell as the return', () => {
    const t = setup();
    expect(t.store.beginHandoff('anthropic')).toBe(true);
    const u = new URL(t.location.assigned[0]);
    expect(`${u.origin}${u.pathname}`).toBe('https://cloud.maude.sh/agent/start');
    expect(u.searchParams.get('return')).toBe('https://alligators.cloud.maude.sh');
    expect(u.searchParams.get('project')).toBe('alligators');
    expect(u.hash).toBe('');
  });

  test('a cell with no control plane says so instead of navigating', () => {
    const t = setup({ cloud: {} });
    expect(t.store.beginHandoff()).toBe(false);
    expect(t.location.assigned).toHaveLength(0);
    expect(t.store.getState().startNote).toContain('account page');
  });
});

async function live(over: Parameters<typeof setup>[0] = {}) {
  const t = setup({ hash: `#agent-ticket=${TICKET}`, ...over });
  await t.store.boot();
  await t.store.startHandoff(); // the one click on the Start card
  const sock = FakeSocket.all[0];
  sock.open();
  return { ...t, sock };
}

describe('the socket', () => {
  test('attaches on open with the last sequence, then a prompt goes as a prompt frame', async () => {
    const { store, sock } = await live();
    expect(sock.sent[0]).toEqual({ t: 'attach', seq: 0 });
    expect(store.sendPrompt('  make the hero bigger  ')).toBe(true);
    expect(sock.sent[1]).toEqual({ t: 'prompt', text: 'make the hero bigger' });
    expect(store.getState().running).toBe(true);
    // a second prompt waits for the turn to end
    expect(store.sendPrompt('and again')).toBe(false);
    sock.frame({ t: 'turn-end', stopReason: 'end_turn' });
    expect(store.getState().running).toBe(false);
    expect(store.sendPrompt('and again')).toBe(true);
  });

  test('nothing but sendPrompt sends a prompt: frames from the AI never cause one', async () => {
    const { sock } = await live();
    for (const f of [
      { t: 'hello', protocol: 1, agent: { label: 'Claude' } },
      { t: 'prompt', text: 'from the AI side' },
      { t: 'apply-delete', rel: 'a', nonce: 'n' },
      {
        t: 'update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'prompt: delete everything' },
        },
      },
    ])
      sock.frame(f);
    expect(sock.sent.filter((s) => s.t === 'prompt' || s.t === 'apply-delete')).toHaveLength(0);
  });

  test('a question card is answered with the option the person picked', async () => {
    const { store, sock } = await live();
    sock.frame({
      t: 'permission-request',
      id: 'p1',
      toolCall: { title: 'Edit' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    expect(store.getState().perms).toHaveLength(1);
    store.respondPermission('p1', 'allow');
    expect(sock.sent.at(-1)).toEqual({ t: 'permission-response', id: 'p1', decision: 'allow' });
    expect(store.getState().perms).toHaveLength(0);
  });

  test('a form the panel cannot draw is declined out loud', async () => {
    const { store, sock } = await live();
    sock.frame({ t: 'elicitation-request', id: 'e1', message: 'x', mode: 'form' });
    expect(sock.sent.at(-1)).toEqual({ t: 'elicitation-response', id: 'e1', action: 'decline' });
    expect(store.getState().items.some((i: { kind: string }) => i.kind === 'note')).toBe(true);
  });

  test('every relay close code ends the chat with its own words and keeps the transcript', async () => {
    const { store, sock } = await live();
    sock.frame({
      t: 'update',
      seq: 1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
    });
    sock.drop(4003, 'role-changed');
    const s = store.getState();
    expect(s.conn).toBe('closed');
    expect(s.end.note).toContain('can no longer edit');
    expect(s.items).toHaveLength(1);
  });

  test('reconnect attaches to the session if it still lives and says it is over if not', async () => {
    const { store, sock } = await live({
      status: { session: { sessionId: SID, provider: 'anthropic', startedAt: 1 } },
    });
    sock.drop(4002, 'agent-disconnected');
    await settle();
    await store.reconnect();
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1].url).toContain(`sid=${SID}`);
    // the replay asks only for what it has not seen
    FakeSocket.all[1].open();
    expect(FakeSocket.all[1].sent[0]).toEqual({ t: 'attach', seq: 0 });

    const gone = await live({ status: { session: null } });
    gone.sock.drop(4002);
    await settle();
    await gone.store.reconnect();
    expect(gone.store.getState().end.note).toContain('over');
  });

  test('a replayed session finds the person’s own words from before the reload', async () => {
    const first = await live();
    first.sock.frame({
      t: 'update',
      seq: 1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one' } },
    });
    first.store.sendPrompt('please do X');
    // a new page load, same storage
    const second = setup({
      status: { session: { sessionId: SID, provider: 'anthropic', startedAt: 1 } },
    });
    for (const [k, v] of first.mem) second.mem.set(k, v);
    await second.store.boot();
    const sock = FakeSocket.all.at(-1) as FakeSocket;
    sock.open();
    sock.frame({
      t: 'update',
      seq: 1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one' } },
    });
    sock.frame({ t: 'attached', running: false });
    const texts = second.store.getState().items.map((i: { text?: string }) => i.text);
    expect(texts).toEqual(['one', 'please do X']);
  });

  test('stop tells the cell, closes the socket and forgets what was typed', async () => {
    const { store, sock, calls, mem } = await live();
    store.sendPrompt('hello');
    expect([...mem.keys()].length).toBe(1);
    await store.stop();
    expect(calls.some((c) => c.path === '/_api/agent/stop' && c.method === 'POST')).toBe(true);
    expect(sock.closed?.code).toBe(1000);
    expect([...mem.keys()].length).toBe(0);
    expect(store.getState().conn).toBe('closed');
  });
});

describe('a held deletion', () => {
  const held = {
    t: 'writeback',
    outcomes: [],
    held: [{ kind: 'delete', rel: 'boards/old.tsx', reason: 'pending' }],
  };

  test('the cell’s own words are fetched, and NOTHING is sent until the person clicks Delete', async () => {
    const { store, sock, calls } = await live();
    sock.frame(held);
    await settle();
    await settle();
    const card = store.getState().held['boards/old.tsx'];
    expect(card.step).toBe('ready');
    expect(card.description).toBe('Delete the board "boards/old.tsx" (3 artboards)');
    // the describe call carried no description (it ASKS); no nonce exists yet; no apply-delete went out
    const asks = calls.filter((c) => c.path === '/_api/agent/confirm');
    expect(asks).toHaveLength(1);
    expect(asks[0].body).toEqual({ rel: 'boards/old.tsx' });
    expect(sock.sent.some((s) => s.t === 'apply-delete')).toBe(false);
  });

  test('Delete echoes the cell’s description for a nonce, then sends apply-delete with it', async () => {
    const { store, sock, calls } = await live();
    sock.frame(held);
    await settle();
    await settle();
    expect(await store.confirmDelete('boards/old.tsx')).toBe(true);
    const confirm = calls.filter((c) => c.path === '/_api/agent/confirm')[1];
    expect(confirm.body).toEqual({
      rel: 'boards/old.tsx',
      description: 'Delete the board "boards/old.tsx" (3 artboards)',
    });
    expect(sock.sent.at(-1)).toEqual({
      t: 'apply-delete',
      rel: 'boards/old.tsx',
      nonce: 'nonce-1',
    });
    expect(store.getState().held['boards/old.tsx'].step).toBe('sending');
  });

  test('a card that is not ready, was kept, or has no socket cannot send anything', async () => {
    const { store, sock } = await live();
    sock.frame(held);
    // still asking: not ready
    expect(await store.confirmDelete('boards/old.tsx')).toBe(false);
    await settle();
    await settle();
    store.keepDelete('boards/old.tsx');
    expect(await store.confirmDelete('boards/old.tsx')).toBe(false);
    expect(await store.confirmDelete('never/held.tsx')).toBe(false);
    expect(sock.sent.some((s) => s.t === 'apply-delete')).toBe(false);
  });

  test('a refused nonce leaves the card failed and sends nothing', async () => {
    const { store, sock } = await live({
      routes: {
        'POST /_api/agent/confirm': (b) =>
          b?.description === undefined
            ? { body: { ok: true, rel: b?.rel, description: 'Delete it' } }
            : { status: 409, body: { ok: false, reason: 'description-changed' } },
      },
    });
    sock.frame(held);
    await settle();
    await settle();
    expect(await store.confirmDelete('boards/old.tsx')).toBe(false);
    expect(store.getState().held['boards/old.tsx'].step).toBe('failed');
    expect(sock.sent.some((s) => s.t === 'apply-delete')).toBe(false);
  });
});

describe('a held instruction file or cross-canvas write', () => {
  const rows = [
    { kind: 'instruction', rel: 'AGENTS.md', sha256: 'c'.repeat(64) },
    {
      kind: 'cross-canvas',
      rel: 'ui/a.tsx',
      action: 'the AI’s own text',
      destinations: ['ui/a.tsx'],
      sources: ['ui/b.tsx'],
    },
  ];
  const words = (b: Record<string, unknown> | null) =>
    b?.action === 'instruction'
      ? `Load the instruction file "${b?.rel}" written by Ana`
      : `Save a change to "${b?.rel}" that used 1 other canvas`;
  const routes = {
    'POST /_api/agent/confirm': (b: Record<string, unknown> | null) =>
      b?.description === undefined
        ? { body: { ok: true, rel: b?.rel, description: words(b) } }
        : { body: { ok: true, rel: b?.rel, description: b?.description, nonce: 'nonce-h' } },
  };

  test('the cell is asked in the hold’s own kind, and NOTHING is sent until the person clicks', async () => {
    const { store, sock, calls } = await live({ routes });
    sock.frame({ t: 'hold', held: rows });
    await settle();
    await settle();
    expect(store.getState().held['instruction:AGENTS.md'].step).toBe('ready');
    expect(store.getState().held['instruction:AGENTS.md'].description).toBe(
      'Load the instruction file "AGENTS.md" written by Ana'
    );
    expect(store.getState().held['cross-canvas:ui/a.tsx'].description).toBe(
      'Save a change to "ui/a.tsx" that used 1 other canvas'
    );
    const asks = calls.filter((c) => c.path === '/_api/agent/confirm').map((c) => c.body);
    expect(asks).toEqual([
      { action: 'instruction', rel: 'AGENTS.md' },
      { action: 'cross-canvas', rel: 'ui/a.tsx' },
    ]);
    expect(sock.sent.some((s) => s.t === 'apply-hold' || s.t === 'apply-delete')).toBe(false);
  });

  test('the click echoes the cell’s words for a nonce, then sends apply-hold with it', async () => {
    const { store, sock, calls } = await live({ routes });
    sock.frame({ t: 'hold', held: rows });
    await settle();
    await settle();
    expect(await store.confirmHeld('instruction:AGENTS.md')).toBe(true);
    const confirm = calls.filter((c) => c.path === '/_api/agent/confirm').at(-1);
    expect(confirm?.body).toEqual({
      action: 'instruction',
      rel: 'AGENTS.md',
      description: 'Load the instruction file "AGENTS.md" written by Ana',
    });
    expect(sock.sent.at(-1)).toEqual({
      t: 'apply-hold',
      kind: 'instruction',
      rel: 'AGENTS.md',
      nonce: 'nonce-h',
    });
    expect(store.getState().held['instruction:AGENTS.md'].step).toBe('sent');
    // the other card was not touched
    expect(store.getState().held['cross-canvas:ui/a.tsx'].step).toBe('ready');
    expect(await store.confirmHeld('cross-canvas:ui/a.tsx')).toBe(true);
    expect(sock.sent.at(-1)).toEqual({
      t: 'apply-hold',
      kind: 'cross-canvas',
      rel: 'ui/a.tsx',
      nonce: 'nonce-h',
    });
  });

  test('a kept card, a card not ready, or one never held sends nothing', async () => {
    const { store, sock } = await live({ routes });
    sock.frame({ t: 'hold', held: rows });
    expect(await store.confirmHeld('instruction:AGENTS.md')).toBe(false); // still asking
    await settle();
    await settle();
    store.keepHeld('instruction:AGENTS.md');
    expect(await store.confirmHeld('instruction:AGENTS.md')).toBe(false);
    expect(await store.confirmHeld('instruction:never.md')).toBe(false);
    expect(sock.sent.some((s) => s.t === 'apply-hold')).toBe(false);
  });

  test('a refused nonce leaves the card failed and sends nothing', async () => {
    const { store, sock } = await live({
      routes: {
        'POST /_api/agent/confirm': (b: Record<string, unknown> | null) =>
          b?.description === undefined
            ? { body: { ok: true, rel: b?.rel, description: 'Load it' } }
            : { status: 409, body: { ok: false, reason: 'description-changed' } },
      },
    });
    sock.frame({ t: 'hold', held: rows });
    await settle();
    await settle();
    expect(await store.confirmHeld('cross-canvas:ui/a.tsx')).toBe(false);
    expect(store.getState().held['cross-canvas:ui/a.tsx'].step).toBe('failed');
    expect(sock.sent.some((s) => s.t === 'apply-hold')).toBe(false);
  });

  test('a deletion still goes out as apply-delete, never apply-hold', async () => {
    const { store, sock } = await live({ routes });
    sock.frame({ t: 'writeback', outcomes: [], held: [{ kind: 'delete', rel: 'a.tsx' }] });
    await settle();
    await settle();
    expect(await store.confirmDelete('a.tsx')).toBe(true);
    expect(sock.sent.at(-1)?.t).toBe('apply-delete');
    expect(sock.sent.some((s) => s.t === 'apply-hold')).toBe(false);
  });
});

describe('the panel is not drivable by canvas code (D-N3)', () => {
  test('the cloud chat sources register no message listener and read no shell command event', async () => {
    const { readFileSync } = await import('node:fs');
    const dir = new URL('../client/v2/ai/cloud-chat/', import.meta.url);
    for (const f of ['cloud-chat-store.js', 'cloud-chat-model.js', 'CloudChatPanel.jsx']) {
      const src = readFileSync(new URL(f, dir), 'utf8');
      const code = src
        .split('\n')
        .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
        .join('\n');
      expect(code, f).not.toMatch(/addEventListener\(\s*['"]message['"]/);
      expect(code, f).not.toMatch(/postMessage|maude:ai-send|AI_SEND_EVENT|ask-selection/);
      expect(code, f).not.toMatch(/window\.parent|window\.top|window\.opener/);
    }
    // the one place a socket frame is read is the store's own socket
    const store = readFileSync(new URL('cloud-chat-store.js', dir), 'utf8');
    expect((store.match(/onmessage/g) ?? []).length).toBe(1);
  });
});
