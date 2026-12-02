// The cell's agent relay (cloud-cell agent, Task 2.4): role checks, the cell-mode Origin gate, own-session
// attach, the per-frame role re-check, the destructive-write nonce, the audit trail, the flag.
//
// Real sockets: a fake sidecar host (the `apps/agent` contract: /sessions/start, /token, /stop, and a
// WebSocket at /sessions/:id/acp that wants `x-maude-relay`), the real relay over a fake authority (the hub's
// answers, in memory), and a Bun.serve in front of it standing in for server.ts's `/_ws/agent` branch.
import { afterEach, describe, expect, test } from 'bun:test';
import type { Server, ServerWebSocket } from 'bun';
// The gate the cloud agent's Worker runs: its rewrite of a provider's error is what the sidecar sees.
// @ts-expect-error plain .mjs with no declaration file
import { gate } from '../../agent/egress-gate.mjs';
import type { AgentAuthority } from '../agent-relay/authority.ts';
import { createAgentRelay, decodeTicket, withAgentSockets } from '../agent-relay/relay.ts';
import { createAgentRelayRoutes } from '../routes/agent-relay.ts';

const ORIGIN = 'https://cell.example.test';
const CELL_ENV: NodeJS.ProcessEnv = { MAUDE_WORKSPACE_MODE: '1', HUB_PUBLIC_URL: ORIGIN };

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
// `e` is the account e-mail the control plane signs into the ticket (B-1); the default is the harness's
// signed-in person, so a test that does not care about the binding still starts.
const ticketFor = (
  sid: string,
  provider = 'anthropic',
  x = Date.now() + 120_000,
  e: string | null = 'ada@example.com'
) =>
  `mat_${b64({ j: 't1', a: 'acct', ...(e === null ? {} : { e }), p: 'proj', r: provider, s: sid, x })}.${'A'.repeat(43)}`;

const ADA = 'ada@example.com';
const BOB = 'bob@example.com';
const SID_A = 'ses-adaaaaaa';

// ------------------------------------------------------------------ fakes

interface Rig {
  roles: Map<string, string | null>;
  revoked: string[];
  minted: Array<{ sid: string; subject: string }>;
  mintRefusal: string | null;
  /** DDR-253 amendment: set to 'link-guests' and the hub says the project has a canvas-only audience. */
  blocked: string | null;
  /** S2 run-2 R-B2 — every turn boundary the relay told the cell about, in order. */
  turns: Array<{ sid: string; subject: string; phase: string }>;
  turnRefusal: string | null;
  audits: Array<{ kind: string; sid: string; subject: string; detail?: string }>;
  authority: AgentAuthority;
}
function fakeAuthority(): Rig {
  const rig: Rig = {
    roles: new Map([
      [ADA, 'member'],
      [BOB, 'member'],
    ]),
    revoked: [],
    minted: [],
    mintRefusal: null,
    blocked: null,
    turns: [],
    turnRefusal: null,
    audits: [],
    authority: null as unknown as AgentAuthority,
  };
  const canSummon = (r: string | null | undefined) => r === 'member' || r === 'owner';
  let n = 0;
  // Task 2.8 — the cell's words for a hold kind (a deletion is the default).
  const words = (h: { rel: string; kind?: string }) =>
    h.kind && h.kind !== 'delete' ? `${h.kind.toUpperCase()} ${h.rel}` : `DELETE file:${h.rel}`;
  const holdRefs: Array<Record<string, unknown>> = [];
  (rig as unknown as { holdRefs: typeof holdRefs }).holdRefs = holdRefs;
  rig.authority = {
    async role(subject) {
      const role = rig.roles.get(subject) ?? null;
      if (rig.blocked && canSummon(role)) return { role, canSummon: false, blocked: rig.blocked };
      return { role, canSummon: canSummon(role) };
    },
    async mint({ sid, subject }) {
      if (rig.mintRefusal) return { ok: false, reason: rig.mintRefusal };
      if (rig.blocked && canSummon(rig.roles.get(subject)))
        return { ok: false, reason: rig.blocked };
      if (!canSummon(rig.roles.get(subject))) return { ok: false, reason: 'role' };
      rig.minted.push({ sid, subject });
      return { ok: true, token: `mxa1.fake-${sid}-${rig.minted.length}` };
    },
    async revoke(sid) {
      rig.revoked.push(sid);
    },
    async describe(ref) {
      return { ok: true, description: words(ref) };
    },
    async confirm({ description, ...ref }) {
      holdRefs.push(ref);
      if (description !== words(ref)) return { ok: false, reason: 'description-changed' };
      n += 1;
      return { ok: true, nonce: `mxc1.nonce-${n}`, description };
    },
    async turn({ sid, subject, phase }) {
      if (rig.turnRefusal) return { ok: false, reason: rig.turnRefusal };
      rig.turns.push({ sid, subject, phase });
      return { ok: true };
    },
    async audit(e) {
      rig.audits.push(e);
    },
  };
  return rig;
}

interface Sidecar {
  base: string;
  starts: Array<Record<string, unknown>>;
  tokens: Array<{ sid: string; body: Record<string, unknown> }>;
  stops: string[];
  relayHeaders: Array<string | null>;
  received: string[];
  startReply: { status: number; body: unknown };
  /** push a frame to the (one) connected relay socket */
  push(frame: unknown): void;
  /** close the (one) connected relay socket from the sidecar's side, with a close reason */
  closeLive(code: number, reason: string): void;
  connected(): boolean;
  close(): void;
}
function fakeSidecar(): Sidecar {
  let live: ServerWebSocket<unknown> | null = null;
  const sc: Sidecar = {
    base: '',
    starts: [],
    tokens: [],
    stops: [],
    relayHeaders: [],
    received: [],
    startReply: { status: 200, body: { ok: true } },
    push: (f) => live?.send(typeof f === 'string' ? f : JSON.stringify(f)),
    closeLive: (code, reason) => live?.close(code, reason),
    connected: () => live !== null,
    close: () => server.stop(true),
  };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname === '/sessions/start') {
        sc.starts.push((await req.json()) as Record<string, unknown>);
        return Response.json(sc.startReply.body, { status: sc.startReply.status });
      }
      const m = /^\/sessions\/([^/]+)\/(token|stop|acp)$/.exec(url.pathname);
      if (m && req.method === 'POST' && m[2] === 'token') {
        sc.tokens.push({
          sid: m[1] as string,
          body: (await req.json()) as Record<string, unknown>,
        });
        return Response.json({ ok: true });
      }
      if (m && req.method === 'POST' && m[2] === 'stop') {
        sc.stops.push(m[1] as string);
        return Response.json({ ok: true });
      }
      if (m && req.method === 'GET' && m[2] === 'acp') {
        const secret = req.headers.get('x-maude-relay');
        sc.relayHeaders.push(secret);
        if (!secret) return new Response('unauthorized', { status: 401 });
        if (srv.upgrade(req, { data: {} })) return undefined;
      }
      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        live = ws;
      },
      message(_ws, raw) {
        sc.received.push(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
      },
      close(ws) {
        if (live === ws) live = null;
      },
    },
  });
  sc.base = `http://127.0.0.1:${server.port}`;
  return sc;
}

