// One person-session of the cloud agent, as a state machine with no Cloudflare in it (plan
// feature-cloud-cell-agent-byok, Task 2.2; DDR-253 §1; S1 D-B3, D-B4, D-S4, D-S8, A-N2).
//
// WHAT IT OWNS. A Durable Object keyed by `project:sessionId` holds exactly one of these. It
//   - redeems the one-time ticket for the person's key and keeps the key and the agent token in
//     THIS OBJECT'S MEMORY ONLY (a JS field). Storage gets a few ids and a phase, never a secret;
//   - starts the container with the exact allow-listed env (`session-config.mjs`) and
//     `enableInternet:false`;
//   - judges every outbound request of the container through `gate()`, handing the gate the key
//     and the token for the length of that call;
//   - re-asks the control plane (`keyStatus`) at least every 60 s before a provider request and
//     ends the session on anything but `active`;
//   - ends the session on kill switch, lifetime, idle, an explicit stop, or loss of the key.
//
// IF THE OBJECT IS EVICTED the key is gone and cannot come back: it was never written anywhere. A
// fresh instance finds `phase: active|starting` in storage, knows it did not start it, destroys the
// container and marks the session ended (`recover`). The relay sees `session-lost`/`session-ended`
// and starts a NEW session with a NEW ticket. That is the design: a persisted plaintext key would
// buy a resume nobody asked for at the price of a key at rest next to the agent's disk. A deploy of
// this Worker evicts every object, so a deploy (and therefore the kill switch, which is a var) ends
// every live session by construction.
//
// A SESSION STARTS ONCE. `phase` only moves idle -> starting -> active -> ended. An ended session
// never restarts, so a container disk is never reused for another person or another run (D-B3, A-N2).
//
// CEILINGS (Task 2.6, plan Decision 6). Four clocks, none of which the agent can move:
//   - LIFETIME: 4 h from the container start, whatever happens;
//   - IDLE: 10 min since the PERSON last did something. Only a `prompt` frame of theirs (seen on the
//     relay's socket, `acp-tap.mjs`) THAT THE SIDECAR TOOK (its `turn-start` frame; a prompt answered
//     `busy` or `checkout-failed` spent nothing and counts for nothing, R-S3) or the end of the turn it
//     started counts. The agent's own
//     provider and cell traffic, health probes and token refreshes do not: an agent can generate
//     traffic forever, a person cannot be impersonated on a socket whose secret the container never
//     holds (A-S2);
//   - TURN: one prompt may run `TURN_MAX_MS`. At the deadline the Worker sends the sidecar a `cancel`;
//     if no `turn-end` follows within the grace, the session is ended instead;
//   - METER: a request rate and a token ceiling at the gate (`session-meter.mjs`).
// Every end reports to the control plane's `AGENT_USAGE.sessionStop` (hours and counts, never content).
// After an idle stop there is nothing left to sleep: a session never restarts (D-B3), so "sleep after
// idle" is the container being destroyed.
//
// Everything outside the object is a dependency (`deps`), so the tests drive this with a fake
// container, a fake handout and a fake clock.

import { tapSockets } from './acp-tap.mjs';
import { gate } from './egress-gate.mjs';
import {
  AGENT_PORT,
  AGENT_TOKEN_RE,
  agentKilled,
  assertAgentEnv,
  buildAgentEnv,
  IDLE_AFTER_MS,
  MAX_LIFETIME_MS,
  normalizeProvider,
  PROJECT_RE,
  parseTicketClaims,
  RELAY_SECRET_RE,
  SESSION_ID_RE,
  START_ATTEMPT_MS,
  START_BACKOFF_MS,
  STATUS_TTL_MS,
  safeReason,
  TICKET_RE,
  TRANSIENT_START_RE,
  TURN_CANCEL_GRACE_MS,
  TURN_MAX_MS,
} from './session-config.mjs';
import { createMeter } from './session-meter.mjs';

const META_KEY = 'agent:meta';
const ZONE_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

const fail = (reason) => ({ ok: false, reason });

