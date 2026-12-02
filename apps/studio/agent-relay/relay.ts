// agent-relay/relay.ts — the cell's half of the cloud agent: a FRAME PROXY PLUS AUTH, nothing more.
// (plan feature-cloud-cell-agent-byok, Task 2.4; contract .ai/plans/notes/cloud-agent-relay-contract.md)
//
//   browser ──WS /_ws/agent──► this relay (the cell's studio child)
//           ──http(s)://agent.internal (the cells Worker intercepts it)──► apps/agent ──► the person's sidecar
//
// WHAT IT DOES NOT DO. It spawns nothing, imports no ACP / agent code (the cloud build eliminates all of
// it, `CLOUD_ELIMINATED`) and holds no secret: the hub does the minting, the role re-reads, the
// revocations, the nonces and the audit (`./authority.ts`). What it owns is the TRANSPORT and the rules
// about who may drive it:
//
//   • WHO MAY START (Decision 5): Can edit and up (`summon`), and only with a single-use ticket the control
//     plane issued to that person (the browser hands it over; the id of the session is the ticket's).
//   • ONE SESSION PER PERSON, PRIVATE TO THEM. `/_ws/agent` attaches only to the caller's OWN session
//     (S1 D-S9): someone else's session id is answered exactly like a missing one.
//   • THE ROLE IS RE-CHECKED PER FRAME. A downgrade or removal ends the session on the person's next frame
//     (revoke at the gate, stop the sidecar, close the socket) and the 10-minute token refresh re-checks too.
//   • A CELL-SIDE ORIGIN CHECK THAT IS NOT SKIPPED IN A CELL (S1 A-S5). `isSameOriginWs` is deliberately
//     off in a cell (the hub proxy vouches); this socket drives an agent that edits the project, so it
//     asks the Origin itself, on the WebSocket AND on every POST.
//   • DESTRUCTIVE WRITES NEED A NONCE THE BROWSER CONFIRMED (S1 A-S6, D-S2). The sidecar HOLDS a deletion
//     and reports it; the person clicks; the cell mints a nonce bound to ITS description of the action; only
//     then does `apply-delete{rel,nonce}` travel to the sidecar. A frame without a nonce this relay minted
//     for that file, for this session, once, is dropped, and the gate would refuse it again anyway.
//
// FRAMES (the sidecar wire, agent-mode/session.ts): the browser sends the `/_ws/acp` set (`attach`, `prompt`,
// `warm`, `cancel`, `set-mode`, `set-config`, `permission-response`, `elicitation-response`) plus `sync` and
// `apply-delete`; everything else is dropped. The sidecar's frames go to the browser unchanged, except that a
// `writeback` frame is read (audit; the held deletions the confirm route accepts).
//
// LIMITS. A browser frame is capped (`maxBrowserFrameBytes`), a sidecar frame is capped, and a browser that
// cannot keep up (buffered output over `maxBufferedBytes`) is closed rather than queued without bound.

import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';
import { can, projectRoleForAccount } from '../access/roles.ts';
import { isWorkspaceMode } from '../workspace-mode.ts';
import { type AgentAuthority, createControlAuthority } from './authority.ts';

export const AGENT_WS_PATH = '/_ws/agent';
export const DEFAULT_AGENT_BASE = 'http://agent.internal';