interface Harness {
  rig: Rig;
  sidecar: Sidecar;
  relay: ReturnType<typeof createAgentRelay>;
  front: Server<unknown>;
  http: string;
  ws: string;
  post(path: string, body: unknown, who?: Who | null, origin?: string | null): Promise<Response>;
  get(path: string, who?: Who | null): Promise<Response>;
  start(who?: Who, sid?: string, provider?: string): Promise<Response>;
  connect(sid: string, who?: Who, origin?: string | null): Promise<Client>;
  cleanup(): Promise<void>;
}
interface Who {
  user: string;
  role: string;
}
const ADA_MEMBER: Who = { user: ADA, role: 'member' };
const BOB_MEMBER: Who = { user: BOB, role: 'member' };

interface Client {
  ws: WebSocket;
  frames: string[];
  closed: Promise<{ code: number; reason: string }>;
  open: Promise<void>;
  send(frame: unknown): void;
  waitFor(pred: (f: string) => boolean, ms?: number): Promise<string>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length) await harnesses.pop()?.cleanup();
});

function harness(
  opts: {
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
    refreshMs?: number;
    maxBrowserFrameBytes?: number;
    maxSidecarFrameBytes?: number;
    startBurst?: number;
    syncWaitMs?: number;
  } = {}
): Harness {
  const rig = fakeAuthority();
  const sidecar = fakeSidecar();
  const env = opts.env ?? CELL_ENV;
  const relay = createAgentRelay({
    enabled: () => opts.enabled ?? true,
    authority: rig.authority,
    env,
    agentBase: sidecar.base,
    refreshMs: opts.refreshMs ?? 600_000,
    maxBrowserFrameBytes: opts.maxBrowserFrameBytes,
    maxSidecarFrameBytes: opts.maxSidecarFrameBytes,
    startBurst: opts.startBurst,
    syncWaitMs: opts.syncWaitMs ?? 0,
  });
  const specs = createAgentRelayRoutes({ relay });
  const front = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/_ws/agent') return relay.upgrade(req, srv as Server<unknown>);
      const spec = specs.find((s) => s.method === req.method && s.path === url.pathname);
      return spec ? spec.handle(req, {}) : new Response('not found', { status: 404 });
    },
    websocket: withAgentSockets({ message() {} }, relay.websocket) as never,
  });
  const http = `http://127.0.0.1:${front.port}`;
  const ws = `ws://127.0.0.1:${front.port}`;
  const headersFor = (who: Who | null | undefined, origin: string | null | undefined) => {
    const h: Record<string, string> = { 'content-type': 'application/json' };
    if (who) {
      h['x-maude-user'] = who.user;
      h['x-maude-role'] = who.role;
    }
    if (origin !== null) h.origin = origin ?? ORIGIN;
    return h;
  };
  const h: Harness = {
    rig,
    sidecar,
    relay,
    front,
    http,
    ws,
    post: (path, body, who = ADA_MEMBER, origin) =>
      fetch(`${http}${path}`, {
        method: 'POST',
        headers: headersFor(who, origin),
        body: JSON.stringify(body),
      }),
    get: (path, who = ADA_MEMBER) => fetch(`${http}${path}`, { headers: headersFor(who, null) }),
    start: (who = ADA_MEMBER, sid = SID_A, provider = 'anthropic') =>
      h.post(
        '/_api/agent/start',
        { ticket: ticketFor(sid, provider, undefined, who.user), provider },
        who
      ),
    async connect(sid, who = ADA_MEMBER, origin) {
      const frames: string[] = [];
      const socket = new WebSocket(`${ws}/_ws/agent?sid=${sid}`, {
        headers: headersFor(who, origin),
      } as never);
      const waiters: Array<{ pred: (f: string) => boolean; done: (f: string) => void }> = [];
      socket.onmessage = (ev) => {
        const f = String(ev.data);
        frames.push(f);
        for (const w of [...waiters]) if (w.pred(f)) w.done(f);
      };
      const open = new Promise<void>((res, rej) => {
        socket.onopen = () => res();
        socket.onerror = () => rej(new Error('socket error'));
      });
      open.catch(() => {});
      const closed = new Promise<{ code: number; reason: string }>((res) => {
        socket.onclose = (ev) => res({ code: ev.code, reason: ev.reason });
      });
      return {
        ws: socket,
        frames,
        closed,
        open,
        send: (f) => socket.send(typeof f === 'string' ? f : JSON.stringify(f)),
        waitFor: (pred, ms = 3000) =>
          new Promise<string>((res, rej) => {
            const hit = frames.find(pred);
            if (hit) return res(hit);
            const t = setTimeout(
              () => rej(new Error(`timed out waiting for a frame; got ${frames.join(' | ')}`)),
              ms
            );
            waiters.push({
              pred,
              done: (f) => {
                clearTimeout(t);
                res(f);
              },
            });
          }),
      };
    },
    async cleanup() {
      await relay.stopAll('test-over').catch(() => {});
      front.stop(true);
      sidecar.close();
    },
  };
  harnesses.push(h);
  return h;
}

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await Bun.sleep(10);
  }
};

// ------------------------------------------------------------------- the flag

describe('agentsEnabled (default off)', () => {
  test('status says enabled:false and every other route refuses', async () => {
    const h = harness({ enabled: false });
    expect(await (await h.get('/_api/agent/status')).json()).toEqual({
      enabled: false,
      canSummon: false,
    });
    for (const path of ['/_api/agent/start', '/_api/agent/stop', '/_api/agent/confirm']) {
      const res = await h.post(path, { ticket: ticketFor(SID_A), provider: 'anthropic' });
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe('agents-disabled');
    }
    expect(h.sidecar.starts).toHaveLength(0);
    // the socket does not exist either
    const res = await fetch(`${h.http}/_ws/agent?sid=${SID_A}`, {
      headers: { 'x-maude-user': ADA, 'x-maude-role': 'member', origin: ORIGIN },
    });
    expect(res.status).toBe(404);
  });

  test('an unconfigured authority (no hub hop) counts as off', async () => {
    const relay = createAgentRelay({ enabled: () => true, authority: null, env: CELL_ENV });
    const res = await relay.routes.status(new Request('http://x/_api/agent/status'));
    expect(await res.json()).toEqual({ enabled: false, canSummon: false });
  });
});

// ---------------------------------------------------------- status + who may start