/** workerd's pair, or `null` where there is none (the tests inject theirs). */
function defaultSocketPair() {
  if (typeof globalThis.WebSocketPair !== 'function') return null;
  const pair = new globalThis.WebSocketPair();
  return [pair[0], pair[1]];
}
const defaultUpgraded = (client) => new Response(null, { status: 101, webSocket: client });
const defaultTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id),
};

/** The gate's own refusal shape, for the cases decided before the gate runs. */
function refused(reason, status = 403) {
  return new Response(
    JSON.stringify({
      error: {
        type: 'gate_refused',
        message: 'The egress gate refused this request.',
        reason,
      },
    }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-maude-gate': 'refused',
      },
    }
  );
}

export class AgentSessionCore {
  #d;
  #meta = null;
  #ready = null;
  // The only places a secret lives. Never stored, never logged, never in a response.
  #key = null;
  #keyVersion = null;
  #token = null;
  #account = null;
  #statusAt = 0;
  #statusTtlMs = STATUS_TTL_MS;
  #statusFlight = null;
  #startedAtMs = 0;
  // Ceilings (Task 2.6). In memory only: an evicted object has no key, so its session is over anyway.
  #meter = null;
  #tap = null;
  #turn = null; // { startedAt, timer, cancelTimer } while a prompt of the person's is running
  #turns = 0;
  #lastPersonAt = 0;
  #idleTimer = null;
  // Settles when `start()` returns (any way), so a request that arrives mid-start can wait for it.
  #startFlight = null;

