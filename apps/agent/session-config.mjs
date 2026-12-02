// What a cloud-agent session is made of, decided without a container (plan
// feature-cloud-cell-agent-byok, Task 2.2; DDR-253 §1, B0 Cloudflare half; S1 D-B3, D-B4, D-S8).
//
// PURE. No Cloudflare import, no I/O: the Worker, the Durable Objects and the tests all read the
// same constants, so "the env the container gets" and "the hosts it may reach" are one list in one
// file, not a convention spread over three.
//
// THE ENVIRONMENT IS AN EXACT ALLOW-LIST, BUILT, NEVER COPIED. The agent's whole environment is
// readable from its own tool shell (B0 measured `/proc/1/environ`), so this is the one place a
// secret must never be. `buildAgentEnv` writes seven names from constants and two validated ids.
// It does not read `env`, the request, or the ticket, so there is nothing a bug could forward by
// accident. `assertAgentEnv` re-checks the result against the same list right before a start.

/** The one port the sidecar listens on (`MAUDE_AGENT_PORT`). */
export const AGENT_PORT = 8080;

/** The value every provider key variable carries. The real key is added by the egress gate. */
export const PLACEHOLDER_KEY = 'maude-gate-placeholder';

/** Where the container reaches its cell. An intercepted host, never a real one. */
export const CELL_INTERNAL_URL = 'http://cell.internal';

/**
 * The providers. The KEY of this table is the control plane's vocabulary (ticket, `ai_keys`, the
 * gate's `session.provider`); `image` is the sidecar image's own word (`MAUDE_AGENT_PROVIDER`,
 * `maude-agent-<image>`, infra/agent). `binding` / `className` name the Durable Object namespace of
 * that provider's container class: one image per provider means one class per provider.
 */
export const PROVIDERS = Object.freeze({
  anthropic: Object.freeze({
    image: 'claude',
    keyVar: 'ANTHROPIC_API_KEY',
    host: 'anthropic.internal',
    binding: 'AGENT_CLAUDE',
    className: 'AgentClaude',
  }),
  openai: Object.freeze({
    image: 'codex',
    keyVar: 'OPENAI_API_KEY',
    host: 'openai.internal',
    binding: 'AGENT_CODEX',
    className: 'AgentCodex',
  }),
  gemini: Object.freeze({
    image: 'gemini',
    keyVar: 'GEMINI_API_KEY',
    host: 'gemini.internal',
    binding: 'AGENT_GEMINI',
    className: 'AgentGemini',
  }),
});

/** The image names also read as a provider, so a relay that says `claude` is understood. */
const ALIASES = Object.freeze({ claude: 'anthropic', codex: 'openai' });

/** `claude`/`anthropic`, `codex`/`openai`, `gemini` -> the control plane's word, else `null`. */
export function normalizeProvider(value) {
  if (typeof value !== 'string') return null;
  const p = ALIASES[value] ?? value;
  return Object.hasOwn(PROVIDERS, p) ? p : null;
}

/**
 * The ONLY hosts the container can reach (`enableInternet:false`; everything else answers 520 at the
 * network layer). Each goes through `gate()`; the gate itself refuses another provider's host.
 */
export const OUTBOUND_HOSTS = Object.freeze([
  'anthropic.internal',
  'openai.internal',
  'gemini.internal',
  'cell.internal',
]);

// ----------------------------------------------------------------- shapes