describe('role checks', () => {
  test('status: a viewer sees the panel is off to them; a member and an owner can summon', async () => {
    const h = harness();
    const say = async (who: Who) =>
      (await (await h.get('/_api/agent/status', who)).json()) as Record<string, unknown>;
    expect((await say({ user: 'v@x.com', role: 'viewer' })).canSummon).toBe(false);
    expect((await say({ user: 'o@x.com', role: 'observer' })).canSummon).toBe(false);
    const member = await say(ADA_MEMBER);
    expect(member.canSummon).toBe(true);
    expect(member.enabled).toBe(true);
    // the cell cannot know about a key; it says so rather than guessing
    expect(member.hasKey).toBeNull();
    expect(member.keyKnownByCell).toBe(false);
    expect((await say({ user: 'o@x.com', role: 'owner' })).canSummon).toBe(true);
  });

  test('a viewer and an observer are refused at start, and the agent host is never called', async () => {
    const h = harness();
    for (const role of ['viewer', 'observer']) {
      const res = await h.start({ user: 'v@x.com', role });
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe('role');
    }
    expect(h.sidecar.starts).toHaveLength(0);
    expect(h.rig.minted).toHaveLength(0);
    // the proxy's claim alone refuses too, even for a person the hub would still call a member
    expect((await h.start({ user: ADA, role: 'viewer' })).status).toBe(403);
    expect(h.sidecar.starts).toHaveLength(0);
  });

  test('no vouched identity at all is a 401 (a cell only; nobody is vouched on a desktop)', async () => {
    const h = harness();
    expect((await h.post('/_api/agent/start', {}, null)).status).toBe(401);
    const desktop = harness({ env: {} });
    expect((await desktop.start()).status).toBe(401);
  });

  test('the hub can say no even when the proxy claim says member (a stale claim)', async () => {
    const h = harness();
    h.rig.roles.set(ADA, 'viewer');
    const res = await h.start();
    expect(res.status).toBe(403);
    expect(h.sidecar.starts).toHaveLength(0);
  });

  test('an owner starts a session (capped at member by the token, not here)', async () => {
    const h = harness();
    h.rig.roles.set(ADA, 'owner');
    expect((await h.start({ user: ADA, role: 'owner' })).status).toBe(200);
  });
});

// ------------------------------------------------------------------- the start

describe('start', () => {
  test('hands the ticket, session id, provider and a freshly minted token to the agent host', async () => {
    const h = harness();
    const ticket = ticketFor(SID_A);
    const res = await h.post('/_api/agent/start', { ticket, provider: 'anthropic' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      sessionId: SID_A,
      provider: 'anthropic',
      ws: `/_ws/agent?sid=${SID_A}`,
    });
    expect(h.sidecar.starts).toEqual([
      { ticket, sessionId: SID_A, provider: 'anthropic', agentToken: `mxa1.fake-${SID_A}-1` },
    ]);
    expect(h.rig.audits.map((a) => a.kind)).toEqual(['agent-start']);
    expect(h.rig.audits[0]).toMatchObject({ sid: SID_A, subject: ADA, detail: 'anthropic' });
    // status now shows the caller's own live session, so a reload can re-attach
    const status = await (await h.get('/_api/agent/status')).json();
    expect(status.session).toMatchObject({ sessionId: SID_A, provider: 'anthropic' });
    // …and only theirs
    expect((await (await h.get('/_api/agent/status', BOB_MEMBER)).json()).session).toBeNull();
  });

  test('B-1: a ticket minted for another person is refused, whoever hands it over', async () => {
    const h = harness();
    // Ada is signed in; the ticket is Bob's (e.g. a link Bob sent her). Same fixed shape as every refusal.
    const res = await h.post('/_api/agent/start', {
      ticket: ticketFor(SID_A, 'anthropic', Date.now() + 120_000, BOB),
      provider: 'anthropic',
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, reason: 'ticket-account' });
    // nothing was minted, started, registered or audited as a start
    expect(h.rig.minted).toEqual([]);
    expect(h.sidecar.starts).toEqual([]);
    expect(h.rig.audits.map((a) => a.kind)).not.toContain('agent-start');
    expect(
      ((await (await h.get('/_api/agent/status')).json()) as { session: unknown }).session
    ).toBeNull();
    // a ticket that names nobody is not a ticket for her either (fail closed)
    const none = await h.post('/_api/agent/start', {
      ticket: ticketFor(SID_A, 'anthropic', Date.now() + 120_000, null),
      provider: 'anthropic',
    });
    expect(none.status).toBe(403);
    expect((await none.json()).reason).toBe('ticket-account');
    // …while the right person (any letter case) still starts
    const ok = await h.post('/_api/agent/start', {
      ticket: ticketFor(SID_A, 'anthropic', Date.now() + 120_000, 'Ada@Example.com'),
      provider: 'anthropic',
    });
    expect(ok.status).toBe(200);
  });

  test('the ticket and the provider must agree, and the ticket must look like one and be live', async () => {
    const h = harness();
    const bad: Array<[unknown, string]> = [
      [{ ticket: 'nope', provider: 'anthropic' }, 'bad-ticket'],
      [
        { ticket: ticketFor(SID_A, 'anthropic', Date.now() - 1), provider: 'anthropic' },
        'bad-ticket',
      ],
      [{ ticket: ticketFor('x', 'anthropic'), provider: 'anthropic' }, 'bad-ticket'],
      [{ ticket: ticketFor(SID_A, 'openai'), provider: 'anthropic' }, 'ticket-provider'],
      [{ ticket: ticketFor(SID_A), provider: 'Not A Provider' }, 'bad-provider'],
      [{ provider: 'anthropic' }, 'bad-ticket'],
    ];
    for (const [body, reason] of bad) {
      const res = await h.post('/_api/agent/start', body);
      expect(res.status).toBe(400);
      expect((await res.json()).reason).toBe(reason);
    }
    expect(h.sidecar.starts).toHaveLength(0);
  });

  test('a second start by the same person, or on a taken session id, is refused', async () => {
    const h = harness();
    expect((await h.start(ADA_MEMBER, SID_A)).status).toBe(200);
    const again = await h.start(ADA_MEMBER, 'ses-other-one');
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ reason: 'already-running', sessionId: SID_A });
    // bob presents ada's session id: it is hers, not his
    const taken = await h.start(BOB_MEMBER, SID_A);
    expect(taken.status).toBe(409);
    expect((await taken.json()).reason).toBe('session-id-taken');
    expect(h.sidecar.starts).toHaveLength(1);
  });

  test('repeated starts are rate-limited per person', async () => {
    const h = harness({ startBurst: 2 });
    h.sidecar.startReply = { status: 409, body: { ok: false, reason: 'no-key' } };
    expect((await h.start(ADA_MEMBER, 'ses-aaaaaaa1')).status).toBe(409);
    expect((await h.start(ADA_MEMBER, 'ses-aaaaaaa2')).status).toBe(409);
    const third = await h.start(ADA_MEMBER, 'ses-aaaaaaa3');
    expect(third.status).toBe(429);
    expect(h.sidecar.starts).toHaveLength(2);
  });

  test('the agent host refusing a start leaves nothing behind and revokes the session', async () => {
    const h = harness();
    h.sidecar.startReply = { status: 409, body: { ok: false, reason: 'no-key' } };
    const res = await h.start();
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe('no-key');
    expect(h.rig.revoked).toEqual([SID_A]);
    expect(h.relay.sessions.size).toBe(0);
    expect(h.rig.audits.at(-1)).toMatchObject({ kind: 'agent-refused' });
    // the person may try again with a fresh ticket
    h.sidecar.startReply = { status: 200, body: { ok: true } };
    expect((await h.start(ADA_MEMBER, 'ses-second-try')).status).toBe(200);
  });

  test('a reason the agent host sends that is not a fixed code is never echoed', async () => {
    const h = harness();
    h.sidecar.startReply = {
      status: 500,
      body: { ok: false, reason: 'sk-ant-secret-key-material!' },
    };
    const res = await h.start();
    const text = await res.text();
    expect(text).not.toContain('sk-ant');
    expect(JSON.parse(text).reason).toBe('agent-unavailable');
  });

  test('the hub refusing to mint (a role that just changed) ends it before the agent host hears of it', async () => {
    const h = harness();
    h.rig.mintRefusal = 'role';
    const res = await h.start();
    expect(res.status).toBe(403);
    expect(h.sidecar.starts).toHaveLength(0);
  });
});