const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PROVIDER_RE = /^[a-z][a-z0-9-]{1,23}$/;
const TICKET_RE = /^mat_([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;
const REASON_RE = /^[a-z0-9-]{1,40}$/;

/** What the browser may say to the sidecar. Anything else is dropped. */
export const BROWSER_FRAMES: ReadonlySet<string> = new Set([
  'attach',
  'prompt',
  'warm',
  'cancel',
  'set-mode',
  'set-config',
  'permission-response',
  'elicitation-response',
  'sync',
  'apply-delete',
  'apply-hold',
]);

/** Task 2.8 — a held thing that is not a deletion: what the sidecar said it is holding. */
export interface Hold {
  kind: 'instruction' | 'cross-canvas';
  rel: string;
  sha256?: string;
  destinations?: string[];
  sources?: string[];
}
const HOLD_KINDS: ReadonlySet<string> = new Set(['instruction', 'cross-canvas']);
const SHA_RE = /^[0-9a-f]{64}$/;
// A provider key shape. The sidecar holds only a placeholder, so none can be in what it says; the audit
// trail is the one place its words are WRITTEN DOWN (a file name from a writeback, a hold's path), so a
// key-shaped run is struck there as defence in depth (DDR-253: the key is in no log).
const KEY_SHAPE_RE = /sk-(?:ant|proj)-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}/g;
const MAX_HOLDS = 200;

export interface AgentRelayOptions {
  /** The cell's `agentsEnabled` flag, read per request (off ⇒ every route refuses). */
  enabled: () => boolean;
  authority: AgentAuthority | null;
  env?: NodeJS.ProcessEnv;
  /** `http://agent.internal` in a cell. */
  agentBase?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The token refresh interval (the token lives ≤ 15 min). */
  refreshMs?: number;
  maxBrowserFrameBytes?: number;
  maxSidecarFrameBytes?: number;
  maxBufferedBytes?: number;
  startTimeoutMs?: number;
  /** How long a user-requested stop waits for the sidecar to write back. */
  syncWaitMs?: number;
  /** Starts allowed per person in `startWindowMs`. */
  startBurst?: number;
  startWindowMs?: number;
}

export interface AgentWsData {
  kind: 'agent';
  id: string;
  sid: string;
  subject: string;
  /** Frames from this socket run one at a time, in order. */
  chain: Promise<void>;
}

interface Session {
  sid: string;
  subject: string;
  provider: string;
  /** Per-session `x-maude-relay` secret. The relay makes it; the sidecar pins the first it sees. */
  secret: string;
  startedAt: number;
  stopped: boolean;
  browser: ServerWebSocket<AgentWsData> | null;
  upstream: WebSocket | null;
  upstreamOpen: boolean;
  pending: string[];
  /** Deletions the sidecar reported HELD (the only ones the confirm route accepts). */
  held: Set<string>;
  /** Task 2.8 — instruction files and cross-canvas writes the sidecar is holding, keyed `<kind>:<rel>`. */
  holds: Map<string, Hold>;
  /** Nonces this relay minted, for exactly one `rel` (and hold kind) each. */
  nonces: Map<string, { rel: string; exp: number; kind?: Hold['kind'] }>;
  timer: ReturnType<typeof setInterval> | null;
  refreshFailures: number;
  lastWriteback: number;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
const refuse = (status: number, reason: string, extra: Record<string, unknown> = {}) =>
  json(status, { ok: false, reason, ...extra });

const originOf = (u: string): string | null => {
  try {
    const x = new URL(u);
    return x.origin === 'null' ? null : x.origin;
  } catch {
    return null;
  }
};

/** Who the proxy vouched for. A cell only: outside one nobody is vouched. */
export function identify(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): { subject: string; role: string } | null {
  if (!isWorkspaceMode(env)) return null;
  const subject = (req.headers.get('x-maude-user') ?? '').trim();
  const role = (req.headers.get('x-maude-role') ?? '').trim();
  if (!subject || subject.length > 320 || !role) return null;
  return { subject, role };
}

/** Can this project role run an agent (the `summon` capability: Can edit and up)? */
export function roleCanSummon(role: string | null | undefined): boolean {
  const r = projectRoleForAccount(role);
  return r !== null && can(r, 'summon');
}

/**
 * The cell-side origin check (S1 A-S5). NOT skipped in a cell. A browser always sends `Origin` on a
 * WebSocket handshake and on a `fetch` POST, so a missing one is refused here (a non-browser caller has
 * no business on this door). With the cell's public origin configured (`HUB_PUBLIC_URL`,
 * `MAUDE_EXTRA_SHELL_ORIGINS`) the Origin must be one of them; without, it must match the Host the hub
 * vouched (D4 rewrites Host to the public name).
 */
export function cellOriginOk(req: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  const got = originOf(origin);
  if (!got) return false;
  const allowed = [
    env.HUB_PUBLIC_URL,
    env.MAUDE_PUBLIC_CANVAS_ORIGIN && undefined,
    ...String(env.MAUDE_EXTRA_SHELL_ORIGINS ?? '').split(/[\s,]+/),
  ]
    .filter((u): u is string => !!u)
    .map(originOf)
    .filter((o): o is string => !!o);
  if (allowed.length > 0) return allowed.includes(got);
  const host = req.headers.get('host');
  if (!host) return false;
  try {
    return new URL(got).host === host;
  } catch {
    return false;
  }
}

/** The single claims a ticket carries that the cell may read (it cannot VERIFY a ticket: `apps/agent` does). */
export function decodeTicket(
  ticket: unknown,
  now: number
): { sid: string; provider: string; exp: number; email: string | null } | null {
  if (typeof ticket !== 'string') return null;
  const m = TICKET_RE.exec(ticket);
  if (!m) return null;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(m[1] as string, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const sid = claims?.s;
  const provider = claims?.r;
  const exp = Number(claims?.x);
  if (typeof sid !== 'string' || !SID_RE.test(sid)) return null;
  if (typeof provider !== 'string' || !PROVIDER_RE.test(provider)) return null;
  if (!Number.isFinite(exp) || exp <= now) return null;
  // The account e-mail the control plane signed into the ticket (`e`), lower-cased, or null when absent.
  // The cell cannot verify the signature (`apps/agent` does, and redeems exactly this payload), so a
  // forged `e` buys nothing: the ticket then fails there.
  const e = claims?.e;
  const email =
    typeof e === 'string' && e.length > 0 && e.length <= 320 ? e.trim().toLowerCase() : null;
  return { sid, provider, exp, email };
}

const randomSecret = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

export function createAgentRelay(options: AgentRelayOptions) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const base = (options.agentBase ?? DEFAULT_AGENT_BASE).replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  const refreshMs = options.refreshMs ?? 10 * 60_000;
  const maxBrowserFrame = options.maxBrowserFrameBytes ?? 256 * 1024;
  const maxSidecarFrame = options.maxSidecarFrameBytes ?? 4 * 1024 * 1024;
  const maxBuffered = options.maxBufferedBytes ?? 8 * 1024 * 1024;
  const startTimeoutMs = options.startTimeoutMs ?? 120_000;
  const syncWaitMs = options.syncWaitMs ?? 2_000;
  const startBurst = options.startBurst ?? 5;
  const startWindowMs = options.startWindowMs ?? 5 * 60_000;
  const MAX_PENDING_FRAMES = 64;
  const NONCE_TTL_MS = 2 * 60_000;

  const sessions = new Map<string, Session>();
  const bySubject = new Map<string, string>();
  const startLog = new Map<string, number[]>();

  const authority = () => options.authority;
  const audit = (s: { sid: string; subject: string }, kind: string, detail: string): void => {
    void authority()
      ?.audit({
        kind,
        sid: s.sid,
        subject: s.subject,
        detail: detail.replace(KEY_SHAPE_RE, '[redacted]').slice(0, 280),
      })
      .catch(() => {});
  };

  const agentWsUrl = (sid: string) =>
    `${base.replace(/^http/, 'ws')}/sessions/${encodeURIComponent(sid)}/acp`;

  async function postAgent(path: string, body: unknown, timeoutMs: number) {
    try {
      const res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      let out: unknown = null;
      try {
        out = await res.json();
      } catch {
        out = null;
      }
      return { status: res.status, body: out as Record<string, unknown> | null };
    } catch {
      return { status: 0, body: null };
    }
  }

  // ------------------------------------------------------------------ sockets

  const sendBrowser = (s: Session, text: string) => {
    const ws = s.browser;
    if (!ws) return;
    if (ws.getBufferedAmount() > maxBuffered) {
      ws.close(1013, 'slow-consumer');
      return;
    }
    ws.send(text);
  };
  const errorFrame = (code: string, message: string) =>
    JSON.stringify({ t: 'error', code, message });

  function sendUpstream(s: Session, text: string) {
    const up = s.upstream;
    if (up && s.upstreamOpen) {
      // bufferedAmount on the client socket: a stalled sidecar is closed, not fed forever
      if ((up as unknown as { bufferedAmount?: number }).bufferedAmount! > maxBuffered) {
        up.close(1013, 'slow-consumer');
        return;
      }
      up.send(text);
      return;
    }
    if (s.pending.length < MAX_PENDING_FRAMES) s.pending.push(text);
  }

  function closeUpstream(s: Session) {
    const up = s.upstream;
    s.upstream = null;
    s.upstreamOpen = false;
    s.pending = [];
    try {
      up?.close(1000, 'done');
    } catch {
      /* already closed */
    }
  }

  function connectUpstream(s: Session) {
    closeUpstream(s);
    let up: WebSocket;
    try {
      up = new WebSocket(agentWsUrl(s.sid), {
        headers: { 'x-maude-relay': s.secret },
      } as unknown as string[]);
    } catch {
      s.browser?.close(4002, 'agent-unreachable');
      return;
    }
    s.upstream = up;
    up.onopen = () => {
      if (s.upstream !== up) return;
      s.upstreamOpen = true;
      const queued = s.pending;
      s.pending = [];
      for (const f of queued) up.send(f);
    };
    up.onmessage = (ev) => {
      if (s.upstream !== up) return;
      const text =
        typeof ev.data === 'string'
          ? ev.data
          : Buffer.from(ev.data as ArrayBuffer).toString('utf8');
      if (Buffer.byteLength(text) > maxSidecarFrame) {
        s.browser?.close(1009, 'frame-too-large');
        closeUpstream(s);
        return;
      }
      if (text.startsWith('{"t":"reads-reported"')) {
        // The sidecar's own word, on a wire only it and this relay hold: the turn's report landed. Not the
        // browser's business, and never forwarded to it.
        void readReported(s, text);
        return;
      }
      if (text.startsWith('{"t":"writeback"')) readWriteback(s, text);
      else if (text.startsWith('{"t":"hold"')) readHold(s, text);
      sendBrowser(s, text);
    };
    const gone = () => {
      if (s.upstream !== up) return;
      s.upstream = null;
      s.upstreamOpen = false;
      if (!s.stopped) s.browser?.close(4002, 'agent-disconnected');
    };
    up.onclose = gone;
    up.onerror = gone;
  }

  /**
   * A `reads-reported` frame (S2 run-2 R-B2): tell the cell the turn is reported, THEN let the sidecar
   * write back — its proposals must reach a cell that already knows. The ack goes either way: a cell that
   * refused leaves the turn open, and the writeback is then held there, which is the safe side.
   */
  async function readReported(s: Session, text: string) {
    let n: unknown;
    try {
      n = (JSON.parse(text) as { n?: unknown }).n;
    } catch {
      return;
    }
    let ok = false;
    try {
      ok =
        (await authority()?.turn({ sid: s.sid, subject: s.subject, phase: 'reported' }))?.ok ===
        true;
    } catch {
      /* the cell did not answer: the turn stays open there */
    }
    if (!ok) audit(s, 'agent-refused', 'turn report not taken by the cell');
    sendUpstream(s, JSON.stringify({ t: 'reads-ack', n: typeof n === 'number' ? n : 0, ok }));
  }

  /** A `writeback` frame: audit every outcome, remember what is HELD for the person's confirmation. */
  function readWriteback(s: Session, text: string) {
    let frame: { outcomes?: unknown; held?: unknown };
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    s.lastWriteback = now();
    const outcomes = Array.isArray(frame.outcomes) ? frame.outcomes.slice(0, 25) : [];
    for (const o of outcomes as Array<Record<string, unknown>>) {
      const what = typeof o?.what === 'string' ? o.what.slice(0, 160) : '?';
      const status = typeof o?.status === 'string' ? o.status.slice(0, 16) : '?';
      const code = typeof o?.code === 'string' ? ` ${o.code.slice(0, 24)}` : '';
      audit(
        s,
        what.startsWith('delete:') && status === 'accepted' ? 'agent-delete' : 'agent-write',
        `${status} ${what}${code}`
      );
    }
    const held = Array.isArray(frame.held) ? frame.held.slice(0, 200) : [];
    for (const h of held as Array<Record<string, unknown>>) {
      if (h?.kind === 'delete' && typeof h.rel === 'string' && h.rel.length <= 512)
        s.held.add(h.rel);
    }
    noteHolds(s, held);
  }

  /** A `hold` frame: the sidecar's standing list of what it did not load or the cell held. */
  function readHold(s: Session, text: string) {
    let frame: { held?: unknown };
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    noteHolds(s, Array.isArray(frame.held) ? frame.held.slice(0, MAX_HOLDS) : []);
  }

  /** Remember the held instruction files / cross-canvas writes the sidecar named (shape-checked, bounded). */
  function noteHolds(s: Session, rows: unknown[]) {
    const strs = (v: unknown) =>
      Array.isArray(v) &&
      v.length <= 200 &&
      v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 512)
        ? (v as string[])
        : null;
    for (const h of rows as Array<Record<string, unknown>>) {
      if (!h || typeof h.kind !== 'string' || !HOLD_KINDS.has(h.kind)) continue;
      if (typeof h.rel !== 'string' || !h.rel || h.rel.length > 512) continue;
      const kind = h.kind as Hold['kind'];
      const hold: Hold = { kind, rel: h.rel };
      if (kind === 'instruction') {
        if (typeof h.sha256 !== 'string' || !SHA_RE.test(h.sha256)) continue;
        hold.sha256 = h.sha256;
      } else {
        const destinations = strs(h.destinations);
        const sources = strs(h.sources);
        if (!destinations?.length || !sources) continue;
        hold.destinations = destinations;
        hold.sources = sources;
      }
      if (s.holds.size >= MAX_HOLDS && !s.holds.has(`${kind}:${h.rel}`)) continue;
      s.holds.set(`${kind}:${h.rel}`, hold);
    }
  }

  // ------------------------------------------------------------------ stopping

  /** Why a session ends when the hub will not mint for it: the person is told the true one. */
  const endReasonFor = (reason: string | undefined): string =>
    reason === 'revoked' ? 'revoked' : reason === 'link-guests' ? 'link-guests' : 'role-changed';

  async function stopSession(
    s: Session,
    reason: string,
    opts: { sync?: boolean; code?: number } = {}
  ): Promise<void> {
    if (s.stopped) return;
    s.stopped = true;
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
    // A person ending their own session gets their last turn written back first. A session ended for a
    // lost role does not: the person may no longer write.
    if (opts.sync && s.upstream && s.upstreamOpen) {
      const before = s.lastWriteback;
      try {
        s.upstream.send(JSON.stringify({ t: 'sync' }));
      } catch {
        /* closing */
      }
      const deadline = now() + syncWaitMs;
      while (s.lastWriteback === before && now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
    }
    // Revoke BEFORE telling the agent host: from here on the gate refuses every write the session makes.
    try {
      await authority()?.revoke(s.sid, reason);
    } catch {
      /* the gate re-reads the role anyway; the stop below still happens */
    }
    await postAgent(`/sessions/${encodeURIComponent(s.sid)}/stop`, {}, 10_000);
    const ws = s.browser;
    s.browser = null;
    try {
      ws?.close(opts.code ?? 4000, reason);
    } catch {
      /* closed */
    }
    closeUpstream(s);
    sessions.delete(s.sid);
    if (bySubject.get(s.subject) === s.sid) bySubject.delete(s.subject);
    audit(s, 'agent-stop', reason);
  }

  async function refresh(s: Session) {
    if (s.stopped) return;
    const minted = await authority()?.mint({ sid: s.sid, subject: s.subject });
    if (!minted?.ok) {
      // the person can no longer run an agent, the session was revoked, or the project now has a
      // canvas-only audience (DDR-253 amendment)
      await stopSession(s, endReasonFor(minted?.reason), { code: 4003 });
      return;
    }
    const r = await postAgent(
      `/sessions/${encodeURIComponent(s.sid)}/token`,
      { agentToken: minted.token },
      15_000
    );
    if (r.status >= 200 && r.status < 300 && r.body?.ok !== false) {
      s.refreshFailures = 0;
      return;
    }
    // a token that cannot reach the sidecar is a session that is about to lose its writes: two misses end it
    s.refreshFailures += 1;
    if (s.refreshFailures >= 2) await stopSession(s, 'token-refresh-failed', { code: 4005 });
  }

  // --------------------------------------------------------------------- HTTP

  function guard(
    req: Request,
    { post }: { post: boolean }
  ): { who: { subject: string; role: string } } | { res: Response } {
    if (!options.enabled()) return { res: refuse(403, 'agents-disabled') };
    if (!authority()) return { res: refuse(403, 'agents-unconfigured') };
    const who = identify(req, env);
    if (!who) return { res: refuse(401, 'no-session') };
    if (post && !cellOriginOk(req, env)) return { res: refuse(403, 'cross-origin') };
    return { who };
  }

  async function readBody(req: Request): Promise<Record<string, unknown> | null> {
    try {
      const text = await req.text();
      if (text.length > 8192) return null;
      const body = JSON.parse(text);
      return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    } catch {
      return null;
    }
  }

  const status = async (req: Request): Promise<Response> => {
    if (!options.enabled() || !authority()) return json(200, { enabled: false, canSummon: false });
    const who = identify(req, env);
    let canSummon = who ? roleCanSummon(who.role) : false;
    // DDR-253 amendment: a person who could start the AI is told when a canvas-only audience stops them.
    // Only asked of someone the claim already lets summon; the hub's answer can only take that away — and an
    // answer that never came (the role lookup failed) takes it away too: the panel offers no Start it cannot
    // honour (S2 run 5, D5-7; the start path re-asks the hub anyway).
    let blocked: 'link-guests' | undefined;
    if (who && canSummon) {
      const live = await authority()!.role(who.subject);
      if (!live) canSummon = false;
      else if (live.blocked === 'link-guests') {
        canSummon = false;
        blocked = 'link-guests';
      }
    }
    const own = who ? sessions.get(bySubject.get(who.subject) ?? '') : undefined;
    return json(200, {
      enabled: true,
      canSummon,
      ...(blocked ? { blocked } : {}),
      // The cell cannot know whether this person saved a key: keys live with the control plane (Decision 3),
      // never here. The Start step finds out there and says so; the panel treats `hasKey` as unknown.
      hasKey: null,
      keyKnownByCell: false,
      session:
        own && !own.stopped
          ? { sessionId: own.sid, provider: own.provider, startedAt: own.startedAt }
          : null,
    });
  };

  const start = async (req: Request): Promise<Response> => {
    const g = guard(req, { post: true });
    if ('res' in g) return g.res;
    const { subject, role } = g.who;
    if (!roleCanSummon(role)) return refuse(403, 'role');
    const body = await readBody(req);
    if (!body) return refuse(400, 'bad-request');
    const provider = body.provider;
    if (typeof provider !== 'string' || !PROVIDER_RE.test(provider))
      return refuse(400, 'bad-provider');
    const claims = decodeTicket(body.ticket, now());
    if (!claims) return refuse(400, 'bad-ticket');
    if (claims.provider !== provider) return refuse(400, 'ticket-provider');
    // B-1: a ticket is one person's key. It starts a session only for the person it was minted for; a
    // link carrying someone else's ticket (or an old ticket that names nobody) is refused, before any
    // token is minted. One fixed reason: it says nothing about whose ticket it was.
    if (claims.email === null || claims.email !== subject.trim().toLowerCase()) {
      return refuse(403, 'ticket-account');
    }
    const ticket = body.ticket as string;

    // one live session per person; a session id belongs to whoever first registered it
    const mine = bySubject.get(subject);
    if (mine && sessions.has(mine)) {
      return refuse(409, 'already-running', { sessionId: mine });
    }
    if (sessions.has(claims.sid)) return refuse(409, 'session-id-taken');
    const t = now();
    const recent = (startLog.get(subject) ?? []).filter((x) => t - x < startWindowMs);
    if (recent.length >= startBurst) {
      startLog.set(subject, recent);
      return refuse(429, 'rate-limited');
    }
    recent.push(t);
    startLog.set(subject, recent);

    const minted = await authority()!.mint({ sid: claims.sid, subject });
    if (!minted.ok) {
      audit({ sid: claims.sid, subject }, 'agent-refused', `start ${minted.reason}`);
      // `link-guests`: the project has a canvas-only audience, so no agent runs (DDR-253 amendment).
      return refuse(
        minted.reason === 'role' || minted.reason === 'link-guests' ? 403 : 502,
        minted.reason
      );
    }
    const secret = randomSecret();
    const s: Session = {
      sid: claims.sid,
      subject,
      provider,
      secret,
      startedAt: t,
      stopped: false,
      browser: null,
      upstream: null,
      upstreamOpen: false,
      pending: [],
      held: new Set(),
      holds: new Map(),
      nonces: new Map(),
      timer: null,
      refreshFailures: 0,
      lastWriteback: 0,
    };
    // Registered BEFORE the call: a second start by the same person during the rollout window is refused.
    sessions.set(s.sid, s);
    bySubject.set(subject, s.sid);

    const r = await postAgent(
      '/sessions/start',
      { ticket, sessionId: s.sid, provider, agentToken: minted.token },
      startTimeoutMs
    );
    if (!(r.status >= 200 && r.status < 300) || r.body?.ok !== true) {
      const reason =
        typeof r.body?.reason === 'string' && REASON_RE.test(r.body.reason as string)
          ? (r.body.reason as string)
          : 'agent-unavailable';
      sessions.delete(s.sid);
      bySubject.delete(subject);
      s.stopped = true;
      await authority()!
        .revoke(s.sid, 'start-failed')
        .catch(() => {});
      audit(s, 'agent-refused', `start ${reason}`);
      return refuse(reason === 'agent-unavailable' ? 502 : 409, reason);
    }
    s.timer = setInterval(() => void refresh(s), refreshMs);
    (s.timer as unknown as { unref?: () => void }).unref?.();
    audit(s, 'agent-start', provider);
    return json(200, {
      ok: true,
      sessionId: s.sid,
      provider,
      ws: `${AGENT_WS_PATH}?sid=${encodeURIComponent(s.sid)}`,
    });
  };

  const stop = async (req: Request): Promise<Response> => {
    const g = guard(req, { post: true });
    if ('res' in g) return g.res;
    const sid = bySubject.get(g.who.subject);
    const s = sid ? sessions.get(sid) : undefined;
    if (!s) return json(200, { ok: true, stopped: false });
    await stopSession(s, 'stopped', { sync: true });
    return json(200, { ok: true, stopped: true });
  };

  const confirm = async (req: Request): Promise<Response> => {
    const g = guard(req, { post: true });
    if ('res' in g) return g.res;
    const { subject, role } = g.who;
    if (!roleCanSummon(role)) return refuse(403, 'role');
    const body = await readBody(req);
    if (!body) return refuse(400, 'bad-request');
    const action = body.action ?? 'delete';
    if (action !== 'delete' && action !== 'instruction' && action !== 'cross-canvas')
      return refuse(400, 'bad-action');
    const rel = body.rel;
    if (typeof rel !== 'string' || !rel || rel.length > 512) return refuse(400, 'bad-rel');
    const sid = bySubject.get(subject);
    const s = sid ? sessions.get(sid) : undefined;
    if (!s || s.stopped) return refuse(404, 'no-session');
    // Only something the sidecar actually reported HELD can be confirmed: no pre-signing arbitrary files.
    const hold = action === 'delete' ? undefined : s.holds.get(`${action}:${rel}`);
    if (action === 'delete' ? !s.held.has(rel) : !hold) return refuse(409, 'not-held');
    const ref = hold
      ? {
          rel,
          kind: hold.kind,
          sha256: hold.sha256,
          destinations: hold.destinations,
          sources: hold.sources,
        }
      : { rel };
    if (body.description === undefined) {
      const d = await authority()!.describe({ sid: s.sid, subject, ...ref });
      return d.ok
        ? json(200, { ok: true, rel, description: d.description })
        : refuse(409, d.reason);
    }
    if (typeof body.description !== 'string') return refuse(400, 'bad-description');
    const c = await authority()!.confirm({
      sid: s.sid,
      subject,
      ...ref,
      description: body.description,
    });
    if (!c.ok) {
      audit(s, 'agent-refused', `confirm ${c.reason}`);
      return refuse(c.reason === 'description-changed' ? 409 : 403, c.reason);
    }
    s.nonces.set(c.nonce, { rel, exp: now() + NONCE_TTL_MS, ...(hold ? { kind: hold.kind } : {}) });
    audit(s, hold ? 'agent-write' : 'agent-delete', `confirmed ${action} ${rel.slice(0, 200)}`);
    return json(200, { ok: true, rel, description: c.description, nonce: c.nonce });
  };

  // ---------------------------------------------------------------- WebSocket

  /**
   * The `/_ws/agent` upgrade. Returns a Response to answer with, or `undefined` once upgraded (the shape
   * Bun's `fetch` wants). Order: flag → vouched identity → ORIGIN → role (the proxy's claim AND the hub's
   * live answer) → the caller's OWN session.
   */
  async function upgrade(req: Request, srv: Server<unknown>): Promise<Response | undefined> {
    if (!options.enabled() || !authority()) return new Response('not found', { status: 404 });
    const who = identify(req, env);
    if (!who) return new Response('unauthorized', { status: 401 });
    if (!cellOriginOk(req, env))
      return new Response('cross-origin socket refused', { status: 403 });
    if (!roleCanSummon(who.role)) return new Response('forbidden', { status: 403 });
    const live = await authority()!.role(who.subject);
    if (!live?.canSummon) return new Response('forbidden', { status: 403 });
    const sid = new URL(req.url).searchParams.get('sid') ?? '';
    const s = SID_RE.test(sid) ? sessions.get(sid) : undefined;
    // Someone else's session is answered exactly like one that does not exist (D-S9).
    if (!s || s.stopped || s.subject !== who.subject)
      return new Response('not found', { status: 404 });
    const data: AgentWsData = {
      kind: 'agent',
      id: crypto.randomUUID(),
      sid: s.sid,
      subject: who.subject,
      chain: Promise.resolve(),
    };
    return srv.upgrade(req, { data } as never)
      ? undefined
      : new Response('upgrade failed', { status: 400 });
  }

  async function onBrowserFrame(ws: ServerWebSocket<AgentWsData>, raw: string | Buffer) {
    const s = sessions.get(ws.data.sid);
    if (!s || s.stopped || s.browser !== ws) return;
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    if (Buffer.byteLength(text) > maxBrowserFrame) {
      ws.close(1009, 'frame-too-large');
      return;
    }
    // PER FRAME: the person's role NOW, from the hub. A downgrade ends the session on this very frame.
    const live = await authority()!.role(s.subject);
    if (!live?.canSummon) {
      await stopSession(s, live?.blocked === 'link-guests' ? 'link-guests' : 'role-changed', {
        code: 4003,
      });
      return;
    }
    if (s.stopped) return;
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.t !== 'string')
        throw new Error('shape');
      frame = parsed;
    } catch {
      ws.send(errorFrame('bad-frame', 'a frame is a JSON object with a string t'));
      return;
    }
    const t = frame.t as string;
    if (!BROWSER_FRAMES.has(t)) {
      ws.send(errorFrame('unknown-frame', 'that frame is not one the agent takes'));
      return;
    }
    if (t === 'apply-delete') {
      const rel = frame.rel;
      const nonce = frame.nonce;
      const minted = typeof nonce === 'string' ? s.nonces.get(nonce) : undefined;
      // The nonce must be one THIS relay minted, for THIS file, still fresh, and the file must still be
      // held. It is spent here; the cell's gate verifies and spends the signed nonce again.
      const valid =
        typeof rel === 'string' &&
        typeof nonce === 'string' &&
        minted !== undefined &&
        minted.kind === undefined &&
        minted.rel === rel &&
        minted.exp > now() &&
        s.held.has(rel);
      if (typeof nonce === 'string') s.nonces.delete(nonce);
      if (!valid) {
        audit(s, 'agent-refused', 'apply-delete without a confirmed nonce');
        ws.send(errorFrame('apply-delete-refused', 'That deletion was not confirmed.'));
        return;
      }
      s.held.delete(rel as string);
      sendUpstream(s, JSON.stringify({ t: 'apply-delete', rel, nonce }));
      return;
    }
    if (t === 'apply-hold') {
      const { rel, nonce, kind } = frame as { rel?: unknown; nonce?: unknown; kind?: unknown };
      const minted = typeof nonce === 'string' ? s.nonces.get(nonce) : undefined;
      // The same discipline as a deletion: a nonce THIS relay minted, for THIS kind and file, still fresh,
      // and the thing must still be held. A cross-canvas nonce is verified and spent again by the cell.
      const valid =
        (kind === 'instruction' || kind === 'cross-canvas') &&
        typeof rel === 'string' &&
        typeof nonce === 'string' &&
        minted !== undefined &&
        minted.kind === kind &&
        minted.rel === rel &&
        minted.exp > now() &&
        s.holds.has(`${kind}:${rel}`);
      if (typeof nonce === 'string') s.nonces.delete(nonce);
      if (!valid) {
        audit(s, 'agent-refused', 'apply-hold without a confirmed nonce');
        ws.send(errorFrame('apply-hold-refused', 'That was not confirmed.'));
        return;
      }
      s.holds.delete(`${kind}:${rel}`);
      sendUpstream(s, JSON.stringify({ t: 'apply-hold', kind, rel, nonce }));
      return;
    }
    if (t === 'prompt') {
      // S2 run-2 R-B2 — the turn OPENS here, at the cell, BEFORE the agent hears the prompt: while it is
      // open the cell reads the session as having read every canvas, and the agent's own reports cannot
      // close it. A cell that cannot say it is open is a cell that cannot hold: the prompt goes nowhere.
      const opened = await authority()!.turn({ sid: s.sid, subject: s.subject, phase: 'open' });
      if (s.stopped) return;
      if (!opened.ok) {
        audit(s, 'agent-refused', `prompt: turn not opened ${opened.reason}`);
        ws.send(errorFrame('turn-refused', 'The AI could not start on that message. Try again.'));
        return;
      }
    }
    sendUpstream(s, JSON.stringify(frame));
  }

  const websocket: WebSocketHandler<AgentWsData> = {
    open(ws) {
      const s = sessions.get(ws.data.sid);
      if (!s || s.stopped || s.subject !== ws.data.subject) {
        ws.close(4004, 'no-session');
        return;
      }
      if (s.browser && s.browser !== ws) s.browser.close(4001, 'superseded');
      s.browser = ws;
      connectUpstream(s);
    },
    message(ws, raw) {
      ws.data.chain = ws.data.chain
        .then(() => onBrowserFrame(ws, raw as string | Buffer))
        .catch(() => {
          try {
            ws.close(1011, 'relay-error');
          } catch {
            /* closed */
          }
        });
    },
    close(ws) {
      const s = sessions.get(ws.data.sid);
      if (!s || s.browser !== ws) return;
      // The session lives on (a reload re-attaches); only this socket's upstream goes.
      s.browser = null;
      closeUpstream(s);
    },
    drain() {},
  };

  return {
    routes: { status, start, stop, confirm },
    upgrade,
    websocket,
    /** Test and shutdown seam. */
    sessions,
    stopAll: async (reason = 'shutdown') => {
      for (const s of [...sessions.values()]) await stopSession(s, reason);
    },
    stopSession,
    refresh,
  };
}