/** Same shapes the control plane and the hub use (`ai-key-handout`, `agent-token`). */
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const PROJECT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** `mxa1.<…>` from `apps/hub/src/agent-token.mjs`, within what the gate accepts as a bearer. */
export const AGENT_TOKEN_RE = /^mxa1\.[A-Za-z0-9._~+/=-]{8,4000}$/;
/** The relay's per-session pairing secret (`agent-mode/relay-server.ts`). */
export const RELAY_SECRET_RE = /^[A-Za-z0-9_-]{32,256}$/;
/** `mat_<payload>.<sig>` from `ai-key-handout.mjs`. */
export const TICKET_RE = /^mat_[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/;
/** What a refusal's `reason` may look like. A reason that does not match is replaced, never shown. */
export const REASON_RE = /^[a-z][a-z0-9-]{0,39}$/;

// ----------------------------------------------------------------- ceilings

export const MINUTE = 60_000;
/** Longest one person-session may live, whatever it is doing (plan: about 4 h). */
export const MAX_LIFETIME_MS = 4 * 60 * MINUTE;
/** No traffic at all for this long ends the session (`sleepAfter` on the class says the same). */
export const IDLE_AFTER_MS = 10 * MINUTE;
/**
 * The longest one TURN (one prompt of the person, until the agent says it is done) may run. A turn
 * that passes it is cancelled by the Worker, and the session ends if the cancel does not land
 * within `TURN_CANCEL_GRACE_MS`. The agent's own loop cannot move this clock: it starts at the
 * person's `prompt` frame and stops at the sidecar's `turn-end`.
 */
export const TURN_MAX_MS = 20 * MINUTE;
/** How long a cancelled turn has to say `turn-end` before the session is ended instead. */
export const TURN_CANCEL_GRACE_MS = 20_000;
/**
 * The per-session meter's limits (session-meter.mjs). A runaway loop, not a working session, is what
 * these catch; the person's own provider credit is the model-cost bound. B0's measured numbers tune them.
 *   providerPerMinute  provider requests a minute (a tool loop makes 10-30; parallel sub-agents more)
 *   cellPerMinute      cell API requests a minute (a bulk checkout read is many small ones)
 *   tokenCeiling       ESTIMATED tokens for the whole session (input resent each request + output)
 *   bytesPerToken      the proxy when the provider's own usage is not parsed: bytes / 4
 */
export const METER_LIMITS = Object.freeze({
  providerPerMinute: 60,
  cellPerMinute: 600,
  tokenCeiling: 100_000_000,
  bytesPerToken: 4,
});
/** The longest a handed-out key may be used without asking `keyStatus` again (D-S4). */
export const STATUS_TTL_MS = 60_000;
/** The relay's `/sessions/start` body: a ticket, two ids and a token. */
export const MAX_START_BODY_BYTES = 8 * 1024;

/**
 * Waits between attempts to start the container. A deploy that changes the image rolls every
 * instance for 45 s to 3 min, and a start inside that window answers "container is not running"
 * (B0 Cloudflare half). Six attempts over about a minute is the bound: past it the person restarts
 * the session with a fresh ticket, which is cheaper than holding the relay's request open for
 * three minutes.
 */
export const START_BACKOFF_MS = Object.freeze([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);

/**
 * Slack past the backoff schedule for the egress wait only: a request that reaches the object while
 * the session is still `starting` waits for the start for at most the backoff schedule plus this.
 */
export const START_ATTEMPT_MS = 60_000;

/** The start errors that mean "not yet", as opposed to "no". */
export const TRANSIENT_START_RE =
  /container is not running|not running|no container instance|provisioning|not ready/i;

/** HTTP status per refusal code; the body is always `{ ok:false, reason }`. */
export const REASON_STATUS = Object.freeze({
  'bad-request': 400,
  'ticket-mismatch': 403,
  'provider-mismatch': 403,
  'no-access': 403,
  'no-key': 403,
  disabled: 403,
  unknown: 403,
  used: 403,
  killed: 503,
  'session-exists': 409,
  'not-active': 409,
  'session-lost': 410,
  'session-ended': 410,
  'rate-limited': 429,
  'handout-unavailable': 503,
  'container-unavailable': 503,
  unavailable: 503,
});

// ----------------------------------------------------------------- the env

/** Every name the container may be started with, for one provider. Exact, no patterns. */
export function envAllowList(provider) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error('unknown provider');
  return Object.freeze([
    'MAUDE_AGENT_PROVIDER',
    'MAUDE_AGENT_CELL_URL',
    'MAUDE_AGENT_SESSION',
    'MAUDE_AGENT_PORT',
    cfg.keyVar,
    'MAUDE_NO_EGRESS',
    'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
  ]);
}

/**
 * The container's start environment. Nine ids and constants, none of them a secret:
 * the key variable holds the placeholder (the gate adds the real key), there is no token variable
 * (the gate adds the token), and nothing of the cell's, the hub's, the render service's or the
 * tunnel's exists here to leak.
 */
export function buildAgentEnv({ provider, sessionId }) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error('unknown provider');
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new Error('bad session id');
  }
  return Object.freeze({
    MAUDE_AGENT_PROVIDER: cfg.image,
    MAUDE_AGENT_CELL_URL: CELL_INTERNAL_URL,
    MAUDE_AGENT_SESSION: sessionId,
    MAUDE_AGENT_PORT: String(AGENT_PORT),
    [cfg.keyVar]: PLACEHOLDER_KEY,
    MAUDE_NO_EGRESS: '1',
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  });
}