// ------------------------------------------- no cloud agent with a canvas-only audience (DDR-253 amendment)

describe('link guests: the AI is off while the project has a canvas-only audience', () => {
  test('start is refused `link-guests` (403) before the agent host hears of it', async () => {
    const h = harness();
    h.rig.blocked = 'link-guests';
    const res = await h.start();
    expect(res.status).toBe(403);
    expect((await res.json()) as { reason: string }).toMatchObject({ reason: 'link-guests' });
    expect(h.sidecar.starts).toHaveLength(0);
    expect(h.relay.sessions.size).toBe(0);
    expect(h.rig.audits.at(-1)).toMatchObject({
      kind: 'agent-refused',
      detail: 'start link-guests',
    });
  });

  test('status names the reason, so the panel can say it before anyone presses Start', async () => {
    const h = harness();
    expect(
      ((await (await h.get('/_api/agent/status')).json()) as { blocked?: string }).blocked
    ).toBeUndefined();
    h.rig.blocked = 'link-guests';
    const body = (await (await h.get('/_api/agent/status')).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ enabled: true, canSummon: false, blocked: 'link-guests' });
  });

  test('status does not offer the AI when the hub cannot say who may start it (D5-7)', async () => {
    const h = harness();
    const asked = await h.get('/_api/agent/status');
    expect(((await asked.json()) as { canSummon: boolean }).canSummon).toBe(true);
    h.rig.authority.role = async () => null; // the hub's role lookup failed
    const body = (await (await h.get('/_api/agent/status')).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ enabled: true, canSummon: false });
    expect(body.blocked).toBeUndefined();
  });

  test('a session that is running ends on the next frame once a guest appears, saying why', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    c.send({ t: 'prompt', text: 'first' });
    await until(() => h.sidecar.received.length === 1);
    h.rig.blocked = 'link-guests';
    c.send({ t: 'prompt', text: 'second' });
    const closed = await c.closed;
    expect(closed.code).toBe(4003);
    expect(closed.reason).toBe('link-guests');
    expect(h.sidecar.received).toHaveLength(1);
    expect(h.rig.revoked).toContain(SID_A);
    expect(h.sidecar.stops).toContain(SID_A);
    expect(h.rig.audits.at(-1)).toMatchObject({ kind: 'agent-stop', detail: 'link-guests' });
  });

  test('the token refresh ends it too, with the same reason', async () => {
    const h = harness({ refreshMs: 40 });
    await h.start();
    await until(() => h.sidecar.tokens.length >= 1);
    h.rig.blocked = 'link-guests';
    await until(() => h.relay.sessions.size === 0);
    expect(h.rig.audits.at(-1)).toMatchObject({ kind: 'agent-stop', detail: 'link-guests' });
  });

  test('the socket cannot be re-opened while a guest is in', async () => {
    const h = harness();
    await h.start();
    h.rig.blocked = 'link-guests';
    const res = await h.relay.upgrade(
      new Request(`http://cell/_ws/agent?sid=${SID_A}`, {
        headers: { 'x-maude-user': ADA, 'x-maude-role': 'member', origin: ORIGIN },
      }),
      { upgrade: () => true } as never
    );
    expect(res?.status).toBe(403);
  });
});

// ------------------------------------------------------- the cell-mode Origin gate

describe('Origin is checked in a cell (A-S5) — on the socket and on every POST', () => {
  test('POSTs: a missing, foreign or lookalike Origin is refused; the cell’s own passes', async () => {
    const h = harness();
    const body = { ticket: ticketFor(SID_A), provider: 'anthropic' };
    for (const origin of [
      null,
      'https://evil.example',
      'https://cell.example.test.evil.example',
      'null',
    ]) {
      const res = await h.post('/_api/agent/start', body, ADA_MEMBER, origin);
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe('cross-origin');
    }
    expect(h.sidecar.starts).toHaveLength(0);
    expect((await h.post('/_api/agent/start', body, ADA_MEMBER, ORIGIN)).status).toBe(200);
  });

  test('POSTs: with no public origin configured, the Origin must be the Host the hub vouched', async () => {
    const h = harness({ env: { MAUDE_WORKSPACE_MODE: '1' } });
    const body = { ticket: ticketFor(SID_A), provider: 'anthropic' };
    expect(
      (await h.post('/_api/agent/start', body, ADA_MEMBER, 'https://evil.example')).status
    ).toBe(403);
    const host = new URL(h.http).host;
    expect((await h.post('/_api/agent/start', body, ADA_MEMBER, `http://${host}`)).status).toBe(
      200
    );
  });

  test('the socket: a cross-origin or Origin-less handshake is refused in a cell, before any session is looked at', async () => {
    const h = harness();
    expect((await h.start()).status).toBe(200);
    const refuse = async (origin: string | null) => {
      const headers: Record<string, string> = { 'x-maude-user': ADA, 'x-maude-role': 'member' };
      if (origin !== null) headers.origin = origin;
      // `relay.upgrade` answers a refusal as a Response; a stub server proves it never upgraded
      let upgraded = false;
      const res = await h.relay.upgrade(
        new Request(`http://cell/_ws/agent?sid=${SID_A}`, { headers }),
        {
          upgrade: () => {
            upgraded = true;
            return true;
          },
        } as never
      );
      return { status: res?.status, upgraded };
    };
    expect(await refuse('https://evil.example')).toEqual({ status: 403, upgraded: false });
    expect(await refuse(null)).toEqual({ status: 403, upgraded: false });
    expect(await refuse('https://localhost:3000')).toEqual({ status: 403, upgraded: false });
    expect(await refuse('null')).toEqual({ status: 403, upgraded: false });
    // the same request from the cell's own origin gets as far as the upgrade
    expect(await refuse(ORIGIN)).toEqual({ status: undefined, upgraded: true });
  });

  test('a loopback Origin does not pass in a cell (the desktop rule is not the cell rule)', async () => {
    const h = harness();
    const res = await h.relay.upgrade(
      new Request('http://127.0.0.1:1/_ws/agent?sid=x', {
        headers: {
          'x-maude-user': ADA,
          'x-maude-role': 'member',
          origin: 'http://127.0.0.1:1',
          host: '127.0.0.1:1',
        },
      }),
      { upgrade: () => true } as never
    );
    expect(res?.status).toBe(403);
  });
});

// ----------------------------------------------------------- attaching + frames

