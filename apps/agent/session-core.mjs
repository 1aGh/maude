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
// Everything outside the object is a dependency (`deps`), so the tests drive this with a fake
// container and a fake handout.

import { gate } from './egress-gate.mjs';
import {
  AGENT_PORT,
  AGENT_TOKEN_RE,
  agentKilled,
  assertAgentEnv,
  buildAgentEnv,
  MAX_LIFETIME_MS,
  normalizeProvider,
  PROJECT_RE,
  parseTicketClaims,
  RELAY_SECRET_RE,
  SESSION_ID_RE,
  START_BACKOFF_MS,
  STATUS_TTL_MS,
  safeReason,
  TICKET_RE,
  TRANSIENT_START_RE,
} from './session-config.mjs';

const META_KEY = 'agent:meta';
const ZONE_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

const fail = (reason) => ({ ok: false, reason });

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

  /**
   * @param {object} deps
   * @param {object} deps.env          Worker env: AI_KEY_HANDOUT, CELLS, CELL_ZONE, AGENT_KILL
   * @param {object} deps.storage      DO storage: `get(key)`, `put(key, value)`
   * @param {object} deps.container    `{ startAndWait({ ports, startOptions }), fetch(request, port),
   *                                     destroy(), running() }`
   * @param {Function} [deps.touch]    called on traffic, so the idle clock moves
   * @param {Function} [deps.schedule] `(seconds, methodName)`, the lifetime timer
   * @param {Function} [deps.now] @param {Function} [deps.sleep] @param {Function} [deps.log]
   * @param {Function} [deps.gateFn]   the gate (injected by tests)
   * @param {Function} [deps.fetch]    the provider fetch (the real one unless a test injects)
   * @param {object} [deps.meter]      Task 2.6's admit/record hooks, passed straight to the gate
   */
  constructor(deps) {
    this.#d = {
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (entry) => console.log(JSON.stringify(entry)),
      gateFn: gate,
      touch: () => {},
      schedule: async () => {},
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
  async start(body, project) {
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

    const envVars = buildAgentEnv({ provider, sessionId: body.sessionId });
    assertAgentEnv(envVars, provider);
    const startOptions = { envVars, enableInternet: false };
    const gen = this.#meta;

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
    this.#meta = { ...this.#meta, phase: 'active', activeAt: this.#startedAtMs };
    await this.#persist();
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
    this.#token = body.agentToken;
    this.#d.touch();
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
    this.#d.touch();
    try {
      return await this.#d.container.fetch(
        new Request('http://container/acp', { method: 'GET', headers }),
        AGENT_PORT
      );
    } catch {
      return Response.json(fail('container-unavailable'), { status: 503 });
    }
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
    if (!this.#d.container.running()) {
      await this.#end('container-stopped');
      return 'session-ended';
    }
    return null;
  }

  // ---------------------------------------------------------------- egress

  /**
   * One request the container made to an intercepted host. `host` is the registered host that
   * matched, not something read from the request.
   */
  async egress(request, host) {
    await this.recover();
    const gone = await this.#liveCheck();
    if (gone) return refused(gone);
    this.#d.touch();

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
      meter: this.#d.meter,
    });
  }

  /** The person's key, if this is the session's provider and the control plane still says so. */
  async #keyFor(provider) {
    if (this.#key === null || provider !== this.#meta.provider) return null;
    if (this.#d.now() - this.#statusAt >= this.#statusTtlMs) {
      this.#statusFlight ??= this.#recheck().finally(() => {
        this.#statusFlight = null;
      });
      if (!(await this.#statusFlight)) return null;
    }
    return this.#key;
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