/** Throws unless `env` is exactly the allow-list for `provider`, with the placeholder as its only key. */
export function assertAgentEnv(env, provider) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error('unknown provider');
  if (!env || typeof env !== 'object') throw new Error('agent env is not an object');
  const allowed = new Set(envAllowList(provider));
  for (const name of Object.keys(env)) {
    if (!allowed.has(name)) throw new Error(`agent env carries a name outside the allow-list`);
  }
  for (const name of allowed) {
    if (!Object.hasOwn(env, name)) throw new Error('agent env is missing a required name');
    if (typeof env[name] !== 'string') throw new Error('agent env values are strings');
  }
  if (env[cfg.keyVar] !== PLACEHOLDER_KEY) throw new Error('agent env key is not the placeholder');
  if (env.MAUDE_AGENT_PROVIDER !== cfg.image) throw new Error('agent env provider mismatch');
  if (env.MAUDE_AGENT_CELL_URL !== CELL_INTERNAL_URL) throw new Error('agent env cell url');
  if (env.MAUDE_NO_EGRESS !== '1') throw new Error('agent env must say MAUDE_NO_EGRESS=1');
}

// ----------------------------------------------------------------- the ticket

/**
 * The claims inside a ticket: `{ accountId, projectId, provider, sessionId }` or `null`.
 *
 * The Worker cannot verify the signature (the secret is the control plane's), and does not need to:
 * `redeem` verifies it, and a ticket it accepts has exactly this payload. Reading the claims first
 * lets the Worker refuse a ticket that belongs to another project or session WITHOUT burning it,
 * and gives it the account id `keyStatus` asks about. Used only after `redeem` for anything
 * that matters; before it, only to decide not to call `redeem`.
 */
export function parseTicketClaims(ticket) {
  if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) return null;
  try {
    const payload = ticket.slice(4, ticket.indexOf('.'));
    const b64 = payload.replaceAll('-', '+').replaceAll('_', '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const c = JSON.parse(new TextDecoder().decode(bytes));
    const claims = { accountId: c?.a, projectId: c?.p, provider: c?.r, sessionId: c?.s };
    for (const v of Object.values(claims)) if (typeof v !== 'string' || !v) return null;
    return claims;
  } catch {
    return null;
  }
}

/** A refusal reason that is safe to send on: fixed-shape, else `fallback`. */
export function safeReason(reason, fallback = 'unavailable') {
  return typeof reason === 'string' && REASON_RE.test(reason) ? reason : fallback;
}

/** Is the kill switch thrown? A Worker var/secret: `1` or `true`. */
export function agentKilled(env) {
  const v = String(env?.AGENT_KILL ?? '')
    .trim()
    .toLowerCase();
  return v === '1' || v === 'true';
}