describe('/_ws/agent', () => {
  test('attaches only to the caller’s own session: another person’s is a plain 404', async () => {
    const h = harness();
    expect((await h.start(ADA_MEMBER, SID_A)).status).toBe(200);
    const probe = async (who: Who, sid: string) =>
      h.relay.upgrade(
        new Request(`http://cell/_ws/agent?sid=${sid}`, {
          headers: { 'x-maude-user': who.user, 'x-maude-role': who.role, origin: ORIGIN },
        }),
        { upgrade: () => true } as never
      );
    expect(await probe(BOB_MEMBER, SID_A)).toBeInstanceOf(Response);
    expect((await probe(BOB_MEMBER, SID_A))?.status).toBe(404);
    // …byte-identical to a session that never existed
    const missing = await probe(BOB_MEMBER, 'ses-never-was');
    expect(missing?.status).toBe(404);
    expect(await (await probe(BOB_MEMBER, SID_A))?.text()).toBe(await missing?.text());
    expect((await probe({ user: 'v@x.com', role: 'viewer' }, SID_A))?.status).toBe(403);
    expect(await probe(ADA_MEMBER, SID_A)).toBeUndefined();
    // a sid that is not even shaped like one
    expect((await probe(ADA_MEMBER, '../x'))?.status).toBe(404);
  });

  test('a viewer cannot open the socket even with the right session id (the hub says no too)', async () => {
    const h = harness();
    expect((await h.start()).status).toBe(200);
    h.rig.roles.set(ADA, 'viewer');
    const res = await h.relay.upgrade(
      new Request(`http://cell/_ws/agent?sid=${SID_A}`, {
        headers: { 'x-maude-user': ADA, 'x-maude-role': 'member', origin: ORIGIN },
      }),
      { upgrade: () => true } as never
    );
    expect(res?.status).toBe(403);
  });

  test('frames travel both ways; the relay secret is generated by the relay and presented to the sidecar', async () => {
    const h = harness();
    expect((await h.start()).status).toBe(200);
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    expect(h.sidecar.relayHeaders[0]).toMatch(/^[A-Za-z0-9_-]{32,256}$/);
    h.sidecar.push({ t: 'hello', protocol: 1, session: SID_A });
    await c.waitFor((f) => f.includes('"hello"'));
    c.send({ t: 'attach', seq: 0 });
    c.send({ t: 'prompt', text: 'make the hero bigger' });
    await until(() => h.sidecar.received.length === 2);
    expect(h.sidecar.received.map((f) => JSON.parse(f).t)).toEqual(['attach', 'prompt']);
    h.sidecar.push({ t: 'update', update: { x: 1 }, seq: 1 });
    await c.waitFor((f) => f.includes('"update"'));
    c.ws.close();
  });

  test('a frame the agent does not take is dropped, never forwarded; so is bad JSON', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    c.send({ t: 'rm-rf', path: '/' });
    c.send({ t: 'bash', command: 'curl evil' });
    c.send('not json');
    c.send({ nope: true });
    await until(() => c.frames.filter((f) => f.includes('"error"')).length === 4);
    expect(h.sidecar.received).toHaveLength(0);
    c.ws.close();
  });

  test('a frame over the cap closes the socket', async () => {
    const h = harness({ maxBrowserFrameBytes: 200 });
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    c.send({ t: 'prompt', text: 'x'.repeat(500) });
    expect((await c.closed).code).toBe(1009);
    expect(h.sidecar.received).toHaveLength(0);
  });

  test('a sidecar frame over the cap closes the browser socket instead of being forwarded', async () => {
    const h = harness({ maxSidecarFrameBytes: 300 });
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    h.sidecar.push({ t: 'update', blob: 'y'.repeat(2000) });
    expect((await c.closed).code).toBe(1009);
  });

  test('a second tab supersedes the first; the session survives a closed tab', async () => {
    const h = harness();
    await h.start();
    const first = await h.connect(SID_A);
    await first.open;
    await until(() => h.sidecar.connected());
    const second = await h.connect(SID_A);
    await second.open;
    expect((await first.closed).code).toBe(4001);
    second.ws.close();
    await Bun.sleep(50);
    expect(h.relay.sessions.has(SID_A)).toBe(true);
    const third = await h.connect(SID_A);
    await third.open;
    third.ws.close();
  });
});

// ------------------------------------------------------ the role, per frame

describe('the role is re-checked per frame', () => {
  test('a downgrade mid-session closes the socket, revokes the session and stops the sidecar', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    c.send({ t: 'prompt', text: 'first' });
    await until(() => h.sidecar.received.length === 1);

    h.rig.roles.set(ADA, 'viewer');
    c.send({ t: 'prompt', text: 'second' });
    const closed = await c.closed;
    expect(closed.code).toBe(4003);
    expect(closed.reason).toBe('role-changed');
    expect(h.sidecar.received).toHaveLength(1); // the frame after the downgrade never arrived
    expect(h.rig.revoked).toContain(SID_A);
    expect(h.sidecar.stops).toContain(SID_A);
    expect(h.relay.sessions.size).toBe(0);
    expect(h.rig.audits.at(-1)).toMatchObject({ kind: 'agent-stop', detail: 'role-changed' });
  });

  test('a removal (no role at all) ends it the same way, and the dead session cannot be re-attached', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    h.rig.roles.set(ADA, null);
    c.send({ t: 'attach' });
    expect((await c.closed).code).toBe(4003);
    h.rig.roles.set(ADA, 'member');
    const res = await h.relay.upgrade(
      new Request(`http://cell/_ws/agent?sid=${SID_A}`, {
        headers: { 'x-maude-user': ADA, 'x-maude-role': 'member', origin: ORIGIN },
      }),
      { upgrade: () => true } as never
    );
    expect(res?.status).toBe(404);
  });

  test('the token refresh re-mints and re-checks; a lost role ends the session at the refresh too', async () => {
    const h = harness({ refreshMs: 40 });
    await h.start();
    await until(() => h.sidecar.tokens.length >= 2);
    expect(h.sidecar.tokens[0]?.sid).toBe(SID_A);
    expect(String(h.sidecar.tokens[0]?.body.agentToken)).toStartWith('mxa1.');
    // a fresh token each time
    expect(h.sidecar.tokens[0]?.body.agentToken).not.toBe(h.sidecar.tokens[1]?.body.agentToken);
    h.rig.roles.set(ADA, 'viewer');
    await until(() => h.relay.sessions.size === 0);
    expect(h.rig.revoked).toContain(SID_A);
    expect(h.sidecar.stops).toContain(SID_A);
  });
});

// -------------------------------------------------------- the confirmed delete