export type AgentRelay = ReturnType<typeof createAgentRelay>;

/**
 * Compose the relay's socket handler under the server's existing one: a socket the relay opened
 * (`data.kind === 'agent'`) goes to it, every other socket to `base`, unchanged.
 */
export function withAgentSockets<T>(
  base: WebSocketHandler<T>,
  agent: WebSocketHandler<AgentWsData>
): WebSocketHandler<T> {
  const isAgent = (ws: ServerWebSocket<unknown>) =>
    (ws.data as { kind?: string } | undefined)?.kind === 'agent';
  const a = agent as unknown as WebSocketHandler<unknown>;
  const b = base as unknown as WebSocketHandler<unknown>;
  return {
    ...base,
    open: (ws: ServerWebSocket<unknown>) => (isAgent(ws) ? a.open?.(ws) : b.open?.(ws)),
    message: (
      ws: ServerWebSocket<unknown>,
      m: Parameters<NonNullable<WebSocketHandler<unknown>['message']>>[1]
    ) => (isAgent(ws) ? a.message?.(ws, m) : b.message?.(ws, m)),
    close: (ws: ServerWebSocket<unknown>, c: number, r: string) =>
      isAgent(ws) ? a.close?.(ws, c, r) : b.close?.(ws, c, r),
    drain: (ws: ServerWebSocket<unknown>) => (isAgent(ws) ? a.drain?.(ws) : b.drain?.(ws)),
  } as unknown as WebSocketHandler<T>;
}

/** The cell's flag: workspace mode, `MAUDE_AGENTS_ENABLED=1`, and the hub's loopback hop handed over. */
export function agentsEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isWorkspaceMode(env) &&
    env.MAUDE_AGENTS_ENABLED === '1' &&
    !!env.MAUDE_AGENT_CONTROL_URL &&
    !!env.MAUDE_AGENT_CONTROL_TOKEN
  );
}

export function createAgentRelayFromEnv(env: NodeJS.ProcessEnv = process.env): AgentRelay {
  const enabled = () => agentsEnabledFromEnv(env);
  const authority = enabled()
    ? createControlAuthority({
        url: env.MAUDE_AGENT_CONTROL_URL as string,
        token: env.MAUDE_AGENT_CONTROL_TOKEN as string,
      })
    : null;
  return createAgentRelay({
    enabled,
    authority,
    env,
    agentBase: env.MAUDE_AGENT_URL || DEFAULT_AGENT_BASE,
  });
}