  /**
   * @param {object} deps
   * @param {object} deps.env          Worker env: AI_KEY_HANDOUT, CELLS, CELL_ZONE, AGENT_KILL
   * @param {object} deps.storage      DO storage: `get(key)`, `put(key, value)`
   * @param {object} deps.container    `{ startAndWait({ ports, startOptions }), fetch(request, port),
   *                                     destroy(), running() }`
   * @param {Function} [deps.schedule] `(seconds, methodName)`, the lifetime timer
   * @param {object} [deps.timers]     `{ set(fn, ms), clear(id) }`, the in-memory turn and idle timers
   * @param {Function} [deps.socketPair] `() => [client, server]` WebSocket pair (workerd's by default)
   * @param {Function} [deps.upgraded]  `(client) => Response`, the 101 that hands `client` to the relay
   * @param {Function} [deps.now] @param {Function} [deps.sleep] @param {Function} [deps.log]
   * @param {Function} [deps.gateFn]   the gate (injected by tests)
   * @param {Function} [deps.fetch]    the provider fetch (the real one unless a test injects)
   * @param {object} [deps.meter]      admit/record hooks for the gate; made per session by default
   */
  constructor(deps) {
    this.#d = {
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (entry) => console.log(JSON.stringify(entry)),
      gateFn: gate,
      schedule: async () => {},
      timers: defaultTimers,
      socketPair: defaultSocketPair,
      upgraded: defaultUpgraded,
      backoff: START_BACKOFF_MS,
      // An absent dependency keeps its default (a `touch: undefined` must not delete it).
      ...Object.fromEntries(Object.entries(deps).filter(([, v]) => v !== undefined)),
    };
  }

  // ---------------------------------------------------------------- state

  /** Load the persisted phase once; a session this instance did not start is over. */
  recover() {
    this.#ready ??= (async () => {
      const stored = await this.#d.storage.get(META_KEY);
      this.#meta = stored && typeof stored === 'object' ? { ...stored } : { phase: 'idle' };
      if (this.#meta.phase === 'starting' || this.#meta.phase === 'active') {
        // A fresh instance has no key. The session cannot continue, and its container must not.
        await this.#end('session-lost');
      }
    })();
    return this.#ready;
  }

  async #persist() {
    await this.#d.storage.put(META_KEY, { ...this.#meta });
  }

  /** Forget every secret, mark the session over, destroy the container. Idempotent. */
  async #end(reason) {
    this.#key = null;
    this.#keyVersion = null;
    this.#token = null;
    this.#account = null;
    this.#statusFlight = null;
    this.#stopClocks();
    const wasOver = this.#meta.phase === 'ended';
    if (!wasOver) {
      this.#meta = {
        ...this.#meta,
        phase: 'ended',
        endedAt: this.#d.now(),
        endReason: safeReason(reason, 'ended'),
      };
      await this.#persist();
    }
    try {
      await this.#d.container.destroy();
    } catch {
      // already gone
    }
    if (!wasOver) this.#event('end', safeReason(reason, 'ended'));
    if (!wasOver && this.#meta.redeemed === true) await this.#report(reason);
  }

  /** Hours and counts to the control plane, once, after everything secret is gone. Never throws. */
  async #report(reason) {
    const usage = this.#d.env?.AGENT_USAGE;
    if (!usage || typeof usage.sessionStop !== 'function') return;
    const snap = this.#meter?.snapshot() ?? {};
    try {
      await usage.sessionStop({
        sessionId: this.#meta.sessionId,
        reason: safeReason(reason, 'ended'),
        turns: this.#turns,
        refusals: snap.refusals ?? {},
        tokensEst: snap.tokensEst ?? 0,
      });
    } catch {
      // The control plane sweeps an unreported session at its lifetime ceiling.
    }
  }

  /** Clear every in-memory clock and close the relay's socket. Idempotent. */
  #stopClocks() {
    const { timers } = this.#d;
    if (this.#idleTimer !== null) timers.clear(this.#idleTimer);
    this.#idleTimer = null;
    if (this.#turn) {
      if (this.#turn.timer !== null) timers.clear(this.#turn.timer);
      if (this.#turn.cancelTimer !== null) timers.clear(this.#turn.cancelTimer);
    }
    this.#turn = null;
    const tap = this.#tap;
    this.#tap = null;
    try {
      tap?.close();
    } catch {
      // already closed
    }
  }

  #event(event, reason) {
    try {
      this.#d.log({
        agent: 'session',
        event,
        reason,
        provider: this.#meta?.provider ?? null,
        session: this.#meta?.sessionId ?? null,
      });
    } catch {
      // a broken sink must not break a session
    }
  }

  /** Phase and ids, for tests and `health`. No secret, ever. */
  async info() {
    await this.recover();
    const { phase, project, sessionId, provider, endReason } = this.#meta;
    return { phase, project, sessionId, provider, endReason };
  }

  // ---------------------------------------------------------------- start

  /**
   * `POST /sessions/start`. `project` comes from the cells Worker's identity of the calling cell,
   * never from `body`.
   */
  start(body, project) {
    // A second call while one is in flight is answered by the state machine (`session-exists`).
    if (this.#startFlight) return this.#start(body, project);
    let settle;
    this.#startFlight = new Promise((resolve) => {
      settle = resolve;
    });
    return this.#start(body, project).finally(() => {
      this.#startFlight = null;
      settle();
    });
  }

  async #start(body, project) {
    await this.recover();
    const env = this.#d.env;
    if (agentKilled(env)) return fail('killed');

    const provider = normalizeProvider(body?.provider);
    const ok =
      body &&
      typeof body === 'object' &&
      provider &&
      typeof project === 'string' &&
      PROJECT_RE.test(project) &&
      typeof body.sessionId === 'string' &&
      SESSION_ID_RE.test(body.sessionId) &&
      typeof body.ticket === 'string' &&
      TICKET_RE.test(body.ticket) &&
      typeof body.agentToken === 'string' &&
      AGENT_TOKEN_RE.test(body.agentToken);
    if (!ok) return fail('bad-request');
    if (this.#meta.phase !== 'idle') return fail('session-exists');

    // The ticket must be for THIS project, session and provider before it is spent. A ticket that
    // belongs to someone else is refused unburnt, so a confused or hostile relay costs the person
    // nothing. `redeem` re-verifies the signature; the payload it accepted is this payload.
    const claims = parseTicketClaims(body.ticket);
    if (
      !claims ||
      claims.projectId !== project ||
      claims.sessionId !== body.sessionId ||
      normalizeProvider(claims.provider) !== provider
    ) {
      return fail('ticket-mismatch');
    }

    this.#meta = {
      phase: 'starting',
      project,
      sessionId: body.sessionId,
      provider,
      startedAt: this.#d.now(),
    };
    await this.#persist();

    let res;
    try {
      res = await env.AI_KEY_HANDOUT.redeem(body.ticket);
    } catch {
      return this.#abort('handout-unavailable');
    }
    if (res?.ok !== true) return this.#abort(safeReason(res?.reason, 'redeem-failed'));
    // The control plane opened this session's hour row when it handed the key out. Remember that as a
    // plain flag (in memory now, persisted with the next write), so every end from here on reports,
    // a provider mismatch and a recovered instance included.
    this.#meta = { ...this.#meta, redeemed: true };
    if (typeof res.key !== 'string' || !res.key || normalizeProvider(res.provider) !== provider) {
      return this.#abort('provider-mismatch');
    }
    this.#key = res.key;
    this.#keyVersion = res.keyVersion;
    this.#account = claims.accountId;
    this.#token = body.agentToken;
    this.#statusAt = this.#d.now();
    this.#statusTtlMs = Math.min(
      STATUS_TTL_MS,
      Number.isFinite(res.statusTtlSec) && res.statusTtlSec > 0
        ? res.statusTtlSec * 1000
        : STATUS_TTL_MS
    );

    this.#meter =
      this.#d.meter ??
      createMeter({
        now: this.#d.now,
        onKeyRejected: () => {
          // The provider said 401 to the person's own key: end now, the control plane counts a strike.
          if (this.#meta.phase === 'active' || this.#meta.phase === 'starting') {
            void this.#end('key-rejected').catch(() => {});
          }
        },
      });
    const envVars = buildAgentEnv({ provider, sessionId: body.sessionId });
    assertAgentEnv(envVars, provider);
    const startOptions = { envVars, enableInternet: false };
    const gen = this.#meta;
    await this.#persist(); // `redeemed`, before the slow part: an evicted object still reports its end

    let started = false;
    const waits = this.#d.backoff;
    for (let attempt = 0; attempt <= waits.length; attempt++) {
      try {
        await this.#d.container.startAndWait({ ports: [AGENT_PORT], startOptions });
        started = true;
        break;
      } catch (e) {
        const transient = TRANSIENT_START_RE.test(String(e?.message ?? e));
        if (!transient || attempt === waits.length) break;
        await this.#d.sleep(waits[attempt]);
        // Stopped, killed or replaced while waiting out the rollout.
        if (this.#meta !== gen || agentKilled(this.#d.env)) break;
      }
    }
    if (this.#meta !== gen) {
      // `stop` ended this session while the container was starting.
      await this.#end('stopped');
      return fail('session-ended');
    }
    if (agentKilled(this.#d.env)) {
      await this.#end('killed');
      return fail('killed');
    }
    if (!started) return this.#abort('container-unavailable');

    this.#startedAtMs = this.#d.now();
    this.#lastPersonAt = this.#startedAtMs; // the person just pressed Start
    this.#meta = { ...this.#meta, phase: 'active', activeAt: this.#startedAtMs };
    await this.#persist();
    this.#armIdle();
    try {
      await this.#d.schedule(Math.ceil(MAX_LIFETIME_MS / 1000), 'lifetimeExpired');
    } catch {
      // the lazy lifetime check on every request still holds
    }
    this.#event('start', 'ok');
    return { ok: true, sessionId: body.sessionId };
  }

  async #abort(reason) {
    await this.#end(reason);
    return fail(reason);
  }

  // ---------------------------------------------------------------- the rest of the API

  /** `POST /sessions/:id/token`. */
  async token(body) {
    await this.recover();
    const gone = await this.#liveCheck();
    if (gone) return fail(gone);
    if (typeof body?.agentToken !== 'string' || !AGENT_TOKEN_RE.test(body.agentToken)) {
      return fail('bad-request');
    }
    this.#token = body.agentToken; // a refresh is the relay's timer, not the person: no idle effect
    return { ok: true };
  }

  /** `POST /sessions/:id/stop`. */
  async stop(reason = 'stopped') {
    await this.recover();
    await this.#end(reason);
    return { ok: true };
  }

  /** The `lifetimeExpired` timer, and the one place idle ends a session. */
  async expire(reason) {
    await this.recover();
    if (this.#meta.phase === 'active' || this.#meta.phase === 'starting') await this.#end(reason);
  }

  /** `GET /sessions/:id/health`. Says only `ok` and `paired` of the container's answer. */
  async health() {
    await this.recover();
    const gone = await this.#liveCheck();
    if (gone) return fail(gone);
    try {
      const res = await this.#d.container.fetch(new Request('http://container/health'), AGENT_PORT);
      if (res.status !== 200) return fail('container-unavailable');
      const j = await res.json();
      return { ok: true, paired: j?.paired === true };
    } catch {
      return fail('container-unavailable');
    }
  }

  /** `GET /sessions/:id/acp`: the relay's WebSocket, proxied to the container's `/acp`. */
  async acp(request) {
    await this.recover();
    if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json(fail('bad-request'), { status: 400 });
    }
    const secret = request.headers.get('x-maude-relay') ?? '';
    if (!RELAY_SECRET_RE.test(secret)) return Response.json(fail('bad-request'), { status: 400 });
    const gone = await this.#liveCheck();
    if (gone) return Response.json(fail(gone), { status: gone === 'killed' ? 503 : 410 });
    // Rebuilt, not forwarded: the upgrade headers and the pairing secret, nothing else.
    const headers = new Headers({ upgrade: 'websocket', 'x-maude-relay': secret });
    for (const name of [
      'connection',
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
    ]) {
      const v = request.headers.get(name);
      if (v !== null && /^[\x20-\x7e]{1,512}$/.test(v)) headers.set(name, v);
    }
    let upstream;
    try {
      const res = await this.#d.container.fetch(
        new Request('http://container/acp', { method: 'GET', headers }),
        AGENT_PORT
      );
      upstream = res.status === 101 ? res.webSocket : null;
    } catch {
      upstream = null;
    }
    // Fail closed: a socket this Worker cannot see into is a session whose idle and turn clocks it
    // cannot keep, which is a ceiling silently off. The relay shows "try again".
    const pair = upstream ? this.#d.socketPair() : null;
    if (!upstream || !pair) return Response.json(fail('container-unavailable'), { status: 503 });
    const [client, server] = pair;
    server.accept();
    upstream.accept();
    // One relay per session: a second upgrade replaces the first.
    this.#tap?.close();
    this.#tap = tapSockets({
      client: server,
      upstream,
      onClientFrame: (t, frame) => {
        // S2 S3: only a prompt with text is the person at work. The sidecar ignores a prompt
        // without text (`if (!text) return`, agent-mode/session.ts), so counting one would let a
        // script in the person's own tab hold a container for 4 h at zero token cost. The test is
        // the sidecar's own (a non-empty string), so every turn the sidecar runs has a turn clock.
        if (t === 'prompt' && typeof frame?.text === 'string' && frame.text.length > 0) {
          this.#onPrompt();
        }
      },
      onUpstreamFrame: (t, frame) => {
        if (t === 'turn-start') this.#turnAccepted();
        else if (t === 'turn-end' || (t === 'attached' && frame?.running === false))
          this.#turnEnded();
        else if (t === 'error' && (frame?.code === 'busy' || frame?.code === 'checkout-failed'))
          this.#promptRefused();
      },
    });
    return this.#d.upgraded(client);
  }

  // ---------------------------------------------------------------- the person's clocks

  /**
   * The person sent a prompt with text. The turn WALL CLOCK starts here (a turn that never reports back is
   * still bounded), but the person's ACTIVITY is not counted yet: the sidecar answers a prompt with `busy`
   * during a turn and `checkout-failed` for a project that did not copy, with no tokens spent, and a script
   * in the person's own tab can send one of those (and an `attach`, answered `attached running:false`)
   * every few minutes for nothing. Activity counts when the sidecar says it took the prompt: `turn-start`
   * (agent-mode/session.ts `runTurn`), which only the container's end of the socket can send (S2 run 2 R-S3).
   */
  #onPrompt() {
    if (this.#meta.phase !== 'active') return;
    if (this.#turn) return; // the sidecar answers a prompt during a turn with `busy`: nothing to count
    const { timers } = this.#d;
    if (this.#idleTimer !== null) timers.clear(this.#idleTimer);
    this.#idleTimer = null;
    this.#turn = {
      startedAt: this.#d.now(),
      timer: timers.set(() => void this.#turnTimeout().catch(() => {}), TURN_MAX_MS),
      cancelTimer: null,
      accepted: false,
    };
  }

  /** The sidecar took the pending prompt: now it is the person at work. */
  #turnAccepted() {
    if (!this.#turn || this.#turn.accepted || this.#meta.phase !== 'active') return;
    this.#turn.accepted = true;
    this.#lastPersonAt = this.#d.now();
    this.#turns++;
  }

  /** The sidecar refused the pending prompt (`busy`, `checkout-failed`): no turn ran, nothing is counted. */
  #promptRefused() {
    if (!this.#turn || this.#turn.accepted || this.#meta.phase !== 'active') return;
    this.#dropTurn(false);
  }

  /** The sidecar finished (or cancelled) the turn: the turn clock stops, the idle clock starts over. */
  #turnEnded() {
    if (!this.#turn || this.#meta.phase !== 'active') return;
    // An `attached running:false` for a prompt that was never accepted is not a turn that ran.
    this.#dropTurn(this.#turn.accepted);
  }

  #dropTurn(counts) {
    const { timers } = this.#d;
    if (this.#turn.timer !== null) timers.clear(this.#turn.timer);
    if (this.#turn.cancelTimer !== null) timers.clear(this.#turn.cancelTimer);
    this.#turn = null;
    if (counts) this.#lastPersonAt = this.#d.now();
    this.#armIdle();
  }

  /** The turn clock ran out: cancel it at the sidecar, and end the session if it does not stop. */
  async #turnTimeout() {
    const turn = this.#turn;
    if (!turn || this.#meta.phase !== 'active' || turn.cancelTimer !== null) return;
    this.#event('turn-timeout', 'cancel');
    const tap = this.#tap;
    const sent = tap?.sendUpstream({ t: 'cancel' }) === true;
    tap?.sendClient({
      t: 'error',
      code: 'turn-timeout',
      message: 'This turn ran past its time limit and was stopped.',
    });
    if (!sent) return this.#end('turn-timeout');
    turn.cancelTimer = this.#d.timers.set(
      () => void this.#end('turn-timeout').catch(() => {}),
      TURN_CANCEL_GRACE_MS
    );
  }

  /** The idle timer: fires when the person has done nothing for `IDLE_AFTER_MS`. */
  #armIdle() {
    const { timers } = this.#d;
    if (this.#idleTimer !== null) timers.clear(this.#idleTimer);
    const wait = Math.max(1, this.#lastPersonAt + IDLE_AFTER_MS - this.#d.now());
    this.#idleTimer = timers.set(() => {
      this.#idleTimer = null;
      if (this.idleExpired()) void this.#end('idle').catch(() => {});
      else if (this.#meta.phase === 'active' && !this.#turn) this.#armIdle();
    }, wait);
  }

  /**
   * Has the person been away for `IDLE_AFTER_MS`? Never true while a turn of theirs is running (the
   * turn clock covers that). Synchronous, for the container class's own alarm loop.
   */
  idleExpired() {
    return (
      this.#meta?.phase === 'active' &&
      !this.#turn &&
      this.#d.now() - this.#lastPersonAt >= IDLE_AFTER_MS
    );
  }

  /**
   * Is the session still allowed to run? Returns a reason when it is not, after ending it.
   * Kill switch, lifetime, a container that is gone, and a phase that is not `active`.
   */
  async #liveCheck() {
    const phase = this.#meta.phase;
    if (phase === 'ended')
      return this.#meta.endReason === 'session-lost' ? 'session-lost' : 'session-ended';
    if (phase !== 'active') return 'not-active';
    if (agentKilled(this.#d.env)) {
      await this.#end('killed');
      return 'killed';
    }
    if (this.#d.now() - this.#startedAtMs >= MAX_LIFETIME_MS) {
      await this.#end('lifetime');
      return 'session-ended';
    }
    // The timers say the same thing; this is the backstop for an object whose timers never ran.
    if (this.idleExpired()) {
      await this.#end('idle');
      return 'session-ended';
    }
    if (this.#turn && this.#d.now() - this.#turn.startedAt >= TURN_MAX_MS + TURN_CANCEL_GRACE_MS) {
      await this.#end('turn-timeout');
      return 'session-ended';
    }
    if (!this.#d.container.running()) {
      await this.#end('container-stopped');
      return 'session-ended';
    }
    return null;
  }

  // ---------------------------------------------------------------- egress

  /**
   * The sidecar starts talking to the cell the moment it boots, which can be before `start()` has
   * seen the container's ports come up. A session whose ticket is already spent and whose start is
   * still running is not "not active" yet: hold the request until the start settles, for at most the
   * start's own retry window. A failed start leaves the phase `ended`, so the check that follows
   * refuses it as before.
   */
  async #awaitStart() {
    const flight = this.#startFlight;
    if (!flight || this.#meta.phase !== 'starting' || this.#meta.redeemed !== true) return;
    const { timers, backoff } = this.#d;
    const bound = backoff.reduce((a, b) => a + b, 0) + START_ATTEMPT_MS;
    let timer = null;
    const expired = new Promise((resolve) => {
      timer = timers.set(resolve, bound);
    });
    try {
      await Promise.race([flight, expired]);
    } finally {
      timers.clear(timer);
    }
  }

  /**
   * One request the container made to an intercepted host. `host` is the registered host that
   * matched, not something read from the request.
   */
  async egress(request, host) {
    await this.recover();
    await this.#awaitStart();
    const gone = await this.#liveCheck();
    if (gone) return refused(gone);
    // S2 S-1: the key's status gates EVERY leg, not only the provider one. A session that only
    // writes to the cell between provider calls must stop within the 60 s window too (kill
    // switch, key removal, per-account disable). A provider leg that fails here falls through:
    // the key is gone, so the gate answers 401 as it always did.
    if (!(await this.#statusFresh()) && host === 'cell.internal') {
      return refused('session-ended');
    }

    const env = this.#d.env;
    const project = this.#meta.project;
    const zone = typeof env.CELL_ZONE === 'string' ? env.CELL_ZONE : '';
    const cellOrigin = ZONE_RE.test(zone) ? `https://${project}.${zone}` : null;
    const session = {
      project,
      provider: this.#meta.provider,
      // A function, so a refreshed token is what the next cell request carries.
      agentToken: () => this.#token,
    };
    return this.#d.gateFn(request, {
      session,
      host,
      keys: (provider) => this.#keyFor(provider),
      fetch: (url, init) => (this.#d.fetch ?? globalThis.fetch)(url, init),
      cellOrigin,
      // The cell is reached through the cells Worker, by the project's own hostname. There is no
      // other route back: the container has no internet and the gate names the project.
      cellFetch: (url, init) => {
        if (!env.CELLS) return Promise.reject(new Error('no cells binding'));
        return env.CELLS.fetch(url, init);
      },
      log: (entry) => this.#d.log({ agent: 'egress', ...entry }),
      meter: this.#meter,
    });
  }

  /** The person's key, if this is the session's provider and the control plane still says so. */
  async #keyFor(provider) {
    if (this.#key === null || provider !== this.#meta.provider) return null;
    if (!(await this.#statusFresh())) return null;
    return this.#key;
  }

  /**
   * True while the control plane vouches for the key: inside the 60 s window, or after a recheck
   * that said `active`. One question is shared by every concurrent caller, whatever leg it is on.
   * False once the session has been ended by a bad status (or has no key to check).
   */
  async #statusFresh() {
    if (this.#key === null) return false;
    if (this.#d.now() - this.#statusAt < this.#statusTtlMs) return true;
    this.#statusFlight ??= this.#recheck().finally(() => {
      this.#statusFlight = null;
    });
    return await this.#statusFlight;
  }

  /** `keyStatus`: anything but `active` (a throw included) ends the session. */
  async #recheck() {
    let status = 'unavailable';
    try {
      const r = await this.#d.env.AI_KEY_HANDOUT.keyStatus({
        account: this.#account,
        provider: this.#meta.provider,
        keyVersion: this.#keyVersion,
        project: this.#meta.project,
      });
      status = typeof r?.status === 'string' ? r.status : 'unavailable';
    } catch {
      status = 'unavailable';
    }
    if (status !== 'active') {
      await this.#end(`key-${safeReason(status, 'unavailable')}`);
      return false;
    }
    this.#statusAt = this.#d.now();
    return true;
  }
}