describe('apply-delete (A-S6)', () => {
  const REL = 'assets/logo.png';
  async function withHeldDelete() {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    h.sidecar.push({
      t: 'writeback',
      outcomes: [{ what: 'asset:assets/new.png', status: 'accepted' }],
      held: [{ rel: REL, kind: 'delete', reason: 'a deleted file needs the person to confirm' }],
    });
    await c.waitFor((f) => f.includes('"writeback"'));
    return { h, c };
  }

  test('without a nonce the frame is dropped, with a reason and an audit line', async () => {
    const { h, c } = await withHeldDelete();
    c.send({ t: 'apply-delete', rel: REL });
    c.send({ t: 'apply-delete', rel: REL, nonce: 'mxc1.made-up' });
    await until(() => c.frames.filter((f) => f.includes('apply-delete-refused')).length === 2);
    expect(h.sidecar.received).toHaveLength(0);
    expect(h.rig.audits.filter((a) => a.kind === 'agent-refused')).toHaveLength(2);
    c.ws.close();
  });

  test('confirm: the cell describes it, the browser echoes the words, a nonce comes back', async () => {
    const { h, c } = await withHeldDelete();
    const preview = await (
      await h.post('/_api/agent/confirm', { action: 'delete', rel: REL })
    ).json();
    expect(preview).toEqual({ ok: true, rel: REL, description: `DELETE file:${REL}` });
    // a different sentence than the cell's is refused
    const changed = await h.post('/_api/agent/confirm', {
      rel: REL,
      description: 'DELETE file:other.png',
    });
    expect(changed.status).toBe(409);
    const ok = await (
      await h.post('/_api/agent/confirm', { rel: REL, description: preview.description })
    ).json();
    expect(ok.nonce).toStartWith('mxc1.');

    c.send({ t: 'apply-delete', rel: REL, nonce: ok.nonce });
    await until(() => h.sidecar.received.length === 1);
    expect(JSON.parse(h.sidecar.received[0] as string)).toEqual({
      t: 'apply-delete',
      rel: REL,
      nonce: ok.nonce,
    });
    // spent: a replay is dropped
    c.send({ t: 'apply-delete', rel: REL, nonce: ok.nonce });
    await c.waitFor((f) => f.includes('apply-delete-refused'));
    expect(h.sidecar.received).toHaveLength(1);
    c.ws.close();
  });

  test('a nonce is for its own file: it does not carry to another path', async () => {
    const { h, c } = await withHeldDelete();
    h.sidecar.push({
      t: 'writeback',
      outcomes: [],
      held: [{ rel: 'assets/b.png', kind: 'delete', reason: 'x' }],
    });
    await until(() => c.frames.filter((f) => f.includes('"writeback"')).length === 2);
    const { nonce } = await (
      await h.post('/_api/agent/confirm', { rel: REL, description: `DELETE file:${REL}` })
    ).json();
    c.send({ t: 'apply-delete', rel: 'assets/b.png', nonce });
    await c.waitFor((f) => f.includes('apply-delete-refused'));
    expect(h.sidecar.received).toHaveLength(0);
    c.ws.close();
  });

  test('only a deletion the sidecar actually reported held can be confirmed', async () => {
    const { h, c } = await withHeldDelete();
    const res = await h.post('/_api/agent/confirm', { rel: 'assets/never-held.png' });
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe('not-held');
    c.ws.close();
  });

  test('another person cannot confirm for ada’s session; a viewer cannot confirm at all', async () => {
    const { h, c } = await withHeldDelete();
    const bob = await h.post('/_api/agent/confirm', { rel: REL }, BOB_MEMBER);
    expect(bob.status).toBe(404); // bob has no session
    const viewer = await h.post('/_api/agent/confirm', { rel: REL }, { user: ADA, role: 'viewer' });
    expect(viewer.status).toBe(403);
    c.ws.close();
  });

  test('confirm is origin-checked too', async () => {
    const { h, c } = await withHeldDelete();
    const res = await h.post(
      '/_api/agent/confirm',
      { rel: REL },
      ADA_MEMBER,
      'https://evil.example'
    );
    expect(res.status).toBe(403);
    c.ws.close();
  });
});

// ------------------------------------------------------------ audit + stop

// ------------------------------------- Task 2.8: the two other held kinds ride the same flow

describe('apply-hold (instruction files, cross-canvas writes)', () => {
  const SHA = 'a'.repeat(64);
  const INSTR = { rel: 'AGENTS.md', kind: 'instruction', sha256: SHA, reason: 'x' };
  const CROSS = {
    rel: 'ui/x.tsx',
    kind: 'cross-canvas',
    destinations: ['ui/x.tsx'],
    sources: ['ui/y.tsx'],
    reason: 'x',
  };
  async function withHolds() {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    h.sidecar.push({
      t: 'hold',
      held: [INSTR, { rel: 'bad.md', kind: 'instruction', sha256: 'nope' }],
    });
    h.sidecar.push({ t: 'writeback', outcomes: [], held: [CROSS] });
    await until(() => c.frames.filter((f) => f.includes('"writeback"')).length === 1);
    return { h, c };
  }
  const confirmFor = async (
    h: Awaited<ReturnType<typeof withHolds>>['h'],
    action: string,
    rel: string
  ) => {
    const words = `${action.toUpperCase()} ${rel}`;
    const preview = await (await h.post('/_api/agent/confirm', { action, rel })).json();
    expect(preview.description).toBe(words);
    return (await (await h.post('/_api/agent/confirm', { action, rel, description: words })).json())
      .nonce as string;
  };

  test('the cell describes an instruction file by its hash and a cross-canvas write by its canvases', async () => {
    const { h, c } = await withHolds();
    const n1 = await confirmFor(h, 'instruction', 'AGENTS.md');
    const n2 = await confirmFor(h, 'cross-canvas', 'ui/x.tsx');
    expect(n1).toStartWith('mxc1.');
    expect(n2).toStartWith('mxc1.');
    const refs = (h.rig as unknown as { holdRefs: Array<Record<string, unknown>> }).holdRefs;
    expect(refs[0]).toMatchObject({ kind: 'instruction', rel: 'AGENTS.md', sha256: SHA });
    expect(refs[1]).toMatchObject({
      kind: 'cross-canvas',
      destinations: ['ui/x.tsx'],
      sources: ['ui/y.tsx'],
    });
    c.ws.close();
  });

  test('only what the sidecar named can be confirmed; a malformed hold row was never kept', async () => {
    const { h, c } = await withHolds();
    for (const rel of ['bad.md', 'GEMINI.md']) {
      const res = await h.post('/_api/agent/confirm', { action: 'instruction', rel });
      expect(res.status).toBe(409);
    }
    // an instruction hold cannot be confirmed as a deletion, or as the other kind
    expect((await h.post('/_api/agent/confirm', { rel: 'AGENTS.md' })).status).toBe(409);
    expect(
      (await h.post('/_api/agent/confirm', { action: 'cross-canvas', rel: 'AGENTS.md' })).status
    ).toBe(409);
    expect((await h.post('/_api/agent/confirm', { action: 'wipe', rel: 'AGENTS.md' })).status).toBe(
      400
    );
    c.ws.close();
  });

  test('apply-hold goes upstream only with a nonce this relay minted for that kind and file, once', async () => {
    const { h, c } = await withHolds();
    c.send({ t: 'apply-hold', kind: 'instruction', rel: 'AGENTS.md' });
    c.send({ t: 'apply-hold', kind: 'instruction', rel: 'AGENTS.md', nonce: 'mxc1.made-up' });
    await until(() => c.frames.filter((f) => f.includes('apply-hold-refused')).length === 2);
    expect(h.sidecar.received).toHaveLength(0);

    const nonce = await confirmFor(h, 'instruction', 'AGENTS.md');
    // the wrong kind, the wrong file: refused, and the nonce is burnt either way
    c.send({ t: 'apply-hold', kind: 'cross-canvas', rel: 'AGENTS.md', nonce });
    await until(() => c.frames.filter((f) => f.includes('apply-hold-refused')).length === 3);
    const nonce2 = await confirmFor(h, 'instruction', 'AGENTS.md');
    c.send({ t: 'apply-hold', kind: 'instruction', rel: 'AGENTS.md', nonce: nonce2 });
    await until(() => h.sidecar.received.length === 1);
    expect(JSON.parse(h.sidecar.received[0] as string)).toEqual({
      t: 'apply-hold',
      kind: 'instruction',
      rel: 'AGENTS.md',
      nonce: nonce2,
    });
    // spent
    c.send({ t: 'apply-hold', kind: 'instruction', rel: 'AGENTS.md', nonce: nonce2 });
    await until(() => c.frames.filter((f) => f.includes('apply-hold-refused')).length === 4);
    expect(h.sidecar.received).toHaveLength(1);
    c.ws.close();
  });

  test('a deletion nonce cannot release a hold, nor a hold nonce a deletion', async () => {
    const { h, c } = await withHolds();
    h.sidecar.push({
      t: 'writeback',
      outcomes: [],
      held: [{ rel: 'assets/a.png', kind: 'delete', reason: 'x' }],
    });
    await until(() => c.frames.filter((f) => f.includes('"writeback"')).length === 2);
    const del = (
      await (
        await h.post('/_api/agent/confirm', {
          rel: 'assets/a.png',
          description: 'DELETE file:assets/a.png',
        })
      ).json()
    ).nonce;
    c.send({ t: 'apply-hold', kind: 'instruction', rel: 'assets/a.png', nonce: del });
    await c.waitFor((f) => f.includes('apply-hold-refused'));
    const hold = await confirmFor(h, 'instruction', 'AGENTS.md');
    c.send({ t: 'apply-delete', rel: 'AGENTS.md', nonce: hold });
    await c.waitFor((f) => f.includes('apply-delete-refused'));
    expect(h.sidecar.received).toHaveLength(0);
    c.ws.close();
  });
});

describe('turn boundaries (S2 run-2 R-B2)', () => {
  test('a prompt opens the cell\u2019s turn BEFORE the agent hears it', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    c.send({ t: 'prompt', text: 'tidy x' });
    await until(() => h.sidecar.received.length === 1);
    expect(h.rig.turns).toEqual([{ sid: SID_A, subject: ADA, phase: 'open' }]);
    expect(JSON.parse(h.sidecar.received[0] as string).t).toBe('prompt');
    // only a prompt opens a turn: an attach, a cancel and a sync do not
    c.send({ t: 'attach', seq: 0 });
    c.send({ t: 'cancel' });
    await until(() => h.sidecar.received.length === 3);
    expect(h.rig.turns).toHaveLength(1);
    c.ws.close();
  });

  test('a cell that cannot open the turn cannot hold it: the prompt is NOT forwarded, and the person is told', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    h.rig.turnRefusal = 'unavailable';
    c.send({ t: 'prompt', text: 'tidy x' });
    await c.waitFor((f) => f.includes('turn-refused'));
    expect(h.sidecar.received).toHaveLength(0);
    expect(
      h.rig.audits.some((a) => a.kind === 'agent-refused' && /turn not opened/.test(a.detail ?? ''))
    ).toBe(true);
    c.ws.close();
  });

  test('the sidecar\u2019s reads-reported is told to the cell, then acknowledged to the sidecar, and never reaches the browser', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    h.sidecar.push({ t: 'reads-reported', n: 7 });
    await until(() => h.sidecar.received.length === 1);
    expect(h.rig.turns).toEqual([{ sid: SID_A, subject: ADA, phase: 'reported' }]);
    expect(JSON.parse(h.sidecar.received[0] as string)).toEqual({ t: 'reads-ack', n: 7, ok: true });
    h.sidecar.push({ t: 'update', update: { x: 1 }, seq: 1 });
    await c.waitFor((f) => f.includes('"update"'));
    expect(c.frames.some((f) => f.includes('reads-reported'))).toBe(false);
    c.ws.close();
  });

  test('a cell that does not take the report still gets the sidecar moving, with ok:false (the write is then held there)', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    h.rig.turnRefusal = 'unavailable';
    h.sidecar.push({ t: 'reads-reported', n: 1 });
    await until(() => h.sidecar.received.length === 1);
    expect(JSON.parse(h.sidecar.received[0] as string)).toMatchObject({
      t: 'reads-ack',
      ok: false,
    });
    expect(h.rig.turns).toHaveLength(0);
    c.ws.close();
  });

  test('the browser cannot say reported or ack: those frames are not ones the agent takes', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    c.send({ t: 'reads-reported', n: 1 });
    c.send({ t: 'reads-ack', n: 1, ok: true });
    await until(() => c.frames.filter((f) => f.includes('unknown-frame')).length === 2);
    expect(h.sidecar.received).toHaveLength(0);
    expect(h.rig.turns).toHaveLength(0);
    c.ws.close();
  });
});

describe('audit and stop', () => {
  test('every session start, stop and writeback outcome is audited; prompts never are', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    c.send({ t: 'prompt', text: 'a very private prompt about the launch' });
    await until(() => h.sidecar.received.length === 1);
    h.sidecar.push({
      t: 'writeback',
      outcomes: [
        { what: 'lane:ui-1.tsx', status: 'accepted' },
        { what: 'lane:ui-2.tsx', status: 'conflict', code: 'stale' },
        { what: 'delete:assets/a.png', status: 'accepted' },
      ],
      held: [],
    });
    await c.waitFor((f) => f.includes('"writeback"'));
    await until(() => h.rig.audits.filter((a) => a.kind === 'agent-write').length === 2);
    expect(h.rig.audits.map((a) => a.kind)).toEqual([
      'agent-start',
      'agent-write',
      'agent-write',
      'agent-delete',
    ]);
    expect(JSON.stringify(h.rig.audits)).not.toContain('private prompt');
    expect(h.rig.audits.find((a) => a.detail?.includes('conflict'))?.detail).toBe(
      'conflict lane:ui-2.tsx stale'
    );
    expect(h.rig.audits.every((a) => a.subject === ADA && a.sid === SID_A)).toBe(true);

    const res = await h.post('/_api/agent/stop', {});
    expect(await res.json()).toEqual({ ok: true, stopped: true });
    expect(h.rig.audits.at(-1)).toMatchObject({ kind: 'agent-stop', detail: 'stopped' });
    expect(h.rig.revoked).toEqual([SID_A]);
    expect(h.sidecar.stops).toEqual([SID_A]);
    expect(h.relay.sessions.size).toBe(0);
    expect((await c.closed).code).toBe(4000);
  });

  test('a person’s stop asks the sidecar to write back first', async () => {
    const h = harness({ syncWaitMs: 200 });
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    await h.post('/_api/agent/stop', {});
    expect(h.sidecar.received.map((f) => JSON.parse(f).t)).toContain('sync');
    // …and revoked only after, so the writeback still lands
    expect(h.rig.revoked).toEqual([SID_A]);
  });

  test('stop with no session is a no-op, and a viewer’s stop is origin-checked and refused like the rest', async () => {
    const h = harness();
    expect(await (await h.post('/_api/agent/stop', {})).json()).toEqual({
      ok: true,
      stopped: false,
    });
    expect((await h.post('/_api/agent/stop', {}, ADA_MEMBER, 'https://evil.example')).status).toBe(
      403
    );
    expect(h.rig.revoked).toEqual([]);
  });
});

// ---------------------------------------------------------------- unit pieces

describe('pieces', () => {
  test('decodeTicket reads only what the cell may read, and refuses the rest', () => {
    const now = Date.now();
    expect(decodeTicket(ticketFor(SID_A, 'openai'), now)).toMatchObject({
      sid: SID_A,
      provider: 'openai',
    });
    expect(decodeTicket(ticketFor(SID_A), now)?.email).toBe('ada@example.com');
    expect(decodeTicket(ticketFor(SID_A, 'openai', now + 1000, null), now)?.email).toBeNull();
    expect(decodeTicket(undefined, now)).toBeNull();
    expect(decodeTicket('mat_x.y', now)).toBeNull();
    expect(
      decodeTicket(`mat_${b64({ s: SID_A, r: 'anthropic' })}.${'A'.repeat(43)}`, now)
    ).toBeNull(); // no expiry
    expect(
      decodeTicket(
        `mat_${b64({ s: '../..', r: 'anthropic', x: now + 1000 })}.${'A'.repeat(43)}`,
        now
      )
    ).toBeNull();
  });

  test('withAgentSockets sends only the relay’s sockets to the relay', () => {
    const calls: string[] = [];
    const base = { open: () => calls.push('base-open'), message: () => calls.push('base-msg') };
    const agent = { open: () => calls.push('agent-open'), message: () => calls.push('agent-msg') };
    const h = withAgentSockets(base as never, agent as never);
    h.open?.({ data: { kind: 'agent' } } as never);
    h.open?.({ data: { kind: 'inspector' } } as never);
    h.message?.({ data: { kind: 'agent' } } as never, 'x');
    h.message?.({ data: { kind: 'collab' } } as never, 'x');
    expect(calls).toEqual(['agent-open', 'base-open', 'agent-msg', 'base-msg']);
  });
});

// ------------------------------------------------- the key is never in a frame (DDR-253)
//
// The person's provider key lives in the agent Worker's session object and nowhere else; the sidecar holds
// the placeholder. The relay forwards the sidecar's frames to the panel VERBATIM (it does not read an
// `error` frame's text), so what keeps a key out of the panel is upstream: the egress gate rewrites a
// provider's 401/403 (`providerRejected`) and any >= 400 body that echoes the key
// (`apps/agent/egress-gate.mjs`, the `status === 401 || 403` and `errText.includes(key)` branches), and
// the sidecar can only relay what the gate returned. These tests chain the real gate into the real relay,
// then add what the relay itself holds (its pairing secret, the agent token, the ticket) to the sweep.

describe('no key and no relay secret ever reaches the panel', () => {
  const KEY = 'sk-ant-api03-CANARY-person-key-0123456789abcdefghij';
  const GEMINI_KEY = 'AIzaCANARY-person-gemini-key-0123456789';
  const gateSession = { project: 'proj', provider: 'anthropic', agentToken: () => 'mxa1.tok.sig' };

  /** What a sidecar's Claude Code would read back for a provider reply, after the real gate. */
  async function throughGate(reply: Response): Promise<{ status: number; text: string }> {
    const res = await gate(
      new Request('http://anthropic.internal/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      {
        session: gateSession,
        keys: () => KEY,
        fetch: async () => reply,
        cellOrigin: 'https://cell.example.test',
        log: () => {},
      }
    );
    return { status: res.status, text: await res.text() };
  }

  test('a provider error echoing the key reaches the sidecar rewritten, and the panel sees only that', async () => {
    const echoed = (status: number) =>
      new Response(
        JSON.stringify({ type: 'error', error: { message: `invalid x-api-key: ${KEY}` } }),
        { status, headers: { 'content-type': 'application/json' } }
      );
    const seenBySidecar = [
      await throughGate(echoed(401)),
      await throughGate(echoed(403)),
      await throughGate(echoed(400)),
      await throughGate(echoed(500)),
      await throughGate(new Response(`Incorrect API key provided: ${KEY}`, { status: 429 })),
    ];
    for (const r of seenBySidecar) expect(r.text).not.toContain(KEY.slice(0, 16));

    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    // Claude Code in the container turns each reply into an error frame, and an ACP error payload
    for (const r of seenBySidecar) {
      h.sidecar.push({ t: 'error', chat: 'c1', message: `API Error: ${r.status} ${r.text}` });
    }
    h.sidecar.push({
      t: 'update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `API Error: 401 ${seenBySidecar[0]?.text}` },
      },
      seq: 9,
    });
    await until(() => c.frames.filter((f) => f.includes('API Error')).length === 6);
    expect(c.frames.join('\n')).not.toContain('sk-ant');
    c.ws.close();
  });

  test('the sweep: nothing the relay or the sidecar closes with, sends or audits carries a key, the pairing secret or a token', async () => {
    const h = harness();
    const start = await h.start();
    const startText = await start.text();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    const pairing = h.sidecar.relayHeaders[0] as string;
    expect(pairing.length).toBeGreaterThanOrEqual(32);

    // frames of every shape the sidecar emits on failure, none of them mentioning a secret
    for (const frame of [
      {
        t: 'error',
        code: 'checkout-failed',
        chat: 'c1',
        message: 'The project could not be copied.',
      },
      { t: 'error', chat: 'c1', message: 'Claude Code process exited with code 1' },
      {
        t: 'error',
        code: 'agent-policy-violated',
        reason: 'wrote outside the project',
        message: 'x',
      },
      { t: 'turn-end', stopReason: 'error' },
    ]) {
      h.sidecar.push(frame);
    }
    await until(() => c.frames.filter((f) => f.includes('turn-end')).length === 1);

    // a refusal frame of the relay's own
    c.send({ t: 'rm-rf' });
    await until(() => c.frames.some((f) => f.includes('unknown-frame')));

    // the sidecar drops the socket with a close reason that names the key: the panel gets a fixed one
    h.sidecar.closeLive(1011, `provider said invalid key ${KEY} ${GEMINI_KEY}`);
    const closed = await c.closed;
    expect(closed.code).toBe(4002);
    expect(closed.reason).toBe('agent-disconnected');

    const everything = [
      startText,
      ...c.frames,
      closed.reason,
      JSON.stringify(h.rig.audits),
      JSON.stringify(h.rig.minted),
    ].join('\n');
    for (const secret of [pairing, 'sk-ant', 'AIza', KEY, GEMINI_KEY]) {
      expect(everything).not.toContain(secret);
    }
    // the agent token went to the sidecar and nowhere the person's browser can read
    expect(JSON.stringify(h.sidecar.starts)).toContain('mxa1.fake-');
    expect([startText, ...c.frames].join('\n')).not.toContain('mxa1.');
  });

  test('the audit trail strikes a key-shaped run out of what the sidecar wrote down', async () => {
    const h = harness();
    await h.start();
    const c = await h.connect(SID_A);
    await c.open;
    await until(() => h.sidecar.connected());
    // a file name is the sidecar's own text, and it lands in the audit line of its writeback
    h.sidecar.push({
      t: 'writeback',
      outcomes: [
        { what: `file:notes/${KEY}.md`, status: 'accepted' },
        { what: `file:notes/${GEMINI_KEY}.md`, status: 'rejected', code: 'bad-path' },
        { what: 'file:notes/plain.md', status: 'accepted' },
      ],
      held: [],
    });
    await until(() => h.rig.audits.filter((a) => a.kind === 'agent-write').length === 3);
    const lines = h.rig.audits.map((a) => a.detail ?? '').join('\n');
    expect(lines).not.toContain('sk-ant');
    expect(lines).not.toContain('AIza');
    expect(lines).toContain('file:notes/[redacted].md');
    expect(lines).toContain('file:notes/plain.md'); // an ordinary name is untouched
    c.ws.close();
  });
});
